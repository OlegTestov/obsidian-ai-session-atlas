import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setGlobal } from "./helpers/globals.mjs";
import { loadSrc, ROOT } from "./helpers/load-src.mjs";
import { loadPage } from "./helpers/page.mjs";
import { payload } from "../../esbuild.config.mjs";
import { shellRegistry } from "../../tools/agent_registry.mjs";

const notices = [];
const realLoad = Module._load;
Module._load = (id, ...args) => id === "obsidian" ? {
  addIcon() {},
  Notice: class { constructor(message) { notices.push(message); } },
  ItemView: class { constructor(leaf) { this.leaf = leaf; } },
  PluginSettingTab: class {},
} : id === "electron" ? {} : realLoad(id, ...args);

const real = JSON.parse(fs.readFileSync(path.join(ROOT, "atlas/agents.json")));
const fake = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/js/helpers/fake-agent.json")));
const load = name => loadSrc(name, [fake]);
const UUID = "01234567-89AB-cdef-0123-456789abcdef";
const ID = "fk_ab12cd34";
const mailContract = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/fixtures/mail-contract-vectors.json"), "utf8"));

test("the plugin payload contains the production mail registry and launcher modules", () => {
  const { files } = payload();
  assert.deepEqual(JSON.parse(files["atlas/agents.json"]), real);
  const extraction = Object.keys(files);
  assert.ok(extraction.indexOf("atlas/agents.json") < extraction.indexOf("atlas/agent_mail.py"));
  for (const { id } of real.filter(row => row.launch?.modes.length)) {
    assert.equal(files[`scripts/agent-${id}.zsh`],
                 fs.readFileSync(path.join(ROOT, `obsidian-plugin/scripts/agent-${id}.zsh`), "utf8"));
  }
  assert.deepEqual(real.map(row => row.id), ["claude", "codex", "opencode", "antigravity"]);
  assert.match(files["scripts/agent-opencode.zsh"], /atlas\.opencode_tabs/);
  assert.equal(JSON.parse(files["opencode-tab/package.json"]).exports["./tui"], "./tui.mjs");
});

const mailHead = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/fixtures/mail-head-vectors.json"), "utf8"));
for (const registry of ["bundled", "missing", "legacy", "empty array", "empty object"]) {
  test(`the extracted mail MCP server runs with a ${registry} registry`, t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-bundled-mail-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const { files } = payload();
    fs.writeFileSync(path.join(tmp, "agent_mail.py"), files["atlas/agent_mail.py"]);
    if (registry === "bundled") fs.writeFileSync(path.join(tmp, "agents.json"), files["atlas/agents.json"]);
    if (registry === "legacy") {
      const rows = real.map(({ id, idPattern, mailPrefix }) => ({ id, idPattern, mailPrefix }));
      fs.writeFileSync(path.join(tmp, "agents.json"), JSON.stringify(rows));
    }
    if (registry.startsWith("empty")) {
      fs.writeFileSync(path.join(tmp, "agents.json"), registry === "empty array" ? "[]" : "{}");
    }
    const id = "ses_" + "aB".repeat(13);
    const mailbox = "atlas-o-ses_" + "ab".repeat(13);
    const root = path.join(tmp, "mail");
    fs.mkdirSync(path.join(root, ".atlas-tabs"), { recursive: true });
    const env = { ...process.env, HOME: tmp, AGENT_MAIL_HOME: root };
    const replay = spawnSync("/usr/bin/python3", ["-I", "-S", "-c",
      "import json, runpy, sys; mailbox = runpy.run_path(sys.argv[1])['_tab_mailbox']; "
      + "print(json.dumps([mailbox(row['agent'], row['id']) for row in json.load(sys.stdin)]))",
      path.join(tmp, "agent_mail.py")], { cwd: root, encoding: "utf8", env, input: JSON.stringify(mailHead) });
    assert.equal(replay.status, 0, replay.stderr);
    assert.deepEqual(JSON.parse(replay.stdout), mailHead.map(row => row.mailbox));
    assert.equal(replay.stderr, registry === "bundled" ? "" : "Agent Mail: using built-in mail registry\n");
    fs.writeFileSync(path.join(root, ".atlas-tabs", "00000000-0000-4000-8000-000000000001.json"),
      JSON.stringify([{ agent: "opencode", id, mailbox, title: "Standalone" }]));
    const requests = [{ id: 1, method: "tools/list" }, { id: 2, method: "tools/call",
      params: { name: "mail_send", arguments: { to_title: "Standalone", as: "fixture", text: "Bundled" } } }];
    const child = spawnSync("/usr/bin/python3", ["-I", "-S", path.join(tmp, "agent_mail.py")], {
      cwd: root, encoding: "utf8", env,
      input: requests.map(req => JSON.stringify(req) + "\n").join(""),
    });
    assert.equal(child.status, 0, child.stderr);
    if (registry === "bundled") assert.equal(child.stderr, "");
    else assert.match(child.stderr, /^Agent Mail: using built-in mail registry\b[^\n]*\n$/);
    const result = child.stdout.trim().split("\n").map(line => JSON.parse(line).result);
    assert.deepEqual(result[0].tools[0].inputSchema.properties.to_agent.enum, ["claude", "codex", "opencode"]);
    assert.equal(result[1].isError, undefined);
    assert.match(result[1].content[0].text, new RegExp(`^Sent to ${mailbox} at `));
    assert.equal(fs.readdirSync(path.join(root, mailbox, "inbox")).length, 1);
  });
}

