import { api, expect, ids, run, test } from "./fixtures.mjs";


async function send(frame, ops, generation) {
  return frame.evaluate(async ({ops,generation}) => {
    const current = await window.api("/api/workspaces");
    return window.api("/api/workspaces/ops", {generation:generation ?? current.generation,ops});
  }, {ops,generation});
}

async function setup(page, name, slots = []) {
  const data = await send(page, [{op:"create",name,columns:2,rows:1}]);
  const board = data.boards.find(b => b.name === name).id;
  if (slots.length) await send(page, [{op:"assign",changes:slots.map((value,index) =>
    ({board,index,expect:null,value:{new:value}}))}]);
  return board;
}

async function drop(page, board) {
  if (board) await send(page, [{op:"delete",board}]);
}

async function hostPage(page, lang, board, snapshot, host, options = {}) {
  await page.route("**/api/active?*", route => route.fulfill({json:snapshot}));
  await page.route("**/api/active", route => route.fulfill({json:snapshot}));
  await page.route("**/phase2-host", route => route.fulfill({contentType:"text/html",body:`<!doctype html>
    <script>
    window.payload = ${JSON.stringify({workspaceHost:host, workspaceInstances:[], restoreCandidates:[],
      launchAttempts:1,groups:true,tabs:[],...options})};
    window.attempts = new Map();
    window.opens = 0;
    addEventListener("message", ({data,source}) => {
      const reply = result => source.postMessage({source:"session-atlas-host", ...result}, location.origin);
      if (data.type === "list-tabs") reply({type:"tabs", ...payload});
      if (data.type === "list-restorable") reply({type:"restorable", ready:true, sessions:payload.offers || []});
      if (data.type === "new-session" || data.type === "resume") {
        const instance = "opened-" + ++window.opens;
        payload.workspaceInstances.push(instance);
        window.attempts.set(data.attempt,instance);
        if (!payload.delay) reply({type:"launch-result",request:data.launchRequest,ok:true,instance});
      }
      if (data.type === "check-launch") {
        const instance = window.attempts.get(data.attempt);
        reply({type:"launch-result",request:data.launchRequest,ok:!!instance,instance,unknown:!instance});
      }
    });
    </script><iframe src="/?lang=${lang}#view=active${board ? "&ws="+board : ""}"></iframe>`}));
  await page.goto(run.base + "/phase2-host");
  const frame = page.frames().find(f => f.parentFrame());
  await frame.waitForLoadState();
  return frame;
}

const position = (frame, index = 0) => frame.locator(`.workspace-grid [data-workspace-slot="${index}"]`);
const snapshot = async sessions => ({...(await api("/api/active")),sessions});
const stored = async board => (await api("/api/workspaces")).boards.find(b => b.id === board);

test("deferred tab keeps its slot blocked before the agent is live", async ({page,open,lang}) => {
  await open("active");
  const board = await setup(page,"Deferred",[{tab:"later",host:"vault"}]);
  try {
    const frame = await hostPage(page,lang,board,await snapshot([]),"vault",{workspaceInstances:["later"]});
    await expect(position(frame)).toContainText(/Waiting for the session|Ожидаем сессию/);
    await expect(position(frame).getByRole("button",{name:/Release slot|Освободить место/})).toBeVisible();
  } finally { await drop(page.frames().find(f => f.parentFrame()),board); }
});

test("exited tabs can release their slots from the grid and manager", async ({page,open,lang}) => {
  await open("active");
  const board = await setup(page,"Exited tabs",[
    {tab:"exited-grid",host:"vault",session:"ended-grid"}, {tab:"exited-manager",host:"vault",session:"ended-manager"},
  ]);
  const frame = await hostPage(page,lang,board,await snapshot([]),"vault",{
    workspaceInstances:["exited-grid","exited-manager"],
  });
  const name = lang === "ru" ? "Освободить место" : "Release slot";
  try {
    const gridRelease = position(frame).getByRole("button",{name,exact:true});
    await expect(gridRelease).toBeVisible();
    await gridRelease.click();
    await expect.poll(async () => (await stored(board)).slots[0]).toBeNull();
    await frame.getByRole("button",{name:/Manage workspaces|Настроить воркспейсы/}).click();
    const managerSlot = frame.locator(`.ws-manager [data-board="${board}"] [data-slot="1"]`);
    const managerRelease = managerSlot.getByRole("button",{name,exact:true});
    await expect(managerRelease).toBeVisible();
    await managerRelease.click();
    await expect.poll(async () => (await stored(board)).slots[1]).toBeNull();
    expect(await page.evaluate(() => window.payload.workspaceInstances)).toEqual(["exited-grid","exited-manager"]);
  } finally { await drop(frame,board); }
});

for (const [agent,sid] of [["claude",ids.claudeMain],["codex",ids.codexLive]]) {
  test(`${agent} restore binds new instance before the live card arrives`, async ({page,open,lang}) => {
      await open("active");
    const board = await setup(page,"Restore "+agent,[{session:sid,tab:"closed",host:"vault"}]);
    const frame = await hostPage(page,lang,board,await snapshot([]),"vault",{
      restoreCandidates:[sid], offers:[{session_id:sid,title:"Restore me",agent}],
    });
    try {
      await expect(position(frame)).toContainText(/Waiting to restore|Ожидает восстановления/);
      await frame.locator("#restore-banner button.primary").click();
      await expect.poll(async () => (await stored(board)).slots[0].tab).toBe("opened-1");
      await expect(position(frame).locator(".acard")).toHaveCount(0);
    } finally { await drop(frame,board); }
  });
}

