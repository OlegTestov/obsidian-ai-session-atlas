import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { checkPopoutNotices } from "./settings-popout.mjs";
import { captureStyle, until } from "./obsidian-checks.mjs";
import { captureSettings as capturePane, settingsText } from "./settings-capture.mjs";

const HEADINGS = {
  en: ["Catalog", "General", "Terminal", "Agents", "AI features", "Notifications", "Agent Mail", "Diagnostics"],
  ru: ["Каталог", "Общие", "Терминал", "Агенты", "ИИ-функции", "Уведомления", "Почта между агентами", "Диагностика"],
};
const CATALOG_READY = /^(?:Ready\. Open the local page to search and resume sessions, follow live activity and view usage\.|Готово\. На локальной странице ты можешь искать и возобновлять сессии, следить за работой агентов и смотреть статистику\.)$/u;
const EMPTY = /^(?:No sessions found\. Check Data folder under each agent, then rescan\.(?: To start, choose “.+” in the command palette\.)?|Сессии не найдены\. Проверь папку данных каждого агента и нажми «Сканировать заново»\.(?: Для начала выбери в палитре команд «.+»\.)?)$/u;
const status = panel => panel.locator(".session-atlas-status");
const settingsPanel = page => page.locator(".vertical-tab-content:not([data-atlas-settings-shot])");
const SETTINGS_CLOSE_BUTTON = ".modal-close-button, :scope > .modal-header-button";

async function activeSettingsPanel(page) {
  const panels = settingsPanel(page);
  // Obsidian keeps outgoing panes visible while it animates native navigation.
  await until("the active settings pane", () => panels.evaluateAll(nodes => {
    const active = window.app?.setting?.getCurrentPageEl?.();
    // The current page element is the pane itself on sub-pages and may sit inside it on a tab.
    const shown = nodes.filter(node => node.getClientRects().length);
    const owner = active
      ? nodes.find(node => node === active || node.contains(active)) || shown.find(node => active.contains(node))
      : shown.length === 1 && shown[0];
    if (!owner) window.__atlasPaneProbe = { active: active?.className, nodes: nodes.map(n => n.className) };
    for (const node of nodes) node.toggleAttribute("data-atlas-live-settings-pane", node === owner);
    return Boolean(owner);
  }), { timeout: 5000, every: 50 }).catch(async error => {
    const probe = await page.evaluate(() => JSON.stringify(window.__atlasPaneProbe ?? null)).catch(() => "?");
    throw new Error(`${error.message} ${probe}`);
  });
  return panels.and(page.locator("[data-atlas-live-settings-pane]")).filter({ visible: true });
}

export async function agentSettingsPanel(page, name) {
  const title = page.locator(".setting-page-title").and(page.getByText(name, { exact: true }));
  const panel = (await activeSettingsPanel(page)).filter({ has: title });
  await panel.waitFor();
  return panel;
}

async function findSettingsPage(o) {
  for (const page of o.page.context().pages()) {
    const ownsSettings = await page.locator(".modal.mod-settings").filter({ visible: true }).evaluateAll(modals => {
      if (!modals.length) return false;
      const settings = (window.app ?? window.opener?.app)?.setting;
      return settings?.isOpen && modals.includes(settings.modalEl)
        && (window.electronWindow?.isVisible() ?? !document.hidden);
    }).catch(() => false);
    if (ownsSettings) return page;
  }
  return null;
}

export async function waitForSettingsClose(o, page) {
  await until("Settings to close", async () =>
    (page === o.page || page.isClosed()) && await o.page.evaluate(() => {
      const settings = window.app.setting;
      return !settings.isOpen && !settings.modalEl.isConnected;
    }));
}

