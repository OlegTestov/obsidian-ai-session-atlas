// Workspace manager and its placement controls.
/* exported openWorkspaceManager -- used by Active */
let manager = null;
const WORKSPACE_HISTORY_ARROW = [["path", {d:"M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-2"}]];

function openWorkspaceManager(target = null) {
  if (manager?.dialog.open || workspaceState.skew) return;
  const dialog = workspaceModal(workspaceText("title"), "ws-manager");
  const create = workspaceButton("new", () => openWorkspaceEditor(), "primary");
  dialog.querySelector("header").lastChild.before(create);
  const status = el("p", "ws-status");
  status.setAttribute("role", "status");
  const clear = workspaceButton("clearSelection", () => managerSelect(null));
  const undo = workspaceButton("undo", () => void stepWorkspaceHistory(false));
  const redo = workspaceButton("redo", () => void stepWorkspaceHistory(true));
  for (const button of [undo, redo]) {
    button.title = button.textContent;
    button.setAttribute("aria-label", button.textContent);
    button.replaceChildren(svgIcon(WORKSPACE_HISTORY_ARROW));
  }
  const history = el("div", "ws-history-actions");
  history.append(undo, redo);
  const bar = el("div", "ws-interaction");
  bar.append(status,clear,history);
  const filter = el("input");
  filter.type = "search";
  filter.placeholder = workspaceText("find");
  filter.setAttribute("aria-label", workspaceText("findUnassigned"));
  filter.addEventListener("input", drawWorkspacePool);
  const pool = el("section", "ws-pool");
  const poolHeader = el("header", "ws-board-header");
  const poolTitle = el("h4", null, workspaceText("unassigned"));
  poolTitle.id = "ws-unassigned";
  const count = el("span", "ws-meta");
  poolHeader.append(poolTitle,count);
  pool.setAttribute("aria-labelledby", poolTitle.id);
  const returnButton = workspaceButton("returnSession", () => void managerMove(manager.selection?.ref, null));
  returnButton.setAttribute("aria-label", workspaceText("returnUnassigned"));
  const sessions = el("div", "ws-unassigned");
  pool.append(poolHeader,returnButton,filter,sessions);
  const boards = el("div", "ws-board-list");
  const columns = el("div", "ws-columns");
  columns.append(pool,boards);
  dialog.append(bar,columns);
  manager = {dialog, status, filter, count, sessions, boards, returnButton, clear, undo, redo,
    selection:target, dragged:null, drop:null, signature:null, busy:false};
  bindWorkspaceDrop(pool, () => void managerMove(manager.dragged, null), () => !!workspaceFor(manager.dragged));
  dialog.addEventListener("close", () => { if (manager?.dialog === dialog) manager = null; }, {once:true});
  dialog.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !manager.selection || (event.target === filter && filter.value)) return;
    event.preventDefault();
    managerSelect(null);
  });
  refreshWorkspaceEditor();
  managerSelect(target);
  dialog.showModal();
  filter.focus();
}

const workspaceSessionTitle = session => session.pending
  ? i18n("active.pendingTitle", {agent:agentName(AtlasLogic.agentOf(session))}) : session.title || session.session_id;
const workspaceSessionDetail = session => [agentName(AtlasLogic.agentOf(session)), ...(session.projects || [])].join(" · ");

function refreshWorkspaceEditor(tabsUpdated = false) {
  if (tabsUpdated && workspaceGroupRequest) workspaceGroupRequest.waitForTabs = false;
  maybeOpenWorkspaceGroup();
  if (!manager) return;
  const signature = JSON.stringify([workspaceState.generation, workspaceState.revision, workspaceState.skew, workspaceBoards().map(board => board.slots.map(item => workspaceSlotHold(item) || workspaceSlotOccupied(item))), activeSessions.map(s =>
    [s.session_id, s.title, s.projects, AtlasLogic.agentOf(s), workspaceRef(s)])]);
  if (manager.dragged || manager.busy) return;
  if (signature === manager.signature) { paintWorkspaceSelection(); return; }
  manager.signature = signature;
  const focused = document.activeElement?.dataset.wsRef;
  drawWorkspacePool();
  drawWorkspaceBoards();
  paintWorkspaceSelection();
  if (focused) manager.dialog.querySelector(`[data-ws-ref="${CSS.escape(focused)}"]`)?.focus({preventScroll:true});
}

function drawWorkspacePool() {
  if (!manager) return;
  const query = manager.filter.value.trim().toLocaleLowerCase(I18N.lang());
  const assigned = new Set(workspaceCardMap().values());
  const unassigned = activeSessions.filter(s => !assigned.has(s));
  const matches = unassigned.filter(s => `${workspaceSessionTitle(s)} ${workspaceSessionDetail(s)}`
    .toLocaleLowerCase(I18N.lang()).includes(query));
  manager.count.textContent = String(unassigned.length);
  manager.sessions.replaceChildren(...(matches.length ? matches.map(s => workspaceSessionButton(s)) :
    [el("p", "ws-meta", workspaceText(unassigned.length ? "nothingFound" : "allPlaced"))]));
  paintWorkspaceSelection();
}