test("mail registry rejects duplicate prefixes and incomplete or invalid declarations", () => {
  for (const { fields, error } of mailContract.invalid) {
    assert.throws(() => loadSrc("agent-registry", [{ ...mailContract.invalidRow, ...fields }]), new RegExp(error));
  }
});

test("mail contract vectors encode addresses, identify tab mailboxes and publish only valid routes", () => {
  const rows = mailContract.valid.map(({ row }) => row);
  const { mailboxFor, isTabMailbox } = loadSrc("agent-registry", rows);
  const { tabRoutes } = loadSrc("mail-routes", rows);
  for (const { row, vectors } of mailContract.valid) {
    for (const { id, mailbox, name = mailbox, isTabMailbox: tab } of vectors) {
      assert.equal(mailboxFor(row.id, id), mailbox, id);
      assert.equal(isTabMailbox(name), tab, name);
      assert.deepEqual([...tabRoutes([{ agent: row.id, session_id: id, ancestors: [10] }],
        [{ pid: 10, title: "Fixture" }]).values()], mailbox ? [{ mailbox, title: "Fixture", id, agent: row.id }] : []);
    }
  }
});

test("mail hooks match the adapter delivery mode", () => {
  const registration = mode => {
    const { registerAgentAdapter } = loadSrc("agent-registry", [{ ...fake, launch: real[0].launch, mailDelivery: mode,
      ...(mode === "none" ? {} : { mailPrefix: "f", mailCodec: "lower" }) }]);
    return adapter => registerAgentAdapter("fake", adapter);
  };
  const assertInvalid = (register, adapter) => assert.throws(() => register(adapter), /Invalid terminal adapter/);
  const mailLaunch = () => [];
  const terminal = registration("terminal");
  assertInvalid(terminal, {});
  terminal({ mailLaunch });
  const service = registration("service");
  for (const adapter of [{}, { mailService: true }, { mailService: "" }, { mailService: " " }]) {
    assertInvalid(service, adapter);
  }
  service({ mailService: "/fixture" });
  const none = registration("none");
  for (const adapter of [{ mailLaunch }, { mailLimit: () => null }, { mailService: "/fixture" }]) {
    assertInvalid(none, adapter);
  }
  none({});
});

test("the fixture harness opts in to terminal mail through its registry and adapter", () => {
  const terminal = { ...fake, launch: real[0].launch, mailPrefix: "f", mailCodec: "lower", mailDelivery: "terminal" };
  const extra = { fake: `require("../agent-registry").registerAgentAdapter("fake", {
    mailLaunch: ({ env }) => ["--fixture-mail", env.AGENT_MAIL_NAME, env.AGENT_MAIL_HOME],
  });` };
  const { mailLaunchWords } = loadSrc("mail-launch", [terminal], extra);
  const { tabRoutes } = loadSrc("mail-routes", [terminal], extra);
  const sessions = [{ agent: "fake", session_id: ID, ancestors: [10], pid: 11 }];
  const tabs = [{ pid: 10, title: "Fixture" }];
  assert.deepEqual(mailLaunchWords("fake", { root: "/isolated/mail" }), ["--fixture-mail", "fake", "/isolated/mail"]);
  assert.deepEqual([...tabRoutes(sessions, tabs).values()], [{ mailbox: `atlas-f-${ID}`, title: "Fixture",
    id: ID, agent: "fake", pid: 11 }]);
  assert.equal(load("mail-routes").tabRoutes(sessions, tabs).size, 0);
  const mailLess = { ...fake, launch: real[0].launch };
  const mailLessAdapter = { fake: 'require("../agent-registry").registerAgentAdapter("fake", {});' };
  assert.deepEqual(loadSrc("mail-launch", [mailLess], mailLessAdapter).mailLaunchWords("fake", { root: "/isolated/mail" }), []);
});

