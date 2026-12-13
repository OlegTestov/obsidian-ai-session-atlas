import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { loadSrc, ROOT } from "./helpers/load-src.mjs";
import { loadPage } from "./helpers/page.mjs";

const notices = [];
const load = Module._load;
Module._load = (id, ...args) => id === "obsidian" ? {
  Notice: class { constructor(message) { notices.push(message); } }, addIcon() {},
} : load(id, ...args);
const { parseManagedLaunch } = loadSrc("launch-request");
const { launchPlan, layoutState, launchBinding, warnHeldPrompt, verifiedTarget, spawnOptions, preparePty, waitForLaunch } = loadSrc("term-launch");
const { AgentMethods, SCRIPT_NAME } = loadSrc("agents");
const { RuntimeMethods } = loadSrc("runtime");
const { TerminalMethods } = loadSrc("terminal");
const { WorkspaceHostMethods } = loadSrc("workspace-host");
const { sendOpenCodeFirstPrompt } = loadSrc("opencode-tab");
Module._load = load;

const old = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/fixtures/launcher/layout-2.23.3.json")));
const SID = old.slot.session;
const NEXT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const CODE = "ses_" + "a".repeat(26);
const ATTEMPT = "a".repeat(32);
const FOREIGN = "b".repeat(32);

function setup(t, kind = "codex") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-launch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plugin = { registryFile: path.join(root, "resume.tsv"), dataDir: () => root, runtimeDir: () => root,
    agentScriptPath: () => "/fixture/runtime/scripts/agent-resume-terminal.zsh", lang: () => "en", t: key => key };
  const state = { kind, instance: kind + "-new", cwd: "/fixture/work" };
  const pty = { atlasLaunch: { attempt: ATTEMPT, startedAt: 0, status: "allocated" } };
  const view = { plugin, state, pty };
  const write = (sid, id = ATTEMPT, evidence = "verified", when = 1) => fs.writeFileSync(plugin.registryFile,
    [kind, state.instance, sid, state.cwd, 1, id, evidence, when].join("\t") + "\n");
  return { view, root, write };
}

test("requested IDs and another attempt's evidence cannot bind a tab", t => {
  const { view, root, write } = setup(t, "claude");
  view.state.sessionId = SID;
  assert.equal(launchBinding(view, 1000).status, "allocated");
  assert.equal(launchBinding(view, 15000).status, "unbound");
  write(SID, FOREIGN);
  assert.equal(launchBinding(view, 15500).sessionId, null);
  assert.equal(verifiedTarget({ view }, "claude", SID), true); // caller still requires process ancestry
  fs.writeFileSync(path.join(root, view.state.instance + ".exited"), ATTEMPT + " 64\n");
  assert.deepEqual([launchBinding(view).status, launchBinding(view).sessionId], ["failed", null]);
});

test("native evidence binds and a switch replaces the prior verified ID", t => {
  const { view, write } = setup(t);
  write(SID);
  assert.equal(launchBinding(view).status, "verified");
  assert.equal(verifiedTarget({ view }, "codex", SID), true);
  write(NEXT);
  assert.equal(launchBinding(view).sessionId, NEXT);
  assert.equal(verifiedTarget({ view }, "codex", SID), false);
  assert.equal(verifiedTarget({ view }, "claude", NEXT), false);
  assert.equal(verifiedTarget({ view }, "codex", NEXT), true);
});

test("argv prompt delivery needs submission evidence even after the session binds", t => {
  const { view, root, write } = setup(t, "claude");
  const marker = path.join(root, view.state.instance + ".submitted");
  write(SID);
  view.pty.firstPromptStatus = "pending";
  assert.equal(launchBinding(view).sessionId, SID);
  const old = notices.length;
  fs.writeFileSync(marker, FOREIGN);
  warnHeldPrompt(view, view.pty);
  assert.deepEqual(notices.slice(old), ["terminal.promptUncertain"]);
  view.pty.promptNoticeShown = false;
  fs.writeFileSync(marker, ATTEMPT);
  warnHeldPrompt(view, view.pty);
  assert.equal(view.pty.firstPromptStatus, "submitted");
  assert.equal(notices.length, old + 1);
});

