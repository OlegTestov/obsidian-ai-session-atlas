import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { loadSrc, ROOT } from "./helpers/load-src.mjs";
import { context, controls, definitionFor, Element, settled, translate, notices, modals } from "./helpers/settings.mjs";
import { requireAppVersion } from "../../tools/live/obsidian-checks.mjs";

const model = loadSrc("settings-model");
const { previewAgentLaunch } = loadSrc("settings-preview");
const framework = loadSrc("integrations");
const { codexHook, codexHookCommand, OFF_FLAG } = loadSrc("codex-hook");
const { statusLine } = loadSrc("statusline");

test("2.23.3 data.json shapes and all persisted keys survive two migrations", () => {
  const saved = JSON.parse(fs.readFileSync(path.join(ROOT,"tests/fixtures/settings-2.23.3.json")));
  const migrated = model.migrateSettings(saved);
  assert.deepEqual(migrated, saved);
  assert.deepEqual(model.migrateSettings(migrated), migrated);
  for (const id of ["claude", "codex", "opencode"]) {
    assert.equal(model.agentSetting(migrated, {}, id, "args"), saved.agentArgs[id]);
    assert.equal(model.agentSetting(migrated, { claude_bin:"/old/claude",codex_bin:"/old/codex" }, id, "bin"), "");
  }
  assert.equal(model.agentSetting(migrated, {}, "codex", "home"), saved.codexHome);
  assert.equal(model.agentSetting(migrated, {}, "opencode", "home"), saved.opencodeHome);
  assert.equal(model.agentSetting(migrated, {opencode_home:""}, "opencode", "home"), "");
  model.setAgentSetting(migrated, "codex", "args", "");
  model.setAgentSetting(migrated, "codex", "home", "");
  assert.equal(model.agentSetting(model.migrateSettings(migrated), { codexHome: "/legacy" },"codex","home"), "");
  assert.equal(model.agentSetting(migrated, {},"codex","args"), "");
  const legacy = {opencode_ai_model:"fixture/model"};
  assert.equal(model.manualAgentChoice(legacy),"opencode");
  assert.equal(model.manualAgentChoice({...legacy,opencode_ai_model:""}),"same");
  assert.equal(model.manualAgentChoice({...legacy,manual_ai_agent:"same"}),"same");
});

test("per-agent AI settings project old keys and keep explicit resets", () => {
  const legacy = { models: { classification: ["fixture", "high"] }, force_1m: true,
    codex_model: ["fixture-codex", "low"], opencode_ai_model: "fixture/provider" };
  assert.deepEqual(model.agentAISettings(legacy, "claude"), { classification: ["fixture", "high"], force_1m: true });
  assert.deepEqual(model.agentAISettings(legacy, "codex"), { model: ["fixture-codex", "low"] });
  const saved = { ...legacy, agents: { opencode: { ai: { model: "" } } } };
  assert.equal(model.manualAgentChoice(saved), "same");
  assert.deepEqual(model.agentAISettings(JSON.parse(JSON.stringify(saved)), "opencode"), { model: "" });
});

test("manual AI follows the legacy model until an explicit selection is saved", async () => {
  const {tab,plugin,config,root}=context();
  const {RuntimeMethods}=loadSrc("runtime");
  const runtime=Object.assign(new RuntimeMethods(), {
    settings: plugin.settings, dataDir:()=>root, getVaultPath:()=>null, lang:()=>"en",
  });
  const persisted=runtime.writeServerConfig({opencode_ai_model:"fixture/model"});
  assert.equal(Object.hasOwn(persisted,"manual_ai_agent"),false);
  assert.equal(model.manualAgentChoice(persisted),"opencode");
  assert.deepEqual(persisted.agents.opencode.ai, { model: "fixture/model" });
  assert.deepEqual(runtime.writeServerConfig(), persisted);
  const reset = runtime.writeServerConfig({ ai_agent: "claude", models: { handoff: ["opus", "high"] },
    agents: { claude: { ai: { handoff: ["sonnet", "low"] } }, opencode: { ai: { model: "" } } } });
  assert.equal(reset.opencode_ai_model, "");
  assert.equal(reset.ai_agent, "claude");
  assert.deepEqual(reset.models.handoff, ["sonnet", "low"]);
  assert.equal(model.manualAgentChoice(reset),"same");
  assert.deepEqual(runtime.writeServerConfig(), reset);

  const picker=()=>definitionFor(tab,"ai.manualAgent");
  for (const invalid of ["","fixture",null]) {
    config.opencode_ai_model=invalid;
    assert.equal(Object.hasOwn(picker().control.options,"opencode"),false);
    await tab.setControlValue(picker().control.key,"opencode");
    assert.equal(config.manual_ai_agent,undefined);
  }
  config.opencode_ai_model="fixture/model";
  assert.equal(picker().control.options.opencode,"OpenCode");
  assert.equal(controls(picker()).value(),"opencode");
  await tab.setControlValue(picker().control.key,"codex");
  await tab.setControlValue(picker().control.key,"opencode");
  assert.equal(config.manual_ai_agent,"opencode");
  const field=controls(definitionFor(tab,"ai.openCodeModel","opencode"));
  await field.type("");await field.blur();
  assert.equal(Object.hasOwn(picker().control.options,"opencode"),false);
  assert.equal(tab.getControlValue(picker().control.key),"same");
});

test("the legacy Codex folder agrees across the page, resolver and server config", async () => {
  const {tab,plugin,codex}=context();
  const {launchAgentSettings}=loadSrc("agent-resolver");
  const {RuntimeMethods}=loadSrc("runtime");
  delete plugin.shellInfo.CODEX_HOME;
  plugin.settings.codexHome=codex;
  assert.equal(controls(definitionFor(tab,"agentSettings.home","codex")).value(),codex);
  plugin.serverPython=process.env.ATLAS_TEST_PYTHON || "/usr/bin/python3";
  const request=()=>launchAgentSettings(plugin,"codex",ROOT);
  assert.equal((await request()).launchHome,codex);
  plugin.lang=()=>"en";
  plugin.getVaultPath=()=>null;
  plugin.configPath=()=>path.join(plugin.dataDir(),"config.json");
  const written=RuntimeMethods.prototype.writeServerConfig.call(plugin);
  assert.equal(written.codexHome,codex);
  assert.equal((await request()).launchHome,written.codexHome);
  assert.equal(framework.integrationFile(plugin,codexHook),path.join(codex,"hooks.json"));
});