test("Python, the plugin and generated zsh agree on every session ID grammar", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-registry-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const rows = [...real, fake];
  const registry = path.join(tmp, "agents.json");
  const generated = path.join(tmp, "agent-kinds.zsh");
  const lib = path.join(tmp, "agent-sessions-lib.zsh");
  fs.writeFileSync(registry, JSON.stringify(rows));
  fs.writeFileSync(generated, shellRegistry(rows));
  fs.copyFileSync(path.join(ROOT, "obsidian-plugin/scripts/agent-sessions-lib.zsh"), lib);
  assert.equal(fs.readFileSync(path.join(ROOT, "obsidian-plugin/scripts/agent-kinds.zsh"), "utf8"),
               payload().files["scripts/agent-kinds.zsh"]);
  const { agentKinds, idPattern, getAgent, validId } = load("agent-registry");
  assert.deepEqual(agentKinds, rows.map(row => row.id));
  const ids = [UUID, UUID.toLowerCase(), UUID + "\n", "-".repeat(36), ID, ID.toUpperCase(), ID + "-", "ses_" + "Ab01".repeat(6) + "x2", "ses_short", ""];
  const python = execFileSync("/usr/bin/python3", ["-c", [
    "import json, sys",
    "from pathlib import Path",
    "from atlas.agents import _load",
    "_, patterns = _load(Path(sys.argv[1]))",
    "print(json.dumps({k: [p.pattern, [p.fullmatch(s) is not None for s in sys.argv[2:]]]",
    "                  for k, p in patterns.items()}))",
  ].join("\n"), registry, ...ids], { cwd: ROOT, encoding: "utf8" });
  const checked = JSON.parse(python);
  for (const row of rows) {
    const { id } = row;
    const args = ["-uc", [
      'source "$1"; load_agent_patterns || exit 1; shift',
      'kind="$1"; shift',
      'for sid in "$@"; do if valid_id "$kind" "$sid"; then print yes; else print no; fi; done',
    ].join("\n"), "grammar", lib, id, ...ids];
    const valid = execFileSync("/bin/zsh", args, { encoding: "utf8" }).trim().split("\n");
    assert.equal(checked[id][0], idPattern(id));
    assert.deepEqual(checked[id][1], ids.map(sid => validId(id, sid)));
    assert.deepEqual(checked[id][1], valid.map(value => value === "yes"));
  }
  assert.equal(getAgent("fake").short, "Fake");
  assert.equal(validId("fake", ID), true);
  assert.equal(validId("fake", UUID), false);
  assert.equal(validId("claude", ID), false);
  assert.equal(validId("codex", UUID), true);
  assert.equal(validId("codex", UUID + "\n"), false);
  assert.throws(() => validId("unknown", UUID), /Unknown agent/);
  const { seenFromPage } = load("unread");
  assert.deepEqual(seenFromPage([ID, UUID], new Map([[ID, "fake"], [UUID, "fake"]])), [ID]);
});

