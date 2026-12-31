import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";
import Module from "node:module";
import { loadSrc } from "./load-src.mjs";
const original=Module._load;
const notices=[];
const settingsTabs = new WeakMap();
const owners=new WeakMap(), documents=new WeakMap();
const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-settings-host-"));
after(() => fs.rmSync(appRoot, { recursive: true, force: true }));
const modals = [];
class Modal {
 constructor(){this.modalEl = new Element();this.contentEl = this.modalEl.createDiv();this.buttons = [];modals.push(this);}
 setTitle(title){this.title=title;}
 open(){this.active=true;}
 close(){this.active=false;this.onClose?.();}
 addCancelButton(){this.buttons.push({click:()=>this.close()});}
 addButton(fn){
  const button={setButtonText(text){this.text=text;return this;},setDisabled(){return this;},
    setCta(){this.primary=true;return this;},setDestructive(){this.destructive=true;return this;},onClick(click){this.click=click;return this;}};
  this.buttons.push(button);fn(button);
 }
}
class Element {
 constructor(view=globalThis){this.children=[];this.isConnected=true;Object.defineProperty(this,"view",{value:view});}
 get ownerDocument(){
  if(!documents.has(this.view))documents.set(this.view,{defaultView:this.view,createElementNS:()=>new Element(this.view)});
  return documents.get(this.view);
 }
 contains(el){return this===el||this.children.some(child=>child.contains(el));}
 empty(){for(const child of this.children)child.disconnect();this.children=[];}
 disconnect(){this.isConnected=false;for(const child of this.children)child.disconnect();}
 addClass(){}
 classList={add(){},remove(){},toggle:(name,on)=>{(this.toggled??={})[name]=on;}};
 closest(){return null;}
 setAttribute(){}
 remove(){this.disconnect();}
 appendChild(node){this.children=this.children.filter(child=>child!==node);this.children.push(node);return node;}
 createDiv(options){const el=new Element(this.view);this.children.push(el);
  if(options?.text)el.textContent=options.text;
  if(options?.cls)el.className=options.cls;
  return el;}
 get textContent(){return this.content ?? this.children.map(node=>node.textContent).join("");}
 set textContent(value){this.content=value;}
 createEl(tag,{text,cls}={}){const el=this.createDiv();el.textContent=text;el.className=cls;return el;}
 createSpan(options){return this.createEl("span",options);}
 setText(text){this.textContent=text;}
}
class Row {
 constructor(container){
  this.settingEl=container.createDiv();
  this.controlEl=this.settingEl.createDiv();
  this.descEl=this.settingEl.createDiv();
  this.nameEl=this.settingEl.createDiv({cls:"setting-item-name"});
  this.handlers=formControls();
 }
 setName(name){this.settingEl.name=name;return this;}
 setDesc(desc){this.descEl.empty();this.settingEl.desc=this.handlers.desc=desc;return this;}
 setHeading(){return this;}
 setErrorMessage(error){this.settingEl.error=this.handlers.error=error;return this;}
 addButton(fn){
  const button={buttonEl:{},disabled:false,setCta(){this.primary=true;return this;},setButtonText(text){this.text=text;return this;},
   setDisabled(disabled){this.disabled=disabled;return this;},onClick(click){this.click=click;return this;}};
  (this.settingEl.buttons??=[]).push(button);fn(button);return this;
 }
 addExtraButton(fn){
  const button={extraSettingsEl:{},setIcon(icon){this.icon=icon;return this;},setTooltip(){return this;},
    onClick(click){this.click=click;return this;}};
  (this.settingEl.buttons??=[]).push(button);fn(button);return this;
 }
 addField(type,fn){
  this.settingEl.field=this.handlers;
  this.handlers.types.push(type);
  mountInput(this,this.handlers);
  fn(this.handlers.control);return this;
 }
 addToggle(fn){return this.addField("toggle",fn);}
 addText(fn){return this.addField("text",fn);}
 addTextArea(fn){return this.addField("area",fn);}
 addSlider(fn){return this.addField("slider",fn);}
 addDropdown(fn){return this.addField("dropdown",fn);}
}
class Tab { constructor(app,plugin){this.app=app;this.plugin=plugin;} }
Module._load = (id, parent, main) => {
 if (id === "obsidian") return { addIcon() {}, PluginSettingTab: Tab, Setting: Row, Modal, ConfirmationModal: Modal,
   Notice: class { constructor(message) { notices.push(message); } } };
 if (id === "electron") return {};
 const actual = original(id, parent, main);
 if (/\/settings-(agents|launch)\.js$/.test(parent?.filename)) {
  if (id === "./agent-resolver") return { ...actual, agentSettingsStatus: (plugin, ...args) =>
    settingsTabs.get(plugin)?.resolveAgentSettings(plugin, ...args) ?? actual.agentSettingsStatus(plugin, ...args) };
  if (id === "./settings-preview") return { ...actual, previewAgentLaunch: (plugin, ...args) =>
    settingsTabs.get(plugin)?.previewAgentSettings(plugin, ...args) ?? actual.previewAgentLaunch(plugin, ...args) };
 }
 return actual;
};
const {AtlasSettingTab}=loadSrc("settings");
const {AgentMethods}=loadSrc("agents");
const {DEFAULT_SETTINGS}=loadSrc("settings-model");
const {serverAgentSettings}=loadSrc("agent-resolver");
const {STRINGS,translate}=loadSrc("i18n");
Module._load=original;
function context({rendering=false,view}={}){
 const saved=[],effects=[], config={models:{}};
 const root=fs.mkdtempSync(path.join(appRoot,"fixture-"));
 const claude=path.join(root,"claude"), codex=path.join(root,"codex");
 fs.mkdirSync(claude);fs.mkdirSync(codex);
 const plugin={lang:()=>"en",settings:JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),t:(key,vars)=>vars?.agent ? `${key}.${vars.agent}` : key,
  readServerConfig:()=>config,writeServerConfig:cfg=>{
   Object.assign(config,cfg||{});
   const agents=serverAgentSettings(plugin.settings,config.agents);
   if(Object.keys(agents).length)config.agents=agents;
   effects.push(cfg||"config");
  },agentEnabled:()=>true,
  saveData:async data=>saved.push(JSON.parse(JSON.stringify(data))),
  register(){},refreshAgentButtons:()=>effects.push("buttons"),writeAgentArgs:()=>effects.push("args"),writeMailArgs:()=>effects.push("mail"),
  shellInfo:{CLAUDE_CONFIG_DIR:claude,CODEX_HOME:codex}, dataDir:()=>root,
  runtimeDir:()=>path.join(root,"session-atlas"), embeddedPayload:()=>null,
 };
 Object.assign(plugin,{
  macosVersion:async()=>"15.0",findPython:async()=>({path:"/bin/python3",version:"3.11"}),
  commandLineToolsInstalled:async()=>true,shellProbe:async()=>({claude:"/bin/claude",codex:"/bin/codex"}),
  healthInfo:async()=>({app:"session-atlas",port:8787}),atlasOrigin:()=>"http://127.0.0.1:8787",
  atlasRequest:async()=>({status:200,data:{sessions:3,indexing:false}}),

 });
 const tab=new AtlasSettingTab({},plugin);
 settingsTabs.set(plugin, tab);
 const bind=tab.bind.bind(tab);
 tab.bind=(...args)=>{const control=bind(...args);owners.set(control,tab);return control;};
 const definitions=tab.getSettingDefinitions.bind(tab);
 tab.getSettingDefinitions=()=>{
  const defs=definitions();
  for(const def of flat(defs))if(def.render)owners.set(def.render,tab);
  return defs;
 };
 tab.refreshDomState=()=>{};
 plugin.ensureServer=async()=>true;
 plugin.stopServer=()=>{};
 tab.containerEl=new Element(view??{setTimeout(){},clearTimeout(){}});
 tab.resolveAgentSettings=async (_plugin, kind, candidate) => candidate !== undefined ? {}
   : { path: "/fixture/bin/"+kind, home: "/fixture/home/"+kind, version:"2.3.2",
       method:"login shell", auto:{path:"/fixture/bin/"+kind, home:"/fixture/home/"+kind} };
 tab.previewAgentSettings=async (_plugin, kind, args, _status, cwd) => cwd
   ? { parts:[{ text:kind+" "+args, atlas:true }] } : {};
 let clean=[];
 const render = (page) => {
   for(const fn of clean)fn();
   clean=[];
   tab.containerEl.empty();
   tab.openCycle??={failedText:new Map()};
   const definitions=tab.getSettingDefinitions();
   const block=page ? definitions.flatMap(def=>def.items??[]).find(def=>def.id==="agent-"+page)?.items??[] : definitions;
   const visit = definition => {
     if(definition.type==="page")return;
     if(definition.items) return definition.items.forEach(visit);
     if(!definition.render&&!definition.control)return;
     const row=new Row(tab.containerEl).setName(definition.name).setDesc(definition.desc);
     const done=definition.control?nativeControls(definition,row):definition.render(row);
     if(done)clean.push(done);
   };
   block.forEach(visit);
 };
 let page;
 const open = kind => {page=kind;render(page);};
 tab.update=rendering?()=>render(page):()=>effects.push("refresh");
 return {tab,plugin,saved,effects,config,open,root,claude,codex};
}
const flat=defs=>defs.flatMap(d=>d.items?flat(d.items):[d]);
function formControls(){
 const handlers=[];handlers.values=[];handlers.options=[];handlers.types=[];
 const inputEl=new Element();
 inputEl.addEventListener=(type,fn)=>{handlers[["focus","blur"].includes(type)?type+"Event":type]=fn;};
 let value;
 const control={inputEl,setValue(next){value=next;handlers.values.push(value);return this;},getValue:()=>value,
  setLimits(){return this;},setDynamicTooltip(){return this;},setPlaceholder(placeholder){handlers.placeholder=placeholder;return this;},
  addOption(key,label){handlers.options.push([key,label]);return this;},
  setDisabled(disabled){handlers.disabled=disabled;return this;},onChange(fn){handlers.push(fn);return this;}};
 handlers.type=async next=>{
  value=next;
  for(const fn of handlers)await fn(next);
  await handlers.input?.();
 };
 handlers.value=()=>value;
 handlers.control=control;
 return handlers;
}
function mountInput(row,field){
 const input=field.control.inputEl;
 row.controlEl.children.push(input);
 input.parentElement=row.controlEl;
 Object.defineProperty(input,"ownerDocument",{value:row.controlEl.ownerDocument});
 input.matches=()=>field.types.some(type=>["text","area","textarea"].includes(type));
 field.focus=()=>{
  input.ownerDocument.activeElement=input;
  return field.focusEvent?.();
 };
 field.blur=input.blur=()=>{
  if(input.ownerDocument.activeElement===input)input.ownerDocument.activeElement=null;
  return field.blurEvent?.();
 };
 field.enter=()=>field.keydown?.({key:"Enter",preventDefault(){}});
}
function nativeControls(def,row){
 const tab=owners.get(def.control);
 const {type,key,validate,options,placeholder,disabled}=def.control;
 const field=row.handlers;
 mountInput(row,field);
 row.settingEl.field=field;
 field.types.push(type);
 field.control.setValue(tab.getControlValue(key));
 field.control.setPlaceholder(placeholder);
 field.disabled=typeof disabled==="function"?disabled():!!disabled;
 field.options=Object.entries(options??{});
 const commit=async value=>{
  const error=await validate?.(value);
  if(error){
   row.setErrorMessage(error);
   return;
  }
  row.setErrorMessage(null);
  await tab.setControlValue(key,value);
  if(!["text","textarea"].includes(type) && field.value()===value){
   field.control.setValue(tab.getControlValue(key));
  }
 };
 field.push(commit);
 field.type=async value=>{
  field.control.setValue(value);
  await commit(value);
 };
}
function controls(def){
 const tab=owners.get(def.control)??owners.get(def.render);
 if(tab)tab.openCycle??={failedText:new Map()};
 const row=new Row(tab?.containerEl??new Element());
 const {handlers}=row;
 handlers.details=row.descEl;
 handlers.settingEl=row.settingEl;
 row.setDesc(def.desc);
 if(def.control){
  nativeControls(def,row);return handlers;
 }
 handlers.buttons=row.settingEl.buttons??[];
 handlers.cleanup=def.render(row);
 handlers.buttons=row.settingEl.buttons??[];
 assert.ok(handlers.cleanup===undefined||typeof handlers.cleanup==="function");return handlers;
}
const definitionFor=(tab,key,kind)=> {
 const definitions=tab.getSettingDefinitions();
 const page=kind ? definitions.flatMap(def=>def.items??[]).find(def=>def.id==="agent-"+kind) : null;
 return flat(page?.items??definitions).find(def=>def.name===key);
};
const settled=()=>new Promise(resolve=>setImmediate(resolve));

export { AgentMethods, context, flat, controls, definitionFor, settled, notices, Element, STRINGS, translate, modals, Row };

export async function applyHome(input) {
 const before=modals.length;
 await input.buttons.at(-1).click();
 if(modals.length>before)await modals.at(-1).buttons.at(-1).click();
}

export function integration(tab,kind) {
 const row=controls(definitionFor(tab,kind==="codex"?"codexHook":"setup.limits",kind));
 assert.equal(row.buttons.length,1);
 return row.buttons[0];
}

export async function typeKeys(field, value) {
  let draft = "";
  const inputs = [];
  for (const key of value) inputs.push(field.type(draft += key));
  await Promise.all(inputs);
}