test("OpenCode profile validation inherits the catalog's discovery environment", async () => {
  const {plugin,root}=context();
  const {agentSettingsStatus}=loadSrc("agent-resolver");
  const runtime=path.join(root,"terminallib");
  fs.mkdirSync(runtime);
  fs.symlinkSync(path.join(ROOT,"atlas"),path.join(runtime,"atlas"));
  plugin.agentScriptPath=()=>path.join(runtime,"scripts","launcher.zsh");
  plugin.serverPython=path.join(root,"resolver-stub");
  plugin.lang=()=>"ru";
  const config=path.join(root,"login-config"), active=path.join(root,"active-state");
  plugin.shellProbe=async()=>({XDG_CONFIG_HOME:config,XDG_STATE_HOME:path.join(root,"login-state")});
  plugin.serverEnvExtra={XDG_STATE_HOME:active};
  fs.writeFileSync(plugin.serverPython,`#!/bin/sh
printf '{"config":"%s","state":"%s"}' "$XDG_CONFIG_HOME" "$XDG_STATE_HOME"
`,{mode:0o700});
  assert.deepEqual(await agentSettingsStatus(plugin,"opencode",root),{config,state:active});
});

async function typeKeys(field, value) {
  let draft = "";
  const inputs = [];
  for (const key of value) inputs.push(field.type(draft += key));
  await Promise.all(inputs);
}

function catalogFixture(plugin, effects) {
  plugin.serverProcess=new EventEmitter();
  plugin.stopServer=()=>{
    const child=plugin.serverProcess;
    plugin.serverProcess=null;
    child.emit("exit",0);
    effects.push("stop");
  };
  plugin.ensureServer=async ()=>{
    plugin.serverProcess=new EventEmitter();
    effects.push("restart");
    return true;
  };
  plugin.atlasRequest=async (method,url,body)=>{
    effects.push([method,url,body]);return {status:200};
  };
}

test("typing a data folder saves once and restarts before requesting one scoped reindex", async () => {
  const {tab,plugin,saved,effects,root}=context();
  catalogFixture(plugin,effects);
  const home=controls(definitionFor(tab,"agentSettings.home","codex"));
  const folder=path.join(root,"new-codex");
  await typeKeys(home,folder);
  assert.equal(saved.length,0);
  assert.deepEqual(effects,[]);
  await home.blur();
  await home.blur();
  await tab.restartingForHome;
  await settled();
  assert.deepEqual(saved.map(data=>data.agentSettings.codex.home),[folder]);
  assert.deepEqual(effects,["config","stop","restart",["POST","/api/reindex",{agent:"codex"}],"refresh"]);
});

test("valid folder edits during an owned restart queue one follow-up for the latest folder", async () => {
  const {tab,plugin,config,effects,root}=context();
  catalogFixture(plugin,effects);
  const home=controls(definitionFor(tab,"agentSettings.home","codex"));
  const ensure=plugin.ensureServer;
  let release;
  const paused=new Promise(resolve=>{release=resolve;});
  plugin.ensureServer=async options=>{await paused;return ensure(options);};
  const folders=["first","second","final"].map(name=>path.join(root,name));
  for (const folder of folders) {
    await home.type(folder);
    await home.blur();
    assert.equal(config.agents.codex.home,folder);
  }
  assert.deepEqual(effects,["config","stop","config","config"]);
  const restarting=tab.restartingForHome;
  release();
  await restarting;
  const reindex=["POST","/api/reindex",{agent:"codex"}];
  assert.deepEqual(effects,["config","stop","config","config","restart",reindex,"stop","restart",reindex]);
  assert.equal(tab.restartingForHome,null);
});

test("invalid folder errors clear when the saved path is restored or a new path is accepted", async () => {
  const {tab,plugin,config,saved,effects,root}=context();
  catalogFixture(plugin,effects);
  const folder=path.join(root,"configured");
  config.agents={codex:{home:folder}};
  plugin.settings.agentSettings={codex:{home:path.join(root,"old")}};
  const home=controls(definitionFor(tab,"agentSettings.home","codex"));
  await home.type(folder);
  await home.blur();
  await settled();
  assert.deepEqual(effects,["config","refresh"]);
  await home.type("relative/path");
  await home.blur();
  assert.equal(home.error,"agentSettings.homeInvalid");
  assert.equal(config.agents.codex.home,folder);
  assert.equal(saved.length,1);
  assert.deepEqual(effects,["config","refresh"]);
  assert.equal(home.value(),folder);
  await home.focus();
  await home.blur();
  assert.equal(home.error,null);
  assert.equal(saved.length,1);

  await home.type("another/relative/path");
  await home.blur();
  assert.equal(home.error,"agentSettings.homeInvalid");
  const replacement=path.join(root,"replacement");
  await home.type(replacement);
  await home.blur();
  await tab.restartingForHome;
  assert.equal(home.error,null);
  assert.equal(config.agents.codex.home,replacement);
});

test("a folder edit reindexes only its agent on the external catalog after saving", async () => {
  const {tab,plugin,effects,root}=context();
  catalogFixture(plugin,effects);
  plugin.serverProcess=null;
  const home=controls(definitionFor(tab,"agentSettings.home","codex"));
  const folder=path.join(root,"new-codex");
  const request=plugin.atlasRequest;
  plugin.atlasRequest=(...args)=>{
    assert.equal(plugin.readServerConfig().agents.codex.home,folder);
    return request(...args);
  };
  await home.type(folder);
  await home.blur();
  await tab.restartingForHome;
  await settled();
  assert.deepEqual(effects,["config",["POST","/api/reindex",{agent:"codex"}],"refresh"]);
  assert.equal(plugin.serverProcess,null);
});

