import { registerAgentAdapter, terminalSettings, validId } from "../agent-registry";
import { AGENT_ICONS } from "../agent-icons";
import { Notice } from "obsidian";
import * as childProcess from "child_process";
import * as fs from "fs";
import * as path from "path";
import { agentProcess } from "../agent-process";
import { codexQueued, codexScreenState } from "../dialog-codex";
import { saveClipboardImage } from "../term-image";
import { pasteImageEvent } from "../term-paste";
import { followCodexSurface } from "../term-theme";
import { answerDialog, commandOutput, readDialog, screenCommand } from "./codex-input";
import { agentHomeDir } from "../agent-home";
import { codexSessionIds } from "./codex-rollouts";
import { plainPrompt } from "./prompt";
import { codexHook } from "../codex-hook";
import { agentSetting } from "../settings-model";
import { LEGACY_TUI_MODES } from "../pty-modes";
import { shellWords } from "../shell-words";

function codexLaunch(args, start) {
  if (args.length === 0) return start("new", "");
  if (args.length === 1 && plainPrompt(args[0])) return start("new", "", args[0]);
  if (args.length !== 2 || !validId("codex", args[1])) return null;
  if (args[0] === "resume") return start("resume", args[1]);
  return args[0] === "fork" ? start("resume-fork", args[1]) : null;
}

const saveImage = (view, image) => saveClipboardImage(view.plugin.dataDir(), image);

const CODEX_ERROR = /^■\s+You['’]ve hit your (?:usage|rate) limit\b/i;

// Only an explicit "always" is evidence. Profiles and ambiguous TOML don't tell us
// which buffer to use for a tab launched by the previous plugin.
function configuredAltScreen(home) {
  if (!home || !path.isAbsolute(home)) return false;
  try {
    const file = path.join(home, "config.toml");
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return false;
    let table = "", value;
    for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
      const line = raw.trim();
      if (line.startsWith("#")) continue;
      if (/"""|'''/.test(line)) return false; // a multiline string could contain a fake [tui]
      if (line.startsWith("[")) table = /^\[\s*tui\s*\]\s*(?:#.*)?$/.test(line) ? "tui" : "other";
      const key = table === "tui" ? /^alternate_screen\s*=/ : /^tui\s*\.\s*alternate_screen\s*=/;
      if (table === "other" || !key.test(line)) continue;
      if (value !== undefined) return false;
      value = line.replace(key, "").trim();
    }
    return /^(["'])always\1\s*(?:#.*)?$/.test(value || "");
  } catch { return false; }
}

function legacyModes(settings = {}, home) {
  const raw = agentSetting(settings, {}, "codex", "args");
  const args = typeof raw === "string" && shellWords(raw);
  if (!args || args.some(arg => typeof arg !== "string" || arg === "--no-alt-screen")) return "";
  // Reload sees today's launch options. Any override of tui makes the old profile ambiguous.
  for (let i = 0; i < args.length; i++) {
    const option = /^(?:-q*c=?|--config(?:=|$))/.exec(args[i]);
    if (!option) continue;
    const entry = args[i].slice(option[0].length) || args[++i];
    if (!entry || /^\s*(?:tui|"tui"|'tui')\s*(?:[.=]|$)/.test(entry)) return "";
  }
  return configuredAltScreen(home) ? LEGACY_TUI_MODES : "";
}

registerAgentAdapter("codex", {
  settings: {
    fields: terminalSettings, integrations: [codexHook], hideIntegrationInstallWhenOff: true,
    limits: { key: "codex_usage_enabled", label: "setup.codexLimits", toggle: true, default: true },
  },
  paletteId: "open-codex-terminal", icon: AGENT_ICONS.codex, parse: codexLaunch, saveImage,
  legacyModes,
  mailLimit(rows, clockText, superseded) {
    const error = rows.findLastIndex(line => CODEX_ERROR.test(line));
    const after = rows.slice(error + 1);
    const prompts = after.filter(line => /^›\s+\S/.test(line) && !/^›\s+\d+\./.test(line));
    if (error < 0 || superseded(after, /^›\s+(?!\d+\.)\S/, /^•\s/) || prompts.length > 1 || after.some(line => /esc to interrupt\)|^• Worked for /.test(line))) return null;
    const text = rows.slice(error, error + 5).join(" ");
    return { clock: clockText(text.split(/\btry again at\b/i)[1] || "") };
  },
  mailLaunch({ server, python, script, env }) {
    const table = Object.entries(env).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(",");
    const set = (key, value) => ["-c", `mcp_servers.${server}.${key}=${value}`];
    return [...set("command", JSON.stringify(python)), ...set("args", `[${JSON.stringify(script)}]`),
            ...set("env", `{${table}}`), ...set("default_tools_approval_mode", '"approve"')];
  },
  liveState(plugin, pid, leaf) {
    const pty = leaf?.view?.pty;
    if (!agentProcess(plugin.processName(pid), "codex", pty?.agentPaths)) return null;
    const ids = codexSessionIds(pty?.agentHome || agentHomeDir(plugin, "codex"), pid);
    return ids.length ? { agent: "codex", sessionIds: ids, sessionId: ids[0],
      status: codexScreenState(plugin.screenLines(leaf)) } : null;
  },
  pendingState(plugin, pid, id, leaf) {
    let fields;
    try {
      fields = childProcess.execFileSync("ps", ["-ww", "-o", "lstart=,command=", "-p", String(pid)], {
        encoding: "utf8", timeout: 2000, env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
      }).trim().split(/\s+/);
    } catch {
      return null;
    }
    if (!agentProcess(fields.slice(5).join(" "), "codex", leaf?.view?.pty?.agentPaths)
        || id !== `pending-codex-${pid}-${fields.slice(0, 5).join("-")}`) return null;
    // The id binds this exact process, so its card keeps working once the first message created
    // the thread, until the page swaps in the real card.
    return { pending: true, agent: "codex", sessionIds: [id], status: codexScreenState(plugin.screenLines(leaf)) };
  },
  screenState: codexScreenState,
  tabInfo(plugin, leaf) {
    const lines = plugin.screenLines(leaf);
    const queued = codexQueued(lines);
    return { screen: codexScreenState(lines), ...(queued.length ? { queued } : {}) };
  },
  requireKnownScreen: true, restoreCandidate: true, promptMarker: "›",
  emptyPrompt: (lines, y) => codexScreenState(lines) === "idle" && lines[y + 1]?.trim() === "",
  imageArgument: JSON.stringify,
  readDialog, answerDialog, screenCommand, commandOutput,
  attachTerminal(view, term) {
    // Capture before xterm's paste listener.
    view.registerDomEvent(view.box, "paste", event => {
      const pending = pasteImageEvent(event, term, image => saveImage(view, image));
      if (pending) pending.catch(() => new Notice(view.plugin.t("terminal.imagePasteFailed")));
    }, { capture: true });
    return followCodexSurface(term);
  },
});
