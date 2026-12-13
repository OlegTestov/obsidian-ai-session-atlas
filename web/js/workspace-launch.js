/* exported reserveWorkspaceLaunch, runWorkspaceLaunch -- used by launch dialogs */
// The iframe keeps enough information to ask the same host about a launch after reload.
const WORKSPACE_PENDING_LAUNCH = "atlas.pendingWorkspaceLaunch";
let workspaceLaunchDraft = null;
let workspaceLaunchChecking = false;
let workspaceLaunchInFlight = false;
const workspaceLaunchMemory = new Map();

function pendingWorkspaceLaunch(value) {
  const key = `${WORKSPACE_PENDING_LAUNCH}:${workspaceHost || new URLSearchParams(location.search).get("host") || ""}`;
  try {
    if (value === undefined) return JSON.parse(window.sessionStorage.getItem(key));
    if (value) window.sessionStorage.setItem(key,JSON.stringify(value));
    else window.sessionStorage.removeItem(key);
  } catch {
    if (value === undefined) return workspaceLaunchMemory.get(key) || null;
    workspaceLaunchMemory.set(key,value);
  }
  return null;
}

function workspaceCanCheckLaunch() {
  return workspaceLaunchAttempts;
}

function refreshWorkspaceLaunchControls() {
  const pending = pendingWorkspaceLaunch();
  const inside = $("#newsess")?.open;
  const visible = !!pending && !workspaceLaunchInFlight;
  for (const [box, show] of [[$("#workspace-launch-controls"),!inside],[$("#ns-launch-controls"),inside]]) {
    if (!box) continue;
    box.hidden = !visible || !show;
    if (box.hidden) continue;
    const signature = JSON.stringify([pending.attempt,workspaceCanCheckLaunch(),workspaceLaunchChecking]);
    if (box.dataset.launch === signature) continue;
    box.dataset.launch = signature;
    const check = workspaceButton("checkLaunch",checkWorkspaceLaunch);
    check.hidden = !workspaceCanCheckLaunch();
    check.disabled = workspaceLaunchChecking;
    const start = workspaceButton("startAnother",() => {
      pendingWorkspaceLaunch(null);
      workspaceLaunchDraft = null;
      refreshWorkspaceLaunchControls();
      if (pending.resume) void restoreAll();
      else if (!inside) void openNewSession();
    });
    start.disabled = workspaceLaunchChecking;
    box.replaceChildren(el("span",null,workspaceText("launchUnconfirmed")),check,start);
  }
}

async function reserveWorkspaceLaunch(board, attempt) {
  if (!board) return {lease:null};
  if (workspaceState.skew) throw new Error(workspaceText("reload"));
  const prior = workspaceLaunchDraft?.board === board.id ? workspaceLaunchDraft : null;
  if (prior?.unassigned) return {lease:null};
  const index = prior?.index ?? board.slots.findIndex(item => !workspaceSlotOccupied(item));
  workspaceLaunchDraft = {board:board.id,index};
  if (index < 0 || index >= board.slots.length || workspaceSlotOccupied(board.slots[index])) {
    workspaceLaunchDraft.unassigned = true;
    return {confirmUnassigned:true};
  }
  const result = await commitWorkspaceOps([{op:"lease",board:board.id,index,
    expect:workspaceItemId(board.slots[index]),attempt}]);
  return {lease:result.results[0].item};
}

async function releaseWorkspaceLease(lease, generation) {
  if (!lease || workspaceState.generation !== generation) return;
  for (const board of workspaceBoards()) {
    const index = board.slots.findIndex(item => item?.item === lease && item.lease);
    if (index !== -1) {
      await commitWorkspaceOps([{op:"assign",changes:[workspaceChange(board,index,null)]}],generation);
      break;
    }
  }
}

async function bindWorkspaceLaunch(pending, instance) {
  if (!pending.lease) return;
  if (!instance || workspaceState.generation !== pending.generation || workspaceState.skew) {
    workspaceNotice(workspaceText("launchUnassigned"));
    return;
  }
  workspaceInstances.add(instance);
  const data = await commitWorkspaceOps([{op:"bind-lease",attempt:pending.attempt,item:pending.lease,
    tab:instance,host:workspaceHost}],pending.generation);
  if (data.results[0].unassigned) workspaceNotice(workspaceText("launchUnassigned"));
}

async function finishWorkspaceLaunch(pending, reply) {
  if (!reply) return false;
  if (reply.unknown) {
    pendingWorkspaceLaunch(null);
    workspaceNotice(workspaceText("launchUnknown"));
    return false;
  }
  if (!reply.ok) {
    await releaseWorkspaceLease(pending.lease,pending.generation);
    pendingWorkspaceLaunch(null);
    return false;
  }
  if (workspaceState.revision < 0) await fetchWorkspaces();
  if (pending.resume && reply.instance) {
    const sid = reply.status === "verified" ? reply.sessionId : pending.resume;
    if (sid === pending.resume) await workspaceRestored(sid,reply.instance);
  } else await bindWorkspaceLaunch(pending,reply.instance);
  pendingWorkspaceLaunch(null);
  return true;
}

async function runWorkspaceLaunch(type, payload, pending) {
  const prior = pendingWorkspaceLaunch();
  if (workspaceLaunchInFlight || (prior && prior.attempt !== pending.attempt)) return null;
  pendingWorkspaceLaunch(pending);
  workspaceLaunchInFlight = true;
  refreshWorkspaceLaunchControls();
  try {
    const reply = prior
      ? workspaceCanCheckLaunch() && await requestHostLaunch("check-launch",{attempt:pending.attempt},crypto.randomUUID())
      : await requestHostLaunch(type,{...payload,attempt:pending.attempt,lease:pending.lease ?? null},crypto.randomUUID());
    return reply ? await finishWorkspaceLaunch(pending,reply) : null;
  } finally {
    workspaceLaunchInFlight = false;
    refreshWorkspaceLaunchControls();
  }
}

async function checkWorkspaceLaunch() {
  const pending = pendingWorkspaceLaunch();
  if (!pending || !workspaceCanCheckLaunch() || workspaceLaunchChecking) return;
  workspaceLaunchChecking = true;
  refreshWorkspaceLaunchControls();
  try {
    const reply = await requestHostLaunch("check-launch",{attempt:pending.attempt},crypto.randomUUID());
    if (await finishWorkspaceLaunch(pending,reply)) {
      if (pending.resume) {
        tellTabHost("forget-restorable",{sessionIds:[pending.resume]});
        forgetWorkspaceRestore([pending.resume]);
      } else if ($("#newsess").open) {
        showNewSessionResult(i18n("newsess.previousStarted"));
      }
      void loadActive();
    } else if (reply && !reply.unknown) workspaceNotice(workspaceText("launchUnconfirmed"));
  } catch (error) { workspaceNotice(error.message); }
  finally {
    workspaceLaunchChecking = false;
    refreshWorkspaceLaunchControls();
  }
}
