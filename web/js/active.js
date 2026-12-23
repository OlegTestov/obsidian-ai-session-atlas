// Active: sections and rendering.
// Classic script: shares one global scope with the other page files.
/* exported renderActive -- used by other page scripts */
function section(title, list, cls) {
  const box = el("section", "asec" + (cls ? " " + cls : ""));
  const h = el("h3");
  if (Array.isArray(title)) h.append(...title);
  else h.append(title, el("span", "n", String(list.length)));
  box.appendChild(h);
  const l = layout[activeMode];
  const grid = el("div", (activeMode === "full" ? "agrid full" : "agrid")
    + (l ? ` c${l.c} r${l.r}` : ""));
  list.forEach(s => grid.appendChild(activeCard(s)));
  box.appendChild(grid);
  return box;
}

/** How many cards are in each state; a click goes to the next such card and selects it. */
function stateButtons(states) {
  return states.filter(([, , list]) => list.length).map(([cls, key, list]) => {
    const button = el("button", "st " + cls, i18n(key));
    button.type = "button";
    button.appendChild(el("span", "n", String(list.length)));
    button.addEventListener("click", () => {
      const ids = list.map(s => s.session_id);
      selectedCard = ids[(ids.indexOf(selectedCard) + 1) % ids.length];
      applySelection(true);
    });
    return button;
  });
}

// A redraw between press and release would replace the button under the pointer and lose the click
// (or a text selection being made), so it waits for the release.
const PRESS_LIMIT_MS = 5000;         // a scrollbar press may never report its release
let pressedAt = 0;
let redrawWaits = false;
const gridPressed = () => !!pressedAt && performance.now() - pressedAt < PRESS_LIMIT_MS;

function releaseGrid() {
  if (!pressedAt) return;
  pressedAt = 0;
  if (!redrawWaits) return;
  redrawWaits = false;
  window.setTimeout(renderActive, 0);     // after the click itself
}
document.addEventListener("pointerdown", e => {
  if (e.button === 0 && e.target?.closest?.("#active-grid")) pressedAt = performance.now();
}, true);
for (const type of ["pointerup", "pointercancel", "dragend"]) document.addEventListener(type, releaseGrid, true);
window.addEventListener("blur", releaseGrid);

const RERENDER_EVERY_MS = 60000;     // "N min ago" ages, so redraw once a minute anyway

