/* exported workspaceLaunchAttempts, workspaceChange, workspaceNewItem, workspaceFor -- used by workspace controls */
/* exported liveWorkspaceTab, workspaceSlotOccupied, workspaceSessions, refreshWorkspaceHost, forgetWorkspaceRestore, settleWorkspaceBindings, workspaceRestored -- used by Active */
// Join the shared live feed with the terminals this vault owns.
let workspaceHost = null;
let workspaceInstances = new Set();
let workspaceRestoreCandidates = new Set();
let workspaceLaunchAttempts = false;
let workspaceBindingPoll = new Map();
let workspaceHostPoll = -1;
let workspaceObservedPoll = -1;
let workspaceBindingWrite = null;

const workspaceItemId = item => item?.item ?? null;
const workspaceItems = () => workspaceBoards().flatMap(board => board.slots.filter(Boolean));
const workspaceTab = session => hostWorkspaceInstances.get(tabFor(session)) || null;
const ownsWorkspaceTab = item => item.tab && (item.host === workspaceHost || item.host == null);
const liveWorkspaceTab = item => ownsWorkspaceTab(item) && workspaceInstances.has(item.tab);
const workspaceSessionId = session => session.pending || session.service_placeholder ? null : session.session_id;
const workspaceChange = (board,index,value) => ({board:board.id,index,expect:workspaceItemId(board.slots[index]),value});

function workspaceTabItems(items, host) {
  const tabs = new Map();
  for (const item of items) {
    if (!item.tab) continue;
    const prior = tabs.get(item.tab);
    // A snapshot from an older server can contain both a migrated and an adopted item.
    if (!prior || (item.host != null && (prior.host == null || (prior.host !== host && item.host === host)))) {
      tabs.set(item.tab,item);
    }
  }
  return tabs;
}

function workspaceRef(session) {
  const tab = workspaceTab(session);
  return !workspaceSessionId(session) && tab ? `atlas-tab:${tab}` : session.session_id;
}

function workspaceNewItem(session) {
  const tab = workspaceHost || session.service_placeholder ? workspaceTab(session) : null;
  const id = workspaceSessionId(session) || (!tab && !session.service_placeholder ? session.session_id : null);
  return tab || id ? {new:{host:tab ? workspaceHost : null, tab, session:id}} : null;
}

function workspaceSession(reference, sessions = activeSessions) {
  if (!reference) return undefined;
  if (typeof reference === "string") return sessions.find(session => workspaceRef(session) === reference || session.session_id === reference);
  return workspaceCardMap(sessions).get(reference.item);
}

function workspaceCardMap(sessions = activeSessions) {
  const byTab = new Map();
  const bySession = new Map(sessions.map(session => [session.session_id,session]));
  for (const session of sessions) {
    const tab = workspaceTab(session);
    if (tab && (!byTab.has(tab) || workspaceSessionId(session))) byTab.set(tab,session);
  }
  const items = workspaceItems();
  const tabItems = workspaceTabItems(items,workspaceHost);
  const matches = new Map();
  const shownSessions = new Set();
  const shownTabs = new Set();
  const match = (item, session) => {
    if (!session || shownSessions.has(session.session_id)) return;
    const tab = workspaceTab(session);
    if (tab && shownTabs.has(tab)) return;
    matches.set(item.item, session);
    shownSessions.add(session.session_id);
    if (tab) shownTabs.add(tab);
  };
  for (const item of tabItems.values()) if (ownsWorkspaceTab(item)) match(item,byTab.get(item.tab));
  for (const item of items) {
    if (item.tab && tabItems.get(item.tab) !== item) continue;
    if (!liveWorkspaceTab(item) && !matches.has(item.item)) match(item,bySession.get(item.session));
  }
  return matches;
}

function workspaceFor(reference) {
  const session = activeSessions.find(s => workspaceRef(s) === reference || s.session_id === reference);
  const matches = session && workspaceCardMap();
  for (const board of workspaceBoards()) {
    const index = board.slots.findIndex(item => item &&
      (matches ? matches.get(item.item) === session : item.session === reference));
    if (index >= 0) return {board,index};
  }
  return null;
}

function workspaceSlotHold(item) {
  if (item?.lease && item.lease.expires * 1000 >= Date.now()) return "startingSession";
  if (item?.session && (item.host == null || item.host === workspaceHost)
      && workspaceRestoreCandidates.has(item.session) && !workspaceSession(item)) return "waitingRestore";
  return null;
}

function workspaceSlotOccupied(item) {
  if (!item) return false;
  const primary = item.tab && workspaceTabItems(workspaceItems(),workspaceHost).get(item.tab);
  if (primary && primary !== item) return false;
  return !!(workspaceSlotHold(item) || liveWorkspaceTab(item) || workspaceSession(item));
}

