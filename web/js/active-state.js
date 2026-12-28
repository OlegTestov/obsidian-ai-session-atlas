// Active: state, server polling and the link to the Obsidian plugin.
// Classic script: shares one global scope with the other page files.
/* exported hostHealth, activeUpdated, activeWorkspacePoll, ACTIVE_FILTERS, PERIODS -- used by other page scripts */
/* exported legacyGroupNames, activeFilter, filterUI, layout, layoutUI -- used by other page scripts */
/* exported SEND_TIMEOUT_MS, MAX_ATTACH, lastSignature, composing -- used by other page scripts */
/* exported lastRenderAt, fmtShort, tellTabHost, currentLiveControl, tabFor, heldFor, hostHeld, hostBackground -- used by other page scripts */
/* exported failedActiveSources -- used by active.js */
// --- Active tab --------------------------------------------------------------

function currentLiveControl(s) {
  return !s.stale && !activeRaw.some(card => card.agent === s.agent && card.session_id === s.session_id && card.stale);
}

const ACTIVE_POLL_MS = 2000;
// Tabs and workspaces keep a slower beat: a rebind waits for two polls that agree.
const HOST_POLL_MS = 4500;
let activeSessions = [];
let activeRaw = [];             // sessions as the server sent them; activeSessions adds tab screens
let failedActiveSources = [];
let hostScreens = new Map();    // PTY proxy PID → a Codex tab's screen: {state: waiting | busy | idle, queued}
let hostLaunchBindings = new Map();
let hostHeldBindings = new Map();
let hostTabs = new Map();       // PTY proxy PID → terminal tab title
let hostInlineTabs = new Set(); // PTYs of Atlas-owned terminals that can be shown in a card
let hostHeld = new Map();       // PTY proxy PID → title: the tab closed with the plugin, the process runs
let hostBackground = new Map(); // PTY proxy PID → the Claude Code background job the tab shows
let hostReady = false;          // the plugin answered, so Go to and Close are available
let hostHealth = null;          // {ok, reason} from the plugin: whether the terminal link works
let tabsAskedAt = null;         // when the tabs were requested and no answer has come yet
let activeTimer = null;
let activeLoading = false;
let activeUpdated = null;
let activeWorkspacePoll = 0;
let hostPolledAt = -Infinity;    // performance.now(): a clock set back must not stop the beat

// Active filters: each list allows several values, as in Excel.
const ACTIVE_FILTERS = [
  { key:"domain", label:i18n("active.filter.domain"), hash:"ad" },
  { key:"project", label:i18n("active.filter.project"), hash:"ap" },
  { key:"topic", label:i18n("active.filter.topic"), hash:"at" },
  { key:"period", label:i18n("active.filter.period"), hash:"aw" },
  { key:"group", label:i18n("active.filter.group"), hash:"agi" },
];
const PERIODS = AtlasLogic.PERIODS;
const activeFilter = { domain:new Set(), project:new Set(), topic:new Set(), period:new Set(), group:new Set() };
let legacyGroupNames = [];           // old URLs selected a name, before groups had distinct filter IDs
const filterUI = {};
let activeMode = "full";              // full (the default) | compact
// Columns × rows layout, per view; null means auto.
const layout = { compact: null, full: null };
let layoutUI = null;
const drafts = new Map();             // session id → unfinished reply: survives a poll
const sendState = new Map();          // session id → {note, cls}
const pendingSends = new Map();       // nonce → reply awaiting the terminal host
const SEND_TIMEOUT_MS = 6000;
const attachments = new Map();        // session id → [{path, thumb}]: images for the reply
const MAX_ATTACH = 5;
let lastSignature = "";
let composing = false;                // IME composition in progress
document.addEventListener("compositionstart", () => { composing = true; });
document.addEventListener("compositionend", () => { composing = false; });
let lastRenderAt = 0;
let hostServiceTabs = [];
/* exported hostWorkspaceInstances -- used by workspace slot resolution */
let hostWorkspaceInstances = new Map();

// Short date for the card: the year only when it is not the current one.
function fmtShort(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  const opts = { day:"2-digit", month:"2-digit", hour:"2-digit", minute:"2-digit" };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = "2-digit";
  return d.toLocaleString(I18N.locale(), opts);
}

// Tab buttons only while the plugin is connected: outside Obsidian they have no target.
function tellTabHost(type, payload) {
  if (!hostReady) return false;
  if (payload.sessionId && activeRaw.some(s => s.session_id === payload.sessionId && s.stale)) return false;
  return tellHost(type, payload);
}

