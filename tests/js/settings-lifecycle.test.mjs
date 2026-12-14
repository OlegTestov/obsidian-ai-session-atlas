import { it } from "node:test";
import assert from "node:assert/strict";
import { context, controls, definitionFor, notices, Row, settled, translate } from "./helpers/settings.mjs";
import { loadSrc } from "./helpers/load-src.mjs";

const { statusDefinitions } = loadSrc("settings-status");

const row = (tab, name) => tab.containerEl.children.find(item => item.name === name);
const status = tab => row(tab, "setup.index").children[0].children[0];
const button = (item, name) => item.buttons.find(control => control.text === name);


function pending() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

it("keeps a fluent Setting return out of the host's render cleanup", () => {
  const { tab } = context();
  tab.generalDefinitions = () => [{ name: "Fixture", render: setting => setting.setDesc("Fixture description") }];
  const row = controls(tab.getSettingDefinitions().find(def => def.name === "Fixture"));
  assert.equal(row.desc, "Fixture description");
  assert.equal(row.cleanup, undefined);
});

// Obsidian's Setting.then(cb) calls cb(this). Break the cycle so a regression fails before setImmediate.
function diagnosticRow(tab) {
  const setting = new Row(tab.containerEl);
  setting.thenCalls = 0;
  setting.then = callback => {
    callback(++setting.thenCalls < 4 ? setting : undefined);
    return setting;
  };
  return setting;
}

it("the macOS diagnostic updates its description without resolving a promise with the Setting", async () => {
  const { tab } = context();
  const setting = diagnosticRow(tab);
  const cleanup = definitionFor(tab, "setup.macos").render(setting);
  assert.equal(setting.handlers.desc, "setup.checking");
  await settled();
  assert.equal(setting.handlers.desc, "15.0");
  assert.equal(setting.thenCalls, 0);
  cleanup?.();
});

it("a late macOS probe cannot overwrite a reused diagnostic row", async () => {
  const { tab, plugin } = context();
  const probe = pending();
  plugin.macosVersion = () => probe.promise;
  const setting = diagnosticRow(tab);
  const cleanup = definitionFor(tab, "setup.macos").render(setting);
  cleanup?.();
  setting.setDesc("New visit");
  probe.resolve("14.0");
  await settled();
  assert.equal(setting.handlers.desc, "New visit");
});

it("an offline index listener can return a fluent Setting without blocking the renderer", async () => {
  const { tab, plugin } = context();
  plugin.healthInfo = async () => null;
  const setting = diagnosticRow(tab);
  const stop = statusDefinitions(tab).watchIndex(info => setting.setDesc(info ? "up" : "down"));
  await settled();
  assert.equal(setting.handlers.desc, "down");
  assert.equal(setting.thenCalls, 0);
  stop();
});

it("Catalog Rescan followed by a refresh redraws the tab and preserves a failed edit for retry", async () => {
  const { tab, open, plugin, saved } = context({ rendering: true });
  const scan = pending();
  const request = plugin.atlasRequest;
  plugin.atlasRequest = (...args) => args[0] === "POST" ? scan.promise : request(...args);
  plugin.saveData = async () => { throw new Error("disk unavailable"); };
  open();
  try {
    await settled();
    const rescan = button(status(tab), "setup.reindex");
    const click = rescan.click();
    assert.equal(rescan.disabled, true);
    const args = row(tab, "adv.shell").field;
    args.focus();
    await args.type("/bin/bash");
    scan.resolve({ status: 200 });
    await click;
    await tab.refresh();
    await settled();
    assert.equal(button(status(tab), "setup.reindex").disabled, false);
    assert.equal(notices.at(-1), "settings.saveFailed");
    const restored = row(tab, "adv.shell").field;
    assert.equal(restored.value(), "/bin/bash");
    assert.deepEqual(saved, []);
    plugin.saveData = async data => saved.push(data.shellPath);
    await restored.blur();
    assert.deepEqual(saved, ["/bin/bash"]);
  } finally { await tab.hide(); }
});

it("refresh preserves a failed catalog edit after blur even when the persisted value differs", async () => {
  const { tab, open, plugin, config } = context({ rendering: true });
  const write = plugin.writeServerConfig;
  plugin.writeServerConfig = () => { throw new Error("disk unavailable"); };
  open();
  try {
    const tickets = row(tab, "cfg.tickets").field;
    await tickets.type("NEW");
    await tickets.blur();
    await tab.refresh();
    const restored = row(tab, "cfg.tickets").field;
    assert.equal(restored.value(), "NEW");
    assert.equal(config.ticket_prefixes, undefined);
    plugin.writeServerConfig = write;
    await restored.blur();
    assert.deepEqual(config.ticket_prefixes, ["NEW"]);
  } finally { await tab.hide(); }
});

it("native refresh abandons an in-flight save on close and waits for the next display", async () => {
  const { tab, open, plugin } = context({ rendering: true });
  const save = pending();
  plugin.saveData = () => save.promise;
  open("claude");
  try {
    const original = row(tab, "agentSettings.args");
    original.field.focus();
    await original.field.type("--chrome");
    const refresh = tab.refresh();
    const hide = tab.hide();
    const closedRefresh = tab.refresh();
    save.resolve();
    await Promise.all([refresh, hide, closedRefresh]);
    assert.equal(row(tab, "agentSettings.args"), original);

    open("claude");
    const reopened = row(tab, "agentSettings.args");
    assert.equal(reopened.field.value(), "--chrome");
    await tab.refresh();
    assert.notEqual(row(tab, "agentSettings.args"), reopened);
  } finally { await tab.hide(); }
});

