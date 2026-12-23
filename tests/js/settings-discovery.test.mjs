import { checkDictionary, languages } from "./helpers/locales.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadSrc } from "./helpers/load-src.mjs";
import { applyHome, integration, context, flat, controls, definitionFor, modals, Element, STRINGS, translate, settled } from "./helpers/settings.mjs";

describe("settings discovery",()=>{
 it("cached server definitions read current values whenever settings reopen",async()=>{
  const {tab,config}=context();const def=flat(tab.getSettingDefinitions()).find(d=>d.name==="ai.enabled");
  const first=controls(def);assert.equal(first.values[0],true);          // no setting yet: on
  await first[0](false);assert.equal(config.llm_enabled,false);
  assert.equal(controls(def).values[0],false);
 });
 it("Codex usage limits are enabled by default and follow the server config while Codex is installed",async()=>{
  const {tab,plugin,config,effects}=context();
  const find=()=>flat(tab.getSettingDefinitions()).find(d=>d.name==="setup.codexLimits");
  assert.ok(find());
  plugin.settings.agentsFound={codex:true};
  plugin.agentEnabled=kind=>plugin.settings.agents[kind]!==false;
  const def=find();
  assert.ok(def);
  const toggle=controls(def);
  assert.equal(toggle.value(),true);
  await toggle.type(false);
  assert.deepEqual(effects,[{codex_usage_enabled:false}]);
  assert.equal(controls(find()).value(),false);
  await controls(find()).type(true);
  assert.equal(config.codex_usage_enabled,true);
  // Stays reachable when the Codex agent is turned off: the server may still check while Codex is installed.
  plugin.settings.agents={codex:false};
  assert.ok(find());
 });
 it("has one native settings model and no legacy renderer",()=>{
  const {tab}=context();
  assert.equal(Object.hasOwn(Object.getPrototypeOf(tab),"display"),false);
  assert.equal(tab.getSettingDefinitions().filter(def=>def.type==="group").length,8);
 });
 it("provides localized searchable definitions for plugin and server settings",()=>{
  const {tab}=context();const defs=flat(tab.getSettingDefinitions());
  for(const key of ["settings.language","agentSettings.enabled","agentSettings.command","settings.fontSize",
   "settings.notify","updates.setting","cfg.roots","cfg.sensitive","ai.enabled",
   "ai.model.classification","ai.agent","ai.codexModel","codexHook","adv.python","adv.shell"]){
   assert.ok(defs.some(d=>d.name===key),key);
  }
  assert.ok(!defs.some(d=>d.name==="ai.language"),"one language: the plugin's");
  assert.ok(defs.every(d=>typeof d.name==="string" && d.name.length > 0));
 });
 it("declarative agent controls preserve persistence and runtime side effects",async()=>{
  const {tab,plugin,saved,effects}=context();
  const row=definitionFor(tab,"agentSettings.enabled","codex");
  await tab.setControlValue(row.control.key,false);
  const args=controls(definitionFor(tab,"agentSettings.args","codex"));
  await args.type("--example");
  assert.deepEqual(effects,["buttons"]);
  await args.blur();await args.blur();
  assert.equal(plugin.settings.agents.codex,false);
  assert.equal(plugin.settings.agentSettings.codex.args,"--example");
  assert.equal(saved.length,2);assert.deepEqual(effects,["buttons","args"]);
 });
 it("validates the OpenCode folder and saves an explicit reset over the old config",async()=>{
  const {tab,plugin,config,effects}=context();
  config.opencode_home="/tmp/fixture-ai";
  tab.resolveAgentSettings=async (_plugin,_kind,home)=>home?.includes("Old Service")
    ? {error:"Select the running service’s data folder or start the intended profile."} : {};
  const field=controls(definitionFor(tab,"agentSettings.home","opencode"));
  assert.equal(field.value(),"/tmp/fixture-ai");
  for(const rejected of ["relative","/tmp/Old Service"]){
   await field.type(rejected);await applyHome(field);
   assert.equal(plugin.settings.agentSettings,undefined);
   assert.ok(field.error);
  }
  await field.type("/tmp/OpenCode Data");await applyHome(field);
  await settled();
  assert.equal(plugin.settings.agentSettings.opencode.home,"/tmp/OpenCode Data");
  await field.type("");await applyHome(field);
  assert.equal(plugin.settings.agentSettings.opencode.home,"");
  assert.equal(config.opencode_home,"/tmp/fixture-ai");
  await settled();
  assert.deepEqual(effects,["config","refresh","config","refresh"]);
  assert.equal(controls(definitionFor(tab,"agentSettings.home","opencode")).value(),"");
 });
 it("the AI agent choice starts at auto and saves to config.json",async()=>{
  const {tab,config}=context();const def=flat(tab.getSettingDefinitions()).find(d=>d.name==="ai.agent");
  const h=controls(def);assert.equal(h.values[0],"auto");
  await h[0]("codex");assert.equal(config.ai_agent,"codex");
  assert.equal(controls(def).values[0],"codex");
 });
 it("Codex integration asks for confirmation, and cancel leaves the file and settings untouched",async()=>{
  const {tab,saved}=context();
  await integration(tab,"codex").click();
  const modal=modals.at(-1);
  assert.ok(modal.active);
  assert.match(modal.contentEl.children[0].textContent,/hooks\.json$/);
  const [, operation, group] = modal.contentEl.children[1].children;
  assert.equal(operation.textContent, "codexHook.append");
  assert.match(JSON.parse(group.textContent).hooks[0].command, /codex_hook\.py/);
  modal.buttons[0].click();
  assert.equal(modal.active,false);
  assert.deepEqual(saved,[]);
  assert.equal(integration(tab,"codex").text,"integration.install");
 });
 it("changing the language refreshes native settings search definitions",async()=>{
  const {tab,plugin,effects}=context();
  const def=flat(tab.getSettingDefinitions()).find(d=>d.name==="settings.language");
  const picker=controls(def);
  assert.equal(picker.values[0],"auto");
  await picker[0]("ru");assert.equal(plugin.settings.language,"ru");
  assert.deepEqual(effects,["config","refresh"]);               // config.json takes the new language too
 });
 it("the mail folder is saved on blur only, and only when it is a usable absolute path",async()=>{
  const {tab,plugin,saved}=context();const def=flat(tab.getSettingDefinitions()).find(d=>d.name==="mail.root");
  const control=controls(def);
  await control.type("/Users/me/par");
  assert.deepEqual(saved,[]);assert.equal(plugin.settings.agentMailRoot,"");
  for(const bad of ["relative/box","~/","/","~"]){
   await control.type(bad);await control.blur();
   assert.equal(control.error,"mail.root.invalid");
   assert.equal(control.value(),bad);
  }
  assert.deepEqual(saved,[]);assert.equal(plugin.settings.agentMailRoot,"");
  await control.type("/Users/me/mailbox");await control.blur();
  assert.equal(plugin.settings.agentMailRoot,"/Users/me/mailbox");assert.equal(saved.length,1);
  await control.type("");await control.blur();assert.equal(plugin.settings.agentMailRoot,"");
 });
 it("the mail launch flags are rewritten when the mail folder or the wake switch changes",async()=>{
  const {tab,effects}=context();const defs=flat(tab.getSettingDefinitions());
  assert.equal(defs.some(d=>/^mail\.setup/.test(d.name)),false);   // no manual connect row
  await controls(defs.find(d=>d.name==="mail.wake"))[0](false);
  assert.deepEqual(effects,["mail","refresh"]);
  const change=async (key,value)=>{
   const field=controls(defs.find(d=>d.name===key));
   await field.type(value);await field.blur();
  };
  await change("mail.root","/Users/me/mailbox");assert.deepEqual(effects,["mail","refresh","mail"]);
  await change("adv.python","/opt/python3");await settled();
  assert.deepEqual(effects,["mail","refresh","mail","mail","refresh"]);
  await change("adv.shell","/bin/zsh");
  assert.deepEqual(effects,["mail","refresh","mail","mail","refresh"]);
 });
});