test("a folder edit with the catalog down defers reindex to the next start", async () => {
  const {tab,plugin,effects,root}=context();
  catalogFixture(plugin,effects);
  plugin.serverProcess=null;
  plugin.healthInfo=async()=>null;
  const home=controls(definitionFor(tab,"agentSettings.home","codex"));
  await home.type(path.join(root,"new-codex"));
  await home.blur();
  await tab.restartingForHome;
  await settled();
  assert.deepEqual(effects,["config","refresh"]);
  assert.equal(notices.at(-1),"setup.reindexNextStart");
});

test("Diagnostics Restart replaces an Atlas server left by an older build", async t => {
  const {tab,plugin,root,open}=context({rendering:true});
  const {RuntimeMethods}=loadSrc("runtime");
  const calls=[];
  const child=new EventEmitter();
  let health={app:"session-atlas",version:"older"};
  const python={path:path.join(root,"python-stub")};
  const runtime=Object.assign(new RuntimeMethods(), {
    healthInfo:async()=>health,
    embeddedPayload:()=>({version:"current"}),
    atlasRequest:async (...request)=>{
      calls.push(request);
      if (calls.length===1) return {status:403};
      health=null;
      return {status:200};
    },
    findPython:async()=>python, reapOrphanIndexers:async()=>{}, extractRuntime:()=>root,
    shellProbe:async()=>({}), writeServerConfig:()=>{}, dataDir:()=>root,
    codexHome:()=>path.join(root,"codex"), atlasPort:()=>8787,
    t:key=>key,
  });
  t.mock.method(childProcess,"spawn",(file,args)=>{
    calls.push([file,args]);
    health={app:"session-atlas",version:"current"};
    return child;
  });
  globalThis.window={setTimeout:queueMicrotask};
  t.after(()=>{delete globalThis.window;});
  plugin.healthInfo=runtime.healthInfo;
  plugin.ensureServer=async (...args)=>(await runtime.startServer(...args)).ok;
  open();
  await settled();
  const address=tab.containerEl.children.find(row=>row.name==="setup.address");
  assert.equal(address.desc,"http://127.0.0.1:8787");
  await address.buttons.find(button=>button.text==="setup.restart").click();
  assert.deepEqual(calls,[
    ["POST","/api/shutdown",{}],
    ["POST","/api/shutdown",{}],
    [python.path,["-m","atlas.cli","serve","--port","8787"]],
  ]);
  assert.equal(runtime.serverProcess,child);
});

test("the Catalog row waits for a stopped child to exit before starting its replacement", async t => {
  const {tab,plugin,root}=context();
  const {RuntimeMethods}=loadSrc("runtime");
  const {startServer,stopServer}=RuntimeMethods.prototype;
  const oldChild=new EventEmitter();
  const newChild=new EventEmitter();
  const health={app:"session-atlas",version:"current"};
  let listening=false;
  let exited=false;
  const finishShutdown=()=>{
    if (exited) return;
    exited=true;
    oldChild.emit("exit",0);
  };
  oldChild.kill=()=>{listening=false;};
  const launches=[];
  t.mock.method(childProcess,"spawn",()=>{
    const child=launches.length ? newChild : oldChild;
    launches.push(child);
    listening=child===oldChild || exited;
    if (!listening) queueMicrotask(finishShutdown);
    return child;
  });
  globalThis.window={setTimeout:queueMicrotask};
  t.after(()=>{delete globalThis.window;});
  Object.assign(plugin, {
    healthInfo:async()=>listening ? health : null,
    embeddedPayload:()=>({version:"current"}), reapOrphanIndexers:async()=>{}, extractRuntime:()=>root,
    codexHome:()=>path.join(root,"codex"), atlasPort:()=>8787,
    startServer, stopServer,
    ensureServer:async()=>(await plugin.startServer()).ok,
    t:(key,vars)=>translate("en",key,vars),
  });
  assert.equal(await plugin.ensureServer(),true);
  const stopping=plugin.stopServer();
  const element=new Element({setTimeout(){},clearTimeout(){}});
  const cleanup=definitionFor(tab,"Catalog").render({settingEl:element});
  try {
    await settled();
    const [catalog]=element.children[0].children;
    assert.equal(catalog.desc,"Catalog unavailable");
    const restarting=catalog.buttons.find(button=>button.text==="Restart catalog").click();
    await settled();
    const launchedBeforeExit=launches.length;
    finishShutdown();
    await stopping;
    await restarting;
    assert.equal(launchedBeforeExit,1,"the old child still owned its shutdown");
    assert.deepEqual(launches,[oldChild,newChild]);
    assert.equal(plugin.serverProcess,newChild);
    assert.equal(catalog.desc,"Ready · 3 sessions");
  } finally { cleanup(); }
});

test("a rebuilt Catalog row waits for the pending restart before checking health", async () => {
  const {tab,plugin}=context();
  let release, up=false, checks=0;
  const gate=new Promise(resolve=>{release=resolve;});
  plugin.t=(key,vars)=>translate("en",key,vars);
  plugin.healthInfo=async()=>{
    checks++;
    return up ? {app:"session-atlas"} : null;
  };
  plugin.ensureServer=async()=>{await gate;up=true;return true;};
  const element=new Element({setTimeout(){},clearTimeout(){}});
  const render=()=>definitionFor(tab,"Catalog").render({settingEl:element});
  const cleanOld=render();
  await settled();
  const [oldRow]=element.children[0].children;
  assert.equal(oldRow.desc,"Catalog unavailable");
  const restarting=oldRow.buttons.find(button=>button.text==="Restart catalog").click();
  await settled();
  cleanOld();
  const cleanNew=render();
  try {
    await settled();
    assert.equal(checks,1);
    release();
    await restarting;
    await settled();
    const [newRow]=element.children[0].children;
    assert.equal(newRow.desc,"Ready · 3 sessions");
  } finally {
    release();
    await restarting;
    cleanNew();
  }
});

