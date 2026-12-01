import assert from "node:assert/strict";
import Module from "node:module";
import test from "node:test";
import vm from "node:vm";
import { loadSrc } from "./helpers/load-src.mjs";
import { loadPage } from "./helpers/page.mjs";

const run = (page, code) => vm.runInContext(code, page);
const local = value => JSON.parse(JSON.stringify(value));

test("rebind precedence and host scoping", () => {
  const page = loadPage();
  assert.deepEqual(local(run(page, `
    workspaceRebindPlan([
      {item:"live",host:"home",tab:"now",session:"prior"},
      {item:"dead",host:"home",tab:"closed",session:"resumed"},
      {item:"remote",host:"remote",tab:"other",session:"foreign"},
      {item:"ready",host:null,tab:null,session:"restore"},
      {item:"adopt",host:null,tab:"deferred",session:null},
    ], "home", new Set(["now","other","resuming","deferred"]),
    new Map([["now","resumed"],["other","changed"],["resuming","restore"]]))
      .map(({item,to}) => [item,to])
  `)), [
    ["dead",{tab:"closed",session:null}], ["live",{tab:"now",session:"resumed"}],
    ["ready",{tab:"resuming",session:"restore"}], ["adopt",{tab:"deferred",session:null}],
  ]);
});

test("two consecutive rebind polls and immediate tab close", () => {
  const page = loadPage();
  assert.deepEqual(local(run(page, `
    (() => {
      const pending = new Map();
      const op = session => ({item:"a", from:{tab:"tab",session:"old"}, to:{tab:"tab",session}});
      return [
        debounceWorkspaceRebinds([op("new")], pending).length,
        debounceWorkspaceRebinds([op("child")], pending).length,
        debounceWorkspaceRebinds([op("new")], pending).length,
        debounceWorkspaceRebinds([op("new")], pending).length,
        debounceWorkspaceRebinds([{...op(null), immediate:true}], pending).length,
      ];
    })()
  `)), [0,0,0,1,1]);
});

function restoreFixture() {
  const load = Module._load;
  let RestoreMethods;
  Module._load = function (name, ...args) {
    return name === "obsidian" ? {} : load.call(this, name, ...args);
  };
  try { ({RestoreMethods} = loadSrc("restore")); }
  finally { Module._load = load; }
  const now = Date.now();
  const row = {session_id:"s",agent:"claude",at:now};
  let saved = {openSessions:[row]};
  const reload = () => {
    const host = new RestoreMethods();
    host.settings = structuredClone(saved);
    host.saveData = async data => { saved = structuredClone(data); };
    host.tabForSession = async () => true;
    host.initRestore();
    return host;
  };
  const page = loadPage();
  page.slot = {item:"i",tab:null,host:null,session:row.session_id,lease:null};
  const poll = (host, time = now) => page.refreshWorkspaceHost({workspaceHost:"host",workspaceInstances:[],
    restoreCandidates:host.workspaceRestoreCandidates(time)});
  const hold = () => page.workspaceSlotHold(page.slot);
  const host = reload();
  poll(host);
  assert.equal(hold(), "waitingRestore");
  return {page,host,row,now,poll,hold,reload};
}

test("Skip clears the page hold immediately and the plugin candidate on the next poll", () => {
  const {page,host,row,poll,hold} = restoreFixture();
  let skip;
  const commands = [];
  page.document.createElement = () => ({addEventListener(_type, click) { if (this.className === "ghost") skip = click; }});
  page.tellTabHost = type => { commands.push(type); host.forgetRestorable(); };
  page.renderActive = () => {};
  page.offer = row;
  run(page, "restorable = [offer]; renderRestoreBanner();");
  skip();
  assert.deepEqual(commands, ["forget-restorable"]);
  assert.equal(hold(), null);
  poll(host);
  assert.equal(hold(), null);
});

test("a restore hold ages out through the plugin's candidate filter", () => {
  const {host,now,poll,hold} = restoreFixture();
  const deadline = now + 3 * 24 * 3600 * 1000;
  poll(host, deadline - 1);
  assert.equal(hold(), "waitingRestore");
  poll(host, deadline);
  assert.equal(hold(), null);
});

test("the host's active-session poll drops a candidate that came back", async () => {
  const {host,row,now,poll,hold} = restoreFixture();
  await host.trackOpenSessions([row], now);
  poll(host);
  assert.equal(hold(), null);
});

test("reloading the host drops in-memory offers after the open-tab list was saved", async () => {
  const {host,now,poll,hold,reload} = restoreFixture();
  await host.trackOpenSessions([], now);
  poll(host);
  assert.equal(hold(), "waitingRestore");
  poll(reload());
  assert.equal(hold(), null);
});

test("legacy duplicates render only the owning item even when both sessions are visible", () => {
  const page = loadPage();
  assert.deepEqual(local(run(page, `
    (() => {
      const legacy = {item:"legacy",tab:"same",host:null,session:"old",lease:null};
      const owned = {item:"owned",tab:"same",host:"home",session:"new",lease:null};
      const board = {id:"board",columns:2,rows:1,slots:[legacy,owned]};
      workspaceState.boards = [board];
      refreshWorkspaceHost({workspaceHost:"home",workspaceInstances:["same"]});
      hostTabs = new Map([[42,"terminal"]]);
      hostWorkspaceInstances = new Map([[42,"same"]]);
      activeSessions = [{session_id:"old"},{session_id:"new",ancestors:[42]}];
      const visible = () => workspaceSessions(board,activeSessions).map(s => s.session_id);
      const live = [visible(),workspaceSlotOccupied(legacy)];
      hostTabs.clear();
      workspaceInstances.clear();
      return [...live,visible()];
    })()
  `)), [["new"],false,["new"]]);
});