describe("settings regressions",()=>{
 it("F1 displays effective categories and leaving them untouched preserves an absent key",async()=>{
  const {tab,config,effects}=context();
  const def=flat(tab.getSettingDefinitions()).find(d=>d.name==="cfg.domains");
  const categories=controls(def);
  assert.match(categories.values[0],/^work — .+\nprojects — .+\npersonal — .+$/);
  await categories.blur();
  assert.equal(Object.hasOwn(config,"domains"),false);
  assert.deepEqual(effects,[]);
  await categories.type("");await categories.blur();
  assert.deepEqual(config.domains,[]);
  assert.equal(controls(def).values[0],"","an explicitly empty list stays empty");
  await categories.blur();assert.equal(effects.length,1);
 });

 it("F2 skips untouched fields and saves edits only once on blur",async()=>{
  const {tab,config,plugin,saved,effects}=context();
  const defs=flat(tab.getSettingDefinitions());
  for(const key of ["cfg.vaults","cfg.roots","cfg.domains","cfg.rules","cfg.sensitive","cfg.tickets",
   "ai.model.classification","ai.model.catalog_summary","ai.model.handoff","ai.codexModel","agentSettings.home","mail.root"]){
   const def=defs.find(d=>d.name===key);
   const field=controls(def);
   await field.blur();
   await field.type(field.value());
   await field.blur();
   assert.deepEqual(effects,[],key);
  }
  assert.deepEqual(config,{models:{}});
  for(const [label,key,value] of [["mail.script","agentMailScript","/tmp/mail.py"],
   ["adv.python","pythonPath","/opt/python3"],["adv.shell","shellPath","/bin/zsh"]]){
   const field=controls(defs.find(d=>d.name===label));
   const count=saved.length;
   await field.type(value);
   assert.equal(saved.length,count,`${label} must wait for blur`);
   await field.blur();assert.equal(plugin.settings[key],value);
   await field.blur();assert.equal(saved.length,count+1,`${label} must save exactly once`);
  }
 });

 it("F3 disables both notification controls and preserves their values",async()=>{
  const {tab,plugin,saved}=context();
  Object.assign(plugin.settings,{systemNotify:true,noticeHold:"sticky"});
  const defs=flat(tab.getSettingDefinitions());
  const field=key=>controls(defs.find(d=>d.name===key));
  await field("settings.notify")[0](false);
  for(const [key,value] of [["settings.systemNotify",true],["settings.noticeHold","sticky"]]){
   const control=field(key);
   assert.equal(control.disabled,true);
   assert.equal(control.values[0],value);
   assert.equal(control.desc,key==="settings.noticeHold"?undefined:key+".desc");
  }
  assert.equal(saved.at(-1).systemNotify,true);assert.equal(saved.at(-1).noticeHold,"sticky");
  await field("settings.notify")[0](true);
  assert.equal(field("settings.systemNotify").disabled,false);
  assert.equal(field("settings.noticeHold").disabled,false);
 });

 it("F4 puts the invalid AI agent warning by its dropdown alone",async()=>{
  const {tab,plugin,config}=context();
  config.ai_agent="invalid";
  plugin.atlasRequest=async()=>({status:200,data:{sessions:3,indexing:false,ai_agent_error:"invalid AI agent from server"}});
  const defs=flat(tab.getSettingDefinitions());
  const status=new Element();
  const cleanup=defs.find(d=>d.name==="setup.index").render({settingEl:status});
  await new Promise(resolve=>setImmediate(resolve));
  cleanup();
  assert.match(JSON.stringify(status),/setup.indexed/);
  assert.doesNotMatch(JSON.stringify(status),/invalid AI agent from server/);
  const picker=controls(defs.find(d=>d.name==="ai.agent"));
  assert.deepEqual(picker.options.at(-1),["","ai.agent.invalid"]);
  assert.equal(picker.values[0],"");
  await picker[0]("codex");
  assert.equal(config.ai_agent,"codex");
 });
});