test("a registered fake appears in settings without inheriting terminal dispatch", async () => {
  const { AtlasSettingTab } = load("settings");
  const plugin = {
    t: key => key, settings: {}, dataDir: () => "/tmp", readServerConfig: () => ({}),
    agentEnabled: () => true,
    shellInfo: {CLAUDE_CONFIG_DIR: "/tmp/fake-claude", CODEX_HOME: "/tmp/fake-codex"},
  };
  const settings = new AtlasSettingTab({}, plugin);
  const definitions = settings.getSettingDefinitions();
  const group = definitions.find(def => def.heading === "settings.agentsHeading");
  assert.deepEqual(group.items.find(item => item.name === fake.label)?.name, fake.label);
  const { AgentMethods, parseLaunch, agentArgs } = load("agents");
  for (const words of [`fake resume ${ID}`, `fake --resume ${ID}`]) {
    assert.throws(() => parseLaunch("cd /tmp && " + words), /fake does not support terminal tabs/);
  }
  assert.equal(parseLaunch(`cd /tmp && claude --resume ${ID}`), null);
  assert.throws(() => agentArgs("/script", "fake", "fake-tab"), /fake does not support terminal tabs/);
  const { TerminalMethods } = load("terminal");
  const noTab = () => assert.fail("an unsupported agent tried to open a tab");
  const host = Object.assign(Object.create(TerminalMethods.prototype), { openAgent: noTab, t: (key, vars) => vars.error });
  await host.openCommandInTerminal(`cd /tmp && fake resume ${ID}`, "/tmp", "Fake");
  assert.match(notices.at(-1), /fake does not support terminal tabs/);

  const ribbons = [];
  const installed = {
    t: key => key, addRibbonIcon: icon => ribbons.push(icon), addCommand() {}, refreshAgentButtons() {},
  };
  const palette = [];
  installed.addCommand = cmd => palette.push(cmd.id);
  AgentMethods.prototype.addAgentButtons.call(installed);
  assert.deepEqual(ribbons, ["atlas-claude", "atlas-codex", "atlas-opencode", "atlas-antigravity"]);
  assert.deepEqual(palette, ["open-claude-code-terminal", "open-codex-terminal", "new-opencode-session", "new-antigravity-session"]);
});

test("quit waits for the debounced Obsidian layout write when Atlas tabs exist", async () => {
  const { RestoreMethods } = load("restore");
  const { AGENT_VIEW_TYPE } = load("constants");
  const host = new RestoreMethods();
  let tabs = [], calls = 0, finish, saved = false;
  const write = new Promise(resolve => { finish = resolve; });
  const request = () => { calls++; return request; };
  request.run = () => write;
  host.app = { workspace: { getLeavesOfType: type => type === AGENT_VIEW_TYPE ? tabs : [], requestSaveLayout: request } };
  const queue = [];
  const tasks = { add: fn => queue.push(fn()) };
  host.saveAtlasLayoutOnQuit(tasks);
  assert.deepEqual(queue, []);
  tabs = [{}];
  host.saveAtlasLayoutOnQuit(tasks);
  assert.equal(calls, 1);
  assert.equal(queue.length, 1);
  const completion = queue[0].then(() => { saved = true; });
  await Promise.resolve();
  assert.equal(saved, false);
  finish();
  await completion;
  assert.equal(saved, true);
});

test("restore, held tabs and startup refuse fake without rewriting its kind", async t => {
  const errors = t.mock.method(console, "error", () => {});
  const { RestoreMethods } = load("restore");
  const openSessions = [{ agent: "fake", session_id: ID }, { session_id: UUID }];
  const host = Object.assign(Object.create(RestoreMethods.prototype), {
    settings: { openSessions },
    tabForSession: async () => true,
    heldForSession: () => false,
    saveData: async () => {},
  });
  host.initRestore();
  assert.deepEqual(host.restorable, [{ ...openSessions[1], agent: "claude" }]);
  assert.equal(openSessions[1].agent, undefined);
  await host.trackOpenSessions([openSessions[0], { agent: "claude", session_id: UUID }]);
  assert.deepEqual(host.settings.openSessions.map(row => [row.agent, row.session_id]), [["claude", UUID]]);
  const { HeldMethods, registry } = load("held");
  setGlobal("window", { addEventListener() {} });
  try {
    registry().set("fake-tab", { held: true, pty: { pid: 12 }, state: { kind: "fake" } });
    const workspace = { iterateAllLeaves() {} };
    assert.deepEqual(HeldMethods.prototype.heldTabs.call({ app: { workspace } }), []);
    assert.equal(registry().get("fake-tab").state.kind, "fake");
    const leaf = { isDeferred: true, loadIfDeferred() {}, getViewState: () => ({
      type: load("constants").AGENT_VIEW_TYPE, state: { kind: "fake", instance: "fake-tab" },
    }) };
    assert.deepEqual(load("startup").deferredAgentLeaves({ iterateAllLeaves: visit => visit(leaf) }), []);
    assert.equal(leaf.getViewState().state.kind, "fake");
    const View = load("term-view").AgentTerminalView;
    const view = new View({}, {});
    view.start = () => assert.fail("an unsupported agent started a PTY");
    await view.setState({ kind: "fake", command: "fake" });
    assert.notEqual(view.getIcon(), "atlas-claude");
    assert.notEqual(view.getIcon(), "atlas-codex");
    assert.ok(errors.mock.calls.length >= 4);
  } finally {
    setGlobal("window", undefined);
  }
});

