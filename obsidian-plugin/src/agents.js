// Agent tabs: the Claude Code and Codex ribbon buttons and sessions launched from the catalog.
// Every agent tab opens through one script (agent-resume-terminal.zsh): the tab has its own id,
// the script remembers which session ran in it and brings it back after an Obsidian restart.
// Mixed into the plugin class.
import { launchBinding } from "./term-launch";
import { agentArgs, agentTabEnv, parseLaunch, terminalAgent } from "./launch-request";
import { writePrivateRuntimeFile } from "./runtime-files";
import { Notice } from "obsidian";
import * as path from "path";
import * as fsSync from "fs";
import { AGENT_VIEW_TYPE } from "./constants";
import { registerAgentIcons } from "./agent-icons";
import { agentKinds, getAgent, supportsTerminal } from "./agent-registry";
import { serverAgentSettings } from "./agent-resolver";
import { agentSetting } from "./settings-model";
import { extractTerminalRuntime } from "./runtime";

const SCRIPT_NAME = "agent-resume-terminal.zsh";
const AGENTS = Object.freeze(Object.fromEntries(agentKinds.map(kind => [kind, getAgent(kind).label])));

function newInstanceId(kind) {
  const random = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
    : Math.random().toString(36).slice(2, 12);
  return `${kind}-${Date.now().toString(36)}-${random}`;
}

class AgentMethods {
  addAgentButtons() {
    registerAgentIcons();
    this.agentRibbons = {};
    this.agentCommandNames = {};
    // A disabled agent has no button and no palette command; enabling applies at once, without a restart.
    for (const kind of agentKinds) {
      if (!supportsTerminal(kind)) continue;
      const { icon, paletteId } = terminalAgent(kind);
      const name = this.t("agent.newSession", { agent: getAgent(kind).label });
      this.agentCommandNames[kind] = name;
      this.agentRibbons[kind] = this.addRibbonIcon(icon, name, () => this.openAgent(kind));
      this.addCommand({ id: paletteId,
                        name,
                        checkCallback: (checking) => {
                          if (!this.agentEnabled(kind)) return false;
                          if (!checking) this.openAgent(kind);
                          return true;
                        } });
    }
    this.refreshAgentButtons();
  }

  /** The user's own choice wins; otherwise what the last check found. Nothing found keeps Claude Code:
   *  its button stays and the environment check in the settings says what is missing. */
  agentEnabled(kind) {
    const agent = getAgent(kind);
    const chosen = (this.settings && this.settings.agents) || {};
    if (typeof chosen[kind] === "boolean") return chosen[kind];
    const found = this.settings && this.settings.agentsFound;
    return found?.[kind] === true || agent.page?.defaultLaunch === true && !agentKinds.some(id => found?.[id]);
  }

  refreshAgentButtons() {
    for (const [kind, el] of Object.entries(this.agentRibbons || {})) {
      if (el && typeof el.toggle === "function") el.toggle(this.agentEnabled(kind));
    }
  }

  /** First start with these settings: arguments already in the files move into the settings
   *  instead of being overwritten with empty ones. Returns true when something was taken. */
  adoptAgentArgs() {
    const dir = path.join(this.dataDir(), "agent-args");
    const found = {};
    for (const kind of agentKinds) {
      try { found[kind] = fsSync.readFileSync(path.join(dir, kind), "utf8").trim(); } catch { found[kind] = ""; }
    }
    this.settings.agentArgs = found;
    return Object.values(found).some(Boolean);
  }

  /** The extra-arguments line goes to the file the tab script reads. */
  writeAgentArgs() {
    const dir = path.join(this.dataDir(), "agent-args");
    for (const kind of agentKinds) {
      const args = agentSetting(this.settings ?? {}, null, kind, "args");
      writePrivateRuntimeFile(dir, kind, String(args ?? "").replace(/[\r\n]+/g, " ").trim() + "\n");
    }
  }

  /** Every start: an agent installed after the plugin gets its button. A failed probe changes nothing. */
  async detectAgents() {
    const shell = await this.shellProbe();
    if (!shell?.PATH) return this.settings.agentsFound || null;
    const overrides = serverAgentSettings(this.settings, this.readServerConfig?.()?.agents);
    const found = Object.fromEntries(agentKinds.map(kind => [kind, !!(overrides[kind]?.bin || shell[kind])]));
    // Up to 2.9.0 the first start saved Codex's probe result as if you had chosen it: drop it once.
    const chosen = this.settings.agents;
    if (!this.settings.agentsFound && chosen && typeof chosen.codex === "boolean") {
      this.settings.agents = Object.assign({}, chosen);
      delete this.settings.agents.codex;
    }
    if (JSON.stringify(found) !== JSON.stringify(this.settings.agentsFound || null)) {
      this.settings.agentsFound = found;
      await this.saveData(this.settings);
    }
    this.refreshAgentButtons();
    return found;
  }

  /** The script from the extracted build; for an install from the repository, the copy in the vault. */
  agentScriptPath() {
    // Saved tabs can load before the old server has shut down. Keep its imports intact.
    const payload = this.embeddedPayload?.();
    const runtime = payload ? extractTerminalRuntime(this, payload) : this.runtimeDir();
    const bundled = path.join(runtime, "scripts", SCRIPT_NAME);
    if (fsSync.existsSync(bundled)) return bundled;
    const vault = this.getVaultPath();
    return vault ? path.join(vault, this.app.vault.configDir, "scripts", SCRIPT_NAME) : "";
  }

  /**
   * An agent tab. Without opts it is the ribbon button: "Claude Code"/"Codex" title, vault folder.
   * opts: {cwd, seed, label} is a session from the catalog, labeled with its title; {group} puts the tab
   * into that session group.
   */
  async openAgent(kind, opts = {}) {
    let leaf, started = false;
    try {
      terminalAgent(kind);
      const script = this.agentScriptPath();
      if (!script || !fsSync.existsSync(script)) {
        new Notice(this.t("agent.noScript", { path: script || SCRIPT_NAME }));
        return false;
      }
      const instance = newInstanceId(kind);
      leaf = this.app.workspace.getLeaf("tab");
      if (!opts.group) this.placeOutsideGroup(leaf);
      const pending = this.pendingAgentLaunches ??= new Map();
      const state = { kind, instance, cwd: opts.cwd || this.getVaultPath(),
        title: (!opts.seed?.prompt && opts.label) || getAgent(kind).label };
      pending.set(instance, { script, seed: opts.seed, attempt: opts.attempt, label: opts.label });
      try {
        await leaf.setViewState({ type: AGENT_VIEW_TYPE, active: true, state });
      } finally {
        pending.delete(instance);
      }
      if (leaf.view && "pty" in leaf.view && !leaf.view.pty) return false;
      started = true;
      opts.onOpened?.(instance);
      if (opts.group) this.joinGroup(leaf, opts.group);
      this.app.workspace.revealLeaf(leaf);
      if (launchBinding(leaf.view)?.status === "failed") return false;
      if (opts.label) new Notice(this.t("terminal.opened", { label: opts.label }));
      return true;
    } catch (error) {
      if (!started) leaf?.detach?.();
      console.error(error);
      new Notice(this.t("terminal.failed", { error: error.message }));
      return false;
    }
  }
}

export { AgentMethods, parseLaunch, agentArgs, agentTabEnv, AGENTS, SCRIPT_NAME, terminalAgent, supportsTerminal };
