import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { context, controls, definitionFor, modals, notices, settled, translate } from "./helpers/settings.mjs";

function fixture(lang = "en") {
  const host = context();
  const t = (key, vars) => translate(lang, key, vars);
  host.plugin.t = t;
  host.tab.getSettingDefinitions();
  return { ...host, t, field: (name, kind) => controls(definitionFor(host.tab, t(name), kind)) };
}

test("a completed file edit survives a failed profile save and retry never edits either file", async () => {
  const { field, plugin, claude, tab, effects, saved } = fixture();
  const file = path.join(claude, "settings.json");
  const backup = file + ".session-atlas.bak";
  fs.writeFileSync(file, "{}");
  const row = () => field("setup.limits", "claude");
  const save = plugin.saveData;
  plugin.saveData = async () => { throw new Error("storage"); };
  await row().buttons[0].click();
  const confirm = modals.at(-1);
  assert.equal(await confirm.buttons.at(-1).click(), false);
  assert.ok(JSON.parse(fs.readFileSync(file)).statusLine);
  await settled();
  assert.ok(effects.includes("refresh"));
  assert.equal(row().buttons[0].text, "Remove…");
  assert.match(row().details.textContent, /Needs restart.*Restart Claude Code/);
  const retry = modals.at(-1);
  assert.notEqual(retry, confirm);
  assert.match(retry.contentEl.textContent, /installed.*save the profile record.*Restart Claude Code/i);
  assert.ok(notices.some(note => note.includes(backup)));
  assert.equal(await retry.buttons.at(-1).click(), true);
  plugin.saveData = save;
  const before = [file, backup].map(p => fs.statSync(p).ino);
  plugin.settings.notify = false;
  assert.equal(await retry.buttons.at(-1).click(), false);
  assert.equal(saved[0].notify, false);
  assert.equal(saved[0].integrations["claude-status-line"][0].file, fs.realpathSync(file));
  assert.deepEqual([file, backup].map(p => fs.statSync(p).ino), before);
  assert.equal(fs.readFileSync(backup,"utf8"), "{}");
  await tab.hide();
  assert.equal(row().details.textContent, "Installed");
});

test("only blocked integration rows expose a selectable file location", () => {
  const { field, claude } = fixture();
  const file = path.join(claude, "settings.json");
  for (const data of ["{", '{"statusLine":{}}']) {
    fs.writeFileSync(file, data);
    const row = field("setup.limits", "claude");
    assert.ok(row.buttons[0].disabled);
    assert.ok(row.details.children.some(el => el.className === "session-atlas-selectable" && el.textContent.includes(file)));
  }
  fs.writeFileSync(file, "{}");
  assert.ok(!field("setup.limits", "claude").details.textContent.includes(file));
});

for (const partial of [false, true]) test("failed paste tracks IDs and reuses unchanged secrets, partial=" + partial, async () => {
  const { plugin, tab, field } = fixture();
  field("agentSettings.args", "claude");
  const entries = new Map();
  let fail = true;
  tab.app.secretStorage = {
    getSecret: id => entries.get(id),
    setSecret(id, value) {
      if (fail && partial && entries.size) throw new Error(value);
      entries.set(id, value);
    },
  };
  const save = plugin.saveData;
  plugin.saveData = async () => { throw new Error("storage"); };
  const list = tab.getSettingDefinitions().flatMap(d => d.items ?? []).find(d => d.id === "agent-claude").items.find(d => d.type === "list");
  list.extraButtons[0]({ extraSettingsEl: { addClass() {}, createSpan() {} },
    setIcon() { return this; }, setTooltip() { return this; }, onClick(fn) { fn(); } });
  const [lines, actions] = modals.at(-1).contentEl.children;
  await lines.field.type("A=private1\nB=private2");
  const submit = actions.buttons[1];
  await submit.click();
  const ids = [...entries.keys()];
  assert.equal(ids.length, partial ? 1 : 2);
  assert.match(actions.error, /secrets remain in Obsidian/);
  assert.doesNotMatch(actions.error, /private/);
  for (const id of ids) assert.ok(actions.error.includes(id));
  assert.equal(plugin.settings.agentSettings, undefined);
  fail = false;
  plugin.saveData = save;
  await submit.click();
  assert.equal(entries.size, 2);
  assert.deepEqual(plugin.settings.agentSettings.claude.env.map(row => row.secretId), [...entries.keys()]);
});