test("input and dialog entry points refuse a verified fake session", async () => {
  const { InputMethods } = load("input");
  const responses = [];
  const plugin = Object.assign(Object.create(InputMethods.prototype), {
    t: key => key,
    terminalTabs: async () => [{ pid: 22, leaf: {} }],
    isDescendant: () => true,
    readAgentState: () => ({ agent: "fake", sessionIds: [ID], status: "waiting" }),
    answerPage: (target, response) => responses.push(response),
    checkImages: () => [],
    ptyInput: () => assert.fail("an unsupported agent reached PTY input"),
  });
  const request = { ptyPid: 22, claudePid: 33, sessionId: ID, text: "hello", option: 1 };
  for (const method of ["sendText", "readDialog", "answerDialog", "previewOption", "interrupt"]) {
    assert.match((await plugin.checkTarget(request)).error, /fake does not support terminal tabs/);
    await plugin[method]({}, request);
    assert.match(responses.at(-1).reason, /fake does not support terminal tabs/);
  }
  assert.equal(await plugin.typeNudge(request, () => true), false);
});

test("the page keeps legacy all, displays fake labels and rejects native fallbacks", async () => {
  const storage = { "atlas.agents": JSON.stringify({
    search: ["codex", "claude"],
    active: { selected: ["claude", "codex"] },
    stats: { selected: ["fake"] },
  }) };
  const page = loadPage(undefined, { agents: [...real, fake], storage });
  assert.deepEqual(Array.from(page.AtlasLogic.AGENTS), ["claude", "codex", "opencode", "antigravity", "fake"]);
  assert.equal(page.agentQuery("search"), "");
  assert.equal(page.agentQuery("active"), "claude,codex");
  assert.equal(JSON.stringify(page.AtlasLogic.storedAgentSelection(["claude", "codex"])),
               JSON.stringify({ selected: ["claude", "codex"] }));
  assert.equal(page.AtlasLogic.storedAgentSelection(page.AtlasLogic.AGENTS), null);
  assert.equal(page.agentQuery("stats"), "fake");
  assert.equal(page.agentPassesView("search", { agent: "unknown" }), false);
  assert.equal(page.agentPassesView("search", { agent: "fake" }), true);
  assert.equal(page.agentName("fake"), fake.label);
  assert.equal(page.agentShort({ agent: "fake" }), fake.short);
  await assert.rejects(page.ensureCommands("fake"), /fake does not support command catalog/);
  assert.throws(() => page.argChoices("/model", "fake"), /fake does not support command arguments/);
  const fakeCard = { agent: "fake", session_id: ID, status: "idle" };
  assert.doesNotThrow(() => page.activeCard(fakeCard));
  assert.equal(page.AtlasLogic.liveEligible(fakeCard, "reply"), false);
});

test("OpenCode supports cross-agent resume and validates its native launch command", () => {
  const page = loadPage();
  page.setCatalogAvailability({ opencode_available: true });
  const sid = "ses_" + "ab".repeat(13);
  assert.equal(page.AtlasLogic.getAgent("opencode").mailPrefix, "o");
  assert.equal(page.agentPassesView("search", { agent: "opencode" }), true);
  assert.equal(page.agentPassesView("active", { agent: "opencode" }), true);
  assert.equal(page.ResumeWith.choices("claude", { opencode: true }, true).some(r => r.agent === "opencode" && r.enabled), true);
  assert.equal(page.AtlasLogic.newSessionAgents({ opencode: true }).includes("opencode"), true);
  const { parseLaunch } = load("agents");
  assert.equal(parseLaunch(`cd /tmp && opencode /tmp --session ${sid}`).sessionId, sid);
  assert.throws(() => parseLaunch(`cd /tmp && opencode /wrong --session ${sid}`), /Invalid OpenCode/);
  for (const [lang, label] of [["en", "Archive"], ["ru", "Архивировать"]]) {
    page.I18N.setLang(lang);
    assert.equal(page.i18n("opencode.archive"), label);
    assert.equal(page.agentBadge({ agent: "opencode" }).textContent, "OpenCode");
  }
});

