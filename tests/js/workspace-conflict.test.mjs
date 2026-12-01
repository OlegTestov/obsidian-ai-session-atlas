import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { loadPage } from "./helpers/page.mjs";

test("a stale workspace delete and retry preserves the last workspace", async () => {
  const page = loadPage(["workspaces.js","workspace-binding.js","workspace-history.js","workspace-editor.js"]);
  const run = code => vm.runInContext(code, page);
  const boards = ["stale","last"].map(id => ({id,name:id,slots:[]}));
  page.initial = {generation:"g",revision:1,boards};
  const shared = {generation:"g",revision:2,boards:[boards[1]]};
  let rendered = "";
  const writes = [];
  page.refreshLayoutButton = page.refreshWorkspaceEditor = page.writeHash = () => {};
  page.renderActive = () => { rendered = run("workspaceBoards().map(x => x.id).join(',')"); };
  page.api = async (_, body) => {
    writes.push(body.ops[0].board);
    throw Object.assign(new Error("conflict"),{status:409,snapshot:shared});
  };
  page.i18n = key => key;
  page.el = () => ({});
  run("applyWorkspaces(initial)");
  run("confirmWorkspaceAction = (_a,_b,_c,action) => globalThis.confirmDelete = action");
  page.staleBoard = boards[0];
  run("confirmWorkspaceDeletion(staleBoard,{failed:() => {}})");
  await page.confirmDelete();
  await page.confirmDelete();
  assert.equal(rendered,"last");
  assert.deepEqual(writes,["stale","stale"]);
  assert.deepEqual(JSON.parse(run("JSON.stringify(workspaceBoards())")),shared.boards);
});

test("refreshing from a workspace launch conflict immediately renders the new revision", async () => {
  const page = loadPage(["workspaces.js","workspace-binding.js","workspace-launch.js"]);
  const run = code => vm.runInContext(code,page);
  let activeRenders = 0;
  let editorRenders = 0;
  page.renderActive = () => { activeRenders++; };
  page.refreshWorkspaceEditor = () => { editorRenders++; };
  page.refreshLayoutButton = page.writeHash = () => {};
  page.activeSessions = [];
  page.i18n = key => key;
  page.api = async () => {
    throw Object.assign(new Error("conflict"),{status:409,snapshot:{generation:"g",revision:2,boards:[]}});
  };
  run(`applyWorkspaces({generation:"g",revision:1,boards:[{id:"gone",slots:[null]}]});`);
  await assert.rejects(run('reserveWorkspaceLaunch(workspaceBoard("gone"),"attempt")'),/conflict/);
  assert.deepEqual([activeRenders,editorRenders],[1,1]);
  assert.equal(run("workspaceBoards().length"),0);
});