async function launch(frame) {
  await frame.locator(".newsess").click();
  await frame.locator("#ns-dir").fill(run.corpus.cwds.billing);
  await frame.locator("#ns-go").click();
}

test("iframe reload checks the same pending launch attempt", async ({page,open,lang}) => {
  await open("active");
  const board = await setup(page,"Reload launch");
  const frame = await hostPage(page,lang,board,await snapshot([]),"vault",{delay:true});
  try {
    await launch(frame);
    await expect.poll(() => page.evaluate(() => window.opens)).toBe(1);
    await frame.evaluate(() => location.reload());
    await frame.getByRole("button",{name:/Check again|Проверить снова/}).click();
    await expect.poll(async () => (await stored(board)).slots[0]?.tab).toBe("opened-1");
    expect(await page.evaluate(() => window.opens)).toBe(1);
  } finally { await drop(frame,board); }
});

test("two clients place independently on one board", async ({page,open,context}) => {
  await open("active");
  const second = await context.newPage();
  await second.goto(run.base);
  const board = await setup(page,"Concurrent");
  try {
    const generation = (await api("/api/workspaces")).generation;
    await Promise.all([page,second].map((client,index) => send(client, [{op:"assign",changes:[
      {board,index,expect:null,value:{new:{session:"placed-"+index}}},
    ]}], generation)));
    expect((await stored(board)).slots.map(s => s.session)).toEqual(["placed-0","placed-1"]);
  } finally { await drop(page,board); await second.close(); }
});

test("resize drops a lease and a late terminal is reported as unassigned", async ({page,open,lang}) => {
  await open("active");
  const board = await setup(page,"Resize lease",[{tab:"occupied",host:"vault"}]);
  const frame = await hostPage(page,lang,board,await snapshot([]),"vault",{delay:true,workspaceInstances:["occupied"]});
  try {
    await launch(frame);
    await expect.poll(() => page.evaluate(() => window.opens)).toBe(1);
    const lease = (await stored(board)).slots[1];
    await send(frame,[{op:"resize",board,columns:1,rows:1,drop:[lease.item]}]);
    await frame.evaluate(() => location.reload());
    await frame.getByRole("button",{name:/Check again|Проверить снова/}).click();
    await expect(frame.locator("#workspace-notice")).toHaveText(/left unassigned|осталась без воркспейса/);
  } finally { await drop(frame,board); }
});

test("old catalog build sees reload prompt and cannot write", async ({page,open}) => {
  await page.route("**/api/workspaces", async route => {
    const response = await route.fetch();
    await route.fulfill({response,json:{...(await response.json()),build:"other-build"}});
  });
  await open("active");
  await expect(page.locator("#workspace-recovery")).toContainText(/Atlas was updated|Atlas обновился/);
  await expect(page.locator("#workspace-actions button").first()).toBeDisabled();
});

test("two hosts and a clear keep the right terminal slot and one card", async ({page,open,lang,context}) => {
  await open("active");
  const active = await api("/api/active");
  const before = active.sessions.find(s => s.session_id === ids.claudeLive);
  const after = {...before,session_id:"after-clear",ancestors:[55001]};
  const board = await setup(page,"Host scope",[{host:"one",tab:"same",session:before.session_id},{session:after.session_id,host:"one",tab:"closed"}]);
  const second = await context.newPage();
  const tabs = [{ptyPid:55001,instance:"same"}];
  const fixture = await snapshot([after]);
  try {
    const other = await hostPage(second,lang,board,fixture,"two",{workspaceInstances:["same"],tabs});
    await other.evaluate(() => window.loadActive());
    expect((await stored(board)).slots[0].session).toBe(before.session_id);
    const frame = await hostPage(page,lang,board,fixture,"one",{workspaceInstances:["same"],tabs});
    await expect(frame.locator('.workspace-grid .acard[data-workspace-slot="0"]')).toHaveCount(1);
    await expect(frame.locator(".workspace-grid .acard")).toHaveCount(1);
    await expect.poll(async () => (await stored(board)).slots.map(s => s.session)).toEqual([after.session_id,null]);
  } finally { await drop(page.frames().find(f => f.parentFrame()),board); await second.close(); }
});

test("group previews a session's old workspace and confirms the transfer", async ({page,open,lang}) => {
  await open("active");
  const data = await api("/api/active");
  const session = {...data.sessions.find(s => s.session_id === ids.claudeLive),ancestors:[55002]};
  const board = await setup(page,"Original workspace",[{session:session.session_id}]);
  const frame = await hostPage(page,lang,null,await snapshot([session]),"vault",{workspaceInstances:["one"],
    tabs:[{ptyPid:55002,instance:"one",group:{id:"team",name:"Transfer team",order:0}}]});
  try {
    await frame.evaluate(() => window.workspaceFromGroup("team",true));
    const editor = frame.locator("dialog[open]").last();
    await expect(editor).toContainText(/now in Original workspace|сейчас в Original workspace/);
    await expect(editor.getByRole("button",{name:/Move 1 session|Переместить 1/})).toBeVisible();
    expect((await stored(board)).slots[0].session).toBe(session.session_id);
    await editor.getByRole("button",{name:/Move 1 session|Переместить 1/}).click();
    await expect.poll(async () => (await stored(board)).slots[0]).toBeNull();
  } finally {
    await drop(frame,board);
    const created = (await api("/api/workspaces")).boards.find(b => b.name === "Transfer team");
    if (created) await drop(frame,created.id);
  }
});
