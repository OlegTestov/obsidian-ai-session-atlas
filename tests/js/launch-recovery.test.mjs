import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { loadSrc, ROOT } from "./helpers/load-src.mjs";
import { loadPage } from "./helpers/page.mjs";

const notices = [];
class Menu {
  items = new Map();
  addItem(setup) {
    let title;
    const item = { setTitle: value => { title = value; return item; }, setIcon: () => item,
      setDisabled: () => item, onClick: fn => this.items.set(title, fn) };
    setup(item);
  }
  showAtMouseEvent() {}
}
const load = Module._load;
Module._load = (id, ...args) => id === "obsidian" ? {
  Notice: class { constructor(message) { notices.push(message); } }, addIcon() {},
  ItemView: class {}, Menu,
} : id === "electron" ? {} : load(id, ...args);
const { AgentMethods } = loadSrc("agents");
const { NotifyMethods } = loadSrc("notify");
const { RestoreMethods } = loadSrc("restore");
const { AgentTerminalView } = loadSrc("term-view");
const { TerminalMethods } = loadSrc("terminal");
const { terminalAgent } = loadSrc("launch-request");
const { launchBinding, launchPlan, preparePty, spawnOptions, startPty, layoutState, verifiedTarget, warnHeldPrompt } = loadSrc("term-launch");
Module._load = load;

const SID = "11111111-2222-3333-4444-555555555555";
const NEXT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const ATTEMPT = "a".repeat(32);

test("default Claude and Codex tabs pin their launch folders through a settings edit and reload", t => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-tab-profile-"));
  global.window = { setInterval() {}, clearInterval() {}, clearTimeout() {} };
  t.after(() => { delete global.window; fs.rmSync(data, { recursive: true, force: true }); });
  t.mock.method(childProcess, "spawn", () => {
    const child = new EventEmitter();
    child.stdin = child.stdout = child.stderr = new EventEmitter();
    return child;
  });
  for (const [kind, variable] of [["claude", "CLAUDE_CONFIG_DIR"], ["codex", "CODEX_HOME"]]) {
    const original = process.env[variable];
    delete process.env[variable];
    try {
      const plugin = { dataDir: () => data, lang: () => "en", settings: {} };
      const view = { plugin, state: { kind, instance: kind + "-fixture" } };
      const term = { write(text, done) { done?.(); }, resize(cols, rows) { Object.assign(this, { cols, rows }); },
        cols: 80, rows: 24 };
      const plan = { script: "/stub/agent-resume-terminal.zsh", cwd: data, attempt: ATTEMPT };
      const pty = startPty(view, plan, term, {});
      assert.equal(pty.agentHome, path.join(os.homedir(), "." + kind));
      assert.deepEqual(pty.agentProfileEnv, {});
      pty.resize = () => {};
      const home = path.join(data, kind);
      plugin.settings.agentSettings = { [kind]: { home } };
      const screen = { cols: 132, rows: 40, text: "" };
      assert.equal(startPty(view, { held: { pty, screen, pending: "" } }, term, {}), pty);
      assert.deepEqual([term.cols, term.rows], [132, 40]);
      assert.equal(pty.agentHome, path.join(os.homedir(), "." + kind));
      const next = startPty(view, { ...plan, resolved: { launchHome: home } }, term, {});
      assert.equal(next.agentHome, home);
      assert.deepEqual(next.agentProfileEnv, { [variable]: home });
    } finally {
      if (original !== undefined) process.env[variable] = original;
    }
  }
});

for (const kind of ["claude", "codex"]) {
  test(`openAgent acknowledges an allocated ${kind} PTY`, { timeout: 2000 }, async () => {
    const leaf = { async setViewState({ state }) {
      const pty = {};
      this.view = { plugin, state, pty };
      preparePty(this.view, pty, { attempt: ATTEMPT, startedAt: Date.now(), seed: { mode: "resume", sessionId: SID } });
    } };
    const plugin = Object.assign(new AgentMethods(), {
      registryFile: "/dev/null", placeOutsideGroup() {},
      agentScriptPath: () => path.join(ROOT, "obsidian-plugin/scripts/agent-resume-terminal.zsh"),
      app: { workspace: { getLeaf: () => leaf, revealLeaf() {} } },
    });
    const opened = [];
    assert.equal(await plugin.openAgent(kind, { cwd: "/fixture/work", onOpened: id => opened.push(id) }), true);
    assert.deepEqual(opened, [leaf.view.state.instance]);
    assert.equal(launchBinding(leaf.view).status, "allocated");
  });
}

