import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { waitForCatalogReady } from "../../tools/live/settings-layout.mjs";
import { languages } from "./helpers/locales.mjs";
import { ROOT } from "./helpers/load-src.mjs";
import { context, controls, definitionFor, modals, settled, translate } from "./helpers/settings.mjs";

const field = (tab, key, kind) => controls(definitionFor(tab, key, kind));
const escape = input => input.keydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
const button = (input, name) => input.buttons.find(b => b.text === name);

for (const [key, bad, good] of [
  ["cfg.sensitive", ["vault:Clients/Private", "vault:", "vault: Clients", "Clients/Private", "vault:.."], "project\nvault:Clients"],
  ["cfg.rules", ["Clients/Private -> work", "Clients ->work", "Clients ->", " -> work", "Clients -> work -> personal",
    "Clients -> unknown", "Clients -> work\nClients -> personal"], "Clients -> work"],
  ["cfg.domains", ["work\nwork - repeated", "работа — описание", "-oops", "work ->desc"], "9_work-A - Clients"],
  ["cfg.tickets", ["OPS, ABC-123", "123", "A.B"], "ABC, OPS"],
]) test(key + " keeps each rejected draft across refresh, Escape restores, valid saves once", async () => {
  const { tab, effects } = context();
  let input = field(tab, key);
  const original = input.value();
  for (const draft of bad) {
    await input.type(draft);
    assert.equal(await input.blur(), false, draft);
    assert.ok(input.error, draft);
    assert.equal(input.value(), draft);
    input = field(tab, key);
    assert.equal(input.value(), draft);
    assert.ok(input.error);
    escape(input);
    assert.equal(input.value(), original);
    assert.equal(input.error, null);
  }
  assert.deepEqual(effects, []);
  await input.type(good);
  await input.blur();
  await input.blur();
  assert.equal(input.error, null);
  assert.equal(effects.length, 1);
});

test("saved invalid exclusions and rules stay unchanged with line-specific feedback", async () => {
  const { tab, plugin, config, effects } = context();
  plugin.t = (key, vars) => translate("en", key, vars);
  config.sensitive = { vault_areas: ["One", "Two/Three"] };
  config.vault_domain_rules = [["One", "work"], ["Two/Three", "personal"]];
  for (const label of ["Projects and folders", "Categories by vault folder"]) {
    const input = field(tab, label);
    assert.match(input.error, /[Ll]ine 2/);
    assert.match(input.error, /Two/);
    await input.blur();
    assert.ok(input.error);
    assert.match(input.value(), /Two\/Three/);
  }
  assert.deepEqual(effects, []);
});

test("the launcher rejects reserved, malformed and misquoted arguments before persisting", async () => {
  const { tab, plugin, saved } = context();
  plugin.agentScriptPath = () => path.join(ROOT, "obsidian-plugin/scripts/agent-resume-terminal.zsh");
  tab.previewAgentSettings = () => null;
  const input = field(tab, "agentSettings.args", "claude");
  for (const value of ["positional", "--model 'unfinished", "--resume"]) {
    await input.type(value);
    await input.blur();
    assert.equal(input.error, value.includes("'") ? "agentSettings.previewQuoting" : "agentSettings.previewReserved");
    assert.equal(input.value(), value);
    assert.equal(saved.length, 0);
  }
});

test("data folder stays pending on blur, Enter and navigation, Cancel and hide discard it", async () => {
  const { tab, plugin, saved, effects } = context();
  const home = () => field(tab, "agentSettings.home", "codex");
  const input = home();
  input.focus();
  await input.type("/tmp/new");
  await input.enter();
  await input.blur();
  await tab.refresh();
  assert.equal(saved.length, 0);
  const reopened = home();
  assert.equal(reopened.value(), "/tmp/new");
  button(reopened, "settings.cancel").click();
  assert.equal(reopened.value(), "");
  assert.equal(button(reopened, "settings.apply").disabled, true);
  reopened.focus();
  await reopened.type("/tmp/staged");
  reopened.cleanup();
  await tab.hide();
  assert.equal(home().value(), "");
  assert.equal(plugin.settings.agentSettings, undefined);
  assert.deepEqual(effects, ["refresh"]);
});

