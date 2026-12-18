import fs from "node:fs";
import path from "node:path";
import { api, expect, ids, run, test } from "./fixtures.mjs";
/* global activeTimer -- the catalog page owns this binding */

const boards = Array.from({ length: 12 }, (_, index) => ({
  id: `workspace-${index}`, name: `Workspace ${index + 1}`, columns: 1, rows: 1, slots: [null],
}));

async function openStrip(page, open) {
  const {build} = await api("/api/workspaces");
  await page.route("**/api/workspaces", route => route.fulfill({ json: {revision:1,boards,build} }));
  await page.setViewportSize({ width: 720, height: 900 });
  await open("active");
  const strip = page.locator("#workspace-tabs");
  await expect(strip.getByRole("button")).toHaveCount(boards.length + 1);
  return strip;
}

test("vertical wheel scrolls the workspace strip and releases at both ends", async ({ page, open }) => {
  const strip = await openStrip(page, open);
  const dispatch = (deltaY, options = {}) => strip.evaluate((node, init) =>
    node.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init })), { deltaY, ...options });
  expect(await dispatch(-480)).toBe(true);
  await strip.hover();
  await page.mouse.wheel(0, 480);
  await expect.poll(() => strip.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
  await strip.evaluate(node => { node.scrollLeft = 0; });
  expect(await dispatch(2, { deltaMode: 1 })).toBe(false);
  expect(await strip.evaluate(node => node.scrollLeft)).toBe(32);
  expect(await dispatch(1, { deltaX: 10 })).toBe(true);
  expect(await dispatch(480, { ctrlKey: true })).toBe(true);
  expect(await dispatch(480, { metaKey: true })).toBe(true);
  expect(await dispatch(50, { deltaMode: 2 })).toBe(false);
  expect(await dispatch(480)).toBe(true);
  expect(await dispatch(-480)).toBe(false);
});

test("workspace arrows only appear on overflow and the selected tab stays in view", async ({ page, open, lang }) => {
  const strip = await openStrip(page, open);
  const prev = page.getByRole("button", { name: lang === "ru" ? "Предыдущие воркспейсы" : "Previous workspaces" });
  const next = page.getByRole("button", { name: lang === "ru" ? "Следующие воркспейсы" : "Next workspaces" });
  await expect(prev).toBeVisible();
  await expect(next).toBeVisible();
  await next.click();
  await expect.poll(() => strip.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
  await prev.click();
  await expect.poll(() => strip.evaluate(node => node.scrollLeft)).toBe(0);
  await page.evaluate(id => window.chooseWorkspace(id), boards.at(-1).id);
  const selected = strip.locator('[aria-current="page"]');
  await expect(selected).toHaveText(boards.at(-1).name);
  await expect.poll(() => selected.evaluate(node =>
    node.getBoundingClientRect().right - node.parentElement.getBoundingClientRect().right)).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 2400, height: 900 });
  await expect(prev).toBeHidden();
  await expect(next).toBeHidden();
});

test("workspace rerender keeps focus on the same board button", async ({ page, open }) => {
  const strip = await openStrip(page, open);
  const button = strip.getByRole("button", { name: boards[1].name, exact: true });
  await button.focus();
  await expect(button).toBeFocused();
  const renamed = [{ ...boards[0], name: "Updated elsewhere" }, ...boards.slice(1)];
  const {build} = await api("/api/workspaces");
  await page.route("**/api/workspaces", route => route.fulfill({ json: {revision:2,boards:renamed,build} }));
  await page.evaluate(() => window.syncWorkspaces());
  await expect(strip.getByRole("button", { name: "Updated elsewhere" })).toBeVisible();
  await expect(button).toBeFocused();
});

test("workspace recovery and reset show a localized notice above the grid", async ({ page, open, lang }) => {
  const {build} = await api("/api/workspaces");
  let state = { revision: 0, generation: "restored", boards: [], recovery: "restored", build };
  await page.route("**/api/workspaces", route => route.fulfill({ json: state }));
  await open("active");
  const notice = page.locator("#workspace-recovery");
  await expect(notice).toContainText(lang === "ru" ? "из резервной копии" : "from its backup");
  state = { ...state, generation: "reset", recovery: "reset" };
  await page.evaluate(() => window.syncWorkspaces());
  await expect(notice).toContainText(lang === "ru" ? "пустую раскладку" : "an empty layout");
  delete state.recovery;
  await page.evaluate(() => window.syncWorkspaces());
  await expect(notice).toBeEmpty();
});

test("three real polls apply a read-only recovery once", async ({ page, open }) => {
  const home = run.corpus.atlasHome;
  const {build} = await api("/api/workspaces");
  const primary = path.join(home, "workspaces-v2.json");
  const backup = primary + ".bak";
  const files = [primary, backup];
  const before = files.map(file => fs.existsSync(file) ? fs.readFileSync(file) : null);
  const mode = fs.statSync(home).mode;
  await open("search");
  try {
    fs.writeFileSync(primary, "broken primary");
    fs.writeFileSync(backup, JSON.stringify({revision:7,generation:"old",build,boards:[boards[0]]}));
    fs.chmodSync(home, 0o500);
    const result = await page.evaluate(async () => {
      const apply = window.applyWorkspaces;
      const render = window.renderActive;
      const snapshots = [];
      let renders = 0;
      window.applyWorkspaces = snapshot => {
        snapshots.push({ generation: snapshot.generation, recovery: snapshot.recovery, applied: apply(snapshot) });
        return snapshots.at(-1).applied;
      };
      // Count only renders the workspace sync asks for: Active's own polls may redraw meanwhile.
      window.renderActive = (...args) => {
        if (/\bsyncWorkspaces\b/.test(new Error().stack)) renders++;
        return render(...args);
      };
      try {
        for (let i = 0; i < 3; i++) await window.syncWorkspaces();
        return { snapshots, renders };
      } finally {
        window.applyWorkspaces = apply;
        window.renderActive = render;
      }
    });
    expect(result.snapshots.map(snapshot => snapshot.recovery)).toEqual(["restored", "restored", "restored"]);
    expect(new Set(result.snapshots.map(snapshot => snapshot.generation)).size).toBe(1);
    expect(result.snapshots.map(snapshot => snapshot.applied)).toEqual([true, false, false]);
    expect(result.renders).toBe(1);
  } finally {
    fs.chmodSync(home, mode);
    files.forEach((file, index) => {
      if (before[index]) fs.writeFileSync(file, before[index]);
      else fs.rmSync(file, { force: true });
    });
  }
});

