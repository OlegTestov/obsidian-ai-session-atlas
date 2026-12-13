// Terminal tabs: PTY lookup, input, launch. Mixed into the plugin class.
import { Notice } from "obsidian";
import * as childProcess from "child_process";
import * as fsSync from "fs";
import * as path from "path";
import { agentHomeDir } from "./agent-home";
import { parseManagedLaunch } from "./launch-request";
import { launchBinding, waitForLaunch } from "./term-launch";
import { agentKinds, getAgentAdapter, validJobId } from "./agent-registry";
import {
  PTY_WAIT_MS,
  AGENT_VIEW_TYPE,
  TERMINAL_VIEW_TYPE,
  REGISTRY_FILE,
  IMAGE_EXT,
  MAX_IMAGES,
} from "./constants";

class TerminalMethods {
  /**
   * PID of the PTY proxy started per terminal tab: the claude process descends from it.
   * The path `view.emulator.pseudoterminal.shell` is a getter and fields of Terminal plugin 3.x.
   */
  async ptyPidOf(leaf) {
    const wait = (promise) => Promise.race([
      Promise.resolve(promise),
      new Promise((resolve) => window.setTimeout(() => resolve(null), PTY_WAIT_MS)),
    ]);
    try {
      const emulator = leaf && leaf.view && leaf.view.emulator;
      const pty = emulator ? await wait(emulator.pseudoterminal) : null;
      const shell = pty ? await wait(pty.shell) : null;
      return shell && Number.isInteger(shell.pid) ? shell.pid : null;
    } catch {
      return null;
    }
  }

  /**
   * Tabs and link health. The reason is in words for the page: the link breaks when the Terminal
   * plugin is disabled or its internals change in an update (the PTY path is not a public API).
   */
  async terminalReport() {
    const leaves = this.terminalLeaves();
    const tabs = await this.terminalTabs();
    if (leaves.length && !tabs.length) {
      return { tabs, health: { ok: false,
        reason: this.t("health.noProcess") } };
    }
    if (tabs.length && !(await this.ptyInput(tabs[0].leaf))) {
      return { tabs, health: { ok: false, reason: this.t("input.noInput") } };
    }
    return { tabs, health: { ok: true, reason: tabs.length ? null : this.t("health.noTabs") } };
  }

  /** Our own agent tabs and any remaining Terminal plugin tabs: both have the same shape. */
  terminalLeaves() {
    const ws = this.app.workspace;
    return [...ws.getLeavesOfType(AGENT_VIEW_TYPE), ...ws.getLeavesOfType(TERMINAL_VIEW_TYPE)];
  }

  async terminalTabs() {
    const tabs = [];
    for (const leaf of this.terminalLeaves()) {
      const pid = await this.ptyPidOf(leaf);
      if (!pid) continue;
      const title = leaf.view && typeof leaf.view.getDisplayText === "function"
        ? leaf.view.getDisplayText() : "Terminal";
      tabs.push({ leaf, pid, title: title || "Terminal" });
    }
    return tabs;
  }

