import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { loadPage } from "./helpers/page.mjs";

const board = id => ({ id, slots: [null] });

function workspacePage(files = ["workspaces.js","workspace-binding.js","workspace-launch.js"]) {
  const page = loadPage(files, { setup(ctx) { ctx.i18n = key => key; } });
  const notice = {};
  const run = code => vm.runInContext(code, page);
  page.writeHash = page.refreshLayoutButton = page.renderActive = page.refreshWorkspaceEditor = () => {};
  page.activeWorkspacePoll = 0;
  page.i18n = key => key;
  page.$ = () => notice;
  return { page, run, notice };
}

test("a non-conflict launch bind makes one POST and surfaces one error", async () => {
  const { page, run } = workspacePage();
  let posts = 0;
  page.api = async (_, body) => {
    assert.equal(body.ops[0].op,"bind-lease");
    posts++;
    throw Object.assign(new Error("write failed"), {status:500});
  };
  run(`applyWorkspaces({generation:"g",revision:1,boards:[]}); workspaceHost = "host";`);
  await assert.rejects(page.bindWorkspaceLaunch({lease:"i",generation:"g",attempt:"a"},"tab"),/write failed/);
  assert.equal(posts,1);
});

test("a board deleted during launch reports that the terminal started unassigned", async () => {
  const { page, run, notice } = workspacePage();
  run(`applyWorkspaces({generation:"g",revision:2,boards:[]}); workspaceHost = "host";`);
  page.api = async () => ({generation:"g",revision:2,boards:[],results:[{unassigned:true}]});
  await page.bindWorkspaceLaunch({lease:"i",generation:"g",attempt:"a"},"tab");
  assert.equal(notice.textContent,"workspace.launchUnassigned");
});

test("workspace recovery adopts lower or equal revisions and drops late results from the old generation", async () => {
  for (const revision of [3, 8]) {
    const { page, run } = workspacePage();
    const old = { generation: "old", revision: 8, boards: [board("old")] };
    const recovered = { generation: "new", revision, recovery: "restored", boards: [board("recovered")] };
    assert.equal(page.applyWorkspaces(old), true);
    let release;
    page.api = (_, body) => {
      assert.equal(body.generation, old.generation);
      return new Promise(resolve => { release = resolve; });
    };
    const pending = page.commitWorkspaceOps([]);
    assert.equal(page.applyWorkspaces(recovered), true);
    release({ ...old, revision: 9 });
    await assert.rejects(pending, /workspace\.stale/);
    assert.equal(page.applyWorkspaces({ ...old, revision: 10 }), false);
    assert.equal(run("workspaceBoards()[0].id"), "recovered");
    await assert.rejects(page.commitWorkspaceOps([], old.generation), /workspace\.stale/);
    page.api = async (_, body) => {
      assert.equal(body.generation, "new");
      assert.equal(body.ops[0].name, "saved");
      return { generation: "new", revision: revision + 1, boards: [board("saved")] };
    };
    await page.commitWorkspaceOps([{op:"rename",name:"saved",board:"recovered",from:"Recovered"}]);
    assert.equal(run("workspaceBoards()[0].id"), "saved");
  }
});

test("workspace recovery remembers the last 20 retired generations", () => {
  const { page, run } = workspacePage();
  for (let index = 0; index <= 25; index++) {
    assert.equal(page.applyWorkspaces({ generation: `generation-${index}`, revision: 1, boards: [] }), true);
  }
  assert.deepEqual(JSON.parse(run("JSON.stringify([...retiredWorkspaceGenerations])")),
    Array.from({ length: 20 }, (_, index) => `generation-${index + 5}`));
  assert.equal(page.applyWorkspaces({ generation: "generation-5", revision: 2, boards: [] }), false);
});

test("identical workspace polls preserve the active view and manager history", async () => {
  const page = loadPage(["workspaces.js","workspace-binding.js","workspace-history.js","workspace-manager.js","workspace-editor.js"]);
  const run = code => vm.runInContext(code, page);
  let activeRenders = 0;
  let managerRenders = 0;
  let gets = 0;
  page.activeSessions = [];
  page.activeWorkspacePoll = 0;
  page.refreshLayoutButton = () => {};
  page.renderActive = () => { activeRenders++; };
  page.recordManagerRender = () => { managerRenders++; };
  page.api = async () => {
    gets++;
    return { generation: "recovered", revision: 3, boards: [], recovery: "restored" };
  };
  run(`manager = {};
    drawWorkspacePool = recordManagerRender;
    drawWorkspaceBoards = paintWorkspaceSelection = () => {};`);
  await page.syncWorkspaces();
  run("workspaceUndoStack.push('undo'); workspaceRedoStack.push('redo');");
  await page.syncWorkspaces();
  await page.syncWorkspaces();
  assert.deepEqual({ gets, activeRenders, managerRenders }, { gets: 3, activeRenders: 1, managerRenders: 1 });
  assert.equal(run("JSON.stringify([workspaceUndoStack,workspaceRedoStack])"), '[["undo"],["redo"]]');
});

