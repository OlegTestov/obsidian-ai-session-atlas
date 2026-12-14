import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import Module from "node:module";
import { context, modals, notices, settled, translate } from "./helpers/settings.mjs";
import { loadSrc } from "./helpers/load-src.mjs";

const original = Module._load;
class Storage {
  saveData(data) { return this.app.write(data); }
  loadData() { return this.app.disk; }
}
Module._load = (id, ...args) => id === "obsidian" ? { Plugin: Storage } : original(id, ...args);
const { PluginData } = loadSrc("plugin-data");
const { MailLaunchMethods } = loadSrc("mail-launch");
const { restoreAgentSetting, setAgentSetting } = loadSrc("settings-model");
Module._load = original;

function fixture() {
  const { plugin, tab, root } = context();
  plugin.t = (key, vars) => translate("en", key, vars);
  tab.getSettingDefinitions();
  const writes = [];
  plugin.settings.agentMailRoot = root;
  plugin.app = {
    write(data) {
      return new Promise((resolve, reject) => writes.push({
        data, accept() { plugin.app.disk = data; resolve(); }, fail() { reject(new Error("storage")); },
      }));
    },
  };
  plugin.saveData = PluginData.prototype.saveData;
  plugin.writeMailArgs = MailLaunchMethods.prototype.writeMailArgs;
  const dir = path.join(plugin.runtimeDir(), "atlas");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "agent_mail.py"), "");
  const flags = kind => fs.readFileSync(path.join(root, "agent-mail-args", kind), "utf8").trim();
  return { tab, plugin, writes, flags };
}

test("a successful Claude save cannot grant mail tools from a pending, then rejected Codex edit", async () => {
  const { tab, plugin, writes, flags } = fixture();
  plugin.settings.agentSettings = { codex: { mail: false } };
  await plugin.writeMailArgs();
  assert.match(flags("claude"), /agent-mail/);
  const first = tab.setControlValue("claude.mail", false);
  const second = tab.setControlValue("codex.mail", true);
  await settled();
  writes[0].accept();
  await first;
  const pending = flags("codex");
  writes[1].fail();
  await second;
  assert.equal(tab.getControlValue("codex.mail"), false);
  assert.equal(plugin.app.disk.agentSettings.codex.mail, false);
  assert.equal(flags("claude"), "");
  assert.equal(flags("codex"), "");
  assert.equal(pending, "");
  plugin.app.write = async data => { plugin.app.disk = data; };
  const next = Object.assign(new PluginData(), { app: plugin.app });
  assert.equal((await next.loadData()).agentSettings.codex.mail, false);
});

test("an in-flight Python lookup cannot pick up a pending mail override", async () => {
  const { tab, plugin, writes, flags } = fixture();
  plugin.settings.agentSettings = { codex: { mail: false } };
  let release;
  plugin.findPython = () => new Promise(resolve => { release = resolve; });
  const launch = plugin.writeMailArgs();
  const edit = tab.setControlValue("codex.mail", true);
  release({ path: "/bin/python3" });
  await launch;
  await settled();
  writes[0].fail();
  await edit;
  assert.equal(flags("codex"), "");
});

test("a pending global mail switch cannot grant tools on an unrelated refresh", async () => {
  const { tab, plugin, writes, flags } = fixture();
  plugin.settings.wakeOnMail = false;
  const edit = tab.setControlValue("wakeOnMail", true);
  await plugin.writeMailArgs();
  await settled();
  writes[0].fail();
  await edit;
  assert.equal(flags("claude"), "");
  assert.equal(flags("codex"), "");
});

test("rolling back the last field never restores a stale agent map", () => {
  const settings = {};
  setAgentSetting(settings, "claude", "mail", false);
  const previous = settings.agentSettings;
  setAgentSetting(settings, "codex", "mail", false);
  restoreAgentSetting(settings, "claude", "mail", false, undefined);
  restoreAgentSetting(settings, "codex", "mail", false, previous);
  assert.equal(settings.agentSettings, undefined);
});

test("a newer change wins when a previous field needs rollback", () => {
  const settings = {};
  setAgentSetting(settings, "codex", "args", "--new");
  assert.equal(restoreAgentSetting(settings, "codex", "args", "--old", undefined), false);
  assert.equal(settings.agentSettings.codex.args, "--new");
});

test("a second edit of the same switch wins over the first queued value", async () => {
  const { tab, plugin, writes, flags } = fixture();
  const first = tab.setControlValue("codex.mail", false);
  const second = tab.setControlValue("codex.mail", true);
  await settled();
  writes[0].accept();
  await first;
  writes[1].accept();
  await second;
  assert.equal(plugin.app.disk.agentSettings.codex.mail, true);
  assert.equal(tab.getControlValue("codex.mail"), true);
  assert.match(flags("codex"), /agent-mail/);
});

test("two failed mail saves from absent settings leave no overrides on an unrelated save", async () => {
  const { tab, plugin, writes } = fixture();
  const first = tab.setControlValue("claude.mail", false);
  const second = tab.setControlValue("codex.mail", false);
  await settled();
  writes[0].fail();
  await first;
  await settled();
  writes[1].fail();
  await second;
  const other = tab.setControlValue("notify", false);
  await settled();
  writes[2].accept();
  await other;
  assert.equal(plugin.app.disk.agentSettings, undefined);
  assert.equal(plugin.settings.agentSettings, undefined);
  for (const kind of ["claude", "codex"]) assert.equal(tab.getControlValue(kind + ".mail"), true);
});

for (const accept of [false, true]) test("queued writes carry only successful mail changes, first accepted=" + accept, async () => {
  const { tab, plugin, writes } = fixture();
  const first = tab.setControlValue("claude.mail", false);
  const second = tab.setControlValue("codex.mail", false);
  const other = tab.setControlValue("notify", false);
  await settled();
  if (accept) writes[0].accept();
  else writes[0].fail();
  await settled();
  writes[1].accept();
  await settled();
  writes[2].accept();
  await Promise.all([first, second, other]);
  const expected = { ...(accept && { claude: { mail: false } }), codex: { mail: false } };
  assert.deepEqual(writes[1].data.agentSettings, expected);
  assert.deepEqual(plugin.app.disk.agentSettings, expected);
  assert.deepEqual(plugin.settings.agentSettings, expected);
});

for (const dismiss of ["Cancel", "Escape"]) test(dismiss + " during a failed save shows the orphan ID outside the dialog", async () => {
  const { tab, writes } = fixture();
  let id;
  tab.app.secretStorage = { setSecret(key) { id = key; } };
  const page = tab.getSettingDefinitions().flatMap(d => d.items ?? []).find(d => d.id === "agent-claude");
  page.items.find(d => d.type === "list").addItem.action();
  const modal = modals.at(-1);
  const [name, value, , actions] = modal.contentEl.children;
  await name.field.type("TOKEN");
  await value.field.type("private-value");
  const count = notices.length;
  const saving = actions.buttons[1].click();
  await settled();
  if (dismiss === "Cancel") actions.buttons[0].click();
  else modal.close();
  assert.equal(modal.active, false);
  writes[0].fail();
  await saving;
  assert.equal(notices.length, count + 1);
  assert.match(notices.at(-1), /Could not save.*secrets remain in Obsidian/);
  assert.ok(id && notices.at(-1).includes(id));
  assert.doesNotMatch(notices.at(-1), /private-value/);
});