test("a newer agent row leaves the Active list and catalog rendering usable", () => {
  const page = loadPage();
  const unknown = { agent: "newer-agent", session_id: ID, status: "idle" };
  const legacy = { agent: "", session_id: UUID, status: "idle" };
  assert.equal(page.AtlasLogic.agentOf(legacy), "");
  assert.equal(page.agentShort(legacy), page.i18n("agent.unknown"));
  assert.equal(page.agentPassesView("active", legacy), false);
  assert.equal(page.agentName("newer-agent"), page.i18n("agent.unknown"));
  assert.equal(page.agentShort(unknown), page.i18n("agent.unknown"));
  assert.doesNotThrow(() => page.agentBadge(unknown));
  assert.doesNotThrow(() => page.activeCard(unknown));
  assert.equal(page.agentPassesView("active", unknown), false);
  assert.equal(page.AtlasLogic.liveEligible(unknown, "reply"), false);
});

test("a list response after initial facets reveals OpenCode to Search and Statistics", async () => {
  const page = loadPage();
  assert.equal(page.agentPassesView("search", { agent: "opencode" }), false);
  assert.equal(page.agentPassesView("stats", { agent: "opencode" }), false);
  page.api = async () => ({ count: 0, shown: 0, plan: [], opencode_available: true });
  await page.loadList();
  assert.equal(page.agentPassesView("search", { agent: "opencode" }), true);
  assert.equal(page.agentPassesView("stats", { agent: "opencode" }), true);
});

test("OpenCode first input waits for the real composer, including the model footer", () => {
  const { openCodePromptReady } = load("opencode-tab");
  const composer = ["  ┃  Ask anything…", "  ┃  ", "  ┃  Build · Fixture model", "  ╹▀▀▀▀▀"];
  assert.equal(openCodePromptReady(composer), true);
  assert.equal(openCodePromptReady(composer.slice(0, 2).concat(composer[3])), false);
  assert.equal(openCodePromptReady(["What's new in 2.3.2", ...composer]), false);
});

test("the fixture can register a terminal adapter and read server capabilities", () => {
  const terminal = { ...fake, launch: { modes: ["resume"], command: ["fake"], preassignedId: false,
    prompt: "argv", reserved: {} } };
  const adapters = { fake: `import { registerAgentAdapter } from "../agent-registry";
    registerAgentAdapter("fake", {
      icon: "terminal", paletteId: "fake-fixture",
      parse: (args, start) => args[0] === "resume" && args[1] === "${ID}" && args.length === 2
        ? start("resume", "${ID}") : null,
    });` };
  const fromFixture = name => loadSrc(name, [terminal], adapters);
  const { getAgentAdapter, registerAgentAdapter } = fromFixture("agent-registry");
  assert.equal(getAgentAdapter("fake"), undefined);
  assert.throws(() => registerAgentAdapter("fake", { parse: true }), /Invalid terminal adapter/);
  assert.throws(() => registerAgentAdapter("fake", { legacyModes: "inline" }), /Invalid terminal adapter/);
  assert.throws(() => registerAgentAdapter("fake", { verifyBeforeInput: "true" }), /Invalid terminal adapter/);
  const { parseLaunch } = fromFixture("agents");
  assert.equal(parseLaunch(`cd /tmp && fake resume ${ID}`).agent, "fake");
  assert.equal(parseLaunch(`cd /tmp && fake fork ${ID}`), null);
  const capabilities = { commands: "terminal", fork: false };
  const page = loadPage(undefined, { agents: [...real, { ...fake, capabilities }] });
  assert.deepEqual(page.AtlasLogic.getAgent("fake").capabilities, capabilities);
  const parserless = { fake: `import { registerAgentAdapter } from "../agent-registry";
    registerAgentAdapter("fake", {});` };
  const { parseManagedLaunch } = loadSrc("launch-request", [terminal], parserless);
  const intent = { agent: "fake", mode: "resume", cwd: "/tmp", sessionId: ID };
  assert.deepEqual(parseManagedLaunch(intent), intent);
  assert.throws(() => parseManagedLaunch(`cd /tmp && fake resume ${ID}`), /Invalid legacy launch/);
});

test("terminal registration fails when an adapter module is missing", () => {
  const terminal = { ...fake, launch: real[0].launch };
  assert.throws(() => loadSrc("launch-request", [terminal]), /Missing terminal adapter module for agent fake/);
});

