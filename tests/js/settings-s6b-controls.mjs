import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { loadSrc } from "./helpers/load-src.mjs";
import { typeKeys, integration, context, controls, definitionFor, settled, translate, notices, modals } from "./helpers/settings.mjs";
import { requireAppVersion } from "../../tools/live/obsidian-checks.mjs";
const model = loadSrc("settings-model");
const { codexHook } = loadSrc("codex-hook");

test("Codex with its button off can remove an existing hook and cannot install one", async () => {
  const {tab,plugin,codex}=context();
  plugin.agentEnabled=kind=>plugin.settings.agents?.[kind]!==false;
  const controlsForCodex=()=>tab.getSettingDefinitions().find(def=>def.heading==="settings.agentsHeading")
    .items.find(page=>page.id==="agent-codex").items;
  const hookRows=()=>controlsForCodex().find(def=>def.heading==="agentSettings.integrations").items;
  const toggled=controlsForCodex().find(def=>def.name==="agentSettings.enabled");
  assert.equal(controls(hookRows()[0]).buttons[0].text,"integration.install");
  await tab.setControlValue(toggled.control.key,false);
  assert.equal(integration(tab,"codex").disabled,true);
  assert.match(hookRows()[0].desc,/integration.gated/);
  const file=path.join(codex,"hooks.json");
  const entry=codexHook.create(plugin,"/usr/bin/python3",plugin.runtimeDir(),file);
  fs.writeFileSync(file,JSON.stringify(codexHook.change({hooks:{}},entry,true)));
  codexHook.setDisabled(plugin,file,entry,true);
  plugin.settings.integrations={[codexHook.id]:[{file,entry}]};
  await tab.setControlValue(toggled.control.key,false);
  assert.equal(integration(tab,"codex").text,"integration.remove");
  assert.equal(integration(tab,"codex").disabled,false);
  assert.ok(controlsForCodex().find(def=>def.heading==="agentSettings.subscription").items.some(def=>def.name==="setup.codexLimits"));
  await tab.setControlValue(toggled.control.key,true);
  assert.equal(integration(tab,"codex").text,"integration.readd");
  assert.equal(integration(tab,"codex").disabled,false);
});

test("global Agent Mail controls per-agent row visibility and preserves the saved choices", async () => {
  const {tab,plugin}=context();
  for (const [lang,name,dependency] of [
    ["en","Claude Code","Enable Agent Mail"],
    ["ru","Claude Code","Включить почту между агентами"],
  ]) {
    plugin.t=(key,vars)=>translate(lang,key,vars);
    const mail=definitionFor(tab,name);
    assert.ok(mail, name);
    assert.ok(definitionFor(tab,dependency));
    assert.equal(mail.desc,undefined);
    assert.match(controls(definitionFor(tab,plugin.t("mail.details"))).details.textContent,/atlas-c-/);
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

test("invalid options block a default arguments edit and an empty preview shows an error", async () => {
  const {tab,plugin}=context();
  tab.previewAgentSettings=async (_plugin,_kind,args,_detected,cwd)=>args==="--resume"
    ? {invalid:true,error:"reserved fixture"} : cwd ? {} : {error:"unavailable fixture"};
  const field=controls(definitionFor(tab,"agentSettings.args","claude"));
  await field.type("--resume");await field.blur();
  assert.equal(field.error,"reserved fixture");
  assert.equal(plugin.settings.agentSettings,undefined);
  await field.type("--verbose");await field.blur();
  assert.equal(field.error,"agentSettings.checkFailed");
  assert.equal(plugin.settings.agentSettings,undefined);
  await field.type("");await field.blur();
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
  const status=controls(page.items[1]);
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
    const antigravity = page.id === "agent-antigravity";
    if (antigravity) assert.ok(!groups.includes("agentSettings.models"));
    else assert.ok(groups.indexOf("agentSettings.launchDetails") < groups.indexOf("agentSettings.models"));
    assert.deepEqual(page.items.find(def => def.heading === "agentSettings.launchDetails").items.map(def => def.name),
      antigravity ? ["agentSettings.preview"] : ["agentSettings.preview", "agentSettings.home"]);
    assert.ok(!groups.includes("env.bulk"));
    const list = page.items.find(def => def.type === "list");
    const button = {
      extraSettingsEl: { addClass() {}, createSpan: ({ text }) => { button.label = text; } },
      setIcon() { return this; }, setTooltip() { return this; }, onClick(click) { this.click = click; },
    };
    list.extraButtons[0](button);
    assert.equal(button.label, "env.paste");
    button.click();
    assert.equal(modals.at(-1).title, "env.bulkTitle." + page.name);
    assert.equal(list.addItem.name, "env.add");
    const rows = page.items.flatMap(def => def.items ?? def);
    for (const field of ["status", "command", "args", "preview", ...(antigravity ? [] : ["home"])]) {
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
      assert.equal(controls(section.items[0]).buttons[0].text, "integration.install");
      if (integration === "codexHook") {
        assert.equal(page.items.find(def => def.heading === "agentSettings.subscription").items[0].name,"setup.codexLimits");
        assert.equal(section.items.filter(def => controls(def).buttons[0].text === "integration.remove").length, 2);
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
  const status = field("Agent check");
  const command = field("Command");
  const home = field("Data folder");
  await settled();
  assert.match(status.details.textContent, /\/fixture\/native\/claude.*\/fixture\/claude-data/);
  assert.doesNotMatch(status.details.textContent, /interpreter/);
  assert.doesNotMatch(status.desc, /fixture/);
  for (const field of [command, home]) {
    assert.doesNotMatch(field.desc, /\/fixture/);
    assert.equal(field.placeholder, field===command ? "/fixture/native/claude" : "/fixture/claude-data");
  }
  interpreter = "/fixture/python3";
  await status.buttons[0].click();
  assert.match(status.details.textContent, /Runs with · \/fixture\/python3/);
  assert.match(translate("ru", "agentSettings.args.claude"), /--model sonnet/);
});

test("a stale resolver response updates neither the saved command nor the in-progress edit", async () => {
  const {tab,plugin} = context();
  const pending=[];
  tab.resolveAgentSettings=()=>new Promise(resolve=>pending.push(resolve));
  const command=controls(definitionFor(tab,"agentSettings.command","claude"));
  const status=controls(definitionFor(tab,"agentSettings.status","claude"));
  await command.type("first");
  await command.blur();
  await command.type("/typing now");
  pending[1]({error:"Not executable",override:true,auto:{path:"/auto/new"}});
  await settled();
  pending[0]({path:"/auto/old",version:"0.1.0",auto:{path:"/auto/old"}});
  await settled();
  assert.equal(command.value(),"/typing now");
  assert.equal(plugin.settings.agentSettings.claude.bin,"first");
  assert.equal(command.placeholder,"/auto/new");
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
  const status=controls(page.items[1]);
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
  const status = controls(page.items[1]);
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