test("a tab and session fallback cannot render two items on one terminal", () => {
  const page = loadPage();
  assert.deepEqual(local(run(page, `
    (() => {
      const fallback = {item:"fallback",tab:null,host:null,session:"old",lease:null};
      const owned = {item:"owned",tab:"same",host:"home",session:"new",lease:null};
      const board = {id:"board",columns:2,rows:1,slots:[fallback,owned]};
      workspaceState.boards = [board];
      refreshWorkspaceHost({workspaceHost:"home",workspaceInstances:["same"]});
      hostTabs = new Map([[42,"terminal"]]);
      hostWorkspaceInstances = new Map([[42,"same"]]);
      activeSessions = [{session_id:"old",ancestors:[42]},{session_id:"new",ancestors:[42]}];
      return workspaceSessions(board,activeSessions).map(s => s.session_id);
    })()
  `)), ["new"]);
});

test("a null-host item is adopted even if its reported session belongs to another host", () => {
  const page = loadPage();
  assert.deepEqual(local(run(page, `
    workspaceRebindPlan([
      {item:"migrated",host:null,tab:"seen",session:null},
      {item:"remote",host:"other",tab:"remote",session:"live"},
    ], "home", new Set(["seen"]), new Map([["seen","live"]]))
      .map(({item,host,to}) => ({item,host,to}))
  `)), [{item:"migrated",host:"home",to:{tab:"seen",session:null}}]);
});

test("the rebind planner leaves a reported tab with its existing item on another host", () => {
  const page = loadPage();
  assert.deepEqual(local(run(page, `
    workspaceRebindPlan([
      {item:"waiting",host:null,tab:null,session:"live"},
      {item:"remote",host:"other",tab:"seen",session:null},
    ], "home", new Set(["seen"]), new Map([["seen","live"]]))
  `)), []);
});

test("Release slot clears the held item while the tab stays open", async () => {
  const page = loadPage();
  const item = {item:"i",tab:"exited",host:"home",session:"ended",lease:null};
  const board = {id:"board",columns:1,rows:1,slots:[item]};
  page.board = board;
  run(page, 'workspaceState.boards = [board]; refreshWorkspaceHost({workspaceHost:"home",workspaceInstances:["exited"]});');
  page.document.createElement = tag => ({tag,addEventListener(_type, click) { this.click = click; }});
  const calls = [];
  page.recordWorkspaceOps = async ops => calls.push(local(ops));
  const release = page.workspaceHeldContents(board,0).find(node => node.tag === "button");
  assert.equal(release?.textContent, "Release slot");
  await release.click();
  assert.deepEqual(calls, [[{op:"assign",changes:[{board:"board",index:0,expect:"i",value:null}]}]]);
  assert.equal(run(page, 'workspaceInstances.has("exited")'), true);
});

test("Undo after background rebind uses the current item", async () => {
  const page = loadPage();
  const bound = {item:"i",tab:"t",host:"h",session:"before",lease:null};
  let revision = 1;
  let slots = [bound,null];
  const snapshot = results => ({generation:"g",revision:revision++,results,
    boards:[{id:"b",columns:2,rows:1,slots}]});
  page.refreshWorkspaceEditor = page.paintWorkspaceSelection = page.renderActive = () => {};
  page.initialSnapshot = snapshot([]);
  run(page,"applyWorkspaces(initialSnapshot); manager = {busy:false,status:{}};");
  const op = (from,to) => ({op:"assign",changes:[
    {board:"b",index:from,expect:"i",value:null},{board:"b",index:to,expect:null,value:"i"},
  ]});
  page.api = async (_path,{ops}) => {
    assert.deepEqual(local(ops),[op(0,1)]);
    slots = [null,bound];
    return snapshot([{changes:[{board:"b",index:0,before:bound,after:null},{board:"b",index:1,before:null,after:"i"}]}]);
  };
  await page.recordWorkspaceOps([op(0,1)]);
  const rebound = {...bound,session:"after"};
  slots = [null,rebound];
  page.applyWorkspaces(snapshot([]));
  page.api = async (_path,{ops}) => {
    assert.deepEqual(local(ops[0].changes),[
      {board:"b",index:0,expect:null,value:"i"},{board:"b",index:1,expect:"i",value:null},
    ]);
    slots = [rebound,null];
    return snapshot([{changes:[{board:"b",index:0,before:null,after:"i"},{board:"b",index:1,before:rebound,after:null}]}]);
  };
  await page.stepWorkspaceHistory(false);
  assert.equal(run(page,"workspaceBoards()[0].slots[0]?.session"),"after");
});

test("Check again is hidden until the host advertises launch attempts", () => {
  const page = loadPage();
  assert.deepEqual(local(run(page, `
    [ {}, {launchAttempts:0}, {launchAttempts:1} ].map(payload => {
      refreshWorkspaceHost(payload);
      return workspaceCanCheckLaunch();
    })
  `)), [false,false,true]);
});
