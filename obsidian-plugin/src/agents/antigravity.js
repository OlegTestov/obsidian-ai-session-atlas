import { registerAgentAdapter, validId } from "../agent-registry";
import { AGENT_ICONS } from "../agent-icons";
import { plainPrompt } from "./prompt";
import { agentProcess } from "../agent-process";

function mirrorBound(plugin, view, id) {
  const tab = plugin.tabInfo({ leaf: view.leaf, pid: view.pty.pid });
  return tab.inline && tab.agent === "antigravity" && tab.launchState === "verified" && tab.sessionId === id;
}

async function mirrorTarget(plugin, { ptyPid, claudePid, sessionId }) {
  if (![ptyPid, claudePid].every(pid => Number.isInteger(pid) && pid > 1) || !validId("antigravity", sessionId)) return {};
  const tab = (await plugin.terminalTabs()).find(entry => entry.pid === ptyPid);
  const view = tab?.leaf.view;
  if (!view?.pty || !mirrorBound(plugin, view, sessionId) || !plugin.isDescendant(claudePid, ptyPid)) return {};
  return agentProcess(plugin.processName(claudePid), "antigravity", view.pty.agentPaths) ? { tab } : {};
}

registerAgentAdapter("antigravity", {
  icon: AGENT_ICONS.antigravity,
  mirrorTarget, mirrorBound,
  settings: { fields: ["bin", "args", "env", "preview"], argsExample: "--mode plan" },
  parse(args, start) {
    if (!args.length) return start("new");
    if (args.length !== 2) return null;
    const [flag, value] = args;
    if (flag === "--conversation" && validId("antigravity", value)) return start("resume", value);
    return flag === "--prompt-interactive" && plainPrompt(value) ? start("new", undefined, value) : null;
  },
});
