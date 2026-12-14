import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { sameEntry, taggedScript } from "./integrations";
import { shellQuote, shellWords } from "./shell-words";
import { writePrivateRuntimeFile } from "./runtime-files";

const EVENT = "PermissionRequest";
const OFF_FLAG = "codex-hook-off";
const fileId = file => createHash("sha256").update(file).digest("hex");
const handlers = group => Array.isArray(group?.hooks) ? group.hooks : [];

function isOurCodexHook(command) {
  const words = typeof command === "string" && shellWords(command);
  return taggedScript(words, "codex_hook.py") && typeof words[2] === "string" &&
    (words.length === 3 || words.length === 4 && /^[a-f0-9]{64}$/.test(words[3]));
}

function codexHookCommand(python, runtimeDir, dataDir, file) {
  return [python, path.join(runtimeDir, "atlas", "codex_hook.py"), dataDir, ...(file ? [fileId(file)] : [])]
    .map(shellQuote).join(" ");
}

function groups(data) {
  if ("hooks" in data && (!data.hooks || typeof data.hooks !== "object" || Array.isArray(data.hooks))) {
    throw new Error("broken");
  }
  if (data.hooks?.[EVENT] !== undefined && !Array.isArray(data.hooks[EVENT])) throw new Error("broken");
  return data.hooks?.[EVENT] ?? [];
}

function legacyEntry(entry) {
  return shellWords(entry.command)?.length === 3;
}

function installationId(entry, file) {
  return shellWords(entry.command)[3] ?? fileId(file);
}

function offFlag(plugin, file, entry) {
  return path.join(plugin.dataDir(), OFF_FLAG + "-" + installationId(entry, file));
}

export const codexHook = {
  id: "codex-approvals", title: "codexHook", desc: "codexHook.desc", installed: "codexHook.approve", key: "hooks.PermissionRequest",
  agent: "codex", file: "hooks.json", installationId, aliases: ["Codex", "hooks", "notifications", "waiting", "хуки", "уведомления"],
  review(plan, t) {
    const { entry, edit, install } = plan;
    const before = groups(plan.data);
    const group = install ? { hooks: [entry] } : before.at(-1);
    const operation = !edit ? "unchanged" : install ? "append" : before.length === 1 ? "removeKey" : "remove";
    const note = [t("codexHook.details"), !legacyEntry(entry) && t("codexHook.id"),
      entry.timeout != null && t("codexHook.timeout", { timeout: entry.timeout })].filter(Boolean).join(" ");
    return { operation: t((plan.manual ? "codexHook.manual." : "codexHook.") + operation), value: edit ? group : null, note };
  },
  read(data, known) {
    const owned = groups(data).flatMap(handlers).filter(entry => entry?.type === "command" && isOurCodexHook(entry.command));
    return owned.length === 1 && (!known || sameEntry(owned[0], known)) ? owned[0] : null;
  },
  create(plugin, python, runtime, file) {
    return { type: "command", command: codexHookCommand(python, runtime, plugin.dataDir(), file), timeout: 5 };
  },
  removable(data, entry) {
    const last = handlers(groups(data).at(-1));
    return last.length === 1 && sameEntry(last[0], entry);
  },
  emptyFile: data => sameEntry(data, { hooks: {} }),
  change(data, entry, install) {
    const old = groups(data);
    data.hooks ??= {};
    if (install) {
      if (old.flatMap(handlers).some(handler => isOurCodexHook(handler?.command))) throw new Error("changed");
      data.hooks[EVENT] = [...old, { hooks: [entry] }];
    } else {
      if (!this.removable(data, entry)) throw new Error("changed");
      if (old.length === 1) delete data.hooks[EVENT];
      else data.hooks[EVENT] = old.slice(0, -1);
    }
    return data;
  },
  disabled(plugin, file, entry) {
    try { return fs.readFileSync(offFlag(plugin, file, entry), "utf8") === "off"; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    return legacyEntry(entry) && fs.existsSync(path.join(plugin.dataDir(), OFF_FLAG));
  },
  setDisabled(plugin, file, entry, disabled) {
    const flag = offFlag(plugin, file, entry);
    if (disabled || legacyEntry(entry) && fs.existsSync(path.join(plugin.dataDir(), OFF_FLAG))) {
      writePrivateRuntimeFile(path.dirname(flag), path.basename(flag), disabled ? "off" : "on");
    } else {
      fs.rmSync(flag, { force: true });
    }
  },
};

export { OFF_FLAG, isOurCodexHook, codexHookCommand };