test("OpenCode's reserved ID means allocated until the matching live route appears", t => {
  const { view, root } = setup(t, "opencode");
  const dir = path.join(root, "opencode-tabs");
  fs.mkdirSync(dir);
  const nonce = "c".repeat(32);
  const file = path.join(dir, view.state.instance);
  const launch = attempt => fs.writeFileSync(file + ".json", JSON.stringify({nonce, attempt, pid:25, requested:CODE}));
  const route = current => fs.writeFileSync(`${file}.${nonce}.route`, JSON.stringify({
    nonce, pid:25, route: current ? "session" : "home", last:CODE, current, at:Date.now(),
  }));
  launch(ATTEMPT);
  assert.equal(launchBinding(view, 10).sessionId, null);
  launch(FOREIGN);
  route(CODE);
  assert.equal(launchBinding(view, 20).sessionId, null);
  launch(ATTEMPT);
  assert.equal(launchBinding(view, 30).sessionId, CODE);
  route(null);
  assert.equal(launchBinding(view, 40).status, "unbound");
});

test("typed intent takes precedence over the 2.23.3 command and invalid launches do not spawn", async () => {
  const opened = [];
  const replies = [];
  const host = Object.assign(new WorkspaceHostMethods(), {
    openCommandInTerminal: TerminalMethods.prototype.openCommandInTerminal,
    t: key => key, atlasOrigin: () => "http://127.0.0.1:8787",
    openAgent: async (agent, opts) => { opened.push([agent, opts.seed]); return true; },
  });
  const command = "cd /fixture/work && codex 'a legacy prompt'";
  const send = launch => host.handleCatalogLaunch({ source:{postMessage:reply => replies.push(reply)},
    data:{type:"new-session", launchRequest:"id", command, ...launch} });
  for (const invalid of [null, [], command, {agent:"codex", mode:"resume", cwd:"/fixture/work"},
    {agent:"codex", mode:"new", cwd:"relative"}, {agent:"codex", mode:"exec", cwd:"/fixture/work"},
    {agent:"codex", mode:"new", cwd:"/fixture/work", prompt:4}, {agent:"codex", mode:"new", cwd:"/fixture/work", sessionId:SID},
    {agent:"claude", mode:"attach", cwd:"/fixture/work", jobId:"bad"}, {agent:"claude", mode:"resume", cwd:"/w", sessionId:SID, prompt:"wrong"},
    {agent:"opencode", mode:"fork", cwd:"/fixture/work", sessionId:CODE},
    {agent:"codex", mode:"new", cwd:"/fixture/work", prompt:"a\0b"},
    {agent:"codex", mode:"new", cwd:"/fixture/work", command:"extra"},
  ]) send({launch: invalid});
  send({command: "cd /fixture/work && codex --invalid"});
  const intent = {agent:"codex", mode:"new", cwd:"/fixture/work", prompt:"resume"};
  send({launch:intent});
  send({});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(opened.map(([, seed]) => seed.prompt), [" resume", "a legacy prompt"]);
  assert.equal(replies.filter(reply => reply.ok).length, 2);
  assert.equal(replies.filter(reply => !reply.ok).length, 14);
  assert.deepEqual(parseManagedLaunch("cd /fixture/work && claude attach deadbeef"),
    {agent:"claude", cwd:"/fixture/work", mode:"attach", jobId:"deadbeef"});
});

test("a 2.23.3 layout restores its mapping and holds its PTY without carrying a prompt forward", t => {
  const { view } = setup(t);
  global.window = { addEventListener() {} };
  t.after(() => delete global.window);
  fs.writeFileSync(view.plugin.registryFile, old.resumeTsv);
  view.state = old.savedTab.state;
  const restored = launchPlan(view, view.state);
  assert.equal(restored.seed.mode, "restore");
  const command = spawnOptions(view, restored).args[3];
  assert.match(command, /codex-old-layout restore ''$/);
  assert.doesNotMatch(JSON.stringify(layoutState(view.state)), /first prompt from 2\.23\.3/);
  const held = { pty: { exited:false }, state: old.heldTab, held:true };
  window.__sessionAtlasPtys.set(old.heldTab.instance, held);
  view.state = old.heldTab;
  assert.equal(launchPlan(view, view.state).held, held);
  const count = notices.length;
  warnHeldPrompt(view, held.pty);
  assert.deepEqual(notices.slice(count), []);
  assert.doesNotMatch(JSON.stringify(layoutState(view.state)), /held first prompt/);
  assert.equal(layoutState({kind:"codex", title:"Codex — first prompt"}, "first prompt").title, "Codex");
});

