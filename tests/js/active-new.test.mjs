import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { loadPage } from "./helpers/page.mjs";

function newSessionPage() {
  const nodes = new Map();
  let receive;
  const makeNode = () => {
    const listeners = new Map();
    return { value: "", open: false, disabled: false, textContent: "",
      addEventListener(type, handler) { listeners.set(type, handler); },
      classList: { add() {}, remove() {} }, focus() {},
      replaceChildren(...children) { this.children = children; },
      showModal() { this.open = true; }, close() { this.open = false; listeners.get("close")?.(); } };
  };
  for (const id of ["newsess", "ns-note", "ns-cmd", "ns-copy", "ns-go", "ns-prompt", "ns-agent",
    "ns-agent-row", "ns-dir", "ns-close", "active-count"]) {
    nodes.set("#" + id, makeNode());
  }
  const page = loadPage(["logic.js", "active-state.js", "active-new.js"], { setup(ctx) {
    ctx.$ = id => nodes.get(id);
    ctx.i18n = (key, vars) => vars?.msg ? `${key}: ${vars.msg}` : key;
    ctx.addEventListener = (type, listener) => { if (type === "message") receive = listener; };
    ctx.registerView = () => {};
  } });
  const run = code => vm.runInContext(code, page);
  page.el = makeNode;
  page.agentName = kind => kind;
  page.availabilityKey = kind => page.AtlasLogic.findAgent(kind)?.page?.availabilityKey;
  page.setCatalogAvailability = () => {};
  page.currentWorkspace = () => ({ id: "team" });
  page.refreshWorkspaceLaunchControls = () => {};
  page.withTabGroup = session => session;
  page.withTabScreen = session => session;
  page.pendingWorkspaceLaunch = () => null;
  page.workspaceState = {generation:"generation"};
  page.reserveWorkspaceLaunch = async () => ({lease:"leased"});
  page.releaseWorkspaceLease = async () => {};
  page.settleWorkspaceBindings = async () => {};
  page.runWorkspaceLaunch = async () => {
    const reply = await page.requestHostLaunch();
    if (reply?.ok) await page.bindWorkspaceLaunch();
    return reply?.ok;
  };
  page.folderPickOpen = async () => {};
  page.folderPickValue = () => "/test";
  page.workspaceText = key => `workspace.${key}`;
  page.crypto = { randomUUID: () => "attempt" };
  page.EMBEDDED = true;
  page.api = async () => ({ cwd: "/test", command: "claude", session_id: "session" });
  page.loadActive = () => {};
  page.HOST_SOURCE = "session-atlas-host";
  for (const name of ["handleDialogMessage", "handleStopMessage", "handleRestoreMessage", "handleCommandOutput",
    "readTabGroups", "readHostUnread", "refreshResumeWith", "requestDialogs", "requestRestorable",
    "renderRestoreBanner", "refreshWorkspaceHost", "renderActive"]) {
    page[name] = () => {};
  }
  const tabs = (codex, claude = true, tabs = []) => receive({ source: run("window.parent"),
    data: { source: page.HOST_SOURCE, type: "tabs", tabs, agents: { claude, codex } } });
  return { page, nodes, tabs };
}

for (const closed of [false, true]) {
  test(`the agent choice refreshes after a tabs reply during launch ${closed ? "with the dialog closed" : "with the dialog open"}`, async () => {
    const { page, nodes, tabs } = newSessionPage();
    tabs(true);
    await page.openNewSession();
    const agents = nodes.get("#ns-agent");
    const choices = () => agents.children.map(option => option.value);
    assert.deepEqual(choices(), ["claude", "codex"]);
    let release;
    page.requestHostLaunch = () => new Promise(resolve => { release = resolve; });
    page.bindWorkspaceLaunch = async () => {};
    const pending = page.launchNewSession();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof release, "function");

    if (closed) nodes.get("#newsess").close();
    tabs(false);
    assert.deepEqual(choices(), ["claude", "codex"]);
    release({ ok: true });
    await pending;
    assert.deepEqual(choices(), ["claude"]);
    assert.equal(nodes.get("#ns-agent-row").hidden, true);
  });
}

test("closing and reopening a workspace launch shows the pending attempt and guards the new draft", async () => {
  const { page, nodes } = newSessionPage();
  let prepared = 0;
  let assigned = 0;
  let release;
  const api = page.api;
  page.api = () => {
    prepared++;
    return api();
  };
  page.requestHostLaunch = () => new Promise(resolve => { release = resolve; });
  page.bindWorkspaceLaunch = async () => { assigned++; };
  await page.openNewSession();
  nodes.get("#ns-prompt").value = "First draft";
  const first = page.launchNewSession();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof release, "function");
  const dialog = nodes.get("#newsess");
  dialog.close();
  await page.openNewSession();
  const pendingState = [nodes.get("#ns-go").disabled, nodes.get("#ns-note").textContent];
  nodes.get("#ns-prompt").value = "Second draft";
  const second = page.launchNewSession();
  release({ ok: true });
  await first;
  assert.deepEqual(pendingState, [true, "newsess.preparing"]);
  await second;
  assert.equal(prepared, 1);
  assert.equal(assigned, 1);
  assert.equal(dialog.open, true);
  assert.equal(nodes.get("#ns-prompt").value, "Second draft");
  assert.equal(nodes.get("#ns-go").disabled, false);
  const note = nodes.get("#ns-note");
  assert.equal(note.textContent, "newsess.previousStarted");
  nodes.get("#ns-prompt").value = "Edited again";
  assert.equal(note.textContent, "newsess.previousStarted");
  dialog.close();
  await page.openNewSession();
  assert.equal(note.textContent, "");
});

for (const kind of ["failed", "unconfirmed"]) {
  test(`a launch that ${kind === "failed" ? "fails" : "is unconfirmed"} while closed shows its result on the next open`, async () => {
    const { page, nodes } = newSessionPage();
    let release;
    if (kind === "failed") {
      page.api = () => new Promise((_, reject) => { release = () => reject(new Error("server refused")); });
    } else {
      page.requestHostLaunch = () => new Promise(resolve => { release = () => resolve({ ok: false }); });
    }
    await page.openNewSession();
    const pending = page.launchNewSession();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof release, "function");
    const dialog = nodes.get("#newsess");
    dialog.close();
    release();
    await pending;

    const note = nodes.get("#ns-note");
    const expected = kind === "failed" ? "server refused" : "workspace.launchUnconfirmed";
    page.folderPickOpen = async () => { throw new Error("folders unavailable"); };
    await page.openNewSession();
    assert.equal(note.textContent, kind === "failed" ? `newsess.notStarted: ${expected}` : expected);
    assert.equal(nodes.get("#ns-go").disabled, false);
    dialog.close();
    page.folderPickOpen = async () => {};
    await page.openNewSession();
    assert.equal(note.textContent, "");
  });
}

test("the New Session trigger follows the available launchers", () => {
  const { page, tabs } = newSessionPage();
  tabs(true);
  const trigger = page.newSessionButton();
  assert.equal(trigger.hidden, false);
  tabs(false, false);
  assert.equal(trigger.hidden, true);
  assert.equal(page.newSessionButton().hidden, true);
});

test("a service tab keeps its catalog kind available with its launch switch off", () => {
  const { page, tabs } = newSessionPage();
  let availability;
  page.setCatalogAvailability = value => { availability = value; };
  tabs(false, false, [{ agent: "opencode", ptyPid: 123 }]);
  assert.equal(JSON.stringify(availability), '{"opencode_available":true}');
});