test("an owned catalog asks after validation and before any data folder write", async () => {
  const { tab, plugin, saved, effects } = context();
  plugin.serverProcess = {};
  const home = field(tab, "agentSettings.home", "codex");
  await home.type("relative/path");
  const apply = button(home, "settings.apply");
  await apply.click();
  assert.ok(home.error);
  assert.equal(modals.length, 0);
  await home.type("/tmp/folder");
  await apply.click();
  assert.ok(modals.at(-1).active);
  modals.at(-1).buttons[0].click();
  assert.deepEqual(saved, []);
  assert.deepEqual(effects, []);
  await apply.click();
  await modals.at(-1).buttons[1].click();
  assert.equal(saved.length, 1);
});

test("OpenCode warns before either legacy change but respects an explicit agent", async () => {
  const { tab, config, effects } = context();
  const input = field(tab, "ai.openCodeModel", "opencode");
  await input.type("demo/example");
  assert.match(input.control.inputEl.parentElement.textContent, /ai.switch/);
  assert.deepEqual(effects, []);
  await input.blur();
  assert.doesNotMatch(input.control.inputEl.parentElement.textContent, /ai.switch/);
  await input.type("");
  assert.match(input.control.inputEl.parentElement.textContent, /ai.switch/);
  config.manual_ai_agent = "codex";
  await input.type("new/example");
  assert.doesNotMatch(input.control.inputEl.parentElement.textContent, /ai.switch/);
});

test("Codex reports effective effort without rewriting the configured value", async () => {
  const { tab, config, effects } = context();
  const input = field(tab, "ai.codexModel", "codex");
  assert.match(input.desc, /ai.effortDefault/);
  for (const effort of ["xhigh", "max"]) {
    await input.type("demo " + effort);
    assert.match(input.desc, /ai.effortHigh/);
    await input.type("gpt-6.2-sol " + effort);
    assert.doesNotMatch(input.desc, /ai.effortHigh/);
  }
  assert.deepEqual(effects, []);
  await input.type("demo max");
  await input.blur();
  assert.deepEqual(config.agents.codex.ai.model, ["demo", "max"]);
});

test("Copy stays disabled until ready, during recheck and on failure, and reports clipboard rejection", async () => {
  const view = { navigator: { clipboard: { writeText: async () => { throw new Error("denied"); } } } };
  const { tab } = context({ view });
  const preview = field(tab, "agentSettings.preview", "claude");
  const copy = preview.buttons[0];
  assert.ok(copy.disabled);
  const status = field(tab, "agentSettings.status", "claude");
  await settled();
  assert.equal(copy.disabled, false);
  await copy.click();
  assert.equal(preview.error, "agentSettings.copyFailed");
  tab.previewAgentSettings = async () => ({ error: "failed" });
  const checking = status.buttons[0].click();
  assert.ok(copy.disabled);
  await checking;
  await settled();
  assert.ok(copy.disabled);
  assert.equal(preview.error, "failed");
});

test("each locale groups the session count beside the original label and known zero alone suggests a launcher", async () => {
  for (const lang of languages) {
    const { tab, plugin } = context();
    plugin.lang = () => lang;
    plugin.t = (key, vars) => translate(lang, key, vars);
    tab.agentStates.set("codex", { result: { path: "/fixture/codex" } });
    for (const n of [0, 1, 2, 5, 11, 21, 22, 17697]) {
      plugin.atlasRequest = async () => ({ status: 200, data: { sessions: n } });
      const sessions = field(tab, plugin.t("setup.index"));
      await settled();
      const catalog = tab.containerEl.children.at(-1).children[0].children[0];
      assert.equal(catalog.name.trim(), plugin.t("setup.index"));
      const name = catalog.children.find(el => el.className === "setting-item-name");
      assert.equal(name.textContent, n.toLocaleString(lang), lang);
      assert.equal(catalog.children[0].textContent, "", "only buttons in the controls");
      assert.equal(catalog.desc.includes("Codex"), n === 0);
      assert.equal(catalog.desc.includes(plugin.t(n === 0 ? "setup.indexEmpty" : "setup.indexed")), true);
      sessions.cleanup();
    }
  }
});

