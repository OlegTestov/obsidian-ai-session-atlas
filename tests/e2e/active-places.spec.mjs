// Active, all sessions: a card keeps its place whatever its session does; the reply field and its buttons.
import { api, expect, ids, run, test } from "./fixtures.mjs";

const order = page => page.locator("#active-grid .acard").evaluateAll(cards => cards.map(c => c.dataset.id));

async function sessions(page, states) {
  const snapshot = await api("/api/active");
  const base = snapshot.sessions.find(s => s.session_id === ids.claudeLive);
  const make = (id, i) => ({ ...base, session_id: id, title: id, pid: base.pid,
    process_started_at: `2026-11-01T0${i}:00:00+00:00`, status: states[id] || "idle", activity: states[id] || "idle" });
  await page.route("**/api/active?*", route => route.fulfill({ json: { ...snapshot,
    sessions: states.list.map(make), recent_closed: [], background_jobs: [] } }));
  await page.route("**/api/active/feed?*", route => route.fulfill({ json: { turns: [] } }));
}

test("a card stays in its place while its session works, waits, asks, and after a reload", async ({ page, open }) => {
  const states = { list: ["a", "b", "c", "d"] };
  await sessions(page, states);
  await open("active");
  await expect(page.locator("#active-grid .acard")).toHaveCount(4);
  const places = await order(page);
  for (const state of ["busy", "background", "waiting", "idle"]) {
    states.b = state;
    await expect(page.locator(`.acard[data-id="b"] .state`)).toBeVisible();
    await page.evaluate(() => loadActive());
    await expect.poll(() => page.evaluate(() => activeSessions.find(s => s.session_id === "b").activity)).toBe(state);
    expect(await order(page), state).toEqual(places);
  }
  // Another section of the page and back, then a reload: still the same places.
  states.d = "busy";
  await page.locator("#view-search").click();
  await page.locator("#view-active").click();
  expect(await order(page)).toEqual(places);
  await page.reload();
  await expect(page.locator("#active-grid .acard")).toHaveCount(4);
  expect(await order(page)).toEqual(places);
  // Closed and opened again: back to its place. A new one: at the end.
  states.list = ["a", "c", "d"];
  await expect(page.locator("#active-grid .acard")).toHaveCount(3);
  states.list = ["a", "b", "c", "d", "new"];      // the newest: by start time it would come first
  await expect(page.locator("#active-grid .acard")).toHaveCount(5);
  expect(await order(page)).toEqual([...places, "new"]);
  await page.reload();
  await expect(page.locator("#active-grid .acard")).toHaveCount(5);
  expect(await order(page)).toEqual([...places, "new"]);
});

test("the counters above the cards go through the cards of one state", async ({ page, open }) => {
  await sessions(page, { list: ["a", "b", "c", "d"], a: "busy", c: "busy" });
  await open("active");
  const works = page.locator(".asec h3 .st.works");
  await expect(works.locator(".n")).toHaveText("2");
  await expect(page.locator(".asec h3 .st.decide")).toHaveCount(0);
  const picked = () => page.locator(".acard.sel").getAttribute("data-id");
  const seen = [];
  for (let i = 0; i < 3; i++) { await works.click(); seen.push(await picked()); }
  expect(new Set(seen.slice(0, 2))).toEqual(new Set(["a", "c"]));
  expect(seen[2]).toBe(seen[0]);
});

async function openWithTab(page, lang) {
  await page.route("**/e2e-places-host.html", route => route.fulfill({ contentType: "text/html", body: `<!doctype html><body style="margin:0">
<iframe id="atlas" src="/?lang=${lang}#view=active&am=full" style="width:100vw;height:100vh;border:0"></iframe><script>
const tabs = [{ ptyPid: ${run.pids.claude.shell}, title: "claude tab" }];
addEventListener("message", e => { if (e.data?.type === "list-tabs") e.source.postMessage({ source: "session-atlas-host", type: "tabs", tabs }, "*"); });
</script></body>` }));
  await page.goto(`${run.base}/e2e-places-host.html`);
  return page.frameLocator("#atlas").locator(`.acard[data-id="${ids.claudeLive}"]`);
}