test("an unavailable Catalog row polls every 2–3 seconds until ready or closed", async () => {
  const {tab,plugin}=context();
  let up=false, checks=0;
  plugin.t=(key,vars)=>translate("en",key,vars);
  plugin.healthInfo=async()=>{
    checks++;
    return up ? {app:"session-atlas"} : null;
  };
  const timers=new Map();
  const element=new Element({
    setTimeout(fn,delay){timers.set(fn,delay);return fn;},
    clearTimeout(id){timers.delete(id);},
  });
  const render=()=>definitionFor(tab,"Catalog").render({settingEl:element});
  const tick=async()=>{
    const [[fn,delay]]=[...timers];
    assert.ok(delay>=2000 && delay<=3000);
    timers.delete(fn);
    await fn();
  };
  const clean=render();
  await settled();
  const [row]=element.children[0].children;
  assert.equal(row.desc,"Catalog unavailable");
  await tick();
  assert.equal(row.desc,"Catalog unavailable");
  up=true;
  await tick();
  assert.equal(row.desc,"Ready · 3 sessions");
  clean();
  up=false;
  const cleanDown=render();
  await settled();
  const [pending]=timers.keys();
  assert.equal(typeof pending,"function");
  cleanDown();
  assert.equal(timers.size,0);
  await pending();
  assert.equal(checks,4);
});

test("stopping an unresponsive owned catalog escalates and waits for SIGKILL exit", async t => {
  const {RuntimeMethods}=loadSrc("runtime");
  const runtime=new RuntimeMethods();
  const server=runtime.serverProcess=new EventEmitter();
  const timeout=new AbortController();
  const killTimeout=new AbortController();
  let waits=0;
  t.mock.method(AbortSignal,"timeout",()=>++waits === 1 ? timeout.signal : killTimeout.signal);
  const signals=[];
  server.kill=signal=>signals.push(signal);
  const stopped=runtime.stopServer();
  assert.equal(runtime.stopServer(),stopped);
  assert.deepEqual(signals,["SIGTERM"]);
  timeout.abort();
  await settled();
  try {
    assert.deepEqual(signals,["SIGTERM","SIGKILL"]);
    assert.equal(runtime.stoppingServer,stopped);
  } finally { server.emit("exit",null,"SIGKILL"); }
  assert.equal(await stopped,null);
  assert.equal(runtime.stoppingServer,null);
});

test("a replacement plugin waits for the previous instance's owned catalog to exit", async () => {
  const {RuntimeMethods}=loadSrc("runtime");
  const app={};
  const old=Object.assign(new RuntimeMethods(),{app});
  const server=old.serverProcess=new EventEmitter();
  server.kill=()=>true;
  const stopping=old.stopServer();
  let probes=0;
  const replacement=Object.assign(new RuntimeMethods(),{
    app, healthInfo:async()=>{probes++;return {app:"session-atlas"};},
    embeddedPayload:()=>null,writeServerConfig(){},shellInfo:{},
  });
  const starting=replacement.startServer();
  try {
    await settled();
    assert.equal(probes,0);
  } finally { server.emit("exit",0); }
  await stopping;
  assert.deepEqual(await starting,{ok:true,reason:null});
  assert.equal(probes,1);
});

test("the catalog child inherits a native Codex profile and leaves the implicit default unset", async t => {
  const {root}=context();
  const {RuntimeMethods}=loadSrc("runtime");
  const shell={ATLAS_CODEX_HOME:path.join(root,"catalog-only")};
  let env;
  t.mock.method(childProcess,"spawn",(_file,_args,opts)=>{
    env=opts.env;
    return new EventEmitter();
  });
  const previous=process.env.CODEX_HOME;
  delete process.env.CODEX_HOME;
  globalThis.window={setTimeout:queueMicrotask};
  t.after(()=>{
    delete globalThis.window;
    if(previous!==undefined) process.env.CODEX_HOME=previous;
  });
  const plugin=Object.assign(new RuntimeMethods(), {
    healthInfo:async()=>env ? {app:"session-atlas",version:"current"} : null,
    embeddedPayload:()=>({version:"current"}), extractRuntime:()=>root,
    findPython:async()=>({path:"/stub/python"}), reapOrphanIndexers:async()=>{},
    shellProbe:async()=>shell, dataDir:()=>root, writeServerConfig(){}, atlasPort:()=>8787,
  });
  assert.equal((await plugin.startServer()).ok,true);
  assert.equal(env.ATLAS_CODEX_HOME,shell.ATLAS_CODEX_HOME);
  assert.equal(Object.hasOwn(env,"CODEX_HOME"),false);
  env=undefined;
  shell.CODEX_HOME=path.join(root,"native");
  assert.equal((await plugin.startServer()).ok,true);
  assert.equal(env.CODEX_HOME,shell.CODEX_HOME);
});

test("Codex with its button off can remove an existing hook and cannot install one", async () => {
  const {tab,plugin,codex}=context();
  plugin.agentEnabled=kind=>plugin.settings.agents?.[kind]!==false;
  const controlsForCodex=()=>tab.getSettingDefinitions().find(def=>def.heading==="settings.agentsHeading")
    .items.find(page=>page.id==="agent-codex").items;
  const hookRows=()=>controlsForCodex().find(def=>def.heading==="agentSettings.integrations").items;
  const toggled=controlsForCodex().find(def=>def.name==="agentSettings.enabled");
  assert.ok(hookRows().some(def=>def.name==="integration.install"));
  const {codexHook}=loadSrc("codex-hook");
  const file=path.join(codex,"hooks.json");
  const entry=codexHook.create(plugin,"/usr/bin/python3",plugin.runtimeDir(),file);
  fs.writeFileSync(file,JSON.stringify(codexHook.change({hooks:{}},entry,true)));
  codexHook.setDisabled(plugin,file,entry,true);
  plugin.settings.integrations={[codexHook.id]:[{file,entry}]};
  await tab.setControlValue(toggled.control.key,false);
  const names=hookRows().map(def=>def.name);
  assert.ok(names.includes("integration.remove"));
  assert.ok(names.includes("setup.codexLimits"));
  assert.ok(!names.includes("integration.install")&&!names.includes("integration.readd"));
  await tab.setControlValue(toggled.control.key,true);
  assert.ok(hookRows().some(def=>def.name==="integration.install"));
});