test("the bundle upgrades a 2.23.3 launcher before a saved tab can use it", t => {
  const { view, root } = setup(t);
  global.window = { addEventListener() {} };
  t.after(() => delete global.window);
  const { plugin } = view;
  const legacy = path.join(root, "scripts", SCRIPT_NAME);
  const script = path.join(root, "terminal-runtime", "scripts", SCRIPT_NAME);
  fs.mkdirSync(path.dirname(legacy));
  fs.writeFileSync(legacy, "legacy launcher");
  fs.writeFileSync(path.join(root, ".version"), "777b4e9");
  fs.writeFileSync(plugin.registryFile, old.resumeTsv);
  plugin.embeddedPayload = () => ({version:"new-build", files:{[`scripts/${SCRIPT_NAME}`]:"typed launcher"}});
  plugin.extractRuntime = RuntimeMethods.prototype.extractRuntime;
  plugin.agentScriptPath = AgentMethods.prototype.agentScriptPath;
  const restored = launchPlan(view, old.savedTab.state);
  assert.equal(restored.script, script);
  assert.equal(restored.seed.mode, "restore");
  assert.equal(fs.readFileSync(script, "utf8"), "typed launcher");
  assert.equal(fs.readFileSync(legacy, "utf8"), "legacy launcher");
  assert.equal(fs.readFileSync(path.join(root, ".version"), "utf8"), "777b4e9");
});

for (const stage of ["before paste", "between paste and Enter", "after submission"]) {
  test(`reloading OpenCode ${stage} leaves the held PTY alone`, t => {
    const { view } = setup(t, "opencode");
    const writes = [];
    const dispose = [];
    let interval, enter;
    global.window = { addEventListener() {}, setInterval(fn) { interval = fn; return 1; }, clearInterval() {},
      setTimeout(fn) { enter = fn; return 2; }, clearTimeout() { enter = undefined; } };
    t.after(() => delete global.window);
    view.plugin.screenLines = () => ["┃ Ask anything…", "┃  provider model", "╹▀"];
    view.register = fn => dispose.push(fn);
    const pty = view.pty;
    pty.firstPromptStatus = "pending";
    pty.write = text => writes.push(text);
    sendOpenCodeFirstPrompt(view, pty, "test prompt");
    if (stage !== "before paste") interval();
    if (stage === "after submission") enter();
    for (const fn of dispose) fn();
    view.pty = null;
    const held = { pty, state:layoutState(view.state), held:true };
    window.__sessionAtlasPtys = new Map([[view.state.instance, held]]);
    const adopted = { plugin:view.plugin, state:view.state };
    assert.equal(launchPlan(adopted, held.state).held.pty, pty);
    adopted.pty = pty;
    const noticeCount = notices.length;
    warnHeldPrompt(adopted, pty);
    assert.deepEqual(notices.slice(noticeCount), stage === "after submission" ? [] : ["terminal.promptUncertain"]);
    assert.deepEqual(writes, stage === "after submission" ? ["test prompt", "\r"]
      : stage === "before paste" ? [] : ["test prompt"]);
  });
}

test("the 2.23.3 workspace slot follows a verified in-tab switch", () => {
  const page = loadPage();
  page.fixtureSlot = old.slot;
  page.nextId = NEXT;
  const run = text => vm.runInContext(text, page);
  run(`
    hostTabs = new Map([[42,"terminal"]]);
    hostWorkspaceInstances = new Map([[42,fixtureSlot.tab]]);
    hostLaunchBindings = new Map([[42,{agent:"codex",launchState:"allocated",sessionId:null}]]);
    workspaceState.boards = [{ id:"fixture",slots:[fixtureSlot] }];
    workspaceHost = fixtureSlot.host;
    workspaceInstances = new Set([fixtureSlot.tab]);
    activeSessions = [{ agent:"codex", session_id:nextId, ancestors:[42] }];
  `);
  assert.equal(run("tabFor(activeSessions[0])"), 42);
  run('hostLaunchBindings.set(42,{agent:"codex",launchState:"verified",sessionId:fixtureSlot.session})');
  assert.equal(run("tabFor(activeSessions[0])"), null);
  assert.equal(run("workspaceSlotOccupied(fixtureSlot)"), true);
  run('hostLaunchBindings.set(42,{agent:"codex",launchState:"verified",sessionId:nextId})');
  assert.equal(run("tabFor(activeSessions[0])"), 42);
  assert.equal(run(`workspaceRebindPlan([fixtureSlot],workspaceHost,workspaceInstances,
    new Map([[workspaceTab(activeSessions[0]), workspaceSessionId(activeSessions[0])]]))[0].to.session`), NEXT);
});

