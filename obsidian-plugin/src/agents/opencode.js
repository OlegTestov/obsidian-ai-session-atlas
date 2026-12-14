import { registerAgentAdapter, terminalSettings, validId, UnknownAgent } from "../agent-registry";
import * as path from "path";
import { AGENT_VIEW_TYPE } from "../constants";
import { openCodeAttempt, openCodeChildEnv, openCodeLaunchEnded, openCodeStarting, readOpenCodeTab, sendOpenCodeFirstPrompt, waitForOpenCodeSession } from "../opencode-tab";
import { AGENT_ICONS } from "../agent-icons";
import { LEGACY_TUI_MODES } from "../pty-modes";

function parseOpenCode(args, start) {
  const [directory, flag, value] = args;
  if (directory !== start("new", "").cwd) return null;
  if (args.length === 1) return start("new", "");
  if (args.length !== 3) return null;
  if (flag === "--session" && validId("opencode", value)) return start("resume", value);
  if (flag === "--prompt" && value.trim()) return start("new", "", value);
  return null;
}

function openCodeLaunch(args, start) {
  const launch = parseOpenCode(args, start);
  if (!launch) throw new UnknownAgent("Invalid OpenCode tab launch");
  return launch;
}

async function openCodeTerminalTarget(plugin, data) {
  if (!Number.isInteger(data.ptyPid) || data.ptyPid <= 1 || data.ptyPid !== data.claudePid) return {};
  const tab = (await plugin.terminalTabs()).find(entry => entry.pid === data.ptyPid);
  const view = tab?.leaf.view;
  return matchesOpenCodeRoute(plugin.dataDir(), view, data.sessionId) ? { tab } : {};
}

function matchesOpenCodeRoute(dataDir, view, sessionId, maxAge) {
  if (view?.state?.kind !== "opencode") return false;
  const attempt = openCodeAttempt(view.pty);
  if (!attempt) return false;
  const route = readOpenCodeTab(dataDir, view.state.instance, maxAge);
  return !!route?.verified && route.attempt === attempt && route.current === sessionId;
}

registerAgentAdapter("opencode", {
  settings: {
    fields: terminalSettings, argsExample: "--model provider/model", homeHint: "agentSettings.serviceHome", envHint: "agentSettings.serviceEnv",
    positionalCwd: true,
  },
  paletteId: "new-opencode-session", icon: AGENT_ICONS.opencode, parse: openCodeLaunch,
  legacyModes: () => LEGACY_TUI_MODES,
  mailService: "/api/opencode/mail",
  tabInfo(plugin, leaf) {
    const state = leaf.view.state;
    const record = readOpenCodeTab(plugin.dataDir(), state.instance);
    return { cwd: record?.cwd || state.cwd, sessionId: record?.current };
  },
  mirrorTarget: openCodeTerminalTarget,
  closeMessage: "close.opencode.text",
  awaitResume: (plugin, tab, id) => waitForOpenCodeSession(plugin.dataDir(), tab.leaf, tab.instance, id, plugin.app.workspace),
  awaitLaunch: true,
  revealResume(plugin, sessionId, launchBinding) {
    const workspace = plugin.app?.workspace;
    let found;
    const exited = [];
    workspace?.iterateAllLeaves?.(leaf => {
      const state = leaf.getViewState?.();
      if (state?.type !== AGENT_VIEW_TYPE || state.state?.kind !== "opencode") return;
      const { instance, seedId } = state.state;
      const record = readOpenCodeTab(plugin.dataDir(), instance);
      const pty = leaf.view?.pty;
      const binding = launchBinding(leaf.view);
      const ended = openCodeLaunchEnded(plugin.dataDir(), instance, pty);
      const sid = binding ? binding.sessionId || binding.expectedResume || (ended && record?.last)
        : pty && record?.verified ? record.current : record?.verifiedLast || (pty && seedId);
      if (sid !== sessionId) return;
      if (ended) exited.push(leaf);
      else if (!found) found = { leaf, instance };
    });
    exited.forEach(leaf => leaf.detach?.());
    if (found) workspace.revealLeaf(found.leaf);
    return found;
  },
  mirrorBound: (plugin, view, id, input) => matchesOpenCodeRoute(plugin.dataDir(), view, id, input ? 2000 : undefined),
  deliverPrompt: sendOpenCodeFirstPrompt, verifyBeforeInput: true, provisionalResume: false,
  readBinding(plugin, instance, pty) {
    const data = plugin.dataDir();
    if (pty && openCodeLaunchEnded(data, instance, pty)) return { ended: true };
    const record = readOpenCodeTab(data, instance);
    if (!pty) return { sessionId: record?.verifiedLast || record?.last };
    if (record?.attempt === pty.atlasLaunch.attempt) return { sessionId: record.current, verified: true };
    return null;
  },
  async launch(view, plan) {
    const { plugin } = view;
    view.onPtyChange = () => plugin.saveOpenCodeLayout?.();
    if (plan.held) {
      const { pty } = plan.held;
      plan.startedAt ??= pty.openCodeLaunchAt;
      // A held PTY from an older plugin can have an attempt without a timestamp.
      if (pty.openCodeAttempt) pty.openCodeLaunchAt ??= Date.now();
      return view.start(plan);
    }
    plan.python = (await plugin.findPython(path.dirname(path.dirname(plan.script))))?.path;
    if (!plan.python) {
      view.contentEl.createDiv({ text: plugin.t("server.noPython") });
      return;
    }
    openCodeStarting.set(view, plan);
    view.onPtyChange();
    try {
      view.start(plan);
      view.pty.openCodeAttempt = plan.attempt;
      view.pty.openCodeLaunchAt = plan.startedAt;
    } finally {
      openCodeStarting.delete(view);
      if (!view.pty) view.onPtyChange();
    }
  },
  spawnEnv(plugin, plan, env) {
    return { env: { ...openCodeChildEnv(env), OBS_AGENT_ATLAS_PYTHON: plan.python,
      OBS_AGENT_ATLAS_HOME: plugin.dataDir(), OBS_AGENT_OPENCODE_ATTEMPT: plan.attempt } };
  },
});