test("a real old-generation save conflict syncs the recovered layout", async ({ page, open }) => {
  const {build} = await api("/api/workspaces");
  const primary = path.join(run.corpus.atlasHome, "workspaces-v2.json");
  const backup = primary + ".bak";
  const files = [primary, backup];
  const before = files.map(file => fs.existsSync(file) ? fs.readFileSync(file) : null);
  const old = { revision: 15, build, generation: "old-generation", boards: [{ ...boards[0], name: "Before recovery" }] };
  const previous = { ...old, boards: [{ ...boards[0], name: "Recovered layout" }] };
  page.expectHttpError(/\/api\/workspaces\/ops$/);
  try {
    fs.writeFileSync(primary, JSON.stringify(old));
    fs.writeFileSync(backup, JSON.stringify(previous));
    await open("active");
    const strip = page.locator("#workspace-tabs");
    await expect(strip.getByRole("button", { name: "Before recovery" })).toBeVisible();
    await page.evaluate(() => window.clearTimeout(activeTimer));
    fs.unlinkSync(primary);

    const [conflict, status] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/workspaces/ops")
        && response.request().method() === "POST"),
      page.evaluate(board => window.commitWorkspaceOps([{op:"rename",board,name:"Stale edit",from:"Before recovery"}])
        .then(() => 200, error => error.status),boards[0].id),
    ]);
    expect(conflict.status()).toBe(410);
    expect(status).toBe(410);
    expect(conflict.request().postDataJSON()).toMatchObject({ generation: old.generation });
    const server = await api("/api/workspaces");
    expect(server).toMatchObject({ revision: old.revision, boards: previous.boards, recovery: "restored" });
    expect(server.generation).not.toBe(old.generation);
    await expect(strip.getByRole("button", { name: "Recovered layout" })).toBeVisible();
    await expect(strip.getByRole("button", { name: "Before recovery" })).toHaveCount(0);
    const next = await page.evaluate(board => window.commitWorkspaceOps([{op:"rename",board,name:"New edit",from:"Recovered layout"}]),boards[0].id);
    expect(next.revision).toBe(old.revision + 1);
    expect((await api("/api/workspaces")).generation).toBe(server.generation);
  } finally {
    files.forEach((file, index) => {
      if (before[index]) fs.writeFileSync(file, before[index]);
      else fs.rmSync(file, { force: true });
    });
  }
});

test("a pending OpenCode picker lets a forced redraw update other cards and keeps the caret", async ({ page, open }) => {
  const sid = "ses_" + "p".repeat(26);
  const pid = 50234;
  const snapshot = await api("/api/active");
  const claude = snapshot.sessions.find(session => session.session_id === ids.claudeLive);
  const opencode = { ...claude, agent: "opencode", session_id: sid, title: "Picker draft",
    pid, ancestors: [pid], status: "idle", activity: null, service: { generation: "fixture", running: false },
    eligibility: { reply: true, commands: true, terminal: true } };
  snapshot.sessions = [claude, opencode];
  await page.route(/\/api\/(facets|sessions)(\?|$)/, async route => {
    const response = await route.fetch();
    await route.fulfill({response, json:{...await response.json(),opencode_available:true}});
  });
  await page.route("**/api/active?*", route => route.fulfill({ json: snapshot }));
  await page.route(`**/api/active/feed?*session_id=${sid}*`, route => route.fulfill({ json: { turns: [] } }));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/api/active/pickers", async route => {
    await gate;
    await route.fulfill({ json: { commands: [], models: [], skills: [] } });
  });
  try {
    await open("active", "#am=full");
    await page.evaluate(({ pid, sid }) => window.postMessage({
      source: "session-atlas-host", type: "tabs",
      tabs: [{ agent: "opencode", ptyPid: pid, sessionId: sid, title: "OpenCode" }],
    }, "*"), { pid, sid });
    const area = page.locator(`.answer textarea[data-id="${sid}"]`);
    await expect(area).toBeEnabled();
    await Promise.all([page.waitForRequest("**/api/active/pickers"), area.fill("/mo")]);
    await area.evaluate(node => node.setSelectionRange(1, 2, "backward"));
    snapshot.sessions[0] = { ...claude, title: "Updated during picker request", status: "busy", activity: "busy" };
    await page.evaluate(async () => { await window.loadActive(); window.renderActive(null, true); });
    await expect(page.locator(`.acard[data-id="${claude.session_id}"]`)).toContainText("Updated during picker request");
    await expect(area).toBeFocused();
    await expect(area).toHaveValue("/mo");
    expect(await area.evaluate(node => [node.selectionStart, node.selectionEnd, node.selectionDirection]))
      .toEqual([1, 2, "backward"]);
  } finally { release(); }
  await expect(page.locator(`.acard[data-id="${sid}"] .suggest:not(.hidden)`)).toContainText("/model");
  await page.unrouteAll({ behavior: "wait" });
});