test("dialog page guards discard conflicts with the card's PTY or agent", () => {
  const page = loadPage(["active-dialog.js"], { setup(ctx) {
    ctx.activeSessions = [{session_id:SID, agent:"codex", pty:42}];
    ctx.tabFor = row => row.pty;
    ctx.renderActive = () => {};
  } });
  const send = (ptyPid, agent, title) => page.handleDialogMessage({
    type:"dialog", sessionId:SID, ptyPid, dialog:{title, ...(agent ? {agent} : {})},
  });
  const dialog = () => vm.runInContext("Array.from(dialogs.values())[0]?.dialog", page);
  assert.equal(send(42, null, "legacy"), true);
  assert.equal(dialog().agent, "codex");
  assert.equal(send(43, "codex", "other tab"), true);
  assert.equal(dialog().title, "legacy");
  assert.equal(send(42, "claude", "other agent"), true);
  assert.equal(dialog().title, "legacy");
});


test("a missing restore mapping still starts a fresh tab, including a legacy shell", t => {
  const { view } = setup(t);
  global.window = { addEventListener() {} };
  t.after(() => delete global.window);
  assert.equal(launchPlan(view, view.state).seed.mode, "restore");
  const shell = { kind:"shell", cwd:"/fixture/work", command:"legacy command", instance:null };
  view.state = shell;
  assert.deepEqual(spawnOptions(view, launchPlan(view, shell)).args, ["-l", "-i"]);
});

test("Claude and Codex restore on a reused server without a Python interpreter", async t => {
  for (const kind of ["claude", "codex"]) {
    const { view } = setup(t, kind);
    global.window = { addEventListener() {} };
    t.after(() => delete global.window);
    view.plugin.settings = { pythonPath:"/usr/bin/python3" };
    view.plugin.findPython = () => assert.fail("non-OpenCode launch probed Python");
    view.plugin.healthInfo = async () => ({ app:"session-atlas", version:"test" });
    view.plugin.embeddedPayload = () => ({version:"test"});
    let projections = 0;
    view.plugin.writeServerConfig = () => { projections++; };
    assert.equal((await RuntimeMethods.prototype.startServer.call(view.plugin)).ok, true);
    assert.equal(projections, 1);
    assert.equal(spawnOptions(view, launchPlan(view, view.state)).env.OBS_AGENT_ATLAS_PYTHON, undefined);
  }
});

test("provisional Claudes and late hooks keep ancestry-based actions and then rebind", t => {
  const { view, root, write } = setup(t, "claude");
  preparePty(view, view.pty, {attempt:ATTEMPT, startedAt:0, seed:{mode:"resume", sessionId:SID}});
  assert.equal(launchBinding(view, 1000).sessionId, SID);
  write(NEXT, ATTEMPT, "provisional", 2);
  assert.equal(launchBinding(view, 90_000).sessionId, NEXT);
  assert.equal(launchBinding(view, 90_000).status, "unbound");
  assert.equal(verifiedTarget({view}, "claude", NEXT), true);
  write(NEXT, ATTEMPT, "verified", 3);
  assert.equal(launchBinding(view).status, "verified");
  fs.writeFileSync(path.join(root, view.state.instance + ".exited"), ATTEMPT + " 0 4\n");
  assert.equal(launchBinding(view).status, "failed");
  assert.equal(verifiedTarget({view}, "claude", NEXT), true); // manual argv can lack hooks
  write(SID, ATTEMPT, "verified", 5);
  assert.equal(launchBinding(view).status, "verified");
  assert.equal(verifiedTarget({view}, "claude", SID), true);
  assert.equal(verifiedTarget({view}, "codex", SID), false);
});

