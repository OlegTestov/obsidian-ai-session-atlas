import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { settingsLayout, waitForCatalogReady } from "../../tools/live/settings-layout.mjs";
import { confirmation, searchAgentSettings, settingsPages } from "../../tools/live/settings-pages.mjs";

const pane = `
  <div class="setting-search-container"><input></div>
  <div class="vertical-tab-content" style="height:100px;overflow:auto">
    <div class="setting-group" style="min-height:1200px">
      <div class="setting-item session-atlas-status-section">
        <div class="session-atlas-status">
          <div class="setting-item">
            <div class="setting-item-info">
              <div class="setting-item-name">Sessions <span class="session-atlas-count">3</span></div>
              <div class="setting-item-description">Checking…</div>
            </div>
            <div class="setting-item-control"><button>Open catalog</button></div>
          </div>
        </div>
      </div>
      <div class="setting-item">
        <div class="setting-item-name">Sibling</div>
        <div class="setting-item-control"><button>Open sibling</button></div>
      </div>
    </div>
  </div>`;

test("the Catalog controls and label align with native sibling rows", async ({ page }) => {
  await page.setContent(pane);
  await page.addStyleTag({ content: `
    .setting-item { display: flex; justify-content: space-between; }
    .setting-group .setting-item:not(.setting-item-heading) { padding: 18px 20px; }
  ` });
  await page.addStyleTag({ content: fs.readFileSync(new URL("../../obsidian-plugin/settings.css", import.meta.url), "utf8") });
  const [catalog, sibling] = await page.locator(".setting-item-name").all();
  const [open, other] = await page.getByRole("button").all();
  expect((await catalog.boundingBox()).x).toBe((await sibling.boundingBox()).x);
  const right = async locator => {
    const { x, width } = await locator.boundingBox();
    return x + width;
  };
  expect(await right(open)).toBe(await right(other));
});

test("the support badge stays in the corner of the settings while they scroll", async ({ page }) => {
  await page.setContent(`
    <div class="vertical-tab-content session-atlas-settings">
      <div class="setting-group" style="height:1200px"></div>
      <div class="setting-group sa-support-corner"><div class="setting-items"><div class="setting-item">
        <div class="setting-item-info">Support Session Atlas</div>
        <a class="sa-support-badge" href="https://ko-fi.com/"><svg></svg>Ko-fi</a>
      </div></div></div>
    </div>`);
  // The values and rules Obsidian gives its settings page.
  await page.addStyleTag({ content: `
    body { margin: 0; --size-4-1: 4px; --size-4-2: 8px; --size-4-3: 12px; --size-4-8: 32px; --size-4-16: 64px;
      --background-primary: rgb(255, 255, 255); --background-modifier-hover: rgba(0, 0, 0, 0.07); }
    .vertical-tab-content { box-sizing: border-box; width: 600px; height: 400px; overflow-y: auto; padding: 48px 32px 64px; }
    .setting-group { width: 100%; max-width: 700px; margin-inline: auto; }
    .setting-group .setting-item { padding: 20px; }
  ` });
  await page.addStyleTag({ content: fs.readFileSync(new URL("../../obsidian-plugin/settings.css", import.meta.url), "utf8") });
  await expect(page.locator(".setting-item-info")).toBeHidden();
  const pane = page.locator(".vertical-tab-content"), badge = page.locator(".sa-support-badge");
  for (const top of [0, 500, 5000]) {
    await pane.evaluate((el, top) => { el.scrollTop = top; }, top);
    const box = await badge.boundingBox();
    expect(400 - box.y - box.height).toBeGreaterThanOrEqual(4);
    expect(400 - box.y - box.height).toBeLessThan(70);
    expect(600 - box.x - box.width).toBeLessThan(40);
  }
  // The controls under the badge must not show through while the pointer is on it.
  await badge.hover();
  await expect(badge).toHaveCSS("background-image", /gradient/);
  await expect(badge).toHaveCSS("background-color", "rgb(255, 255, 255)");
});

