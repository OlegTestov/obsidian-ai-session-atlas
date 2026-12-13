import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { randomUUID } from "crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Notice } from "obsidian";
import { REGISTRY_FILE } from "./constants";
import { agentKinds, getAgent, getAgentAdapter, validId } from "./agent-registry";
import { agentHomeDir, agentProfileEnv } from "./agent-home";
import { shellWords } from "./shell-words";
import { agentArgs, agentTabEnv, INSTANCE_ID, terminalAgent } from "./launch-request";
import { registry } from "./held";
import { resolvedLaunchEnv } from "./agent-resolver";
import { adoptPtyHistory, spawnPty } from "./pty";
import { replayHeld } from "./term-replay";
import { removeLaunchEnvironment, writeLaunchEnvironment } from "./runtime-files";

const VERIFY_MS = 15000;

function registryFile(plugin) {
  return plugin.registryFile || (process.env.OBS_AGENT_TERMINAL_STATE_DIR
    ? path.join(process.env.OBS_AGENT_TERMINAL_STATE_DIR, "resume.tsv") : REGISTRY_FILE);
}

function registryBinding(plugin, kind, instance, attempt = null) {
  if (!INSTANCE_ID.test(instance || "")) return null;
  try {
    const rows = fs.readFileSync(registryFile(plugin), "utf8").trimEnd().split("\n");
    for (const row of rows.reverse()) {
      const [agent, tab, id, , , observed, evidence, when] = row.split("\t");
      if (agent === kind && tab === instance && (!attempt || observed === attempt) && validId(kind, id)) {
        return { sessionId: id, verified: evidence !== "provisional", when: Number(when) || 0 };
      }
    }
  } catch { /* a fresh installation has no registry */ }
  return null;
}

function previousMapping(plugin, state) {
  const { kind, instance } = state;
  const adapter = terminalAgent(kind);
  if (adapter.readBinding) return { sid: adapter.readBinding(plugin, instance)?.sessionId };
  const sid = registryBinding(plugin, kind, instance)?.sessionId;
  const old = typeof state.command === "string" && shellWords(state.command);
  // 2.23.3 wrote the fork parent before it had any evidence of the child.
  const ignoreMapping = old && old[4] === "resume-fork" && old[5] === sid;
  return { sid: ignoreMapping ? null : sid, ignoreMapping };
}

function legacyPrompt(state) {
  if (state?.firstPrompt) return state.firstPrompt;
  const words = typeof state?.command === "string" && shellWords(state.command);
  return words && words[4] === "new" && words[6];
}

export function layoutState(state, promptTitle) {
  const { kind, instance, cwd, title, focus } = state;
  const prompt = legacyPrompt(state);
  const oldPromptTitle = typeof prompt === "string" && prompt.trim().split("\n")[0].slice(0, 60);
  const savedTitle = (promptTitle && title?.includes(promptTitle)) || (oldPromptTitle && title?.includes(oldPromptTitle))
    ? getAgent(kind).label : title;
  return { kind, instance, cwd, title: savedTitle, focus };
}

export function launchPlan(view, saved) {
  const { plugin } = view;
  const { kind, instance } = saved;
  const held = registry().get(instance || view.ptyKey);
  if (kind === "shell") return held && !held.pty.exited ? { held } : { cwd: saved.cwd || os.homedir() };
  if (!INSTANCE_ID.test(instance || "")) return null;
  const pending = plugin.pendingAgentLaunches?.get(instance);
  if (held && !held.pty.exited) {
    return { held, startedAt: held.pty.startedAt, legacyPrompt: legacyPrompt(saved) || legacyPrompt(held.state) };
  }
  const mapped = pending ? {} : previousMapping(plugin, saved);
  const script = pending?.script || plugin.agentScriptPath();
  const seed = pending ? pending.seed : { mode: "restore" };
  const id = typeof pending?.attempt === "string" && pending.attempt.replace(/-/g, "");
  const attempt = /^[0-9a-f]{32}$/.test(id || "") ? id : randomUUID().replace(/-/g, "");
  return { script, seed, attempt, mapped, label: pending?.label, cwd: saved.cwd || os.homedir(), startedAt: Date.now() };
}