test("an unbranded adapter gets a generic icon and its label in both locales", () => {
  const terminal = { ...fake, launch: real[0].launch };
  const adapters = { fake: `import { registerAgentAdapter } from "../agent-registry";
    registerAgentAdapter("fake", {});` };
  const fromFixture = name => loadSrc(name, [terminal], adapters);
  const { terminalAgent } = fromFixture("launch-request");
  const { translate } = fromFixture("i18n");
  assert.equal(terminalAgent("fake").icon, "terminal");
  assert.equal(terminalAgent("fake").paletteId, "new-fake-session");
  for (const lang of ["en", "ru"]) {
    for (const key of ["agent.fake", "agent.fake.command", "settings.agent.fake"]) {
      assert.equal(translate(lang, key), fake.label);
    }
    assert.match(translate(lang, "group.editor.new", { agent: fake.label }), /Fake/);
  }
});

test("the AI pickers omit registry backends without a runner", () => {
  const terminal = { ...fake, launch: real[0].launch };
  const backend = { ...fake, id: "fixture-backend", ai_backend: "fixture-cli" };
  const { aiDefinitions } = loadSrc("settings-server", [terminal, backend]);
  const plugin = { t: key => key, readServerConfig: () => ({}), writeServerConfig() {} };
  const tab = { plugin, bind: (key, type, get, set, options) => ({ key, type, ...options }) };
  const items = aiDefinitions(tab).items;
  const options = name => Object.keys(items.find(item => item.name === name).control.options);
  assert.deepEqual(options("ai.agent"), ["auto", "claude", "codex", "antigravity"]);
  assert.deepEqual(options("ai.manualAgent"), ["same", "claude", "codex", "antigravity"]);
});

test("screen and dialog capabilities agree between the server and plugin adapters", () => {
  const { getAgentAdapter } = load("agent-registry");
  load("launch-request");
  const pageRegistry = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/fixtures/active-page-registry.json")));
  for (const { id, capabilities } of pageRegistry) {
    const adapter = getAgentAdapter(id);
    if (capabilities.terminalAnswer) assert.ok(adapter.readDialog || adapter.previewDialog, id);
    if (capabilities.screenStatus) assert.ok(adapter.screenState && adapter.tabInfo, id);
    if (capabilities.liveSource === "tab") assert.ok(adapter.liveState, id);
  }
});

test("terminal adapter registration checks paired hooks and strings", () => {
  const terminal = { ...fake, launch: real[0].launch };
  const { registerAgentAdapter } = loadSrc("agent-registry", [terminal]);
  const fn = () => null;
  for (const partial of [{ revealResume: fn }, { awaitResume: fn }, { promptMarker: ">" }, { emptyPrompt: fn }, { screenCommand: fn },
    { commandOutput: fn }, { promptMarker: true, emptyPrompt: fn }, { closeMessage: 42 }]) {
    assert.throws(() => registerAgentAdapter("fake", partial), /Invalid terminal adapter/);
  }
});

test("an adapter without screen hooks does not schedule Claude's command output", async () => {
  const terminal = { ...fake, launch: real[0].launch };
  const adapters = { fake: `import { registerAgentAdapter } from "../agent-registry";
    registerAgentAdapter("fake", {});` };
  const { InputMethods } = loadSrc("input", [terminal], adapters);
  const writes = [], replies = [], timers = [];
  const prev = globalThis.window;
  globalThis.window = { setTimeout: fn => timers.push(fn) };
  try {
    const host = Object.assign(new InputMethods(), {
      t: key => key, checkImages: () => [], answerPage: (_target, reply) => replies.push(reply),
      checkTarget: async () => ({ tab: { leaf: { view: {} } }, state: { agent: "fake", status: "idle" } }),
      ptyInput: async () => ({ write: part => writes.push(part) }),
      screenLines: () => assert.fail("Claude screen parser was called for the fake adapter"),
    });
    await host.sendText({}, { text: "/status" });
    assert.equal(timers.length, 1);
    timers[0]();
    assert.deepEqual(writes, ["/status", "\r"]);
    assert.deepEqual(replies.map(r => [r.type, r.ok]), [["sent", true]]);
  } finally {
    globalThis.window = prev;
  }
});