test("global Agent Mail controls per-agent row visibility and preserves the saved choices", async () => {
  const {tab,plugin}=context();
  for (const [lang,name,dependency] of [
    ["en","Agent Mail for Claude Code","Enable Agent Mail"],
    ["ru","Почта для Claude Code","Включить почту между агентами"],
  ]) {
    plugin.t=(key,vars)=>translate(lang,key,vars);
    const mail=definitionFor(tab,name);
    assert.ok(mail, name);
    assert.ok(mail.desc.includes(dependency));
    assert.match(mail.desc,/atlas-c-/);
    model.setAgentSetting(plugin.settings,"claude","mail",false);
    await tab.setControlValue("wakeOnMail",false);
    assert.equal(mail.visible?.(),false);
    await tab.setControlValue("wakeOnMail",true);
    assert.equal(mail.visible?.(),true);
    assert.equal(controls(definitionFor(tab,name)).value(),false);
    await tab.setControlValue("claude.mail",true);
    await tab.setControlValue("wakeOnMail",false);
    assert.equal(mail.visible?.(),false);
    assert.equal(tab.getControlValue("claude.mail"),true);
    await tab.setControlValue("wakeOnMail",true);
    assert.equal(controls(definitionFor(tab,name)).value(),true);
  }
});

test("the live settings gate rejects the running installer app and accepts supported updates", async () => {
  const page=version=>({evaluate:async()=>version});
  await assert.rejects(requireAppVersion(page("1.10.6"),"1.14.0"),/1\.10\.6.*1\.14\.0.*LIVE_OBSIDIAN_ASAR/);
  await assert.rejects(requireAppVersion(page("1.14.0"),"1.14.1"),/1\.14\.0.*1\.14\.1/);
  await requireAppVersion(page("1.14.0"),"1.14.0");
  await requireAppVersion(page("1.15.1"),"1.14.0");
});

test("typing default arguments validates and saves only the final value on Enter", async () => {
  const {tab,saved,effects}=context();
  const validated=[];
  tab.previewAgentSettings=async (_plugin,_kind,args)=>{validated.push(args);return {};};
  const field=controls(definitionFor(tab,"agentSettings.args","claude"));
  const args="--model 'fixture value'";
  await typeKeys(field,args);
  assert.equal(saved.length,0);
  assert.deepEqual(validated,[]);
  await field.enter();
  await field.blur();
  assert.deepEqual(validated,[args]);
  assert.deepEqual(saved.map(data=>data.agentSettings.claude.args),[args]);
  assert.deepEqual(effects,["args"]);
});

test("the native usage toggle returns to the persisted value after a write error", async () => {
  const {tab,plugin,config,effects}=context();
  config.codex_usage_enabled=true;
  const toggle=controls(definitionFor(tab,"setup.codexLimits","codex"));
  plugin.writeServerConfig=()=>{throw new Error("fixture cannot write");};
  await toggle.type(false);
  assert.equal(toggle.value(),true);
  assert.equal(config.codex_usage_enabled,true);
  assert.deepEqual(effects,["refresh"]);
  assert.equal(notices.at(-1),"settings.saveFailed");
});

test("only reserved options block a default arguments edit and an empty preview shows an error", async () => {
  const {tab,plugin}=context();
  tab.previewAgentSettings=async (_plugin,_kind,args,_detected,cwd)=>args==="--resume"
    ? {reserved:true,error:"reserved fixture"} : cwd ? {} : {error:"unavailable fixture"};
  const field=controls(definitionFor(tab,"agentSettings.args","claude"));
  await field.type("--resume");await field.blur();
  assert.equal(field.error,"reserved fixture");
  assert.equal(plugin.settings.agentSettings,undefined);
  await field.type("--verbose");await field.blur();
  assert.equal(plugin.settings.agentSettings.claude.args,"--verbose");
  const preview=controls(definitionFor(tab,"agentSettings.preview","claude"));
  const status=controls(definitionFor(tab,"agentSettings.status","claude"));
  await settled();
  assert.equal(preview.error,"agentSettings.previewFailed");
  status.cleanup();preview.cleanup();
});

test("a custom command with an unknown version has no warning and resolver errors localize", async () => {
  const {tab,plugin}=context();
  plugin.t=(key,vars)=>translate("ru",key,vars);
  let result={path:"/fixture/custom",override:true};
  tab.resolveAgentSettings=async()=>result;
  const page=tab.getSettingDefinitions().find(def=>def.type==="group"&&def.heading==="Агенты").items[2];
  const status=controls(page.items[0]);
  await settled();
  assert.equal(page.status(),null);
  assert.match(status.desc,/неизвестна/i);
  for (const [problem,key,vars] of [
    ["Executable lookup disabled","agentSettings.lookupDisabled"],
    ["Agent resolver could not complete.","agentSettings.resolveFailed"],
    ["Enter one executable. Put options in Default arguments.","agentSettings.commandInvalid"],
    ["Agent data folder must be an absolute path","agentSettings.homeInvalid"],
    ["Invalid agent path","agentSettings.invalidPath"],
    ["Requires OpenCode 2 or later","agentSettings.requiresVersion",{agent:"OpenCode",version:"2"}],
  ]) {
    result={...result,problem};
    await status.buttons[0].click();
    assert.equal(status.error,plugin.t(key,vars));
    assert.equal(page.status(),"warning");
  }
  status.cleanup();
});