test("editing a failed secret retry never overwrites the original or hides its ID", async () => {
  const { field, plugin, tab, saved } = fixture();
  field("agentSettings.args", "claude");
  const entries = new Map();
  tab.app.secretStorage = { getSecret: id => entries.get(id), setSecret: (id, value) => entries.set(id, value) };
  const save = plugin.saveData;
  let reject;
  plugin.saveData = () => new Promise((_, no) => { reject = no; });
  const page = tab.getSettingDefinitions().flatMap(d => d.items ?? []).find(d => d.id === "agent-claude");
  page.items.find(d => d.type === "list").addItem.action();
  const [name, value, , actions] = modals.at(-1).contentEl.children;
  await name.field.type("TOKEN");
  await value.field.type("old-private");
  const submit = actions.buttons[1];
  const pending = submit.click();
  const [original] = entries.keys();
  await name.field.type("TOKEN");
  assert.ok(submit.disabled);
  reject(new Error("storage"));
  await pending;
  assert.ok(actions.error.includes(original));
  await value.field.type("new-private");
  plugin.saveData = save;
  await submit.click();
  const [linked] = saved[0].agentSettings.claude.env;
  assert.equal(entries.get(original), "old-private");
  assert.equal(entries.get(linked.secretId), "new-private");
  assert.ok(notices.at(-1).includes(original));
  assert.ok(!notices.at(-1).includes(linked.secretId));
  assert.doesNotMatch(notices.at(-1) + JSON.stringify(saved), /private/);
});

const recipient = (tab, key) => tab.getSettingDefinitions().flatMap(d => d.items ?? []).find(d => d.control?.key === key + ".mail");

for (const prior of [undefined, false]) test("mail save rejection restores the stored flag " + prior, async () => {
  const { plugin, tab, effects } = fixture();
  plugin.settings.agentSettings = { codex: { args: "saved", ...(prior === false && { mail: prior }) } };
  plugin.saveData = async () => { throw new Error("failure"); };
  const toggle = controls(recipient(tab, "codex"));
  await toggle.type(prior === false);
  assert.equal(plugin.settings.agentSettings.codex.mail, prior);
  assert.equal(plugin.settings.agentSettings.codex.args, "saved");
  assert.equal(toggle.value(), prior !== false);
  assert.ok(notices.at(-1).includes("Codex mail is still " + (prior === false ? "off" : "on")));
  assert.ok(!effects.includes("mail"));
});

test("late mail rejection cannot undo a more recent change", async () => {
  const { tab, plugin, effects } = fixture();
  const save = plugin.saveData;
  let reject;
  plugin.saveData = () => new Promise((_, no) => { reject = no; });
  const first = tab.setControlValue("codex.mail", false);
  plugin.saveData = save;
  await tab.setControlValue("codex.mail", true);
  reject(new Error("failure"));
  await first;
  assert.equal(plugin.settings.agentSettings.codex.mail, true);
  assert.deepEqual(effects.filter(x => x === "mail"), ["mail"]);
});

test("mail deactivation distinguishes tools passed at launch from the shared server", async () => {
  const { tab, field } = fixture();
  await tab.setControlValue("codex.mail", false);
  assert.match(recipient(tab, "codex").desc, /Relaunch.*Codex/);
  await tab.setControlValue("opencode.mail", false);
  assert.match(recipient(tab, "opencode").desc, /shared server/);
  await field("mail.wake").type(false);
  assert.match(field("mail.wake").desc, /Automatic mail prompts stop.*Relaunch/);
});

test("arrow beats punctuation on save and reopen and still rejects nested paths and multiple arrows", async () => {
  const { config, field, effects } = fixture();
  const rules = field("cfg.rules");
  await rules.type("01 - Clients -> work\nКлиенты — Париж → work\nArea: East -> work\nLegacy - work");
  await rules.blur();
  const names = ["01 - Clients","Клиенты — Париж","Area: East","Legacy"];
  assert.deepEqual(config.vault_domain_rules, names.map(name => [name,"work"]));
  const reopened = field("cfg.rules");
  assert.equal(reopened.error, null);
  assert.equal(reopened.value(), names.map(n => n+" → work").join("\n"));
  await reopened.blur();
  for (const bad of ["01 - A/B -> work","A → B -> work", "A -> B → work"]) {
    await reopened.type(bad);
    assert.equal(await reopened.blur(), false);
  }
  assert.equal(effects.length,1);
});

for (const lang of ["en", "ru"]) test("scope, dotted project IDs and unavailable folders in " + lang, async () => {
  const { field, t, config, root } = fixture(lang);
  const roots = field("cfg.roots");
  assert.ok(roots.desc.includes(t("cfg.defaults")));
  assert.ok(roots.desc.includes("demo.app"));
  await roots.type(root + "\n" + root + "/missing");
  await roots.blur();
  assert.ok(!roots.desc.includes(t("cfg.defaults")));
  assert.ok(roots.desc.includes(t("cfg.folderWarning", { paths: root + "/missing" })));
  config.sensitive = { projects: ["demo.app"] };
  const input = field("cfg.sensitive");
  assert.ok(input.desc.includes(t("cfg.dotted", { id: "demo.app" })));
  await input.type("demo.app\n.private");
  assert.ok(input.desc.includes(t("cfg.dotted", { id: "demo.app, .private" })));
  await input.type("App\nvault:Private.env");
  assert.ok(!input.desc.includes("demo.app"));
  assert.ok(input.desc.includes(t("cfg.sharedId")));
  for (const row of [input, field("cfg.rules")]) assert.ok(row.desc.includes(t("cfg.overlap")));
});

