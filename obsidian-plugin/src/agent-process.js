import * as path from "path";
import { agentKinds, getAgent } from "./agent-registry";

// ps flattens argv. Keep macOS version-manager paths intact, including fnm's default directory.
const words = command => command.match(/\/[^\s]*?\/Library\/Application Support\/[^\s]+|[^\s]+/gu) || [];

export function agentArguments(command, kind, paths = []) {
  const agent = getAgent(kind);
  const names = agent.launch?.command || [];
  const row = agent.install || {};
  const namePattern = row.processName && new RegExp(`^(?:${row.processName})$(?![\\s\\S])`, "u");
  const matches = (executable, script = false) => {
    const basename = path.basename(executable);
    const name = script ? basename.replace(/\.(?:m?js|py)$/u, "") : basename;
    return names.includes(name) || namePattern?.test(name)
      || (row.processPath && new RegExp(row.processPath, "u").test(executable));
  };
  command = (command || "").trim();
  const configured = paths.find(file => file && path.isAbsolute(file)
    && (command === file || command.startsWith(file + " ")));
  if (configured) return words(command.slice(configured.length));
  const [first, ...tail] = words(command);
  if (!first) return null;
  if (matches(first)) return tail;
  if (!tail.length || !/^(?:node|bun|python(?:[0-9.]+)?)$/iu.test(path.basename(first))) return null;
  const [script, ...args] = tail[0] === "-m" && row.pythonModule === tail[1] ? tail.slice(1) : tail;
  return matches(script, true) && !row.helpers?.includes(args[0]) ? args : null;
}

export function agentProcess(command, kind, paths) {
  return agentArguments(command, kind, paths) !== null;
}

export function anyAgentProcess(command, kind, paths) {
  return agentKinds.includes(kind) ? agentProcess(command, kind, paths) : agentKinds.some(id => agentProcess(command, id));
}
