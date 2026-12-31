import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { loadSrc, ROOT } from "./helpers/load-src.mjs";
import { typeKeys, applyHome, context, controls, definitionFor, settled, notices } from "./helpers/settings.mjs";
const model = loadSrc("settings-model");
const framework = loadSrc("integrations");
const { codexHook } = loadSrc("codex-hook");
import "./settings-s6b-catalog.mjs";
import "./settings-s6b-controls.mjs";
import "./settings-s6b-previews.mjs";
import "./settings-s6b-profiles.mjs";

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
  assert.deepEqual(effects,[]);
  await applyHome(home);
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
    await applyHome(home);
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
  await applyHome(home);
  await settled();
  assert.deepEqual(effects,["config","refresh"]);
  await home.type("relative/path");
  await applyHome(home);
  assert.equal(home.error,"agentSettings.homeInvalid");
  assert.equal(config.agents.codex.home,folder);
  assert.equal(saved.length,1);
  assert.deepEqual(effects,["config","refresh"]);
  assert.equal(home.value(),"relative/path");
  home.buttons[0].click();
  assert.equal(home.value(),folder);
  assert.equal(home.error,null);
  assert.equal(saved.length,1);

  await home.type("another/relative/path");
  await applyHome(home);
  assert.equal(home.error,"agentSettings.homeInvalid");
  const replacement=path.join(root,"replacement");
  await home.type(replacement);
  await applyHome(home);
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
  await applyHome(home);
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
  await applyHome(home);
  await tab.restartingForHome;
  await settled();
  assert.deepEqual(effects,["config","refresh"]);
  assert.equal(notices.at(-1),"setup.reindexNextStart");
});

test("an update moves everyone to the current default models once and keeps a later choice", () => {
  const { plugin, root } = context();
  const { RuntimeMethods } = loadSrc("runtime");
  const runtime = Object.assign(new RuntimeMethods(), {
    settings: plugin.settings, dataDir: () => root, getVaultPath: () => null, lang: () => "en",
  });
  const old = { ai_agent: "codex", force_1m: true, codex_model: ["old-codex", "high"], opencode_ai_model: "a/b",
    models: { classification: ["sonnet", "low"], catalog_summary: ["opus", "max"], handoff: ["sonnet", "medium"] },
    agents: { claude: { bin: "/x/claude", ai: { handoff: ["opus", "high"], force_1m: true } },
      codex: { ai: { model: ["old-codex", "high"] } } } };
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify(old));
  const moved = runtime.writeServerConfig();
  assert.equal(moved.models, undefined);
  assert.equal(moved.codex_model, undefined);
  assert.deepEqual(model.agentAISettings(moved, "claude"), { force_1m: true });
  assert.deepEqual(model.agentAISettings(moved, "codex"), {});
  assert.equal(moved.agents.claude.bin, "/x/claude");
  assert.equal(moved.opencode_ai_model, "a/b");
  assert.equal(moved.ai_agent, "codex");
  const chosen = runtime.writeServerConfig({ agents: { claude: { ai: { handoff: ["haiku", "low"] } } } });
  assert.deepEqual(runtime.writeServerConfig(), chosen);
  assert.deepEqual(chosen.agents.claude.ai.handoff, ["haiku", "low"]);
});

test("the setup row shows only while no agent runs the AI features and looks again on request", async () => {
  const { tab, plugin, config } = context();
  let ready = false, probes = 0;
  plugin.atlasRequest = async () => ({ status: 200, data: { sessions: 1, indexing: false, ai_ready: { classify: ready } } });
  plugin.detectAgents = async () => { assert.equal(plugin.shellInfo, null); probes++; ready = true; };
  const hidden = async () => {
    const row = controls(definitionFor(tab, "ai.setup"));
    await settled(); await settled(); await settled();
    return [row.settingEl.toggled, row];
  };
  const [state, row] = await hidden();
  assert.deepEqual(state, { "session-atlas-hidden": false });
  assert.deepEqual(row.buttons.map(button => button.text), ["Claude Code", "Codex", "Antigravity", "ai.setup.check"]);
  await row.buttons.at(-1).click();
  assert.equal(probes, 1);
  assert.deepEqual((await hidden())[0], { "session-atlas-hidden": true });
  ready = false;
  config.llm_enabled = false;
  assert.deepEqual((await hidden())[0], { "session-atlas-hidden": true });
});
