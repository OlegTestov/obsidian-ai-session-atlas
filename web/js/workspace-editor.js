// The workspace manager edits the same fixed slots rendered by Active.
/* exported workspaceFromGroup, bindWorkspaceTabMenu, resizeWorkspace -- used by Active and the tab host */
let workspaceGroupRequest = null;

function workspaceAction(label, run, className) {
  const button = el("button", className, label);
  button.type = "button";
  button.addEventListener("click", run);
  return button;
}

function workspaceModal(title, cls) {
  const dialog = el("dialog", cls);
  dialog.setAttribute("aria-label", title);
  const header = el("header", "ws-dialog-header");
  const close = workspaceAction("×", () => dialog.close(), "ghost ws-close");
  close.setAttribute("aria-label", i18n("common.close"));
  header.append(el("h3", null, title), close);
  dialog.append(header);
  document.body.appendChild(dialog);
  dialog.addEventListener("close", () => dialog.remove(), {once:true});
  return dialog;
}

function confirmWorkspaceAction(question, contents, action, apply) {
  const dialog = workspaceModal(workspaceText(question), "ws-editor");
  const buttons = el("div", "ws-dialog-actions");
  const cancel = workspaceAction(i18n("common.cancel"), () => dialog.close());
  const proceed = workspaceButton(action, () => { dialog.close(); void apply(); }, "primary");
  buttons.append(cancel,proceed);
  dialog.append(contents,buttons);
  dialog.showModal();
  cancel.focus();
}

function confirmWorkspaceDeletion(board, {generation = workspaceState.generation, removed, failed} = {}) {
  const message = workspaceText("deleted", {workspace:board.name});
  confirmWorkspaceAction("deleteAsk", el("p", null, workspaceText("deleteHint", {workspace:board.name})),
    "delete", async () => {
      try {
        await recordWorkspaceOps([{op:"delete",board:board.id}],generation);
        workspaceNotice(message);
        removed?.();
      } catch (error) {
        if (failed) failed(error);
        else workspaceNotice(error.message);
      }
    });
}

function renameWorkspace(board, {generation = workspaceState.generation, done} = {}) {
  board = workspaceBoard(board.id) || board;
  const dialog = workspaceModal(workspaceText("rename"), "ws-editor");
  const form = el("form", "ws-editor-form");
  const label = el("label", "ws-label", workspaceText("name"));
  const name = el("input");
  name.required = true;
  name.maxLength = 80;
  name.value = board.name;
  label.append(name);
  const note = el("p", "ws-meta");
  note.setAttribute("role", "status");
  const save = el("button", "primary", i18n("common.save"));
  save.type = "submit";
  const actions = el("div", "ws-dialog-actions");
  actions.append(workspaceAction(i18n("common.cancel"), () => dialog.close()), save);
  form.append(label, note, actions);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const title = name.value.trim();
    if (!title) { name.focus(); return; }
    if (title === board.name) { dialog.close(); return; }
    save.disabled = true;
    try {
      await recordWorkspaceOps([{op:"rename",board:board.id,name:title,from:board.name}], generation);
      dialog.close();
      done?.();
    } catch (error) {
      note.textContent = error.status === 409 || error.status === 410 ? workspaceText("reviewAgain") : error.message;
      if (error.status === 409 || error.status === 410) {
        board = workspaceBoard(board.id) || board;
        generation = workspaceState.generation;
      }
      save.disabled = workspaceState.skew;
    }
  });
  dialog.append(form);
  dialog.showModal();
  name.focus();
  name.select();
}

async function resizeWorkspace(board, size) {
  if (workspaceState.skew || (board.columns === size.c && board.rows === size.r)) return;
  try {
    await recordWorkspaceOps(draftWorkspaceOps(board, board.name, size, [], new Map()), workspaceState.generation);
  } catch (error) {
    workspaceNotice(error.message);
  }
}