test("profile edits show restart state without storing it or displaying paths before review", async () => {
  const { tab, plugin, saved } = context();
  const status = () => field(tab, "setup.limits", "claude");
  const off = status();
  assert.equal(off.details.textContent, "integration.off");
  assert.equal(off.buttons[0].primary, true);
  await off.buttons[0].click();
  const modal = modals.at(-1);
  assert.equal(modal.buttons.at(-1).primary, true);
  assert.equal(modal.contentEl.children[1].children[0].textContent, "integration.review");
  await modal.buttons.at(-1).click();
  const installed = status();
  assert.equal(installed.details.textContent, "integration.needsRestartintegration.restart.Claude Code");
  assert.equal(installed.buttons[0].text, "integration.remove");
  assert.ok(!JSON.stringify(saved).includes("needsRestart"));
  await installed.buttons[0].click();
  assert.equal(modals.at(-1).buttons.at(-1).destructive, true);
  await modals.at(-1).buttons.at(-1).click();
  assert.equal(status().details.textContent, "integration.removedintegration.restart.Claude Code");
  await tab.hide();
  assert.equal(status().details.textContent, "integration.off");
  assert.deepEqual(plugin.settings.integrations["claude-status-line"], []);
});

test("variable dialogs keep empty values, report source line without values and undo only an unlink", async () => {
  const { tab, plugin } = context();
  const secrets = new Map();
  tab.app.secretStorage = { setSecret: (key, value) => secrets.set(key, value) };
  field(tab, "agentSettings.args", "opencode");
  const list = () => tab.getSettingDefinitions().find(d => d.heading === "settings.agentsHeading")
    .items.find(page => page.id === "agent-opencode").items.find(d => d.type === "list");
  const trigger = fn => {
    const button = { extraSettingsEl: { addClass() {}, createSpan() {} },
      setIcon() { return this; }, setTooltip() { return this; }, onClick(click) { this.click = click; } };
    fn(button);
    return button.click();
  };
  plugin.t = (key, vars) => key.startsWith("env.") || key === "agentSettings.serviceEnv" ? translate("en", key, vars) : key;
  trigger(list().extraButtons[0]);
  const [lines, actions] = modals.at(-1).contentEl.children;
  assert.match(lines.name, /KEY=VALUE/);
  assert.match(lines.desc, /secret.*\n.*OpenCode/);
  assert.equal(lines.field.control.inputEl.rows, 6);
  const submit = actions.buttons[1];
  assert.ok(submit.disabled);
  await lines.field.type("A=secret\n\nA=private");
  await submit.click();
  assert.match(actions.error, /Line 3.*A.*OpenCode/);
  assert.doesNotMatch(actions.error, /secret|private/);
  assert.equal(secrets.size, 0);
  await lines.field.type("A=");
  await submit.click();
  assert.deepEqual([...secrets.values()], [""]);
  const row = plugin.settings.agentSettings.opencode.env[0];
  const before = list();
  await before.onDelete(0);
  assert.equal(secrets.has(row.secretId), true);
  const removed = list();
  assert.notEqual(removed.id, before.id, "Obsidian reuses header buttons for the same list ID");
  await trigger(removed.extraButtons[1]);
  assert.equal(list().id, before.id);
  assert.deepEqual(plugin.settings.agentSettings.opencode.env, [row]);
  assert.equal(secrets.size, 1);
  list().addItem.action();
  const [name, value, , buttons] = modals.at(-1).contentEl.children;
  assert.match(value.desc, /secret.*\n.*OpenCode/);
  assert.ok(buttons.buttons[1].disabled);
  await name.field.type("B");
  assert.equal(buttons.buttons[1].disabled, false);
  buttons.buttons[0].click();
  assert.equal(modals.at(-1).active, false);
  assert.equal(secrets.size, 1);
});

test("Diagnostics retains direct restart for a running catalog", async () => {
  const { tab, plugin } = context();
  plugin.serverProcess = {};
  let stops = 0;
  plugin.stopServer = () => { stops++; };
  await field(tab, "setup.address").buttons[0].click();
  assert.equal(stops, 1);
});

