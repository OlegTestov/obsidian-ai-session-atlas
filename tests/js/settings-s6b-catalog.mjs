import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import path from "node:path";
import { loadSrc } from "./helpers/load-src.mjs";
import { context, controls, definitionFor, Element, settled, translate } from "./helpers/settings.mjs";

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
  plugin.embeddedPayload=runtime.embeddedPayload;
  plugin.ensureServer=async (...args)=>(await runtime.startServer(...args)).ok;
  open();
  await settled();
  const address=tab.containerEl.children.find(row=>row.name==="setup.address");
  assert.equal(address.desc,"http://127.0.0.1:8787 · setup.restartWarning");
  await address.buttons.find(button=>button.text==="setup.replaceCatalog").click();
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
  const cleanup=definitionFor(tab,"Sessions").render({settingEl:element});
  try {
    await settled();
    const [catalog]=element.children[0].children;
    assert.equal(catalog.desc,plugin.t("setup.serverDown"));
    const restarting=controls(definitionFor(tab,"Local catalog address")).buttons[0].click();
    await settled();
    const launchedBeforeExit=launches.length;
    finishShutdown();
    await stopping;
    await restarting;
    assert.equal(launchedBeforeExit,1,"the old child still owned its shutdown");
    assert.deepEqual(launches,[oldChild,newChild]);
    assert.equal(plugin.serverProcess,newChild);
    cleanup();
    const cleanNew=definitionFor(tab,"Sessions").render({settingEl:element});
    await settled();
    assert.equal(element.children[0].children[0].desc,plugin.t("setup.indexed"));
    cleanNew();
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
  const render=()=>definitionFor(tab,"Sessions").render({settingEl:element});
  const cleanOld=render();
  await settled();
  const [oldRow]=element.children[0].children;
  assert.equal(oldRow.desc,plugin.t("setup.serverDown"));
  const restarting=controls(definitionFor(tab,"Local catalog address")).buttons[0].click();
  await settled();
  cleanOld();
  const cleanNew=render();
  try {
    await settled();
    assert.equal(checks,2, "initial check and preflight, none from the rebuilt row");
    release();
    await restarting;
    await settled();
    const [newRow]=element.children[0].children;
    assert.equal(newRow.desc,plugin.t("setup.indexed"));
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
  const render=()=>definitionFor(tab,"Sessions").render({settingEl:element});
  const tick=async()=>{
    const [[fn,delay]]=[...timers];
    assert.ok(delay>=2000 && delay<=3000);
    timers.delete(fn);
    await fn();
  };
  const clean=render();
  await settled();
  const [row]=element.children[0].children;
  assert.equal(row.desc,plugin.t("setup.serverDown"));
  await tick();
  assert.equal(row.desc,plugin.t("setup.serverDown"));
  up=true;
  await tick();
  assert.equal(row.desc,plugin.t("setup.indexed"));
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