test("fetchWorkspaces drops a GET started before the generation changed", async () => {
  const { page, run } = workspacePage();
  page.applyWorkspaces({ generation: "initial", revision: 5, boards: [board("initial")] });
  let release;
  page.api = () => new Promise(resolve => { release = resolve; });
  const pending = page.fetchWorkspaces();
  page.applyWorkspaces({ generation: "current", revision: 3, boards: [board("current")] });
  // This intermediate generation has never been applied, so it is absent from the retired set.
  release({ generation: "intermediate", revision: 4, boards: [board("intermediate")] });
  assert.equal(await pending, false);
  assert.equal(run("workspaceState.generation"), "current");
  assert.equal(run("workspaceBoards()[0].id"), "current");
});

test("a same-revision workspace GET clears the notice and a stale response cannot restore it", async () => {
  const { page, run } = workspacePage();
  const layout = { generation: "current", revision: 5, boards: [board("current")] };
  const recovered = { ...layout, recovery: "restored" };
  page.applyWorkspaces(recovered);
  page.api = async () => layout;
  assert.equal(await page.fetchWorkspaces(), true);
  assert.equal(run("workspaceState.recovery"), null);
  assert.equal(page.applyWorkspaces(recovered), false);
  assert.equal(run("workspaceState.recovery"), null);
});

test("Quick Jump opens the workspace assigned to an OpenCode placeholder tab", async () => {
  const { page, run } = workspacePage(["workspaces.js","workspace-binding.js","jump.js","workspace-editor.js","workspace-manager.js"]);
  page.activeSessions = [{ session_id: "opencode-tab-42", service_placeholder: true, title: "OpenCode fixture" }];
  page.recentClosed = [];
  page.STATUS = { idle: {} };
  page.hostWorkspaceInstances = new Map([[42, "fixture-instance"]]);
  page.tabFor = () => 42;
  page.state = { view: "active" };
  page.$ = () => null;
  page.CSS = { escape: value => value };
  page.applySelection = () => {};
  let selected;
  page.selectWorkspace = id => { selected = id; };
  run(`applyWorkspaces({revision:1,boards:[{id:"team",slots:[{item:"i",tab:"fixture-instance",host:null}]}]});
    chooseWorkspace = selectWorkspace;
    jumpTo(jumpSources()[0]);`);
  assert.equal(selected, "team");
  assert.equal(run("workspaceRef(activeSessions[0])"), "atlas-tab:fixture-instance");
  assert.equal(run("JSON.stringify(workspaceNewItem(activeSessions[0]).new)"),
    '{"host":null,"tab":"fixture-instance","session":null}');
  assert.equal(run('workspaceHost = "fixture-host"; JSON.stringify(workspaceNewItem(activeSessions[0]).new)'),
    '{"host":"fixture-host","tab":"fixture-instance","session":null}');
  page.hostWorkspaceInstances.clear();
  assert.equal(run("workspaceSessionId(activeSessions[0])"), null);
  assert.equal(run("workspaceNewItem(activeSessions[0])"), null);
  assert.equal(run(`JSON.stringify(draftWorkspaceOps(null,"team",{c:1,r:1},
    [{session:activeSessions[0]}],new Map()))`), '[{"op":"create","name":"team","columns":1,"rows":1}]');
  let assigned = 0;
  page.recordWorkspaceOps = async () => { assigned++; };
  await run(`applyWorkspaces({revision:2,boards:[{id:"team",name:"Team",columns:1,rows:1,slots:[null]}]});
    manager = {status:{},dialog:{querySelector: () => null}};
    managerMove(activeSessions[0].session_id, "team", 0);`);
  assert.equal(assigned, 0);
});