export function spawnOptions(view, plan) {
  const { plugin, state } = view;
  const settings = plugin.settings || {};
  const shell = settings.shellPath || process.env.SHELL || "/bin/zsh";
  const base = { file: shell, cwd: plan.cwd };
  if (state.kind === "shell") return { ...base, args: ["-l", "-i"], env: { ...process.env } };
  const adapter = terminalAgent(state.kind);
  const env = {
    ...process.env, ...agentTabEnv(plugin.dataDir()),
    TERM: "xterm-256color", COLORTERM: "truecolor",
    // Obsidian launched from the Dock may have no locale.
    LANG: process.env.LANG || "en_US.UTF-8",

    OBS_AGENT_ATLAS_LANG: plugin.lang(),
    OBS_AGENT_LAUNCH_ATTEMPT: plan.attempt, OBS_AGENT_STRICT_LAUNCH: "1",
  };
  delete env.OBS_AGENT_ATLAS_PYTHON;
  delete env.OBS_AGENT_ATLAS_RUNTIME;
  if (plan.mapped?.ignoreMapping) env.OBS_AGENT_IGNORE_RESTORE_MAPPING = "1";
  if (plugin.registryFile) env.OBS_AGENT_TERMINAL_STATE_DIR = path.dirname(plugin.registryFile);
  resolvedLaunchEnv(state.kind, plan.resolved, env);
  const native = adapter.spawnEnv?.(plugin, plan, env);
  const args = agentArgs(plan.script, state.kind, state.instance, plan.seed);
  if (native?.prefix) args[3] = native.prefix + args[3];
  return { ...base, args, env: native?.env ?? env };
}

export function startPty(view, plan, term, values) {
  const { held } = plan;
  const { plugin, state: { kind } } = view;
  if (held) {
    // Adopt the live process without reporting the new view's provisional size.
    window.clearTimeout(held.timer);
    const { pty } = held;
    if (kind !== "shell" && !pty.agentHome) {
      pty.agentHome = agentHomeDir(plugin, kind, undefined, undefined, false);
      pty.agentProfileEnv = agentProfileEnv(plugin, kind, { ...process.env, ...plugin.shellInfo });
    }
    if (!held.screen) adoptPtyHistory(pty, getAgentAdapter(kind)?.legacyModes, plugin.settings);
    view.pty = pty;
    replayHeld(view, term, held, plan.ttySize);
    return pty;
  }
  const options = spawnOptions(view, plan);
  const file = writeLaunchEnvironment(view.plugin.dataDir(), values);
  if (file) options.env.OBS_AGENT_ENV_FILE = file;
  try {
    view.pty = spawnPty({ ...options, cols: term.cols, rows: term.rows, cleanup: () => removeLaunchEnvironment(file) });
  } catch (error) {
    removeLaunchEnvironment(file);
    throw error;
  }
  if (plan.resolved?.realpath) view.pty.agentPaths = [plan.resolved.command, plan.resolved.realpath];
  if (kind !== "shell") {
    const inherited = { ...options.env, ...plugin.shellInfo };
    const home = plan.resolved?.launchHome || "";
    view.pty.agentHome = agentHomeDir(plugin, kind, home, inherited);
    view.pty.agentProfileEnv = agentProfileEnv(plugin, kind, inherited, home);
  }
  return view.pty;
}