function workspaceSessions(board, visible) {
  const ids = new Set(visible.map(session => session.session_id));
  const cards = workspaceCardMap();
  return board.slots.map(item => cards.get(workspaceItemId(item))).filter(session => session && ids.has(session.session_id));
}

function refreshWorkspaceHost(data) {
  const host = data.workspaceHost || null;
  if (host !== workspaceHost) {
    workspaceBindingPoll.clear();
    workspaceObservedPoll = -1;
  }
  workspaceHostPoll = activeWorkspacePoll;
  workspaceHost = host;
  const legacy = Array.isArray(data.workspaceReservations) ? data.workspaceReservations : [];
  workspaceInstances = new Set(data.workspaceInstances || [
    ...hostWorkspaceInstances.values(), ...legacy.filter(s => s.startsWith("atlas-tab:")).map(s => s.slice(10)),
  ]);
  workspaceRestoreCandidates = new Set(data.restoreCandidates || legacy.filter(s => !s.startsWith("atlas-tab:")));
  workspaceLaunchAttempts = data.launchAttempts === 1;
  refreshWorkspaceEditor(true);
  refreshWorkspaceLaunchControls();
}

function forgetWorkspaceRestore(ids) {
  for (const id of ids) workspaceRestoreCandidates.delete(id);
  refreshWorkspaceEditor();
  renderActive(null,true);
}

function workspaceRebindPlan(items, host, instances, sessions) {
  if (!host) return [];
  const claimed = new Set();
  const tabItems = workspaceTabItems(items,host);
  const liveSessions = new Set([...sessions.values()].filter(Boolean));
  const bySession = new Map(items.filter(item => item.session).map(item => [item.session,item]));
  const ops = new Map();
  const own = item => item.host == null || item.host === host;
  const op = (item, tab, session) => ({op:"rebind",host,item:item.item,
    from:{tab:item.tab,session:item.session},to:{tab,session}});
  for (const item of tabItems.values()) {
    if (!own(item) || !instances.has(item.tab)) continue;
    claimed.add(item.tab);
    if (item.host == null) ops.set(item.item,op(item,item.tab,item.session));
    const session = sessions.get(item.tab);
    if (session == null || session === item.session) continue;
    const donor = bySession.get(session);
    const update = op(item,item.tab,session);
    if (donor && donor !== item) {
      if (!own(donor) || instances.has(donor.tab)) continue;
      ops.set(donor.item,{...op(donor,donor.tab,null),requires:{item:item.item,from:update.from}});
    }
    ops.set(item.item,update);
  }
  const tabBySession = new Map([...sessions].filter(([,id]) => liveSessions.has(id)).map(([tab,id]) => [id,tab]));
  for (const item of items) {
    const tab = tabBySession.get(item.session);
    if (!own(item) || !instances.has(tab) || tabItems.has(tab) || claimed.has(tab)
        || instances.has(item.tab) || ops.has(item.item)) continue;
    claimed.add(tab);
    ops.set(item.item,{...op(item,tab,item.session),immediate:!!item.tab});
  }
  return [...ops.values()].sort((a,b) => Number(!!b.requires) - Number(!!a.requires)
    || Number(!sessions.has(a.to.tab)) - Number(!sessions.has(b.to.tab)));
}

function debounceWorkspaceRebinds(ops, pending) {
  const previous = new Map(pending);
  pending.clear();
  return ops.filter(({item,immediate,...op}) => {
    const signature = JSON.stringify(op);
    pending.set(item,signature);
    return immediate || previous.get(item) === signature;
  });
}

async function settleWorkspaceBindings() {
  if (workspaceBindingWrite || workspaceState.skew || workspaceState.revision < 0
      || !workspaceHost || workspaceHostPoll !== activeWorkspacePoll || workspaceObservedPoll === workspaceHostPoll) return;
  workspaceObservedPoll = workspaceHostPoll;
  const sessions = new Map(activeSessions.map(session => [workspaceTab(session),workspaceSessionId(session)])
    .filter(([tab,id]) => tab && id));
  const ops = debounceWorkspaceRebinds(
    workspaceRebindPlan(workspaceItems(),workspaceHost,workspaceInstances,sessions),workspaceBindingPoll);
  if (!ops.length) return;
  workspaceBindingWrite = commitWorkspaceOps(ops);
  try { await workspaceBindingWrite; } catch { /* The next host poll recomputes from current state. */ }
  finally { workspaceBindingWrite = null; }
}

async function workspaceRestored(sid, tab) {
  if (!workspaceHost || !tab || workspaceState.skew) return;
  workspaceInstances.add(tab);
  const item = workspaceItems().find(slot => slot.session === sid && (slot.host == null || slot.host === workspaceHost));
  if (!item || item.tab === tab && item.host === workspaceHost) return;
  await commitWorkspaceOps([{op:"rebind",host:workspaceHost,item:item.item,
    from:{tab:item.tab,session:item.session},to:{tab,session:sid}}]);
}
