// The paged conversation, steps and files inside a detailed Active card.
/* exported showConversationSend, removeConversationSend, cardViewMenu -- used by other page scripts */
const FEED_TURNS = 20;
const cardViews = new Map();
const cardPanels = new Map();
const workspaceReading = new Map();
const MAX_READING_PANELS = 25;
const conversationSends = new Map();  // session id → locally sent messages awaiting their transcript turn
const DELIVERY_TEXT = {
  sending: i18n("active.delivery.sending"),
  queued: i18n("active.delivery.queued"),
  lost: i18n("active.delivery.lost"),
};

function showConversationSend(sid, nonce, draft) {
  if (!conversationSends.has(sid)) conversationSends.set(sid, { messages: new Map(), matched: new Set() });
  conversationSends.get(sid).messages.set(nonce, draft);
  cardPanels.get(sid)?.drawSends?.(true);
}

function removeConversationSend(sid, nonce) {
  const sends = conversationSends.get(sid);
  if (!sends?.messages.delete(nonce)) return;
  if (!sends.messages.size) conversationSends.delete(sid);
  cardPanels.get(sid)?.drawSends?.();
}

function reconcileConversationSends(sid, turns) {
  const sends = conversationSends.get(sid);
  if (!sends) return;
  function match(id, prompt) {
    if (sends.matched.has(id)) return;
    for (const [nonce, message] of sends.messages) {
      if (!AtlasLogic.sentTurnMatches(message, prompt)) continue;
      sends.messages.delete(nonce);
      sends.matched.add(id);
      break;
    }
  }
  for (const turn of turns) {
    match(turn.id, turn);
    for (const entry of turn.timeline || []) {
      if (entry.kind === "user") match(`${turn.id}/${entry.id}`, {
        prompt: entry.text, prompt_len: entry.text_len, prompt_at: entry.at, images: entry.images,
      });
    }
    if (!sends.messages.size) {
      conversationSends.delete(sid);
      return;
    }
  }
}

// Messages queued in the agent's terminal wait until the current step finishes.
function queuedLine(s, box, shown) {
  const queued = AtlasLogic.queuedNotShown(s, shown);
  if (!queued.length) return;
  const first = queued[0].text.replace(/\s+/g, " ").slice(0, 80);
  const q = el("div", "queued", queued.length > 1
    ? i18n("active.queuedMany", { n: queued.length, text: first }) : i18n("active.queuedOne", { text: first }));
  q.title = queued.map(x => x.text).join("\n—\n");
  box.appendChild(q);
}

function cardViewMode(sid) {
  return cardViews.get(sid) || "turns";
}

const VIEW_ICONS = {
  turns: [["path", { d: "M20 4H4a2 2 0 0 0-2 2v14l4-4h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2Z" }],
    ["path", { d: "M7 9h10M7 12h6" }]],
  terminal: [["rect", { x: 2, y: 4, width: 20, height: 16, rx: 2 }],
    ["path", { d: "m6 9 3 3-3 3m6 0h5" }]],
  steps: [["path", { d: "M9 5h12M9 12h12M9 19h12M3 5h1M3 12h1M3 19h1" }]],
  files: [["path", { d: "M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" }]],
};