function drawWorkspaceBoards() {
  const matches = workspaceCardMap();
  manager.boards.replaceChildren(...workspaceBoards().map(board => {
    const section = el("section", "ws-board");
    section.dataset.board = board.id;
    const header = el("header", "ws-board-header");
    const name = el("div");
    const title = el("h4", null, board.name);
    title.id = `ws-board-${board.id}`;
    section.setAttribute("aria-labelledby", title.id);
    const used = board.slots.filter(workspaceSlotOccupied).length;
    name.append(title,el("p", "ws-meta", workspaceText("layout", {columns:board.columns, rows:board.rows, used, total:board.slots.length})));
    header.append(name,workspaceButton("settings", () => openWorkspaceEditor(board.id)));
    const slots = el("div", `ws-slots c${board.columns}`);
    board.slots.forEach((item,index) => {
      const session = matches.get(workspaceItemId(item));
      const reserved = !session && workspaceSlotOccupied(item);
      const slot = el("div", "ws-slot" + (session || reserved ? " occupied" : ""));
      slot.dataset.slot = String(index);
      const number = el("span", "ws-position", String(index + 1));
      number.setAttribute("aria-hidden", "true");
      if (reserved) {
        slot.append(number, ...workspaceHeldContents(board,index));
        bindWorkspaceDrop(slot, () => void managerMove(manager.dragged,board.id,index));
        slots.appendChild(slot);
        return;
      }
      const activate = () => managerActivate(board.id,index,session && workspaceRef(session));
      slot.append(number,session ? workspaceSessionButton(session,board.id,index)
        : workspaceButton("add", activate, "ws-add"));
      slot.addEventListener("click", e => { if (!e.target.closest("button")) activate(); });
      bindWorkspaceDrop(slot, () => void managerMove(manager.dragged,board.id,index));
      slots.appendChild(slot);
    });
    section.append(header,slots);
    return section;
  }));
}

function workspaceSessionButton(session, boardId, index) {
  const ref = workspaceRef(session);
  const title = workspaceSessionTitle(session);
  const detail = workspaceSessionDetail(session);
  const button = workspaceAction("", () => managerActivate(boardId,index,ref), "ws-item");
  const handle = el("span", "ws-handle", "⋮⋮");
  handle.setAttribute("aria-hidden", "true");
  button.append(el("span", "ws-title", title),el("small", null, detail),handle);
  button.title = title;
  button.setAttribute("aria-description", detail);
  button.dataset.wsRef = ref;
  button.draggable = true;
  button.addEventListener("dragstart", event => {
    managerSelect(null);
    manager.dragged = ref;
    event.dataTransfer.setData("text/plain", title);
    event.dataTransfer.effectAllowed = "move";
    button.classList.add("ws-dragged");
  });
  button.addEventListener("dragend", () => {
    button.classList.remove("ws-dragged");
    clearWorkspaceDrop();
    refreshWorkspaceEditor();
  });
  return button;
}

function bindWorkspaceDrop(target, run, allowed = () => true) {
  target.addEventListener("dragover", event => {
    if (!manager?.dragged || !allowed()) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (manager.drop !== target) {
      manager.drop?.removeAttribute("data-drop");
      manager.drop = target;
      target.setAttribute("data-drop", "");
    }
  });
  target.addEventListener("dragleave", event => {
    if (manager?.drop === target && !target.contains(event.relatedTarget)) {
      target.removeAttribute("data-drop");
      manager.drop = null;
    }
  });
  target.addEventListener("drop", event => {
    if (!manager?.dragged || !allowed()) return;
    event.preventDefault();
    run();
    clearWorkspaceDrop();
  });
}

function clearWorkspaceDrop() {
  if (!manager) return;
  manager.drop?.removeAttribute("data-drop");
  manager.drop = manager.dragged = null;
}