export async function openCatalogFromSettings(o, catalog, port) {
  const settings = catalog.page();
  const opened = () => o.page.frames().some(frame => frame.url().startsWith(`http://127.0.0.1:${port}`));
  assert.equal(opened(), false, "The fixture must start without a catalog frame");
  try {
    await catalog.press("Enter");
  } catch (error) {
    // Successful activation closes the pop-out and can race the key-up acknowledgment.
    if (settings === o.page || !settings.isClosed() || !error.message.includes("Target page, context or browser has been closed")) throw error;
  }
  await until("the Atlas view from settings", opened);
  await waitForSettingsClose(o, settings);
}

export const isSessionCount = text => /^(?:0|[1-9]\d*(?:[.,\s]\d{3})*)$/u.test(text);

export async function waitForCatalogReady(panel, timing = { timeout: 60000 }) {
  const description = status(panel).locator(":scope > .setting-item .setting-item-description").filter({ visible: true });
  await until("the Catalog row to report Ready", async () => {
    const texts = await description.allInnerTexts();
    const counts = await status(panel).locator(".setting-item-name .session-atlas-count").allInnerTexts();
    if (texts.length !== 1 || counts.length !== 1) return false;
    return counts[0] === "0" ? EMPTY.test(texts[0].trim()) : isSessionCount(counts[0]) && CATALOG_READY.test(texts[0].trim());
  }, timing);
}

export const row = (panel, label) => panel.getByText(label, { exact: true })
  .and(panel.locator(".setting-item-name"))
  .locator("xpath=ancestor::div[contains(concat(' ',normalize-space(@class),' '),' setting-item ')][1]");

export const pageRow = (panel, label) => row(panel, label).and(panel.locator(".setting-item.mod-navigable"));

async function hoverAgent(snapshot) {
  // Hover the expanded clone itself. cloneNode does not preserve :hover from the live pane.
  const agent = pageRow(snapshot, "Claude Code");
  const idle = await agent.evaluate(el => getComputedStyle(el).backgroundColor);
  await agent.hover();
  await until("the whole Claude Code row to highlight", () => agent.evaluate((el, before) => {
    const css = getComputedStyle(el);
    return css.cursor === "pointer" && css.backgroundColor !== before;
  }, idle), { timeout: 3000, every: 100 });
}

export async function captureTourPage(panel, base, hover = false) {
  const text = await captureSettings(panel, base + ".png", { text: settingsText, hover: hover ? hoverAgent : undefined });
  assert.ok(text.trim(), `Empty settings capture: ${base}`);
  fs.writeFileSync(base + ".txt", text);
}

export async function typeText(input, value) {
  await input.focus();
  await input.press("Meta+A");
  await input.page().keyboard.type(value);
}

export async function backToSettings(panel) {
  await panel.locator(".setting-page-back-button").click();
  const overview = await activeSettingsPanel(panel.page());
  await status(overview).waitFor();
}

// CDP captures bypass Playwright's screenshot style option. Hide the overlay before measuring the pane.
export async function captureSettings(panel, file, options) {
  const style = await panel.page().addStyleTag({ content: captureStyle });
  try {
    return await capturePane(panel, file, options);
  } finally {
    await style.evaluate(el => el.remove());
  }
}

export async function withSettingsFailureCapture(o, world, name, run) {
  const results = process.env.LIVE_SHOT_DIR
    ? path.resolve(process.env.LIVE_SHOT_DIR)
    : fs.mkdtempSync(path.join(path.dirname(world.root), "atlas-settings-results-"));
  fs.mkdirSync(results, { recursive: true });
  try {
    return await run(results);
  } catch (error) {
    const base = path.join(results, name + "-failure");
    let panel;
    try {
      let page = await findSettingsPage(o);
      if (!page || !(await settingsPanel(page).filter({ visible: true }).count())) {
        await o.page.evaluate(() => {
          app.setting.open();
          app.setting.openTabById("session-atlas");
        });
        page = await until("the settings window for failure capture", () => findSettingsPage(o), { timeout: 5000 });
      }
      panel = await activeSettingsPanel(page);
      fs.writeFileSync(base + ".txt", await panel.innerText({ timeout: 5000 }));
    } catch (captureError) {
      console.warn(`Could not save settings pane text to ${base}.txt: ${captureError.message}`);
    }
    if (panel) {
      try { await captureSettings(panel, base + ".png"); }
      catch (captureError) { console.warn(`Could not save settings screenshot to ${base}.png: ${captureError.message}`); }
    }
    console.error(`Settings failure diagnostics directory: ${results}`);
    throw error;
  }
}

