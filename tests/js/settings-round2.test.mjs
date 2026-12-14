import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { AgentMethods, context, controls, definitionFor, modals, settled, translate } from "./helpers/settings.mjs";

const field = (tab, key, kind) => controls(definitionFor(tab, key, kind));
const escape = input => input.keydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
const localize = (plugin, lang = "en") => { plugin.t = (key, vars) => translate(lang, key, vars); };

test("inherited names never use terminal detection or the paused schedule", () => {
  const { tab, plugin, config } = context();
  localize(plugin);
  const menu = key => Object.fromEntries(field(tab, plugin.t(key)).options);
  tab.agentStates.set("claude", { result: { override: true, path: "/custom" } });
  tab.agentStates.set("codex", { result: { path: "/available" } });
  plugin.healthInfo = async () => null;
  assert.equal(menu("ai.agent").auto, "Automatic");
  assert.equal(menu("ai.manualAgent").same, "Same as classification");
  for (const state of tab.agentStates.values()) state.result = {};
  assert.doesNotMatch(field(tab, plugin.t("ai.agent")).desc, /Neither/);
  config.ai_agent = "codex";
  assert.equal(menu("ai.manualAgent").same, "Same as classification · Codex");
  config.manual_ai_agent = "claude";
  assert.equal(field(tab, plugin.t("ai.manualAgent")).value(), "claude");
  config.ai_agent = "missing";
  assert.equal(menu("ai.manualAgent").same, "Same as classification");
});

for (const [key, draft, effect] of [
  ["cfg.sensitive", "vault:Clients/Private", "This saved exclusion matches no folder."],
  ["cfg.rules", "Clients/Private → work", "This saved rule matches the whole Clients folder."],
]) test(key + " distinguishes saved effects from failed edits across remount, timers and Esc", async () => {
  const timers = [];
  const { tab, plugin, config, effects } = context({ view: { setTimeout(fn) { timers.push(fn); } } });
  localize(plugin);
  config.sensitive = { vault_areas: ["Clients/Private"] };
  config.vault_domain_rules = [["Clients/Private", "work"]];
  const mount = () => field(tab, plugin.t(key));
  const input = mount();
  assert.ok(input.error.includes(effect));
  assert.doesNotMatch(input.details.textContent, /not saved/);
  await input.type(draft.replace("Private", "Other"));
  assert.equal(await input.blur(), false);
  assert.ok(!input.error.includes(effect));
  for (const fn of timers) fn();
  assert.doesNotMatch(input.details.textContent, /not saved/i);
  assert.match(input.error, /^Not saved\. /);
  const again = mount();
  assert.match(again.error, /^Not saved\. /);
  await again.type(draft + "x");
  assert.match(again.error, /^Not saved\. /);
  escape(again);
  assert.equal(again.value(), draft);
  assert.ok(again.error.includes(effect));
  assert.doesNotMatch(again.details.textContent, /not saved/);
  assert.deepEqual(effects, []);
});

test("exclusions distinguish duplicates, casing, valid parents and invalid parents", async () => {
  const { tab, plugin } = context();
  localize(plugin);
  const input = field(tab, plugin.t("cfg.sensitive"));
  await input.type("App\nApp\nVault:Личное\nvault:Клиенты/Private\nvault:../Other");
  await input.blur();
  assert.match(input.error, /Line 2 repeats App.*\nLine 3 .*vault:Личное.*\nLine 4 .*vault:Клиенты only/);
  assert.doesNotMatch(input.error, /vault:\.\. only/);
});

for (const failure of ["error", "rejection"]) test("argument check " + failure + " blocks save", async () => {
  const { tab, plugin, saved } = context();
  plugin.settings.agentSettings = { codex: { args: "--old" } };
  tab.previewAgentSettings = async () => {
    if (failure === "rejection") throw new Error("helper");
    return { error: "timeout" };
  };
  const input = field(tab, "agentSettings.args", "codex");
  await input.type("--profile 'open");
  assert.equal(await input.blur(), false);
  assert.equal(input.error, "agentSettings.checkFailed");
  assert.equal(input.value(), "--profile 'open");
  assert.equal(plugin.settings.agentSettings.codex.args, "--old");
  assert.equal(saved.length, 0);
});

