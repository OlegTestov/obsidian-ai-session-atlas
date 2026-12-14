import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadSrc, ROOT } from "./helpers/load-src.mjs";
import { integration, context, modals } from "./helpers/settings.mjs";
const model = loadSrc("settings-model");
const framework = loadSrc("integrations");
const { codexHook, codexHookCommand, OFF_FLAG } = loadSrc("codex-hook");
const { statusLine } = loadSrc("statusline");

test("integration installation leaves the running catalog payload alone", async () => {
  const { plugin } = context();
  const { RuntimeMethods } = loadSrc("runtime");
  plugin.extractRuntime = RuntimeMethods.prototype.extractRuntime;
  const script = "atlas/statusline.py";
  plugin.extractRuntime({ version: "old", files: { [script]: "old" } });
  plugin.embeddedPayload = () => ({ version: "new", files: { [script]: "new" } });
  const plan = await framework.planIntegration(plugin, statusLine, true);
  assert.equal(fs.readFileSync(path.join(plugin.runtimeDir(), ".version"), "utf8"), "old");
  assert.equal(fs.readFileSync(path.join(plugin.runtimeDir(), script), "utf8"), "old");
  assert.equal(fs.readFileSync(path.join(plugin.dataDir(), "terminal-runtime", script), "utf8"), "new");
  assert.ok(plan.entry.command.includes("/terminal-runtime/" + script));
});

test("runtime extraction preserves another process's pending rename", () => {
  const { plugin } = context();
  const { RuntimeMethods } = loadSrc("runtime");
  const dir = plugin.runtimeDir();
  const pending = path.join(dir, "scripts", "tab.zsh.tmp-12345");
  const stale = path.join(dir, "scripts", "retired.zsh");
  fs.mkdirSync(path.dirname(pending), { recursive: true });
  fs.writeFileSync(pending, "other extraction");
  fs.writeFileSync(stale, "retired");
  RuntimeMethods.prototype.extractRuntime.call(plugin, {
    version: "new", files: { "scripts/tab.zsh": "this extraction" },
  });
  assert.equal(fs.readFileSync(pending, "utf8"), "other extraction");
  assert.equal(fs.existsSync(stale), false);
});

test("integration confirmation rejects intervening edits and writes a private backup", async () => {
  const {tab,plugin,claude}=context();
  const file=path.join(claude,"settings.json");
  fs.writeFileSync(file,JSON.stringify({model:"fixture"}),{mode:0o644});
  const old=await framework.planIntegration(plugin,statusLine,true);
  await integration(tab,"claude").click();
  assert.match(modals.at(-1).contentEl.children[1].children[1].textContent,/^statusLine\n/);
  fs.writeFileSync(file,JSON.stringify({model:"edited during confirmation"}));
  await assert.rejects(framework.applyIntegration(plugin,statusLine,old),/changed/);
  assert.equal(JSON.parse(fs.readFileSync(file)).statusLine,undefined);
  const plan=await framework.planIntegration(plugin,statusLine,true);
  const result=await framework.applyIntegration(plugin,statusLine,plan);
  assert.equal(fs.statSync(result.backup).mode&0o777,0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(result.backup)),{model:"edited during confirmation"});
  assert.deepEqual(plugin.settings.integrations[statusLine.id],[{file:fs.realpathSync(file),entry:plan.entry}]);
  assert.equal(modals.at(-1).contentEl.children[2].textContent,"integration.backup");
  assert.equal(plan.backup,fs.realpathSync(file)+framework.BACKUP_SUFFIX);
  const installed=fs.readFileSync(file,"utf8");
  const remove=await framework.planIntegration(plugin,statusLine,false);
  assert.equal((await framework.applyIntegration(plugin,statusLine,remove)).backup,plan.backup);
  assert.equal(fs.readFileSync(plan.backup,"utf8"),installed);
  assert.deepEqual(fs.readdirSync(claude).sort(),["settings.json","settings.json.session-atlas.bak"]);
  await framework.applyIntegration(plugin,statusLine,await framework.planIntegration(plugin,statusLine,true));
  fs.unlinkSync(file);
  await integration(tab,"claude").click();
  await modals.at(-1).buttons.find(button=>button.text==="integration.remove").click();
  const forget=modals.at(-1);
  assert.deepEqual(forget.contentEl.children.map(node=>node.textContent),[plan.file,"integration.forget"]);
  await forget.buttons.at(-1).click();
  assert.equal(fs.existsSync(file),false);
  assert.deepEqual(plugin.settings.integrations[statusLine.id],[]);

});

