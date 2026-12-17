// Search: both agents by default, the Agent filter, full-text search across both, the session card.
import { api, expect, ids, run, stored, test } from "./fixtures.mjs";
import { PHRASES } from "./corpus.mjs";

const list = page => page.locator("#list .row");
const row = (page, id) => page.locator(`#list .row[data-id="${id}"]`);

/** Type a query and wait for the list drawn for it (search runs on a debounce). */
async function search(page, q) {
  await page.locator("#q").fill(q);
  await expect(page.locator("#list")).toHaveAttribute("data-q", q);
  await expect(page.locator("#list")).not.toHaveAttribute("aria-busy", "true");
}

async function pickAgents(page, want) {
  await page.locator("#search-agent .ms-btn").click();
  const pop = page.locator("#search-agent .ms-pop");
  await expect(pop).toBeVisible();
  // Tick the wanted ones first: the last ticked agent cannot be unticked.
  for (const [name, on] of [["Claude Code", want.includes("claude")], ["Codex", want.includes("codex")]]
    .sort((a, b) => Number(b[1]) - Number(a[1]))) {
    const box = pop.locator("label", { hasText: name }).locator("input");
    if ((await box.isChecked()) !== on) await box.setChecked(on);
  }
  await page.keyboard.press("Escape");
  await page.locator("#list").click({ position: { x: 5, y: 5 } });      // an outside click closes the list
  await expect(pop).toBeHidden();
}

/** Every row's badge matches the agent the server has for that session. */
async function expectBadges(page, only) {
  // An index refresh can redraw the list: check the settled list as a whole before row by row.
  if (only) await expect(list(page).locator(`.agent-badge:not(.${only})`)).toHaveCount(0);
  const rows = await list(page).all();
  expect(rows.length).toBeGreaterThan(0);
  const all = await api("/api/sessions?limit=200");
  const agentOf = Object.fromEntries(all.results.map(r => [r.session_id, r.agent]));
  for (const r of rows) {
    const id = await r.getAttribute("data-id");
    const agent = only || agentOf[id];
    await expect(r.locator(".agent-badge")).toHaveClass(new RegExp(`\\b${agent}\\b`));
    await expect(r.locator(".agent-badge")).toHaveText(agent === "codex" ? "Codex" : "Claude Code");
  }
}

test("both agents are listed by default with their badges", async ({ page, open, t }) => {
  await open();
  const expected = await api("/api/sessions?limit=200");
  await expect(page.locator("#chips .count")).toHaveText(t.sessions(expected.count));
  await expect(list(page)).toHaveCount(expected.shown);
  expect(new Set(expected.results.map(r => r.agent))).toEqual(new Set(["claude", "codex"]));
  await expect(row(page, ids.codexLedger).locator(".agent-badge.codex")).toHaveText("Codex");
  await expect(row(page, ids.claudeMain).locator(".agent-badge.claude")).toHaveText("Claude Code");
  await expect(row(page, ids.claudeMain).locator(".meta")).toContainText("ABC-12");
  await expect(page.locator("#search-agent .ms-btn")).toHaveAttribute("title", `${t.agent}: Claude Code, Codex`);
  await expect(page.locator("#search-agent .ms-btn svg.agent-icon")).toHaveCount(2);
  await expect(page.locator("#search-agent .ms-btn")).not.toContainText("Claude Code");
  await expectBadges(page);
  // Background runs (a headless Claude run, `codex exec`) are hidden until asked for.
  await expect(row(page, ids.codexExec)).toHaveCount(0);
  await expect(row(page, ids.claudeHeadless)).toHaveCount(0);
  await page.locator("#automation").check();
  await expect(row(page, ids.codexExec).locator(".agent-badge.codex")).toBeVisible();
  await expect(row(page, ids.claudeHeadless).locator(".agent-badge.claude")).toBeVisible();
});