export async function openSettings(o, lang, theme) {
  const themeClass = theme === "moonstone" ? "theme-light" : "theme-dark";
  await o.page.evaluate(async lang => {
    const plugin = app.plugins.plugins["session-atlas"];
    plugin.settings.language = lang;
    await plugin.saveData(plugin.settings);
    app.setting.open();
    app.setting.openTabById("appearance");
    app.setting.openTabById("session-atlas");
    app.setting.activeTab.update();
  }, lang);
  const page = await until("the visible Settings window", () => findSettingsPage(o));
  // Obsidian relays workspace body classes to the pop-out once that window is open.
  await o.page.evaluate(theme => {
    app.changeTheme(theme);
    app.updateTheme();
  }, theme);
  await until(`the workspace ${themeClass}`, () => o.page.locator(`body.${themeClass}`).count());
  const panel = await activeSettingsPanel(page);
  await panel.locator(".session-atlas-status").waitFor();
  await until(`the settings ${themeClass}`, () => page.locator(`body.${themeClass}`).count());
  const names = await panel.locator(".setting-item-heading .setting-item-name, .setting-group-heading").allTextContents();
  const expected = HEADINGS[lang] ?? await o.page.evaluate(() => {
    const plugin = app.plugins.plugins["session-atlas"];
    return ["cfg.heading", "settings.general", "settings.terminal", "settings.agentsHeading",
      "ai.heading", "settings.notificationsHeading", "adv.mail", "adv.diagnostics"].map(key => plugin.t(key));
  });
  assert.deepEqual(names.map(name => name.trim()), expected);
  return panel;
}

export function settingsLayout(o, world, port) {
  return withSettingsFailureCapture(o, world, "settings-layout", shots => runSettingsLayout(o, port, shots));
}

export function observeFocusedSettingsClose({ expected, selector }) {
  const settings = window.app.setting;
  const button = settings.modalEl.querySelector(selector);
  const capture = { capture: true };
  // Keep the edit focused through the mouse press so the native click exercises the close save.
  const keepFocus = event => event.preventDefault();
  const recordFocus = () => {
    const field = settings.doc.activeElement;
    probe.focusedEdit ??= field?.tagName === "INPUT" && field.value === expected
      && settings.getCurrentPageEl()?.contains(field) === true;
  };
  const probe = {
    focusedEdit: null,
    restore() {
      button.removeEventListener("mousedown", keepFocus);
      button.removeEventListener("click", recordFocus, capture);
    },
  };
  button.addEventListener("mousedown", keepFocus);
  button.addEventListener("click", recordFocus, capture);
  return probe;
}