test("environment validates the entire paste before saving and stores secret references by default", async () => {
  const {tab,plugin} = context();
  const secrets = new Map(), secretStorage = {setSecret: (...args)=>secrets.set(...args),getSecret:id=>secrets.get(id)};
  tab.app.secretStorage = secretStorage;
  const incoming = model.parseEnvironment("TOKEN=a=b \r\nPATH=/fixture/bin\nEMPTY=\n");
  assert.deepEqual(incoming, [{name:"TOKEN",value:"a=b "},{name:"PATH",value:"/fixture/bin"},{name:"EMPTY",value:""}]);
  for (const [invalid, error] of [
    ["9INVALID=1","nameInvalid"], ["ATLAS_PORT=1","nameInvalid"], ["FPATH=1","nameInvalid"],
    ["A=1\nA=2","duplicate"], ["VALID=yes\nNUL=\0","valueInvalid"],
  ]) {
    assert.throws(()=>model.addEnvironment("claude",[],model.parseEnvironment(invalid),secretStorage),new RegExp(error));
    assert.equal(secrets.size,0);
  }
  assert.throws(()=>model.parseEnvironment("NO_VALUE"),/env.format/);
  const rows=model.addEnvironment("claude",[],[...incoming,{name:"PLAIN",value:"portable",plain:true}],secretStorage);
  assert.equal(rows[0].value,undefined);
  assert.equal(secrets.get(rows[0].secretId),"a=b ");
  assert.deepEqual(rows[3],{name:"PLAIN",value:"portable"});
  model.setAgentSetting(plugin.settings,"claude","env",rows);
  const env = tab.getSettingDefinitions().find(def=>def.heading==="settings.agentsHeading").items[0].items.find(def=>def.type==="list");
  assert.deepEqual(env.items.slice(0,3).map(row=>row.control.type),["secret","secret","secret"]);
  const plain=controls(env.items[3]);
  await typeKeys(plain,"updated");
  assert.equal(plugin.settings.agentSettings.claude.env[3].value,"portable");
  await plain.blur();
  assert.equal(plugin.settings.agentSettings.claude.env[3].value,"updated");
  assert.ok(env.items.every(row=>row.searchable===false));
  assert.equal(env.items[3].desc,"env.plain.desc");
  await tab.setControlValue(env.items[0].control.key,rows[1].secretId);
  assert.equal(plugin.settings.agentSettings.claude.env[0].secretId,rows[1].secretId);
  env.onDelete(0);
  await settled();
  assert.equal(plugin.settings.agentSettings.claude.env.length,3);
  assert.equal(secrets.get(rows[0].secretId),"a=b ");
});

test("agent pages keep Paste with the environment list and give the preview and folder their own group", () => {
  const {tab} = context();
  const pages = tab.getSettingDefinitions().find(def => def.heading === "settings.agentsHeading").items;
  for (const page of pages) {
    const groups = page.items.map(def => def.heading ?? def.name);
    assert.ok(groups.indexOf("agentSettings.args") < groups.indexOf("env.title"));
    assert.ok(groups.indexOf("env.title") < groups.indexOf("agentSettings.launchDetails"));
    assert.ok(groups.indexOf("agentSettings.launchDetails") < groups.indexOf("agentSettings.models"));
    assert.deepEqual(page.items.find(def => def.heading === "agentSettings.launchDetails").items.map(def => def.name),
      ["agentSettings.preview", "agentSettings.home"]);
    assert.ok(!groups.includes("env.bulk"));
    const list = page.items.find(def => def.type === "list");
    const button = {
      extraSettingsEl: { addClass() {}, createSpan: ({ text }) => { button.label = text; } },
      setIcon() { return this; }, setTooltip() { return this; }, onClick(click) { this.click = click; },
    };
    list.extraButtons[0](button);
    assert.equal(button.label, "env.bulk");
    button.click();
    assert.equal(modals.at(-1).title, "env.bulk");
    assert.equal(list.addItem.name, "env.add");
    const rows = page.items.flatMap(def => def.items ?? def);
    for (const field of ["status", "command", "args", "preview", "home"]) {
      assert.equal(rows.filter(def => def.name === "agentSettings." + field).length, 1);
    }
  }
});

test("agent pages render installable integrations as direct rows and omit empty headings", () => {
  const {tab, plugin, root} = context();
  plugin.settings.integrations = { [codexHook.id]: ["old-a", "old-b"].map(dir => ({
    file: path.join(fs.realpathSync(root), dir, "hooks.json"), entry: { hooks: [] },
  })) };
  const pages = tab.getSettingDefinitions().find(def => def.heading === "settings.agentsHeading").items;
  const titles = { "agent-claude": "setup.limits", "agent-codex": "codexHook" };
  for (const page of pages) {
    const integration = titles[page.id];
    const section = page.items.find(def => def.heading === "agentSettings.integrations");
    if (integration) {
      assert.ok(section.items.every(def => !def.type && def.name));
      assert.ok(section.items.some(def => def.name === integration));
      assert.ok(section.items.some(def => def.name === "integration.install"));
      if (integration === "codexHook") {
        assert.ok(section.items.some(def => def.name === "setup.codexLimits"));
        assert.equal(section.items.filter(def => def.name === "integration.remove").length, 2);
      }
      const keys = section.items.map(def => def.id ?? def.name);
      assert.equal(new Set(keys).size, keys.length);
    } else {
      assert.equal(section, undefined);
    }
  }
});

test("the agent status owns the detected paths and only scripts show an interpreter", async () => {
  const {tab, plugin} = context();
  let interpreter;
  tab.resolveAgentSettings = async () => ({
    path: "/fixture/native/claude", home: "/fixture/claude-data", version: "2.3.2", interpreter,
    auto: { path: "/fixture/native/claude", home: "/fixture/claude-data" },
  });
  plugin.t = (key, vars) => translate("en", key, vars);
  const field = name => controls(definitionFor(tab, name, "claude"));
  const status = field("Status");
  const command = field("Command");
  const home = field("Data folder");
  await settled();
  assert.match(status.desc, /\/fixture\/native\/claude.*\/fixture\/claude-data/);
  assert.doesNotMatch(status.desc, /Interpreter/);
  for (const field of [command, home]) {
    assert.match(field.desc, /Auto-detected/);
    assert.doesNotMatch(field.desc, /\/fixture/);
    assert.equal(field.placeholder, "Auto-detected");
  }
  interpreter = "/fixture/python3";
  await status.buttons[0].click();
  assert.match(status.desc, /Interpreter · \/fixture\/python3/);
  assert.equal(translate("ru", "agentSettings.nextLaunch"), "Применяются при следующем запуске.");
});

