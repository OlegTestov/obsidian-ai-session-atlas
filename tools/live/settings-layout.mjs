import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { captureStyle, until } from "./obsidian-checks.mjs";

const HEADINGS = {
  en: ["Agents", "Catalog", "AI features", "Notifications", "Mail", "Diagnostics"],
  ru: ["Агенты", "Каталог", "ИИ-функции", "Уведомления", "Почта", "Диагностика"],
};
const CATALOG_READY = /^(?:Ready · (?:\d+ sessions|no sessions found yet)|Готов · (?:\d+ сессий|сессии пока не найдены))$/u;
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

async function waitForSettingsClose(o, page) {
  await until("Settings to close", async () =>
    (page === o.page || page.isClosed()) && await o.page.evaluate(() => {
      const settings = window.app.setting;
      return !settings.isOpen && !settings.modalEl.isConnected;
    }));
}

export async function waitForCatalogReady(panel, timing = { timeout: 60000 }) {
  const description = status(panel).locator(":scope > .setting-item .setting-item-description").filter({ visible: true });
  await until("the Catalog row to report Ready", async () => {
    const texts = await description.allInnerTexts();
    return texts.length === 1 && CATALOG_READY.test(texts[0].trim());
  }, timing);
}

export const row = (panel, label) => panel.getByText(label, { exact: true })
  .and(panel.locator(".setting-item-name"))
  .locator("xpath=ancestor::div[contains(concat(' ',normalize-space(@class),' '),' setting-item ')][1]");

export const pageRow = (panel, label) => row(panel, label).and(panel.locator(".setting-item.mod-navigable"));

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

// The settings pane scrolls independently of the page. Expand a snapshot of the actual rendered
// pane, including live form values, so the screenshot shows every row at its normal width.
export async function captureSettings(panel, file) {
  const height = await panel.evaluate(el => {
    const snapshot = el.cloneNode(true);
    const original = el.querySelectorAll("input, textarea, select");
    snapshot.querySelectorAll("input, textarea, select").forEach((field, i) => { field.value = original[i].value; });
    snapshot.dataset.atlasSettingsShot = "";
    Object.assign(snapshot.style, {
      position: "absolute", top: "0", left: "0", zIndex: "99999", height: "auto",
      width: `${el.getBoundingClientRect().width}px`, maxHeight: "none", overflow: "visible",
      background: "var(--background-primary)",
    });
    el.ownerDocument.body.append(snapshot);
    return snapshot.scrollHeight;
  });
  const page = panel.page();
  const snapshot = page.locator("[data-atlas-settings-shot]");
  let cdp;
  try {
    cdp = await page.context().newCDPSession(page);
    const width = await page.evaluate(() => window.innerWidth);
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: height + 2, deviceScaleFactor: 1, mobile: false });
    const png = await snapshot.screenshot({ path: file, scale: "css", animations: "disabled", style: captureStyle });
    assert.ok(png.readUInt32BE(20) >= height, `settings screenshot clipped: ${file}`);
  } finally {
    try {
      if (cdp) await cdp.send("Emulation.clearDeviceMetricsOverride");
    } finally {
      await cdp?.detach().catch(() => {});
      await snapshot.evaluate(el => el.remove()).catch(() => {});
    }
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
  assert.deepEqual(names.map(name => name.trim()), HEADINGS[lang]);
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
  const checkDiagnostics = async (panel, label = "Catalog address") => {
    const address = row(panel, label);
    await address.getByText(`http://127.0.0.1:${port}`, { exact: true }).waitFor();
    assert.equal(await address.getByRole("button").count(), 2, "Diagnostics should have one Restart and one Rescan button");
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
  const notify = row(en, "Notify when a reply is ready or a decision is needed").locator(".checkbox-container");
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
  await catalog.click();
  await until("the Atlas view from settings", () => o.page.frames().some(frame => frame.url().startsWith(`http://127.0.0.1:${port}`)));
  await waitForSettingsClose(o, en.page());
  const ru = await openSettings(o, "ru", "obsidian");
  await waitForCatalogReady(ru);
  await checkDiagnostics(ru, "Адрес каталога");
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
  await status(stopped).getByText("Catalog unavailable", { exact: true }).waitFor();
  assert.ok(await status(stopped).getByRole("button", { name: "Open catalog", exact: true }).isDisabled());
  assert.ok(await status(stopped).getByRole("button", { name: "Rescan", exact: true }).isDisabled());
  const restart = status(stopped).getByRole("button", { name: "Restart catalog", exact: true });
  assert.ok(await restart.isEnabled());
  await checkDiagnostics(stopped);
  await captureSettings(stopped, path.join(shots, "settings-server-stopped.png"));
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
  return `S6 headings, save on close, notification dependency, Open catalog and Restart in native settings; three full-height captures in ${shots}`;
}