function renderActive(skipKey, force) {
  const summary = $("#active-summary");
  const grid = $("#active-grid");
  arrangeActive(activeSessions);              // bring back hidden cards that have a new message
  const arranged = arrangeActive(activeSessions.filter(s => passes(s)));
  const board = currentWorkspace();
  const shown = board ? workspaceSessions(board, activeSessions.filter(s => !hiddenCards[s.session_id])) : arranged.visible;
  const any = !board && (ACTIVE_FILTERS.some(({ key }) => activeFilter[key].size) || agentFiltered("active"));
  // Keep the Active controls on one line.
  const sep = () => document.createTextNode(" · ");
  // The total is already on the "Active N" tab; here only what the filters keep.
  const parts = [];
  if (any) {
    const count = el("b", null, i18n("active.shown", { n: shown.length }));
    count.title = i18n("active.shownHint", { shown: shown.length, total: activeSessions.length });
    parts.push(count);
  }
  summary.replaceChildren(...parts);
  const unread = unreadButton(shown.map(s => s.session_id));
  if (unread) {
    if (summary.childNodes.length) summary.append(sep());
    summary.append(unread);
  }
  if (arranged.hiddenCount) {
    const unhide = el("button", "keys", i18n("active.hidden", { n: arranged.hiddenCount }));
    unhide.type = "button";
    unhide.title = i18n("active.hiddenHint");
    unhide.addEventListener("click", unhideAll);
    if (summary.childNodes.length) summary.append(sep());
    summary.append(unhide);
  }
  if (activeUpdated) {
    if (summary.childNodes.length) summary.append(sep());
    summary.append(el("span", null, i18n("active.updated",
      { time: activeUpdated.toLocaleTimeString(I18N.locale(), { hour: "2-digit", minute: "2-digit" }) })));
  }
  const link = AtlasLogic.terminalStatus(EMBEDDED, hostHealth, tabsAskedAt, Date.now());
  const status = el("span", "link " + (link.ok === false ? "warn" : link.ok ? "ok" : ""), i18n("active.terminal"));
  status.appendChild(el("span", "tdot", "●"));
  status.id = "terminal-link";
  status.title = i18n("active.terminalHint", {
    state: link.ok === null ? i18n("active.terminalChecking") : link.ok ? i18n("active.terminalYes") : i18n("active.terminalNo"),
    reason: link.reason ? ` (${link.reason})` : "" });
  summary.append(sep(), status);
  const keys = el("button", "keys", "?");
  keys.type = "button";
  keys.title = i18n("active.keysHint");
  keys.addEventListener("click", showKeys);
  summary.append(sep(), keys);
  if (state.view !== "active") return;
  renderWorkspaceBar();
  refreshFilterButtons(skipKey);
  document.querySelectorAll(".mode button").forEach(b =>
    b.setAttribute("aria-pressed", String(b.dataset.mode === activeMode)));
  const closed = () => [backgroundSection(), closedSection()].filter(Boolean);
  const notices = () => failedActiveSources.map(kind => el("p", "empty poll-unavailable",
    i18n("active.pollUnavailable", { agent: AtlasLogic.getAgent(kind).label })));
  // An empty grid is not the cards of the last signature: clearing a filter must draw them again.
  if (!board && (!activeSessions.length || !shown.length)) lastSignature = "";
  if (!board && !activeSessions.length) {
    grid.replaceChildren(...(failedActiveSources.length ? notices() : [el("p", "empty", i18n("active.noSessions"))]), ...closed());
    mountCardPanels(grid);
    return;
  }
  if (!board && !shown.length) {
    grid.replaceChildren(...notices(), el("p", "empty", arranged.hiddenCount
      ? i18n("active.allHidden")
      : i18n("active.noMatches")), ...closed());
    mountCardPanels(grid);
    return;
  }
  const formControl = document.activeElement;
  const composer = formControl?.closest("#active-grid .answer");
  const loadingPicker = composer?.querySelector(".suggest[data-loading]")
    && activeSessions.some(s => AtlasLogic.capabilities(s).serviceControls && s.session_id === formControl.dataset.id);
  // OpenCode can resume the pending lookup on the new composer after the other cards update.
  const focusedStale = activeSessions.some(s => s.stale && s.session_id === formControl?.closest(".acard")?.dataset.id);
  if (!focusedStale && (composing || (!loadingPicker && composer?.querySelector(".suggest:not(.hidden), .suggest[data-loading]")))) return;
  // Plan feedback is being typed: the field is not recreated, otherwise focus and caret are lost.
  if (!focusedStale && document.activeElement?.matches("#active-grid .planfb textarea")) return;
  const focusedForm = formControl?.closest("#active-grid .oc-form");
  const formSelection = focusedForm && typeof formControl.selectionStart === "number"
    ? [formControl.selectionStart, formControl.selectionEnd, formControl.selectionDirection] : null;
  // Nothing changed: leave the DOM alone entirely, so the text scroll does not reset.
  const signature = JSON.stringify([board, board?.slots.map(item => workspaceSlotHold(item) || workspaceSlotOccupied(item)), shown, activeMode, layout, hostReady, shown.map(tabFor), [...hostTabs.keys()], [...hostInlineTabs], [...hostHeld.keys()], [...hostBackground],
    [...dialogs], [...dialogNotes], [...dialogAnswers.values()], [...stopNotes], [...commandOutputs], pinnedCards, hiddenCards,
    [...attachments].map(([k, v]) => [k, v.length]),
    failedActiveSources, recentClosed, backgroundJobs, [...backgroundNotes], agentPick.active, closedOpen, [...closedNotes], [...planForms], [...freeModes],
    [...planTexts].map(([k, v]) => [k, v.name, (v.text || "").length])]);
  if (!force && signature === lastSignature && Date.now() - lastRenderAt < RERENDER_EVERY_MS) return;
  if (gridPressed()) { redrawWaits = true; return; }
  lastSignature = signature;
  lastRenderAt = Date.now();
  // One grid: a card shows its own state and stays in its place, so you never have to look for it.
  // Background counts as working: the turn ended, but a monitor, agent or /loop wakes it, not you.
  const isWorking = activity => activity === "busy" || activity === "background";
  const decide = [], waitingYou = [], working = [], openCode = [];
  for (const s of shown) {
    if (s.service_placeholder) { openCode.push(s); continue; }
    const activity = s.activity || s.status;
    (activity === "waiting" ? decide : isWorking(activity) ? working : waitingYou).push(s);
  }
  // A long dialog scrolls inside itself: the reader's place in it survives the redraw too.
  // A dialog that changed its view (another question tab) starts at the top.
  const dialogTops = new Map([...grid.querySelectorAll(".acard > .dialog")].map(d =>
    [d.parentElement.dataset.id, { top: d.scrollTop, view: d.dataset.view || "" }]));
  // Focus and caret in the reply field survive a redraw: otherwise after sending the card
  // does not update until you click outside the field.
  const focused = document.activeElement && document.activeElement.tagName === "TEXTAREA"
    && grid.contains(document.activeElement) ? document.activeElement : null;
  const caret = focused && { id: focused.dataset.id, start: focused.selectionStart,
                             end: focused.selectionEnd, direction: focused.selectionDirection, top: focused.scrollTop };
  const scroll = grid.scrollTop;
  const states = [["decide", "active.sectionDecision", decide], ["waits", "active.sectionWaiting", waitingYou],
                  ["works", "active.sectionWorking", working]];
  const cards = shown.filter(s => !s.service_placeholder);
  const sections = board ? [workspaceGrid(board, shown)] : [cards.length ? section(stateButtons(states), cards, "all") : null,
                    openCode.length ? section(i18n("opencode.active"), openCode, "open-code") : null];
  const terminalFocus = document.activeElement?.closest(".card-terminal")?.closest(".acard")?.dataset.id;
  const contentFocus = document.activeElement?.matches(".card-view-body")
    && document.activeElement.closest(".acard")?.dataset.id;
  const viewPickerFocus = formControl?.closest(".card-view-picker, .card-view-menu");
  const pickerCard = viewPickerFocus?.closest(".acard")?.dataset.id;
  const pickerItem = viewPickerFocus?.matches(".card-view-menu") && formControl.dataset.view;
  // Keep the mounted body and its scroll position across header and status updates.
  const positions = new Map([...cardPanels].map(([sid, panel]) => [sid, panel.body.scrollTop]));
  grid.replaceChildren(...notices(), ...sections.filter(Boolean), ...(board ? [] : closed()));
  // Keep the focused form and repaint its card and the rest of the grid.
  if (focusedForm) {
    const replacement = [...grid.querySelectorAll(".oc-form")].find(form =>
      form.dataset.formId === focusedForm.dataset.formId && form.dataset.sessionId === focusedForm.dataset.sessionId);
    if (replacement && !replacement.querySelector("fieldset:disabled") && !focusedForm.querySelector("fieldset:disabled")) {
      replacement.replaceWith(focusedForm);
      formControl.focus({ preventScroll: true });
      if (formSelection) formControl.setSelectionRange(...formSelection);
    }
  }
  // Before the conversations take their places: a long draft must not appear small and then jump.
  grid.querySelectorAll(".composer textarea").forEach(area => { if (area.value) autosize(area); });
  mountCardPanels(grid, shown, positions);
  for (const [sid, top] of positions) {
    const panel = cardPanels.get(sid);
    if (panel && state.view === "active") panel.body.scrollTop = top;
  }
  if (terminalFocus) cardPanels.get(terminalFocus)?.focus?.();
  if (contentFocus) cardPanels.get(contentFocus)?.body.focus({ preventScroll: true });
  fitBringBack(grid);
  watchBringBack(grid);
  grid.scrollTop = scroll;
  if (pickerCard) {
    const header = grid.querySelector(`.acard[data-id="${CSS.escape(pickerCard)}"] .head`);
    const picker = header?.querySelector(".card-view-picker");
    picker?.focus({ preventScroll: true });
    if (picker && pickerItem) {
      picker.click();
      header.querySelector(`.card-view-menu button[data-view="${CSS.escape(pickerItem)}"]:enabled`)?.focus();
    }
  }
  if (caret) {
    const area = grid.querySelector(`.answer textarea[data-id="${CSS.escape(caret.id)}"]`);
    if (area && !area.disabled) {
      area.focus({ preventScroll: true });
      area.setSelectionRange(caret.start, caret.end, caret.direction);
      if (loadingPicker) area.dispatchEvent(new Event("input", { bubbles: true }));
      area.scrollTop = caret.top;
    }
  }
  grid.querySelectorAll(".acard").forEach(c => {
    const dialog = c.querySelector(":scope > .dialog");
    const was = dialogTops.get(c.dataset.id);
    if (dialog && was && was.top && was.view === (dialog.dataset.view || "")) dialog.scrollTop = was.top;
  });
  applySelection();                  // keyboard selection survives a redraw
}