  /** Only our own uploads: otherwise the page could hand the session any file on disk. */
  checkImages(list) {
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.length > MAX_IMAGES) return null;
    const root = path.resolve(this.dataDir(), "uploads") + path.sep;
    const out = [];
    for (const item of list) {
      if (typeof item !== "string") return null;
      const full = path.resolve(item);
      if (!full.startsWith(root) || !IMAGE_EXT.test(full) || !fsSync.existsSync(full)) return null;
      out.push(full);
    }
    return out;
  }

  /**
   * The tab's visible screen as lines, as xterm draws it (`emulator.terminal`, the object that
   * holds the PTY). The bottom page of the buffer is the screen.
   */
  screenLines(leaf) {
    try {
      const term = leaf.view.emulator.terminal;
      const buffer = term.buffer.active;
      const lines = [];
      for (let i = buffer.baseY; i < buffer.baseY + term.rows; i++) {
        const line = buffer.getLine(i);
        lines.push(line ? line.translateToString(true) : "");
      }
      return lines;
    } catch {
      return [];
    }
  }

  emptyAgentPrompt(leaf, agent) {
    const adapter = getAgentAdapter(agent);
    if (!adapter?.promptMarker) return false;
    try {
      const terminal = leaf.view.emulator.terminal;
      const buffer = terminal.buffer.active;
      if (buffer.viewportY !== buffer.baseY) return false;
      const lines = this.screenLines(leaf);
      const y = buffer.cursorY;
      const row = lines[y] || "";
      const marker = adapter.promptMarker;
      if (buffer.cursorX !== 2 || !row.startsWith(marker)) return false;
      if (!adapter.emptyPrompt(lines, y)) return false;
      if (!row.slice(1).trim()) return true;
      if (row[1] !== " " && row[1] !== "\u00a0") return false;
      // Both TUIs show hints in dim cells while their empty composer has the cursor at its start.
      const line = buffer.getLine(buffer.baseY + y);
      for (let x = 2; x < row.length && x < terminal.cols; x++) {
        const cell = line?.getCell(x);
        if (!cell || (cell.getChars().trim() && !cell.isDim())) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async ptyInput(leaf) {
    try {
      const emulator = leaf.view.emulator;
      const pty = await emulator.pseudoterminal;
      const shell = await pty.shell;
      return shell && shell.stdin && typeof shell.stdin.write === "function" ? shell.stdin : null;
    } catch {
      return null;
    }
  }

  /** State of the Claude Code process, read from its file right before input. */
  readSessionState(claudePid, sessionsDir = path.join(agentHomeDir(this, "claude"), "sessions")) {
    try {
      return JSON.parse(fsSync.readFileSync(path.join(sessionsDir, `${claudePid}.json`), "utf8"));
    } catch {
      return null;
    }
  }

  /**
   * The agent's state right before input. Claude Code: its process file. Codex keeps no such file:
   * the session id comes from the rollout file the process holds open, the status from the screen.
   */
  readAgentState(pid, leaf) {
    for (const kind of agentKinds) {
      const state = getAgentAdapter(kind)?.liveState?.(this, pid, leaf);
      if (state) return state;
    }
    return null;
  }

  readPendingState(pid, id, leaf) {
    return getAgentAdapter(this.tabAgent(leaf))?.pendingState?.(this, pid, id, leaf) || null;
  }

  /** The full argv as printed by ps, including interpreter-backed CLI entry points. */
  processName(pid) {
    try {
      const out = childProcess.execFileSync("ps", ["-ww", "-o", "command=", "-p", String(pid)],
                                            { encoding: "utf8", timeout: 2000 });
      return out.trim();
    } catch {
      return "";
    }
  }

  isDescendant(pid, ancestor) {
    let current = pid;
    for (let i = 0; i < 32 && current > 1; i++) {
      if (current === ancestor) return true;
      current = this.parentPid(current);
    }
    return false;
  }

  parentPid(pid) {
    try {
      const out = childProcess.execFileSync("ps", ["-o", "ppid=", "-p", String(pid)],
                                            { encoding: "utf8", timeout: 2000 });
      return Number.parseInt(out.trim(), 10) || 0;
    } catch {
      return 0;
    }
  }

  async openCommandInTerminal(request, _cwd, label, onOpened, attempt, waitForReady) {
    let launch;
    try {
      launch = parseManagedLaunch(request);
    } catch (error) {
      new Notice(this.t("terminal.failed", { error: error.message }));
      return false;
    }
    const adapter = getAgentAdapter(launch.agent);
    const openCatalog = async () => {
      if (launch.mode === "resume" && adapter.revealResume) {
        const existing = adapter.revealResume(this, launch.sessionId, launchBinding);
        if (existing) {
          onOpened?.(existing.instance);
          return adapter.awaitResume(this, existing, launch.sessionId);
        }
      }
      let instance;
      const ok = await this.openAgent(launch.agent, { cwd: launch.cwd, seed: launch, label, attempt,
        onOpened: id => { instance = id; onOpened?.(id); } });
      if (!ok || !waitForReady || !adapter.awaitLaunch) return ok;
      const leaf = this.app.workspace.getLeavesOfType?.(AGENT_VIEW_TYPE)
        ?.find(item => item.getViewState?.()?.state?.instance === instance);
      return leaf ? waitForLaunch(leaf.view, launch.sessionId) : ok;
    };
    if (launch.mode === "resume") {
      if (!adapter.revealResume && this.revealSessionTab(launch.sessionId, onOpened, launch.agent)) return true;
      // A second handoff can arrive before the launcher writes the session to the tab registry.
      const workspace = this.app?.workspace || this;
      const workspaces = window.__sessionAtlasPendingResumes ??= new WeakMap();
      if (!workspaces.has(workspace)) workspaces.set(workspace, new Map());
      const resumes = workspaces.get(workspace);
      const key = `${launch.agent}:${launch.sessionId}`;
      const pending = resumes.get(key);
      if (pending) {
        if (pending.instance) onOpened?.(pending.instance);
        else if (onOpened) pending.listeners.add(onOpened);
        return pending.opening;
      }
      const entry = { instance:null, listeners:new Set() };
      const report = onOpened;
      onOpened = instance => {
        entry.instance = instance;
        report?.(instance);
        for (const listener of entry.listeners) listener(instance);
        entry.listeners.clear();
      };
      const opening = Promise.resolve().then(openCatalog);
      entry.opening = opening;
      resumes.set(key, entry);
      try {
        return await opening;
      } finally {
        resumes.delete(key);
      }
    }
    // A background job already shown in a tab: that tab, not a second view of the same conversation.
    if (launch.mode === "attach" && await this.revealJobTab(launch.jobId, onOpened)) return true;
    return openCatalog();
  }

  /** The layout's agent tab (loaded or not) whose registry entry is this session; revealed if found. */
  revealSessionTab(sessionId, onOpened, agent) {
    const workspace = this.app && this.app.workspace;
    if (!workspace || typeof workspace.iterateAllLeaves !== "function") return false;
    const instances = tabInstancesOf(readRegistry(this.registryFile || REGISTRY_FILE), sessionId, agent);
    let found = null;
    workspace.iterateAllLeaves((leaf) => {
      const state = !found && leaf.getViewState && leaf.getViewState();
      if (state?.type !== AGENT_VIEW_TYPE || !state.state) return;
      const data = state.state;
      const binding = launchBinding(leaf.view);
      if (agent && data.kind && data.kind !== agent) return;
      if (!binding ? instances.has(data.instance)
        : binding.sessionId === sessionId || binding.expectedResume === sessionId) found = leaf;
    });
    if (!found) return false;
    workspace.revealLeaf(found);
    onOpened?.(found.getViewState().state.instance);
    return true;
  }

  /** The tab showing this background job (`claude attach <job>` in its tree), loaded or restored. */
  async revealJobTab(jobId, onOpened) {
    const workspace = this.app && this.app.workspace;
    if (!workspace || !validJobId("claude", jobId)) return false;
    const viewers = attachProcesses(listProcesses(), jobId);
    for (const tab of viewers.length ? await this.terminalTabs() : []) {
      if (viewers.some((pid) => this.isDescendant(pid, tab.pid))) {
        workspace.revealLeaf(tab.leaf);
        onOpened?.(tab.leaf.getViewState?.()?.state?.instance);
        return true;
      }
    }
    // A restored tab not loaded yet: its registry entry is the job's session (the job id starts it).
    const registry = readRegistry(this.registryFile || REGISTRY_FILE);
    const sessions = new Set(String(registry).split("\n").map((l) => l.split("\t")[2])
      .filter((sid) => sid && sid.startsWith(`${jobId}-`)));
    for (const sid of sessions) if (this.revealSessionTab(sid)) return true;
    return false;
  }

  /** A tab the tab script found to duplicate another one: closed, with a word about it. */
  closeDuplicateTab(leaf, title) {
    if (!leaf || typeof leaf.detach !== "function") return;
    leaf.detach();
    new Notice(this.t("terminal.duplicateClosed", { title: title || "Claude Code" }));
  }

  getVaultPath() {
    const adapter = this.app.vault.adapter;
    return typeof adapter.getBasePath === "function" ? adapter.getBasePath() : "";
  }
}

/** The tab script's registry (agent-registry-lib.zsh): kind, instance, session id, vault, time per line. */
function readRegistry(file) {
  try {
    return fsSync.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** pid → command of every process, as `ps` prints them. */
function listProcesses() {
  try {
    return childProcess.execFileSync("/bin/ps", ["-A", "-o", "pid=,command="],
                                     { encoding: "utf8", timeout: 3000, maxBuffer: 64 << 20 });
  } catch {
    return "";
  }
}

/** Pids of `claude attach <job>` processes in a `ps` listing. */
function attachProcesses(psText, jobId) {
  const out = [];
  for (const line of String(psText).split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m && new RegExp(`(^|/)claude attach ${jobId}$`).test(m[2].trim())) out.push(Number(m[1]));
  }
  return out;
}

/** Tab instances whose recorded session is this one (instance ids are random: no folder check). */
function tabInstancesOf(registry, sessionId, agent) {
  const out = new Set();
  if (!sessionId) return out;
  for (const line of String(registry).split("\n")) {
    const [kind, instance, session] = line.split("\t");
    if (instance && session === sessionId && (!agent || kind === agent)) out.add(instance);
  }
  return out;
}

/**
 * Printable text, line breaks and tabs only. Control characters from the reply field never reach
 * the terminal: Ctrl-C, Esc and escape sequences would control the session.
 */
function cleanInput(text) {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point here
  return String(text).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

export { TerminalMethods, cleanInput, tabInstancesOf, attachProcesses };