function cardViewMenu(s, pid) {
  const current = visibleCardView(s, pid);
  const label = i18n("feed.currentMode", { mode: i18n(`feed.view.${current}`) });
  const trigger = iconify(el("button", "card-view-picker"), VIEW_ICONS[current], label);
  const menu = el("div", "card-view-menu");
  menu.id = `card-view-menu-${s.session_id}`;
  menu.setAttribute("popover", "auto");
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", i18n("feed.mode"));
  trigger.type = "button";
  trigger.title = label;
  trigger.dataset.view = current;
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-controls", menu.id);
  trigger.setAttribute("aria-expanded", "false");
  for (const [view, icon] of Object.entries(VIEW_ICONS)) {
    const unavailable = view === "terminal" && (!AtlasLogic.liveEligible(s, "terminal") || !hostInlineTabs.has(pid));
    if (unavailable && AtlasLogic.capabilities(s).serviceControls) continue;
    const item = el("button");
    item.type = "button";
    item.tabIndex = -1;
    item.disabled = unavailable;
    item.dataset.view = view;
    item.setAttribute("role", "menuitemradio");
    item.setAttribute("aria-checked", String(view === current));
    if (unavailable) item.title = i18n("feed.terminalUnavailable");
    item.append(svgIcon(icon), el("span", null, i18n(`feed.view.${view}`)));
    if (view === current) {
      const check = el("span", "view-check", "✓");
      check.setAttribute("aria-hidden", "true");
      item.appendChild(check);
    }
    item.addEventListener("click", () => {
      menu.hidePopover();
      trigger.focus({ preventScroll: true });
      cardViews.set(s.session_id, view);
      renderActive(null, true);
      if (view === "terminal") cardPanels.get(s.session_id)?.focus();
      seeCard(s.session_id);
    });
    menu.appendChild(item);
  }
  const enabled = [...menu.querySelectorAll("button:enabled")];
  const open = (item = enabled.find(button => button.dataset.view === current) || enabled[0]) => {
    menu.showPopover();
    placePop(menu, trigger);
    const rect = trigger.getBoundingClientRect();
    if (rect.bottom + 4 + menu.offsetHeight > window.innerHeight) {
      menu.style.top = Math.max(4, rect.top - menu.offsetHeight - 4) + "px";
    }
    item.focus({ preventScroll: true });
  };
  menu.addEventListener("beforetoggle", e => trigger.setAttribute("aria-expanded", String(e.newState === "open")));
  trigger.addEventListener("click", () => {
    if (menu.matches(":popover-open")) menu.hidePopover();
    else open();
  });
  trigger.addEventListener("keydown", e => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    open(e.key === "ArrowDown" ? enabled[0] : enabled.at(-1));
  });
  menu.addEventListener("keydown", e => {
    const index = enabled.indexOf(e.target);
    if (e.key === "Escape") {
      e.preventDefault();
      menu.hidePopover();
      trigger.focus({ preventScroll: true });
      return;
    }
    const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: enabled.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    enabled[(next + enabled.length) % enabled.length].focus();
  });
  menu.addEventListener("focusout", e => {
    if (e.relatedTarget && e.relatedTarget !== trigger && !menu.contains(e.relatedTarget)) menu.hidePopover();
  });
  return [trigger, menu];
}

function visibleCardView(s, pid) {
  const view = cardViewMode(s.session_id);
  return view === "terminal" && (!AtlasLogic.liveEligible(s, "terminal") || !hostInlineTabs.has(pid)) ? "turns" : view;
}

function attachCardPanel(card, session, pid) {
  const sid = session.session_id;
  const view = visibleCardView(session, pid);
  const slot = card.querySelector(".card-view-slot");
  const previous = cardPanels.get(sid);
  const parked = workspaceReading.get(sid);
  workspaceReading.delete(sid);
  let panel = previous || parked?.panel;
  if (!panel || view !== panel.view || (view === "terminal" && pid !== panel.pid)) {
    if (panel) panel.dispose();
    panel = view === "terminal" ? terminalCardPanel(session, pid) : conversationPanel(session, view);
  }
  cardPanels.set(sid, panel);
  panel.session = session;
  card.classList.toggle("terminal-mode", view === "terminal");
  slot.replaceWith(panel.body);
  panel.mount();
  if (parked?.panel === panel) panel.body.scrollTop = parked.top;
}

function mountCardPanels(grid, sessions = [], positions) {
  const cards = new Map([...grid.querySelectorAll(".acard .card-view-slot")].map(slot => {
    const card = slot.closest(".acard");
    return [card.dataset.id, card];
  }));
  const keepReading = workspaceBoards().length > 0 && positions;
  const live = new Set(activeSessions.map(s => s.session_id));
  for (const [sid,{panel}] of workspaceReading) if (!keepReading || !live.has(sid)) {
    panel.dispose();
    workspaceReading.delete(sid);
  }
  for (const [sid, panel] of cardPanels) {
    if (cards.has(sid)) continue;
    cardPanels.delete(sid);
    if (keepReading && live.has(sid) && panel.view !== "terminal") {
      panel.suspend();
      workspaceReading.set(sid,{panel,top:positions.get(sid) || 0});
    } else panel.dispose();
  }
  while (workspaceReading.size > MAX_READING_PANELS) {
    const [sid,{panel}] = workspaceReading.entries().next().value;
    panel.dispose();
    workspaceReading.delete(sid);
  }
  for (const session of sessions) {
    const card = cards.get(session.session_id);
    if (card) attachCardPanel(card, session, tabFor(session));
  }
}