test("literal command checks the whole executable including spaces, options, permissions, names and reset", async () => {
  const { tab, plugin, root, saved } = context();
  const file = path.join(root, "file with spaces");
  fs.writeFileSync(file, "fixture", { mode: 0o600 });
  const input = field(tab, "agentSettings.command", "codex");
  const save = async text => { await input.type(text); await input.blur(); return input.error; };
  assert.equal(await save(file), "agentSettings.checkPath");
  assert.equal(await save(root), "agentSettings.checkPath");
  assert.equal(await save("~/missing/atlas-fixture"), "agentSettings.checkPath");
  fs.chmodSync(file, 0o700);
  assert.equal(await save(file + " --options"), "agentSettings.options");
  assert.equal(saved.length, 0);
  for (const value of [file, "fixture", ""]) {
    assert.equal(await save(value), null);
    assert.equal(plugin.settings.agentSettings.codex.bin, value);
  }
});

test("Copy stays locked from either input through the latest saved preview, rejection, late response and Esc", async () => {
  const writes = [];
  const { tab, plugin } = context({ view: { navigator: { clipboard: { writeText: value => writes.push(value) } } } });
  plugin.settings.agentSettings = { codex: { args: "--old" } };
  const args = field(tab, "agentSettings.args", "codex");
  const bin = field(tab, "agentSettings.command", "codex");
  field(tab, "agentSettings.status", "codex");
  const preview = field(tab, "agentSettings.preview", "codex");
  const copy = preview.buttons[0];
  await settled();
  assert.equal(copy.disabled, false);
  await bin.type("bad name");
  assert.equal(copy.disabled, true);
  await copy.click();
  await bin.blur();
  assert.match(preview.details.textContent, /agentSettings.lastSaved/);
  escape(bin);
  await settled();
  assert.equal(copy.disabled, false);
  let validate, render;
  tab.previewAgentSettings = async (_, kind, value, detected) => {
    if (!detected) {
      if (value === "--slow") return new Promise(resolve => { validate = resolve; });
      return value === "--bad" ? { invalid: true, error: "bad" } : {};
    }
    const result = { parts: [{ text: kind + " " + value }] };
    if (value === "--slow") await new Promise(resolve => { render = resolve; });
    return result;
  };
  await args.type("--slow");
  const saving = args.blur();
  await settled();
  assert.equal(copy.disabled, true);
  await copy.click();
  validate({});
  await saving;
  await settled();
  assert.equal(copy.disabled, true);
  await args.type("--bad");
  await args.blur();
  render();
  await settled();
  assert.equal(copy.disabled, true);
  await copy.click();
  escape(args);
  await settled();
  render();
  await settled();
  assert.equal(copy.disabled, false);
  await copy.click();
  assert.deepEqual(writes, ["codex --slow"]);
});

test("direct restart checks live AI activity, confirms and rechecks indexing", async () => {
  const { tab, plugin } = context();
  plugin.serverProcess = {};
  let stops = 0, indexing = false;
  plugin.stopServer = () => { stops++; };
  plugin.atlasRequest = async () => ({ status: 200, data: { ai_busy: true, indexing } });
  const address = field(tab, "setup.address");
  assert.match(address.desc, /setup.restartWarning/);
  const restart = address.buttons[0];
  await restart.click();
  assert.equal(stops, 0);
  assert.equal(modals.at(-1).title, "setup.restartTitle");
  assert.match(modals.at(-1).contentEl.textContent, /setup.restartWarning/);
  modals.at(-1).buttons[0].click();
  assert.equal(stops, 0);
  await restart.click();
  indexing = true;
  await modals.at(-1).buttons[1].click();
  assert.equal(stops, 0);
  indexing = false;
  await restart.click();
  await modals.at(-1).buttons[1].click();
  assert.equal(stops, 1);
});

test("external reuse does not silently become replacement and stale builds get the warning", async () => {
  const { tab, plugin, open } = context({ rendering: true });
  let version = "current", starts = 0;
  plugin.embeddedPayload = () => ({ version: "current" });
  plugin.healthInfo = async () => ({ app: "session-atlas", version });
  plugin.ensureServer = async () => { starts++; return true; };
  open();
  await settled();
  const address = () => tab.containerEl.children.find(el => el.name === "setup.address");
  assert.equal(address().buttons[0].text, "setup.checkConnection");
  version = "newer";
  await address().buttons[0].click();
  await settled();
  assert.equal(starts, 0);
  assert.equal(address().buttons[0].text, "setup.replaceCatalog");
  assert.match(address().desc, /setup.restartWarning/);
  await address().buttons[0].click();
  assert.equal(starts, 1);
});