test("the text takes the whole width, the state line and the buttons share the row below", async ({ page, lang }) => {
  const card = await openWithTab(page, lang);
  const box = card.locator(".composer"), area = box.locator("textarea"), send = box.locator(".send");
  await expect(area).toBeEnabled();
  const inside = async () => {
    const [outer, ...inner] = await Promise.all([box, area, send, box.locator(".clip")].map(l => l.boundingBox()));
    for (const r of inner) {
      expect(r.x).toBeGreaterThanOrEqual(outer.x); expect(r.y).toBeGreaterThanOrEqual(outer.y);
      expect(r.x + r.width).toBeLessThanOrEqual(outer.x + outer.width); expect(r.y + r.height).toBeLessThanOrEqual(outer.y + outer.height);
    }
    return { box: outer, area: inner[0], send: inner[1] };
  };
  const sizes = [];
  for (const text of ["short", Array.from({ length: 12 }, (_, i) => `Line ${i}`).join("\n")]) {
    await area.fill(text);
    const { box: b, area: a, send: s } = await inside(), line = await box.locator(".info").boundingBox();
    expect(b.width - a.width).toBeLessThanOrEqual(10);
    for (const r of [s, line]) expect(r.y).toBeGreaterThanOrEqual(a.y + a.height);
    expect(line.x + line.width).toBeLessThanOrEqual(s.x);
    const right = b.x + b.width - s.x - s.width, bottom = b.y + b.height - s.y - s.height;
    expect(right).toBeGreaterThanOrEqual(5); expect(Math.abs(right - bottom)).toBeLessThanOrEqual(0.5);
    sizes.push(b.height);
  }
  expect(sizes[1]).toBeGreaterThan(sizes[0] + 60);
  await expect(card.locator(".info .state")).toBeVisible(); await expect(card.locator(".head > .dot")).toBeVisible();
  await expect(area).toBeFocused();
  await area.fill("short");
  expect((await inside()).box.height).toBe(sizes[0]);
});

test("the reply frame shows focus, and the send button steps back while there is nothing to send", async ({ page, lang }) => {
  const card = await openWithTab(page, lang);
  const box = card.locator(".composer"), area = box.locator("textarea"), send = box.locator(".send");
  await expect(area).toBeEnabled();
  const accent = await box.evaluate(el => {
    const probe = el.ownerDocument.createElement("i");
    probe.className = "pill acc";                       // drawn in the page's colour
    el.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(send).not.toHaveCSS("background-color", accent);
  await area.focus();
  await expect(box).toHaveCSS("border-top-color", accent);
  await area.fill("text");
  await expect(box).toHaveCSS("border-top-color", accent);
  await expect(send).toHaveCSS("background-color", accent);
  await area.fill("");
  await expect(send).not.toHaveCSS("background-color", accent);
  await expect(box).toHaveCSS("border-top-color", accent);
  await area.blur();
  await expect(box).not.toHaveCSS("border-top-color", accent);
  // A field that cannot be answered does not light up under a dragged file.
  await box.evaluate(el => { el.classList.add("off"); el.closest(".answer").classList.add("drop"); });
  await expect(box).not.toHaveCSS("border-top-color", accent);
});

test("the icons in a card's header have one size", async ({ page, open }) => {
  await sessions(page, { list: ["a"], a: "busy" });
  await open("active");
  await page.locator('[data-mode="full"]').click();
  const widths = await page.locator(".acard .card-head-actions .hico svg").evaluateAll(all => all.map(svg => svg.getBoundingClientRect().width));
  expect(widths.length).toBeGreaterThanOrEqual(3);
  expect(new Set(widths)).toEqual(new Set([14]));
});

test("a click survives a card update between press and release", async ({ page, open }) => {
  const states = { list: ["a", "b"] };
  await sessions(page, states);
  await open("active");
  await page.locator('[data-mode="full"]').click();
  const box = await page.locator('.acard[data-id="b"] .hidebtn').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  states.a = "busy";
  await page.evaluate(() => loadActive());
  await expect.poll(() => page.evaluate(() => activeSessions.find(s => s.session_id === "a").activity)).toBe("busy");
  await page.mouse.up();
  await expect(page.locator('.acard[data-id="b"]')).toHaveCount(0);
  await expect(page.locator('.acard[data-id="a"]')).toHaveClass(/busy/);
});

test("the state line fits a narrow card and returns to the top in the terminal view", async ({ page, lang }) => {
  await page.setViewportSize({ width: 420, height: 800 });
  const card = await openWithTab(page, lang);
  const send = card.locator(".composer .send");
  await expect(card.locator("textarea")).toBeEnabled();
  const [c, s, line] = await Promise.all([card, send, card.locator(".composer .info")].map(l => l.boundingBox()));
  expect(s.x + s.width).toBeLessThanOrEqual(c.x + c.width);
  expect(line.x + line.width).toBeLessThanOrEqual(s.x);
  await expect(card.locator(".info")).toHaveCount(1);

  const frame = page.frames().find(f => f.url().includes("view=active"));
  await frame.evaluate(([sid, pid]) => {
    hostInlineTabs.add(pid);
    cardViews.set(sid, "terminal");
    renderActive(null, true);
  }, [ids.claudeLive, run.pids.claude.shell]);
  await expect(card).toHaveClass(/terminal-mode/);
  await expect(card.locator(":scope > .info .state")).toBeVisible();
  await expect(card.locator(".head > .dot")).toHaveCount(0);
});

test("an unread session has one dot by its title, not two", async ({ page, lang }) => {
  const card = await openWithTab(page, lang);
  await expect(card.locator(".head > .dot")).toBeVisible();
  await page.frames().find(f => f.url().includes("view=active")).evaluate(sid => {
    hostUnread.add(sid);
    applyUnread();                    // in place, without a redraw
  }, ids.claudeLive);
  await expect(card.locator(".head > .unread-dot")).toBeVisible();
  await expect(card.locator(".head > .dot")).toBeHidden();
});