export function preparePty(view, pty, plan) {
  const { kind } = view.state;
  if (kind === "shell") return;
  const adapter = terminalAgent(kind);
  pty.atlasLaunch = { attempt: plan.attempt, startedAt: plan.startedAt, status: "allocated",
    forkSeed: plan.seed?.mode === "fork" ? plan.seed.sessionId : null,
    expectedResume: plan.seed?.mode === "resume" ? plan.seed.sessionId : plan.mapped?.sid,
    provisional: adapter.provisionalResume === false || plan.seed?.mode === "fork" ? null
      : plan.seed?.sessionId || plan.mapped?.sid };
  if (plan.seed?.prompt) {
    pty.firstPromptStatus = "pending";
    adapter.deliverPrompt?.(view, pty, plan.seed.prompt);
  }
}

function exitTime(plugin, state, pty) {
  try {
    const marker = fs.readFileSync(path.join(path.dirname(registryFile(plugin)), state.instance + ".exited"), "utf8");
    const [attempt, , when] = marker.trim().split(" ");
    return attempt === pty.atlasLaunch.attempt ? Number(when) || Infinity : null;
  } catch { return null; }
}

export function launchBinding(view, now = Date.now()) {
  const { pty, plugin, state } = view || {};
  const launch = pty?.atlasLaunch;
  if (!launch) return null;
  const { kind, instance } = state;
  const adapter = terminalAgent(kind);
  const exitedAt = exitTime(plugin, state, pty);
  const record = adapter.readBinding ? adapter.readBinding(plugin, instance, pty)
    : registryBinding(plugin, kind, instance, launch.attempt);
  const current = record && (exitedAt === null || (record.when ?? Infinity) > exitedAt);
  let evidence = current && record.verified ? record.sessionId : null;
  const provisional = current && !record.verified ? record.sessionId : null;
  evidence = adapter.nativeEvidence?.(pty, launch, record, exitedAt) ?? evidence;
  if (pty.exited || (exitedAt !== null && !evidence) || record?.ended) {
    return { ...launch, status: "failed", sessionId: null, expectedResume: null };
  }
  if (evidence) {
    launch.hadEvidence = true;
    launch.expectedResume = null;
  }
  if (provisional) launch.provisional = provisional;
  const status = evidence ? "verified" : launch.hadEvidence || now - launch.startedAt >= VERIFY_MS ? "unbound" : "allocated";
  return { ...launch, status, sessionId: evidence || provisional || (!launch.hadEvidence && launch.provisional) || null };
}

export function recoverBindings(plugin, sessions) {
  for (const kind of agentKinds) getAgentAdapter(kind)?.recoverBindings?.(plugin, sessions, launchBinding);
}

// Copy can present an immediate native rejection without treating a slow live TUI as a failure.
export async function waitForLaunch(view, sessionId, until = Date.now() + 8000) {
  while (true) {
    if (!view.pty) return false;
    const binding = launchBinding(view);
    if (binding?.status === "failed") return false;
    if (binding?.status === "verified" && binding.sessionId === sessionId) return true;
    if (Date.now() >= until) return true;
    await delay(120);
  }
}

export function warnHeldPrompt(view, pty, plan) {
  const age = Date.now() - plan?.startedAt;
  if (!pty.atlasLaunch && plan?.legacyPrompt && age >= 0 && age < VERIFY_MS) pty.firstPromptStatus = "uncertain";
  if (pty.firstPromptStatus === "pending" && pty.atlasLaunch) {
    const file = path.join(path.dirname(registryFile(view.plugin)), view.state.instance + ".submitted");
    try {
      if (fs.readFileSync(file, "utf8").trim() === pty.atlasLaunch.attempt) pty.firstPromptStatus = "submitted";
    } catch { /* the argv prompt has no submission evidence yet */ }
  }
  if (pty.firstPromptStatus && pty.firstPromptStatus !== "submitted" && !pty.promptNoticeShown) {
    pty.promptNoticeShown = true;
    new Notice(view.plugin.t("terminal.promptUncertain"));
  }
}

export function verifiedTarget(leaf, agent, sessionId) {
  const binding = launchBinding(leaf?.view);
  return !binding || (leaf.view.state.kind === agent
    && (binding.sessionId === sessionId || !terminalAgent(agent).verifyBeforeInput && binding.status !== "verified"));
}