test("two rapid edits cannot commit a superseded validation or enable Copy on a rejected draft", async () => {
  const { tab, plugin, saved } = context();
  const input = field(tab, "agentSettings.args", "codex");
  field(tab, "agentSettings.status", "codex");
  const preview = field(tab, "agentSettings.preview", "codex");
  await settled();
  let resolveFirst;
  tab.previewAgentSettings = async (_, kind, value, detected) => {
    if (detected) return { parts: [{ text: kind + value }] };
    return value === "--first" ? new Promise(resolve => { resolveFirst = resolve; }) : { error: "timeout" };
  };
  await input.type("--first");
  const first = input.enter();
  await settled();
  await input.type("--second");
  const second = input.enter();
  resolveFirst({});
  await Promise.all([first, second]);
  assert.equal(input.value(), "--second");
  assert.equal(input.error, "agentSettings.checkFailed");
  assert.equal(plugin.settings.agentSettings, undefined);
  assert.equal(saved.length, 0);
  assert.equal(preview.buttons[0].disabled, true);
});

test("a template with a data folder warns once before Copy and never copies its value", async () => {
  const writes = [];
  const { tab } = context({ view: { navigator: { clipboard: { writeText: value => writes.push(value) } } } });
  tab.resolveAgentSettings = async () => ({ path: "/demo", launch: { launchHome: "/profile" } });
  tab.previewAgentSettings = async () => ({ parts: [{ atlas: true, text: "--session-id <session-id>" }] });
  field(tab, "agentSettings.status", "claude");
  const preview = field(tab, "agentSettings.preview", "claude");
  await settled();
  assert.equal(preview.details.textContent.split("agentSettings.template").length, 2);
  assert.match(preview.details.textContent, /agentSettings.copyHome/);
  assert.doesNotMatch(preview.details.children[1].textContent, /agentSettings.template/);
  await preview.buttons[0].click();
  assert.deepEqual(writes, ["--session-id <session-id>"]);
});

test("folder confirmation shows the normalized destination and an automatic reset", async () => {
  const { tab, plugin } = context();
  plugin.serverProcess = {};
  plugin.settings.agentSettings = { codex: { home: "/prior" } };
  plugin.writeServerConfig();
  localize(plugin);
  const input = field(tab, "Data folder", "codex");
  for (const [draft, expected] of [[" /tmp/dir/../new ", "/tmp/new"], ["", "Automatic"]]) {
    await input.type(draft);
    await input.buttons.at(-1).click();
    assert.equal(modals.at(-1).contentEl.children[0].textContent, "Codex data folder · " + expected);
    modals.at(-1).buttons[0].click();
  }
});

test("Codex disclosure uses the actual last group and preserves manual-only and in-place plans", async () => {
  const { tab, plugin, codex } = context();
  localize(plugin);
  const file = path.join(codex, "hooks.json");
  const row = () => field(tab, "Atlas approval hook", "codex");
  const review = async () => { await row().buttons[0].click(); return modals.at(-1); };
  fs.writeFileSync(file, '{"number":1e2}');
  const manual = await review();
  assert.equal(manual.buttons.length, 1);
  assert.match(manual.contentEl.textContent, /Append this group/);
  assert.equal(JSON.parse(manual.contentEl.children[1].children[2].textContent).hooks[0].timeout, 5);
  fs.unlinkSync(file);
  const install = await review();
  await install.buttons.at(-1).click();
  const group = JSON.parse(fs.readFileSync(file)).hooks.PermissionRequest[0];
  assert.match(row().details.textContent, /Installed · Needs restartRestart Codex.*\/hooks/);
  const remove = await review();
  assert.match(remove.contentEl.textContent, /Atlas will remove the hooks\.PermissionRequest key.*only the Atlas group/);
  assert.match(remove.contentEl.textContent, /delete the file/);
  group.matcher = "fixture";
  const write = groups => fs.writeFileSync(file, JSON.stringify({ hooks: { PermissionRequest: groups } }));
  write([{}, group]);
  const last = await review();
  assert.match(last.contentEl.textContent, /Atlas will remove this group/);
  assert.deepEqual(JSON.parse(last.contentEl.children[1].children[2].textContent), group);
  assert.match(last.contentEl.textContent, /hooks.json.session-atlas.bak.*replaces/);
  write([group, {}]);
  const disable = await review();
  assert.match(disable.contentEl.textContent, /hooks.json stays unchanged/);
  await disable.buttons.at(-1).click();
  assert.match(row().details.textContent, /Disabled in place/);
  const enable = await review();
  assert.match(enable.contentEl.textContent, /hooks.json stays unchanged/);
  await enable.buttons.at(-1).click();
  await tab.hide();
  assert.doesNotMatch(row().details.textContent, /Restart Codex/);
});