test("a stale resolver response updates neither the saved command nor the in-progress edit", async () => {
  const {tab,plugin} = context();
  const pending=[];
  tab.resolveAgentSettings=()=>new Promise(resolve=>pending.push(resolve));
  const command=controls(definitionFor(tab,"agentSettings.command","claude"));
  const status=controls(definitionFor(tab,"agentSettings.status","claude"));
  await command.type("/first");
  await command.blur();
  await command.type("/typing now");
  pending[1]({error:"Not executable",override:true,auto:{path:"/auto/new"}});
  await settled();
  pending[0]({path:"/auto/old",version:"0.1.0",auto:{path:"/auto/old"}});
  await settled();
  assert.equal(command.value(),"/typing now");
  assert.equal(plugin.settings.agentSettings.claude.bin,"/first");
  assert.equal(command.placeholder,"agentSettings.autoDetected");
  assert.equal(status.error,"Not executable");
  const reset=definitionFor(tab,"agentSettings.reset","claude");
  assert.equal(reset.visible(),true);
  await reset.action();
  assert.equal(plugin.settings.agentSettings.claude.bin,"");
  assert.equal(reset.visible(),false);
  pending[2]({path:"/auto/new",version:"2.4.0",auto:{path:"/auto/new"}});
  await settled();
  assert.equal(controls(definitionFor(tab,"agentSettings.command","claude")).value(),"");
  status.cleanup();
});

test("the overview redraws after a slow check finishes on a page already closed", async () => {
  const {tab,effects}=context();
  let resolve;
  tab.resolveAgentSettings=()=>new Promise(done=>{resolve=done;});
  const page=tab.getSettingDefinitions().find(def=>def.heading==="settings.agentsHeading").items[0];
  const status=controls(page.items[0]);
  assert.equal(page.displayValue(),"setup.checking");
  status.cleanup();
  await settled();
  effects.length=0;
  resolve({path:"/stub/claude",version:"2.4.0"});
  await settled();
  assert.equal(page.displayValue(),"agentSettings.onVersion");
  assert.deepEqual(effects,["refresh"]);
});

test("the agent overview waits for the arguments blur to finish saving", async () => {
  const { tab, plugin, effects } = context();
  let release;
  plugin.saveData = () => new Promise(resolve => { release = resolve; });
  const page = tab.getSettingDefinitions().find(def => def.heading === "settings.agentsHeading").items[0];
  const status = controls(page.items[0]);
  const args = controls(page.items.find(row => row.name === "agentSettings.args"));
  await args.type("--verbose");
  const save = args.blur();
  status.cleanup();
  await settled();
  try {
    assert.equal(typeof release, "function");
    assert.deepEqual(effects, []);
  } finally {
    release?.();
  }
  await save;
  await settled();
  assert.equal(plugin.settings.agentSettings.claude.args, "--verbose");
  assert.equal(effects[0], "args");
  assert.ok(effects.includes("refresh"));
});

for (const locale of ["en","ru"]) {
  test("native page states, labels and resolver details in " + locale, async () => {
    const {tab,plugin}=context();
    plugin.t=(key,vars)=>translate(locale,key,vars);
    plugin.settings.agents.codex=false;
    plugin.agentEnabled=kind=>plugin.settings.agents[kind]!==false;
    tab.resolveAgentSettings=async (_plugin,kind)=>kind==="opencode" ? {problem:"Missing"} :
      {path:"/stub/"+kind,version:"2.3.2",method:"bundled",alternatives:["/another/"+kind],
       problem: kind==="codex" ? "Resolver reported a problem" : undefined,
       auto:{path:"/stub/"+kind,home:"/data/"+kind}};
    const pages = () => tab.getSettingDefinitions().find(def=>def.heading===plugin.t("settings.agentsHeading")).items;
    for (const page of pages()) {
      const row=controls(page.items[0]);
      await settled();
      if (page.name==="Claude Code") {
        assert.match(row.desc,/2\.3\.2.*\/stub\/claude.*\/another\/claude/);
        assert.match(row.desc,/\d\d:\d\d$/);
        assert.equal(page.displayValue(),plugin.t("agentSettings.onVersion",{version:"2.3.2"}));
      } else if (page.name==="Codex") {
        assert.equal(pages().find(item => item.id === "agent-codex").desc, "Resolver reported a problem");
        assert.equal(page.displayValue(),plugin.t("agentSettings.off"));
        assert.equal(page.status(),null);
      } else {
        assert.equal(page.displayValue(),plugin.t("agentSettings.notFound"));
        assert.equal(page.status(),"warning");
      }
      row.cleanup();
    }
  });
}

test("the default launch preview works with blank arguments and no catalog server", async () => {
  const {plugin,root}=context();
  plugin.t=(key,vars)=>translate("en",key,vars);
  plugin.agentScriptPath=()=>path.join(ROOT,"obsidian-plugin/scripts/agent-resume-terminal.zsh");
  plugin.findPython=async()=>({path:process.env.ATLAS_TEST_PYTHON || "/usr/bin/python3"});
  const command=path.join(root,"claude-stub");
  const vault=path.join(root,"fixture vault");
  fs.mkdirSync(vault);
  fs.writeFileSync(command,"#!/bin/sh\nexit 99\n",{mode:0o700});
  for (const args of [""," \t "]) {
    const result=await previewAgentLaunch(plugin,"claude",args,{launch:{command}},vault);
    assert.equal(result.error,undefined);
    assert.ok(result.parts.every(part=>part.atlas));
    const line=result.parts.map(part=>part.text).join("");
    assert.ok(line.startsWith(`cd '${vault}' && ${command} `),line);
    assert.match(line,/--session-id '<session-id>'$/);
  }
});

