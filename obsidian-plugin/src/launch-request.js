import { AND, shellQuote, shellWords } from "./shell-words";
import * as path from "path";
import { agentKinds, getAgent, getAgentAdapter, supportsTerminal, UnknownAgent, validId, validJobId } from "./agent-registry";
import { plainPrompt } from "./agents/prompt";
import "./agents/index";

export const INSTANCE_ID = /^[A-Za-z0-9_.-]{1,96}$/;
export function terminalAgent(kind) {
  getAgent(kind);
  const adapter = getAgentAdapter(kind);
  if (!supportsTerminal(kind) || !adapter) throw new UnknownAgent(`Agent ${kind} does not support terminal tabs`);
  return adapter;
}

for (const kind of agentKinds) {
  if (supportsTerminal(kind) && !getAgentAdapter(kind)) throw new UnknownAgent(`Missing terminal adapter module for agent ${kind}`);
}

function parseLegacyCommand(command) {
  if (typeof command !== "string" || command.length > 262144) return null;
  const w = shellWords(command);
  if (!w || w.length < 4 || w[0] !== "cd" || typeof w[1] !== "string" || !w[1].startsWith("/")
      || w[2] !== AND || typeof w[3] !== "string" || w.slice(4).some((x) => typeof x !== "string")) return null;
  const args = w.slice(4);
  const start = (mode, id, prompt) => ({ agent: w[3], cwd: w[1], mode, sessionId: id, prompt: prompt || "" });
  return terminalAgent(w[3]).parse?.(args, start) ?? null;
}

export function parseLaunch(command) {
  const candidate = parseLegacyCommand(command);
  if (!candidate) return null;
  try { canonicalLegacy(candidate); } catch { return null; }
  return candidate;
}


const FIELDS = new Set(["agent", "mode", "cwd", "sessionId", "jobId", "prompt"]);
// eslint-disable-next-line no-control-regex -- cwd is also written to the native tab registry.
const CONTROL_PATH = /[\x00-\x1f\x7f]/;
// eslint-disable-next-line no-control-regex -- line breaks and tabs are valid in a prompt.
const CONTROL_PROMPT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

export function validateLaunch(request) {
  const invalid = () => { throw new UnknownAgent("Invalid managed launch request"); };
  if (!request || typeof request !== "object" || Array.isArray(request)
      || Object.keys(request).some(key => !FIELDS.has(key))) invalid();
  const { agent, mode, cwd, sessionId, jobId, prompt } = request;
  terminalAgent(agent);
  const launch = getAgent(agent).launch;
  if (typeof cwd === "string" && CONTROL_PATH.test(cwd)) {
    throw new UnknownAgent("The session folder name contains a control character.");
  }
  if (typeof prompt === "string" && CONTROL_PROMPT.test(prompt)) {
    throw new UnknownAgent("The first prompt contains a control character (such as Escape).");
  }
  if (!launch.modes.includes(mode) || typeof cwd !== "string" || !cwd.startsWith("/")
      || (Object.hasOwn(request, "prompt") && (mode !== "new" || typeof prompt !== "string"
        || prompt.length > 40000))
      || (Object.hasOwn(request, "sessionId") && !validId(agent, sessionId))
      || (Object.hasOwn(request, "jobId") && (mode !== "attach" || !validJobId(agent, jobId)))) invalid();
  if (mode === "attach" ? !jobId || sessionId !== undefined
    : mode === "new" ? Boolean(sessionId) !== launch.preassignedId : !sessionId) invalid();
  return { ...request };
}

function canonicalLegacy(legacy) {
  const { agent, cwd, mode, sessionId, prompt } = legacy;
  const request = { agent, cwd, mode: mode === "resume-fork" ? "fork" : mode };
  if (mode === "attach") request.jobId = sessionId;
  else if (sessionId) request.sessionId = sessionId;
  if (prompt) request.prompt = prompt;
  return validateLaunch(request);
}

export function parseManagedLaunch(value) {
  if (typeof value !== "string") {
    const launch = validateLaunch(value);
    if (launch.prompt && getAgent(launch.agent).launch.prompt === "argv" && !plainPrompt(launch.prompt)) {
      launch.prompt = " " + launch.prompt;
    }
    return launch;
  }
  const legacy = parseLegacyCommand(value);
  if (!legacy) throw new UnknownAgent("Invalid legacy launch command");
  return canonicalLegacy(legacy);
}

/** Terminal arguments: script, agent kind, tab id, and the start when there is one. */
export function agentArgs(scriptPath, kind, instance, seed) {
  terminalAgent(kind);
  const parts = ["exec", shellQuote(scriptPath), shellQuote(kind), shellQuote(instance)];
  if (seed) {
    // A new Codex thread has no id yet: an empty word keeps the prompt in its place.
    parts.push(shellQuote(seed.mode), shellQuote(seed.jobId || seed.sessionId || ""));
    if (seed.prompt && getAgent(kind).launch.prompt === "argv") parts.push(shellQuote(seed.prompt));
  }
  // -l -i: the user's profile is needed, otherwise claude is not on PATH.
  return ["-l", "-i", "-c", parts.join(" ")];
}

/** Where the tab script finds the extra arguments and the Agent Mail flags of this install. */
export function agentTabEnv(dataDir) {
  return { OBS_AGENT_TERMINAL_ARGS_DIR: path.join(dataDir, "agent-args"),
           OBS_AGENT_MAIL_ARGS_DIR: path.join(dataDir, "agent-mail-args") };
}

