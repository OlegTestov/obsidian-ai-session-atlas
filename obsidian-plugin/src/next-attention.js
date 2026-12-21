// "Go to the next session that needs you": walks the open tabs with a question or an unread answer.
import { Notice } from "obsidian";
import { AGENT_VIEW_TYPE } from "./constants";

/**
 * tabs: [{leaf, waiting, since}]. Questions come first because they block the agent, then unread
 * answers; the longest wait leads. Repeating the command from a tab in the list moves past it.
 */
function nextAttention(tabs, current) {
  const time = (tab) => (Number.isFinite(tab.since) ? tab.since : Infinity);
  const order = [...tabs].sort((a, b) => Number(b.waiting) - Number(a.waiting)
    || (time(a) === time(b) ? 0 : time(a) - time(b)));
  const at = order.findIndex((tab) => tab.leaf === current);
  const next = order[(at + 1) % order.length];
  return next && next.leaf !== current ? next.leaf : null;
}

class NextAttentionMethods {
  attentionTabs() {
    const open = new Set(this.app.workspace.getLeavesOfType(AGENT_VIEW_TYPE));
    const tabs = [];
    for (const [leaf, ids] of this.leafSessions || []) {
      if (!open.has(leaf)) continue;
      const waiting = ids.filter((id) => this.lastActivity?.get(id) === "waiting");
      const wanted = waiting.length ? waiting : ids.filter((id) => this.unread?.has(id));
      if (!wanted.length) continue;
      const times = wanted.map((id) => this.lastStop?.get(id)).filter(Number.isFinite);
      tabs.push({ leaf, waiting: waiting.length > 0, since: times.length ? Math.min(...times) : NaN });
    }
    return tabs;
  }

  goToNextAttention() {
    const leaf = nextAttention(this.attentionTabs(), this.activeLeaf());
    if (!leaf) {
      new Notice(this.t("next.none"));
      return;
    }
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    this.app.workspace.revealLeaf(leaf);
  }
}

export { NextAttentionMethods, nextAttention };