function refreshCardPanels() {
  for (const panel of cardPanels.values()) panel.refresh();
}

function conversationPanel(session, view) {
  const body = el("div", "card-view-body");
  body.tabIndex = 0;
  body.setAttribute("role", "region");
  body.setAttribute("aria-label", i18n(`feed.view.${view}`));
  const sid = session.session_id;
  const paged = view !== "files";
  let older = [], live = [], hasMore = false, loadingOlder = false;
  let signature = "", files = {}, filter = "all";
  let refreshing = false, drawn = false, disposed = false, shown = false;
  let fetched = null, fetchedAt = 0;
  let history = "";

  const url = activeRead("feed", session, { turns: FEED_TURNS, view });
  const historyQuery = () => history ? `&history=${encodeURIComponent(history)}` : "";
  const watch = new IntersectionObserver(entries => {
    shown = entries.at(-1).isIntersecting;     // a busy page gets several changes at once: the last one holds
    if (shown) refresh();
  }, { root: $("#active-grid") });
  const panel = { view, body, session, mount() { if (drawn || (view === "turns" && conversationSends.has(sid))) draw(); watch.observe(body); },
    refresh() { if (onScreen()) { if (drawn) draw(); refresh(); } },
    suspend() { shown = false; watch.disconnect(); },
    dispose() { disposed = true; watch.disconnect(); fit?.disconnect(); } };
  // The reply field grows as you type: whoever was reading the end still sees the end.
  let pinned = true;
  const fit = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
    if (paged && drawn && pinned && body.clientHeight) body.scrollTop = body.scrollHeight;
  }) : null;
  fit?.observe(body);

  // The observer alone is not enough: a card it reported as hidden can be in plain view, and without
  // this check such a card kept its old messages until the next report.
  function onScreen() {
    if (shown) return true;
    if (!body.isConnected) return false;
    const box = body.getBoundingClientRect(), grid = $("#active-grid").getBoundingClientRect();
    return box.height > 0 && box.bottom > grid.top && box.top < grid.bottom
      && box.right > grid.left && box.left < grid.right;
  }

  if (view === "turns") panel.drawSends = follow => draw(false, follow);

  function draw(prepended = false, follow = false) {
    if (!body.isConnected) return;
    const current = panel.session;
    const turns = older.concat(live);
    const busy = ["busy", "background"].includes(current.activity || current.status);
    const sent = view === "turns" ? [...(conversationSends.get(sid)?.messages.values() || [])] : [];
    const deliveries = sent.map(message => message.acknowledged
      ? DELIVERY_TEXT[AtlasLogic.deliveryState(current, message, Date.now())] : i18n("active.sending"));
    const extra = view === "turns" ? [sent, deliveries, busy && current.progress, current.queued, current.queued_count] : [];
    const key = JSON.stringify([view, filter, view === "files" ? files : turns, hasMore, loadingOlder, extra,
      view === "steps" ? [busy, Math.floor(Date.now() / 30000)] : null]);
    if (key === signature) return;
    signature = key;
    const atEnd = follow || !drawn || body.scrollHeight - body.scrollTop - body.clientHeight < 40;
    const top = body.scrollTop, height = body.scrollHeight;
    if (!paged) {
      const expanded = body.querySelector(".fread")?.open;
      body.replaceChildren(...renderFiles(files));
      const details = body.querySelector(".fread");
      if (details && expanded) details.open = true;
    } else {
      const head = hasMore ? [earlierButton()] : older.length ? [el("p", "fwho", i18n("feed.start"))] : [];
      if (view === "steps") body.replaceChildren(...head, ...renderSteps(turns, current, filter, value => {
        filter = value;
        draw();
      }, hasMore));
      else {
        const content = turns.map((t, i) => feedTurn(t, i === turns.length - 1 && !sent.length, current));
        if (!content.length && !sent.length && !hasMore) content.push(el("p", "empty", i18n("feed.noPrompts")));
        body.replaceChildren(...head, ...content);
        queuedLine(current, body, sent);
        if (busy && current.progress) {
          const progress = el("div", "ftxt now md");
          progress.appendChild(renderMarkdown(i18n("active.nowMd", { text: current.progress })));
          body.appendChild(progress);
        }
        sent.forEach((message, i) => {
          const item = feedTurn({ prompt: message.text, prompt_at: message.at,
            images: message.paths.length, steps: [] }, false, current);
          item.querySelector(".fwho").append(" · ", deliveries[i]);
          body.appendChild(item);
        });
      }
    }
    drawn = true;
    if (!paged) body.scrollTop = top;
    else if (prepended) body.scrollTop = top + body.scrollHeight - height;
    else body.scrollTop = atEnd ? body.scrollHeight : top;
  }

  function replaceHistory(data, turns) {
    older = [];
    live = turns;
    hasMore = !!data.has_more;
  }

  async function refresh() {
    if (disposed || refreshing || loadingOlder) return;
    const current = panel.session;
    const activity = current.activity || current.status;
    const revision = JSON.stringify([activity, current.prompt_at, current.reply_at, current.last_activity_at,
      current.interrupted_at, current.transcript_session_id, current.progress_at]);
    // Idle cards do not need to reparse the same transcript on every Active poll.
    const maxAge = activity === "idle" ? 30000 : 4000;
    if (fetched === revision && Date.now() - fetchedAt < maxAge) return;
    refreshing = true;
    try {
      // Only from the last shown turn on (inclusive: it may still be growing); older ones are kept.
      const last = paged ? live.at(-1)?.id : null;
      let data = await api(url + historyQuery() + (last ? `&since_id=${encodeURIComponent(last)}` : ""));
      // A missing cursor can still belong to the history already on screen.
      const reset = !!(last && data.reset);
      const replaces = reset && (data.replaces === last || last.startsWith("continued:")) ? last : null;
      if (reset && data.replaces !== last && !data.history_changed) data = await api(url + historyQuery());
      if (disposed) return;
      fetched = revision;
      fetchedAt = Date.now();
      if (paged) {
        history = data.history || history;
        const turns = data.turns || [];
        if (view === "turns") reconcileConversationSends(sid, turns);
        if (!last || data.history_changed) replaceHistory(data, turns);
        else if (reset) {
          const loaded = new Set(older.concat(live).map(turn => turn.id));
          if (data.replaces === last && data.has_more && !turns.some(turn => turn.id && loaded.has(turn.id))) {
            // Previous must start at the new page to reach the turns between the two pages.
            replaceHistory(data, turns);
          } else {
            const latest = new Map(turns.map(turn => [turn.id, turn]));
            const update = turn => turn.id && latest.get(turn.id) || turn;
            older = older.map(update);
            live = live.filter(turn => !replaces || turn.id !== replaces || latest.has(turn.id)).map(update)
              .concat(turns.filter(turn => !turn.id || !loaded.has(turn.id)));
            if (replaces) hasMore ||= !!data.has_more;
          }
        } else if (turns.length) live = (turns[0].id === last ? live.slice(0, -1) : live).concat(turns);
      } else files = data;
      draw(false, data.history_changed);
    } catch (error) {
      if (!disposed && !drawn) body.replaceChildren(el("p", "empty", i18n("feed.error", { msg: error.message })));
    } finally {
      refreshing = false;
    }
  }

  function earlierButton() {
    const button = el("button", "fearlier", i18n(loadingOlder ? "feed.loadingEarlier" : "feed.loadEarlier"));
    button.type = "button";
    button.disabled = loadingOlder;
    button.addEventListener("click", loadOlder);
    return button;
  }

  async function loadOlder() {
    const first = older[0] || live[0];
    const before = (first?.id ? `&before_id=${encodeURIComponent(first.id)}` : "")
      + (first?.prompt_at ? `&before=${encodeURIComponent(first.prompt_at)}` : "");
    if (disposed || !paged || !hasMore || loadingOlder || refreshing || !before) return;
    loadingOlder = true;
    let changed = false;
    draw(true);
    try {
      const data = await api(url + historyQuery() + before);
      if (disposed) return;
      history = data.history || history;
      changed = !!data.history_changed;
      if (changed) {
        const turns = data.turns || [];
        if (view === "turns") reconcileConversationSends(sid, turns);
        replaceHistory(data, turns);
        return;
      }
      const loaded = new Set(older.concat(live).map(turn => turn.id));
      const turns = (data.turns || []).filter(turn => !turn.id || !loaded.has(turn.id));
      older = turns.concat(older);
      hasMore = !!data.has_more && turns.length > 0;
    } catch { /* The earlier-page button remains available for a retry. */ }
    finally {
      loadingOlder = false;
      if (!disposed) draw(!changed, changed);
    }
  }

  body.addEventListener("scroll", () => {
    if (body.clientHeight) pinned = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
    if (body.clientHeight && body.scrollTop < 80) loadOlder();
  }, { passive: true });
  body.appendChild(el("p", "empty", i18n("feed.loading")));
  return panel;
}