test("a fixture adapter gets a settings page through normal registration with only its supported fields", () => {
  const extra = { [fake.id]: `const {registerAgentAdapter}=require("../agent-registry");
    registerAgentAdapter("${fake.id}", { settings:{fields:["bin"]} });` };
  const row = {...fake, launch:{modes:["new"],preassignedId:false,prompt:"argv",command:[fake.id]}};
  Module._load = (id, ...args) => id==="obsidian" ? {PluginSettingTab:class{ constructor(app){this.app=app;} }}
    : id==="electron" ? {} : realLoad(id, ...args);
  let tab;
  try {
    const {AtlasSettingTab} = loadSrc("settings", [row], extra);
    const plugin = {settings:{}, t:key=>key, readServerConfig:()=>({}), agentEnabled:()=>false,
      shellInfo:{CLAUDE_CONFIG_DIR:"/tmp/fake-claude",CODEX_HOME:"/tmp/fake-codex"}};
    tab = new AtlasSettingTab({}, plugin);
  } finally { Module._load=realLoad; }
  const pages = tab.getSettingDefinitions().find(def=>def.heading==="settings.agentsHeading").items;
  const page = pages.find(def=>def.id==="agent-"+fake.id);
  assert.equal(page.name, fake.label);
  assert.deepEqual(page.items.filter(row=>row.visible?.()!==false).map(row=>row.name), ["agentSettings.enabled","agentSettings.status","agentSettings.command"]);
  assert.equal(page.status(),null);
});

test("terminal adapter registration rejects misspelled settings and incomplete integrations", () => {
  const row = { ...fake, launch: { modes: ["new"], command: ["fake"], preassignedId: false, prompt: "argv" } };
  const { registerAgentAdapter } = loadSrc("agent-registry", [row]);
  assert.throws(() => registerAgentAdapter("fake", { settings: { fields: ["hom"] } }), /Invalid settings adapter.*fake/);
  const item = { id: "fake-hook", file: "settings.json", agent: "fake" };
  for (const required of ["read", "create", "change", "removable"]) {
    const methods = Object.fromEntries(["read", "create", "change", "removable"]
      .filter(key => key !== required).map(key => [key, () => null]));
    assert.throws(() => registerAgentAdapter("fake", { settings: { integrations: [{ ...item, ...methods }] } }),
      /Invalid settings adapter.*fake/);
  }
  assert.doesNotThrow(() => registerAgentAdapter("fake", { settings: { fields: ["home"] } }));
});

test("Antigravity transfers use a native resume with only the session ID", () => {
  const { parseManagedLaunch, agentArgs } = load("launch-request");
  const launch = { agent: "antigravity", cwd: "/tmp", mode: "resume", sessionId: UUID };
  assert.deepEqual(parseManagedLaunch(launch), launch);
  assert.equal(agentArgs("/script", launch.agent, "test", launch).at(-1), "exec /script antigravity test resume " + UUID);
  assert.throws(() => parseManagedLaunch({ ...launch, prompt: "conversation" }));
  assert.throws(() => parseManagedLaunch({ ...launch, sessionId: "" }));
});

test("Antigravity card terminal follows a verified tab and disconnects on reassignment", async () => {
  const agent = "antigravity";
  const { mirrorTarget, mirrorBound } = load("launch-request").terminalAgent(agent);
  const sessionId = "01234567-89ab-cdef-0123-456789abcdef";
  const data = { sessionId, ptyPid: 20, claudePid: 21, agent };
  const leaf = {};
  leaf.view = { leaf, pty: { pid: 20 } };
  const tab = { leaf, pid: 20 };
  const info = { agent, sessionId, launchState: "verified", inline: true };
  const plugin = {
    terminalTabs: async () => [tab], tabInfo: () => info,
    isDescendant: (pid, parent) => pid === 21 && parent === 20,
    processName: () => "/fixture/agy --conversation " + sessionId,
  };
  assert.equal((await mirrorTarget(plugin, data)).tab, tab);
  assert.ok(mirrorBound(plugin, leaf.view, sessionId));
  for (const change of [{ ptyPid: 25 }, { claudePid: 23 }, { sessionId: "other" }]) {
    assert.ok(!(await mirrorTarget(plugin, { ...data, ...change })).tab);
  }
  for (const change of [{ agent: "codex" }, { sessionId: "other" }, { launchState: "allocated" }, { inline: false }]) {
    assert.ok(!mirrorBound({ ...plugin, tabInfo: () => ({ ...info, ...change }) }, leaf.view, sessionId));
  }
  plugin.processName = () => "/bin/zsh";
  assert.ok(!(await mirrorTarget(plugin, data)).tab);
});