it("the Codex folder save can finish after native hide without reopening the tab", async () => {
  const { tab, open, plugin } = context({ rendering: true });
  const save = pending();
  plugin.saveData = () => save.promise;
  open("codex");
  const folder = row(tab, "agentSettings.home");
  folder.field.focus();
  await folder.field.type("/tmp/codex");
  const apply = button(folder, "settings.apply").click();
  const hide = tab.hide();
  save.resolve();
  await apply;
  await hide;
  await settled();
  assert.equal(plugin.settings.agentSettings.codex.home, "/tmp/codex");
  assert.equal(row(tab, "agentSettings.home"), folder);
  await tab.hide();
});

it("a native refresh from before hide does not redraw a reopened tab", async () => {
  const { tab, open, plugin } = context({ rendering: true });
  const save = pending();
  plugin.saveData = () => save.promise;
  open("claude");
  try {
    const args = row(tab, "agentSettings.args").field;
    args.focus();
    await args.type("--chrome");
    const refresh = tab.refresh();
    const hide = tab.hide();
    open("claude");
    const reopened = row(tab, "agentSettings.args");
    save.resolve();
    await Promise.all([refresh, hide]);
    assert.equal(row(tab, "agentSettings.args"), reopened);
  } finally { await tab.hide(); }
});

it("refresh saves text typed during a pending save before it redraws", async () => {
  const { tab, open, plugin, saved } = context({ rendering: true });
  const firstSave = pending();
  plugin.saveData = data => {
    saved.push(data.agentSettings.claude.args);
    return saved.length === 1 ? firstSave.promise : Promise.resolve();
  };
  open("claude");
  try {
    const args = row(tab, "agentSettings.args").field;
    args.focus();
    await args.type("--chrome");
    const refresh = tab.refresh();
    await settled();
    assert.deepEqual(saved, ["--chrome"]);
    args.focus();
    await args.type("--chrome --debug");
    firstSave.resolve();
    await refresh;
    assert.deepEqual(saved, ["--chrome", "--chrome --debug"]);
    assert.equal(row(tab, "agentSettings.args").field.value(), "--chrome --debug");
  } finally { await tab.hide(); }
});

it("a null status poll keeps Rescan disabled while the catalog goes down", async () => {
  const ticks = [];
  const view = { setTimeout(fn) { ticks.push(fn); }, clearTimeout() {} };
  const { tab, open, plugin } = context({ rendering: true, view });
  const health = pending();
  plugin.atlasRequest = async () => ({ status: 200, data: { sessions: 3, indexing: true } });
  open();
  try {
    await settled();
    const catalog = status(tab);
    const rescan = button(catalog, "setup.reindex");
    assert.equal(rescan.disabled, true);
    plugin.atlasRequest = async () => ({ status: 503 });
    plugin.healthInfo = () => health.promise;
    plugin.serverProblem = "port busy";
    const poll = ticks[0]();
    await settled();
    assert.equal(rescan.disabled, true);
    assert.equal(catalog.desc, "setup.indexing");
    health.resolve(null);
    await poll;
    assert.equal(rescan.disabled, true);
    assert.match(catalog.children[1].textContent, / · port busy/);
  } finally { await tab.hide(); }
});

it("polls only health while the catalog is down and refreshes the checks on recovery", async () => {
  const ticks = [];
  const view = { setTimeout(fn) { ticks.push(fn); return ticks.length; }, clearTimeout() {} };
  const { tab, open, plugin } = context({ rendering: true, view });
  let probes = 0, health = 0, up = false;
  plugin.findPython = async () => { probes++; return null; };
  plugin.healthInfo = async () => { health++; return up ? { app: "session-atlas" } : null; };
  plugin.atlasRequest = async () => ({ status: 200, data: { sessions: 3, indexing: false } });
  open();
  try {
    await settled();
    assert.equal(status(tab).desc, "setup.serverDown");
    const checked = probes, checkedHealth = health;
    await ticks[0]();
    plugin.serverProblemShort = "Catalog process exited";
    await ticks[1]();
    assert.match(status(tab).children[1].textContent, / · Catalog process exited/);
    assert.equal(probes, checked);
    assert.equal(health, checkedHealth + 2);
    up = true;
    await ticks[2]();
    assert.equal(probes, checked + 1);
    assert.equal(status(tab).desc, "setup.indexed");
  } finally { await tab.hide(); }
});

for (const unavailable of [false, true]) {
  it(`the empty agent status ${unavailable ? "waits for failed diagnostics" : "lists all registered install choices"}`, async () => {
    const { tab, open, plugin } = context({ rendering: true });
    plugin.t = (key, vars) => translate("en", key, vars);
    for (const kind of ["claude", "codex", "opencode"]) {
      const result = unavailable && kind === "claude" ? { error: "resolver unavailable" } : { problem: "Executable not found" };
      tab.agentStates.set(kind, { result, listeners: new Set(), generation: 0 });
    }
    open();
    try {
      await settled();
      const checks = row(tab, "Sessions").children[0].children[1].children;
      assert.equal(checks.some(item => item.name ===
        "No agents found. Install one of the supported agents: Claude Code, Codex, OpenCode."), !unavailable);
    } finally { await tab.hide(); }
  });
}

it("catches restart errors from Diagnostics and re-enables Restart", async () => {
  const { tab, open, plugin } = context({ rendering: true });
  plugin.t = (key, vars) => translate("en", key, vars);
  plugin.ensureServer = async () => { throw new Error("process failed"); };
  plugin.healthInfo = async () => null;
  const restart = () => button(row(tab, "Local catalog address"), "Restart catalog");
  open();
  try {
    await settled();
    await assert.doesNotReject(() => restart().click());
    await settled();
    assert.equal(restart().disabled, false);
    assert.equal(notices.at(-1), "Could not restart the catalog: process failed");
  } finally { await tab.hide(); }
});