test("automatic classification reports the recorded agent, schedule, pause and next active run", async () => {
  const { tab, plugin, config } = context();
  plugin.t = (key, vars) => translate("en", key, vars);
  const auto = { enabled: true, paused: "Agent changed.", agent: "Codex", next_run: "2026-01-15T10:00:00Z",
    max_per_run: 12, interval_minutes: 45 };
  plugin.atlasRequest = async () => ({ status: 200, data: { auto_classify: auto } });
  const read = async () => {
    const row = field(tab, plugin.t("ai.classification"));
    await settled();
    row.cleanup();
    return row.desc;
  };
  assert.match(await read(), /^Agent changed\. Once resumed, Atlas will .*12 new.*45 minutes.*Search.*hourly: new and changed/);
  assert.doesNotMatch(await read(), /Next run/);
  auto.paused = null;
  assert.match(await read(), /^On\. Codex will .*Next run/);
  config.llm_enabled = false;
  assert.match(await read(), /^Paused while AI features are off\./);
  assert.doesNotMatch(await read(), /Next run/);
});

test("Catalog and Diagnostics share busy state and recover together", async () => {
  const { tab, plugin, open } = context({ rendering: true });
  let finish;
  plugin.atlasRequest = async method => method === "GET" ? { status: 200, data: { sessions: 1 } }
    : new Promise(resolve => { finish = resolve; });
  open();
  await settled();
  const catalog = tab.containerEl.children[0].children[0].children[0];
  const restart = tab.containerEl.children.find(el => el.name === "setup.address").buttons[0];
  const scan = button(catalog, "setup.reindex");
  assert.equal(restart.disabled, false);
  const scanning = scan.click();
  assert.equal(scan.disabled, true);
  assert.equal(restart.disabled, true);
  finish({ status: 200 });
  await scanning;
  assert.equal(scan.disabled, false);
  assert.equal(restart.disabled, false);
  let ready;
  plugin.ensureServer = () => new Promise(resolve => { ready = resolve; });
  const restarting = restart.click();
  await settled();
  assert.equal(scan.disabled, true);
  assert.equal(button(catalog, "setup.open").disabled, true);
  ready(true);
  await restarting;
  await settled();
  assert.equal(tab.containerEl.children.find(el => el.name === "setup.address").buttons[0].disabled, false);
});

test("paths warn about unavailable folders and shells but allow offline edits and clearing", async () => {
  const { tab, plugin, root, config } = context();
  const folders = field(tab, "cfg.roots");
  await folders.type(root + "\n" + root + "/offline");
  await folders.blur();
  assert.match(folders.desc, /cfg.folderWarning/);
  assert.deepEqual(config.workspace_roots, [root, root + "/offline"]);
  const shell = field(tab, "adv.shell");
  await shell.type(root);
  await shell.blur();
  assert.match(shell.desc, /adv.shell.warning/);
  assert.equal(plugin.settings.shellPath, root);
  await shell.type("");
  await shell.blur();
  assert.doesNotMatch(shell.desc, /adv.shell.warning/);
  assert.equal(plugin.settings.shellPath, "");
});

test("applying a data folder retargets the current page’s integration before another edit", async () => {
  const { tab, root, open } = context({ rendering: true });
  open("codex");
  const row = name => tab.containerEl.children.find(el => el.name === name);
  const home = row("agentSettings.home");
  await home.field.type(root);
  await button(home, "settings.apply").click();
  await settled();
  await button(row("codexHook"), "integration.install").click();
  assert.equal(modals.at(-1).contentEl.children[0].textContent, path.join(fs.realpathSync(root), "hooks.json"));
  await tab.hide();
});

test("the live settings check accepts grouped counts in English and Russian", async () => {
  for (const lang of ["en", "ru"]) {
    const panel = {
      locator(selector) {
        if (selector === ".session-atlas-status") return this;
        const text = selector.endsWith(".session-atlas-count") ? (17697).toLocaleString(lang) : translate(lang, "setup.indexed");
        return { filter() { return this; }, allInnerTexts: async () => [text] };
      },
    };
    await waitForCatalogReady(panel, { timeout: 100, every: 10 });
  }
});