test("schedule shows one structured reason and localized quantities without stale dates", async () => {
  const { tab, plugin } = context();
  const auto = { enabled: true, agent: "Claude Code", agent_change: { was: "Claude Code", now: "Codex" },
    paused: "opaque", max_per_run: 1, interval_minutes: 2, next_run: "2026-01-15T10:22:13Z" };
  plugin.atlasRequest = async () => ({ status: 200, data: { auto_classify: auto } });
  const read = async lang => {
    localize(plugin, lang);
    const input = field(tab, plugin.t("ai.classification"));
    await settled();
    input.cleanup();
    return input.desc;
  };
  const en = await read("en");
  assert.match(en, /^Paused\. Classification changed from Claude Code to Codex\..*1 new or changed session every 2 minutes/);
  assert.equal(en.split("hourly: new and changed").length, 2);
  assert.doesNotMatch(en, /opaque|Next run/);
  assert.match(await read("ru"), /^Приостановлена\..*раз в 2 минуты классифицировать до 1 новой или изменённой сессии/);
  Object.assign(auto, { agent_change: null, paused: null, agent: null });
  assert.match(await read("en"), /^On\. Atlas will .*Next run at \d+:22(?!:)/);
  auto.enabled = false;
  assert.match(await read("ru"), /^Выключена\. Если включить, Atlas будет/);
});

test("empty catalog keeps the registered palette name until reload across both language switches", async () => {
  const { tab, plugin } = context();
  tab.agentStates.set("codex", { result: { path: "/fixture" } });
  plugin.atlasRequest = async () => ({ status: 200, data: { sessions: 0 } });
  const commands = new Map();
  plugin.addCommand = ({ id, name }) => commands.set(id, name);
  plugin.addRibbonIcon = () => ({});
  for (const language of ["en", "ru"]) {
    localize(plugin, language);
    AgentMethods.prototype.addAgentButtons.call(plugin);
    for (const lang of ["en", "ru", "en"]) {
      localize(plugin, lang);
      const input = field(tab, plugin.t("setup.index"));
      await settled();
      const catalog = tab.containerEl.children.at(-1).children[0].children[0];
      assert.ok(catalog.desc.endsWith(plugin.t("setup.newSession", { command: commands.get("open-codex-terminal") })));
      input.cleanup();
    }
  }
});

test("differing saved vault IDs stay read-only and ticket validation explains a single digit", async () => {
  const { tab, config, effects } = context();
  config.vaults = [{ path: "~/Notes", id: "Original" }, { path: "~/Same", id: "Same" }];
  const vaults = field(tab, "cfg.vaults");
  assert.match(vaults.desc, /~\/Notes · ID Original/);
  assert.doesNotMatch(vaults.desc, /ID Same/);
  assert.equal(vaults.value(), "~/Notes\n~/Same");
  const prefix = field(tab, "cfg.tickets");
  await prefix.type("ABC-1");
  await prefix.blur();
  assert.match(prefix.error, /cfg.error.digits/);
  assert.deepEqual(effects, []);
});

test("the single-line rejection status still outlasts the success timer", async () => {
  const timers = [];
  const { tab, plugin } = context({ view: { setTimeout(fn) { timers.push(fn); } } });
  localize(plugin);
  const input = field(tab, "Command", "codex");
  await input.type("invalid command");
  assert.equal(await input.blur(), false);
  for (const fn of timers) fn();
  assert.match(input.details.textContent, /Edit not saved/);
});