test("the Agent filter narrows the list, sends agent= and survives a reload", async ({ page, open, t }) => {
  await open();
  const both = await api("/api/sessions?limit=200");
  const codexOnly = await api("/api/sessions?limit=200&agent=codex");
  const claudeOnly = await api("/api/sessions?limit=200&agent=claude");
  expect(codexOnly.count + claudeOnly.count).toBe(both.count);
  await expect(page.locator("#chips .count")).toHaveText(t.sessions(both.count));

  const sent = page.waitForRequest(r => /\/api\/sessions\?.*agent=codex/.test(r.url()));
  await pickAgents(page, ["codex"]);
  await sent;
  await expect(page.locator("#chips .count")).toHaveText(t.sessions(codexOnly.count));
  await expect(list(page)).toHaveCount(codexOnly.shown);
  await expectBadges(page, "codex");
  await expect(row(page, ids.claudeMain)).toHaveCount(0);
  await expect(page.locator("#chips")).toContainText("Codex");
  expect((await stored(page, "atlas.agents")).search).toEqual(["codex"]);
  // The last ticked agent cannot be unticked: an empty pick would show an empty page.
  await page.locator("#search-agent .ms-btn").click();
  await expect(page.locator("#search-agent .ms-pop label", { hasText: "Codex" }).locator("input")).toBeDisabled();
  await page.locator("#list").click({ position: { x: 5, y: 5 } });

  await page.reload();
  await expect(page.locator("#search-agent .ms-btn")).toHaveText("Codex● ▾");
  await expect(page.locator("#search-agent .ms-btn")).toHaveAttribute("title", `${t.agent}: Codex`);
  await expect(page.locator("#chips .count")).toHaveText(t.sessions(codexOnly.count));
  await expectBadges(page, "codex");

  await pickAgents(page, ["claude"]);
  await expect(page.locator("#chips .count")).toHaveText(t.sessions(claudeOnly.count));
  await expect(list(page)).toHaveCount(claudeOnly.shown);
  await expectBadges(page, "claude");
  await expect(row(page, ids.codexLedger)).toHaveCount(0);
  await page.reload();
  await expect(page.locator("#chips .count")).toHaveText(t.sessions(claudeOnly.count));

  const unfiltered = page.waitForRequest(r => /\/api\/sessions\?/.test(r.url()) && !/agent=/.test(r.url()));
  await pickAgents(page, ["claude", "codex"]);
  await unfiltered;
  await expect(page.locator("#chips .count")).toHaveText(t.sessions(both.count));
  await expectBadges(page);
  await page.reload();
  await expect(page.locator("#chips .count")).toHaveText(t.sessions(both.count));
  expect((await stored(page, "atlas.agents")).search).toEqual(["claude", "codex"]);
});

test("full-text search finds text that only one agent's transcript has", async ({ page, open }) => {
  await open();
  await search(page, PHRASES.codexOnly);
  await expect(row(page, ids.codexLedger)).toBeVisible();
  await expectBadges(page, "codex");
  await expect(row(page, ids.codexLedger).locator(".frag")).toContainText("flamingo");

  await search(page, PHRASES.claudeOnly);
  await expect(list(page)).toHaveCount(1);
  await expect(row(page, ids.claudeMain).locator(".agent-badge.claude")).toBeVisible();
  await expect(row(page, ids.claudeMain).locator(".frag")).toContainText("marmalade");

  // The filter applies to search results too.
  await pickAgents(page, ["codex"]);
  await expect(page.locator("#list .row")).toHaveCount(0);
  await expect(page.locator("#list .empty")).toBeVisible();
});

test("a Codex card: title from Codex's state database, conversation, files, codex resume", async ({ page, open, t }) => {
  await open();
  await row(page, ids.codexLedger).click();
  const card = page.locator("#card");
  await expect(card.locator("h3")).toHaveText(PHRASES.codexTitle);
  await expect(card.locator(".sub .agent-badge.codex")).toHaveText("Codex");
  await expect(card.locator("summary", { hasText: t.userPrompts })).toHaveCount(0);
  await card.locator("summary", { hasText: t.feed }).click();
  await expect(card.locator(".catalog-feed-body .mine")).toContainText(`Find why the ${PHRASES.codexOnly} totals drift`);
  await expect(card.locator(".catalog-feed-body .ftxt:not(.mine)")).toContainText("Rounding fixed in ledger.py.");
  await expect(card.locator(".catalog-feed-body .fwho").last()).toContainText("Codex");
  await card.locator("summary", { hasText: t.editedFiles(1) }).click();
  await expect(card.locator("ul.files li")).toHaveText(run.corpus.cwds.billing + "/billing/ledger.py");
  await card.locator("#bar button.primary", { hasText: t.resume }).click();
  await expect(page.locator("#modal")).toBeVisible();
  await expect(page.locator("#m-body")).toHaveText(`cd ${run.corpus.cwds.billing} && codex resume ${ids.codexLedger}`);
  await page.locator("#m-close").click();
  // The address keeps the open card: a reload shows it again.
  await page.reload();
  await expect(page.locator("#card h3")).toHaveText(PHRASES.codexTitle);
});

