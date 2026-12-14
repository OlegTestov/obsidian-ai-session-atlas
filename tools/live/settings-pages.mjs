import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { VARIABLE, commandWords, launchAndCompare, renderedPreview } from "./settings-command.mjs";
import { until } from "./obsidian-checks.mjs";
import {
  agentSettingsPanel, backToSettings, captureSettings, openSettings, pageRow, row, typeText, withSettingsFailureCapture,
} from "./settings-layout.mjs";

const AGENTS = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode" };
const IDS = ["019e0000-aaaa-7000-8000-00000000000a", "019e0000-bbbb-7000-8000-00000000000b"];
const SECRET = "atlas-settings-live";
const read = file => fs.readFileSync(file, "utf8");
const hooks = file => JSON.parse(read(file)).hooks.PermissionRequest;

function config(o) {
  return o.page.evaluate(() => app.plugins.plugins["session-atlas"].readServerConfig());
}

async function edit(panel, label, value, outside = "Agent check") {
  const input = row(panel, label).locator("input");
  await typeText(input, value);
  await row(panel, outside).locator(".setting-item-name").click();
  return input;
}

export async function searchAgentSettings(page, labels, name) {
  const field = page.locator(".setting-search-container input");
  const title = page.locator(".setting-search-result-tab-label").and(page.getByText(name, { exact: true }));
  const results = page.locator(".setting-search-results .setting-search-result-group").filter({ has: title });
  for (const [query, label] of labels) {
    await typeText(field, query);
    await results.getByText(label, { exact: true }).click();
    const agent = await agentSettingsPanel(page, name);
    const input = row(agent, label).locator("input");
    await input.waitFor();
    await input.scrollIntoViewIfNeeded();
    await backToSettings(agent);
  }
}

export async function confirmation(panel, action, file, entry) {
  const page = panel.page();
  const hook = file.endsWith("hooks.json");
  const button = row(panel, hook ? "Atlas approval hook" : "Claude Code status line")
    .getByRole("button", { name: action + "…", exact: true });
  const before = read(file);
  const review = async () => {
    await button.click();
    const modal = page.locator(".modal:not(.mod-settings)").filter({ has: page.getByText(file, { exact: true }) });
    await modal.getByText("Review file changes", { exact: true }).click();
    if (await modal.getByText(/Disabled in place/).count()) {
      await modal.getByText("hooks.json stays unchanged.", { exact: true }).waitFor();
    } else await modal.locator("pre").filter({ hasText: entry }).waitFor();
    return modal;
  };
  let modal = await review();
  await modal.getByRole("button", { name: "Cancel", exact: true }).click();
  await modal.waitFor({ state: "hidden" });
  assert.equal(read(file), before, `cancel changed ${file}`);
  modal = await review();
  const wasInPlace = await modal.getByText(/Disabled in place/).count();
  if (!wasInPlace) await modal.getByText(`Atlas saves ${path.basename(file)}.session-atlas.bak alongside the file and replaces any older backup. Removal won’t restore it.`, { exact: true }).waitFor();
  const name = wasInPlace ? "Disable in place" : action + (hook ? " hook" : " status line");
  await modal.getByRole("button", { name, exact: true }).click();
  await modal.waitFor({ state: "hidden" });
  if (!wasInPlace) {
    assert.equal(read(file + ".session-atlas.bak"), before);
    assert.equal(fs.statSync(file + ".session-atlas.bak").mode & 0o777, 0o600);
  }
}

async function usePicker(o, panel) {
  await o.page.evaluate(id => app.secretStorage.setSecret(id, "fixture-only"), SECRET);
  await panel.getByLabel("Add variable", { exact: true }).or(panel.getByText("Add variable", { exact: true }))
    .filter({ visible: true }).first().click();
  const page = panel.page();
  const modal = page.locator(".modal").filter({ has: page.getByText("Variable name", { exact: true }) });
  await typeText(row(modal, "Variable name").locator("input"), VARIABLE);
  await typeText(row(modal, "Value").locator("input"), "initial-fixture");
  await modal.getByRole("button", { name: "Add variable", exact: true }).click();
  const linked = row(panel, VARIABLE).locator(".setting-item-control");
  await linked.locator("button").click();
  const picker = page.locator(".modal.mod-secret").filter({ visible: true });
  await typeText(picker.locator(".suggestion-filter-toolbar input"), SECRET);
  const choice = picker.locator(".suggestion-secret-key").filter({ has: page.getByText(SECRET, { exact: true }) });
  await choice.click();
  assert.equal(await choice.locator('input[type="radio"]').isChecked(), true);
  await picker.getByRole("button", { name: "Save", exact: true }).click();
  await picker.waitFor({ state: "hidden" });
  await until("the native picker to bind the stored reference", () => o.page.evaluate(({ variable, secret }) => {
    const rows = app.plugins.plugins["session-atlas"].settings.agentSettings.claude.env;
    const entry = rows.find(row => row.name === variable);
    return entry.secretId === secret && !Object.hasOwn(entry, "value");
  }, { variable: VARIABLE, secret: SECRET }));
}

