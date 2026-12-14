import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { isDeepStrictEqual } from "util";
import { agentHomeDir } from "./agent-home";
import { agentKinds, getAgentAdapter } from "./agent-registry";
import { extractTerminalRuntime } from "./runtime";

export const BACKUP_SUFFIX = ".session-atlas.bak";
export const sameEntry = isDeepStrictEqual;

export function integrationFile(plugin, adapter, legacy = false) {
  return path.join(agentHomeDir(plugin, adapter.agent, legacy ? null : undefined, undefined, false), adapter.file);
}

// Resolve the nearest existing ancestor, including symlinked profile directories.
function canonical(file) {
  try {
    return fs.realpathSync(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (fs.lstatSync(file, { throwIfNoEntry: false })) throw new Error("broken");
    const parent = path.dirname(file);
    if (file === parent) throw error;
    return path.join(canonical(parent), path.basename(file));
  }
}

function snapshot(location) {
  const file = canonical(location);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw new Error("broken");
    const bytes = fs.readFileSync(file);
    const text = bytes.toString("utf8");
    if (!Buffer.from(text).equals(bytes)) throw new Error("broken");
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("broken");
    return { file, data, text, identity: [stat.dev, stat.ino, stat.mode, stat.mtimeMs, stat.ctimeMs] };
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("broken");
    return { file, data: {}, text: null };
  }
}

export function taggedScript(words, script) {
  return typeof words?.[1] === "string" && path.basename(words[1]) === script &&
    words[1].split("/").slice(0, -1).some(part => /^(?:ai-)?session-atlas(?:-dev|\.worktrees)?$/.test(part) ||
      part.endsWith(".session-atlas") || part.endsWith(" session-atlas"));
}

function records(plugin, adapter) {
  return plugin.settings?.integrations?.[adapter.id] ?? [];
}

function remember(plugin, adapter, file, entry, created = false) {
  plugin.settings ??= {};
  const old = records(plugin, adapter);
  const installId = entry && adapter.installationId?.(entry, file);
  const record = { file, entry, ...(installId ? { installId } : {}), ...(created ? { created } : {}) };
  const next = entry && old.some(row => row.file === file)
    ? old.map(row => row.file === file ? record : row) : old.filter(row => row.file !== file);
  if (entry && !next.some(row => row.file === file)) next.push(record);
  if (sameEntry(old, next)) return false;
  plugin.settings.integrations = { ...plugin.settings.integrations, [adapter.id]: next };
  return true;
}

export function integrationState(plugin, adapter, location = integrationFile(plugin, adapter)) {
  let file = location, record;
  try {
    file = canonical(location);
    record = records(plugin, adapter).find(row => row.file === file);
    const snap = snapshot(location);
    if (snap.file !== file) throw new Error("changed");
    const entry = adapter.read(snap.data, record?.entry);
    const disabled = entry && adapter.disabled?.(plugin, snap.file, entry);
    return { ...snap, record, entry, state: entry ? disabled ? "inert" : "ours" : record ? "changed" : "off" };
  } catch (error) {
    return { file, record, state: error.message === "foreign" ? "foreign" : "broken" };
  }
}

export function integrationLocations(plugin, adapter) {
  const current = integrationState(plugin, adapter);
  return [current, ...records(plugin, adapter).filter(row => row.file !== current.file)
    .map(row => integrationState(plugin, adapter, row.file))];
}

export async function adoptIntegrations(plugin) {
  let changed = false;
  for (const kind of agentKinds) {
    for (const adapter of getAgentAdapter(kind)?.settings?.integrations ?? []) {
      const locations = new Set([integrationFile(plugin, adapter), integrationFile(plugin, adapter, true)]);
      for (const location of locations) {
        const current = integrationState(plugin, adapter, location);
        if (current.entry && !current.record) changed = remember(plugin, adapter, current.file, current.entry) || changed;
      }
    }
  }
  if (changed) await plugin.saveData(plugin.settings);
}

export async function planIntegration(plugin, adapter, install, location = integrationFile(plugin, adapter)) {
  const current = integrationState(plugin, adapter, location);
  if (["broken", "foreign"].includes(current.state)) throw new Error(current.state);
  if (!install && !current.entry) {
    if (current.record) return { ...current, location, install, entry: current.record.entry, unlink: true };
    throw new Error("changed");
  }
  // An existing exact entry can be re-enabled without changing its trusted position.
  let entry = current.entry;
  if (!entry) {
    const python = await plugin.findPython();
    if (!python) throw new Error("python");
    const payload = plugin.embeddedPayload();
    const runtime = payload ? extractTerminalRuntime(plugin, payload) : plugin.runtimeDir();
    entry = adapter.create(plugin, python.path, runtime, current.file);
  }
  const inert = !install && !adapter.removable(current.data, entry);
  const edit = install ? !current.entry : !inert;
  const manual = edit && current.text !== null && !losslessJSON(current);
  const backup = edit && !manual && current.text !== null ? current.file + BACKUP_SUFFIX : null;
  return { ...current, location, install, entry, edit, inert, manual, backup,
    created: current.record?.created || current.text === null };
}

function losslessJSON({ text, data }) {
  const compact = text.replace(/"(?:[^"\\]|\\.)*"|[ \t\r\n]+/g, token => token[0] === '"' ? token : "");
  return compact === JSON.stringify(data);
}

function serializeJSON(data, original) {
  if (original === null) return JSON.stringify(data, null, 2) + "\n";
  const indent = original.match(/\r?\n([ \t]*)"/)?.[1] ?? (/[\r\n]/.test(original.trimEnd()) ? "  " : "");
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  return JSON.stringify(data, null, indent).replaceAll("\n", newline) + original.match(/[ \t\r\n]*$/)[0];
}

function atomicWrite(file, text, mode) {
  const tmp = file + ".tmp-" + randomUUID();
  try {
    fs.writeFileSync(tmp, text, { flag: "wx", mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export async function applyIntegration(plugin, adapter, plan) {
  const before = snapshot(plan.location);
  if (before.file !== plan.file || before.text !== plan.text || !sameEntry(before.identity, plan.identity)) {
    throw new Error("changed");
  }
  if (plan.edit) {
    if (before.text !== null && !losslessJSON(before)) throw new Error("manual");
    const next = adapter.change(before.data, plan.entry, plan.install);
    fs.mkdirSync(path.dirname(plan.file), { recursive: true, mode: 0o700 });
    if (plan.backup) atomicWrite(plan.backup, before.text, 0o600);
    const current = snapshot(plan.location);
    if (current.file !== plan.file || current.text !== before.text || !sameEntry(current.identity, before.identity)) {
      throw new Error("changed");
    }
    if (!plan.install && plan.created && adapter.emptyFile?.(next)) {
      fs.unlinkSync(plan.file);
    } else {
      atomicWrite(plan.file, serializeJSON(next, before.text), (before.identity?.[2] ?? 0o600) & 0o777);
      if (!sameEntry(snapshot(plan.file).data, next)) throw new Error("changed");
    }
  }
  if (!plan.unlink) adapter.setDisabled?.(plugin, plan.file, plan.entry, plan.inert);
  if (remember(plugin, adapter, plan.file, plan.install || plan.inert ? plan.entry : null, plan.created)) {
    // The file and backup have already changed. Only the Atlas record can be retried.
    try { await plugin.saveData?.(plugin.settings); }
    catch { return { backup: plan.backup, inert: plan.inert, recordFailed: true }; }
  }
  return { backup: plan.backup, inert: plan.inert };
}