window.addEventListener("message", e => {
  if (e.source !== window.parent) return;
  const d = e.data;
  if (d?.source === HOST_SOURCE && d.type === "workspace-from-group") {
    setView("active");
    workspaceFromGroup(d.id, true);
    tellHost("list-tabs", {});
    return;
  }
  if (d && d.source === HOST_SOURCE && d.type === "bg-result") {
    backgroundResult(d.job);
    return;
  }
  if (d && d.source === HOST_SOURCE && d.type === "sent" && pendingSends.has(d.nonce)) {
    const draft = pendingSends.get(d.nonce);
    const { sid, text, paths } = draft;
    pendingSends.delete(d.nonce);
    if (d.ok) {
      draft.acknowledged = true;
      rememberSent(text);
      const clear = (drafts.get(sid) || "") === text;
      if (clear) {
        drafts.delete(sid);
        saveDrafts();
      }
      const files = attachments.get(sid);
      if (files) {
        files.splice(0, files.length, ...files.filter(file => !paths.includes(file.path)));
        if (!files.length) attachments.delete(sid);
      }
      renderThumbs(sid);
      setSendNote(sid, "", "", clear);
      sendState.delete(sid);
      cardPanels.get(sid)?.drawSends?.();
      renderActive(null, true);
      window.setTimeout(loadActive, 1500);        // the status turns to "working"
    } else {
      removeConversationSend(sid, d.nonce);
      setSendNote(sid, i18n("active.notSent", { reason: d.reason || i18n("active.errorWord") }), "bad");
    }
    return;
  }
  if (d && d.source === HOST_SOURCE
      && (handleDialogMessage(d) || handleStopMessage(d) || handleRestoreMessage(d)
          || handleCommandOutput(d))) return;
  if (!d || d.source !== HOST_SOURCE || d.type !== "tabs" || !Array.isArray(d.tabs)) return;
  hostTabs = new Map(d.tabs.filter(t => t && Number.isInteger(t.ptyPid))
    .map(t => [t.ptyPid, String(t.title || "")]));
  hostLaunchBindings = new Map(d.tabs.filter(t => t?.launchState).map(t => [t.ptyPid, t]));
  hostInlineTabs = new Set(d.tabs.filter(t => t?.inline === true && Number.isInteger(t.ptyPid)).map(t => t.ptyPid));
  hostWorkspaceInstances = new Map(d.tabs.filter(t => Number.isInteger(t?.ptyPid) && typeof t.instance === "string")
    .map(t => [t.ptyPid, t.instance]));
  hostScreens = tabScreens(d.tabs);
  hostServiceTabs = d.tabs.filter(t => AtlasLogic.capabilities(t).serviceControls && Number.isInteger(t.ptyPid));
  setCatalogAvailability(Object.fromEntries(AtlasLogic.AGENTS.filter(kind => availabilityKey(kind) &&
    (d.agents?.[kind] || hostServiceTabs.some(tab => tab.agent === kind))).map(kind => [availabilityKey(kind), true])));
  hostBackground = new Map(d.tabs.filter(t => t && Number.isInteger(t.ptyPid) && /^[0-9a-f]{8}$/.test(t.background || ""))
    .map(t => [t.ptyPid, t.background]));
  hostHeld = new Map((Array.isArray(d.held) ? d.held : []).filter(t => t && Number.isInteger(t.ptyPid))
    .map(t => [t.ptyPid, String(t.title || "")]));
  hostHeldBindings = new Map((d.held || []).filter(t => t?.launchState).map(t => [t.ptyPid, t]));
  readTabGroups(d);
  readHostUnread(d);
  activeSessions = screenSessions();
  $("#active-count").textContent = activeSessions.length ? String(activeSessions.length) : "";
  hostReady = true;
  tabsAskedAt = null;
  hostAgents = d.agents && typeof d.agents === "object" ? d.agents : null;
  fillNewSessionAgents($("#ns-agent").value);
  refreshResumeWith();
  // Plugins before 1.5 send no reason: an answer means the link works.
  hostHealth = d.health && typeof d.health === "object"
    ? { ok: !!d.health.ok, reason: typeof d.health.reason === "string" ? d.health.reason : null }
    : { ok: true, reason: null };
  requestDialogs();                      // tabs are known, so the dialogs of waiting sessions can be read
  requestRestorable();                   // and ask what the Obsidian restart closed
  renderRestoreBanner();                 // tabs closed with the plugin are offered back at once
  refreshWorkspaceHost(d);
  void settleWorkspaceBindings();
  renderActive();
});

/** The plugin's tab list → PTY PID of each Codex tab → its screen: {state, queued}. */
function tabScreens(tabs) {
  return new Map(tabs.filter(t => t && Number.isInteger(t.ptyPid) && AtlasLogic.capabilities(t).screenStatus)
    .map(t => [t.ptyPid, { state: typeof t.screen === "string" ? t.screen : null,
                           queued: Array.isArray(t.queued) ? t.queued.filter(q => typeof q === "string") : [] }]));
}

