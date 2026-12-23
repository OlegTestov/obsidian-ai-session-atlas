import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { loadPage, pageOrder } from "./helpers/page.mjs";

function fixture() {
  const page = loadPage(pageOrder().slice(0, pageOrder().indexOf("active-feed.js") + 1));
  page.document.createElement = () => ({
    children: [], listeners: {}, isConnected: true, classList: { add() {} },
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.children.push(node); return node; },
    replaceChildren(...nodes) { this.children = nodes; },
    setAttribute() {},
    addEventListener(type, callback) { this.listeners[type] = callback; },
  });
  return page;
}

test("delivered mid-turn messages reconcile one pending send per transcript entry", () => {
  const page = fixture();
  const run = code => vm.runInContext(code, page);
  run(`
    var earlier = "2026-09-01T10:00:00Z", at = "2026-09-01T10:00:01Z";
    var text = "Check " + "🧪".repeat(2200);
    var turn = { id: "original", prompt: "Start here", prompt_at: earlier, timeline: [
      { kind: "user", id: "steer", text: [...text].slice(0, 2000).join(""), text_len: 2206, images: 0, at },
    ] };
    showConversationSend("s", "first", { text, at, paths: [] });
    showConversationSend("s", "second", { text, at, paths: [] });
    reconcileConversationSends("s", [turn]);
  `);
  assert.equal(run('conversationSends.get("s").messages.size'), 1);
  run('reconcileConversationSends("s", [turn])');
  assert.equal(run('conversationSends.get("s").messages.size'), 1);
});

for (const includesCursor of [true, false]) {
  test(`Active polling keeps the continuation when it receives ${includesCursor ? "a rebuilt tail and" : "only"} the new prompt`, async () => {
    const page = fixture();
    const run = code => vm.runInContext(code, page);
    const previous = { id: "previous", prompt_at: "2026-09-01T10:00:00Z" };
    const tail = { id: "continued:1234", continued: true, reply: "Original reply" };
    const rebuilt = { ...tail, reply: "Updated reply" };
    const prompt = { id: "new", prompt: "New prompt" };
    const replies = [
      { turns: [tail], has_more: true, history: "first" },
      { turns: includesCursor ? [rebuilt, prompt] : [prompt], history: "second" },
      { turns: [previous], has_more: false, history: "second" },
    ];
    const requests = [];
    page.api = async url => { requests.push(new URL(url, page.location.href)); return replies.shift(); };
    page.drawnTurns = [];
    run(`IntersectionObserver = class { constructor(callback) { this.callback = callback; }
             observe() { this.callback([{ isIntersecting: true }]); } };
         renderSteps = turns => { drawnTurns = turns; return []; };
         var panel = conversationPanel({ session_id: "synthetic", status: "busy" }, "steps");
         panel.mount();`);
    await new Promise(setImmediate);
    run('panel.session.prompt_at = "2026-09-01T10:01:00Z"; panel.refresh();');
    await new Promise(setImmediate);
    assert.equal(requests[1].searchParams.get("since_id"), tail.id);
    assert.deepEqual(Array.from(page.drawnTurns), [includesCursor ? rebuilt : tail, prompt]);
    const button = run("panel.body.children[0]");
    await button.listeners.click();
    assert.equal(requests[2].searchParams.get("before_id"), tail.id);
    assert.equal(requests[2].searchParams.get("history"), "second");
    assert.deepEqual(Array.from(page.drawnTurns), [previous, includesCursor ? rebuilt : tail, prompt]);
  });
}

for (const [label, freshContinuation, replacement, hasMore, overlaps] of [
  ["a fresh tail", true, true, true], ["a real prompt at the start", false, true, false],
  ["a refetched tail", true, false, true], ["an overlapping page", false, true, true, true],
]) {
  test(`Active replaces a stale continuation with ${label}`, async () => {
    const page = fixture();
    const run = code => vm.runInContext(code, page);
    const old = { id: "continued:91118", continued: true, reply: "Stale reply" };
    const earlier = { id: "earlier", prompt: "Earlier prompt" };
    const first = { id: "first", prompt: "First prompt" };
    const fresh = freshContinuation
      ? { id: "continued:134111", continued: true, reply: "Later reply" }
      : { id: "new", prompt: "New prompt" };
    const loaded = overlaps ? [first, earlier] : [earlier];
    const latest = overlaps ? [earlier, fresh] : [fresh];
    const replies = [
      { turns: [old], has_more: true, history: "first" },
      { turns: loaded, has_more: false, history: "first" },
      { turns: latest, has_more: hasMore, reset: true, ...(replacement ? { replaces: old.id } : {}), history: "second" },
      { turns: latest, has_more: true, history: "second" },
    ];
    const requests = [];
    page.api = async url => { requests.push(new URL(url, page.location.href)); return replies.shift(); };
    page.drawnTurns = [];
    run(`IntersectionObserver = class { constructor(cb) { this.cb = cb; }
             observe() { this.cb([{ isIntersecting: true }]); } };
         renderSteps = turns => { drawnTurns = turns; return []; };
         var panel = conversationPanel({ session_id: "synthetic", status: "busy" }, "steps");
         panel.mount();`);
    await new Promise(setImmediate);
    await run("panel.body.children[0].listeners.click()");
    run('panel.session.last_activity_at = "later"; panel.refresh();');
    await new Promise(setImmediate);
    assert.equal(requests[2].searchParams.get("since_id"), old.id);
    assert.deepEqual(Array.from(page.drawnTurns), replacement && hasMore && !overlaps ? latest : [...loaded, fresh]);
    assert.equal(requests.length, replacement ? 3 : 4);
  });
}