test("a Claude card: compaction, edited files and claude --resume", async ({ page, open, t }) => {
  await open();
  await row(page, ids.claudeMain).click();
  const card = page.locator("#card");
  await expect(card.locator("h3")).toHaveText("Fix the flaky login test for ABC-12");
  await expect(card.locator(".sub .agent-badge.claude")).toHaveText("Claude Code");
  await expect(card.locator(".block.lead")).toContainText("raising the retry count");
  await card.locator("summary", { hasText: t.feed }).click();
  await expect(card.locator(".catalog-feed-body .fturn")).toHaveCount(2);
  await expect(card.locator(".catalog-feed-body .ftxt:not(.mine)").last()).toContainText("Documented in README.md.");
  await expect(card.locator(".catalog-feed-body .fwho").last()).toContainText("Claude");
  await card.locator("summary", { hasText: t.editedFiles(2) }).click();
  await expect(card.locator("ul.files")).toContainText(run.corpus.cwds.demo + "/src/login.py");
  await card.locator("#bar button.primary", { hasText: t.resume }).click();
  await expect(page.locator("#m-body")).toHaveText(`cd ${run.corpus.cwds.demo} && claude --resume ${ids.claudeMain}`);
  await page.locator("#m-close").click();
});

// A narrow pane (Obsidian split in two): search stays on top, the other filters fold behind a button.
test("narrow pane: the search field stays, Filters opens the rest, a found session opens below", async ({ page, open }) => {
  await page.setViewportSize({ width: 680, height: 900 });
  await open();
  await expect(page.locator("#q")).toBeVisible();
  await expect(page.locator("#project")).toBeHidden();
  const toggle = page.locator("#filters-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#project")).toBeVisible();
  await toggle.click();
  await expect(page.locator("#project")).toBeHidden();
  await search(page, PHRASES.claudeOnly);
  await row(page, ids.claudeMain).click();
  await expect(page.locator("#bar")).toBeVisible();
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width, "no sideways scroll").toBeLessThanOrEqual(680);
});


