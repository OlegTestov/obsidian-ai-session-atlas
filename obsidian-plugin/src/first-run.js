// First-start notice: what is on and where to turn it off.
import { Notice } from "obsidian";
import { agentKinds, getAgent } from "./agent-registry";
import { supportsTerminal } from "./agents";

class FirstRunMethods {
  /** Runs once, after the agents check, so the notice names the agents it found. */
  async firstRunSetup(limits = null) {
    if (this._loaded === false) return;
    const cfg = this.readServerConfig() || {};
    const agents = agentKinds.filter(kind => supportsTerminal(kind) && this.agentEnabled(kind)).map(kind => getAgent(kind).label);
    const lines = [];
    const status = await this.atlasRequest("GET", "/api/index-status").catch(() => null);
    const waiting = cfg.llm_enabled !== false && status?.data?.ai_ready?.classify === false;
    if (cfg.llm_enabled !== false) lines.push(this.t(waiting ? "firstRun.aiSetup" : "firstRun.ai"));
    if (limits) lines.push(this.t("firstRun.limits", { file: limits }));
    if (agents.length) lines.push(this.t("firstRun.agents", { agents: agents.join(", ") }));
    const frag = document.createDocumentFragment();
    frag.createEl("div", { text: this.t("firstRun.title"), cls: "session-atlas-first-run-title" });
    const list = frag.createEl("ul", { cls: "session-atlas-first-run-list" });
    for (const line of lines) list.createEl("li", { text: line });
    frag.createEl("div", { text: this.t("firstRun.settings") });
    const notice = new Notice(frag, 0);
    const el = notice.containerEl || notice.messageEl;
    if (el) el.addEventListener("click", () => (waiting ? this.openAiSettings() : this.openOwnSettings()));
    return { lines };
  }

  /** An update turned the limits on: the notice stays until you close it, a click opens the settings. */
  limitsNotice(file) {
    if (this._loaded === false) return;
    const notice = new Notice(this.t("limits.added", { file }), 0);
    const el = notice.containerEl || notice.messageEl;
    if (el) el.addEventListener("click", () => this.openOwnSettings());
  }

  /** Settings scrolled to the AI features: the row there says which agent to install. */
  openAiSettings() {
    this.openOwnSettings();
    let tries = 0;
    const show = () => {
      const row = activeDocument.querySelector(".session-atlas-ai-setup:not(.session-atlas-hidden)");
      if (row) row.scrollIntoView({ block: "center" });
      else if (++tries < 20) window.setTimeout(show, 150);
    };
    window.setTimeout(show, 50);
  }

  openOwnSettings() {
    const setting = this.app && this.app.setting;
    if (!setting || typeof setting.open !== "function") return;
    setting.open();
    if (typeof setting.openTabById === "function") setting.openTabById(this.manifest.id);
  }
}

export { FirstRunMethods };
