// First-start notice. Integrations are installed only after confirmation in settings.
import { Notice } from "obsidian";
import { agentKinds, getAgent } from "./agent-registry";
import { supportsTerminal } from "./agents";

class FirstRunMethods {
  /** Runs once, after the agents check, so the notice names the agents it found. */
  async firstRunSetup() {
    if (this._loaded === false) return;
    const cfg = this.readServerConfig() || {};
    const agents = agentKinds.filter(kind => supportsTerminal(kind) && this.agentEnabled(kind)).map(kind => getAgent(kind).label);
    const lines = [];
    if (cfg.llm_enabled !== false) lines.push(this.t("firstRun.ai"));
    if (agents.length) lines.push(this.t("firstRun.agents", { agents: agents.join(", ") }));
    const frag = document.createDocumentFragment();
    frag.createEl("div", { text: this.t("firstRun.title"), cls: "session-atlas-first-run-title" });
    const list = frag.createEl("ul", { cls: "session-atlas-first-run-list" });
    for (const line of lines) list.createEl("li", { text: line });
    frag.createEl("div", { text: this.t("firstRun.settings") });
    const notice = new Notice(frag, 0);
    const el = notice.containerEl || notice.messageEl;
    if (el) el.addEventListener("click", () => this.openOwnSettings());
    return { lines };
  }

  openOwnSettings() {
    const setting = this.app && this.app.setting;
    if (!setting || typeof setting.open !== "function") return;
    setting.open();
    if (typeof setting.openTabById === "function") setting.openTabById(this.manifest.id);
  }
}

export { FirstRunMethods };