function bindWorkspaceTabMenu(tab, board) {
  tab.setAttribute("aria-haspopup", "menu");
  const open = event => {
    event.preventDefault();
    $(".ws-tab-menu:popover-open")?.hidePopover();
    tab.focus({preventScroll:true});
    const menu = el("div", "ws-tab-menu");
    menu.setAttribute("popover", "manual");
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", board.name);
    menu.toggleAttribute("data-current-tab", tab.getAttribute("aria-current") === "page");
    const refocus = () => $("#workspace-tabs [aria-current='page']")?.focus({preventScroll:true});
    const rename = workspaceButton("rename", () => {
      menu.hidePopover();
      renameWorkspace(board, {done:refocus});
    });
    rename.disabled = workspaceState.skew;
    rename.setAttribute("role", "menuitem");
    const remove = workspaceButton("delete", () => {
      menu.hidePopover();
      confirmWorkspaceDeletion(board, {
        removed: refocus,
      });
    }, "ws-menu-delete");
    remove.disabled = workspaceState.skew;
    remove.setAttribute("role", "menuitem");
    menu.append(rename, remove);
    const items = [rename, remove];
    const outside = new AbortController();
    document.addEventListener("pointerdown", click => {
      if (!menu.contains(click.target)) menu.hidePopover();
    }, {capture:true, signal:outside.signal});
    menu.addEventListener("keydown", key => {
      const step = {ArrowDown:1, ArrowUp:-1}[key.key];
      if (step) {
        key.preventDefault();
        const at = items.indexOf(document.activeElement);
        items[(at + step + items.length) % items.length].focus({preventScroll:true});
        return;
      }
      if (key.key === "Home" || key.key === "End") {
        key.preventDefault();
        items[key.key === "Home" ? 0 : items.length - 1].focus({preventScroll:true});
        return;
      }
      if (key.key !== "Escape" && key.key !== "Tab") return;
      if (key.key === "Escape") key.preventDefault();
      menu.hidePopover();
      tab.focus({preventScroll:true});
    });
    menu.addEventListener("toggle", event => {
      if (event.newState === "closed") {
        outside.abort();
        menu.remove();
      }
    });
    document.body.appendChild(menu);
    menu.showPopover();
    const {left,bottom} = tab.getBoundingClientRect();
    const x = event.type === "contextmenu" ? event.clientX : left;
    const y = event.type === "contextmenu" ? event.clientY : bottom;
    menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - menu.offsetWidth - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - menu.offsetHeight - 4))}px`;
    rename.focus({preventScroll:true});
  };
  tab.addEventListener("contextmenu", open);
  tab.addEventListener("keydown", event => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) open(event);
  });
}

function workspaceFromGroup(id, waitForTabs = false) {
  if (typeof id !== "string" || !id || id.length > 64) return;
  workspaceGroupRequest = {id,waitForTabs};
  maybeOpenWorkspaceGroup();
}

function maybeOpenWorkspaceGroup() {
  if (!workspaceGroupRequest || workspaceGroupRequest.waitForTabs || !hostReady || workspaceState.revision < 0 || !activeUpdated) return;
  const {id} = workspaceGroupRequest;
  workspaceGroupRequest = null;
  const sessions = activeSessions.filter(session => session.tab_group?.id === id)
    .sort((a,b) => a.tab_group.order - b.tab_group.order);
  const name = sessions[0]?.tab_group_label || "";
  openWorkspaceEditor(null, {selectAfter:true,group:{name,sessions}});
}

function selectedGroupSessions(group, capacity) {
  const rows = el("fieldset", "ws-group-sessions");
  rows.appendChild(el("legend", null, workspaceText("groupSessions")));
  const entries = group?.sessions.map((session,index) => {
    const label = el("label");
    const input = el("input");
    const placement = el("small", "ws-meta");
    input.type = "checkbox";
    input.checked = index < capacity;
    label.append(input,document.createTextNode(workspaceSessionTitle(session)),placement);
    rows.appendChild(label);
    return {input,placement,session,ref:workspaceRef(session)};
  }) || [];
  return {rows,entries};
}

function draftWorkspaceOps(board, name, size, selected, placements) {
  const columns = size.c, rows = size.r;
  if (board) {
    const ops = [];
    if (board.name !== name) ops.push({op:"rename",board:board.id,name,from:board.name});
    if (board.columns !== columns || board.rows !== rows) ops.push({op:"resize",board:board.id,columns,rows,
      from:[board.columns,board.rows],drop:board.slots.slice(columns * rows).filter(Boolean).map(workspaceItemId)});
    return ops;
  }
  const changes = selected.flatMap((entry,index) => {
    const source = placements.get(entry);
    const value = source ? workspaceItemId(source.board.slots[source.index]) : workspaceNewItem(entry.session);
    if (!value) return [];
    const destination = {board:"@0",index,expect:null,value};
    return source ? [workspaceChange(source.board,source.index,null),destination] : [destination];
  });
  return [{op:"create",name,columns,rows},...(changes.length ? [{op:"assign",changes}] : [])];
}

function openWorkspaceEditor(id = null, {size,selectAfter = false,group} = {}) {
  let board = workspaceBoard(id);
  if (workspaceState.skew || id && !board) return;
  let generation = workspaceState.generation;
  const dialog = workspaceModal(workspaceText(board ? "edit" : "new"),"ws-editor");
  const form = el("form","ws-editor-form");
  const label = el("label","ws-label",workspaceText("name"));
  const name = el("input");
  name.required = true;
  name.maxLength = 80;
  name.value = board?.name || group?.name || "";
  label.append(name);
  let gridSize = size || (board ? {c:board.columns,r:board.rows} : {c:3,r:2});
  const status = el("div","ws-meta");
  status.setAttribute("role","status");
  const note = el("p");
  const preview = el("p");
  status.append(preview,note);
  const save = el("button","primary");
  save.type = "submit";
  let busy = false;
  const {rows,entries} = selectedGroupSessions(group,gridSize.c * gridSize.r);
  const selected = () => entries.filter(entry => entry.input.checked);
  let placements;
  const review = () => {
    const capacity = gridSize.c * gridSize.r;
    const removed = board?.slots.slice(capacity).filter(Boolean).map(item => {
      const session = workspaceSession(item);
      const hold = workspaceSlotHold(item);
      return session ? workspaceSessionTitle(session) : hold ? workspaceText(hold) : item.session || workspaceText("reserved");
    }) || [];
    preview.textContent = removed.length ? workspaceText("resizeReview",{sessions:removed.join(", ")}) : "";
    placements = new Map(entries.map(entry => [entry,workspaceFor(entry.ref)]));
    for (const [entry,place] of placements) entry.placement.textContent = place
      ? workspaceText("groupPlaced",{workspace:place.board.name}) : "";
    const transfers = selected().map(entry => placements.get(entry)).filter(Boolean);
    const sources = [...new Set(transfers.map(place => place.board.name))].join(", ");
    if (group) preview.textContent = workspaceText("groupCapacity",{selected:selected().length,capacity});
    save.textContent = board ? i18n("common.save") : transfers.length
      ? i18nN("workspace.groupMove",transfers.length,{n:transfers.length,workspaces:sources}) : workspaceText("create");
    save.disabled = busy || workspaceState.skew || selected().length > capacity || Boolean(id && !board);
  };
  const picker = buildLayoutGrid(value => { gridSize = value; picker.update(value); review(); });
  picker.update(gridSize);
  const choice = el("div","ws-layout-choice");
  choice.append(el("h4",null,i18n("active.layoutAria")),picker.grid,picker.hint);
  const actions = el("div","ws-dialog-actions");
  if (board) actions.append(workspaceButton("delete", () => {
    if (board) confirmWorkspaceDeletion(board,{generation,removed:() => dialog.close(),failed:error => {note.textContent = error.message;}});
  },"ghost ws-delete"));
  actions.append(workspaceAction(i18n("common.cancel"),() => dialog.close()),save);
  form.append(label,choice);
  if (entries.length) { form.append(rows); rows.addEventListener("change",review); }
  form.append(status,actions);
  review();
  form.addEventListener("submit",async event => {
    event.preventDefault();
    const title = name.value.trim();
    if (!title || save.disabled) { name.focus(); return; }
    const ops = draftWorkspaceOps(board,title,gridSize,selected(),placements);
    busy = save.disabled = true;
    try {
      const data = await recordWorkspaceOps(ops,generation);
      dialog.close();
      if (selectAfter) chooseWorkspace(id || data.results[0]?.board,true);
    } catch (error) {
      note.textContent = error.message;
      if (error.status === 409 || error.status === 410) {
        board = workspaceBoard(id);
        generation = workspaceState.generation;
        note.textContent = workspaceText("reviewAgain");
      }
    } finally { busy = false; review(); }
  });
  dialog.append(form);
  dialog.showModal();
  name.focus();
  name.select();
}