test("the Catalog wait reads a replacement row and requires a complete Ready status", async ({ page }) => {
  await page.setContent(pane);
  const panel = page.locator(".vertical-tab-content");
  const describe = text => page.locator(".session-atlas-status").evaluate((box, text) => {
    const row = box.firstElementChild.cloneNode(true);
    row.querySelector(".setting-item-description").textContent = text;
    box.replaceChildren(row);
  }, text);
  await describe("Ready · 3 pending checks");
  await assert.rejects(waitForCatalogReady(panel, { timeout: 100, every: 10 }), /timed out/);
  await describe("Сессии не найдены. Проверь папку данных каждого агента и нажми «Сканировать заново».");
  await assert.rejects(waitForCatalogReady(panel, { timeout: 100, every: 10 }), /timed out/);
  await panel.locator(".session-atlas-count").evaluate(el => { el.textContent = "0"; });
  await waitForCatalogReady(panel, { timeout: 1000, every: 10 });
  await describe("Catalog unavailable");
  const ready = waitForCatalogReady(panel, { timeout: 2000, every: 10 });
  await page.locator(".session-atlas-status").evaluate(async box => {
    const row = box.firstElementChild.cloneNode(true);
    box.replaceChildren();
    await new Promise(resolve => window.setTimeout(resolve, 50));
    row.querySelector(".setting-item-description").textContent = "Ready. Open the local page to search and resume sessions, follow live activity and view usage.";
    row.querySelector(".session-atlas-count").textContent = "17,697";
    box.append(row);
  });
  await ready;
});

test("native search uses the requested agent's own row while two panes render the same label", async ({ page }, testInfo) => {
  test.setTimeout(5000);
  const [query, label] = testInfo.project.name === "ru-dark"
    ? ["путь", "Команда"] : ["flags", "Default arguments"];
  const result = name => `
    <div class="setting-search-result-group">
      <div class="setting-search-result-tab-label">${name}</div>
      <button class="setting-search-result-item">${label}</button>
    </div>`;
  const agent = (id, name) => `
    <div id="${id}" class="setting-page vertical-tab-content" hidden>
      <div class="setting-page-title">${name}</div>
      <button class="setting-page-back-button">Back</button>
      <div class="setting-item"><div class="setting-item-name">${label}</div><input value="${id}"></div>
    </div>`;
  await page.setContent(pane + `
    <div class="setting-search-results">${result("OpenCode")}${result("Claude Code")}</div>
    ${agent("outgoing", testInfo.project.name === "ru-dark" ? "OpenCode" : "Claude Code")}
    ${agent("current", "Claude Code")}`);
  await page.evaluate(() => {
    const root = document.querySelector(".vertical-tab-content");
    const current = document.querySelector("#current");
    const outgoing = document.querySelector("#outgoing");
    window.app = { setting: { getCurrentPageEl: () => root } };
    const [wrong, target] = document.querySelectorAll(".setting-search-result-item");
    wrong.addEventListener("click", () => { outgoing.hidden = false; current.hidden = false; });
    target.addEventListener("click", () => {
      outgoing.hidden = false;
      current.hidden = false;
      window.app.setting.getCurrentPageEl = () => current;
    });
    current.querySelector("button").addEventListener("click", () => {
      current.dataset.closed = "";
      current.hidden = true;
      outgoing.hidden = true;
      window.app.setting.getCurrentPageEl = () => undefined;
    });
  });
  await searchAgentSettings(page, [[query, label]], "Claude Code");
  await expect(page.locator("#current")).toHaveAttribute("data-closed", "");
});