test("all shipped previews use the launcher and keep values out of the result", async () => {
  const {plugin,root}=context();
  plugin.t=(key,vars)=>translate("en",key,vars);
  const script=path.join(ROOT,"obsidian-plugin/scripts/agent-resume-terminal.zsh");
  const runtime=path.join(root,"runtime");
  fs.mkdirSync(runtime);
  fs.symlinkSync(path.join(ROOT,"atlas"),path.join(runtime,"atlas"));
  fs.symlinkSync(path.dirname(script),path.join(runtime,"scripts"));
  const bin=path.join(root,"wrapper");
  fs.writeFileSync(bin,"#!/bin/sh\ncase \"$1\" in --help) echo --no-daemon;; *) exit 99;; esac\n",{mode:0o700});
  plugin.agentScriptPath=()=>path.join(runtime,"scripts",path.basename(script));
  plugin.serverPython=process.env.ATLAS_TEST_PYTHON || "/usr/bin/python3";
  plugin.settings.agentSettings={claude:{env:[{name:"TOKEN",value:"value-must-never-appear"}]}};
  const command=async kind=>previewAgentLaunch(plugin,kind,"--model 'fixture model'",{launch:{command:bin}},root);
  for (const kind of ["claude","codex","opencode"]) {
    const result=await command(kind);
    assert.equal(result.error,undefined);
    assert.ok(result.parts.length>=4);
    assert.deepEqual(result.parts.filter(part=>!part.atlas).map(part=>part.text),[" --model"," 'fixture model'"]);
    assert.doesNotMatch(JSON.stringify(result),/value-must-never-appear/);
    const line=result.parts.map(part=>part.text).join("");
    const display = result.parts.map(part => part.display ?? part.text).join("");
    if(kind==="claude") {
      assert.match(line,/--settings .*SessionStart.*--session-id '<session-id>'/);
      assert.match(display,/--model 'fixture model' --settings <Atlas session hooks> --session-id/);
      assert.doesNotMatch(display, /SessionStart|agent-session-hook\.zsh/);
      assert.ok(result.parts.find(part => part.display)?.atlas);
    } else {
      assert.equal(display, line);
    }
    if(kind==="codex") assert.match(line,/--no-daemon --model/);
    if(kind==="opencode") assert.match(line,/wrapper .* --model/);
  }
  assert.deepEqual(await previewAgentLaunch(plugin,"codex","-c mcp_servers.agent-mail.enabled=false"),{
    reserved:true,error:"Reserved or invalid extra launch option: -c",
  });
  assert.deepEqual(await previewAgentLaunch(plugin,"claude","--resume"),{
    reserved:true,error:"Reserved or invalid extra launch option: --resume",
  });
  assert.deepEqual(await previewAgentLaunch(plugin,"claude","positional"),{
    error:"Reserved or invalid extra launch option: positional",
  });
  assert.deepEqual(await previewAgentLaunch(plugin,"claude","--model 'unfinished"),{
    error:"Invalid quoting in extra launch arguments.",
  });
  assert.ok(!fs.existsSync(path.join(root,"resume.tsv")));
});

test("the preview collapses labelled Atlas words from any adapter and preserves user JSON", async () => {
  const {plugin,root}=context();
  plugin.t=(key,vars)=>translate("en",key,vars);
  const script=path.join(root,"preview-stub.zsh");
  plugin.agentScriptPath=()=>script;
  plugin.serverPython="/usr/bin/python3";
  fs.writeFileSync(script,`print -rN -- 1 2 '' fixture '' --extra agentSettings.sessionHooks '{"user":true}' '' --hook-data agentSettings.sessionHooks '{"atlas":true}' '' '--mail={"atlas":true}'\n`);
  const result=await previewAgentLaunch(plugin,"codex",`--extra '{"user":true}'`,null,root);
  assert.equal(result.error,undefined);
  const display=result.parts.map(part=>part.display ?? part.text).join("");
  assert.match(display,/fixture --extra '\{"user":true\}' --hook-data <Atlas session hooks> --mail=<Atlas configuration>$/);
  assert.match(result.parts.map(part=>part.text).join(""),/--hook-data '\{"atlas":true\}' '--mail=\{"atlas":true\}'$/);
  assert.deepEqual(result.parts.filter(part=>!part.atlas).map(part=>part.text),[" --extra",` '{"user":true}'`]);
});

test("the collapsed preview shades the compact hooks and Copy and expand use the full command", async () => {
  const copies = [];
  const view = { navigator: { clipboard: { writeText: value => copies.push(value) } } };
  const {tab} = context({ view });
  const command = 'cd /fixture && claude --model user --settings \'{"hooks":{}}\'';
  tab.previewAgentSettings = async () => ({
    parts: [
      { text: "cd /fixture && claude", atlas: true },
      { text: " --model user", atlas: false },
      { text: " --settings", atlas: true },
      { text: ' \'{"hooks":{}}\'', display: " <Atlas session hooks>", atlas: true },
    ],
  });
  const status = controls(definitionFor(tab, "agentSettings.status", "claude"));
  const preview = controls(definitionFor(tab, "agentSettings.preview", "claude"));
  await settled();
  const [code, details] = tab.containerEl.children.at(-1).children[1].children;
  assert.equal(code.children.map(span => span.textContent).join(""),
    "cd /fixture && claude --model user --settings <Atlas session hooks>");
  assert.equal(code.children.at(-1).className, "session-atlas-command-owned");
  assert.equal(code.children[1].className, "");
  assert.equal(details.hidden, false);
  assert.equal(details.children[1].textContent, command);
  preview.buttons[0].click();
  assert.deepEqual(copies, [command]);
  status.cleanup();
  preview.cleanup();
});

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
  await definitionFor(tab,"integration.install","claude").action();
  assert.match(modals.at(-1).contentEl.children[1].textContent,/^statusLine\n/);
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
  await definitionFor(tab,"integration.remove","claude").action();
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
    await definitionFor(tab,"integration.install","claude").action();
    const modal=modals.at(-1);
    assert.ok(modal.contentEl.children.some(node=>node.textContent==="integration.manual"));
    const entry=modal.contentEl.children.find(node=>node.textContent.startsWith("statusLine\n")).textContent;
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