function paintWorkspaceSelection() {
  if (!manager) return;
  const ref = manager.selection?.ref;
  for (const button of manager.dialog.querySelectorAll(".ws-item,.ws-add")) {
    const slot = button.closest(".ws-slot");
    const board = workspaceBoard(slot?.closest("[data-board]")?.dataset.board);
    const index = Number(slot?.dataset.slot);
    const place = board && workspaceSlotLabel(board,index);
    const occupied = button.dataset.wsRef;
    const destination = !!ref && !!slot && occupied !== ref;
    slot?.toggleAttribute("data-destination", destination);
    const selected = occupied ? occupied === ref
      : Boolean(board && board.id === manager.selection?.boardId && index === manager.selection?.index);
    slot?.toggleAttribute("data-selected", selected);
    if (destination) button.removeAttribute("aria-pressed");
    else button.setAttribute("aria-pressed", String(selected));
    if (occupied) {
      const session = workspaceSessionTitle(workspaceSession(occupied) || {session_id:occupied});
      button.setAttribute("aria-label", workspaceText(destination ? "placeOnOccupied" : "moveSession", {place,session}));
      const handle = button.querySelector(".ws-handle");
      handle.textContent = selected ? "✓" : "⋮⋮";
    } else {
      button.textContent = workspaceText(ref ? "slotFree" : "add");
      button.setAttribute("aria-label", workspaceText(ref ? "placeHere" : "addHere", {place}));
    }
  }
  manager.returnButton.hidden = !ref || !workspaceFor(ref);
  manager.clear.hidden = !manager.selection;
  manager.returnButton.parentElement.classList.toggle("returning", !manager.returnButton.hidden);
  manager.clear.parentElement.classList.toggle("choosing", !!manager.selection);
  manager.undo.disabled = !workspaceUndoStack.length || manager.busy || workspaceState.skew;
  manager.redo.disabled = !workspaceRedoStack.length || manager.busy || workspaceState.skew;
}

function managerSelect(selection) {
  if (!manager) return;
  const former = manager.selection;
  manager.selection = selection;
  paintWorkspaceSelection();
  const session = selection?.ref && workspaceSession(selection.ref);
  const board = selection?.boardId && workspaceBoard(selection.boardId);
  manager.status.textContent = session ? workspaceText(workspaceFor(selection.ref) ? "selectedAssigned" : "selectedSession",
    {session:workspaceSessionTitle(session)}) : board ? workspaceText("selectedSlot", {place:workspaceSlotLabel(board,selection.index)})
    : workspaceText("help");
  if (!selection && former?.ref) manager.dialog.querySelector(`[data-ws-ref="${CSS.escape(former.ref)}"]`)?.focus({preventScroll:true});
}

function managerActivate(boardId, index, ref) {
  if (manager.busy || workspaceState.skew) return;
  const selected = manager.selection;
  if (ref && selected?.boardId) void managerMove(ref,selected.boardId,selected.index);
  else if (ref && selected?.ref === ref) managerSelect(null);
  else if (selected?.ref && boardId) void managerMove(selected.ref,boardId,index);
  else if (ref) managerSelect({ref});
  else managerSelect(selected?.boardId === boardId && selected.index === index ? null : {boardId,index});
}


async function managerMove(ref, boardId, index, review = false) {
  const context = manager;
  const session = ref && workspaceSession(ref);
  const board = workspaceBoard(boardId);
  const source = ref && workspaceFor(ref);
  if (!context || !session || context.busy || workspaceState.skew) return;
  if (boardId && (!board || index >= board.slots.length)) {
    context.status.textContent = workspaceText("stale");
    return;
  }
  if ((!board && !source) || (board && source?.board.id === boardId && source.index === index)) return;
  const target = board && workspaceSession(board.slots[index]);
  if (!target && board && workspaceSlotOccupied(board.slots[index])) {
    context.status.textContent = workspaceText("releaseFirst");
    return;
  }
  const value = source ? workspaceItemId(source.board.slots[source.index]) : workspaceNewItem(session);
  if (board && !value) return;
  const changes = [];
  if (source) changes.push(workspaceChange(source.board,source.index,target ? workspaceItemId(board.slots[index]) : null));
  if (board) changes.push(workspaceChange(board,index,value));
  const generation = workspaceState.generation;
  const place = board ? workspaceSlotLabel(board,index) : workspaceText("unassigned");
  const title = workspaceSessionTitle(session);
  const apply = async () => {
    const current = workspaceBoard(boardId);
    if (current && workspaceSlotHold(current.slots[index])) {
      context.status.textContent = workspaceText("releaseFirst");
      return;
    }
    context.busy = true;
    let conflict = false;
    try {
      await recordWorkspaceOps([{op:"assign",changes}],generation);
      context.selection = null;
      context.status.textContent = workspaceText(board ? "moved" : "removed",{session:title,place});
    } catch (error) {
      context.status.textContent = error.message;
      conflict = !workspaceState.skew && [409,410].includes(error.status);
    } finally {
      context.busy = false;
      refreshWorkspaceEditor();
      context.dialog.querySelector(`[data-ws-ref="${CSS.escape(ref)}"]`)?.focus();
    }
    if (conflict && context.dialog.open) await managerMove(ref,boardId,index,true);
  };
  if (!target && !review) { await apply(); return; }
  const list = el("ul", "ws-transfer");
  list.append(el("li",null,workspaceText("preview",{session:title,place})));
  if (target) {
    const from = source ? workspaceSlotLabel(source.board,source.index) : workspaceText("unassigned");
    list.append(el("li",null,workspaceText("preview",{session:workspaceSessionTitle(target),place:from})));
  }
  const swap = target && source;
  confirmWorkspaceAction(review ? "reviewAgain" : swap ? "swapAsk" : "replaceAsk",list,
    target ? swap ? "swap" : "replace" : "place",apply);
}