test("reclaimed 2.23.3 PTYs wait for the login shell before pinning their folder", async t => {
  const held = new Map();
  global.window = { __sessionAtlasPtys: held, clearTimeout() {} };
  t.after(() => delete global.window);
  for (const [kind, variable] of [["claude", "CLAUDE_CONFIG_DIR"], ["codex", "CODEX_HOME"]]) {
    const state = { kind, instance: kind + "-legacy" };
    const pty = { resize() {} };
    held.set(state.instance, { pty, state });
    const home = path.join(os.tmpdir(), "shell-profile-" + kind);
    let finishProbe;
    const probe = new Promise(resolve => { finishProbe = resolve; });
    const plugin = { settings: {}, async shellProbe() { return this.shellInfo = await probe; } };
    const view = new AgentTerminalView({}, plugin);
    view.leaf = {};
    view.start = plan => startPty(view, plan, { cols: 80, rows: 24 });
    const restored = view.setState(state);
    assert.equal(pty.agentHome, undefined);
    finishProbe({ [variable]: home });
    await restored;
    assert.equal(view.pty, pty);
    assert.equal(pty.agentHome, home);
    assert.deepEqual(pty.agentProfileEnv, { [variable]: home });
  }
});

test("closing a 2.23.3 tab during the login-shell probe leaves its PTY offered back", async t => {
  const { offerHeld } = loadSrc("held");
  const state = { kind: "claude", instance: "claude-legacy" };
  const pty = { kill: t.mock.fn() };
  const held = { pty, state, held: true, timer: 1 };
  const registry = new Map([[state.instance, held]]);
  global.window = { __sessionAtlasPtys: registry, clearTimeout() {}, setTimeout: () => 2 };
  t.after(() => delete global.window);
  let finishProbe;
  const probe = new Promise(resolve => { finishProbe = resolve; });
  const shellProbe = t.mock.fn(() => probe);
  const view = new AgentTerminalView({}, { shellProbe });
  view.leaf = {};
  view.start = t.mock.fn(() => {
    view.pty = pty;
    registry.set(state.instance, { pty, state, held: false });
  });

  const restored = view.setState(state);
  assert.equal(shellProbe.mock.callCount(), 1);
  await view.onClose();
  finishProbe({});
  await restored;

  assert.equal(view.pty, null);
  assert.equal(view.start.mock.callCount(), 0);
  assert.equal(pty.kill.mock.callCount(), 0);
  assert.equal(registry.get(state.instance), held);
  assert.deepEqual(offerHeld({ iterateAllLeaves() {} }), [{ key: state.instance, pty, state }]);
});

test("held PTYs with a pinned folder adopt without waiting for the login-shell probe", async t => {
  const state = { kind: "claude", instance: "claude-pinned" };
  const pty = { agentHome: "/fixture/claude", resize() {} };
  global.window = { __sessionAtlasPtys: new Map([[state.instance, { pty, state, held: true }]]), clearTimeout() {} };
  t.after(() => delete global.window);
  let finishProbe;
  const probe = new Promise(resolve => { finishProbe = resolve; });
  const view = new AgentTerminalView({}, { shellProbe: () => probe });
  view.leaf = {};
  view.start = plan => startPty(view, plan, { cols: 80, rows: 24 });

  const restored = view.setState(state);
  try {
    assert.equal(view.pty, pty);
  } finally {
    finishProbe({});
    await restored;
  }
});

test("a recent held OpenCode PTY from 2.23.3 warns once without resending the first prompt", async t => {
  const { heldTab: state } = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/fixtures/launcher/layout-2.23.3.json")));
  const pty = { exited: false, openCodeLaunchAt: Date.now(), write: () => assert.fail("prompt was resent") };
  const held = { pty, state };
  global.window = { __sessionAtlasPtys: new Map([[state.instance, held]]) };
  t.after(() => delete global.window);
  const view = { plugin: { t: key => key }, state };
  const count = notices.length;
  view.start = plan => {
    assert.equal(plan.held, held);
    warnHeldPrompt(view, pty, plan);
  };
  await terminalAgent("opencode").launch(view, launchPlan(view, state));
  assert.equal(pty.firstPromptStatus, "uncertain");
  warnHeldPrompt(view, pty);
  assert.deepEqual(notices.slice(count), ["terminal.promptUncertain"]);
});