test("an evidence timeout acknowledges a live tab and a real exit fails", async t => {
  const { view, root } = setup(t, "opencode");
  assert.equal(await waitForLaunch(view, CODE, 0), true);
  fs.writeFileSync(path.join(root, view.state.instance + ".exited"), ATTEMPT + " 64 1\n");
  assert.equal(await waitForLaunch(view, CODE, 0), false);
});

test("duplicate resumes reveal an allocated tab before its tracker writes", t => {
  const { view } = setup(t);
  preparePty(view, view.pty, {attempt:ATTEMPT, startedAt:0, seed:{mode:"resume", sessionId:SID}});
  const leaf = { view, getViewState: () => ({type:"session-atlas-terminal", state:view.state}) };
  const host = { registryFile:view.plugin.registryFile, app:{workspace:{
    iterateAllLeaves: fn => fn(leaf), revealLeaf: item => assert.equal(item, leaf),
  }} };
  assert.equal(TerminalMethods.prototype.revealSessionTab.call(host, SID, null, "codex"), true);
});


test("a host check reads late evidence without reopening the allocated PTY", async t => {
  const { view, write } = setup(t, "claude");
  const leaf = { view, getViewState: () => ({state:view.state}) };
  const host = Object.assign(new WorkspaceHostMethods(), {
    app:{workspace:{getLeavesOfType: () => [leaf]}}, atlasOrigin: () => "http://127.0.0.1",
    openCommandInTerminal: (_request, _cwd, _title, opened) => {
      opened(view.state.instance);
      return new Promise(() => {}); // a slow startup is immaterial once the PTY exists
    },
  });
  global.window = {};
  t.after(() => delete global.window);
  const replies = [];
  const send = type => host.handleCatalogLaunch({source:{postMessage: r => replies.push(r)},
    data:{type, attempt:ATTEMPT, launchRequest:"id", launch:{mode:"resume"}}});
  send("resume");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(replies.map(r => [r.ok, r.status]), [[true, "unbound"]]);
  write(SID);
  send("check-launch");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(replies.map(r => [r.ok, r.status, r.sessionId]), [
    [true, "unbound", undefined], [true, "verified", SID],
  ]);
});


test("a resume allocation keeps the previous workspace slot before evidence", async () => {
  const page = loadPage();
  const run = text => vm.runInContext(text, page);
  const calls = [];
  page.rememberRestore = (...args) => calls.push(args);
  run(`
    workspaceState.revision = 1;
    workspaceRestored = rememberRestore;
  `);
  assert.equal(await run(`finishWorkspaceLaunch({resume:"old-session"},
    {ok:true,instance:"new-tab",status:"unbound"})`), true);
  assert.deepEqual(calls, [["old-session", "new-tab"]]);
});


test("managed typed and legacy inputs explain control character refusal", () => {
  assert.throws(() => parseManagedLaunch({agent:"codex", mode:"new", cwd:"/bad\tpath"}),
    /folder name contains a control character/);
  assert.throws(() => parseManagedLaunch("cd '/bad\tpath' && codex"),
    /folder name contains a control character/);
  assert.throws(() => parseManagedLaunch({agent:"codex", mode:"new", cwd:"/work", prompt:"hello\x1b"}),
    /prompt contains a control character/);
});

test("OpenCode retry keeps the copy request but gives the host a new launch attempt", async () => {
  const calls = [];
  const page = loadPage(["opencode.js"], { setup(ctx) {
    ctx.crypto = { randomUUID: () => `attempt-${calls.length + 1}` };
    ctx.requestHostLaunch = async (_type, data, request) => {
      calls.push([data.session_id, data.attempt, request]);
      return {ok:calls.length > 1};
    };
  } });
  assert.equal(await page.openCodeInTab({session_id:CODE}, "Native fork", "one-copy"), false);
  assert.equal(await page.openCodeInTab({session_id:CODE}, "Native fork", "one-copy"), true);
  assert.deepEqual(calls, [[CODE,"attempt-1","one-copy"], [CODE,"attempt-2","one-copy"]]);
});
