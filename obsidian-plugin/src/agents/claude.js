import { registerAgentAdapter, terminalSettings, validId, validJobId } from "../agent-registry";
import { AGENT_ICONS } from "../agent-icons";
import { registry } from "../held";
import { attachedSessionState } from "../attach";
import * as path from "path";
import { agentHomeDir } from "../agent-home";
import { plainPrompt } from "./prompt";
import { extractCommandOutput } from "../dialog";
import * as fs from "fs";
import { statusLine } from "../statusline";
import { onlyTeammatesWork, turnEnd } from "../multi-parse";

// Managed installations can refuse launch-time MCP configuration.
export function sideloadBlocked(file = "/Library/Application Support/ClaudeCode/managed-settings.json") {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")).disableSideloadFlags === true;
  } catch {
    return false;
  }
}

// These commands answer on screen, outside the transcript.
const SCREEN_COMMANDS = new Set(["context", "usage", "effort", "model", "goal", "rewind", "cost",
  "status", "stats", "mcp", "skills", "agents", "hooks", "permissions", "memory", "tasks",
  "help", "doctor", "release-notes", "config", "plugin"]);

function claudeLaunch(args, start) {
  const [flag, id, ...rest] = args;
  if (flag === "attach") return rest.length === 0 && validJobId("claude", id) ? start("attach", id) : null;
  if (!validId("claude", id)) return null;
  if (flag === "--resume" && rest.length === 0) return start("resume", id);
  if (flag === "--resume" && rest.length === 1 && rest[0] === "--fork-session") return start("resume-fork", id);
  if (flag === "--session-id" && rest.length === 0) return start("new", id);
  if (flag === "--session-id" && rest.length === 1 && plainPrompt(rest[0])) return start("new", id, rest[0]);
  return null;
}

// A Claude hook can time out while /resume or /clear has already switched the foreground process.
// The Active snapshot checks process identity and ancestry. Re-read the process file before using
// it, since the server can briefly replay a cached snapshot while the user switches again.
function recoverBindings(plugin, sessions, launchBinding) {
  const claude = sessions.filter(s => s?.agent === "claude" && !s.pending && Array.isArray(s.ancestors));
  if (!claude.length) return;
  const tabs = new Map([...registry().values()].map(entry => [entry.pty.pid, entry]));
  const observed = new Map();
  for (const session of claude) {
    const pid = session.ancestors.find(parent => tabs.has(parent));
    if (tabs.get(pid)?.state?.kind === "claude") observed.set(pid, observed.has(pid) ? null : session);
  }
  for (const [pid, session] of observed) {
    if (!session || !Number.isInteger(session.pid) || !validId("claude", session.session_id)) continue;
    const { pty, state } = tabs.get(pid);
    const binding = launchBinding({ plugin, pty, state });
    if (binding?.status !== "verified" || binding.sessionId === session.session_id) continue;
    // The fork's process file can still report its parent after the hook has verified the child.
    if (session.session_id === binding.forkSeed) continue;
    const when = Date.now() / 1000;
    const native = plugin.readSessionState(session.pid, pty.agentHome && path.join(pty.agentHome, "sessions"));
    // A parked/attach card may report a job or an alias of its shell's session.
    if (native?.pid === session.pid && native.kind === "interactive" && !native.jobId
        && native.sessionId === session.session_id) {
      pty.claudeBinding = { attempt: binding.attempt, sessionId: native.sessionId, when };
    }
  }
}

function nativeEvidence(pty, launch, record, exitedAt) {
  const native = pty.claudeBinding;
  if (native?.attempt === launch.attempt && native.when >= (record?.when || 0)
      && (exitedAt === null || native.when > exitedAt)) return native.sessionId;
  return null;
}

const CLAUDE_ERROR = /^(?:⎿\s+)?You['’]ve hit your (?:5-hour |weekly |usage )?limit\b/i;
const CLAUDE_PAUSED = /^(?:[⏺●•]\s+)?Usage limit reached(?:\s+·|$)/i;

registerAgentAdapter("claude", {
  settings: {
    fields: terminalSettings, argsExample: "--model sonnet", integrations: [statusLine],
  },
  paletteId: "open-claude-code-terminal", icon: AGENT_ICONS.claude, parse: claudeLaunch,
  recoverBindings, nativeEvidence, previewDialog: true, multiDialog: true,
  mailLimit(rows, clockText, superseded) {
    const pausedAt = rows.findLastIndex(line => CLAUDE_PAUSED.test(line));
    const paused = pausedAt < 0 ? undefined : rows[pausedAt];
    const error = rows.findLastIndex(line => CLAUDE_ERROR.test(line));
    const after = rows.slice(error + 1);
    const prompts = after.filter(line => /^❯\s+\S/.test(line));
    if (superseded(rows.slice(Math.max(error, pausedAt) + 1), /^❯\s+\S/, /^[⏺●]/)) return null;
    if (!paused && (error < 0 || prompts.length > 1 || after.some(line => /esc to interrupt/i.test(line)))) return null;
    const reported = error < 0 ? "" : rows.slice(error, error + 3).join(" ");
    // The detailed error usually supplies the time zone, the pinned footer may omit it.
    return { clock: clockText(reported.split(/\bresets\b/i)[1] || "")
        || clockText((paused || "").split(/\bautomatically at\b/i)[1] || "") };
  },
  mailLaunch({ server, tools, python, script, env }, plugin) {
    if (plugin && sideloadBlocked(plugin.claudeManagedSettings)) return [];
    // Both flags are variadic and would swallow the words after them.
    const config = { mcpServers: { [server]: { type: "stdio", command: python, args: [script], env } } };
    return [`--mcp-config=${JSON.stringify(config)}`,
            `--allowedTools=${tools.map(tool => `mcp__${server}__${tool}`).join(",")}`];
  },
  screenCommand: name => SCREEN_COMMANDS.has(name),
  commandOutput: (plugin, tab, command) => extractCommandOutput(plugin.screenLines(tab.leaf), command),
  promptMarker: "❯",
  emptyPrompt(lines, y) {
    // The top rule may contain a custom title.
    const top = /^─{5,}(?: .+ ─+)?$/;
    return top.test(lines[y - 1]?.trim()) && /^─{5,}$/.test(lines[y + 1]?.trim());
  },
  /** "busy" with the prompt free: only background agents or teammates work. */
  promptFree(plugin, sessionId, leaf) {
    const end = turnEnd(sessionId, path.join(leaf?.view?.pty?.agentHome || agentHomeDir(plugin, "claude"), "projects"));
    return end === "agents" || end === "reply" && onlyTeammatesWork(plugin.screenLines(leaf));
  },
  liveState(plugin, pid, leaf) {
    const pty = leaf?.view?.pty;
    const directory = path.join(pty?.agentHome || agentHomeDir(plugin, "claude"), "sessions");
    const state = plugin.readSessionState(pid, directory)
      || attachedSessionState(pid, directory, undefined, pty?.agentPaths);
    return state && { ...state, agent: "claude", sessionIds: [state.sessionId] };
  },
});
