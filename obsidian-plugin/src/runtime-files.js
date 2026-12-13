import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";

export function writePrivateRuntimeFile(directory, name, contents) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  const target = path.join(directory, name);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, contents, { flag: "wx", mode: 0o600 });
    fs.chmodSync(temporary, 0o600);
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function writeLaunchEnvironment(root, values) {
  if (!Object.keys(values).length) return null;
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const directory = fs.mkdtempSync(path.join(root, "agent-launch-"));
  const file = path.join(directory, "env");
  try {
    fs.chmodSync(directory, 0o700);
    const contents = Object.entries(values).map(([name, value]) => name + "\0" + value + "\0").join("");
    fs.writeFileSync(file, contents, { flag: "wx", mode: 0o600 });
    fs.chmodSync(file, 0o600);
    return file;
  } catch (error) {
    removeLaunchEnvironment(file);
    throw error;
  }
}

export function removeLaunchEnvironment(file) {
  if (file) fs.rmSync(path.dirname(file), { recursive: true, force: true });
}

export function sweepLaunchEnvironments(root) {
  const cutoff = Date.now() - 60 * 60_000;
  const owner = process.getuid();
  const stale = info => info.uid === owner && info.mtimeMs < cutoff;
  let names;
  try { names = fs.readdirSync(root); } catch { return; }
  for (const name of names) {
    if (!/^agent-launch-[A-Za-z0-9]{6}$/u.test(name)) continue;
    const entry = path.join(root, name);
    try {
      const info = fs.lstatSync(entry);
      if (!stale(info)) continue;
      if (info.isFile()) fs.unlinkSync(entry);
      if (info.isDirectory()) {
        const file = path.join(entry, "env");
        const payload = fs.lstatSync(file, { throwIfNoEntry: false });
        if (payload && (!payload.isFile() || !stale(payload))) continue;
        if (payload) fs.unlinkSync(file);
        fs.rmdirSync(entry);
      }
    } catch { /* another process removed it, or the directory contains something else */ }
  }
}
