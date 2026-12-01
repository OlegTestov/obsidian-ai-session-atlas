// The workspace strip and its actions in Active.
/* exported renderWorkspaceBar -- used by Active */
let workspaceBarSignature = "";
let workspaceStripObserver;

function workspaceDialog(label, contents) {
  const dialog = el("dialog", "workspace-popup");
  dialog.setAttribute("aria-label", label);
  const close = el("button", "ghost", i18n("common.close"));
  close.type = "button";
  close.addEventListener("click", () => dialog.close());
  dialog.append(el("h3", null, label), contents, close);
  dialog.addEventListener("close", () => dialog.remove(), {once:true});
  document.body.appendChild(dialog);
  dialog.showModal();
}

function renderWorkspaceBar() {
  const board = currentWorkspace();
  $("#active").classList.toggle("workspace-view", Boolean(board));
  const signature = JSON.stringify([workspaceState.generation, workspaceState.revision, workspaceState.skew, board?.id]);
  let selected, focusedTab;
  if (signature !== workspaceBarSignature) {
    workspaceBarSignature = signature;
    $(".ws-tab-menu:popover-open")?.hidePopover();
    const tabs = $("#workspace-tabs");
    const focused = document.activeElement?.dataset.workspaceTab;
    initWorkspaceStrip(tabs);
    const options = [{ id:null, name:workspaceText("all") }, ...workspaceBoards()];
    const buttons = options.map(item => {
      const tab = workspaceButton("all", () => chooseWorkspace(item.id, true));
      tab.dataset.workspaceTab = item.id || "";
      tab.textContent = item.name;
      tab.title = item.name;
      if (item.id) bindWorkspaceTabMenu(tab, item);
      if (item.id === (board?.id || null)) tab.setAttribute("aria-current", "page");
      return tab;
    });
    tabs.replaceChildren(...buttons);
    const create = workspaceButton("new", () => openWorkspaceEditor(null, {selectAfter:true}));
    const manage = workspaceButton("manage", () => openWorkspaceManager());
    create.disabled = manage.disabled = workspaceState.revision < 0 || workspaceState.skew;
    const attention = workspaceButton("attention", showWorkspaceAttention);
    attention.id = "workspace-attention";
    const history = workspaceButton("closed", () => {
      const list = el("div", "clist");
      recentClosed.forEach(session => list.appendChild(closedRow(session)));
      workspaceDialog(workspaceText("closed"), list);
    });
    history.id = "workspace-history";
    $("#workspace-actions").replaceChildren(create, manage, attention, history);
    focusedTab = buttons.find(button => button.dataset.workspaceTab === focused);
    selected = buttons.find(button => button.dataset.workspaceTab === (board?.id || ""));
  }
  const recovery = $("#workspace-recovery");
  const recoveryText = workspaceState.skew ? workspaceText("reload") : workspaceState.recovery === "restored" ? workspaceText("recovered")
    : workspaceState.recovery === "reset" ? workspaceText("recoveryReset") : "";
  if (recovery.textContent !== recoveryText) recovery.textContent = recoveryText;
  const count = workspaceWaiting().length;
  const attention = $("#workspace-attention");
  attention.hidden = !count;
  attention.textContent = `${workspaceText("attention")} · ${count}`;
  $("#workspace-history").hidden = !board || !recentClosed.length;
  if (selected) {
    const tabs = $("#workspace-tabs");
    refreshWorkspaceStrip(tabs);
    focusedTab?.focus({preventScroll:true});
    const visible = tabs.getBoundingClientRect();
    const target = selected.getBoundingClientRect();
    if (target.left < visible.left) tabs.scrollLeft += target.left - visible.left;
    else if (target.right > visible.right) tabs.scrollLeft += target.right - visible.right;
  }
}

function refreshWorkspaceStrip(tabs) {
  // The full strip width avoids keeping the arrows visible just because they take space.
  const overflow = tabs.scrollWidth > $("#workspace-strip").clientWidth;
  $("#workspace-prev").hidden = $("#workspace-next").hidden = !overflow;
}

function initWorkspaceStrip(tabs) {
  if (workspaceStripObserver) return;
  wheelScroll(tabs);
  $("#workspace-prev").addEventListener("click", () => { tabs.scrollLeft -= tabs.clientWidth; });
  $("#workspace-next").addEventListener("click", () => { tabs.scrollLeft += tabs.clientWidth; });
  workspaceStripObserver = new ResizeObserver(() => refreshWorkspaceStrip(tabs));
  workspaceStripObserver.observe($("#workspace-strip"));
}

function workspaceWaiting() {
  return activeSessions.filter(s => (s.activity || s.status) === "waiting");
}

function showWorkspaceAttention() {
  const list = el("div", "workspace-attention");
  for (const session of workspaceWaiting()) {
    const button = workspaceButton("attention", () => {
      list.closest("dialog").close();
      jumpTo({kind:"live",id:session.session_id});
    });
    button.textContent = session.title || session.session_id;
    list.appendChild(button);
  }
  workspaceDialog(workspaceText("attention"), list);
}
