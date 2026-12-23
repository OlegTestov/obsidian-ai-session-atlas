// Active: pinned cards and cards hidden until the next message. Stored in the browser.
// Classic script: shares one global scope with the other page files.
/* exported arrangeActive, unhideAll, unhideCard, pinButton, hideButton -- used by other page scripts */
/* exported replacePendingSlots -- used by other page scripts */
const PINS_KEY = "atlas.pinned";
const HIDDEN_KEY = "atlas.hidden";
let pinnedCards = loadStored(PINS_KEY, []);
let hiddenCards = loadStored(HIDDEN_KEY, {});
if (!Array.isArray(pinnedCards)) pinnedCards = [];
if (!hiddenCards || typeof hiddenCards !== "object") hiddenCards = {};

// A card never changes its place on its own: not when its session starts or stops working, not when
// you come back to the tab, not after a restart. Only a pin moves it. A new session goes to the end.
const ORDER_KEY = "atlas.order";
let frozenOrder = loadStored(ORDER_KEY, null);
if (!Array.isArray(frozenOrder) || frozenOrder.some(id => typeof id !== "string")) frozenOrder = null;

function keepOrder(order) {
  if (JSON.stringify(order) === JSON.stringify(frozenOrder)) return;
  frozenOrder = order;
  store(ORDER_KEY, order.filter(id => !id.startsWith("pending-")));
}

function replacePendingSlots(previous, current) {
  const processKey = s => JSON.stringify([s.agent, s.pid, s.process_started_at]);
  const real = new Map(current.filter(s => !s.pending && s.process_started_at)
    .map(s => [processKey(s), s]));
  const currentIds = new Set(current.map(s => s.session_id));
  for (const s of previous) {
    if (!s.pending || currentIds.has(s.session_id)) continue;
    const next = real.get(processKey(s));
    if (next) {
      const slot = frozenOrder?.indexOf(s.session_id) ?? -1;
      if (slot >= 0) {
        // A resumed session may hold an older place: the card on screen stays where it is.
        keepOrder(frozenOrder.map((id, i) => i === slot ? next.session_id : id)
          .filter((id, i) => i === slot || id !== next.session_id));
      }
      if (selectedCard === s.session_id) selectedCard = next.session_id;
      for (const map of [drafts, attachments, sendState]) {
        if (map.has(s.session_id) && !map.has(next.session_id)) map.set(next.session_id, map.get(s.session_id));
      }
      if (cardViewMode(s.session_id) === "terminal") cardViews.set(next.session_id, "terminal");
    }
    cardViews.delete(s.session_id);
    if (drafts.delete(s.session_id)) saveDrafts();
    attachments.delete(s.session_id);
    sendState.delete(s.session_id);
  }
}

function arrangeActive(list) {
  const r = AtlasLogic.arrangeSessions(list, pinnedCards, hiddenCards);
  // Hidden cards that got a new message (or whose session left) are dropped.
  // Remove only against the full list: a filtered-out session has not left.
  if (list === activeSessions) {
    if (r.stale.length) {
      r.stale.forEach(id => { delete hiddenCards[id]; });
      store(HIDDEN_KEY, hiddenCards);
    }
    const f = AtlasLogic.applyFrozenOrder(r.visible, frozenOrder, pinnedCards);
    if (list.length) keepOrder(f.frozen);
    r.visible = f.list;
  } else {
    r.visible = AtlasLogic.applyFrozenOrder(r.visible, frozenOrder, pinnedCards).list;   // a filter does not reset the order
  }
  return r;
}

function rerenderOrder() {
  lastSignature = "";
  renderActive(null, true);
}

function togglePin(sid) {
  pinnedCards = pinnedCards.includes(sid) ? pinnedCards.filter(x => x !== sid) : pinnedCards.concat(sid);
  store(PINS_KEY, pinnedCards);
  rerenderOrder();                        // pinned by you: the card moves to the top at once
}

function hideCard(s) {
  hiddenCards[s.session_id] = s.last_message_at || "";
  store(HIDDEN_KEY, hiddenCards);
  if (typeof selectedCard !== "undefined" && selectedCard === s.session_id) selectedCard = null;
  rerenderOrder();
}

function unhideAll() {
  hiddenCards = {};
  store(HIDDEN_KEY, hiddenCards);
  rerenderOrder();
}

function unhideCard(sid) {
  delete hiddenCards[sid];
  store(HIDDEN_KEY, hiddenCards);
  rerenderOrder();
}

function pinButton(s) {
  const on = pinnedCards.includes(s.session_id);
  const b = el("button", "pin" + (on ? " on" : ""), on ? "★" : "☆");
  b.type = "button";
  b.title = on ? i18n("active.unpin") : i18n("active.pinHint");
  b.setAttribute("aria-pressed", String(on));
  b.addEventListener("click", e => { e.stopPropagation(); togglePin(s.session_id); });
  return b;
}

function hideButton(s, mini) {
  const b = el("button", "hidebtn" + (mini ? " mini" : ""), i18n("active.hide"));
  b.type = "button";
  b.title = i18n("active.hideHint");
  b.addEventListener("click", e => { e.stopPropagation(); hideCard(s); });
  return mini ? iconify(b, HIDE_SVG, i18n("active.hideAria")) : b;
}