for (const indent of ["    ","\t"]) {
  test(`integration preserves ${JSON.stringify(indent)} indentation and CRLF`, async () => {
    const {plugin,claude}=context();
    const file=path.join(claude,"settings.json");
    const initial={permissions:{allow:["fixture"]}};
    const serialize=value=>JSON.stringify(value,null,indent).replaceAll("\n","\r\n")+"\r\n";
    fs.writeFileSync(file,serialize(initial));
    const plan=await framework.planIntegration(plugin,statusLine,true);
    await framework.applyIntegration(plugin,statusLine,plan);
    assert.equal(fs.readFileSync(file,"utf8"),serialize({...initial,statusLine:plan.entry}));
    assert.equal(fs.readFileSync(plan.backup,"utf8"),serialize(initial));
  });
}

test("integration refuses lossy JSON and shows the exact entry without writing", async () => {
  const {tab,plugin,claude}=context();
  const file=path.join(claude,"settings.json");
  for (const original of [
    '{ "odd": 1e1, "escaped": "\\u0061" }',
    '{"duplicate":1,"duplicate":2}',
    '{"integer":9007199254740993}',
  ]) {
    fs.writeFileSync(file,original);
    await integration(tab,"claude").click();
    const modal=modals.at(-1);
    assert.ok(modal.contentEl.children.some(node=>node.textContent==="integration.manual"));
    const entry=modal.contentEl.children[1].children[1].textContent;
    assert.deepEqual(JSON.parse(entry.slice("statusLine\n".length)),
      statusLine.create(plugin,(await plugin.findPython()).path,plugin.runtimeDir(),file));
    assert.equal(modal.buttons.length,1);
    const plan=await framework.planIntegration(plugin,statusLine,true);
    await assert.rejects(framework.applyIntegration(plugin,statusLine,plan),/manual/);
    assert.equal(fs.readFileSync(file,"utf8"),original);
    assert.equal(fs.existsSync(file+framework.BACKUP_SUFFIX),false);
    assert.equal(plugin.settings.integrations,undefined);
  }
  fs.writeFileSync(file,'{ /* fixture JSONC */ "model": "fixture" }');
  await assert.rejects(framework.planIntegration(plugin,statusLine,true),/broken/);
});

test("legacy Codex adoption does not write harness files and an inert home A does not disable home B", async () => {
  const {plugin,root,codex}=context();
  const a=path.join(codex,"hooks.json"), b=path.join(root,"b","hooks.json");
  const runtime=plugin.runtimeDir();
  const python=process.env.ATLAS_TEST_PYTHON || "/usr/bin/python3";
  fs.symlinkSync(ROOT,runtime);
  plugin.findPython=async()=>({path:python});
  const old={type:"command",command:codexHookCommand(python,runtime,root),timeout:5};
  const group=entry=>({hooks:[entry]});
  const data={hooks:{PermissionRequest:[group(old),group({type:"command",command:"fixture"})]}};
  const bytes=JSON.stringify(data);
  fs.writeFileSync(a,bytes);
  const before=fs.statSync(a);
  fs.writeFileSync(path.join(root,OFF_FLAG),"legacy off");
  await framework.adoptIntegrations(plugin);
  assert.equal(fs.readFileSync(a,"utf8"),bytes);
  const after=fs.statSync(a);
  assert.deepEqual([after.ino,after.mtimeMs,after.ctimeMs],[before.ino,before.mtimeMs,before.ctimeMs]);
  assert.deepEqual(fs.readdirSync(codex),["hooks.json"]);
  assert.equal(plugin.settings.integrations[codexHook.id][0].file,fs.realpathSync(a));
  assert.equal(framework.integrationState(plugin,codexHook).state,"inert");
  delete plugin.shellInfo.CODEX_HOME;
  model.setAgentSetting(plugin.settings,"codex","home",path.dirname(b));
  plugin.settings.agents.codex=false;
  await framework.applyIntegration(plugin,codexHook,await framework.planIntegration(plugin,codexHook,true));
  assert.equal(framework.integrationState(plugin,codexHook,b).state,"ours");
  assert.equal(framework.integrationState(plugin,codexHook,a).state,"inert");
  const active=JSON.parse(fs.readFileSync(b)).hooks.PermissionRequest[0].hooks[0];
  const sid="019e0000-aaaa-7000-8000-00000000000a";
  const run=(entry,home)=>spawnSync("/bin/sh",["-c",entry.command],{
    env:{...process.env,CODEX_HOME:home},input:JSON.stringify({hook_event_name:"PermissionRequest",session_id:sid}),
  });
  assert.equal(run(old,codex).status,0);
  assert.equal(fs.existsSync(path.join(root,"codex-waits",sid+".json")),false);
  assert.equal(run(active,path.dirname(b)).status,0);
  assert.equal(fs.existsSync(path.join(root,"codex-waits",sid+".json")),true);
  const plan=await framework.planIntegration(plugin,codexHook,false,a);
  assert.equal(plan.inert,true);
  await framework.applyIntegration(plugin,codexHook,plan);
  assert.equal(fs.readFileSync(a,"utf8"),bytes);
  assert.equal(framework.integrationState(plugin,codexHook,b).state,"ours");
});