it("settings layout keeps section order and every shipped agent has its own fields",()=>{
 const {tab}=context();
 const defs=tab.getSettingDefinitions();
 assert.deepEqual(defs.map(def=>def.heading||def.name),[
  "cfg.heading","settings.general","settings.terminal",
  "settings.agentsHeading","ai.heading","settings.notificationsHeading","adv.mail","adv.diagnostics","support.title",
 ]);
 assert.deepEqual(defs[1].items.map(d=>d.name),["settings.language","updates.setting","settings.explorer","settings.loadAgentTabs"]);
 assert.deepEqual(defs[2].items.map(d=>d.name),["adv.shell","settings.fontSize"]);
 const pages=defs.find(def=>def.heading==="settings.agentsHeading").items;
 assert.deepEqual(pages.map(page=>page.id),["agent-claude","agent-codex","agent-opencode","agent-antigravity"]);
 for(const page of pages){
   const antigravity=page.id === "agent-antigravity";
   assert.deepEqual(page.items.filter(def=>def.visible?.()!==false).map(def=>def.name??def.heading),[
    "agentSettings.enabled","agentSettings.status","agentSettings.command","agentSettings.args","env.title",
    "agentSettings.launchDetails", ...(antigravity||page.id==="agent-opencode"?[]:["agentSettings.integrations"]),
    ...(page.id==="agent-codex"?["agentSettings.subscription"]:[]), ...(antigravity?[]:["agentSettings.models"]),
   ]);
   assert.equal(page.items[0].control.type,"toggle");
   for(const name of ["agentSettings.command","agentSettings.args",...(antigravity?[]:["agentSettings.home"])])
    assert.deepEqual(controls(flat(page.items).find(def=>def.name===name)).types,["text"]);
 }
 assert.deepEqual(pages.map(page=>flat(page.items).filter(def=>/^ai\.|^setup\.limits|^codexHook/.test(def.name)).map(def=>def.name)),[
   ["setup.limits","ai.model.classification","ai.model.catalog_summary","ai.model.handoff","ai.force1m"],
   ["codexHook","ai.codexModel"],
   ["ai.openCodeModel"], [],
 ]);
});

