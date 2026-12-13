// Restore after an Obsidian restart, which ends every process in terminal tabs. The plugin remembers
// which sessions were open in its tabs and, after start, offers to bring back those that are not
// alive. A session closed while Obsidian was running drops off the list by itself.
import { AGENT_VIEW_TYPE, HOST_SOURCE, VIEW_TYPE } from "./constants";
import { canRestoreTerminal, getAgentAdapter, validId } from "./agent-registry";

const RESTORE_MAX_AGE_MS = 3 * 24 * 3600 * 1000;
const RESTORE_REFRESH_MS = 3600 * 1000;
// After Obsidian starts, agent tabs bring their sessions back themselves within a few seconds.
// The list is not served before this delay: it would offer a session that is already coming back,
// and two processes would end up on one transcript.
const RESTORE_GRACE_MS = 20000;

const freshRestore = (row, now) => now - (row.at || 0) < RESTORE_MAX_AGE_MS;
const restoreKey = row => `${row.agent}:${row.session_id}`;
const restoreRows = rows => Array.isArray(rows)
  ? rows.filter(row => row && typeof row === "object").map(row => ({ ...row, agent: row.agent ?? "claude" }))
  : [];

class RestoreMethods {
  saveAtlasLayoutOnQuit(tasks) {
    const { workspace } = this.app;
    if (!workspace.getLeavesOfType(AGENT_VIEW_TYPE).length && !workspace.getLeavesOfType(VIEW_TYPE).length) return;
    tasks.add(async () => {
      try { await workspace.requestSaveLayout().run(); }
      catch (error) { console.error("AI Session Atlas: could not save workspace on quit", error); }
    });
  }

  /** Before the first poll: what was open last time are candidates until it is clear which are alive. */
  initRestore() {
    this.restorable = restoreRows(this.settings?.openSessions).filter(row => canRestoreTerminal(row.agent));
    this.restorePending = new Set(this.restorable.filter(row =>
      getAgentAdapter(row.agent)?.restoreCandidate && validId(row.agent, row.session_id)));
    this.restoreChecked = false;
  }

  /** Every poll: live candidates are dropped, sessions open in tabs are remembered. */
  async trackOpenSessions(sessions, now = Date.now(), pollHealth = {}) {
    const alive = new Set(sessions.map(restoreKey));
    this.restorable = (this.restorable || []).filter(x => pollHealth[x.agent] === false
      || (!alive.has(restoreKey(x)) && freshRestore(x, now)));
    if (this.restorePending?.size) await this.resolveRestoreCandidates(alive, pollHealth);
    this.restoreChecked = true;
    const saved = (this.settings && this.settings.openSessions) || [];
    const open = restoreRows(saved).filter(row => pollHealth[row.agent] === false);
    for (const s of sessions) {
      const { agent } = s;
      if (s.stale || !agent || !canRestoreTerminal(agent)) continue;
      // A process held without a tab (the plugin was toggled) is still ours: an Obsidian restart
      // would end it, and it must be offered back like an open tab.
      if ((await this.tabForSession(s)) || this.heldForSession(s)) {
        open.push({ session_id: s.session_id, title: String(s.title || "").slice(0, 200), at: now,
                    agent });
      }
    }
    const previous = new Map(restoreRows(saved).map(row => [restoreKey(row), row]));
    let changed = open.length !== saved.length;
    // Refresh a tab's saved timestamp at most once per hour, even when other tabs open or close.
    for (const row of open) {
      const old = previous.get(restoreKey(row));
      if (Number.isFinite(old?.at) && now - old.at < RESTORE_REFRESH_MS) row.at = old.at;
      else changed = true;
    }
    if (changed) {
      this.settings.openSessions = open;
      await this.saveData(this.settings);
    }
  }

  async resolveRestoreCandidates(alive, pollHealth = {}) {
    const pending = this.restorePending;
    const rows = this.restorable.filter(row => pending.has(row) && pollHealth[row.agent] !== false);
    const answers = new Map(await Promise.all(rows.map(async row =>
      [row, await this.fetchAtlasJson("/api/session/restore-candidate?" + new URLSearchParams({ kind: row.agent, session_id: row.session_id }))])));
    const candidates = new Map();
    this.restorePending = new Set();
    for (const row of this.restorable) {
      if (pollHealth[row.agent] === false) {
        candidates.set(restoreKey(row), row);
        if (pending.has(row)) this.restorePending.add(row);
        continue;
      }
      const result = answers.get(row);
      let candidate = row;
      if (result) {
        if (!result.session_id) continue;       // an orphaned child cannot be resumed
        candidate = { ...row, session_id: result.session_id, title: result.title || row.title };
      } else if (pending.has(row)) {
        this.restorePending.add(row);          // the server was unavailable, retry on the next poll
      }
      const key = restoreKey(candidate);
      if (!alive.has(key) && (!candidates.has(key) || result?.title)) candidates.set(key, candidate);
    }
    this.restorable = [...candidates.values()];
  }

  workspaceRestoreCandidates(now = Date.now()) {
    return (this.restorable || []).filter(row => freshRestore(row, now)).map(row => row.session_id);
  }

  replyRestorable(target) {
    if (!target || typeof target.postMessage !== "function") return;
    target.postMessage({
      source: HOST_SOURCE,
      type: "restorable",
      ready: !!this.restoreChecked && Date.now() - (this.loadedAt || 0) >= RESTORE_GRACE_MS,
      sessions: (this.restorable || []).filter(row => freshRestore(row, Date.now()) && !this.restorePending?.has(row))
        .map(({ session_id, title, at, agent }) => ({ session_id, title, at, agent })),
    }, this.atlasOrigin());
  }

  /** Restored or declined: forget these (or all, when no list is passed). */
  forgetRestorable(ids) {
    const drop = Array.isArray(ids) ? new Set(ids.filter((x) => typeof x === "string")) : null;
    this.restorable = drop ? (this.restorable || []).filter((x) => !drop.has(x.session_id)) : [];
  }
}

export { RestoreMethods, RESTORE_MAX_AGE_MS, RESTORE_GRACE_MS };
