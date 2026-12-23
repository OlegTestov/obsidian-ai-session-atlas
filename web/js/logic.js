// Pure logic of the Active tab: no DOM or network, tested in node (tests/js/page.test.mjs).
(function (root) {
  const I18 = root.I18N;
  const decimal = text => I18.decimal(text);

  function pluralRu(n, one, few, many) {
    return [one, few, many][I18.pluralIndex("ru", n)];
  }

  // The ranges do not overlap, so several period checkboxes make sense too.
  // The label is a getter: the language is chosen after the script loads.
  const PERIODS = [
    { value: "hour", get label() { return I18.i18n("logic.period.hour"); } },
    { value: "today", get label() { return I18.i18n("logic.period.today"); } },
    { value: "yesterday", get label() { return I18.i18n("logic.period.yesterday"); } },
    { value: "week", get label() { return I18.i18n("logic.period.week"); } },
    { value: "older", get label() { return I18.i18n("logic.period.older"); } },
  ];

  function periodOf(iso, now) {
    if (!iso) return "older";
    const t = new Date(iso);
    now = now || new Date();
    if (now - t < 36e5) return "hour";
    const day = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const days = Math.round((day(now) - day(t)) / 864e5);
    if (days <= 0) return "today";
    if (days === 1) return "yesterday";
    if (days <= 7) return "week";
    return "older";
  }

  function valuesOf(s, key, now) {
    if (key === "domain") return s.domains || [];
    if (key === "project") return s.projects || [];
    if (key === "topic") return s.topic ? [s.topic] : [];
    if (key === "group") return s.tab_group && s.tab_group.id ? [s.tab_group.id] : [];
    return [periodOf(s.last_message_at, now)];
  }

  // filters is {key: Set}; except is a filter to ignore (for the counts of its own list).
  function passes(s, filters, except, now) {
    return Object.keys(filters).every(key => {
      const want = filters[key];
      return key === except || !want.size || valuesOf(s, key, now).some(v => want.has(v));
    });
  }

  // List values with counts under the other filters; a selected value stays even at 0.
  function filterOptions(sessions, filters, key, now) {
    // Preserve the established sort order in both original interfaces.
    const order = I18.lang() === "en" ? "ru" : I18.locale();
    const counts = new Map();
    sessions.filter(s => passes(s, filters, key, now))
      .forEach(s => valuesOf(s, key, now).forEach(v => counts.set(v, (counts.get(v) || 0) + 1)));
    if (key === "period") {
      return PERIODS.filter(p => counts.has(p.value) || filters[key].has(p.value))
        .map(p => ({ value: p.value, label: p.label, count: counts.get(p.value) || 0 }));
    }
    if (key === "group") {
      const labels = new Map(sessions.filter(s => s.tab_group).map(s => [s.tab_group.id, s.tab_group_label || s.tab_group.name || s.tab_group.id]));
      return [...new Set([...counts.keys(), ...filters[key]])]
        .map(value => ({ value, label: labels.get(value) || value, count: counts.get(value) || 0 }))
        .sort((a, b) => a.label.localeCompare(b.label, order) || a.value.localeCompare(b.value));
    }
    return [...new Set([...counts.keys(), ...filters[key]])].sort((a, b) => a.localeCompare(b, order))
      .map(v => ({ value: v, label: v, count: counts.get(v) || 0 }));
  }

  function parseLayout(value, max) {
    const m = /^([1-5])x([1-5])$/.exec(value || "");
    return m && +m[1] <= max && +m[2] <= max ? { c: +m[1], r: +m[2] } : null;
  }

  // What wakes the session without you, in words; the caller formats the time.
  function backgroundReasons(b, fmtTime) {
    if (!b) return [];
    const out = [];
    if (b.shells) out.push(b.shells === 1 ? I18.i18n("logic.bg.shell") : I18.i18n("logic.bg.shells", { n: b.shells }));
    if (b.agents) out.push(I18.i18nN("logic.bg.agents", b.agents));
    if (b.wake_at) out.push(I18.i18n("logic.bg.wake", { time: fmtTime ? fmtTime(b.wake_at) : b.wake_at }));
    if (b.crons) out.push(I18.i18n("logic.bg.cron"));
    return out;
  }

  function sentTurnMatches(sent, turn) {
    // Match the text the terminal receives. An earlier turn may have had the same text.
    // eslint-disable-next-line no-control-regex -- the terminal strips control characters
    const text = sent.text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim();
    const prompt = turn.prompt || "";
    const matchesText = prompt.trim() === text || (turn.prompt_len > 0 && prompt.length > 0 && text.startsWith(prompt)
      && [...text].length === turn.prompt_len);
    return Date.parse(turn.prompt_at) >= Date.parse(sent.at)
      && matchesText && (turn.images || 0) === sent.paths.length;
  }

  // Where a message just sent from the card is until the transcript shows it: queued (typed
  // while Claude worked), still on its way, or lost (the tab rejected input, a dialog took it).
  const DELIVERY_WAIT_MS = 15000;
  function deliveryState(s, sent, now) {
    if (!sent) return null;
    const head = (sent.text || "").trim().slice(0, 40);
    if (head && (s.queued || []).some(q => (q.text || "").trim().startsWith(head))) return "queued";
    if (head && now - new Date(sent.at).getTime() > DELIVERY_WAIT_MS) return "lost";
    return "sending";
  }

  // Messages sent from the card already have their own rows. Remove one queue entry per row.
  function queuedNotShown(s, sent) {
    const queued = (s.queued || []).slice();
    for (const message of sent) {
      const head = message.text.trim().slice(0, 40);
      if (!head) continue;
      const index = queued.findIndex(q => (q.text || "").trim().startsWith(head));
      if (index >= 0) queued.splice(index, 1);
    }
    return queued;
  }

  // Slash-command hints while "/word" is typed without a space. Prefix matches come first.
  // "/" lists commands, "$" lists what is typed with "$" (Codex skills: sigil "$").
  function commandMatches(list, text) {
    const m = /^([/$])([^\s]*)$/.exec(text || "");
    if (!m) return [];
    const q = m[2].toLowerCase();
    const mine = list.filter(c => (c.sigil || "/") === m[1]);
    const starts = mine.filter(c => c.name.toLowerCase().startsWith(q));
    const inside = q ? mine.filter(c => !c.name.toLowerCase().startsWith(q)
      && c.name.toLowerCase().includes(q)) : [];
    return starts.concat(inside);
  }

  // Sent history, as in a shell: index −1 is your draft, 0 is the last sent message.
  function historyStep(history, index, dir) {
    const next = Math.max(-1, Math.min(history.length - 1, index + (dir === "up" ? 1 : -1)));
    return { index: next, text: next < 0 ? null : history[history.length - 1 - next] };
  }

  // Session context: the window share and tone; from 80% auto-compaction is close.
  function contextLevel(s) {
    if (!s.context_tokens || !s.context_window) return null;
    const pct = Math.round(100 * s.context_tokens / s.context_window);
    return { pct, tone: pct >= 80 ? "warn" : pct >= 60 ? "mid" : "ok",
             text: I18.i18n("logic.context", { pct }),
             hint: I18.i18n("logic.context.hint", { used: Math.round(s.context_tokens / 1000),
                                                    window: Math.round(s.context_window / 1000) })
               + (pct >= 80 ? I18.i18n("logic.context.soon") : "") };
  }

  // "3 h ago" from an age in seconds, the wording of the page's other ages.
  function limitsAge(seconds) {
    const min = Math.round(seconds / 60);
    if (min < 1) return I18.i18n("common.justNow");
    if (min < 60) return I18.i18n("common.minAgo", { n: min });
    const h = Math.round(seconds / 3600);
    return h < 24 ? I18.i18n("common.hoursAgo", { n: h }) : I18.i18n("common.daysAgo", { n: Math.round(h / 24) });
  }

  // Weekly and 5-hour limits as a line for the top bar. Numbers the server does not call live
  // (an old status line file, Codex's last run) carry their age; a window at 100% says so.
  function limitsText(l, fmtWhen) {
    if (!l || !l.windows || !l.windows.length) return null;
    const parts = l.windows.map(w => `${w.label} ${Math.round(w.used_percentage)}%`
      + (w.used_percentage >= 100 ? I18.i18n("logic.limits.reached") : "")
      + (w.resets_at && fmtWhen ? I18.i18n("logic.limits.until", { when: fmtWhen(w.resets_at) }) : ""));
    const top = Math.max(...l.windows.map(w => w.used_percentage));
    const age = l.live === true || l.age_seconds == null ? null : limitsAge(l.age_seconds);
    return { text: I18.i18n("logic.limits", { parts: parts.join(" · ") }),
             tone: top >= 90 ? "warn" : top >= 75 ? "mid" : "ok", age, reached: top >= 100 };
  }

  // Card order does not depend on message freshness, otherwise cards jump on every reply:
  // pinned (in pin order), then by start time, newest on top. Cards hidden until the
  // next message drop out: hidden is {id: last_message_at at hiding time}.
  function arrangeSessions(list, pinned, hidden) {
    const pins = pinned || [];
    const hid = hidden || {};
    const isHidden = s => Object.prototype.hasOwnProperty.call(hid, s.session_id)
      && hid[s.session_id] === (s.last_message_at || "");
    const visible = list.filter(s => !isHidden(s));
    const started = s => new Date(s.process_started_at || s.started_at || 0).getTime();
    visible.sort((a, b) => {
      const pa = pins.indexOf(a.session_id), pb = pins.indexOf(b.session_id);
      if (pa !== pb) return (pa < 0 ? 1e9 : pa) - (pb < 0 ? 1e9 : pb);
      return started(b) - started(a) || (a.session_id < b.session_id ? -1 : 1);
    });
    // Hidden cards that got a new message come back; their records are no longer needed.
    const stale = Object.keys(hid).filter(id => {
      const s = list.find(x => x.session_id === id);
      return !s || hid[id] !== (s.last_message_at || "");
    });
    return { visible, hiddenCount: list.length - visible.length, stale };
  }

  // Arrows and j/k over cards: left/right to the neighbour, up/down by a row (cols cards).
  function nextCard(ids, current, key, cols) {
    if (!ids.length) return null;
    const i = ids.indexOf(current);
    if (i < 0) return ids[0];
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols, j: 1, k: -1 }[key];
    if (step === undefined) return current;
    return ids[Math.max(0, Math.min(ids.length - 1, i + step))];
  }

  // Cost: as recorded by Claude Code (as of a date) and a current estimate from tokens.
  function costText(s, fmtDay) {
    if (s.cost_now != null && (s.cost_usd == null || s.cost_now - s.cost_usd >= 0.005)) {
      return "≈ $" + s.cost_now.toFixed(2);
    }
    if (s.cost_usd == null) return "$ —";
    return "$" + s.cost_usd.toFixed(2) + (s.cost_recorded_at && fmtDay ? I18.i18n("logic.cost.on", { day: fmtDay(s.cost_recorded_at) }) : "");
  }

  // Short card line: "26.08 16:36 · 12 h ago · 396 turns · ≈$832 · 606k/1M".
  // The full text is in the tooltip. ago and fmtStart come from the page, which owns time formats.
  function shortTokens(n) {
    return n >= 1e6 ? (n / 1e6).toFixed(n % 1e6 ? 1 : 0).replace(/\.0$/, "") + "M"
      : Math.round(n / 1000) + "k";
  }
  function shortCost(s) {
    const estimate = s.cost_now != null && (s.cost_usd == null || s.cost_now - s.cost_usd >= 0.005);
    const v = estimate ? s.cost_now : s.cost_usd;
    if (v == null) return null;
    return (estimate ? "≈" : "") + "$" + (v >= 10 ? Math.round(v) : v.toFixed(2));
  }
  function infoParts(s, ago, fmtStart) {
    const when = [fmtStart(s.started_at), s.last_message_at ? ago(s.last_message_at) : null]
      .filter(Boolean);
    const nums = [];
    if (s.human_turns != null) nums.push(I18.i18nN("logic.turns", s.human_turns));
    const cost = shortCost(s);
    if (cost) nums.push(cost);
    const ctx = contextLevel(s);
    return { when, nums, context: ctx ? { text: (capabilities(s).cost === "reported" && s.context_tokens < 1000
        ? s.context_tokens : shortTokens(s.context_tokens)) + "/"
      + shortTokens(s.context_window), tone: ctx.tone, hint: ctx.hint } : null };
  }

  // Terminal link in words. health is the plugin answer; askedAt is when it was asked without an answer.
  const HOST_REPLY_MS = 3000;
  function terminalStatus(embedded, health, askedAt, now) {
    if (!embedded) return { ok: false, reason: I18.i18n("logic.term.notObsidian") };
    if (!health) {
      if (askedAt && now - askedAt > HOST_REPLY_MS) {
        return { ok: false, reason: I18.i18n("logic.term.noReply") };
      }
      return { ok: null, reason: I18.i18n("logic.term.checking") };
    }
    return { ok: !!health.ok, reason: health.reason || null };
  }

  // Agent tasks: "3/7", what runs now and the full list for the tooltip. null when there are no tasks.
  const TASK_MARK = { completed: "✓", in_progress: "▶", pending: "○" };
  function tasksSummary(t) {
    if (!t || !t.total) return null;
    const current = (t.active || [])[0] || null;
    const hint = (t.items || []).map(i => `${TASK_MARK[i.status] || "○"} ${i.subject}`).join("\n");
    return { count: `${t.done}/${t.total}`, current, hint, pct: Math.round(t.done / t.total * 100),
             finished: t.done === t.total };
  }

  // Feed, Steps: how long a call ran: "0.8 s", "42 s", "3 min", "1 h 05 min".
  function durationText(sec) {
    if (sec == null || sec < 0) return "";
    if (sec < 10) return I18.i18n("logic.dur.sec", { n: decimal(sec.toFixed(1)) });
    if (sec < 60) return I18.i18n("logic.dur.sec", { n: Math.round(sec) });
    const min = Math.round(sec / 60);
    if (min < 60) return I18.i18n("logic.dur.min", { n: min });
    return I18.i18n("logic.dur.hm", { h: Math.floor(min / 60), m: String(min % 60).padStart(2, "0") });
  }
  // Which steps the feed filter keeps. Reasoning text shows only under "all".
  const STEP_FILTERS = { all: null, error: ev => ev.status === "error", bash: ev => ev.kind === "bash",
                         edit: ev => ev.kind === "edit", agent: ev => ev.kind === "agent" };
  function stepPasses(ev, filter) {
    const f = STEP_FILTERS[filter];
    return !f || f(ev);
  }
  // File path in the feed: relative to the session folder, otherwise to home: "~/Code/x/a.py".
  function relPath(path, cwd, home) {
    if (cwd && path.startsWith(cwd.replace(/\/$/, "") + "/")) return path.slice(cwd.replace(/\/$/, "").length + 1);
    if (home && path.startsWith(home + "/")) return "~" + path.slice(home.length);
    return path;
  }

  // Quick jump (⌘K): every query word is in the title or subtitle; live ranks above closed,
  // a title-prefix match ranks above a mid-title one. An empty query lists everything in order.
  function jumpMatches(items, query, limit) {
    const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
    const scored = [];
    (items || []).forEach((it, i) => {
      const title = String(it.title || "").toLowerCase();
      const hay = title + " " + String(it.sub || "").toLowerCase();
      if (!words.every(w => hay.includes(w))) return;
      const head = words.length && title.startsWith(words[0]) ? 0 : 1;
      scored.push([it.kind === "live" ? 0 : 1, head, i, it]);
    });
    scored.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
    return scored.slice(0, limit || 12).map(x => x[3]);
  }

  /** Card order while you are on the tab: existing cards keep their places, new ones go to the end,
   *  departed ones drop out. frozen = null means no order yet: take a fresh sort and remember it. */
  // Pinned cards first, in pin order; the rest by their remembered places, new ones at the end.
  // A session that is away keeps its place for its return; the oldest such places are dropped.
  const ORDER_LIMIT = 300;
  function applyFrozenOrder(sorted, frozen, pinned) {
    const pins = new Map((pinned || []).map((id, i) => [id, i]));
    const ids = sorted.map(s => s.session_id);
    const known = new Set(frozen || []);
    const order = (frozen || []).concat(ids.filter(id => !known.has(id)));
    let extra = order.length - ORDER_LIMIT;
    const here = new Set(ids);
    const next = extra > 0 ? order.filter(id => here.has(id) || extra-- <= 0) : order;
    const place = new Map(next.map((id, i) => [id, i]));
    const pin = s => pins.has(s.session_id) ? pins.get(s.session_id) : Infinity;
    const list = sorted.slice().sort((a, b) => (pin(a) === pin(b) ? 0 : pin(a) - pin(b))
      || place.get(a.session_id) - place.get(b.session_id));
    return { list, frozen: next };
  }

  /** Notes on the Recently closed rows: a session that left the list (opened) loses its note,
   *  otherwise on the next close the row would say "opening…" again. Opening waits at most ttl. */
  const CLOSED_NOTE_TTL_MS = 60000;
  function pruneClosedNotes(notes, closedIds, now, ttl) {
    const still = new Set(closedIds || []);
    for (const [id, note] of notes) {
      const stale = note.pending && now - note.at > (ttl || CLOSED_NOTE_TTL_MS);
      if (!still.has(id) || stale) notes.delete(id);
    }
    return notes;
  }

  const agentRegistry = new Map((root.ATLAS_AGENTS || []).map(row => [row.id, row]));
  const AGENTS = Object.freeze([...agentRegistry.keys()]);
  const legacyFilterAgents = AGENTS.filter(kind => agentRegistry.get(kind).page?.legacyFilter);
  const agentOf = s => s?.agent;
  const findAgent = kind => agentRegistry.get(kind);
  const capabilities = s => findAgent(agentOf(s))?.capabilities || {};
  const agentPresentation = s => findAgent(agentOf(s))?.page || {};
  const serviceState = s => s.service || {};
  const liveEligible = (s, op) => s.eligibility?.[op] === true && !s.stale;

  function getAgent(kind) {
    if (!agentRegistry.has(kind)) throw new Error(`Unknown agent: ${kind}`);
    return agentRegistry.get(kind);
  }

  function requireAgent(kind, implementations, operation) {
    getAgent(kind);
    if (!Object.prototype.hasOwnProperty.call(implementations, kind)) {
      throw new Error(`Agent ${kind} does not support ${operation}`);
    }
    return implementations[kind];
  }

  /** A stored agent pick: known values in a fixed order; nothing known left means all (the default). */
  function agentSelection(stored) {
    const want = Array.isArray(stored) ? stored : [];
    const known = AGENTS.filter(a => want.includes(a));
    return known.length ? known : AGENTS.slice();
  }

  function savedAgentSelection(stored) {
    if (Array.isArray(stored)) {
      // In the old format, ticking both original agents meant the unfiltered view.
      if (legacyFilterAgents.length && legacyFilterAgents.every(kind => stored.includes(kind))) return AGENTS.slice();
      return agentSelection(stored);
    }
    return agentSelection(stored?.selected);
  }

  function storedAgentSelection(picked) {
    // Keep the original format until an explicit pair can mean something different from all.
    if (AGENTS.length === legacyFilterAgents.length) return picked;
    return picked.length === AGENTS.length ? null : { selected: picked };
  }

  /** The `agent` request parameter; empty when every agent is picked. */
  function agentParam(selected) {
    const sel = agentSelection(selected);
    return sel.length === AGENTS.length ? "" : sel.join(",");
  }

  /** Client-side check for the Active view. */
  function agentPasses(s, selected) {
    const sel = agentSelection(selected);
    return sel.includes(agentOf(s));
  }

  /** A checkbox click. The last ticked agent stays: an empty pick would show an empty page. */
  function toggleAgent(selected, agent, on) {
    getAgent(agent);
    const sel = agentSelection(selected);
    const next = AGENTS.filter(a => (a === agent ? on : sel.includes(a)));
    return next.length ? next : sel;
  }

  /** Use the host's effective ribbon and palette visibility, with a default for standalone and old hosts. */
  function newSessionAgents(hostAgents) {
    return AGENTS.filter(kind => {
      const row = findAgent(kind);
      return row.launch?.modes.includes("new") &&
        (hostAgents?.[kind] ?? row.page?.defaultLaunch) === true;
    });
  }

  function newSessionAgent(offered, remembered) {
    return offered.includes(remembered) ? remembered : offered[0] ?? "";
  }

  /**
   * The dialog option answered with typed text, or null: Claude Code's "Type something." field in a
   * question, or Codex's decline that tells it what to do instead. The other options are one key.
   */
  function freeTextOption(d) {
    if (!d || !d.answerable || !Array.isArray(d.options)) return null;
    if (d.feedback) {
      return d.options.find(o => o.n === d.feedback.n && o.text === d.feedback.label) || null;
    }
    return d.kind === "question" ? d.options.find(o => o.freeText) || null : null;
  }

  /** Typed answer as the terminal field takes it: one line (Enter there sends), at most 4000 characters. */
  function freeAnswerText(text) {
    const line = String(text || "").replace(/\s+/g, " ").trim();
    return line.length > 4000 ? "" : line;
  }

  /** Megabytes the text takes in UTF-8, as it is sent: Cyrillic is two bytes a character. */
  function sizeMb(text) {
    return (new TextEncoder().encode(String(text || "")).length / 1e6).toFixed(2);
  }

  const api = { AGENTS, legacyFilterAgents, findAgent, capabilities, agentPresentation, serviceState, liveEligible, getAgent, requireAgent, savedAgentSelection, storedAgentSelection, sizeMb, freeTextOption, freeAnswerText, agentOf, agentSelection, agentParam, agentPasses, toggleAgent, newSessionAgents,
                newSessionAgent, applyFrozenOrder, pruneClosedNotes, CLOSED_NOTE_TTL_MS, pluralRu, tasksSummary, jumpMatches, durationText, stepPasses, relPath, terminalStatus, infoParts, shortTokens, arrangeSessions, contextLevel, limitsText, limitsAge, deliveryState, DELIVERY_WAIT_MS, queuedNotShown, commandMatches,
                historyStep, PERIODS, periodOf, valuesOf, passes, filterOptions, parseLayout,
                backgroundReasons, sentTurnMatches, nextCard, costText };
  root.AtlasLogic = api;           // own namespace: active.js has wrappers
})(window);