test("two 2.23.3 layout entries adopt their same held PTYs across two loads", async t => {
  const { savedTab, heldTab } = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/fixtures/launcher/layout-2.23.3.json")));
  const { holdForReclaim, registry } = loadSrc("held");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  global.window = { __sessionAtlasPtys: new Map(), setTimeout, clearTimeout };
  t.after(() => delete global.window);
  const started = [savedTab.state, heldTab].map((state, index) => ({
    state, pty: { pid: 100 + index, onData() {}, onExit() {}, recent: () => "", resize() {},
      kill() { assert.fail("a reclaimed process was killed"); } },
  }));
  for (let reload = 0; reload < 2; reload++) {
    for (const { state, pty } of started) holdForReclaim(state.instance, pty, state);
    for (const entry of started) {
      const { state, pty } = entry;
      const view = { plugin: {}, state };
      const plan = launchPlan(view, state);
      const start = request => startPty(view, request, { write() {}, cols: 80, rows: 24 });
      view.start = start;
      const adapter = terminalAgent(state.kind);
      if (adapter.launch) await adapter.launch(view, plan);
      else start(plan);
      assert.equal(view.pty, pty);
      assert.equal(registry().get(state.instance).pty, pty);
      entry.state = layoutState(state);
    }
  }
});

function claudeTab(t, mode = "resume") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-launch-recovery-"));
  t.after(() => { delete global.window; fs.rmSync(root, { recursive: true, force: true }); });
  const state = { kind: "claude", instance: "claude-tab" };
  const pty = { pid: 123 };
  const leaf = { view: { pty, state } };
  const session = { agent: "claude", session_id: NEXT, pid: 456, ancestors: [123], title: "Resumed conversation" };
  const active = { nativeId: SID, sessions: [session] };
  const plugin = Object.assign(new NotifyMethods(), {
    registryFile: path.join(root, "resume.tsv"), settings: { openSessions: [] },
    fetchActive: async () => ({ sessions: active.sessions }), terminalTabs: async () => [{ leaf, pid: pty.pid }],
    readSessionState: pid => pid === session.pid ? { pid, kind: "interactive", sessionId: active.nativeId } : null,
    offerHeldTabs() {}, setWaitingCount() {}, async updateUnread() {}, heldForSession: () => null,
    saveData: async () => {}, trackOpenSessions: RestoreMethods.prototype.trackOpenSessions,
  });
  leaf.view.plugin = plugin;
  preparePty(leaf.view, pty, { attempt: ATTEMPT, startedAt: Date.now(), seed: { mode, sessionId: SID } });
  global.window = { __sessionAtlasPtys: new Map([[state.instance, { pty, state }]]) };
  const hook = (sid, when) => fs.writeFileSync(plugin.registryFile,
    ["claude", state.instance, sid, "/work", 1, ATTEMPT, "verified", when].join("\t") + "\n");
  return { active, hook, leaf, plugin, pty, root, session };
}

test("the fork binding and liveState use Claude's configured process files", async t => {
  const { hook, leaf, plugin, session, root } = claudeTab(t, "fork");
  const home = path.join(root, "custom-agent-data");
  const native = path.join(home, "sessions");
  fs.mkdirSync(native, { recursive: true });
  fs.writeFileSync(path.join(native, session.pid + ".json"), JSON.stringify({
    pid: session.pid, kind: "interactive", sessionId: session.session_id,
  }));
  plugin.settings.agentSettings = { claude: { home } };
  plugin.readSessionState = TerminalMethods.prototype.readSessionState;
  assert.equal(terminalAgent("claude").liveState(plugin, session.pid, leaf).sessionId, session.session_id);
  // A fork must already have verified a child before it can recover a later /resume switch.
  const child = "dddddddd-eeee-ffff-0000-111111111111";
  hook(child, 2);
  assert.equal(launchBinding(leaf.view).sessionId, child);
  await plugin.pollActive();
  assert.equal(launchBinding(leaf.view).sessionId, session.session_id);
});