test("background search refresh preserves scrolling during the request and the visible row", async ({ page, open }) => {
  const base = await api("/api/sessions?limit=200");
  let results = Array.from({length:60}, (_,i) => ({...base.results[i % base.results.length], session_id:`scroll-${i}`}));
  let release;
  let delay = false;
  await page.route("**/api/sessions?*", async route => {
    if (delay) await new Promise(resolve => { release = resolve; });
    await route.fulfill({json:{...base, results, count:results.length, shown:results.length, indexing:false}});
  });
  await open();
  await expect(page.locator("#list .row")).toHaveCount(60);
  await page.evaluate(() => { document.querySelector("#list").scrollTop = 200; });
  delay = true;
  await page.evaluate(() => { window.refreshScrollTest = window.loadList(true); });
  await expect.poll(() => !!release).toBe(true);
  const before = await page.evaluate(() => {
    const box = document.querySelector("#list"); box.scrollTop = 800;
    const top = box.getBoundingClientRect().top;
    const row = [...box.querySelectorAll(".row")].find(r => r.getBoundingClientRect().bottom > top);
    return {id:row.dataset.id, offset:row.getBoundingClientRect().top-top, scroll:box.scrollTop};
  });
  // A new result and taller preceding rows must not move the card being read.
  results = [{...results[0],session_id:"new-result"}, ...results.map(r => ({...r,title:r.title+" extra words ".repeat(10)}))];
  release();
  await page.evaluate(async () => {
    await window.refreshScrollTest;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const after = await page.evaluate(id => {
    const box=document.querySelector("#list");
    const row=[...box.querySelectorAll(".row")].find(r=>r.dataset.id===id);
    return row.getBoundingClientRect().top-box.getBoundingClientRect().top;
  }, before.id);
  expect(Math.abs(after-before.offset)).toBeLessThan(2);
});

// UI pagination uses a synthetic large response; the card smoke tests above read real archived files.
test("search dialogue loads lazily, keeps the reading position when paging and retries a failed page", async ({ page, open, t }) => {
  await page.setViewportSize({ width: 680, height: 700 });
  const turns = Array.from({ length: 40 }, (_, i) => ({
    prompt: `QUESTION_${i + 1} ` + "a long readable message ".repeat(12),
    prompt_at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    reply: `ANSWER_${i + 1}`, reply_at: new Date(Date.UTC(2026, 0, 1, 0, i, 10)).toISOString(),
    steps: [], images: 0, interrupted: false,
  }));
  let calls = 0, fail = true, release;
  page.expectHttpError(/\/api\/active\/feed\?/);
  await page.route(`**/api/active/feed?*session_id=${ids.codexLedger}*`, async route => {
    calls++;
    if (!new URL(route.request().url()).searchParams.has("before")) {
      await route.fulfill({ json: { turns: turns.slice(20), has_more: true } });
    } else if (fail) {
      fail = false;
      await route.fulfill({ status: 503, json: { error: "temporary failure" } });
    } else {
      await new Promise(resolve => { release = resolve; });
      await route.fulfill({ json: { turns: turns.slice(0, 20), has_more: false } });
    }
  });
  await open();
  await row(page, ids.codexLedger).click();
  expect(calls).toBe(0);
  const summary = page.locator("#card summary", { hasText: t.feed });
  const body = page.locator(".catalog-feed-body");
  await summary.click();
  await expect(body.locator(".fturn")).toHaveCount(20);
  await expect.poll(() => body.evaluate(e => e.scrollHeight - e.scrollTop - e.clientHeight)).toBeLessThan(3);
  expect(await body.evaluate(e => e.clientHeight)).toBeLessThanOrEqual(456);
  await body.evaluate(e => { e.scrollTop = 0; });
  await expect(body.locator(".empty")).toContainText("temporary failure");
  expect(calls).toBe(2); // a failure must not start an automatic retry loop
  await body.locator(".fearlier").click();
  await expect.poll(() => !!release).toBe(true);
  const before = await body.locator(".fturn").first().evaluate(e => ({ text: e.textContent, top: e.getBoundingClientRect().top }));
  release();
  await expect(body.locator(".fturn")).toHaveCount(40);
  const after = await body.locator(".fturn").nth(20).evaluate(e => ({ text: e.textContent, top: e.getBoundingClientRect().top }));
  expect(after.text).toBe(before.text);
  expect(Math.abs(after.top - before.top)).toBeLessThan(3);
  await expect(body.locator(".fearlier")).toHaveCount(0);
  await summary.click();
  await summary.click();
  expect(calls).toBe(3);
  await expect(body.locator(".fturn")).toHaveCount(40);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(680);
});

test("search dialogue retries the initial failure and ignores a response for a closed card", async ({ page, open, t }) => {
  let calls = 0, release;
  page.expectHttpError(/\/api\/active\/feed\?/);
  await page.route(`**/api/active/feed?*session_id=${ids.codexLedger}*`, async route => {
    if (++calls === 1) await route.fulfill({ status: 503, json: { error: "try again" } });
    else {
      await new Promise(resolve => { release = resolve; });
      await route.fulfill({ json: { turns: [{prompt:"STALE_CARD_MESSAGE", prompt_at:"2026-01-01T00:00:00Z",steps:[], reply:"old"}], has_more:false } });
    }
  });
  await open();
  await row(page, ids.codexLedger).click();
  await page.locator("#card summary", { hasText: t.feed }).click();
  await expect(page.locator(".catalog-feed-body .empty")).toContainText("try again");
  await page.locator(".catalog-feed-body .fearlier").click();
  await expect.poll(() => !!release).toBe(true);
  await row(page, ids.claudeMain).click();
  await expect(page.locator("#card h3")).toContainText("flaky login");
  release();
  await page.locator("#card summary", { hasText: t.feed }).click();
  await expect(page.locator(".catalog-feed-body .fturn")).toHaveCount(2);
  await expect(page.locator("#card")).not.toContainText("STALE_CARD_MESSAGE");
});

test("live search: an emptied box drops the search at once, Enter skips the typing pause", async ({ page, open }) => {
  const word = PHRASES.codexOnly.split(" ")[0];
  let delay = 0;
  await page.route("**/api/sessions*", async r => {
    if (delay) await new Promise(done => setTimeout(done, delay));
    await r.continue();
  });
  await open("search");
  const { shown: all } = await api("/api/sessions");
  await expect(list(page)).toHaveCount(all);
  const chip = page.locator("#chips .chip", { hasText: word });

  // Typing waits for a pause: no request for the word goes out mid-typing.
  const early = page.waitForRequest(r => r.url().includes(`q=${word}`), { timeout: 150 }).catch(() => null);
  await page.locator("#q").fill(word);
  expect(await early).toBeNull();
  await expect(page.locator("#list")).toHaveAttribute("data-q", word);
  await expect(chip).toHaveCount(1);

  // A slow answer: the chip goes the moment the box is emptied and the list shows it is loading.
  delay = 1500;
  await page.locator("#q").fill("");
  await expect(chip).toHaveCount(0, { timeout: 300 });
  await expect(page.locator("#qplan")).toBeEmpty();
  await expect(page.locator("#list")).toHaveClass(/loading/);
  await expect(page.locator("#list")).toHaveAttribute("data-q", "");
  await expect(page.locator("#list")).not.toHaveClass(/loading/);
  await expect(list(page)).toHaveCount(all);

  // Enter sends the query without waiting for the pause.
  delay = 0;
  await page.locator("#q").fill(word);
  const sent = page.waitForRequest(r => r.url().includes(`q=${word}`), { timeout: 120 });
  await page.locator("#q").press("Enter");
  await sent;
  await expect(page.locator("#list")).toHaveAttribute("data-q", word);
});

async function delayCard(page, error = false) {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(url => url.pathname === `/api/session/${ids.codexLedger}` && url.searchParams.get("view") === "card",
    async route => {
      await gate;
      if (error) await route.fulfill({ status: 503, json: { error: "session unavailable" } });
      else await route.continue();
    }, { times: 1 });
  return release;
}

test("slow session shows progress, explains the wait and clears on success", async ({ page, open, lang }) => {
  const release = await delayCard(page);
  await open();
  await row(page, ids.codexLedger).click();
  const status = page.locator("#card [role=status]");
  try {
    await expect(status).toBeVisible();
    await expect(status).toHaveText(lang === "ru" ? "Загружаем сессию…" : "Loading session…");
    const animation = () => status.locator("strong").evaluate(node => getComputedStyle(node, "::before").animationName);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    expect(await animation()).not.toBe("none");
    await expect(status).toContainText(lang === "ru" ? "чуть больше времени" : "a little longer");
    await search(page, PHRASES.codexOnly);
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await animation()).toBe("none");
    await expect(status).toBeVisible();
  } finally { release(); }
  await expect(page.locator("#card h3")).toHaveText(PHRASES.codexTitle);
  await expect(status).toHaveCount(0);
});

test("a late session response cannot replace a newer selection", async ({ page, open }) => {
  const release = await delayCard(page);
  await open();
  await row(page, ids.codexLedger).waitFor();
  await page.evaluate(id => { window.firstCard = window.openCard(id); }, ids.codexLedger);
  await row(page, ids.claudeMain).click();
  const title = page.locator("#card h3");
  try { await expect(title).toContainText("flaky login"); }
  finally { release(); }
  await page.evaluate(() => window.firstCard);
  await expect(title).toContainText("flaky login", { timeout: 500 });
});

test("session error replaces the loading status", async ({ page, open }) => {
  page.expectHttpError(/\/api\/session\//);
  const release = await delayCard(page, true);
  await open();
  await row(page, ids.codexLedger).click();
  const status = page.locator("#card [role=status]");
  try { await expect(status.locator("strong")).toBeVisible(); }
  finally { release(); }
  await expect(page.locator("#card")).toContainText("session unavailable");
  await expect(status).toHaveCount(0);
  await row(page, ids.codexLedger).click();
  await expect(page.locator("#card h3")).toHaveText(PHRASES.codexTitle);
});

test("the session opens while its history is pending and a late excerpt stays with its own card", async ({ page, open }) => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(url => url.pathname === `/api/session/${ids.codexLedger}` && url.searchParams.get("view") === "state",
    async route => {
      await gate;
      await route.fulfill({ json: { state: { last_answer: "STALE_EXCERPT" } } });
    });
  await open();
  const card = page.locator("#card");
  try {
    await row(page, ids.codexLedger).waitFor();
    await page.evaluate(id => { window.firstCard = window.openCard(id); }, ids.codexLedger);
    await expect(card.locator("h3")).toHaveText(PHRASES.codexTitle);
    await expect(card.locator("#bar button.primary")).toBeEnabled();
    await expect(card.locator(".lead [role=status] strong")).toBeVisible();
    await row(page, ids.claudeMain).click();
    await expect(card.locator(".lead")).toContainText("raising the retry count");
  } finally { release(); }
  await page.evaluate(() => window.firstCard);
  await expect(card.locator(".lead")).not.toContainText("STALE_EXCERPT");
});

test("a failed excerpt can be retried without losing the session actions", async ({ page, open }) => {
  page.expectHttpError(/\/api\/session\//);
  await page.route(url => url.pathname === `/api/session/${ids.codexLedger}` && url.searchParams.get("view") === "state",
    route => route.fulfill({ status: 503, json: { error: "history unavailable" } }), { times: 1 });
  await open();
  await row(page, ids.codexLedger).click();
  const lead = page.locator("#card .lead");
  await expect(lead).toContainText("history unavailable");
  await expect(page.locator("#bar button.primary")).toBeEnabled();
  await lead.locator("button").click();
  await expect(lead).toContainText("Rounding fixed in ledger.py.");
  await expect(lead.locator("[role=status]")).toHaveCount(0);
});