test("removing a moved Codex hook disables the install id embedded in its command", async () => {
  const {plugin,codex,root}=context();
  const runtime=plugin.runtimeDir();
  fs.symlinkSync(ROOT,runtime);
  plugin.findPython=async()=>({path:process.env.ATLAS_TEST_PYTHON || "/usr/bin/python3"});
  const install=await framework.planIntegration(plugin,codexHook,true);
  await framework.applyIntegration(plugin,codexHook,install);
  const recorded=plugin.settings.integrations[codexHook.id][0];
  assert.equal(recorded.file,install.file);
  assert.match(recorded.installId,/^[a-f0-9]{64}$/);
  const next=path.join(root,"moved");
  fs.renameSync(codex,next);
  delete plugin.shellInfo.CODEX_HOME;
  model.setAgentSetting(plugin.settings,"codex","home",next);
  const file=path.join(next,"hooks.json");
  const current=JSON.parse(fs.readFileSync(file));
  current.hooks.PermissionRequest.push({hooks:[{type:"command",command:"fixture"}]});
  fs.writeFileSync(file,JSON.stringify(current));
  const remove=await framework.planIntegration(plugin,codexHook,false);
  assert.equal(remove.inert,true);
  await framework.applyIntegration(plugin,codexHook,remove);
  assert.equal(framework.integrationState(plugin,codexHook).state,"inert");
  assert.equal(fs.readFileSync(path.join(root,OFF_FLAG+"-"+recorded.installId),"utf8"),"off");
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),current);
  const sid="019e0000-bbbb-7000-8000-00000000000b";
  assert.equal(spawnSync("/bin/sh",["-c",install.entry.command],{
    env:{HOME:root,PATH:"/usr/bin:/bin",CODEX_HOME:next},
    input:JSON.stringify({hook_event_name:"PermissionRequest",session_id:sid}),
  }).status,0);
  assert.equal(fs.existsSync(path.join(root,"codex-waits",sid+".json")),false);
});

test("model migration and manual selection match the server vectors and survive a downgrade", () => {
  const { RuntimeMethods } = loadSrc("runtime");
  const cases = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/fixtures/ai-model-choice.json")));
  for (const { config, models, manual, downgrade } of cases) {
    const { plugin } = context();
    const runtime = Object.assign(new RuntimeMethods(), {
      settings: plugin.settings, dataDir: plugin.dataDir, getVaultPath: () => null, lang: () => "en",
    });
    const saved = runtime.writeServerConfig(config);
    assert.deepEqual(runtime.writeServerConfig(), saved);
    assert.deepEqual(model.manualAgentChoice(saved), manual);
    for (const [kind, expected] of Object.entries(models)) {
      const actual = model.agentAISettings(saved, kind);
      for (const [key, value] of Object.entries(expected)) assert.deepEqual(actual[key], value);
    }
    if (downgrade) {
      // 2.23.3 derives its manual backend solely from the legacy OpenCode model.
      const legacyModel = saved.opencode_ai_model?.trim();
      assert.equal(legacyModel ? "opencode" : "same", downgrade);
      if (models.claude?.handoff) assert.deepEqual(saved.models.handoff, models.claude.handoff);
    }
  }
});