test("the Active poll recovers a Claude switch when its hook write is lost", async t => {
  const { active, hook, leaf, plugin, session } = claudeTab(t);
  hook(SID, 1);
  assert.equal(launchBinding(leaf.view).sessionId, SID);

  await plugin.pollActive(); // a cached Active snapshot is insufficient.
  assert.equal(launchBinding(leaf.view).sessionId, SID);
  active.nativeId = NEXT;
  active.sessions = [{ ...session, session_id: SID, pid: 789 }, session];
  await plugin.pollActive();
  assert.equal(launchBinding(leaf.view).sessionId, SID); // two foreground candidates are ambiguous

  active.sessions = [session];
  await plugin.pollActive();
  assert.equal(launchBinding(leaf.view).sessionId, NEXT);
  assert.equal(verifiedTarget(leaf, "claude", SID), false);
  assert.equal((await plugin.tabForSession(session)).leaf, leaf);
  assert.deepEqual(plugin.settings.openSessions.map(row => row.session_id), [NEXT]);
  hook(SID, Date.now() / 1000 + 1);
  assert.equal(launchBinding(leaf.view).sessionId, SID); // a subsequent hook supersedes poll evidence
});

test("the Active poll keeps a Claude fork bound to the child when the process file reports the parent", async t => {
  const { active, hook, leaf, plugin, session } = claudeTab(t, "fork");
  hook(NEXT, 1);
  assert.equal(launchBinding(leaf.view).sessionId, NEXT);

  active.sessions = [{ ...session, session_id: SID }];
  await plugin.pollActive();
  assert.equal(launchBinding(leaf.view).sessionId, NEXT);

  active.nativeId = "99999999-2222-3333-4444-555555555555";
  active.sessions = [{ ...session, session_id: active.nativeId }];
  await plugin.pollActive();
  assert.equal(launchBinding(leaf.view).sessionId, active.nativeId);
});

test("the Active poll cannot verify an allocated Claude fork", async t => {
  const { active, leaf, plugin } = claudeTab(t, "fork");
  active.nativeId = NEXT;
  assert.equal(launchBinding(leaf.view).status, "allocated");
  await plugin.pollActive();
  assert.equal(launchBinding(leaf.view).status, "allocated");
  assert.equal(launchBinding(leaf.view).sessionId, null);
});

test("a Claude exit marker expires recovered Active evidence", async t => {
  const { active, hook, leaf, plugin, pty, root } = claudeTab(t);
  hook(SID, 1);
  active.nativeId = NEXT;
  await plugin.pollActive();
  assert.equal(launchBinding(leaf.view).sessionId, NEXT);

  fs.writeFileSync(path.join(root, `${leaf.view.state.instance}.exited`), `${ATTEMPT} 0 ${pty.claudeBinding.when + 1}\n`);
  assert.equal(launchBinding(leaf.view).status, "failed");
  assert.equal(launchBinding(leaf.view).sessionId, null);
});

test("Restore all names the session whose host reply was missing", async () => {
  const attempts = [];
  const page = loadPage(undefined, { setup(ctx) {
    ctx.parent = { postMessage() {} };
    ctx.crypto = { randomUUID: () => "attempt" };
  } });
  const run = script => vm.runInContext(script, page);
  page.api = async route => route === "/api/active" ? { sessions: [] }
    : { actions: { can_open_terminal: true, resume_command: "claude" }, agent: "claude" };
  page.runWorkspaceLaunch = async (_type, data) => { attempts.push(data.session_id); return null; };
  page.forgetWorkspaceRestore = () => {};
  run('restorable = [{session_id:"first",title:"First tab"}, {session_id:"second",title:"Second tab"}]');
  await run("restoreAll()");
  assert.deepEqual(attempts, ["first"]);
  assert.match(run("restoreNote"), /First tab \(Obsidian did not confirm the launch\)/);
  assert.equal(run("restorable.length"), 2);
});

function openCodeResume(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-launch-opencode-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tabs = path.join(root, "opencode-tabs");
  fs.mkdirSync(tabs);
  const state = { kind: "opencode", instance: "opencode-resume" };
  const view = { plugin: { dataDir: () => root, registryFile: path.join(root, "resume.tsv") }, state, pty: {} };
  const sid = "ses_" + "b".repeat(26);
  preparePty(view, view.pty, { attempt: ATTEMPT, startedAt: Date.now(), seed: { mode: "resume", sessionId: sid } });
  return { view, sid, base: path.join(tabs, state.instance) };
}