function markWait(o, world, file, id) {
  const entry = hooks(file)[0].hooks[0];
  const env = { HOME: world.home, CODEX_HOME: path.dirname(file), PATH: world.path };
  execFileSync("/bin/sh", ["-c", entry.command], {
    env, input: JSON.stringify({ hook_event_name: "PermissionRequest", session_id: id }),
  });
  return o.page.evaluate(id => {
    const plugin = app.plugins.plugins["session-atlas"];
    return window.require("fs").existsSync(window.require("path").join(plugin.dataDir(), "codex-waits", id + ".json"));
  }, id);
}

export function settingsPages(o, world) {
  return withSettingsFailureCapture(o, world, "settings-pages", results => runSettingsPages(o, world, results));
}

async function runSettingsPages(o, world, results) {
  assert.ok(world.settingsFixture);
  const close = () => o.page.evaluate(() => app.setting.close());
  await until("the fixture catalog", () => o.page.evaluate(async () =>
    (await app.plugins.plugins["session-atlas"].healthInfo())?.app === "session-atlas"));
  for (const [lang, ui] of Object.entries({
    en: {
      preview: "Launch command preview", labels: ["Command", "Default arguments", "Data folder"],
      environment: "Environment variables", paste: "Paste variables…", integrations: "Integrations",
      claude: "Claude Code status line", codex: "Atlas approval hook", install: "Install",
    },
    ru: {
      preview: "Предпросмотр команды запуска", labels: ["Команда", "Аргументы по умолчанию", "Папка данных"],
      environment: "Переменные окружения", paste: "Вставить переменные…", integrations: "Интеграции",
      claude: "Строка состояния Claude Code", codex: "Обработчик запросов разрешения Atlas", install: "Установить",
    },
  })) {
    for (const [theme, appearance] of [["moonstone", "light"], ["obsidian", "dark"]]) {
      const panel = await openSettings(o, lang, theme);
      for (const [kind, name] of Object.entries(AGENTS)) {
        await pageRow(panel, name).click();
        const agent = await agentSettingsPanel(panel.page(), name);
        const { display, command } = await renderedPreview(agent, ui.preview, kind);
        const words = commandWords(world, command);
        assert.ok(words.length, `missing executable in ${kind} preview`);
        for (const label of ui.labels) {
          const field = row(agent, label);
          assert.equal(await field.count(), 1, `${kind} renders one ${label} row`);
          await field.locator("input").waitFor();
        }
        const group = heading => agent.locator(".setting-group").filter({
          has: agent.page().locator(".setting-item-heading").getByText(heading, { exact: true }),
        });
        await group(ui.environment).getByText(ui.paste, { exact: true }).waitFor();
        const integrations = group(ui.integrations);
        if (ui[kind]) {
          await row(integrations, ui[kind]).waitFor();
          const profile = row(integrations, ui[kind]);
          assert.equal(await profile.getByRole("button").count(), 1);
          await profile.getByRole("button", { name: ui.install + "…", exact: true }).waitFor();
        } else {
          assert.equal(await integrations.count(), 0, "OpenCode should have no empty Integrations heading");
        }
        if (kind === "claude") {
          assert.match(display, /--settings <[^>]+>/);
          assert.doesNotMatch(display, /SessionStart/);
          assert.match(words[words.indexOf("--settings") + 1], /SessionStart/);
        }
        if (appearance === "dark") {
          const apply = agent.locator(".session-atlas-staged button.mod-cta");
          assert.ok(await apply.isDisabled());
          assert.ok(await apply.evaluate(el => Number(getComputedStyle(el).opacity) <= 0.6));
        }
        await captureSettings(agent, path.join(results, `${kind}-${lang}-${appearance}.png`));
        await backToSettings(agent);
      }
      const queries = lang === "en" ? ["executable", "flags", "history"] : ["путь", "флаги", "история"];
      await searchAgentSettings(panel.page(), queries.map((term, i) => [term, ui.labels[i]]), AGENTS.claude);
      await close();
    }
  }

  let panel = await openSettings(o, "en", "moonstone");
  const claude = pageRow(panel, AGENTS.claude);
  await claude.getByText(/1\.7\.1/).waitFor();
  fs.writeFileSync(path.join(world.root, "claude.version"), "1.7.2");
  fs.writeFileSync(path.join(world.root, "slow-check"), "");
  await claude.click();
  let agent = await agentSettingsPanel(panel.page(), AGENTS.claude);
  await row(agent, "Agent check").getByText("Checking…", { exact: true }).waitFor();
  await backToSettings(agent);
  await claude.getByText(/1\.7\.2/).waitFor();
  fs.unlinkSync(path.join(world.root, "slow-check"));

  await claude.click();
  agent = await agentSettingsPanel(panel.page(), AGENTS.claude);
  const claudeFile = path.join(world.home, ".claude", "settings.json");
  assert.equal(Object.hasOwn(JSON.parse(read(claudeFile)), "statusLine"), false);
  await row(agent, "Claude Code status line").getByText("Off", { exact: true }).waitFor();
  await confirmation(agent, "Install", claudeFile, /statusLine/);
  assert.match(JSON.parse(read(claudeFile)).statusLine.command, /statusline\.py/);
  const installed = row(agent, "Claude Code status line");
  await installed.getByText("Installed · Needs restart", { exact: true }).waitFor();
  await installed.getByRole("button", { name: "Remove…", exact: true }).waitFor();
  assert.ok(!(await installed.innerText()).includes(claudeFile));
  await edit(agent, "Command", world.wrapper);
  await until("the renamed command to be saved", async () => (await config(o)).agents?.claude?.bin === world.wrapper);
  await usePicker(o, agent);
  await edit(agent, "Default arguments", "--model 'fixture value'");
  await launchAndCompare(o, world, agent, "claude");
  await close();

  const count = read(path.join(world.root, "claude.launches")).trim().split("\n").length;
  const blocked = await o.page.evaluate(async variable => {
    const plugin = app.plugins.plugins["session-atlas"];
    const reference = plugin.settings.agentSettings.claude.env.find(row => row.name === variable);
    reference.secretId = "atlas-settings-absent-fixture";
    await plugin.saveData(plugin.settings);
    return plugin.openAgent("claude");
  }, VARIABLE);
  assert.equal(blocked, false);
  await o.page.getByText(new RegExp(`Missing secret for ${VARIABLE}`)).first().waitFor();
  assert.equal(read(path.join(world.root, "claude.launches")).trim().split("\n").length, count);

  panel = await openSettings(o, "en", "moonstone");
  await pageRow(panel, AGENTS.codex).click();
  agent = await agentSettingsPanel(panel.page(), AGENTS.codex);
  const a = path.join(world.codexA, "hooks.json");
  const b = path.join(world.codexB, "hooks.json");
  await confirmation(agent, "Install", a, /codex_hook\.py/);
  const prior = hooks(a)[0];
  const later = { hooks: [{ type: "command", command: "/usr/bin/true" }] };
  fs.writeFileSync(a, JSON.stringify({ hooks: { PermissionRequest: [prior, later] } }));
  await confirmation(agent, "Remove", a, /codex_hook\.py/);
  assert.deepEqual(hooks(a), [prior, later]);
  assert.equal(await markWait(o, world, a, IDS[0]), false);

  const serverPid = () => o.page.evaluate(() => app.plugins.plugins["session-atlas"].serverProcess?.pid);
  const oldPid = await serverPid();
  assert.ok(oldPid);
  const oldHome = (await config(o)).agents?.codex?.home;
  await o.page.evaluate(() => {
    const plugin = app.plugins.plugins["session-atlas"];
    const events = plugin.settingsCatalogEvents = [];
    const { stopServer, startServer, atlasRequest } = plugin;
    plugin.stopServer = function () {
      events.push(["stop", this.serverProcess?.pid]);
      return stopServer.call(this);
    };
    plugin.startServer = async function (...args) {
      const result = await startServer.apply(this, args);
      events.push(["start", this.serverProcess?.pid]);
      return result;
    };
    plugin.atlasRequest = async function (...args) {
      const result = await atlasRequest.apply(this, args);
      if (args[0] === "POST" && args[1] === "/api/reindex") events.push(["reindex", args[2], result.status]);
      return result;
    };
  });
  const catalogEvents = () => o.page.evaluate(() => app.plugins.plugins["session-atlas"].settingsCatalogEvents);
  await typeText(row(agent, "Data folder").locator("input"), world.codexB);
  assert.equal((await config(o)).agents?.codex?.home, oldHome);
  assert.equal(await serverPid(), oldPid);
  assert.deepEqual(await catalogEvents(), []);
  await row(agent, "Agent check").locator(".setting-item-name").click();
  assert.deepEqual(await catalogEvents(), []);
  assert.equal((await config(o)).agents?.codex?.home, oldHome);
  await row(agent, "Data folder").getByRole("button", { name: "Apply", exact: true }).click();
  const confirm = agent.page().locator(".modal:not(.mod-settings)").filter({ hasText: "stops running AI tasks" });
  await confirm.waitFor();
  assert.deepEqual(await catalogEvents(), []);
  assert.equal(await serverPid(), oldPid);
  await confirm.getByRole("button", { name: "Apply", exact: true }).click();
  await until("Atlas restarted with Codex profile B", async () => {
    const pid = await serverPid();
    return pid && pid !== oldPid && (await config(o)).agents?.codex?.home === world.codexB;
  });
  const db = await o.page.evaluate(() => window.require("path").join(
    app.plugins.plugins["session-atlas"].dataDir(), "atlas.sqlite3"));
  assert.ok(db.startsWith(world.home + path.sep));
  await until("the Codex reindex to record profile B", () => {
    const source = execFileSync(world.python, ["-I", "-c",
      "import pathlib,sqlite3,sys; c=sqlite3.connect(pathlib.Path(sys.argv[1]).as_uri()+'?mode=ro', uri=True); " +
        "row=c.execute('SELECT value FROM meta WHERE key=?', ('source_root:codex',)).fetchone(); print(row[0] if row else '')",
      db], { encoding: "utf8" }).trim();
    return source === world.codexB;
  });
  await until("the scoped reindex request to finish", async () =>
    (await catalogEvents()).some(([event]) => event === "reindex"));
  const newPid = await serverPid();
  const expectedEvents = [["stop", oldPid], ["start", newPid], ["reindex", { agent: "codex" }, 200]];
  assert.deepEqual(await catalogEvents(), expectedEvents);
  const target = row(agent, "Atlas approval hook");
  await target.getByRole("button", { name: "Install…", exact: true }).click();
  const nextProfile = agent.page().locator(".modal:not(.mod-settings)").filter({ has: agent.page().getByText(b, { exact: true }) });
  await nextProfile.getByRole("button", { name: "Cancel", exact: true }).click();
  await nextProfile.waitFor({ state: "hidden" });
  await close();
  panel = await openSettings(o, "en", "moonstone");
  await pageRow(panel, AGENTS.codex).click();
  agent = await agentSettingsPanel(panel.page(), AGENTS.codex);
  await confirmation(agent, "Install", b, /codex_hook\.py/);
  assert.equal(await markWait(o, world, b, IDS[1]), true);
  await edit(agent, "Default arguments", "--model 'fixture value'");
  await launchAndCompare(o, world, agent, "codex");
  await close();

  panel = await openSettings(o, "en", "moonstone");
  await pageRow(panel, AGENTS.opencode).click();
  agent = await agentSettingsPanel(panel.page(), AGENTS.opencode);
  const profile = path.join(world.openCodeEnv.XDG_STATE_HOME, "opencode/service.json");
  const running = read(profile);
  const wrong = path.join(world.root, "wrong-opencode-profile");
  fs.mkdirSync(wrong);
  const priorHome = (await config(o)).agents?.opencode?.home;
  const beforeRefusal = await serverPid();
  await edit(agent, "Data folder", wrong);
  await row(agent, "Data folder").getByRole("button", { name: "Apply", exact: true }).click();
  const activeDatabase = path.join(world.openCodeEnv.XDG_DATA_HOME, "opencode/opencode.db");
  const mismatch = `The OpenCode service uses a different database than the Atlas catalog: ${activeDatabase}. `
    + "Select that data folder in Atlas or start the service with the intended profile.";
  await row(agent, "Data folder").locator(".setting-item-error")
    .and(agent.getByText(mismatch, { exact: true })).waitFor();
  assert.equal((await config(o)).agents?.opencode?.home, priorHome);
  assert.equal(await serverPid(), beforeRefusal);
  assert.equal(read(profile), running);
  process.kill(JSON.parse(running).pid, 0);
  await edit(agent, "Default arguments", "--model 'fixture value'");
  await launchAndCompare(o, world, agent, "opencode");
  assert.deepEqual(await catalogEvents(), expectedEvents);
  await close();
  return `12 full-pane screenshots in ${results}, native search and picker, profile checks, integrations and exact stub argv`;
}
