// Active: the card, the last reply and the quick reply field.
// Classic script: shares one global scope with the other page files.
/* exported activeCard, decisionStrip, HIDE_SVG, STOP_SVG -- used by other page scripts */
/** The strip on top of a card whose session waits for a decision: what is asked, when known. */
function decisionStrip(s) {
  const got = dialogs.get(s.session_id);
  const item = AtlasLogic.serviceState(s).dialog;
  const title = item?.kind === "permission" ? item.action : item?.title || got?.dialog?.title;
  const stopping = AtlasLogic.capabilities(s).serviceControls && stopNotes.get(s.session_id);
  const strip = el("div", "decide", stopping || ("❓ " + i18n("active.decisionStrip") + (title ? " · " + title : "")));
  strip.setAttribute("role", "status");
  strip.title = waitingHint(s, i18n("active.status.waitingHint"));
  return strip;
}

function waitingHint(s, hint) {
  const reason = AtlasLogic.capabilities(s).serviceControls
    ? { "permission prompt": i18n("opencode.permission"), question: i18n("opencode.question") }[s.waiting_for]
    : s.waiting_for;
  return reason ? `${hint} (${reason})` : hint;
}

function activeCard(s) {
  if (s.pending) return pendingActiveCard(s);
  const full = activeMode === "full";
  const act = s.activity || s.status;
  const caps = AtlasLogic.capabilities(s);
  const service = caps.serviceControls;
  const placeholder = s.service_placeholder;
  const card = el("article", "acard" + (placeholder ? " opencode-tab" : "") + (act === "busy" ? " busy" : act === "background" ? " busy bg"
    : act === "waiting" ? " waiting" : ""));
  card.dataset.id = s.session_id;
  const pid = tabFor(s);
  if (service && pid && !placeholder) card.classList.add("opencode-attached");
  if (!AtlasLogic.findAgent(AtlasLogic.agentOf(s))) {
    card.append(el("div", "t", s.title || s.session_id), agentBadge(s));
    return card;
  }
  if (act === "waiting") card.appendChild(decisionStrip(s));
  const head = el("div", "head");
  if (!placeholder) head.appendChild(pinButton(s));
  const unread = !placeholder && unreadMark(s, card);
  if (unread) head.appendChild(unread);
  // The tab shows a Claude Code background job: the tab's own server icon, and "· background" by the status.
  const bgJob = hostBackground.get(pid) || null;
  if (bgJob) {
    const icon = el("span", "bgico");
    icon.appendChild(svgIcon(SERVER_SVG));
    icon.title = i18n("active.bgSessionHint", { job: bgJob });
    head.appendChild(icon);
  }
  const title = el("div", "t", s.title || s.session_id);
  title.title = title.textContent;
  if (s.indexed) title.addEventListener("click", () => {
    setView("search"); openCard(s.session_id);
  });
  const status = STATUS[act] || STATUS.idle;
  const state = el("span", "state");
  const reasons = backgroundReasons(s.background);
  // After Stop and until the next poll, the status is the stop result, not the old "working".
  const stopNote = s.stale || AtlasLogic.serviceState(s).running === null ? null : stopNotes.get(s.session_id);
  state.append(el("span", "dot"), document.createTextNode(stopNote
    || (act === "background" && !full ? i18n("active.status.backgroundShort") : status.label)));
  state.title = act === "background" ? `${status.hint}: ${reasons.join(", ")}` : waitingHint(s, status.hint);
  if (s.stale) {
    state.append(el("span", "bgword", " · " + i18n("active.stale")));
    state.title += "\n" + i18n("active.staleHint");
  }
  if (bgJob) {
    state.appendChild(el("span", "bgword", " · " + i18n("active.bgShort")));
    state.title += "\n" + i18n("active.bgSessionHint", { job: bgJob });
  }
  if (placeholder) card.appendChild(title);
  else {
    head.append(title, ...cardViewMenu(s, pid));
    card.appendChild(head);
  }

  const about = placeholder ? s.cwd || "" : s.card_line
    || (s.last_prompt ? String(s.last_prompt).slice(0, 220) : i18n("active.noDescription"));
  const desc = el("div", "d", about);
  desc.title = about;
  card.appendChild(desc);
  const tasks = AtlasLogic.tasksSummary(s.tasks);
  if (tasks && full) card.appendChild(tasksLine(tasks));

  const tags = el("div", "tags");
  tags.appendChild(agentBadge(s));
  const limit = AtlasLogic.serviceState(s).provider_limit;
  if (limit) {
    const label = i18n(limit.kind === "quota" ? "opencode.limitQuota" : "opencode.limitRate");
    const time = limit.retry_at && new Date(limit.retry_at).toLocaleTimeString(I18N.locale(), {
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    tags.append(el("span", "pill warn", time ? i18n("opencode.limitRetryAt", { label, time }) : label));
  }
  const group = groupPill(s, pid);
  if (group) tags.appendChild(group);
  if (s.tab_group) card.classList.add("grouped", `g-${s.tab_group.color}`);
  if (tasks && !full) {                  // compact view has no room for a separate line: the label goes into the tags
    const pill = el("span", "pill task" + (tasks.finished ? " done" : ""),
                    (tasks.current ? "▶ " : "") + i18n("active.tasksPill", { count: tasks.count }));
    pill.title = (tasks.current ? i18n("active.tasksNow", { task: tasks.current }) + "\n\n" : "") + tasks.hint;
    tags.appendChild(pill);
  }
  if (s.background && s.background.goal) {
    const goal = el("span", "pill acc", "goal");
    goal.title = i18n("active.goalHint", { goal: s.background.goal });
    tags.appendChild(goal);
  }
  if (act === "background" && full) reasons.forEach(r => tags.appendChild(el("span", "pill acc", r)));
  const projects = s.projects || [];
  if (projects.length) tags.appendChild(el("span", "pill acc", projects[0]
    + (projects.length > 1 ? ` +${projects.length - 1}` : "")));
  if (s.topic && !/^(разное|misc)$/.test(s.topic)) tags.appendChild(el("span", "pill acc", s.topic));
  (s.domains || []).forEach(d => tags.appendChild(el("span", "pill", d)));
  if (s.sensitivity === "sensitive") tags.appendChild(el("span", "pill warn", i18n("active.sensitive")));
  (s.tickets || []).slice(0, 3).forEach(t => tags.appendChild(el("span", "pill", t)));
  wheelScroll(tags);
  card.appendChild(tags);
  const heldPid = pid || placeholder ? null : heldFor(s);
  const [go, close] = tabButtons(s, pid, heldPid, title.textContent);
  if (placeholder) {
    const foot = el("div", "foot");
    foot.append(go, close);
    card.appendChild(foot);
    return card;
  }

  const whenHint = i18n("active.whenHint", { start: fmtDateTime(s.started_at),
                                             last: fmtDateTime(s.last_message_at) });
  const turns = s.human_turns == null ? i18n("active.turnsNone")
    : i18nN("active.turns", s.human_turns);
  // Now ≈ is Claude Code's last total plus later replies priced by tokens; otherwise as of a date.
  const cost = AtlasLogic.costText(s, iso => fmtShort(iso).split(",")[0]);
  const claudeCost = () => (s.cost_usd != null
      ? i18n("active.costRecorded", { cost: s.cost_usd.toFixed(2), at: s.cost_recorded_at
          ? i18n("active.costRecordedAt", { date: fmtDateTime(s.cost_recorded_at) }) : "" })
      : i18n("active.costNotRecorded"))
    + (s.cost_now != null ? i18n("active.costNow", { cost: s.cost_now.toFixed(2) }) : "")
    + (s.cost_partial ? i18n("active.costPartial") : "");
  // Codex records no total: only the estimate from the thread's token count, if the price is known.
  const costDetails = AtlasLogic.agentPresentation(s).costDetails;
  const costHint = costDetails === "reported"
    ? (s.cost_now == null ? i18n("active.costNotRecorded") : i18n("opencode.cost", { cost: s.cost_now.toFixed(2) }))
    : costDetails === "estimate" ? (s.cost_now == null ? i18n("active.costCodexNone")
      : i18n("active.costCodex", { cost: s.cost_now.toFixed(2) })) : costDetails === "recorded" ? claudeCost() : "";

  const parts = AtlasLogic.infoParts(s, ago, shortStart);
  const info = infoLine("info", [...parts.when, ...parts.nums], parts.context, state);
  info.title = `${whenHint}. ${turns} · ${cost}.` + (costHint ? " " + costHint : "");

  if (full) {
    // Detailed: actions stay in the header and wrap below the title on narrow cards.
    iconify(go, GO_SVG, i18n("active.go"));
    iconify(close, CLOSE_SVG, i18n("active.close"));
    const actions = el("div", "card-head-actions");
    const stopFull = stopButton(s, pid, true);
    if (stopFull) actions.appendChild(stopFull);
    actions.append(hideButton(s, true));
    if (bgJob) actions.appendChild(bringBackButton(bgJob, true));
    actions.append(canMove(s, pid || heldPid) ? moveButton(s, true) : go, close);
    head.appendChild(actions);
    // The dialog sits right on the reply field, so it rises with the field as it grows.
    const dialog = dialogBlock(s, pid, true);
    // The state line shares the row with the reply buttons. Without a reply field on screen it stays on top.
    const reply = (caps.terminalReply || (service && pid)) && visibleCardView(s, pid) !== "terminal";
    if (!reply) card.append(info);
    else (head.querySelector(".bgico") || title).before(headDot(state));
    const cmdOut = commandOutputBlock(s, pid);
    if (cmdOut) card.appendChild(cmdOut);
    card.appendChild(el("div", "card-view-slot"));
    const openCodeNote = AtlasLogic.capabilities(s).serviceControls && dialogNotes.get(s.session_id);
    if (!dialog && openCodeNote?.cls === "bad") card.append(el("div", "note bad", openCodeNote.note));
    if (dialog) {
      card.classList.add("has-dialog");
      card.appendChild(dialog);
    }
    if (reply) card.appendChild(freeAnswerForm(s, pid, info) || answerForm(s, pid, info));
    else if (caps.terminalReply || (service && pid)) card.appendChild(answerForm(s, pid));
    return card;
  }
  const foot = el("div", "foot");
  const stopCompact = stopButton(s, pid, false);
  if (stopCompact) foot.appendChild(stopCompact);
  foot.appendChild(hideButton(s, false));
  if (bgJob) foot.classList.add("bgfoot");              // fitBringBack: icon only when the row does not fit
  foot.append(canMove(s, pid || heldPid) ? moveButton(s, false) : go, close);
  if (bgJob) foot.appendChild(bringBackButton(bgJob, false));
  card.append(info);
  if (cardViews.has(s.session_id)) {
    card.classList.add("compact-feed");
    card.appendChild(el("div", "card-view-slot"));
  }
  const dialog = dialogBlock(s, pid, false);
  if (dialog) {
    card.classList.add("has-dialog");      // compact: the description and tags give their room to the dialog
    card.appendChild(dialog);
  }
  const openCodeNote = AtlasLogic.capabilities(s).serviceControls && dialogNotes.get(s.session_id);
  if (!dialog && openCodeNote?.cls === "bad") card.append(el("div", "note bad", openCodeNote.note));
  card.appendChild(foot);
  return card;
}

function tabButtons(s, pid, heldPid, title) {
  const go = el("button", "primary", i18n("active.go"));
  const close = el("button", null, i18n("active.close"));
  go.title = i18n("active.goHint");
  close.title = i18n("active.closeHint");
  go.disabled = close.disabled = !pid || s.stale === true;
  if (!pid) go.title = close.title = hostReady
    ? (s.host_app ? i18n("active.notInTabApp", { app: s.host_app }) : i18n("active.notInTab"))
    : i18n("active.buttonsInObsidian");
  if (heldPid && !s.stale) {
    go.disabled = false;
    go.title = i18n("active.heldGoHint");
  }
  if (pid || heldPid) go.addEventListener("click", () => {
    if (!currentLiveControl(s)) return;
    tellTabHost("focus-tab", { ptyPid: pid || heldPid });
    if (heldPid) window.setTimeout(loadActive, 1500);
  });
  if (pid) close.addEventListener("click", () => {
    if (!currentLiveControl(s)) return;
    // Obsidian shows the same confirmation as the tab's close button.
    tellTabHost("close-tab", { ptyPid: pid, title });
    window.setTimeout(loadActive, 1500);
  });
  return [go, close];
}

/** The state's dot by the title, when its words are down in the reply field. */
function headDot(state) {
  const dot = el("span", "dot");
  dot.title = state.title || state.textContent;
  return dot;
}

function pendingActiveCard(s) {
  const card = el("article", "acard pending");
  card.dataset.id = s.session_id;
  const pid = tabFor(s);
  const heldPid = pid ? null : heldFor(s);
  const title = i18n("active.pendingTitle", { agent: agentName(s.agent) });
  const head = el("div", "head");
  const titleNode = el("div", "t", title);
  titleNode.title = title;
  const status = el("span", "state");
  status.append(el("span", "dot"), i18n(s.stale ? "active.stale" : "active.pendingStatus"));
  const reply = activeMode === "full" && pid && visibleCardView(s, pid) !== "terminal";
  if (reply) head.appendChild(headDot(status));
  head.appendChild(titleNode);
  card.appendChild(head);
  if (s.cwd) {
    const folder = el("div", "d", s.cwd);
    folder.title = s.cwd;
    card.appendChild(folder);
  }
  const tags = el("div", "tags");
  tags.appendChild(agentBadge(s));
  const full = activeMode === "full";
  const info = infoLine("info", [shortStart(s.started_at)].filter(Boolean), null, status);
  card.append(tags);
  if (!reply) card.append(info);
  const [go, close] = tabButtons(s, pid, heldPid, title);
  if (full) {
    const actions = el("div", "card-head-actions");
    if (AtlasLogic.liveEligible(s, "terminal") && hostInlineTabs.has(pid)) {
      const open = cardViewMode(s.session_id) === "terminal";
      const terminal = el("button", "mini", i18n("feed.view.terminal"));
      terminal.setAttribute("aria-pressed", String(open));
      terminal.addEventListener("click", () => {
        if (open) cardViews.delete(s.session_id);
        else cardViews.set(s.session_id, "terminal");
        renderActive(null, true);
        if (!open) cardPanels.get(s.session_id)?.focus();
      });
      terminal.title = i18n("feed.view.terminal");
      head.appendChild(iconify(terminal, VIEW_ICONS.terminal, terminal.title));
      if (open) card.appendChild(el("div", "card-view-slot"));
    }
    if (pid || heldPid) actions.appendChild(iconify(go, GO_SVG, i18n("active.go")));
    if (pid) {
      actions.appendChild(iconify(close, CLOSE_SVG, i18n("active.close")));
      card.appendChild(answerForm(s, pid, reply ? info : null));
    }
    head.appendChild(actions);
  } else if (pid || heldPid) {
    const foot = el("div", "foot");
    foot.appendChild(go);
    if (pid) foot.appendChild(close);
    card.appendChild(foot);
  }
  return card;
}

// Detailed: a progress bar, "3/7" and what the agent is working on right now.
function tasksLine(t) {
  const line = el("div", "tasks" + (t.finished ? " done" : ""));
  const bar = el("span", "tbar");
  const fill = el("span", "tfill");
  fill.style.width = t.pct + "%";
  bar.appendChild(fill);
  line.append(bar, el("b", null, t.count),
              el("span", "tcur", t.current || (t.finished ? i18n("active.tasksAllDone") : i18n("active.tasksNotStarted"))));
  line.title = t.hint;
  return line;
}

// "26.08 16:36": no comma and no current year, so the card line fits.
const shortStart = iso => (iso ? fmtShort(iso).replace(",", "") : "");

// Parts joined with " · "; the context is a separate coloured piece. If it does not fit, it scrolls with the wheel.
function infoLine(cls, texts, context, status) {
  const line = el("div", cls + " hscroll", texts.join(" · "));
  if (context) {
    const span = el("span", "ctx " + context.tone, context.text);
    span.title = context.hint;
    line.append(document.createTextNode(texts.length ? " · " : ""), span);
  }
  if (status) line.prepend(status, line.textContent ? " · " : "");
  wheelScroll(line);
  return line;
}

// The mouse wheel over a line that does not fit scrolls it sideways, without a scrollbar.
function wheelScroll(node) {
  node.addEventListener("wheel", e => {
    if (!e.cancelable || e.ctrlKey || e.metaKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
    const max = node.scrollWidth - node.clientWidth;
    if (max <= 0) return;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? node.clientWidth : 1;
    const before = node.scrollLeft;
    node.scrollLeft = Math.max(0, Math.min(max, before + e.deltaY * unit));
    if (node.scrollLeft !== before) e.preventDefault();
  }, { passive: false });
}

const STATUS = {
  busy: { label: i18n("active.status.busy"), hint: i18n("active.status.busyHint") },
  background: { label: i18n("active.status.background"),
                hint: i18n("active.status.backgroundHint") },
  waiting: { label: i18n("active.status.waiting"),
             hint: i18n("active.status.waitingHint") },
  idle: { label: i18n("active.status.idle"), hint: i18n("active.status.idleHint") },
};

const GO_SVG = [["path", { d: "M14 4h6v6" }], ["path", { d: "M20 4 11 13" }],
                ["path", { d: "M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" }]];
const CLOSE_SVG = [["path", { d: "M6 6l12 12M18 6 6 18" }]];
const HIDE_SVG = [["path", { d: "M5 12h14" }]];
const STOP_SVG = [["rect", { x: 7, y: 7, width: 10, height: 10, rx: 1 }]];
const SERVER_SVG = [["rect", { x: 2, y: 2, width: 20, height: 8, rx: 2 }], ["rect", { x: 2, y: 14, width: 20, height: 8, rx: 2 }],
                    ["path", { d: "M6 6h.01M6 18h.01" }]];

// Icon button in the detailed card header: space is tight, the label goes into the tooltip.
function iconify(button, parts, label) {
  button.replaceChildren(svgIcon(parts));
  button.classList.add("hico");
  button.setAttribute("aria-label", label);
  return button;
}

function svgIcon(parts) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  parts.forEach(([tag, attrs]) => {
    const node = document.createElementNS(ns, tag);
    Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, v));
    svg.appendChild(node);
  });
  return svg;
}

// A single-line field that grows up to six lines while typing.
function backgroundReasons(b) {
  return AtlasLogic.backgroundReasons(b, iso => new Date(iso).toLocaleTimeString(I18N.locale(),
    { hour:"2-digit", minute:"2-digit" }));
}