test("OpenCode keeps a requested resume unbound until evidence", t => {
  const { view, sid } = openCodeResume(t);
  const binding = launchBinding(view);
  assert.equal(binding.status, "allocated");
  assert.equal(binding.expectedResume, sid);
  assert.equal(binding.sessionId, null);
});

test("OpenCode reads only its own attempt exit marker", t => {
  const { view, base } = openCodeResume(t);
  fs.writeFileSync(base + ".exited", "b".repeat(32));
  assert.equal(launchBinding(view).status, "allocated");
  fs.writeFileSync(base + ".exited", ATTEMPT);
  assert.equal(launchBinding(view).status, "failed");
});

test("OpenCode input waits for verified route evidence", t => {
  const { view, sid, base } = openCodeResume(t);
  assert.equal(verifiedTarget({ view }, "opencode", sid), false);
  const nonce = "c".repeat(32);
  fs.writeFileSync(base + ".json", JSON.stringify({ nonce, pid: 12, attempt: ATTEMPT }));
  fs.writeFileSync(`${base}.${nonce}.route`, JSON.stringify({
    nonce, pid: 12, at: Date.now(), route: "session", current: sid,
  }));
  assert.equal(verifiedTarget({ view }, "opencode", sid), true);
  assert.equal(verifiedTarget({ view }, "opencode", "ses_" + "d".repeat(26)), false);
});

test("a new OpenCode PTY keeps the attempt and launch time for a downgraded plugin", async t => {
  const { view, sid, base } = openCodeResume(t);
  const plan = { script: "/fixture/runtime/scripts/launcher", attempt: ATTEMPT, startedAt: Date.now(),
    seed: { mode: "resume", sessionId: sid } };
  view.plugin.findPython = async () => ({ path: "/fixture/python3" });
  view.start = launch => preparePty(view, view.pty, launch);
  await terminalAgent("opencode").launch(view, plan);

  const nonce = "c".repeat(32);
  fs.writeFileSync(base + ".json", JSON.stringify({ nonce, pid: 12, attempt: ATTEMPT }));
  fs.writeFileSync(`${base}.${nonce}.route`, JSON.stringify({
    nonce, pid: 12, at: Date.now(), route: "session", current: sid,
  }));
  const { readOpenCodeTab } = loadSrc("opencode-tab");
  const route = readOpenCodeTab(view.plugin.dataDir(), view.state.instance);
  assert.equal(route.current, sid);
  assert.equal(view.pty.openCodeAttempt, route.attempt);
  assert.equal(view.pty.openCodeLaunchAt, plan.startedAt);
});

test("OpenCode launch refuses missing Python before starting a terminal", async t => {
  const { view } = openCodeResume(t);
  const messages = [];
  const script = path.join(view.plugin.dataDir(), "runtime", "scripts", "launcher");
  Object.assign(view.plugin, {
    agentScriptPath: () => script,
    findPython: async runtime => { assert.equal(runtime, path.dirname(path.dirname(script))); return null; },
    t: key => key,
  });
  const terminal = new AgentTerminalView({}, view.plugin);
  terminal.refreshTitle = () => {};
  terminal.contentEl = { createDiv: ({ text }) => messages.push(text) };
  terminal.start = () => assert.fail("OpenCode started without a Python interpreter");
  global.window = { __sessionAtlasPtys: new Map() };
  t.after(() => delete global.window);
  await terminal.setState(view.state);
  assert.deepEqual(messages, ["server.noPython"]);
});

test("Codex passes an explicit folder without putting it in the shell command", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-codex-home-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const view = { plugin: { settings: { shellPath: "/bin/zsh" },
    dataDir: () => root, lang: () => "en" }, state: { kind: "codex", instance: "codex-test" } };
  const plan = { script: "/fixture/launcher", cwd: root, seed: { mode: "new" }, attempt: ATTEMPT };
  const automatic = spawnOptions(view, plan);
  assert.equal(automatic.env.OBS_AGENT_RESOLVED_HOME, undefined);
  const home = path.join(root, "it's here");
  const explicit = spawnOptions(view, { ...plan, resolved: { launchHome: home } });
  assert.deepEqual(explicit.args.slice(0, 3), ["-l", "-i", "-c"]);
  assert.deepEqual(explicit.args, automatic.args);
  assert.equal(explicit.env.OBS_AGENT_RESOLVED_HOME_NAME, "CODEX_HOME");
  assert.equal(explicit.env.OBS_AGENT_RESOLVED_HOME, home);
});