function feedSteps(box, items) {
  if (items.length) {
    const steps = el("div", "fsteps");
    items.forEach(st => {
      const chip = el("span", "pill fstep " + st.kind, st.text);
      if (st.detail.length) chip.title = st.detail.join("\n");
      steps.appendChild(chip);
    });
    box.appendChild(steps);
  }
}

function feedPrompt(box, text, images, length = 0) {
  const prompt = el("div", "ftxt md mine");
  prompt.appendChild(renderMarkdown(text));
  if (length > 0 && length > [...text].length) prompt.appendChild(el("p", "cutmark", i18n("feed.promptCut")));
  if (images) prompt.appendChild(el("p", "cutmark", i18nN("feed.images", images)));
  box.appendChild(prompt);
}

function feedReply(box, session, text, at, length, interrupted = false) {
  box.appendChild(el("div", "fwho", `${agentShort(session)} · ${fmtShort(at)}`
    + (interrupted ? " · " + i18n("feed.interrupted") : "")));
  const reply = el("div", "ftxt md");
  if (length > 0 && length > [...text].length) reply.appendChild(el("p", "cutmark", i18n("feed.replyCut")));
  reply.appendChild(renderMarkdown(text));
  box.appendChild(reply);
}

function feedTurn(t, last, session) {
  const box = el("section", "fturn conversation");
  feedGap(box, t);
  box.appendChild(el("div", "fwho", feedPromptLabel(t)));
  if (!t.continued) feedPrompt(box, t.prompt || "", t.images);
  if (t.timeline) {
    for (const entry of t.timeline) {
      if (entry.kind === "omitted") {
        const messages = i18nN("feed.omittedMessages", entry.messages);
        const steps = entry.steps ? " · " + i18nN("feed.omittedSteps", entry.steps) : "";
        box.appendChild(el("p", "fwho", messages + steps));
      }
      if (entry.kind === "steps") feedSteps(box, entry.steps);
      if (entry.kind === "user") {
        box.appendChild(el("div", "fwho", i18n("feed.you", { time: fmtShort(entry.at) })));
        feedPrompt(box, entry.text, entry.images, entry.text_len);
      }
      if (entry.kind === "assistant") feedReply(box, session, entry.text, entry.at, entry.text_len);
      if (entry.kind === "reply") feedReply(box, session, t.reply, t.reply_at, t.reply_len);
    }
  } else {
    feedSteps(box, t.steps);
    if (t.reply) feedReply(box, session, t.reply, t.reply_at, t.reply_len, t.interrupted);
  }
  if (t.interrupted && (t.timeline || !t.reply)) box.appendChild(el("div", "fwho bad", i18n("feed.interrupted")));
  if (!t.reply && !t.interrupted && last) {
    // Past turns without a reply are commands like /mcp: they need no answer.
    box.appendChild(el("div", "fwho", i18n("feed.noReply")));
  }
  return box;
}
