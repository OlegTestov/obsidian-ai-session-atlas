// Saved boards are shared by Atlas windows. Which board is open belongs to the view's hash.
/* exported currentWorkspace, activeLayout, setWorkspaceFromHash, writeWorkspaceHash, syncWorkspaces -- used by Active */
/* exported workspaceGrid, workspaceSessions, workspaceFor, chooseWorkspace, workspaceBoard, workspaceBoards, saveWorkspaces -- used by the grid and editor */
/* exported workspaceRef, workspaceSession, workspaceMove, workspacePendingChanged, workspaceNewSession -- used by the editor and session launch */
/* exported commitWorkspaceOps -- shared by the workspace controls */
/* exported workspaceText, workspaceButton, workspaceSlotLabel, workspaceNotice, workspaceState -- shared with the editor */
const workspaceState = { revision: -1, boards: [], id: null, generation: null, recovery: null };
const retiredWorkspaceGenerations = new Set();
const WORKSPACE_RETIRED_GENERATION_LIMIT = 20;
const workspaceScroll = new Map();
let workspaceLoading = false;

const workspaceText = (key, vars) => i18n(`workspace.${key}`, vars);
const workspaceBoards = () => workspaceState.boards;
const workspaceBoard = id => workspaceBoards().find(board => board.id === id);
const currentWorkspace = () => workspaceBoard(workspaceState.id);
const activeLayout = () => {
  const board = currentWorkspace();
  return board ? { c: board.columns, r: board.rows } : layout[activeMode];
};

function setWorkspaceFromHash(params) {
  workspaceState.id = params.get("ws");
}

function writeWorkspaceHash(params) {
  if (workspaceState.id) params.set("ws", workspaceState.id);
}

function chooseWorkspace(id, focus = false) {
  if (id && !workspaceBoard(id)) return;
  const grid = $("#active-grid");
  if (id !== workspaceState.id) {
    workspaceScroll.set(workspaceState.id, grid.scrollTop);
    workspaceState.id = id;
    workspaceNotice("");
    writeHash();
    closeFilters();
    refreshLayoutButton();
    renderActive(null, true);
    grid.scrollTop = workspaceScroll.get(id) || 0;
  }
  if (focus) $("#workspace-tabs").querySelector('[aria-current="page"]')?.focus();
}

function applyWorkspaces(data) {
  const { generation = null, revision, boards, recovery = null, build } = data;
  if (!Number.isInteger(revision) || !Array.isArray(boards) || retiredWorkspaceGenerations.has(generation)) return false;
  const skew = window.ATLAS_BUILD !== undefined && build !== window.ATLAS_BUILD;
  const buildChanged = skew !== workspaceState.skew;
  workspaceState.skew = skew;
  if (generation === workspaceState.generation) {
    if (revision < workspaceState.revision) return buildChanged;
    if (revision === workspaceState.revision) {
      if (!workspaceState.recovery || recovery) return buildChanged;
      workspaceState.recovery = null;
      return true;
    }
  } else if (workspaceState.revision >= 0) {
    retiredWorkspaceGenerations.add(workspaceState.generation);
    if (retiredWorkspaceGenerations.size > WORKSPACE_RETIRED_GENERATION_LIMIT) {
      retiredWorkspaceGenerations.delete(retiredWorkspaceGenerations.values().next().value);
    }
  }
  Object.assign(workspaceState,{generation,revision,boards,recovery});
  if (workspaceState.id && !currentWorkspace()) {
    workspaceState.id = null;
    writeHash();
  }
  refreshLayoutButton();
  return true;
}

async function fetchWorkspaces() {
  const generation = workspaceState.generation;
  const data = await api("/api/workspaces");
  // Another request may already have recovered the layout while this GET was in flight.
  if (generation !== workspaceState.generation && (data.generation ?? null) !== workspaceState.generation) return false;
  return applyWorkspaces(data);
}

async function syncWorkspaces() {
  if (workspaceLoading) return;
  workspaceLoading = true;
  try {
    if (await fetchWorkspaces()) renderActive(null, true);
    refreshWorkspaceEditor();
    void settleWorkspaceBindings();
  } catch { /* keep the last known layout, and let Active's next poll retry */ }
  finally { workspaceLoading = false; }
}

async function commitWorkspaceOps(ops, generation = workspaceState.generation) {
  if (workspaceState.skew) throw new Error(workspaceText("reload"));
  if (generation !== workspaceState.generation || workspaceState.revision < 0) {
    throw Object.assign(new Error(workspaceText("stale")), {status:409});
  }
  const adopt = snapshot => {
    if (snapshot && applyWorkspaces(snapshot)) renderActive(null, true);
    refreshWorkspaceEditor();
  };
  try {
    const data = await api("/api/workspaces/ops", {generation,build:window.ATLAS_BUILD,ops});
    if (data.generation !== workspaceState.generation) throw new Error(workspaceText("stale"));
    adopt(data);
    return data;
  } catch (error) {
    if (error.snapshot) adopt(error.snapshot);
    else if (error.status === 409 || error.status === 410) await syncWorkspaces();
    throw error;
  }
}

function workspaceGrid(board, shown) {
  const grid = el("div", `agrid workspace-grid${activeMode === "full" ? " full" : ""} c${board.columns} r${board.rows}`);
  const cards = workspaceCardMap();
  const visible = new Set(shown.map(session => session.session_id));
  board.slots.forEach((item, index) => {
    const session = cards.get(workspaceItemId(item));
    if (session && visible.has(session.session_id)) {
      const card = activeCard(session);
      card.dataset.workspaceSlot = String(index);
      grid.appendChild(card);
      return;
    }
    const slot = el("div", "workspace-empty");
    slot.dataset.workspaceSlot = String(index);
    if (session) {
      slot.append(workspaceButton("showHidden", () => unhideCard(session.session_id)));
    } else if (workspaceSlotOccupied(item)) {
      slot.classList.add("held");
      slot.append(...workspaceHeldContents(board,index));
    } else {
      const add = workspaceButton("add", () => openWorkspaceManager({boardId:board.id,index}));
      add.disabled = workspaceState.skew;
      add.setAttribute("aria-label", workspaceText("addHere", {place:workspaceSlotLabel(board,index)}));
      slot.append(add);
    }
    grid.appendChild(slot);
  });
  return grid;
}

function workspaceHeldContents(board, index) {
  const item = board.slots[index];
  const hold = workspaceSlotHold(item);
  const label = el("span", "ws-meta", workspaceText(hold || "reserved"));
  if (!hold && !liveWorkspaceTab(item)) return [label];
  const release = workspaceButton("releaseSlot", async () => {
    try { await recordWorkspaceOps([{op:"assign",changes:[workspaceChange(board,index,null)]}]); }
    catch (error) { workspaceNotice(error.message); }
  });
  release.disabled = workspaceState.skew;
  return [label,release];
}

function workspaceSlotLabel(board, index) {
  return workspaceText("slot", {workspace:board.name,n:index + 1});
}

function workspaceButton(key, run, className) {
  const button = el("button", className, workspaceText(key));
  button.type = "button";
  button.addEventListener("click", run);
  return button;
}

function workspaceNotice(message) {
  $("#workspace-notice").textContent = message;
}