test("Earlier pages through the gap after a replacement with an unseen latest page", async () => {
  const page = fixture();
  const run = code => vm.runInContext(code, page);
  const old = { id: "continued:100", continued: true, reply: "Stale" };
  const earlier = { id: "E", prompt: "Earlier" };
  const prompts = Array.from({ length: 6 }, (_, i) => ({ id: `N${i}`, prompt: `New ${i}` }));
  const replies = [
    { turns: [old], has_more: true, history: "first" },
    { turns: [earlier], has_more: false, history: "first" },
    { turns: prompts.slice(4), has_more: true, reset: true, replaces: old.id, history: "second" },
    { turns: prompts.slice(2, 4), has_more: true, history: "second" },
    { turns: prompts.slice(0, 2), has_more: true, history: "second" },
    { turns: [earlier], has_more: false, history: "second" },
  ];
  const requests = [];
  page.api = async url => { requests.push(new URL(url, page.location.href)); return replies.shift(); };
  page.drawnTurns = [];
  run(`IntersectionObserver = class { constructor(callback) { this.callback = callback; }
           observe() { this.callback([{ isIntersecting: true }]); } };
       renderSteps = turns => { drawnTurns = turns; return []; };
       var panel = conversationPanel({ session_id: "synthetic", status: "busy" }, "steps");
       panel.mount();`);
  const clickEarlier = () => run("panel.body.children[0].listeners.click()");
  await new Promise(setImmediate);
  await clickEarlier();
  assert.deepEqual(Array.from(page.drawnTurns), [earlier, old]);
  run('panel.session.last_activity_at = "later"; panel.refresh();');
  await new Promise(setImmediate);

  const restarted = Array.from(page.drawnTurns);
  for (const [index, beforeId] of ["N4", "N2", "N0"].entries()) {
    await clickEarlier();
    assert.equal(requests[index + 3].searchParams.get("before_id"), beforeId);
    assert.equal(requests[index + 3].searchParams.get("history"), "second");
  }
  assert.deepEqual(restarted, prompts.slice(4));
  assert.deepEqual(Array.from(page.drawnTurns), [earlier, ...prompts]);
  assert.equal(replies.length, 0);
});

test("the omitted-work marker appears before the continuation in Dialogue and Steps", () => {
  const page = fixture();
  const run = code => vm.runInContext(code, page);
  run('var tail = { id: "continued:1234", continued: true, gap_before: true, steps: [] };');
  for (const [locale, message] of [
    ["en", "Many earlier steps are not shown — open the terminal for the full history"],
    ["ru", "Ещё много шагов не показано — полная история в терминале"],
  ]) {
    page.I18N.setLang(locale);
    assert.equal(run('feedTurn(tail, true, {}).children[0].textContent'), message);
    assert.equal(run('stepsTurn(tail, true, false, {}, "all").children[0].textContent'), message);
  }
});

test("the message omission marker counts steps between the kept reply and next message", () => {
  const page = fixture();
  page.I18N.setLang("en");
  const labels = vm.runInContext(`
    renderMarkdown = text => ({ textContent: text });
    feedTurn({ prompt: "Root", reply: "Final reply", timeline: [
      { kind: "reply" },
      { kind: "omitted", messages: 2, steps: 3 },
      { kind: "user", text: "Next kept message" },
    ] }, true, {}).children.map(node => node.children[0]?.textContent || node.textContent)
  `, page);
  assert.deepEqual(Array.from(labels).filter(text => [
    "Final reply", "2 earlier messages hidden · 3 steps hidden", "Next kept message",
  ].includes(text)), ["Final reply", "2 earlier messages hidden · 3 steps hidden", "Next kept message"]);
});

// The live failure: the header was fresh, the panel believed it was hidden and never asked for its feed.
for (const [label, reports, box, asks] of [
  ["several reports at once end with visible", [[false, true]], null, true],
  ["the last report is wrong but the card is in view", [[true], [false]], [10, 200], true],
  ["the card is scrolled out of the grid", [[true], [false]], [900, 1100], false],
  ["the pane is hidden", [[true], [false]], [0, 0], false],
]) {
  test(`a card feed ${asks ? "updates" : "stays idle"} when ${label}`, async () => {
    const page = fixture();
    const run = code => vm.runInContext(code, page);
    const grid = { getBoundingClientRect: () => ({ top: 0, bottom: 800, left: 0, right: 600 }) };
    const query = page.document.querySelector.bind(page.document);
    page.document.querySelector = selector => selector === "#active-grid" ? grid : query(selector);
    let requests = 0;
    page.api = async () => { requests++; return { turns: [], has_more: false }; };
    run(`IntersectionObserver = class { constructor(cb) { observerCallback = cb; } observe() {} };
         var observerCallback;
         renderSteps = () => [];
         var panel = conversationPanel({ session_id: "synthetic", status: "idle" }, "steps");
         panel.mount();`);
    const [top, bottom] = box || [900, 1100];
    run("panel").body.getBoundingClientRect = () => ({ top, bottom, height: bottom - top, left: 0, right: 600 });
    for (const report of reports) run("observerCallback")(report.map(isIntersecting => ({ isIntersecting })));
    await new Promise(setImmediate);
    const before = requests;
    run('panel.session.reply_at = "later"; panel.refresh();');
    await new Promise(setImmediate);
    assert.equal(requests - before, asks ? 1 : 0);
  });
}