test("Codex claims clipboard image events and pastes their saved path", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-codex-paste-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const box = {};
  const view = { plugin: { dataDir: () => root, t: key => key }, box };
  let handler;
  view.registerDomEvent = (target, type, callback, options) => {
    assert.equal(target, box);
    assert.equal(type, "paste");
    assert.deepEqual(options, { capture: true });
    handler = callback;
  };
  let pasted;
  const result = new Promise(resolve => { pasted = resolve; });
  let disposed = 0;
  const subscribe = () => ({ dispose: () => disposed++ });
  const term = { paste: pasted, onWriteParsed: subscribe, onScroll: subscribe, onResize: subscribe,
    buffer: { onBufferChange: subscribe }, element: { ownerDocument: { defaultView: {
      requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    } } } };
  const surface = terminalAgent("codex").attachTerminal(view, term);
  assert.equal(typeof handler, "function");
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const image = new Blob([bytes], { type: "image/png" });
  const claimed = [];
  handler({ clipboardData: { items: [{ type: image.type, getAsFile: () => image }] },
    preventDefault: () => claimed.push("prevent"), stopImmediatePropagation: () => claimed.push("stop") });
  assert.deepEqual(claimed, ["prevent", "stop"]);
  const text = await result;
  assert.match(text, /^".+\.png" $/);
  const file = JSON.parse(text);
  assert.equal(path.dirname(file), path.join(root, "uploads"));
  assert.deepEqual(fs.readFileSync(file), bytes);
  surface.dispose();
  assert.equal(disposed, 4);
});

test("Codex context menu pastes a saved clipboard image", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-codex-menu-"));
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const image = new Blob([bytes], { type: "image/png" });
  const navigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    clipboard: { read: async () => [{ types: [image.type], getType: async () => image }] },
  } });
  t.after(() => {
    if (navigator) Object.defineProperty(globalThis, "navigator", navigator);
    else delete globalThis.navigator;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const view = new AgentTerminalView({}, { dataDir: () => root, t: key => key });
  view.state = { kind: "codex" };
  const writes = [];
  const menu = view.showMenu({ preventDefault() {} }, { hasSelection: () => false, paste: text => writes.push(text) });
  await menu.items.get("terminal.paste")();
  assert.equal(writes.length, 1);
  assert.match(writes[0], /^".+\.png" $/);
  assert.deepEqual(fs.readFileSync(JSON.parse(writes[0])), bytes);
});

test("the Active poll does not recover bindings from stale cards", async t => {
  const { active, hook, leaf, plugin, session } = claudeTab(t);
  hook(SID, 1);
  active.nativeId = NEXT;
  active.sessions = [{ ...session, stale: true }];
  await plugin.pollActive();
  assert.equal(launchBinding(leaf.view).sessionId, SID);
  active.sessions = [session];
  await plugin.pollActive();
  assert.equal(launchBinding(leaf.view).sessionId, NEXT);
});

test("a fresh launch after a secret is removed reports failure and shows the variable name", async t => {
  const messages = [];
  const leaf = { async setViewState({ state }) {
    const terminal = this.view = new AgentTerminalView(this, plugin);
    terminal.leaf = this;
    terminal.contentEl = { createDiv: ({ text }) => messages.push(text) };
    await terminal.setState(state);
  } };
  const plugin = Object.assign(new AgentMethods(), {
    agentScriptPath: () => path.join(ROOT, "obsidian-plugin/scripts/agent-resume-terminal.zsh"),
    settings: { agentSettings: { claude: { env: [{ name: "TOKEN", secretId: "removed" }] } } },
    agentSecretLookup: () => null,
    placeOutsideGroup() {},
    app: { workspace: { getLeaf: () => leaf, revealLeaf() {} } },
  });
  global.window = { __sessionAtlasPtys: new Map() };
  t.after(() => delete global.window);
  const opened = [];
  assert.equal(await plugin.openAgent("claude", { cwd: "/fixture/work", onOpened: id => opened.push(id) }), false);
  assert.deepEqual(opened, []);
  assert.deepEqual(messages, ["Missing secret for TOKEN"]);
  assert.ok(!leaf.view.pty);
});