// A Codex session whose tab shows a prompt waits for you: only the screen knows it. The tab's group comes along.
function screenSessions() {
  const sessions = activeRaw.filter(s => AtlasLogic.findAgent(AtlasLogic.agentOf(s))).map(s => {
    const pid = tabFor(s);
    return withTabGroup(withTabScreen(s, pid ? hostScreens.get(pid) : null), pid);
  });
  const represented = new Set(sessions.filter(s => AtlasLogic.capabilities(s).serviceControls && s.pid).map(s => s.pid));
  return sessions.concat(hostServiceTabs.filter(tab => !tab.sessionId && !represented.has(tab.ptyPid)).map(tab =>
    withTabGroup({ agent: tab.agent, service_placeholder: true, session_id: `${tab.agent}-tab-${tab.ptyPid}`,
      title: tab.title || agentName(tab.agent), cwd: tab.cwd, ancestors: [tab.ptyPid], eligibility: {} }, tab.ptyPid)));
}

// The claude process descends from its tab's PTY proxy: look for that PID among the ancestors.
function tabFor(s) {
  if (AtlasLogic.capabilities(s).serviceControls && !s.service_placeholder) {
    return hostServiceTabs.some(tab => tab.ptyPid === s.pid && tab.sessionId === s.session_id) ? s.pid : null;
  }
  return (s.ancestors || []).find(pid => {
    const binding = hostLaunchBindings.get(pid);
    return hostTabs.has(pid) && (!binding || (binding.agent === s.agent
      && (binding.sessionId === s.session_id || binding.launchState !== "verified" || s.pending)));
  }) || null;
}

/** The held PTY the session runs in: its tab closed with the plugin, Go to brings it back. */
function heldFor(s) {
  return (s.ancestors || []).find(pid => {
    const binding = hostHeldBindings.get(pid);
    return hostHeld.has(pid) && (!binding || (binding.agent === s.agent
      && (binding.sessionId === s.session_id || binding.launchState !== "verified")));
  }) || null;
}

registerView("active", { tab: "#view-active", panel: "#active",
                         show: () => rerenderOrder(),
                         refresh: loadActive,
                         hide: () => {
                           for (const panel of cardPanels.values()) panel.suspend?.();
                           lastSignature = "";
                         } });

function needsActiveSnapshot() {
  // The header counter and Quick Jump need one successful response on every entry view.
  return pageVisible() && (state.view === "active" || !activeUpdated);
}

async function loadActive() {
  window.clearTimeout(activeTimer);
  if (activeLoading || !needsActiveSnapshot()) return;
  activeLoading = true;
  let hostDue = true;
  const limitsSeq = markLimitsRequested();
  try {
    // The header needs Codex usage even if the cards are filtered to Claude.
    const data = await api("/api/active?codex_usage=1");
    updateHeaderLimits(data, limitsSeq);
    const previous = activeSessions;
    activeRaw = data.sessions || [];
    failedActiveSources = AtlasLogic.AGENTS.filter(kind => data.poll_health?.[kind] === false);
    const managed = activeRaw.filter(s => AtlasLogic.capabilities(s).serviceControls);
    const health = Object.fromEntries(AtlasLogic.AGENTS.filter(agent => AtlasLogic.capabilities({agent}).serviceControls)
      .map(kind => [kind, data.poll_health?.[kind] !== false && data.service_available?.[kind] === true]));
    reconcileOpenCode(managed.filter(s => health[s.agent] !== false), health);
    activeSessions = screenSessions();
    replacePendingSlots(previous, activeSessions);
    for (const sid of conversationSends.keys()) {
      if (!activeSessions.some(s => s.session_id === sid)) conversationSends.delete(sid);
    }
    recentClosed = data.recent_closed || [];
    backgroundJobs = (data.background_jobs || []).filter(j => j && /^[0-9a-f]{8}$/.test(j.job_id || ""));
    pruneBackgroundNotes();
    AtlasLogic.pruneClosedNotes(closedNotes, recentClosed.map(c => c.session_id), Date.now());
    activeUpdated = new Date();
    hostDue = performance.now() - hostPolledAt >= HOST_POLL_MS;
    if (hostDue) {
      hostPolledAt = performance.now();
      activeWorkspacePoll++;
      if (state.view === "active") void syncWorkspaces();
    }
  } catch (e) {
    // If the server is down, cards stay as they are and the banner on top reports it.
    if (!serverDown || !activeSessions.length) {
      const grid = $("#active-grid");
      grid.replaceChildren(el("p", "empty", i18n("active.error", { msg: e.message })));
      mountCardPanels(grid);
    }
  } finally {
    activeLoading = false;
    if (needsActiveSnapshot()) activeTimer = window.setTimeout(loadActive, ACTIVE_POLL_MS);
  }
  $("#active-count").textContent = activeSessions.length ? String(activeSessions.length) : "";
  if (EMBEDDED && hostDue) {                  // the answer arrives as a message and redraws the cards
    if (!tabsAskedAt) tabsAskedAt = Date.now();
    tellHost("list-tabs", {});
  }
  renderActive();
  refreshCardPanels();
}