test("classification starts with Checking and the data folder keeps a short warning before confirmation", async () => {
  const { field, plugin } = fixture();
  assert.equal(field("ai.classification").desc, "Checking…");
  plugin.serverProcess = {};
  const home = field("agentSettings.home", "claude");
  assert.match(home.desc, /Applying restarts the catalog/);
  await home.type("/new");
  await home.buttons.at(-1).click();
  assert.match(modals.at(-1).contentEl.textContent, /restarts the catalog/);
});

test("the project folder is named in Details and command templates keep a stable Copy label", async () => {
  const { tab, field } = fixture();
  tab.previewAgentSettings = async () => ({ parts: [
    { text: "/fixture", atlas: true, projectFolder: true }, { text: " <session-id>", atlas: true },
  ] });
  field("agentSettings.status", "claude");
  const preview = field("agentSettings.preview", "claude");
  await settled();
  assert.equal(preview.details.children[1].children[1].children[0].textContent, "Added by Atlas · project folder");
  assert.equal(preview.buttons[0].text, "Copy command");
  assert.match(preview.details.textContent, /Replace <session-id>/);
});

test("manual switch replaces setup text and explains both directions under the field", async () => {
  const { field, t } = fixture();
  const model = field("ai.openCodeModel", "opencode");
  const warning = () => model.control.inputEl.parentElement.textContent;
  await model.type("demo/test");
  assert.doesNotMatch(model.desc, /provider\/model/);
  assert.match(warning(), /all supported sessions/);
  assert.ok(warning().includes(t("settings.editHint")));
  await model.blur();
  assert.equal(warning(), "");
  await model.type("");
  assert.match(warning(), /classification agent.*OpenCode sessions.*unavailable/);
});

test("the scroll cue follows actual overflow and is released on unmount", async () => {
  let resize;
  const { tab } = context({ view: { ResizeObserver: class {
    constructor(fn) { resize = fn; }
    observe(el) { this.el = el; }
    disconnect() { resize = null; }
  } } });
  controls(definitionFor(tab, "agentSettings.status", "claude"));
  const preview = controls(definitionFor(tab, "agentSettings.preview", "claude"));
  await settled();
  const [, , full, cue] = preview.details.children[1].children;
  Object.assign(full, { clientHeight: 100, scrollHeight: 210 });
  resize();
  assert.equal(cue.hidden, false);
  assert.equal(cue.textContent, "agentSettings.scroll");
  full.clientHeight = 210;
  resize();
  assert.equal(cue.hidden, true);
  preview.cleanup();
  assert.equal(resize, null);
});

test("agent discovery defers the overview redraw through keyboard navigation to Restart", async () => {
  const { tab, effects } = context();
  tab.openCycle = {};
  const agents = tab.getSettingDefinitions().find(def => def.heading === "settings.agentsHeading");
  const button = { setIcon() { return this; }, setTooltip() { return this; }, onClick() {} };
  agents.extraButtons[0](button);
  const doc = tab.containerEl.ownerDocument;
  const focus = selector => {
    const element = tab.containerEl.createDiv();
    element.matches = selectors => selectors.split(", ").includes(selector);
    element.addEventListener = (name, fn) => { element[name] = fn; };
    doc.activeElement = element;
    return element;
  };
  const link = focus(".session-atlas-status a");
  await settled();
  assert.deepEqual(effects, []);
  link.blur();
  const restart = focus(".session-atlas-recovery button");
  await settled();
  assert.deepEqual(effects, []);
  restart.blur();
  doc.activeElement = null;
  await settled();
  assert.deepEqual(effects, ["refresh"]);
});

test("failed health polls preserve the recovery target even when the reason changes", async () => {
  const ticks = [];
  const { tab, plugin } = context({ view: { setTimeout(fn) { ticks.push(fn); }, clearTimeout() {} } });
  plugin.t = (key, vars) => translate("en", key, vars);
  plugin.healthInfo = async () => null;
  const row = controls(definitionFor(tab, "Sessions"));
  const desc = tab.containerEl.children[0].children[0].children[0].children[1];
  desc.append = text => desc.createSpan({ text });
  const create = desc.createEl.bind(desc);
  desc.createEl = (tag, options) => {
    const child = create(tag, options);
    child.addEventListener = () => {};
    return child;
  };
  await settled();
  const target = desc.children.find(node => node.textContent === plugin.t("setup.goDiagnostics"));
  assert.equal(target.tabIndex, 0);
  await ticks.shift()();
  plugin.serverProblemShort = "changed";
  await ticks.shift()();
  assert.ok(target.isConnected);
  assert.match(desc.textContent, /changed/);
  row.cleanup();
});