it("settings headings, rows, and state strings are translated and each sentence fits a short description",()=>{
 const {tab,plugin}=context();
 plugin.settings.agentsFound={codex:true};
 const settingsKey=/^(?:setup|settings|mail|ai|cfg|adv|codexHook|agentSettings|env|integration)(?:\.|$)|^updates\.setting/;
 for(const lang of languages){
  plugin.t=(key,vars)=>{
   assert.ok(Object.hasOwn(STRINGS[lang],key),`${lang}: ${key}`);
   return translate(lang,key,vars);
  };
  const defs=tab.getSettingDefinitions();
  for(const {name,desc,heading} of [...defs,...flat(defs)]){
   for(const text of [name,desc,heading].filter(Boolean)) assert.equal(text,text.trim());
   assert.ok((desc?.length||0)<=350,`${lang}: ${name} (${desc?.length})`);
  }
  for(const key of Object.keys(STRINGS.en).filter(key=>settingsKey.test(key))){
   const text=plugin.t(key);
   assert.equal(text,text.trim(),`${lang}: ${key}`);
   // The OpenCode instruction quotes the complete path to the manual requests menu.
   const limit = key === "ai.openCodeModel.desc" ? 151 : 120;
   if(key.endsWith(".desc")) assert.ok(text.split(/(?<=[.!?]) |(?<=[。！？])/u).every(sentence=>sentence.length<=limit),`${lang}: ${key} (${text.length})`);
  }
 }
});

it("all settings dictionaries have the same substitutions and the picker shows native names", () => {
  const en = loadSrc("settings-lang-en").default;
  for (const lang of languages) {
    const table = loadSrc("settings-lang-" + lang).default;
    checkDictionary(table, lang, en);
    assert.equal(table["ai.locale"], lang);
  }
  const { tab } = context();
  const picker = flat(tab.getSettingDefinitions()).find(d => d.name === "settings.language");
  assert.deepEqual(picker.control.options, {
    auto: "settings.language.auto", ru: "Русский", en: "English", es: "Español",
    "zh-CN": "简体中文", de: "Deutsch", fr: "Français", ja: "日本語", "pt-BR": "Português (Brasil)",
  });
});