function stripPage() {
  const handlers = new Map();
  const nodes = new Map();
  const { page, run } = workspacePage(["active-cards.js", "workspaces.js", "workspace-bar.js"]);
  page.document.activeElement = null;
  const button = () => ({
    dataset: {}, setAttribute() {}, addEventListener() {},
    focus() { page.document.activeElement = this; },
    getBoundingClientRect() { return { left: 0, right: 100 }; },
  });
  const strip = {
    scrollWidth: 700, clientWidth: 300, scrollLeft: 0, children: [],
    addEventListener(type, listener, options) {
      assert.equal(type, "wheel");
      assert.equal(options.passive, false);
      assert.equal(handlers.has(type), false);
      handlers.set(type, listener);
    },
    replaceChildren(...children) { this.children = children; page.document.activeElement = null; },
    getBoundingClientRect() { return { left: 0, right: 300 }; },
  };
  for (const sel of ["#workspace-prev", "#workspace-next"]) nodes.set(sel, { ...button(), hidden: true });
  const container = { clientWidth: 320 };
  nodes.set("#workspace-strip", container);
  nodes.set("#workspace-tabs", strip);
  nodes.set("#active", { classList: { toggle() {} } });
  nodes.set("#workspace-actions", { replaceChildren() {} });
  nodes.set("#workspace-attention", {});
  nodes.set("#workspace-history", {});
  nodes.set("#workspace-recovery", {});
  page.$ = sel => nodes.get(sel);
  page.el = button;
  page.bindWorkspaceTabMenu = () => {};
  page.activeSessions = page.recentClosed = [];
  page.ResizeObserver = class { constructor(callback) { page.resizeStrip = callback; } observe() {} };
  run(`applyWorkspaces({revision:1,boards:[{id:"team",name:"Team",slots:[]}]}); renderWorkspaceBar();`);
  return { page, run, strip, handlers, nodes, container };
}

test("workspace strip maps vertical wheel input and leaves zoom and wheel at the edges alone", () => {
  const { strip, handlers } = stripPage();
  const listener = handlers.get("wheel");
  assert.equal(typeof listener, "function");
  function wheel(deltaY, overrides = {}) {
    let canceled = false;
    listener({ deltaX: 0, deltaY, deltaMode: 0, cancelable: true,
      preventDefault() { canceled = true; }, ...overrides });
    return canceled;
  }
  assert.equal(wheel(-480), false);
  assert.equal(wheel(32, { deltaX: 40 }), false);
  assert.equal(wheel(480, { ctrlKey: true }), false);
  assert.equal(wheel(480, { metaKey: true }), false);
  assert.equal(wheel(2, { deltaMode: 1 }), true);
  assert.equal(strip.scrollLeft, 32);
  assert.equal(wheel(1, { deltaMode: 2 }), true);
  assert.equal(strip.scrollLeft, 332);
  assert.equal(wheel(480), true);
  assert.equal(strip.scrollLeft, 400);
  assert.equal(wheel(480), false);
  assert.equal(wheel(-480), true);
  assert.equal(strip.scrollLeft, 0);
});

test("workspace strip updates its overflow controls and restores board button focus", () => {
  const { page, run, strip, nodes, container } = stripPage();
  assert.equal(nodes.get("#workspace-prev").hidden, false);
  assert.equal(nodes.get("#workspace-next").hidden, false);
  container.clientWidth = strip.clientWidth = 800;
  page.resizeStrip();
  assert.equal(nodes.get("#workspace-prev").hidden, true);
  assert.equal(nodes.get("#workspace-next").hidden, true);
  strip.children[1].focus();
  run(`applyWorkspaces({revision:2,boards:[{id:"team",name:"Renamed",slots:[]}]}); renderWorkspaceBar();`);
  assert.equal(page.document.activeElement, strip.children[1]);
});

test("a loading OpenCode composer permits a grid redraw and keeps its selection", () => {
  const page = loadPage();
  const run = code => vm.runInContext(code, page);
  page.CSS = { escape: value => value };
  page.Event = Event;
  const composer = { querySelector: selector => selector.includes("[data-loading]") ? {} : null };
  const focused = {
    closest: selector => selector === "#active-grid .answer" ? composer : null,
    matches: () => false, tagName: "TEXTAREA", dataset: { id: "oc" },
    selectionStart: 1, selectionEnd: 2, selectionDirection: "backward", scrollTop: 5,
  };
  let selection;
  let redraws = 0;
  const replacement = {
    value: "/mo",
    focus() { page.document.activeElement = this; },
    setSelectionRange(...args) { selection = args; },
    dispatchEvent() {},
  };
  const grid = {
    contains: node => node === focused, replaceChildren() { redraws++; },
    querySelectorAll: () => [], querySelector: () => replacement,
  };
  const other = page.document.querySelector("#other");
  page.document.querySelector = selector => selector === "#active-grid" ? grid : other;
  page.document.activeElement = focused;
  run(`state.view = "active";
    activeSessions = [{ session_id: "oc", agent: "opencode" }];
    arrangeActive = () => ({visible:activeSessions});
    workspaceState.id = "team";
    workspaceState.boards = [{ id:"team", slots:[] }];
    workspaceSessions = () => activeSessions;
    renderWorkspaceBar = refreshFilterButtons = mountCardPanels = fitBringBack =
      watchBringBack = applySelection = workspaceGrid = () => {};
    renderActive(null, true);`);
  assert.equal(redraws, 1);
  assert.equal(page.document.activeElement, replacement);
  assert.deepEqual(selection, [1, 2, "backward"]);
});