async function runSettingsLayout(o, port, shots) {
  const closeSettings = async panel => {
    await o.page.evaluate(() => app.setting.close());
    await waitForSettingsClose(o, panel.page());
  };
  const checkDiagnostics = async (panel, label = "Local catalog address") => {
    const address = row(panel, label);
    await address.getByText(`http://127.0.0.1:${port}`, { exact: false }).waitFor();
    const ru = label.startsWith("Адрес");
    const restart = ru ? "Перезапустить каталог" : "Restart catalog";
    const rescan = ru ? "Сканировать заново" : "Rescan sessions";
    assert.deepEqual(await address.getByRole("button").allInnerTexts(), [restart]);
    assert.deepEqual(await status(panel).getByRole("button").allInnerTexts(), [ru ? "Открыть каталог" : "Open catalog", rescan]);
    for (const name of [restart, rescan]) assert.equal(await panel.getByRole("button", { name, exact: true }).count(), 1);
  };

  await until("the isolated catalog to respond", () => o.page.evaluate(async () => {
    const plugin = app.plugins.plugins["session-atlas"];
    await plugin.ensureServer();
    return (await plugin.healthInfo())?.app === "session-atlas";
  }));
  // Obsidian hides the modal's close button when Settings is in a separate window.
  const settingsPopout = await o.page.evaluate(() => {
    const popout = app.vault.getConfig("settingsPopoutWindow");
    app.vault.setConfig("settingsPopoutWindow", false);
    return popout;
  });
  let en = await openSettings(o, "en", "moonstone");
  await waitForCatalogReady(en);
  await checkDiagnostics(en);
  await pageRow(en, "Claude Code").click();
  let agent = await agentSettingsPanel(en.page(), "Claude Code");
  const launchArgs = panel => row(panel, "Default arguments").locator("input");
  const originalArgs = await launchArgs(agent).inputValue();
  const editedArgs = `${originalArgs} --verbose`.trim();
  const savedArgs = () => o.page.evaluate(async () =>
    (await app.plugins.plugins["session-atlas"].loadData()).agentSettings?.claude?.args ?? "");
  try {
    const input = launchArgs(agent);
    await typeText(input, editedArgs);
    assert.notEqual(await savedArgs(), editedArgs, "The edit was already saved before closing Settings");
    const closeButton = input.page().locator(".modal.mod-settings").locator(SETTINGS_CLOSE_BUTTON);
    const close = await o.page.evaluateHandle(observeFocusedSettingsClose, {
      expected: editedArgs, selector: SETTINGS_CLOSE_BUTTON,
    });
    try {
      await closeButton.click();
      await waitForSettingsClose(o, input.page());
      assert.equal(await close.evaluate(probe => probe.focusedEdit), true, "Settings closed without the edited input focused");
    } finally {
      await close.evaluate(probe => probe.restore()).finally(() => close.dispose());
    }
    await until("the focused edit to be persisted", async () => await savedArgs() === editedArgs);
    await o.page.evaluate(popout => app.vault.setConfig("settingsPopoutWindow", popout), settingsPopout);
    en = await openSettings(o, "en", "moonstone");
    await pageRow(en, "Claude Code").click();
    agent = await agentSettingsPanel(en.page(), "Claude Code");
    assert.equal(await launchArgs(agent).inputValue(), editedArgs);
  } finally {
    await o.page.evaluate(async value => {
      const plugin = app.plugins.plugins["session-atlas"];
      plugin.settings.agentSettings ??= {};
      plugin.settings.agentSettings.claude ??= {};
      plugin.settings.agentSettings.claude.args = value;
      await plugin.saveData(plugin.settings);
      plugin.writeAgentArgs();
    }, originalArgs);
  }
  await closeSettings(en);
  en = await openSettings(o, "en", "moonstone");
  await pageRow(en, "Claude Code").click();
  agent = await agentSettingsPanel(en.page(), "Claude Code");
  assert.equal(await launchArgs(agent).inputValue(), originalArgs);
  await backToSettings(agent);
  const notify = row(en, "Show notifications in Obsidian").locator(".checkbox-container");
  const hold = row(en, "Obsidian notification duration").locator("select:not(.is-measuring)");
  const time = await hold.inputValue();
  await notify.click();
  await until("notice duration disabled", () => hold.isDisabled());
  assert.equal(await hold.inputValue(), time);
  await notify.click();
  await until("notice duration enabled", () => hold.isEnabled());
  await waitForCatalogReady(en);
  await checkDiagnostics(en);
  assert.equal(await status(en).getByRole("button", { name: "Restart catalog", exact: true }).count(), 0);
  await captureSettings(en, path.join(shots, "settings-en-light.png"));

  const catalog = status(en).getByRole("button", { name: "Open catalog", exact: true });
  await en.getByRole("link", { name: "Open the catalog", exact: true }).click();
  assert.ok(await catalog.evaluate(el => el === el.ownerDocument.activeElement));
  await openCatalogFromSettings(o, catalog, port);
  const ru = await openSettings(o, "ru", "obsidian");
  await waitForCatalogReady(ru);
  await checkDiagnostics(ru, "Адрес локального каталога");
  await captureSettings(ru, path.join(shots, "settings-ru-dark.png"));
  await closeSettings(ru);

  const stoppedPid = await o.page.evaluate(() => {
    const plugin = app.plugins.plugins["session-atlas"];
    const pid = plugin.serverProcess?.pid;
    plugin.stopServer();
    return pid;
  });
  assert.ok(stoppedPid, "the fixture should own its catalog process");
  await until("the isolated catalog to stop", () => o.page.evaluate(async () =>
    !(await app.plugins.plugins["session-atlas"].healthInfo())));
  const stopped = await openSettings(o, "en", "moonstone");
  await status(stopped).getByText(/^Atlas can’t reach the local catalog\./).waitFor();
  assert.ok(await status(stopped).getByRole("button", { name: "Open catalog", exact: true }).isDisabled());
  assert.ok(await status(stopped).getByRole("button", { name: "Rescan sessions", exact: true }).isDisabled());
  const restart = row(stopped, "Local catalog address").getByRole("button", { name: "Restart catalog", exact: true });
  assert.ok(await restart.isEnabled());
  await checkDiagnostics(stopped);
  await captureSettings(stopped, path.join(shots, "settings-server-stopped.png"));
  const recovery = status(stopped).getByRole("link", { name: "Go to Diagnostics → Restart catalog" });
  await recovery.focus();
  // Stay focused through two 2.5s health checks, even if the outage reason changes.
  await new Promise(resolve => setTimeout(resolve, 5300));
  assert.ok(await recovery.evaluate(el => el === el.ownerDocument.activeElement));
  await recovery.press("Enter");
  assert.ok(await restart.evaluate(el => el === el.ownerDocument.activeElement));
  await restart.click();
  try {
    await waitForCatalogReady(stopped);
  } catch (error) {
    const catalog = await o.page.evaluate(async () => {
      const plugin = app.plugins.plugins["session-atlas"];
      return { pid: plugin.serverProcess?.pid, health: await plugin.healthInfo(),
        indexStatus: (await plugin.atlasRequest("GET", "/api/index-status")).status, problem: plugin.serverProblem };
    }).catch(() => null);
    throw new Error(`${error.message}. Catalog after stopping PID ${stoppedPid} ${JSON.stringify(catalog)}`, { cause: error });
  }
  const restartedPid = await o.page.evaluate(() => app.plugins.plugins["session-atlas"].serverProcess?.pid);
  assert.ok(restartedPid && restartedPid !== stoppedPid, "Restart catalog should start a new child process");
  await closeSettings(stopped);
  const restore = await o.page.evaluateHandle(() => {
    app.vault.setConfig("settingsPopoutWindow", true);
    const plugin = app.plugins.plugins["session-atlas"];
    const request = plugin.atlasRequest;
    let attempts = 0;
    plugin.atlasRequest = function(method, url, ...args) {
      if (url !== "/api/index-status") return request.call(this, method, url, ...args);
      return Promise.resolve(++attempts < 3 ? { status: 503 } : { status: 200, data: { sessions: 17697 } });
    };
    return () => { plugin.atlasRequest = request; };
  });
  try {
    const popout = await openSettings(o, "en", "moonstone");
    await waitForCatalogReady(popout, { timeout: 15000 });
    const name = status(popout).locator(".setting-item-name").first();
    assert.equal(await name.innerText(), "Sessions 17,697");
    await status(popout).screenshot({ path: path.join(shots, "settings-count.png") });
    await checkPopoutNotices(o.page, popout.page());
    await closeSettings(popout);
  } finally {
    await restore.evaluate(fn => fn());
    await restore.dispose();
    await o.page.evaluate(value => app.vault.setConfig("settingsPopoutWindow", value), settingsPopout);
  }
  return `S6 headings, save on close, notification dependency, popout notices, Open catalog and Restart. Four captures in ${shots}`;
}