test("the integration review closes while settings still shows the same path", async ({ page }, testInfo) => {
  test.setTimeout(5000);
  const file = testInfo.outputPath("settings.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"model":"fixture"}\n');
  await page.setContent(`
    <div class="modal mod-settings">
      <div class="setting-item"><div class="setting-item-name"></div></div>
      <div class="setting-item"><div class="setting-item-name">Claude Code status line</div><button>Install…</button></div>
    </div>
    <div class="modal mod-confirmation" hidden>
      <p class="file"></p><details><summary>Review file changes</summary><pre>statusLine</pre></details><p class="backup"></p>
      <button>Cancel</button><button>Install status line</button>
    </div>`);
  await page.exposeFunction("installIntegration", () => {
    fs.copyFileSync(file, file + ".session-atlas.bak");
    fs.chmodSync(file + ".session-atlas.bak", 0o600);
    fs.writeFileSync(file, '{"statusLine":{}}\n');
  });
  await page.evaluate(file => {
    const settings = document.querySelector(".mod-settings");
    const review = document.querySelector(".mod-confirmation");
    settings.querySelector(".setting-item-name").textContent = file;
    review.querySelector(".file").textContent = file;
    review.querySelector(".backup").textContent = `Atlas saves ${file.split("/").at(-1)}.session-atlas.bak alongside the file and replaces any older backup. Removal won’t restore it.`;
    settings.lastElementChild.onclick = () => { review.querySelector("details").open = false; review.hidden = false; };
    const [cancel, install] = review.querySelectorAll("button");
    cancel.onclick = () => { review.hidden = true; };
    install.onclick = async () => { await window.installIntegration(); review.hidden = true; };
  }, file);
  const settings = page.locator(".mod-settings");
  await confirmation(settings, "Install", file, /statusLine/);
  await expect(settings.getByText(file, { exact: true })).toBeVisible();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { statusLine: {} });
});

for (const [name, run, error] of [
  ["settings-layout", settingsLayout, /Expected values to be strictly deep-equal/],
  ["settings-pages", settingsPages, /world\.settingsFixture/],
]) {
  test(`${name} saves pane text and an unclipped screenshot on failure`, async ({ page }, testInfo) => {
    const root = testInfo.outputPath("world");
    const explicitResults = name === "settings-layout" ? testInfo.outputPath("results") : null;
    fs.mkdirSync(root, { recursive: true });
    const previous = process.env.LIVE_SHOT_DIR;
    if (explicitResults) process.env.LIVE_SHOT_DIR = explicitResults;
    else delete process.env.LIVE_SHOT_DIR;
    const o = { page, browser: { contexts: () => [page.context()] } };
    await page.evaluate(html => {
      window.app = {
        changeTheme: () => document.body.classList.add("theme-light"),
        updateTheme() {},
        vault: { getConfig: () => false, setConfig() {} },
        plugins: { plugins: { "session-atlas": {
          settings: {}, saveData() {}, ensureServer() {}, healthInfo: () => ({ app: "session-atlas" }),
        } } },
        setting: {
          open() {
            const snapshot = new DOMParser().parseFromString(html, "text/html");
            const modal = document.createElement("div");
            modal.className = "modal mod-settings";
            const outgoing = document.createElement("div");
            outgoing.className = "setting-page vertical-tab-content";
            outgoing.textContent = "Outgoing settings pane";
            modal.append(outgoing, ...snapshot.body.childNodes);
            document.body.replaceChildren(modal);
            this.modalEl = modal;
            this.isOpen = true;
          },
          openTabById() {},
          activeTab: { update() {} },
          getCurrentPageEl: () => document.querySelector(".vertical-tab-content:not(.setting-page)"),
        },
      };
    }, pane);
    try {
      await assert.rejects(run(o, { root, settingsFixture: false }, 0), error);
    } finally {
      if (previous === undefined) delete process.env.LIVE_SHOT_DIR;
      else process.env.LIVE_SHOT_DIR = previous;
    }
    const directory = fs.readdirSync(testInfo.outputDir).find(entry => entry.startsWith("atlas-settings-results-"));
    assert.ok(explicitResults || directory, "the default results folder should be outside the fixture world");
    const results = explicitResults ?? testInfo.outputPath(directory);
    expect(fs.readFileSync(path.join(results, name + "-failure.txt"), "utf8")).toContain("Sessions 3\nChecking…");
    expect(fs.readFileSync(path.join(results, name + "-failure.txt"), "utf8")).not.toContain("Outgoing settings pane");
    const png = fs.readFileSync(path.join(results, name + "-failure.png"));
    expect(png.readUInt32BE(20)).toBeGreaterThanOrEqual(1200);
    await expect(page.locator("[data-atlas-settings-shot]")).toHaveCount(0);
  });
}
