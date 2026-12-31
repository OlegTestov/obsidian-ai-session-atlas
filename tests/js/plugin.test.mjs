import { checkDictionary, languages } from "./helpers/locales.mjs";
// The Obsidian plugin bridge without Obsidian.
//
// The key property: commands run only on messages from the catalog. The catalog page shows text from
// other sessions, and a foreign origin must not be able to start anything.
//
// The sources are tested by default; ATLAS_PLUGIN_BUNDLE=<built main.js> runs the same checks on the
// build (bundle.test.mjs does that).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import timers, { setInterval } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";
import { getGlobal, setGlobal } from "./helpers/globals.mjs";
import { FIXTURES, ROOT, SRC, loadSrc, pluginClass } from "./helpers/load-src.mjs";

const require = Module.createRequire(import.meta.url);
const PAGE_PROTOCOL = require(path.join(ROOT, "atlas", "page_protocol.json"));

// Everything the plugin writes lands in a temp folder: its data folder, the uploads folder under
// HOME, test vaults. HOME is set before the sources load, since constants read it at load time.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-plugin-test-"));
process.env.HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.HOME);
const TEST_DATA = path.join(TMP, "data");
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// Stand-ins for what the plugin takes from Obsidian.
const views = {};
const intervals = [];
after(() => intervals.forEach(id => clearInterval(id)));
class FakeBase {
  constructor() {}
  registerView(type, factory) { views[type] = factory; }
  addRibbonIcon(icon, title) { (this.ribbons = this.ribbons || []).push({ icon, title }); }
  addCommand(c) { (this.commands = this.commands || []).push(c); }
  addSettingTab(tab) { this.settingTab = tab; }
  registerEvent() {}
  register() {}
  registerInterval(id) { intervals.push(id); return id; }
  registerDomEvent(target, type, fn, options) {
    (this.domEvents = this.domEvents || []).push({ target, type, fn, options });
  }
  async loadData() { return this.stored || null; }
  async saveData(data) { this.stored = data; }
}
const modals = [];
const menus = [];
const notices = [];
const registeredIcons = [];
const noticeObjects = [];
const lastNotice = () => noticeObjects[noticeObjects.length - 1];
// Obsidian's interface language, as getLanguage() reports it.
let obsidianLanguage = "ru";
// Real timers except the 10 s activity poll: tests never reach a live catalog server.
const window = { setTimeout, clearTimeout, clearInterval,
                      setInterval: (fn, ms) => (ms >= 10000 ? 0 : setInterval(fn, ms)),
                      addEventListener() {}, removeEventListener() {},
                      localStorage: { getItem: (k) => (k === "language" ? obsidianLanguage : null) } };
setGlobal("window", window);
let focusedWindow = true;
setGlobal("document", { addEventListener() {}, hasFocus: () => focusedWindow });
window.document = new EventTarget();
const systemNotes = [];
class FakeNotification {
  constructor(title, options) { this.title = title; this.body = options.body; systemNotes.push(this); }
}
FakeNotification.permission = "granted";
window.Notification = FakeNotification;
let windowFocusCalls = 0;
window.focus = () => { windowFocusCalls++; };
const stubs = {
  obsidian: {
    Plugin: FakeBase,
    ItemView: class { constructor(leaf) { this.leaf = leaf; } async setState() {} },
    View: class {},
    Modal: class {
      constructor(app) {
        this.app = app;
        const el = { empty() {}, setText() {}, createEl: () => el, createDiv: () => el,
                     addEventListener() {} };
        this.titleEl = el;
        this.contentEl = el;
      }
      open() { modals.push(this); }
      close() { this.onClose(); }
    },
    Notice: class {
      constructor(msg, duration) {
        this.msg = msg;
        this.duration = duration;
        this.hidden = false;
        notices.push(msg);
        const control = (tag, opts) => ({ tag, ...opts, attrs: {}, listeners: [],
          setAttribute(k, v) { this.attrs[k] = v; },
          addEventListener(type, fn) { this.listeners.push(fn); } });
        this.containerEl = { listeners: [], classes: [], children: [], isConnected: true,
          addEventListener(type, fn) { this.listeners.push(fn); },
          addClass(c) { this.classes.push(c); },
          createEl(tag, opts) { const el = control(tag, opts); this.children.push(el); return el; } };
        noticeObjects.push(this);
      }
      hide() { this.hidden = true; this.containerEl.isConnected = false; }
    },
    PluginSettingTab: class { constructor(app, plugin) { this.app = app; this.plugin = plugin; } },
    Menu: class {
      constructor() { this.items = []; menus.push(this); }
      addItem(fn) {
        const item = { setTitle(t) { this.title = t; return this; }, setIcon(i) { this.icon = i; return this; },
                       setDisabled(d) { this.disabled = d; return this; }, onClick(f) { this.click = f; return this; } };
        fn(item);
        this.items.push(item);
        return this;
      }
      addSeparator() { this.items.push({ title: "---" }); return this; }
      showAtMouseEvent(e) { this.shownAt = e; }
    },
    addIcon: (id, content) => registeredIcons.push([id, content]),
    getLanguage: () => obsidianLanguage,
    TFile: class { constructor(path) { this.path = path; } },
    Setting: class {},
  },
  electron: { remote: null },
};
const realLoad = Module._load;
Module._load = (request, parent, isMain) =>
  stubs[request] ? stubs[request] : realLoad(request, parent, isMain);

const BUNDLE = process.env.ATLAS_PLUGIN_BUNDLE ? path.resolve(process.env.ATLAS_PLUGIN_BUNDLE) : null;
const SessionAtlasPlugin = pluginClass(BUNDLE ? require(BUNDLE) : loadSrc("main"));
// Pure helpers come from the sources, also under the stand-ins (the build exports only the class).
const agents = loadSrc("agents");
const i18n = loadSrc("i18n");
const { AgentTerminalView, specialKey, canFit, applyTheme, isCloseRequest } = loadSrc("term-view");
const { AtlasView } = loadSrc("view");
const { agentHomeDir } = loadSrc("agent-home");
const { attachProcesses } = loadSrc("terminal");
Module._load = realLoad;
// No plugin instance in these tests writes to the real data folder.
SessionAtlasPlugin.prototype.dataDirOverride = TEST_DATA;
// Nor to the real ~/.claude: a fresh install turns the status line on there.
process.env.CLAUDE_CONFIG_DIR = path.join(TMP, "claude");
process.env.CODEX_HOME = path.join(TMP, "codex");

const readJson = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), "utf8"));
const settle = (ms = 50) => delay(ms);
const sleep = settle;
const EVIL = "https://evil.example";

const plugin = new SessionAtlasPlugin();
const opened = [];
plugin.openCommandInTerminal = (command, cwd, label) => opened.push({ command, cwd, label });

const good = {
  origin: "http://127.0.0.1:8787",
  data: { pageProtocol: PAGE_PROTOCOL, source: "session-atlas", type: "resume", command: "cd '/x' && claude --resume 1",
          cwd: "/x", title: "Test" },
};

it("reports the Atlas iframe's initial pane visibility and both resize transitions", async () => {
  const messages = [];
  const host = { atlasOrigin: () => good.origin, hostId: () => "instance 1", lang: () => "en", ensureServer: async () => true };
  const view = new AtlasView({}, host);
  const frame = {
    addEventListener(type, fn) { this[type] = fn; },
    contentWindow: { postMessage: (message, origin) => messages.push([message, origin]) },
  };
  view.contentEl = { clientWidth: 0, empty() {}, addClass() {}, createEl: () => frame };
  const resizeObserver = getGlobal("ResizeObserver");
  let resize;
  setGlobal("ResizeObserver", class {
    constructor(fn) { resize = fn; }
    observe() {}
    disconnect() {}
  });
  try {
    await view.renderOnce();
    await view.onOpen();
    assert.equal(new URL(frame.src).searchParams.get("host_visibility"), "1");
    assert.equal(new URL(frame.src).searchParams.get("host"), "instance 1");
    assert.deepEqual(messages, []);
    frame.load();
    view.contentEl.clientWidth = 300;
    resize();
    resize();
    view.contentEl.clientWidth = 0;
    resize();
    assert.deepEqual(messages, [false, true, false].map(visible => [
      { source: "session-atlas-host", type: "pane-visibility", visible }, good.origin,
    ]));
  } finally {
    await view.onClose();
    setGlobal("ResizeObserver", resizeObserver);
  }
});

it("remembers the selected workspace from its own cross-origin catalog frame", () => {
  const host = new SessionAtlasPlugin();
  host.atlasOrigin = () => good.origin;
  const view = new AtlasView({},host);
  const source = { get location() { throw new Error("cross-origin"); } };
  view.frame = {contentWindow:source};
  let saves = 0;
  view.app = host.app = {workspace:{getLeavesOfType:() => [{view}], requestSaveLayout:() => { saves++; }}};
  const hash = "#view=active&aw=week&ws=team";
  const event = {origin:good.origin,source,data:{source:"session-atlas",type:"view-state",hash}};
  host.handleMessage({...event,source:{}});
  host.handleMessage({...event,origin:EVIL});
  host.handleMessage({...event,data:{...event.data,hash:"https://example.com/"}});
  assert.equal(saves,0);
  host.handleMessage(event);
  host.handleMessage(event);
  assert.deepEqual(view.getState(),{hash});
  assert.equal(saves,1);
});

it("opening an existing catalog keeps its workspace and accepts an explicit destination", async () => {
  const host = new SessionAtlasPlugin();
  const hash = "#view=active&aw=week&ws=team";
  const applied = [];
  const leaf = {view:{}, getViewState:() => ({state:{hash}}), setViewState:state => applied.push(state.state.hash)};
  let revealed = 0;
  host.app = {workspace:{getLeavesOfType:() => [leaf], revealLeaf:() => { revealed++; }}};
  await host.openAtlas();
  leaf.view.frame = {};
  await host.openAtlas();
  await host.openAtlas("#view=search");
  assert.deepEqual(applied,[hash,"#view=search"]);
  assert.equal(revealed,3);
});

it("opening a group in a deferred catalog keeps the existing workspace and layout", async () => {
  const host = new SessionAtlasPlugin();
  const hash = "#am=full&lc=3x3&ws=team&aw=week";
  const applied = [];
  const leaf = {view:{}, getViewState:() => ({state:{hash}}), setViewState:state => applied.push(state.state.hash)};
  host.app = {workspace:{getLeavesOfType:() => [leaf], revealLeaf() {}}};
  host.groups = {groups:{group:{}}};
  await host.workspaceFromGroup("group");
  assert.deepEqual(applied,[hash + "&view=active&wg=group"]);
});

it("opening a group while the catalog iframe loads keeps the synced layout", async () => {
  const host = new SessionAtlasPlugin();
  const view = new AtlasView({}, host);
  const hash = "#am=full&lc=3x3&lf=4x2&ws=team&ad=work&ap=repo&at=tools&aw=week&agi=group";
  view.hash = hash;
  view.frame = { contentWindow: { location: { hash: "" } } };
  view.frameLoaded = false;
  const applied = [];
  const leaf = { view, getViewState: () => ({ state: view.getState() }),
    setViewState: state => applied.push(state.state.hash) };
  host.app = { workspace: { getLeavesOfType: () => [leaf], revealLeaf() {} } };
  host.groups = { groups: { group: {} } };
  await host.workspaceFromGroup("group");
  assert.deepEqual(applied, [hash + "&view=active&wg=group"]);
});

it("catalog state and group launch strip legacy search and session hashes", async () => {
  const host = new SessionAtlasPlugin();
  const view = new AtlasView({}, host);
  const layout = "#view=active&am=full&lc=3x3&lf=4x2&ws=team&ag=legacy&aw=week";
  const legacy = layout + "&q=legacy&s=old";
  let saves = 0;
  view.app = { workspace: { requestSaveLayout: () => { saves++; } } };
  view.render = () => {};
  await view.setState({ hash: legacy });
  assert.deepEqual(view.getState(), { hash: layout });
  view.rememberHash(legacy);
  assert.equal(saves, 0);
  view.rememberHash(legacy.replace("ws=team", "ws=other"));
  assert.deepEqual(view.getState(), { hash: layout.replace("ws=team", "ws=other") });
  assert.equal(saves, 1);
  const frame = { addEventListener() {} };
  view.contentEl = { empty() {}, addClass() {}, createEl: () => frame };
  host.ensureServer = async () => true;
  host.atlasOrigin = () => good.origin;
  let rendered;
  view.render = () => { rendered = view.renderOnce(); };
  const applied = [];
  const leaf = { getViewState: () => ({ state: { hash: legacy } }),
    setViewState: async ({ state }) => { applied.push(state.hash); await view.setState(state); } };
  host.app = { workspace: { getLeavesOfType: () => [leaf], revealLeaf() {} } };
  host.groups = { groups: { group: {} } };
  await host.workspaceFromGroup("group");
  await rendered;
  assert.deepEqual(applied, [layout + "&wg=group"]);
  assert.equal(new URL(frame.src).hash, applied[0]);
  assert.deepEqual(view.getState(), { hash: layout });
});

it("continuously open tabs stay eligible for restore without a save every poll", async () => {
  const hour = 60 * 60 * 1000;
  const now = 100 * hour;
  const session = { session_id: "open-tab", agent: "claude" };
  const host = new SessionAtlasPlugin();
  host.settings = { openSessions: [] };
  host.tabForSession = async () => true;
  const writes = [];
  host.saveData = async data => writes.push(structuredClone(data));
  host.initRestore();
  await host.trackOpenSessions([session], now);
  await host.trackOpenSessions([session], now + hour - 1);
  assert.equal(writes.length, 1);
  await host.trackOpenSessions([session], now + 4 * 24 * hour);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].openSessions[0].at, now + 4 * 24 * hour);
  const restarted = new SessionAtlasPlugin();
  restarted.settings = writes[1];
  restarted.saveData = async () => {};
  restarted.initRestore();
  await restarted.trackOpenSessions([], now + 4 * 24 * hour + 1);
  assert.deepEqual(restarted.restorable.map(row => row.session_id), [session.session_id]);
});

it("restore timestamp writes ignore polling order and keep each tab on its hourly cadence", async () => {
  const hour = 60 * 60 * 1000;
  const now = 100 * hour;
  const first = { session_id: "first-tab", agent: "claude" };
  const second = { session_id: "second-tab", agent: "claude" };
  const host = new SessionAtlasPlugin();
  host.settings = { openSessions: [] };
  host.tabForSession = async () => true;
  const writes = [];
  host.saveData = async data => writes.push(structuredClone(data.openSessions));
  host.initRestore();
  await host.trackOpenSessions([first], now);
  await host.trackOpenSessions([first, second], now + hour / 2);
  await host.trackOpenSessions([second, first], now + hour / 2 + 1);
  assert.equal(writes.length, 2);
  await host.trackOpenSessions([second, first], now + hour);
  assert.deepEqual(writes[2].map(({ session_id, at }) => [session_id, at]),
    [[second.session_id, now + hour / 2], [first.session_id, now + hour]]);
});

describe("catalog commands run only from the catalog", () => {
  const cases = [
    ["foreign origin", { ...good, origin: EVIL }, false],
    ["same port but https", { ...good, origin: "https://127.0.0.1:8787" }, false],
    ["no source", { ...good, data: { ...good.data, source: undefined } }, false],
    ["foreign source", { ...good, data: { ...good.data, source: "other" } }, false],
    ["unknown type", { ...good, data: { ...good.data, type: "exec" } }, false],
    ["empty command", { ...good, data: { ...good.data, command: "" } }, false],
    ["command is not a string", { ...good, data: { ...good.data, command: { toString: () => "rm" } } }, false],
    ["empty message", { origin: good.origin, data: null }, false],
    ["own resume", good, true],
    ["own new-session", { ...good, data: { ...good.data, type: "new-session" } }, true],
  ];
  for (const [name, event, shouldRun] of cases) {
    it(`${name}: ${shouldRun ? "runs" : "is rejected"}`, () => {
      const before = opened.length;
      plugin.handleMessage(event);
      assert.equal(opened.length > before, shouldRun);
    });
  }

  it("acts on messages addressed to this instance and ignores another instance's", () => {
    const other = new SessionAtlasPlugin();
    assert.notEqual(other.hostId(), plugin.hostId());
    assert.equal(plugin.hostId(), plugin.hostId());
    const addressed = id => ({ ...good, data: { ...good.data, source: `session-atlas:${id}` } });
    const before = opened.length;
    plugin.handleMessage(addressed(other.hostId()));
    plugin.handleMessage(addressed(""));
    assert.equal(opened.length, before, "a page of another instance");
    plugin.handleMessage(addressed(plugin.hostId()));
    assert.equal(opened.length, before + 1, "its own page");
  });

  it("requests reload before a legacy frame can mutate a terminal", () => {
    const before = opened.length;
    const previous = notices.length;
    const source = {};
    const workspace = plugin.app.workspace;
    const getLeaves = workspace.getLeavesOfType;
    const view = { frame: { contentWindow: source } };
    const otherSource = {};
    const otherView = { frame: { contentWindow: otherSource } };
    workspace.getLeavesOfType = () => [{ view }, { view: otherView }];
    try {
      const old = { ...good, source, data: { ...good.data, pageProtocol: undefined } };
      plugin.handleMessage(old);
      plugin.handleMessage(old);
      assert.equal(opened.length, before);
      assert.equal(notices.length, previous + 1);
      assert.match(String(notices.at(-1)), /reload|перезагрузи/);
      plugin.handleMessage({ ...old, source: otherSource });
      assert.equal(notices.length, previous + 2);
    } finally {
      if (getLeaves) workspace.getLeavesOfType = getLeaves;
      else delete workspace.getLeavesOfType;
    }
  });

  it("refuses a stale terminal action even when its catalog frame is no longer registered", () => {
    const before = opened.length;
    plugin.handleMessage({ ...good, source: {}, data: { ...good.data, pageProtocol: undefined } });
    assert.equal(opened.length, before);
  });

  it("passes the command unchanged", () => {
    assert.equal(opened[0].command, good.data.command);
  });

  it("passes the working folder", () => {
    assert.equal(opened[0].cwd, "/x");
  });
});

describe("plugin sources", () => {
  // The embedded page may use fetch; only the plugin's own sources are checked.
  const source = fs.readdirSync(SRC).filter((f) => f.endsWith(".js"))
    .map((f) => fs.readFileSync(path.join(SRC, f), "utf8")).join("\n");

  it("the health probe goes through node http, not fetch", () => {
    // From Obsidian a fetch is cross-origin (app:// scheme), and the server rejects it by Origin.
    assert.ok(!/fetch\(/.test(source), "the health probe must use node http, not fetch");
    assert.ok(/from "http"/.test(source), "the plugin must use node http");
  });

  it("the catalog tab has no extra scrollbar", () => {
    // An inline iframe adds an outer 4 px scrollbar (measured: 304 vs 300).
    const css = fs.readFileSync(path.join(SRC, "..", "styles.css"), "utf8");
    assert.ok(/\.session-atlas-frame \{[^}]*display: block/.test(css), "the catalog iframe is a block");
    assert.ok(/\.session-atlas-view \{[^}]*overflow: hidden/.test(css), "the container does not scroll");
    assert.ok(/"session-atlas-frame"/.test(source) && /"session-atlas-view"/.test(source), "the classes are set on the elements");
  });

  it("rendering is guarded against overlap", () => {
    // Two overlapping async renders would each draw an error block.
    assert.ok(/this\.rendering/.test(source));
  });
});

// --- the Active view: terminal tab list, focusing and closing with confirmation ---

const terminalLeaf = (pid, title) => ({
  view: {
    emulator: { pseudoterminal: Promise.resolve({ shell: Promise.resolve({ pid, stdin: { write() {} } }) }) },
    getDisplayText: () => title,
  },
  detached: false,
  detach() { this.detached = true; },
});
const hungLeaf = { view: { emulator: { pseudoterminal: new Promise(() => {}) },
                           getDisplayText: () => "hung" }, detach() {} };
const leafA = terminalLeaf(5001, "Claude A");
const leafB = terminalLeaf(5002, "Claude B");
const otherLeaf = { view: { getDisplayText: () => "Note" }, detach() {} };
let leaves = [leafA, hungLeaf, leafB];
const workspace = { active: null, revealed: null };
plugin.app = {
  plugins: { enabledPlugins: new Set(["terminal"]) },
  workspace: {
    getLeavesOfType: (type) => (type === "terminal:terminal" ? leaves
      : type === "session-atlas-terminal" ? [] : [otherLeaf]),
    setActiveLeaf: (leaf) => { workspace.active = leaf; },
    revealLeaf: (leaf) => { workspace.revealed = leaf; },
    // Stands in for Obsidian: the active view's leaf is whatever a test sets as activeLeaf.
    getActiveViewOfType() { return this.activeLeaf ? { leaf: this.activeLeaf } : null; },
  },
};
plugin.pendingCloseConfirms = new WeakSet();

const replies = [];
const frame = { postMessage: (msg, origin) => replies.push({ msg, origin }) };
const msg = (data, origin = good.origin) =>
  ({ origin, source: frame, data: { source: "session-atlas", pageProtocol: PAGE_PROTOCOL, ...data } });
const lastReply = () => replies[replies.length - 1].msg;
const healthOf = async () => (await plugin.terminalReport()).health;

describe("Active view: terminal tabs", () => {
  it("lists only terminals with a live PTY", async () => {
    plugin.handleMessage(msg({ type: "list-tabs" }));
    await settle(1200);   // a hung tab drops out by timeout instead of blocking the reply
    const tabs = replies.length ? replies[0].msg.tabs : [];
    assert.deepEqual(tabs.map((t) => t.ptyPid), [5001, 5002]);
  });

  it("replies only to the catalog origin", () => {
    assert.equal(replies[0] && replies[0].origin, good.origin);
  });

  it("marks the reply with the host source", () => {
    assert.equal(replies[0] && replies[0].msg.source, "session-atlas-host");
  });

  it("reports the terminal link as working", () => {
    const health = replies[0] && replies[0].msg.health;
    assert.ok(health);
    assert.equal(health.ok, true);
    assert.equal(health.reason, null);
  });

  // The link breaks for a clear reason, and the page shows it.
  it("link: the Terminal plugin is not required", async () => {
    leaves = [leafA, leafB];
    plugin.app.plugins.enabledPlugins.delete("terminal");
    const h = await healthOf();
    plugin.app.plugins.enabledPlugins.add("terminal");
    assert.ok(h.ok, JSON.stringify(h));
  });

  it("link: tabs without a process", async () => {
    leaves = [hungLeaf];
    const h = await healthOf();
    assert.equal(h.ok, false);
    assert.match(h.reason, /не удалось определить процессы/);
  });

  it("link: a terminal without input", async () => {
    const mute = { view: { emulator: { pseudoterminal: Promise.resolve({ shell: Promise.resolve({ pid: 5003 }) }) },
                           getDisplayText: () => "no input" } };
    leaves = [mute];
    const h = await healthOf();
    assert.equal(h.ok, false);
    assert.match(h.reason, /не принимает ввод/);
  });

  it("link: no tabs still means a working link", async () => {
    leaves = [];
    const h = await healthOf();
    assert.ok(h.ok);
    assert.match(h.reason, /вкладок терминала нет/);
  });

  it("link: the reason is in English when Obsidian is English", async () => {
    // The reason is in the plugin's language: the page shows it as is.
    obsidianLanguage = "en";
    const h = await healthOf();
    obsidianLanguage = "ru";
    leaves = [leafA, leafB];
    assert.ok(h.ok);
    assert.equal(h.reason, "no terminal tabs");
  });

  it("a foreign origin gets no tab list", async () => {
    plugin.handleMessage(msg({ type: "list-tabs" }, EVIL));
    await settle();
    assert.equal(replies.length, 1);
  });

  it("sends the unread sessions and forgets the ones the page has seen", async () => {
    const a = "11111111-1111-1111-1111-111111111111";
    const b = "22222222-2222-2222-2222-222222222222";
    plugin.unread = new Set([a, b]);
    plugin.seenAt = new Map();
    plugin.handleMessage(msg({ type: "list-tabs" }));
    await settle(1200);
    assert.deepEqual(lastReply().unread, [a, b]);
    plugin.handleMessage(msg({ type: "seen", ids: [a] }, EVIL));
    assert.deepEqual(plugin.unreadIds(), [a, b], "a foreign page cannot clear marks");
    plugin.handleMessage(msg({ type: "seen", ids: [a] }));
    await settle(1200);
    assert.deepEqual(lastReply().unread, [b], "the reply carries what is left");
    const count = replies.length;
    plugin.handleMessage(msg({ type: "seen", ids: [a] }));
    await settle(300);
    assert.equal(replies.length, count, "nothing changed: no reply");
  });

  it("tells the page whether the Atlas tab is in front", async () => {
    plugin.atlasInFront = (target) => !!target;   // the hint is asked for the page that asked
    try {
      plugin.handleMessage(msg({ type: "list-tabs" }));
      await settle(1200);
      assert.equal(lastReply().front, true);
    } finally {
      delete plugin.atlasInFront;
    }
    plugin.handleMessage(msg({ type: "list-tabs" }));
    await settle(1200);
    assert.equal(lastReply().front, false, "the tab under test is not the Atlas view");
  });

  it("Go to opens the right tab", async () => {
    plugin.handleMessage(msg({ type: "focus-tab", ptyPid: 5002 }));
    await settle();
    assert.equal(workspace.active, leafB);
    assert.equal(workspace.revealed, leafB);
  });

  it("a non-numeric or system PID is ignored", async () => {
    workspace.active = null;
    plugin.handleMessage(msg({ type: "focus-tab", ptyPid: "5002" }));
    plugin.handleMessage(msg({ type: "focus-tab", ptyPid: 1 }));
    await settle();
    assert.equal(workspace.active, null);
  });

  it("Close asks first", async () => {
    plugin.handleMessage(msg({ type: "close-tab", ptyPid: 5001, title: "Session A" }));
    await settle();
    assert.equal(modals.length, 1);
    assert.equal(leafA.detached, false);
  });

  it("a second click opens no second dialog", async () => {
    plugin.handleMessage(msg({ type: "close-tab", ptyPid: 5001, title: "Session A" }));
    await settle();
    assert.equal(modals.length, 1);
  });

  it("the dialog names the session", () => {
    assert.match(modals[0].text, /Session A/);
  });

  it("Keep leaves the tab open", () => {
    modals[0].close();
    assert.equal(leafA.detached, false);
  });

  it("the dialog opens again after Keep", async () => {
    plugin.handleMessage(msg({ type: "close-tab", ptyPid: 5001, title: "Session A" }));
    await settle();
    assert.equal(modals.length, 2);
  });

  it("confirming closes exactly this tab", () => {
    modals[1].confirmed = true;
    modals[1].close();
    assert.equal(leafA.detached, true);
    assert.equal(leafB.detached, false);
  });

  it("a PID without our tab: no dialog, no close", async () => {
    plugin.handleMessage(msg({ type: "close-tab", ptyPid: 4242, title: "foreign" }));
    await settle();
    assert.equal(modals.length, 2);
    assert.ok(notices.some((n) => /уже закрыта/.test(n)), JSON.stringify(notices));
  });

  it("a foreign origin cannot close", async () => {
    plugin.handleMessage(msg({ type: "close-tab", ptyPid: 5002 }, EVIL));
    await settle();
    assert.equal(modals.length, 2);
    assert.equal(leafB.detached, false);
  });
});

// --- quick reply: text is typed into the tab as if by hand ---

const typed = [];
const typingLeaf = {
  view: {
    emulator: { pseudoterminal: Promise.resolve({ shell: Promise.resolve({
      pid: 6001, stdin: { write: (chunk) => typed.push(chunk) } }) }) },
    getDisplayText: () => "Claude C",
  },
  detach() {},
};
let onType = null;                 // the tab's screen reacts to key presses, like a live CLI
// A tab with an open dialog accepts input too: the refusal must come from the status, not the tab.
const dialogLeaf = {
  view: {
    emulator: { pseudoterminal: Promise.resolve({ shell: Promise.resolve({
      pid: 6002, stdin: { write: (chunk) => { typed.push(chunk); if (onType) onType(chunk); } } }) }) },
    getDisplayText: () => "Claude D",
  },
  detach() {},
};
const parents = { 7001: 7000, 7000: 6001, 6001: 900, 8001: 6002, 6002: 900, 9001: 5002 };
const sessionStates = { 7001: { sessionId: "sess-c", status: "idle" },
                        8001: { sessionId: "sess-b", status: "waiting", waitingFor: "input needed" },
                        9001: { sessionId: "sess-e", status: "idle" } };
const sendMsg = (extra, origin) => msg(Object.assign({ type: "send-text", ptyPid: 6001,
  claudePid: 7001, sessionId: "sess-c", text: "проверь тесты", nonce: "n" }, extra), origin);

/** Sends a message and reports what came back and what was typed into the tab. */
async function exchange(message, wait) {
  typed.length = 0;
  const before = replies.length;
  const schedule = window.setTimeout, cancel = window.clearTimeout;
  const timers = new Map();
  let time = 0, id = 0;
  window.setTimeout = (fn, ms, ...args) => {
    timers.set(++id, { at: time + ms, run: () => fn(...args) });
    return id;
  };
  window.clearTimeout = key => timers.delete(key);
  try {
    plugin.handleMessage(message);
    for (;;) {
      await new Promise(resolve => setImmediate(resolve));
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > (wait ?? 50)) break;
      timers.delete(next[0]);
      time = next[1].at;
      next[1].run();
    }
  } finally {
    window.setTimeout = schedule;
    window.clearTimeout = cancel;
  }
  return { reply: replies.length > before ? lastReply() : null, typed: typed.slice() };
}
/** A reply of this type with this verdict, and exactly these keys typed. */
function expectReply(r, type, ok, keys) {
  assert.ok(r.reply, "no reply");
  if (type) assert.equal(r.reply.type, type);
  assert.equal(r.reply.ok, ok, r.reply.reason);
  assert.deepEqual(r.typed, keys);
}
/** A foreign origin: no reply and nothing typed. */
function expectSilence(r) {
  assert.equal(r.reply, null);
  assert.deepEqual(r.typed, []);
}

describe("quick reply", () => {
  before(() => {
    leaves = [typingLeaf, dialogLeaf, leafB];
    plugin.parentPid = (pid) => parents[pid] || 0;
    plugin.readSessionState = (pid) => sessionStates[pid] || null;
  });
  // Enter follows the paste after a pause.
  const send = (extra, origin) => exchange(sendMsg(extra, origin), 650);
  const cases = [
    ["one line: text, then Enter", {}, true, ["проверь тесты", "\r"]],
    ["multi-line: as a paste, then Enter", { text: "раз\nдва" }, true, ["\x1b[200~раз\nдва\x1b[201~", "\r"]],
    ["control characters are stripped", { text: "\x03стоп\x1b[2J" }, true, ["стоп[2J", "\r"]],
    ["dialog open (waiting): refused", { ptyPid: 6002, claudePid: 8001, sessionId: "sess-b" }, false, []],
    ["process not from this tab: refused", { claudePid: 9001, sessionId: "sess-e" }, false, []],
    ["another session in the process file: refused", { sessionId: "other" }, false, []],
    ["empty message: refused", { text: "   " }, false, []],
    ["too long: refused", { text: "я".repeat(20001) }, false, []],
    ["no such tab: refused", { ptyPid: 4242 }, false, []],
    ["PID as a string: refused", { claudePid: "7001" }, false, []],
  ];
  for (const [name, extra, ok, keys] of cases) {
    it(name, async () => expectReply(await send(extra), null, ok, keys));
  }
  it("foreign origin: no reply, no input", async () => expectSilence(await send({}, EVIL)));

  it("the reply carries the request nonce", () => {
    assert.equal(lastReply().nonce, "n");
  });

  // Images: only from the catalog's uploads folder and only existing files.
  describe("images", () => {
    const uploads = path.join(plugin.dataDir(), "uploads");
    const pic = path.join(uploads, "test-plugin-bridge.png");
    const outside = path.join(TMP, "outside.png");
    before(() => {
      assert.ok(uploads.startsWith(TMP), "the uploads folder must be inside the temp folder");
      fs.mkdirSync(uploads, { recursive: true });
      fs.writeFileSync(pic, "png");
      fs.writeFileSync(outside, "png");
    });
    const imageCases = [
      ["image: path as a separate paste, then the text", () => ({ images: [pic], text: "что тут?" }), true,
       () => ["\x1b[200~" + pic + "\x1b[201~ ", "что тут?", "\r"]],
      ["image only, no text", () => ({ images: [pic], text: "" }), true, () => ["\x1b[200~" + pic + "\x1b[201~ ", "\r"]],
      ["image outside the uploads folder: refused", () => ({ images: [outside] }), false, () => []],
      ["escaping the folder with ..: refused",
       () => ({ images: [path.join(uploads, "..", "..", "outside.png")] }), false, () => []],
      ["missing image: refused", () => ({ images: [path.join(uploads, "missing.png")] }), false, () => []],
      ["not an image by extension: refused", () => ({ images: [pic.replace(".png", ".sh")] }), false, () => []],
      ["more than five images: refused", () => ({ images: Array(6).fill(pic) }), false, () => []],
    ];
    for (const [name, extra, ok, keys] of imageCases) {
      it(name, async () => expectReply(await send(extra()), null, ok, keys()));
    }
  });
});

// --- answering a dialog from the card: the tab's screens are real snapshots of a live Claude Code ---

const screens = readJson("dialog_screens.json");
let screen = screens.bash;
const dialogMsg = (type, extra, origin) => msg(Object.assign({ type, ptyPid: 6002,
  claudePid: 8001, sessionId: "sess-b", nonce: "d" }, extra), origin);
const ask = async (extra) => (await exchange(dialogMsg("read-dialog", extra), 50)).reply;
const press = (extra, origin) => exchange(dialogMsg("answer-dialog", extra, origin), 50);
const note = "Используй printf вместо echo, а файл положи в /tmp/claude-501/probe2 — и добавь проверку, "
  + "что он создан, командой test -f; это длинное замечание";

/** Plan feedback: the screen changes in response to typed keys as listed in reactions. */
async function feedback(reactions, expectOk, extra) {
  screen = screens.plan;
  onType = (chunk) => { if (reactions[chunk] !== undefined) screen = reactions[chunk]; };
  const r = await exchange(dialogMsg("answer-dialog", Object.assign({ option: 3, text: "Tell Claude what to change",
                                                                      feedback: note }, extra)),
                           expectOk ? 400 : 3500);
  onType = null;
  return r;
}

describe("dialog answers", () => {
  before(() => {
    dialogLeaf.view.emulator.terminal = {
      get rows() { return screen.length; },
      buffer: { active: { baseY: 0, getLine: (i) => ({ translateToString: () => screen[i] }) } },
    };
  });

  it("Bash dialog: title, command, three options", async () => {
    const seen = await ask();
    assert.equal(seen && seen.type, "dialog");
    assert.equal(seen.dialog.title, "Bash command");
    assert.equal(seen.dialog.details[0], "touch /tmp/claude-501/probeA");
    assert.equal(seen.dialog.options.map((o) => o.text).join("|"),
                 "Yes|Yes, and always allow access to /tmp/claude-501 from this project|No");
  });
  it("Yes: one digit, no Enter", async () => expectReply(await press({ option: 1, text: "Yes" }), "answered", true, ["1"]));
  it("No: digit 3", async () => expectReply(await press({ option: 3, text: "No" }), "answered", true, ["3"]));
  it("label mismatch: refused", async () =>
    expectReply(await press({ option: 1, text: "Yes, and always" }), "answered", false, []));
  it("number not on screen: refused", async () =>
    expectReply(await press({ option: 4, text: "No" }), "answered", false, []));
  it("number as a string: refused", async () =>
    expectReply(await press({ option: "1", text: "Yes" }), "answered", false, []));
  it("foreign origin: no reply, no key press", async () =>
    expectSilence(await press({ option: 1, text: "Yes" }, EVIL)));
  it("another session id: refused", async () =>
    expectReply(await press({ option: 1, text: "Yes", sessionId: "other" }), "answered", false, []));
  it("edit dialog: No is digit 3 too", async () => {
    screen = screens.edit;
    expectReply(await press({ option: 3, text: "No" }), "answered", true, ["3"]);
  });
  it("edit dialog option 2: the full wrapped label", async () => {
    const text = "Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)";
    expectReply(await press({ option: 2, text }), "answered", true, ["2"]);
  });
  it("Bash option 2 on the edit screen: refused", async () => {
    const text = "Yes, and always allow access to /tmp/claude-501 from this project";
    expectReply(await press({ option: 2, text }), "answered", false, []);
  });
  it("question: the text field and Chat about this are options too", async () => {
    screen = screens.question;
    const seen = await ask();
    assert.equal(seen.dialog.kind, "question");
    assert.equal(seen.dialog.title, "Colour");
    assert.equal(seen.dialog.question, "Which colour do you prefer?");
    assert.equal(seen.dialog.options.map((o) => o.text).join("|"), "Red|Blue|Type something.|Chat about this");
    assert.equal(seen.dialog.options[1].detail, "Cool, calm, serene");
    assert.deepEqual(seen.dialog.options[2], { n: 3, text: "Type something.", detail: "", freeText: true,
                                               selected: false, typed: "" });
    assert.ok(!seen.dialog.options[3].freeText);
  });
  it("question: Blue is digit 2", async () =>
    expectReply(await press({ option: 2, text: "Blue" }), "answered", true, ["2"]));
  it("question: Chat about this is its digit, at once", async () =>
    expectReply(await press({ option: 4, text: "Chat about this" }), "answered", true, ["4"]));
  it("question: the text field's digit alone is refused (it only moves the cursor)", async () =>
    expectReply(await press({ option: 3, text: "Type something." }), "answered", false, []));

  // Own answer, real screens of a fresh session: the question drawn at the top, empty rows below.
  const own = "green please";
  const freeText = async (reactions, expectOk, extra) => {
    screen = screens.free_question;
    onType = (chunk) => { if (reactions[chunk] !== undefined) screen = reactions[chunk]; };
    const r = await exchange(dialogMsg("answer-dialog", Object.assign({ option: 3, text: "Type something.",
                                                                        feedback: own }, extra)),
                             expectOk ? 400 : 3500);
    onType = null;
    return r;
  };
  it("own answer: the screens parse (fresh session, field selected, text typed)", async () => {
    screen = screens.free_question;
    const q = (await ask()).dialog;
    assert.equal(q.title, "Preference");
    assert.equal(q.question, "Which color do you prefer?");
    assert.equal(q.options.map((o) => `${o.n}.${o.text}`).join("|"), "1.Red|2.Blue|3.Type something.|4.Chat about this");
    assert.match(q.options[0].detail, /^A warm, energetic color/);
    screen = screens.free_selected;
    const sel = (await ask()).dialog.options[2];
    assert.deepEqual([sel.freeText, sel.selected, sel.typed], [true, true, ""]);
    screen = screens.free_typed;
    const typed = (await ask()).dialog.options[2];
    assert.deepEqual([typed.text, typed.selected, typed.typed], ["Type something.", true, own]);
  });
  it("own answer: the answered and declined screens are not dialogs", async () => {
    for (const name of ["free_answered", "chat_declined"]) {
      screen = screens[name];
      assert.equal((await ask()).dialog, null, name);
    }
  });
  it("own answer: digit, field selected, text, screen check, Enter", async () =>
    expectReply(await freeText({ 3: screens.free_selected, [own]: screens.free_typed }, true), null, true,
                ["3", own, "\r"]));
  it("own answer: the field did not take the cursor, nothing typed", async () =>
    expectReply(await freeText({}, false), null, false, ["3"]));
  it("own answer: other text on screen, Enter is not pressed", async () =>
    expectReply(await freeText({ 3: screens.free_selected, [own]: screens.free_selected }, false), null, false,
                ["3", own]));
  it("own answer: the option moved to another number, refused", async () =>
    expectReply(await freeText({}, false, { option: 2 }), null, false, []));
  it("own answer through a plain option label: refused", async () =>
    expectReply(await freeText({}, false, { text: "Red" }), null, false, []));
  it("own answer: text already typed in the tab, refused", async () => {
    const r = await (async () => {
      onType = null;
      screen = screens.free_typed;
      return exchange(dialogMsg("answer-dialog", { option: 3, text: "Type something.", feedback: own }), 400);
    })();
    expectReply(r, null, false, []);
  });
  it("own answer: the dialog became a plan, refused", async () =>
    expectReply(await freeText({ 3: screens.plan_selected }, false), null, false, ["3"]));
  it("own answer: line breaks become one line", async () =>
    expectReply(await freeText({ 3: screens.free_selected, [own]: screens.free_typed }, true,
                               { feedback: "green\n  please" }), null, true, ["3", own, "\r"]));
  it("several questions: answered only in the tab", async () => {
    screen = screens.multi;
    const seen = await ask();
    assert.ok(seen.dialog);
    assert.equal(seen.dialog.answerable, false);
    assert.equal(seen.dialog.title, "Colour · Fruits");
    assert.match(seen.dialog.reason, /^(Несколько вопросов разом|Several questions at once)/);
  });
  it("several questions: key press refused", async () =>
    expectReply(await press({ option: 1, text: "Red" }), "answered", false, []));

  // Leaving plan mode, real screens: the dialog, the cursor in the feedback field, the typed text.
  it("plan: approval by buttons, the feedback field apart, the plan path", async () => {
    screen = screens.plan;
    const seen = await ask();
    assert.equal(seen.dialog.kind, "plan");
    assert.match(seen.dialog.title, /^(План готов|Plan ready)$/);
    assert.equal(seen.dialog.options.map((o) => o.text).join("|"), "Yes, auto-accept edits|Yes, manually approve edits");
    assert.equal(seen.dialog.feedback.n, 3);
    assert.equal(seen.dialog.feedback.typed, "");
    assert.ok(!seen.dialog.feedback.selected);
    assert.match(seen.dialog.planPath, /^~\/\.claude\/plans\/plan-how-to-create-[\w-]+\.md$/);
  });
  it("plan: proceed is digit 1", async () =>
    expectReply(await press({ option: 1, text: "Yes, auto-accept edits" }), "answered", true, ["1"]));
  it("plan feedback: digit, text, screen check, Enter", async () =>
    expectReply(await feedback({ 3: screens.plan_selected, [note]: screens.plan_typed }, true), null, true,
                ["3", note, "\r"]));
  it("plan feedback: the field did not open, the text is not typed", async () =>
    expectReply(await feedback({}, false), null, false, ["3"]));
  it("plan feedback: other text on screen, Enter is not pressed", async () =>
    expectReply(await feedback({ 3: screens.plan_selected }, false), null, false, ["3", note]));
  it("plan feedback for another option number: refused", async () =>
    expectReply(await feedback({}, false, { option: 1 }), null, false, []));
  it("plan feedback: line breaks become one line", async () =>
    expectReply(await feedback({ 3: screens.plan_selected, [note]: screens.plan_typed }, true,
                               { feedback: note.replace(", а файл", ",\nа файл") }), null, true, ["3", note, "\r"]));

  // A question with previews (Claude Code 2.1.291): a digit only moves the highlight, Enter answers it.
  const DOWN = "\x1b[B";
  const previewPress = async (start, reactions, extra, type = "answer-dialog", expectOk = true) => {
    screen = screens[start];
    onType = (chunk) => { if (reactions[chunk] !== undefined) screen = screens[reactions[chunk]]; };
    const r = await exchange(dialogMsg(type, extra), expectOk ? 400 : 3500);
    onType = null;
    return r;
  };
  it("preview question: options from the left column, the preview from the frame, notes and chat", async () => {
    screen = screens.preview_narrow;
    const d = (await ask()).dialog;
    assert.equal(d.pick, "enter");
    assert.deepEqual(d.options.map((o) => o.text), ["Yes, all 5", "Yes, with changes", "Not now"]);
    assert.equal(d.highlighted, 1);
    assert.equal(d.preview.n, 1);
    assert.ok(d.preview.lines.some((l) => l.includes("Answer in the language of the")));
    assert.ok(!JSON.stringify(d).match(/[┌┐└┘│]/), "no frame characters");
    assert.deepEqual(d.notes, { editing: false, text: "" });
    assert.deepEqual(d.chat, { selected: false });
    screen = screens.preview_notes_typed;
    assert.deepEqual((await ask()).dialog.notes, { editing: true, text: "keep it short" });
  });
  it("preview question: digit, highlight checked on screen, Enter", async () =>
    expectReply(await previewPress("preview_wide", { 3: "preview_digit_moved" }, { option: 3, text: "Not now" }),
                "answered", true, ["3", "\r"]));
  it("preview question: the highlight did not move, Enter is not pressed", async () =>
    expectReply(await previewPress("preview_wide", {}, { option: 3, text: "Not now" }, "answer-dialog", false),
                "answered", false, ["3"]));
  it("preview question: another option under that digit is refused before any key", async () =>
    expectReply(await previewPress("preview_wide", {}, { option: 3, text: "Yes, all 5" }, "answer-dialog", false),
                "answered", false, []));
  it("preview question: a note goes with the option (digit, n, text, check, Enter)", async () =>
    expectReply(await previewPress("preview_narrow", { n: "preview_notes", "keep it short": "preview_notes_typed" },
                                   { option: 1, text: "Yes, all 5", note: "keep it short" }),
                "answered", true, ["1", "n", "keep it short", "\r"]));
  it("preview question: the note on screen differs, Enter is not pressed", async () =>
    expectReply(await previewPress("preview_narrow", { n: "preview_notes" },
                                   { option: 1, text: "Yes, all 5", note: "keep it short" }, "answer-dialog", false),
                "answered", false, ["1", "n", "keep it short"]));
  it("preview question: Chat about this is reached with arrows and answered with Enter", async () =>
    expectReply(await previewPress("preview_wide", { [DOWN.repeat(3)]: "preview_chat_selected" }, { chat: true }),
                "answered", true, [DOWN.repeat(3), "\r"]));
  it("preview question: the highlight did not reach Chat about this, Enter is not pressed", async () =>
    expectReply(await previewPress("preview_wide", {}, { chat: true }, "answer-dialog", false),
                "answered", false, [DOWN.repeat(3)]));
  it("Chat about this by name on an ordinary question is refused (there it is a numbered option)", async () =>
    expectReply(await previewPress("question", {}, { chat: true }, "answer-dialog", false), "answered", false, []));
  it("preview question: 👁 moves the highlight only and returns the new screen", async () => {
    const r = await previewPress("preview_wide", { 2: "preview_wide_down" }, { option: 2, text: "Yes, with changes" },
                                 "preview-option");
    assert.equal(r.reply.type, "dialog");
    assert.equal(r.reply.dialog.highlighted, 2);
    assert.ok(r.reply.dialog.preview.lines.join(" ").includes("PREVIEW-TWO"));
    assert.deepEqual(r.typed, ["2"]);
  });
  it("preview question: 👁 while a note is open types nothing", async () => {
    const r = await previewPress("preview_notes", {}, { option: 2, text: "Yes, with changes" }, "preview-option");
    assert.match(r.reply.reason, /комментарий к ответу/);
    assert.deepEqual(r.typed, []);
  });

  // A numbered list in Claude's answer under the rule is not a dialog without the "Esc to cancel" footer.
  it("a list without the dialog footer is not a dialog", async () => {
    screen = screens.question.filter((l) => !/Esc to cancel/.test(l)).concat(["❯ ", "? for shortcuts"]);
    const seen = await ask();
    assert.equal(seen.dialog, null);
  });
  it("no dialog on screen: an honest reason", async () => {
    screen = ["❯ ", "? for shortcuts"];
    const seen = await ask();
    assert.equal(seen.dialog, null);
    assert.match(seen.reason, /не удалось прочитать диалог/);
  });
  it("session not waiting: no dialog", async () => {
    sessionStates[8001].status = "idle";
    screen = screens.bash;
    const seen = await ask();
    assert.equal(seen.dialog, null);
    assert.match(seen.reason, /диалога нет/);
  });
  it("session not waiting: the reason in English", async () => {
    obsidianLanguage = "en";
    const seen = await ask();
    obsidianLanguage = "ru";
    assert.equal(seen.dialog, null);
    assert.equal(seen.reason, "no dialog");
  });
  it("session not waiting: key press refused", async () => {
    const r = await press({ option: 1, text: "Yes" });
    sessionStates[8001].status = "waiting";
    expectReply(r, "answered", false, []);
  });
});

// --- quick commands: Claude Code shows their answer on screen, not in the transcript ---

describe("quick commands", () => {
  const cmdScreens = readJson("command_screens.json");
  let typingScreen = cmdScreens.context;
  before(() => {
    typingLeaf.view.emulator.terminal = {
      get rows() { return typingScreen.length; },
      buffer: { active: { baseY: 0, getLine: (i) => ({ translateToString: () => typingScreen[i] }) } },
    };
  });
  /** Sends a slash command; returns the command-output reply, if any. */
  const run = async (text, nonce, shown) => {
    if (shown) typingScreen = shown;
    const before = replies.length;
    plugin.handleMessage(sendMsg({ text, nonce }));
    await settle(2100);                   // Enter plus time for the command to answer
    return replies.slice(before).find((r) => r.msg.type === "command-output") || null;
  };
  const expectOutput = (out, nonce) => {
    assert.ok(out, "no command-output reply");
    assert.equal(out.origin, good.origin);
    assert.equal(out.msg.nonce, nonce);
  };

  it("/context: the report from the screen", async () => {
    const out = await run("/context", "c-context", cmdScreens.context);
    expectOutput(out, "c-context");
    assert.ok(!out.msg.panel);
    assert.match(out.msg.text, /Memory files/);
    assert.doesNotMatch(out.msg.text, /❯/);
  });
  it("/usage: a panel", async () => {
    const out = await run("/usage", "c-usage", cmdScreens.usage);
    expectOutput(out, "c-usage");
    assert.ok(out.msg.panel);
    assert.match(out.msg.text, /Total cost/);
  });
  it("/effort low: the answer without the ⎿ mark", async () => {
    const out = await run("/effort low", "c-effort-low", cmdScreens["effort-low"]);
    expectOutput(out, "c-effort-low");
    assert.match(out.msg.text, /^Set effort level to low/);
  });
  it("/goal: the No goal set panel", async () => {
    const out = await run("/goal", "c-goal", cmdScreens.goal);
    expectOutput(out, "c-goal");
    assert.ok(out.msg.panel);
    assert.match(out.msg.text, /No goal set/);
  });
  it("a plain message does not read the screen", async () => {
    typed.length = 0;
    assert.equal(await run("обычный запрос", "plain"), null);
  });
  it("/compact: the answer is in the transcript, the screen is not read", async () => {
    assert.equal(await run("/compact", "cmp"), null);
  });

  // A panel open in the tab goes to the card as text; Esc closes it.
  it("/effort panel: as text, without option buttons", async () => {
    screen = cmdScreens.effort;
    const seen = await ask();
    screen = screens.bash;
    assert.ok(seen.dialog);
    assert.equal(seen.dialog.kind, "panel");
    assert.match(seen.dialog.panel, /Faster/);
    assert.equal(seen.dialog.answerable, false);
  });
});

// --- Stop: exactly one Esc, only for a working session or one waiting in a dialog ---

describe("stop", () => {
  const stop = (extra, origin) => exchange(msg(Object.assign({ type: "interrupt", ptyPid: 6001, claudePid: 7001,
    sessionId: "sess-c", nonce: "s" }, extra), origin), 50);
  const withStatus = async (status, fn) => {
    sessionStates[7001].status = status;
    try { return await fn(); } finally { sessionStates[7001].status = "idle"; }
  };

  it("working: one Esc", async () =>
    expectReply(await withStatus("busy", () => stop({})), "stopped", true, ["\x1b"]));
  it("running a command: one Esc", async () =>
    expectReply(await withStatus("shell", () => stop({})), "stopped", true, ["\x1b"]));
  it("idle: refused (a second Esc would open rewind)", async () =>
    expectReply(await withStatus("idle", () => stop({})), "stopped", false, []));
  it("dialog: Esc closes it", async () =>
    expectReply(await stop({ ptyPid: 6002, claudePid: 8001, sessionId: "sess-b" }), "stopped", true, ["\x1b"]));
  it("another session id: refused", async () =>
    expectReply(await withStatus("busy", () => stop({ sessionId: "other" })), "stopped", false, []));
  it("process not from this tab: refused", async () =>
    expectReply(await withStatus("busy", () => stop({ claudePid: 9001, sessionId: "sess-e" })), "stopped", false, []));
  it("foreign origin: no reply, no Esc", async () =>
    expectSilence(await withStatus("busy", () => stop({}, EVIL))));
});

// --- notifications: a session finished its turn and waits for you ---

describe("notifications", () => {
  const ses = (id, activity, extra) => Object.assign({ session_id: id, title: "Сессия " + id,
    activity, ancestors: [] }, extra);
  let served = null;
  const headers = [];
  const poll = async (sessions) => { served = { sessions }; notices.length = 0; await plugin.pollActive(); };
  before(() => {
    leaves = [leafA, leafB];
    plugin.fetchActive = async () => served;
    plugin.settings = { notify: true };
    plugin.lastActivity = null;
    const atlasLeaf = { updateHeader() { headers.push(plugin.waitingCount); } };
    const baseLeaves = plugin.app.workspace.getLeavesOfType;
    plugin.app.workspace.getLeavesOfType = (type) =>
      (type === "session-atlas" ? [atlasLeaf] : baseLeaves(type));
  });
  const busyThenIdle = async () => {
    await poll([ses("a", "busy", { ancestors: [5001] })]);
    await poll([ses("a", "idle", { ancestors: [5001] })]);
  };

  it("the first poll is silent; the counter counts waiting sessions", async () => {
    await poll([ses("a", "busy"), ses("b", "idle"), ses("c", "background")]);
    assert.equal(notices.length, 0);
    assert.equal(plugin.waitingCount, 1);
  });
  it("the counter goes to the catalog tab title", () => {
    assert.equal(headers[headers.length - 1], 1);
  });
  it("working → waiting: a notification", async () => {
    await poll([ses("a", "idle", { ancestors: [4000, 5001] }), ses("b", "idle"), ses("c", "busy")]);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /Сессия a/);
    assert.match(notices[0], /перейти/);
  });
  it("the counter is recalculated", () => {
    assert.equal(plugin.waitingCount, 2);
  });
  it("clicking the notification opens the session's tab", async () => {
    workspace.active = null;
    lastNotice().containerEl.listeners.forEach((fn) => fn());
    await settle();
    assert.equal(workspace.active, leafA);
  });
  it("a dialog notifies; a new session (even in a dialog) does not", async () => {
    await poll([ses("a", "idle"), ses("b", "idle"), ses("c", "waiting"), ses("d", "waiting")]);
    assert.equal(notices.length, 1);
    assert.match(notices[0], /нужно твоё решение/);
  });
  it("no changes: no notifications", async () => {
    await poll([ses("a", "idle"), ses("b", "idle"), ses("c", "waiting"), ses("d", "waiting")]);
    assert.equal(notices.length, 0);
  });
  it("notifications off: silent, the counter still works", async () => {
    plugin.settings.notify = false;
    await poll([ses("a", "busy"), ses("b", "idle"), ses("c", "waiting"), ses("d", "idle")]);
    await poll([ses("a", "idle"), ses("b", "idle"), ses("c", "waiting"), ses("d", "idle")]);
    plugin.settings.notify = true;
    assert.equal(notices.length, 0);
    assert.equal(plugin.waitingCount, 4);
  });
  it("the server did not answer: the counter is kept", async () => {
    served = null;
    await plugin.pollActive();
    assert.equal(plugin.waitingCount, 4);
  });
  it("looking at this tab: no notification", async () => {
    workspace.active = null;
    plugin.app.workspace.activeLeaf = leafA;
    await busyThenIdle();
    plugin.app.workspace.activeLeaf = null;
    assert.equal(notices.length, 0);
  });

  // The Obsidian window is not in front: a notice inside it goes unseen, so macOS shows one too.
  it("window in front: only the Obsidian notice", async () => {
    plugin.settings.systemNotify = true;
    focusedWindow = true;
    systemNotes.length = 0;
    await busyThenIdle();
    assert.equal(notices.length, 1);
    assert.equal(systemNotes.length, 0);
  });
  it("window not in front: a macOS notification too", async () => {
    focusedWindow = false;
    await busyThenIdle();
    assert.equal(systemNotes.length, 1);
    assert.match(systemNotes[0].body, /Сессия a/);
    assert.doesNotMatch(systemNotes[0].body, /^AI Session Atlas:/);
  });
  it("clicking the macOS notification: the window and the session's tab", async () => {
    workspace.active = null;
    systemNotes[0].onclick();
    await settle();
    assert.ok(windowFocusCalls > 0);
    assert.equal(workspace.active, leafA);
  });
  it("window not in front: notifies even when the tab is active", async () => {
    plugin.app.workspace.activeLeaf = leafA;
    await busyThenIdle();
    plugin.app.workspace.activeLeaf = null;
    assert.equal(systemNotes.length, 2);
  });
  it("system notifications off: only Obsidian's", async () => {
    plugin.settings.systemNotify = false;
    await busyThenIdle();
    plugin.settings.systemNotify = true;
    assert.equal(systemNotes.length, 2);
    assert.equal(notices.length, 1);
  });
  it("macOS denied notifications: no error", async () => {
    FakeNotification.permission = "denied";
    try {
      await busyThenIdle();
    } finally {
      FakeNotification.permission = "granted";
      focusedWindow = true;
    }
    assert.equal(systemNotes.length, 2);
    assert.equal(notices.length, 1);
  });

  // How long a notice stays, one notice per session, a stack of at most five, and stale ones go.
  const shown = () => noticeObjects.filter((n) => !n.hidden);
  const resetNotices = () => {
    noticeObjects.forEach((n) => n.hide());
    noticeObjects.length = 0;
    plugin.openNotices = new Map();
  };
  it("default: the notice hides after 10 seconds", async () => {
    resetNotices();
    await busyThenIdle();
    assert.equal(lastNotice().duration, 10000);
  });
  it("30 s, 1 min and sticky: Obsidian gets 30000, 60000 and 0", async () => {
    for (const [hold, ms] of [["30", 30000], ["60", 60000], ["sticky", 0], ["bogus", 10000]]) {
      plugin.settings.noticeHold = hold;
      await busyThenIdle();
      assert.equal(lastNotice().duration, ms, hold);
    }
    plugin.settings.noticeHold = "sticky";
  });
  it("a close button: it hides the notice and does not open the tab", async () => {
    resetNotices();
    await busyThenIdle();
    const notice = lastNotice();
    assert.ok(notice.containerEl.classes.includes("session-atlas-notice"));
    const close = notice.containerEl.children.find((c) => c.cls === "session-atlas-notice-close");
    assert.ok(close && close.attrs["aria-label"], "close button with a label");
    workspace.active = null;
    let stopped = false;
    close.listeners.forEach((fn) => fn({ stopPropagation: () => { stopped = true; } }));
    await settle();
    assert.ok(stopped, "the click does not reach the notice");
    assert.ok(notice.hidden);
    assert.equal(workspace.active, null);
    assert.equal(plugin.openNotices.size, 0);
  });
  it("the same session again: the new notice replaces the old one", async () => {
    resetNotices();
    await busyThenIdle();                  // "finished and waits for you"
    await poll([ses("a", "waiting", { ancestors: [5001] })]);   // then a dialog, with no work between
    assert.equal(noticeObjects.length, 2);
    assert.equal(shown().length, 1);
    assert.equal(shown()[0], lastNotice());
  });
  it("the session works again: its sticky notice goes", async () => {
    resetNotices();
    await busyThenIdle();
    await poll([ses("a", "busy", { ancestors: [5001] })]);
    assert.equal(shown().length, 0);
  });
  it("the session closed: its sticky notice goes", async () => {
    resetNotices();
    await busyThenIdle();
    await poll([]);
    assert.equal(shown().length, 0);
  });
  it("sticky notices stack, one per session, at most five: the oldest goes", async () => {
    resetNotices();
    const ids = ["s1", "s2", "s3", "s4", "s5", "s6", "s7"];
    await poll(ids.map((id) => ses(id, "busy")));
    await poll(ids.map((id) => ses(id, "idle")));
    assert.equal(noticeObjects.length, 7);
    assert.equal(shown().length, 5);
    assert.deepEqual(shown().map((n) => n.msg.match(/Сессия (s\d)/)[1]), ["s3", "s4", "s5", "s6", "s7"]);
  });
  it("a notice clicked away does not count toward the five", async () => {
    resetNotices();
    await poll([ses("x1", "busy"), ses("x2", "busy")]);
    await poll([ses("x1", "idle"), ses("x2", "idle")]);
    lastNotice().hide();                   // x2 clicked: Obsidian hides a clicked notice by itself
    const ids = ["y1", "y2", "y3", "y4"];
    await poll([ses("x1", "idle"), ses("x2", "idle"), ...ids.map((id) => ses(id, "busy"))]);
    await poll([ses("x1", "idle"), ses("x2", "idle"), ...ids.map((id) => ses(id, "idle"))]);
    assert.equal(shown().length, 5, "x1 and four new ones");
    assert.match(shown()[0].msg, /Сессия x1/);
    plugin.settings.noticeHold = undefined;
  });
});

// --- starting the server from the page ---

describe("start server from the page", () => {
  const raised = [];
  let ensureCalls = 0;
  let ensureResult = true;
  const raiseFrame = { postMessage: (m, origin) => raised.push({ m, origin }) };
  const raiseMsg = (origin = good.origin) => plugin.handleMessage({ origin, source: raiseFrame,
    data: { source: "session-atlas", pageProtocol: PAGE_PROTOCOL, type: "ensure-server" } });
  before(() => {
    plugin.ensureServer = async () => { ensureCalls++; await settle(30); return ensureResult; };
  });

  it("one start on a double click", async () => {
    raiseMsg();
    raiseMsg();
    await settle(80);
    assert.equal(ensureCalls, 1);
  });
  it("replies to the catalog", () => {
    assert.equal(raised.length, 1);
    assert.equal(raised[0].m.type, "server-ensured");
    assert.equal(raised[0].m.ok, true);
    assert.equal(raised[0].origin, good.origin);
  });
  it("a failure comes with a reason", async () => {
    ensureResult = false;
    raiseMsg();
    await settle(80);
    assert.equal(raised[1].m.ok, false);
    assert.match(raised[1].m.reason, /не запустил/);
  });
  it("a foreign origin starts nothing", async () => {
    raiseMsg(EVIL);
    await settle(80);
    assert.equal(ensureCalls, 2);
    assert.equal(raised.length, 2);
  });
});

// --- after an Obsidian restart: bring back sessions that were open in tabs ---

describe("restore after restart", () => {
  const restoring = new SessionAtlasPlugin();
  const restoreReplies = [];
  const restoreFrame = { postMessage: (m, origin) => restoreReplies.push({ m, origin }) };
  const listRestorable = (origin) => restoring.handleMessage({ origin, source: restoreFrame,
    data: { source: "session-atlas", type: "list-restorable" } });
  before(async () => {
    const stamp = Date.now();
    restoring.stored = { openSessions: [
      { session_id: "r1", title: "Ремонт сборки", at: stamp - 60e3 },
      { session_id: "r2", title: "Жива и сейчас", at: stamp - 60e3 },
      { session_id: "r3", title: "Давняя", at: stamp - 5 * 24 * 3600e3 }] };
    restoring.app = { workspace: { on: () => null, onLayoutReady: () => {},
      getLeavesOfType: (type) => (type === "terminal:terminal" ? [leafA] : []) } };
    await restoring.onload();
  });

  it("for the first 20 s the list is not ready: tabs bring their sessions back themselves", async () => {
    const alive = [{ agent: "claude", session_id: "r2", title: "Жива и сейчас", ancestors: [5001] },
                   { agent: "claude", session_id: "r9", title: "Не во вкладке", ancestors: [] }];
    restoring.fetchActive = async () => ({ sessions: alive });
    await restoring.pollActive();
    const graceReplies = [];
    restoring.replyRestorable({ postMessage: (m) => graceReplies.push(m) });
    assert.ok(graceReplies[0]);
    assert.equal(graceReplies[0].ready, false);
  });
  it("closed sessions are offered; live and old ones are not", () => {
    restoring.loadedAt = Date.now() - 30000;
    assert.deepEqual(restoring.restorable.map((x) => x.session_id), ["r1"]);
  });
  it("currently open sessions are remembered", () => {
    assert.deepEqual(restoring.stored.openSessions.map((x) => x.session_id), ["r2"]);
  });
  it("the list goes only to the catalog", () => {
    listRestorable(good.origin);
    assert.equal(restoreReplies.length, 1);
    assert.equal(restoreReplies[0].origin, good.origin);
    assert.equal(restoreReplies[0].m.type, "restorable");
    assert.equal(restoreReplies[0].m.ready, true);
    assert.equal(restoreReplies[0].m.sessions[0].title, "Ремонт сборки");
  });
  it("a foreign origin gets no list", () => {
    listRestorable(EVIL);
    assert.equal(restoreReplies.length, 1);
  });
  it("a session closed by hand is not remembered", async () => {
    // Closed while Obsidian was running: nothing to restore after a restart.
    restoring.fetchActive = async () => ({ sessions: [] });
    await restoring.pollActive();
    assert.equal(restoring.stored.openSessions.length, 0);
  });
  it("not needed: forget it", () => {
    restoring.handleMessage({ origin: good.origin, source: restoreFrame,
      data: { source: "session-atlas", pageProtocol: PAGE_PROTOCOL, type: "forget-restorable", sessionIds: ["r1"] } });
    assert.equal(restoring.restorable.length, 0);
    assert.equal(restoreReplies[restoreReplies.length - 1].m.sessions.length, 0);
  });
  it("resolves a saved child once, hides a live root, and offers a closed root by title", async () => {
    const child = "019e0000-1111-7000-8000-000000000003";
    const root = "019e0000-1111-7000-8000-000000000001";
    const at = Date.now();
    for (const live of [true, false]) {
      const plugin = new SessionAtlasPlugin();
      plugin.settings = { openSessions: [
        { agent: "codex", session_id: root, title: "Old root title", at },
        { agent: "codex", session_id: child, title: "Saved child", at },
      ] };
      plugin.loadedAt = at - 30000;
      plugin.initRestore();
      const requests = [];
      plugin.fetchAtlasJson = async path => {
        requests.push(path);
        return path.endsWith(child) ? { session_id: root, title: "Root thread" } : { session_id: root };
      };
      plugin.tabForSession = async () => false;
      plugin.heldForSession = () => false;
      const sessions = live ? [{ agent: "codex", session_id: root }] : [];
      await plugin.trackOpenSessions(sessions, at);
      await plugin.trackOpenSessions(sessions, at);
      assert.equal(requests.filter(path => path.endsWith(child)).length, 1);
      const replies = [];
      plugin.replyRestorable({ postMessage: reply => replies.push(reply) });
      assert.equal(replies[0].ready, true);
      assert.deepEqual(replies[0].sessions, live ? [] : [{ agent: "codex", session_id: root, title: "Root thread", at }]);
    }
  });
});

// Loading the plugin: settings, the settings tab, polling after layout, the tab title.
describe("plugin load", () => {
  const fresh = new SessionAtlasPlugin();
  let layoutReady = null;
  let view = null;
  before(async () => {
    fresh.stored = { notify: false };
    fresh.app = { workspace: { on: () => null, onLayoutReady: (fn) => { layoutReady = fn; },
                               getLeavesOfType: () => [] } };
    fresh.fetchActive = async () => null;
    await fresh.onload();
  });

  it("settings are read from data.json", () => {
    assert.equal(fresh.settings.notify, false);
  });
  it("system notifications are on by default", () => {
    assert.equal(fresh.settings.systemNotify, true);
  });
  it("has a settings tab", () => {
    assert.ok(fresh.settingTab);
  });
  it("polling starts after layout", () => {
    assert.equal(typeof layoutReady, "function");
  });
  it("polling is registered as a plugin interval", () => {
    layoutReady();
    assert.equal(intervals.length, 1);
  });
  it("tab title: AI Session Atlas (3)", () => {
    view = views["session-atlas"]({}, fresh);
    fresh.waitingCount = 3;
    assert.equal(view.getDisplayText(), "AI Session Atlas (3)");
  });
  it("no waiting sessions: plain AI Session Atlas", () => {
    fresh.waitingCount = 0;
    assert.equal(view.getDisplayText(), "AI Session Atlas");
  });
});

// --- agent tabs, close guard, file explorer, languages ---

describe("catalog command parsing", () => {
  const ID = "6e4043ad-81c1-49a2-87f4-47c469933cf3";
  // Strings exactly as shlex.quote prints them on the server (atlas/actions.py, atlas/launch.py).
  const P = agents.parseLaunch;
  it("resume", () => {
    assert.deepEqual(P(`cd '/Users/u/Library/Mobile Documents/iCloud~md~obsidian' && claude --resume ${ID}`),
                     { agent: "claude", cwd: "/Users/u/Library/Mobile Documents/iCloud~md~obsidian", mode: "resume",
                       sessionId: ID, prompt: "" });
  });
  it("fork", () => {
    assert.equal(P(`cd /x && claude --resume ${ID} --fork-session`).mode, "resume-fork");
  });
  it("new with a prompt; an apostrophe and $ inside quotes", () => {
    const withQuote = P(`cd /x && claude --session-id ${ID} 'it'"'"'s «новый» $HOME'`);
    assert.ok(withQuote);
    assert.equal(withQuote.mode, "new");
    assert.equal(withQuote.prompt, "it's «новый» $HOME");
  });
  it("a prompt starting with - keeps the leading space, as the server sends it", () => {
    assert.equal(P(`cd /x && claude --session-id ${ID} ' -v'`).prompt, " -v");
  });
  for (const bad of [`cd /x && claude --resume ${ID}; rm -rf ~`, `cd /x && claude --resume ${ID} && rm x`,
                     `cd /x && claude --resume $(id)`, `cd x && claude --resume ${ID}`,
                     `cd /x && claude --resume 1`, `cd /x && claude --resume ${ID} --dangerously-skip-permissions`,
                     `cd /x && codex resume ${ID} --yolo`, `cd /x && codex fork ${ID} --yolo`,
                     `cd /x && codex --resume ${ID}`, `cd /x '&&' claude --resume ${ID}`,
                     `cd '/x && claude --resume ${ID}`, `cd /x && claude --session-id ${ID} "a$b"`,
                     `cd /x;id && claude --resume ${ID}`, `cd /x|id && claude --resume ${ID}`]) {
    it(`rejects a foreign command: ${bad}`, () => {
      assert.equal(P(bad), null);
    });
  }
  it("tab arguments: script, agent, tab id, start, prompt, without shell expansion", () => {
    const args = agents.agentArgs("/v/config/scripts/a b.zsh", "claude", "claude-x-1",
                                  { mode: "new", sessionId: ID, prompt: "it's $HOME" });
    assert.equal(args.slice(0, 3).join(" "), "-l -i -c");
    assert.deepEqual(loadSrc("shell-words").shellWords(args[3]),
                     ["exec", "/v/config/scripts/a b.zsh", "claude", "claude-x-1", "new", ID, "it's $HOME"]);
  });
});

function recordLaunch(plugin, states, state) {
  const { kind, instance } = state.state;
  const launch = plugin.pendingAgentLaunches.get(instance);
  states.push({ ...state, args: agents.agentArgs(launch.script, kind, instance, launch.seed) });
}

describe("agent tabs", () => {
  const ID = "6e4043ad-81c1-49a2-87f4-47c469933cf3";
  const vault = path.join(TMP, "vault");
  // The vault's config folder has a custom name: the plugin must follow vault.configDir.
  const scriptPath = path.join(vault, "config", "scripts", agents.SCRIPT_NAME);
  const agentPlugin = new SessionAtlasPlugin();
  const viewStates = [];
  before(() => {
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(scriptPath, "#!/bin/zsh\n");
    agentPlugin.settings = { language: "ru" };
    agentPlugin.dataDirOverride = path.join(vault, "no-runtime");
    agentPlugin.payload = null; // Exercise the repository fallback in both source and bundle runs.
    agentPlugin.registryFile = path.join(vault, "no-registry.tsv"); // never the real tab registry
    agentPlugin.app = {
      plugins: { enabledPlugins: new Set() },                      // own terminal: Terminal is not needed
      vault: { configDir: "config", adapter: { getBasePath: () => vault } },
      workspace: { getLeaf: () => ({ setViewState: async (st) => recordLaunch(agentPlugin, viewStates, st) }),
                   getLeavesOfType: () => [], setActiveLeaf() {}, revealLeaf() {} },
    };
  });

  it("catalog: own tab through the script; session folder, label, resume start", async () => {
    await agentPlugin.openCommandInTerminal(`cd '/Users/u/Code/p' && claude --resume ${ID}`, "/Users/u/Code/p", "Demo");
    const st = viewStates.pop();
    assert.ok(st && st.state, JSON.stringify(st));
    const term = st.state;
    const w = loadSrc("shell-words").shellWords(st.args[3]);
    assert.equal(st.type, "session-atlas-terminal");
    assert.equal(term.cwd, "/Users/u/Code/p");
    assert.equal(term.title, "Demo");
    assert.equal(term.kind, "claude");
    assert.equal(w[1], scriptPath);
    assert.equal(w[2], "claude");
    assert.equal(w[3], term.instance);
    assert.match(w[3], /^claude-/);
    assert.equal(w[4], "resume");
    assert.equal(w[5], ID);
  });
  it("catalog: Resume of a session whose tab is in the layout (even not loaded yet) shows that tab", async () => {
    const registry = path.join(vault, "resume.tsv");
    fs.writeFileSync(registry, `claude\tclaude-other-1\tsome-other-session\t/w\t1\nclaude\tclaude-old-1\t${ID}\t/w\t2\n`);
    const deferred = { getViewState: () => ({ type: "session-atlas-terminal", state: { instance: "claude-old-1" } }) };
    const other = { getViewState: () => ({ type: "session-atlas-terminal", state: { instance: "claude-other-1" } }) };
    let revealed = null;
    const ws = agentPlugin.app.workspace;
    agentPlugin.registryFile = registry;
    agentPlugin.app.workspace = Object.assign({}, ws, { iterateAllLeaves: (fn) => [other, deferred].forEach(fn),
                                                        revealLeaf: (leaf) => { revealed = leaf; } });
    const before = viewStates.length;
    try {
      await agentPlugin.openCommandInTerminal(`cd '/Users/u/Code/p' && claude --resume ${ID}`, "/Users/u/Code/p", "Demo");
      assert.equal(revealed, deferred);
      assert.equal(viewStates.length, before, "no second tab");
      // A fork is a new session: it always gets its own tab.
      await agentPlugin.openCommandInTerminal(`cd '/Users/u/Code/p' && claude --resume ${ID} --fork-session`, "/p", "Fork");
      assert.equal(viewStates.length, before + 1);
      // No tab of this session in the layout: a new one.
      fs.writeFileSync(registry, "");
      await agentPlugin.openCommandInTerminal(`cd '/Users/u/Code/p' && claude --resume ${ID}`, "/Users/u/Code/p", "Demo");
      assert.equal(viewStates.length, before + 2);
    } finally {
      agentPlugin.app.workspace = ws;
      agentPlugin.registryFile = path.join(vault, "no-registry.tsv");
    }
  });
  it("catalog: Continue on a background job already shown in a tab shows that tab", async () => {
    const JOB = "abcdef12";
    const dir = fs.mkdtempSync(path.join(TMP, "viewer-"));
    const stub = path.join(dir, "claude");
    fs.writeFileSync(stub, "#!/usr/bin/perl\nsleep 30;\n", { mode: 0o755 });
    // A tab's tree: its PTY top, and `claude attach <job>` under it.
    const top = require("child_process").spawn("/bin/sh", ["-c", `'${stub}' attach ${JOB}; :`]);
    const loaded = { view: {} };
    const restored = { getViewState: () => ({ type: "session-atlas-terminal", state: { instance: "claude-job-1" } }) };
    const registry = path.join(vault, "resume-job.tsv");
    const ws = agentPlugin.app.workspace;
    const realTabs = agentPlugin.terminalTabs;
    let revealed = null;
    agentPlugin.registryFile = registry;
    agentPlugin.app.workspace = Object.assign({}, ws, { iterateAllLeaves: (fn) => [restored].forEach(fn),
                                                        revealLeaf: (leaf) => { revealed = leaf; } });
    const command = `cd '/Users/u/Code/p' && claude attach ${JOB}`;
    const before = viewStates.length;
    try {
      await sleep(300);
      agentPlugin.terminalTabs = async () => [{ leaf: loaded, pid: top.pid, title: "Job" }];
      fs.writeFileSync(registry, "");
      await agentPlugin.openCommandInTerminal(command, "/Users/u/Code/p", "Job");
      assert.equal(revealed, loaded, "the loaded tab whose tree attaches to the job");
      assert.equal(viewStates.length, before);
      // Restored, not loaded yet: its registry entry is the job's session.
      revealed = null;
      agentPlugin.terminalTabs = async () => [];
      fs.writeFileSync(registry, `claude\tclaude-job-1\t${JOB}-1111-4111-8111-111111111111\t/w\t1\n`);
      await agentPlugin.openCommandInTerminal(command, "/Users/u/Code/p", "Job");
      assert.equal(revealed, restored);
      assert.equal(viewStates.length, before);
      // Shown nowhere: a new tab attaches.
      fs.writeFileSync(registry, "");
      await agentPlugin.openCommandInTerminal(command, "/Users/u/Code/p", "Job");
      assert.equal(viewStates.length, before + 1);
    } finally {
      top.kill();
      require("child_process").spawnSync("pkill", ["-f", `${dir}/claude attach`]);
      agentPlugin.terminalTabs = realTabs;
      agentPlugin.app.workspace = ws;
      agentPlugin.registryFile = path.join(vault, "no-registry.tsv");
    }
  });
  it("a tab the tab script found to duplicate another one is closed, with a word about it", () => {
    let detached = 0;
    const before = notices.length;
    agentPlugin.closeDuplicateTab({ detach: () => { detached++; } }, "Agent Rooms");
    assert.equal(detached, 1);
    assert.match(notices[before], /Agent Rooms/);
  });
  it("the close request counts only for this tab's id, while it starts", () => {
    assert.equal(isCloseRequest("close;claude-a", "claude-a", 500), true);
    assert.equal(isCloseRequest("close;claude-b", "claude-a", 500), false);
    assert.equal(isCloseRequest("close;claude-a;x", "claude-a", 500), false);
    assert.equal(isCloseRequest("close;", "", 500), false);
    assert.equal(isCloseRequest("close;claude-a", "claude-a", 61000), false);
    assert.equal(isCloseRequest("open;claude-a", "claude-a", 500), false);
  });
  it("attach processes are found by job id only", () => {
    const ps = ["  10 claude attach abcdef12", "  11 /usr/local/bin/claude attach abcdef12", "  12 claude attach abcdef123",
                "  13 claude attach 00000000", "  14 vim claude attach abcdef12.txt", "  15 echo claude attach abcdef12"].join("\n");
    assert.deepEqual(attachProcesses(ps, "abcdef12"), [10, 11]);
  });
  it("catalog: an unrecognized command is refused", async () => {
    const before = viewStates.length;
    assert.equal(await agentPlugin.openCommandInTerminal("cd '/x' && claude --resume 1", "/x", "old"), false);
    assert.equal(viewStates.length, before);
  });
  it("Codex button: Codex title, vault folder, no start", async () => {
    await agentPlugin.openAgent("codex");
    const term = viewStates[viewStates.length - 1].state;
    const w = loadSrc("shell-words").shellWords(viewStates.at(-1).args[3]);
    assert.equal(term.title, "Codex");
    assert.equal(term.cwd, vault);
    assert.equal(term.kind, "codex");
    assert.equal(w[2], "codex");
    assert.equal(w.length, 4);
  });
  it("ordinary agent launches leave groups before loading; explicit group launches join after loading", async () => {
    const outside = agentPlugin.placeOutsideGroup, join = agentPlugin.joinGroup;
    const calls = [];
    agentPlugin.placeOutsideGroup = () => calls.push(["outside", viewStates.length]);
    agentPlugin.joinGroup = (_leaf, id) => calls.push([id, viewStates.length]);
    try {
      for (const kind of ["claude", "codex"]) {
        const before = viewStates.length;
        await agentPlugin.openAgent(kind);
        await agentPlugin.openAgent(kind, { group: "G" });
        assert.deepEqual(calls.splice(0), [["outside", before], ["G", before + 2]]);
      }
    } finally {
      agentPlugin.placeOutsideGroup = outside;
      agentPlugin.joinGroup = join;
    }
  });
  it("no script: nothing opens, and the notice says how to fix it", async () => {
    fs.rmSync(scriptPath);
    notices.length = 0;
    const openedNoScript = await agentPlugin.openAgent("claude");
    assert.equal(openedNoScript, false);
    assert.ok(notices.some((n) => /переустанови плагин|reinstall the plugin/.test(n)), JSON.stringify(notices));
  });
});

// Close guard: the close button, a middle click and ⌘W open a dialog; notes close as usual.
describe("close guard", () => {
  const guard = new SessionAtlasPlugin();
  const header = {};
  const tLeaf = { tabHeaderEl: header, view: { getViewType: () => "terminal:terminal", getDisplayText: () => "Claude" },
                  getViewState: () => ({ state: { "terminal:terminal": { profile: { name: "Claude Code" } } } }),
                  detach() { this.detached = true; } };
  const aLeaf = { tabHeaderEl: {}, view: { getViewType: () => "session-atlas" }, detach() {} };
  const nLeaf = { tabHeaderEl: {}, view: { getViewType: () => "markdown" }, detach() { this.detached = true; } };
  let active = tLeaf;
  const closeCommand = { checkCallback(checking) { if (!checking) active.detach(); return true; } };
  const ev = (headerEl, extra) => Object.assign({
    target: { closest: (sel) => (sel === ".workspace-tab-header-inner-close-button"
      ? { closest: () => headerEl } : headerEl) },
    button: 0, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {},
    stopImmediatePropagation() {} }, extra);
  const lastModal = () => modals[modals.length - 1];
  let m0 = 0;
  before(() => {
    guard.settings = { language: "ru" };
    guard.pendingCloseConfirms = new WeakSet();
    guard.app = { plugins: { enabledPlugins: new Set() }, commands: { commands: { "workspace:close": closeCommand } },
                  workspace: { iterateAllLeaves: (fn) => [tLeaf, aLeaf, nLeaf].forEach(fn), activeLeaf: null,
                               getActiveViewOfType() { return this.activeLeaf ? { leaf: this.activeLeaf } : null; },
                               getMostRecentLeaf: () => active } };
    m0 = modals.length;
  });

  it("guards terminals and the catalog, not notes", () => {
    assert.equal(guard.guardKind(tLeaf), "terminal");
    assert.equal(guard.guardKind(aLeaf), "atlas");
    assert.equal(guard.guardKind(nLeaf), null);
  });
  it("close button: pointerdown is suppressed, no dialog yet", () => {
    const down = ev(header);
    guard.onCloseButton(down, false);
    assert.ok(down.prevented);
    assert.equal(modals.length, m0);
  });
  it("close button: click opens the dialog in Russian with the profile name", () => {
    guard.onCloseButton(ev(header), true);
    const shown = lastModal();
    assert.equal(modals.length, m0 + 1);
    assert.equal(shown.title, "Закрыть вкладку с сессией?");
    assert.match(shown.text, /«Claude Code»/);
    assert.equal(shown.keepLabel, "Оставить");
  });
  it("Keep: the tab stays", () => {
    lastModal().close();
    assert.ok(!tLeaf.detached);
  });
  it("a middle click on the header opens the same dialog", () => {
    guard.onMiddleClick(ev(header, { button: 1 }));
    const count = modals.length;
    lastModal().close();
    assert.equal(count, m0 + 2);
  });
  it("⌘W on a terminal: a dialog, not a close", () => {
    guard.register = () => {};
    guard.patchCloseTabCommand();
    closeCommand.checkCallback(false);
    assert.equal(modals.length, m0 + 3);
    assert.ok(!tLeaf.detached);
  });
  it("confirmed: closed", () => {
    lastModal().confirmed = true;
    lastModal().close();
    assert.ok(tLeaf.detached);
  });
  it("⌘W on a note closes it at once", () => {
    active = nLeaf;
    closeCommand.checkCallback(false);
    assert.ok(nLeaf.detached);
    assert.equal(modals.length, m0 + 3);
  });
  it("English: the catalog dialog", () => {
    guard.settings.language = "en";
    guard.confirmClose(aLeaf);
    const shown = lastModal();
    shown.close();
    assert.equal(shown.title, "Close the AI Session Atlas tab?");
    assert.equal(shown.keepLabel, "Keep open");
  });

  // A session in a Claude Code background job outlives its tab: the dialog offers to stop it too.
  describe("a tab of a background session", () => {
    const JOB = "ab12cd34";
    const bLeaf = { tabHeaderEl: {}, view: { getViewType: () => "session-atlas-terminal", getDisplayText: () => "Clipwright" },
                    getViewState: () => ({ state: {} }), detach() { this.detached = true; } };
    const stops = [];
    let stopResult = { ok: true };
    const asked = [];
    // A button row that keeps what onOpen creates, so a click can be replayed.
    const recordingEl = () => {
      const buttons = [];
      const el = { buttons, empty() {}, createEl: (tag, opts) => {
        const b = { tag, text: opts && opts.text, cls: opts && opts.cls, listeners: [], focused: 0,
                    focus() { this.focused++; }, addEventListener(type, fn) { this.listeners.push(fn); } };
        buttons.push(b);
        return b;
      }, createDiv: () => el };
      return el;
    };
    const open = (leaf) => {
      guard.confirmClose(leaf);
      const shown = lastModal();
      shown.contentEl = recordingEl();
      shown.onOpen();
      return shown;
    };
    const click = (shown, text) => shown.contentEl.buttons.find((b) => b.text === text).listeners.forEach((fn) => fn());
    let stopGate = null;                        // a promise the stop waits on, when set
    let realLeaves = null;
    before(() => {
      guard.settings.language = "ru";
      guard.backgroundJobOf = (leaf) => { asked.push(leaf); return leaf === bLeaf ? JOB : null; };
      guard.stopJob = async (job) => {
        stops.push(job); if (stopGate) await stopGate;
        if (stopResult.ok || !guard.backgroundJobOf(bLeaf)) return true;
        notices.push(job + " " + stopResult.error); return false;
      };
      realLeaves = guard.app.workspace.iterateAllLeaves;
      guard.app.workspace.iterateAllLeaves = (fn) => [tLeaf, aLeaf, nLeaf, bLeaf].forEach(fn);
    });
    after(() => {
      delete guard.backgroundJobOf;
      delete guard.stopJob;
      guard.app.workspace.iterateAllLeaves = realLeaves;
    });

    it("three buttons: keep (focused first), close only, close and stop", async () => {
      const shown = open(bLeaf);
      assert.equal(shown.title, "Закрыть вкладку с фоновой сессией?");
      assert.match(shown.text, /«Clipwright» работает в фоне Claude Code/);
      assert.deepEqual(shown.contentEl.buttons.filter((b) => b.tag === "button").map((b) => [b.text, b.cls || ""]),
                       [["Оставить", ""], ["Закрыть только вкладку", ""], ["Закрыть и остановить", "mod-warning"]]);
      await settle(10);                        // focus moves on the next tick
      assert.deepEqual(shown.contentEl.buttons.filter((b) => b.tag === "button").map((b) => b.focused), [1, 0, 0]);
      click(shown, "Оставить");
      assert.ok(!bLeaf.detached);
      assert.deepEqual(stops, []);
    });
    it("Esc (the dialog closed without a button): nothing closes, nothing stops", () => {
      open(bLeaf).close();
      assert.ok(!bLeaf.detached);
      assert.deepEqual(stops, []);
    });
    it("close only: the tab closes, the job is not stopped", () => {
      const shown = open(bLeaf);
      click(shown, "Закрыть только вкладку");
      assert.ok(bLeaf.detached);
      assert.deepEqual(stops, []);
      bLeaf.detached = false;
    });
    it("close and stop: the job is stopped first, then the tab closes", async () => {
      const shown = open(bLeaf);
      click(shown, "Закрыть и остановить");
      assert.deepEqual(stops.splice(0), [JOB]);
      await settle();
      assert.ok(bLeaf.detached);
      bLeaf.detached = false;
    });
    it("while the stop runs: a notice says so, a second × asks nothing", async () => {
      let release;
      stopGate = new Promise((r) => { release = r; });
      notices.length = 0;
      const before = modals.length;
      click(open(bLeaf), "Закрыть и остановить");
      await settle(10);
      assert.ok(notices.some((n) => n.includes("Останавливаю") && n.includes(JOB)), JSON.stringify(notices));
      const stopping = noticeObjects.find((n) => n.msg.includes("Останавливаю"));
      guard.confirmClose(bLeaf);
      assert.equal(modals.length, before + 1, "no second dialog during the stop");
      release();
      stopGate = null;
      await settle();
      assert.ok(stopping.hidden);
      assert.ok(bLeaf.detached);
      assert.deepEqual(stops.splice(0), [JOB]);
      bLeaf.detached = false;
    });
    it("the tab was closed meanwhile: not closed a second time", async () => {
      let release;
      stopGate = new Promise((r) => { release = r; });
      click(open(bLeaf), "Закрыть и остановить");
      guard.app.workspace.iterateAllLeaves = (fn) => [tLeaf, aLeaf, nLeaf].forEach(fn);
      release();
      stopGate = null;
      await settle();
      guard.app.workspace.iterateAllLeaves = (fn) => [tLeaf, aLeaf, nLeaf, bLeaf].forEach(fn);
      assert.ok(!bLeaf.detached);
      stops.length = 0;
    });
    it("the stop failed: the tab stays and a notice says why", async () => {
      stopResult = { ok: false, error: "no such session" };
      notices.length = 0;
      click(open(bLeaf), "Закрыть и остановить");
      await settle();
      assert.ok(!bLeaf.detached);
      assert.ok(notices.some((n) => n.includes(JOB) && n.includes("no such session")), JSON.stringify(notices));
      stopResult = { ok: true };
    });
    it("the stop failed because the job had ended by itself: the tab closes, no notice", async () => {
      stopResult = { ok: false, error: "no such session" };
      const shown = open(bLeaf);
      guard.backgroundJobOf = (leaf) => { asked.push(leaf); return null; };
      notices.length = 0;
      click(shown, "Закрыть и остановить");
      await settle();
      guard.backgroundJobOf = (leaf) => { asked.push(leaf); return leaf === bLeaf ? JOB : null; };
      stopResult = { ok: true };
      assert.ok(bLeaf.detached);
      assert.ok(!notices.some((n) => n.includes("no such session")), JSON.stringify(notices));
      bLeaf.detached = false;
      stops.length = 0;
    });
    it("an ordinary session tab keeps the two-button dialog", () => {
      const shown = open(tLeaf);
      assert.equal(shown.title, "Закрыть вкладку с сессией?");
      assert.equal(shown.stopLabel, undefined);
      assert.deepEqual(shown.contentEl.buttons.filter((b) => b.tag === "button").map((b) => [b.text, b.cls]),
                       [["Оставить", undefined], ["Закрыть", "mod-warning"]]);
      click(shown, "Оставить");
    });
    it("the catalog tab is not checked for a job", () => {
      asked.length = 0;
      guard.confirmClose(aLeaf);
      lastModal().close();
      assert.deepEqual(asked, []);
    });
    it("English", () => {
      guard.settings.language = "en";
      const shown = open(bLeaf);
      assert.equal(shown.title, "Close the tab of a background session?");
      assert.deepEqual([shown.closeLabel, shown.stopLabel], ["Close tab only", "Close and stop"]);
      click(shown, "Keep open");
    });
  });
});

// File explorer: left click opens a new tab, middle the current one, an open file is focused.
describe("file explorer clicks", () => {
  const { TFile } = stubs.obsidian;
  const ex = new SessionAtlasPlugin();
  const openedFiles = [];
  let focusedLeaf = null;
  const fileLeaf = (where) => ({ openFile: async (f) => openedFiles.push([where, f.path]) });
  const openLeaf = { getViewState: () => ({ state: { file: "open.md" } }) };
  const click = (p, extra) => Object.assign({ button: 0, prevented: false,
    target: { closest: () => ({ getAttribute: () => p }) },
    preventDefault() { this.prevented = true; }, stopImmediatePropagation() {} }, extra);
  before(() => {
    ex.settings = { explorerClicks: true };
    ex.app = { plugins: { enabledPlugins: new Set() },
               vault: { getAbstractFileByPath: (p) => (p.endsWith(".md") ? new TFile(p) : { path: p }) },
               workspace: { getLeaf: () => fileLeaf("new"), getMostRecentLeaf: () => fileLeaf("current"),
                            iterateAllLeaves: (fn) => [openLeaf].forEach(fn),
                            setActiveLeaf: (l) => { focusedLeaf = l; }, revealLeaf() {} } };
  });

  it("left click opens a new tab, middle click the current one", async () => {
    ex.onExplorerClick(click("a.md"), true);
    ex.onExplorerClick(click("b.md", { button: 1 }), false);
    await settle();
    assert.deepEqual(openedFiles, [["new", "a.md"], ["current", "b.md"]]);
  });
  it("an open file is not duplicated: its tab is focused", async () => {
    ex.onExplorerClick(click("open.md"), true);
    await settle();
    assert.equal(focusedLeaf, openLeaf);
    assert.equal(openedFiles.length, 2);
  });
  it("a folder and a ⌘-click behave as in Obsidian", () => {
    const folder = click("folder");
    ex.onExplorerClick(folder, true);
    const withCmd = click("c.md", { metaKey: true });
    ex.onExplorerClick(withCmd, true);
    assert.ok(!folder.prevented);
    assert.ok(!withCmd.prevented);
  });
  it("turned off: no interference", () => {
    ex.settings.explorerClicks = false;
    const off = click("d.md");
    ex.onExplorerClick(off, true);
    ex.settings.explorerClicks = true;
    assert.ok(!off.prevented);
  });
});

describe("languages", () => {
  it("the settings choice wins over Obsidian's language", () => {
    assert.equal(i18n.resolveLanguage("en", "ru"), "en");
    assert.equal(i18n.resolveLanguage("auto", "ru"), "ru");
    assert.equal(i18n.resolveLanguage("auto", "de"), "en");
  });
  it("translation: substitution and the English fallback", () => {
    assert.equal(i18n.translate("ru", "terminal.opened", { label: "X" }), "Открыто: X");
    assert.equal(i18n.translate("xx", "close.keep"), "Keep open");
    assert.equal(i18n.translate("ru", "no.such.key"), "no.such.key");
  });
  it("localized tab counts use the language of the actual translation", () => {
    assert.match(i18n.translate("de", "group.chip.open", { name: "G", n: 1 }), /1 Tab\./);
    assert.match(i18n.translate("de", "group.chip.open", { name: "G", n: 2 }), /2 Tabs\./);
    const table = i18n.STRINGS.ja;
    const saved = table["group.close.text"];
    try {
      delete table["group.close.text"];
      assert.equal(i18n.translate("ja", "group.close.text", { n: 2 }), "All 2 tabs of the group will close.");
    } finally {
      table["group.close.text"] = saved;
    }
  });
  it("every pin has the same keys and placeholders and wins over Auto", () => {
    assert.deepEqual([...i18n.LANGUAGES].sort(), [...languages].sort());
    for (const lang of languages) {
      assert.equal(i18n.resolveLanguage(lang, "ru"), lang);
      assert.equal(i18n.resolveLanguage("auto", lang), lang === "ru" ? "ru" : "en");
      checkDictionary(i18n.STRINGS[lang], lang, i18n.STRINGS.en);
      const strings = i18n.STRINGS[lang];
      assert.ok(strings["updates.setting"].includes(strings["updates.title"]), lang);
      assert.ok(strings["close.atlas.text"].includes(strings["atlas.open"]), lang);
    }
  });
});

// Agents: toggles, arguments in a file for the script, Codex only when installed.
const alone = new SessionAtlasPlugin();
describe("agent settings", () => {
  const ag = new SessionAtlasPlugin();
  const setDetection = (plugin, shell) => {
    plugin.shellProbe = async () => shell;
  };

  const argsFile = () => fs.readFileSync(path.join(TEST_DATA, "agent-args", "claude"), "utf8");
  before(async () => {
    ag.app = { plugins: { enabledPlugins: new Set() },
               workspace: { on: () => null, onLayoutReady: () => {}, getLeavesOfType: () => [] } };
    await ag.onload();
  });

  it("Codex not installed: off and its button hidden", async () => {
    // Obsidian's HTMLElement.toggle shows or hides through the display style.
    const ribbon = (i) => ({ style: {}, i, toggle(show) { this.style.display = show ? "" : "none"; } });
    ag.agentRibbons = { claude: ribbon(1), codex: ribbon(2) };
    setDetection(ag, { PATH: "/x", claude: "/x/claude" });          // codex is not found
    await ag.detectAgents();
    assert.deepEqual(ag.settings.agentsFound, { claude: true, codex: false, opencode: false, antigravity: false });
    assert.equal(ag.agentEnabled("codex"), false);
    assert.equal(ag.agentRibbons.codex.style.display, "none");
    assert.equal(ag.agentRibbons.claude.style.display, "");
  });
  it("startup shares one eight-second login probe and skips resolver checks", async t => {
    const root = fs.mkdtempSync(path.join(TMP, "startup-"));
    const shell = path.join(root, "zsh");
    const calls = path.join(root, "shell-calls");
    fs.writeFileSync(shell, `#!/bin/sh
printf '%s\n' "$1 $2 $3" >> '${calls}'
printf '\n__ATLAS__\nPATH=/usr/bin:/bin\nclaude=/fixture/claude\n'
`, { mode: 0o700 });
    const previous = process.env.SHELL;
    process.env.SHELL = shell;
    t.after(() => { if (previous === undefined) delete process.env.SHELL; else process.env.SHELL = previous; });
    const timeout = timers.setTimeout;
    const deadlines = [];
    t.mock.method(timers, "setTimeout", (fn, ms, ...args) => {
      deadlines.push(ms);
      return timeout(fn, ms, ...args);
    });
    const p = new SessionAtlasPlugin();
    p.settings = { agents: {} };
    p.dataDirOverride = root;
    const resolved = [];
    p.resolveAgent = async kind => { resolved.push(kind); return {}; };
    const [found] = await Promise.all([p.detectAgents(), p.shellProbe()]);
    assert.deepEqual(found, { claude: true, codex: false, opencode: false, antigravity: false });
    assert.equal(fs.readFileSync(calls, "utf8"), "-l -i -c\n");
    assert.deepEqual(resolved, []);
    assert.deepEqual(deadlines, [8000]);
    p.readServerConfig = () => ({ agents: { codex: { bin: "fixture-codex" }, opencode: { bin: "fixture-opencode" } } });
    p.settings.agentSettings = { opencode: { bin: "" } };
    assert.deepEqual(await p.detectAgents(), { claude: true, codex: true, opencode: false, antigravity: false });
    assert.deepEqual(resolved, []);
  });
  it("plugin load removes only stale Atlas launch entries from its data folder", async () => {
    const p = new SessionAtlasPlugin();
    p.dataDirOverride = fs.mkdtempSync(path.join(TMP, "launch-sweep-"));
    p.app = ag.app;
    const make = (name, { directory = false, stale = true } = {}) => {
      const location = path.join(p.dataDir(), name);
      if (directory) {
        fs.mkdirSync(location, { mode: 0o700 });
        fs.writeFileSync(path.join(location, "env"), "fixture");
      } else fs.writeFileSync(location, "fixture");
      if (stale) {
        const old = new Date(Date.now() - 2 * 60 * 60_000);
        if (directory) fs.utimesSync(path.join(location, "env"), old, old);
        fs.utimesSync(location, old, old);
      }
      return location;
    };
    const gone = [make("agent-launch-AB12cd"), make("agent-launch-CD34ef", { directory: true })];
    const kept = [make("agent-launch-EF56gh", { directory: true, stale: false }), make("agent-launch-not-ours")];
    const link = path.join(p.dataDir(), "agent-launch-Link12");
    fs.symlinkSync(kept[1], link);
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    fs.lutimesSync(link, old, old);
    await p.onload();
    assert.ok(gone.every(location => !fs.existsSync(location)));
    assert.ok([...kept, link].every(location => fs.existsSync(location)));
  });
  it("both found: both on; Codex installed later: on at the next start", async () => {
    const p = new SessionAtlasPlugin();
    p.settings = { agents: {} };
    setDetection(p, { PATH: "/x", claude: "/x/claude" });
    await p.detectAgents();
    assert.equal(p.agentEnabled("codex"), false);
    setDetection(p, { PATH: "/x", claude: "/x/claude", codex: "/x/codex" });
    await p.detectAgents();
    assert.equal(p.agentEnabled("claude"), true);
    assert.equal(p.agentEnabled("codex"), true);
    assert.deepEqual(p.stored.agentsFound, { claude: true, codex: true, opencode: false, antigravity: false });
  });
  it("only Codex found: Claude Code off; nothing found: Claude Code stays on", async () => {
    const p = new SessionAtlasPlugin();
    p.settings = { agents: {} };
    setDetection(p, { PATH: "/x", codex: "/x/codex" });
    await p.detectAgents();
    assert.equal(p.agentEnabled("claude"), false);
    assert.equal(p.agentEnabled("codex"), true);
    setDetection(p, { PATH: "/x" });
    await p.detectAgents();
    assert.equal(p.agentEnabled("claude"), true);
    assert.equal(p.agentEnabled("codex"), false);
  });
  it("upgrade: the Codex value older versions saved by themselves gives way to detection, once", async () => {
    const p = new SessionAtlasPlugin();
    p.settings = { agents: { codex: false, claude: true } };
    setDetection(p, { PATH: "/x", claude: "/x/claude", codex: "/x/codex" });
    await p.detectAgents();
    assert.equal(p.agentEnabled("codex"), true);
    assert.equal(p.settings.agents.claude, true);                    // only Codex was ever saved by detection
    p.settings.agents.codex = false;                                  // now it is your own choice
    await p.detectAgents();
    assert.equal(p.agentEnabled("codex"), false);
  });
  it("a failed shell probe keeps the last result; the user's own choice beats detection", async () => {
    const p = new SessionAtlasPlugin();
    p.settings = { agents: { claude: false }, agentsFound: { claude: true, codex: true } };
    setDetection(p, {});
    await p.detectAgents();
    assert.deepEqual(p.settings.agentsFound, { claude: true, codex: true });
    assert.equal(p.stored, undefined);                               // nothing rewritten
    assert.equal(p.agentEnabled("claude"), false);
    assert.equal(p.agentEnabled("codex"), true);
  });
  it("Codex turned on: the button and the command appear at once", () => {
    ag.settings.agents.codex = true;
    ag.refreshAgentButtons();
    const codexCommand = ag.commands.find((c) => c.id === "open-codex-terminal");
    assert.equal(ag.agentRibbons.codex.style.display, "");
    assert.equal(codexCommand.checkCallback(true), true);
  });
  it("Claude Code turned off: no palette command", () => {
    ag.settings.agents.claude = false;
    assert.equal(ag.commands.find((c) => c.id === "open-claude-code-terminal").checkCallback(true), false);
  });
  it("arguments go to the script's file as one line", () => {
    ag.settings.agentArgs = { claude: "--chrome\n--channels x", codex: "" };
    ag.writeAgentArgs();
    assert.equal(argsFile(), "--chrome --channels x\n");
  });
  it("first start: arguments from the file move into the settings, the file is kept", async () => {
    alone.app = { plugins: { enabledPlugins: new Set() },
                  workspace: { on: () => null, onLayoutReady: () => {}, getLeavesOfType: () => [] } };
    await alone.onload();
    assert.equal(alone.settings.agentArgs.claude, "--chrome --channels x");
    assert.equal(argsFile(), "--chrome --channels x\n");
  });
  it("arguments cleared in the settings: the file is emptied and they do not come back", async () => {
    alone.settings.agentArgs = { claude: "", codex: "" };
    await alone.saveData(alone.settings);
    const again = new SessionAtlasPlugin();
    again.app = alone.app;
    again.loadData = async () => ({ agentArgs: { claude: "", codex: "" } });
    await again.onload();
    assert.equal(again.settings.agentArgs.claude, "");
    assert.equal(argsFile(), "\n");
  });
});

// Reload without closing tabs: a quiet unload (not "disabled by the user") and a load.
describe("reload in place", () => {
  function visibilityFixture(t, hidden) {
    const doc = new EventTarget();
    doc.hidden = hidden;
    const previous = window.document;
    window.document = doc;
    const events = [];
    const cleanups = [];
    const plugin = new SessionAtlasPlugin();
    plugin.manifest = { id: "session-atlas", dir: "plug" };
    plugin.register = (cleanup) => cleanups.push(cleanup);
    plugin.app = { plugins: {
      plugins: { "session-atlas": plugin },
      disablePlugin: async () => events.push("off"),
      loadManifest: async () => events.push(plugin.build),
      enablePlugin: async () => events.push("on"),
    } };
    const unload = () => cleanups.splice(0).forEach((cleanup) => cleanup());
    t.after(() => { unload(); window.document = previous; });
    const show = (visible) => {
      doc.hidden = !visible;
      doc.dispatchEvent(new Event("visibilitychange"));
    };
    return { plugin, events, show, unload };
  }

  function pauseGroupSave(plugin) {
    let finish, markSaving;
    const saved = new Promise((resolve) => { finish = resolve; });
    const saving = new Promise((resolve) => { markSaving = resolve; });
    plugin.flushGroups = () => { markSaving(); return saved; };
    return { saving, finish };
  }

  function countReloadTimers(t) {
    const realTimeout = window.setTimeout;
    let scheduled = 0;
    window.setTimeout = (...args) => { scheduled++; return realTimeout(...args); };
    t.after(() => { window.setTimeout = realTimeout; });
    return () => scheduled;
  }

  it("a hidden reload waits and uses the newest build once", async (t) => {
    const { plugin, events, show } = visibilityFixture(t, true);
    const scheduled = countReloadTimers(t);
    plugin.build = "first";
    assert.equal(plugin.reloadInPlace(), true);
    plugin.build = "newest";
    assert.equal(plugin.reloadInPlace(), false);
    show(false);
    await sleep(150);
    assert.equal(scheduled(), 0);
    assert.deepEqual(events, []);
    show(true);
    show(true);
    await sleep(150);
    assert.deepEqual(events, ["off", "newest", "on"]);
  });

  it("hiding during the scheduled delay postpones the reload", async (t) => {
    const { plugin, events, show } = visibilityFixture(t, false);
    plugin.build = "updated";
    plugin.flushGroups = async () => events.push("save");
    assert.equal(plugin.reloadInPlace(), true);
    show(false);
    await sleep(150);
    assert.deepEqual(events, []);
    show(true);
    await sleep(150);
    assert.deepEqual(events, ["save", "off", "updated", "on"]);
  });

  it("hiding while the group save is in flight postpones the unload", async (t) => {
    const { plugin, events, show } = visibilityFixture(t, false);
    plugin.build = "updated";
    const { saving, finish } = pauseGroupSave(plugin);
    assert.equal(plugin.reloadInPlace(), true);
    await saving;
    show(false);
    finish();
    await sleep(150);
    assert.deepEqual(events, []);
    show(true);
    await sleep(150);
    assert.deepEqual(events, ["off", "updated", "on"]);
  });

  it("a failed group save stops that reload; a later request reloads once", async (t) => {
    const { plugin, events, show } = visibilityFixture(t, false);
    const errors = t.mock.method(console, "error", () => {});
    plugin.build = "updated";
    plugin.flushGroups = async () => { throw new Error("disk full"); };
    assert.equal(plugin.reloadInPlace(), true);
    await sleep(150);
    assert.deepEqual(events, []);
    assert.equal(errors.mock.callCount(), 1);
    assert.equal(plugin.reloading, false);
    plugin.flushGroups = async () => events.push("save");
    assert.equal(plugin.reloadInPlace(), true);
    show(false);
    show(true);
    await sleep(150);
    assert.deepEqual(events, ["save", "off", "updated", "on"]);
  });

  it("unloading the pending instance cancels its reload", async (t) => {
    const { plugin, events, show, unload } = visibilityFixture(t, true);
    const scheduled = countReloadTimers(t);
    assert.equal(plugin.reloadInPlace(), true);
    unload();
    show(true);
    await sleep(150);
    assert.equal(scheduled(), 0);
    assert.deepEqual(events, []);
  });

  it("unloading during the group save cancels the rest of the reload", async (t) => {
    const { plugin, events, unload } = visibilityFixture(t, false);
    const { saving, finish } = pauseGroupSave(plugin);
    assert.equal(plugin.reloadInPlace(), true);
    await saving;
    unload();
    finish();
    await sleep(150);
    assert.deepEqual(events, []);
  });

  let reloadOther = null;
  it("quiet unload and load, without the user flag, once", async () => {
    const calls = [];
    const rp = new SessionAtlasPlugin();
    rp.manifest = { id: "session-atlas", dir: "plug" };
    rp.app = { plugins: { plugins: {}, disablePlugin: async (id, user) => { calls.push(["off", id, user]); },
                          loadManifest: async (dir) => { calls.push(["manifest", dir]); },
                          enablePlugin: async (id) => { calls.push(["on", id]); } } };
    rp.app.plugins.plugins["session-atlas"] = rp;
    const first = rp.reloadInPlace();
    const second = rp.reloadInPlace();
    await sleep(150);
    assert.equal(first, true);
    assert.equal(second, false);
    assert.equal(calls.length, 3, JSON.stringify(calls));
    assert.equal(calls[0][0], "off");
    assert.notEqual(calls[0][2], true);
    // The new instance gets the manifest on disk, not the one Obsidian read at startup.
    assert.deepEqual(calls[1], ["manifest", "plug"]);
    assert.equal(calls[2][0], "on");

    // Kept inside this test: it needs the same app as the instance above.
    const other = new SessionAtlasPlugin();
    other.manifest = rp.manifest;
    other.app = rp.app;
    reloadOther = () => other.reloadInPlace();
  });
  it("not the current instance: no reload", () => {
    assert.equal(reloadOther(), false);
  });
  it("a manifest that cannot be read does not leave the plugin disabled", async () => {
    const calls = [];
    const fp = new SessionAtlasPlugin();
    fp.manifest = { id: "session-atlas", dir: "plug" };
    fp.app = { plugins: { plugins: {}, disablePlugin: async () => { calls.push("off"); },
                          loadManifest: async () => { throw new Error("half-written manifest.json"); },
                          enablePlugin: async () => { calls.push("on"); } } };
    fp.app.plugins.plugins["session-atlas"] = fp;
    const quiet = console.error;
    console.error = () => {};
    try {
      assert.equal(fp.reloadInPlace(), true);
      await sleep(150);
    } finally {
      console.error = quiet;
    }
    assert.deepEqual(calls, ["off", "on"]);
  });
  it("the version comes from the build, not from the manifest Obsidian read at startup", () => {
    const p = new SessionAtlasPlugin();
    p.manifest = { id: "session-atlas", version: "0.0.1" };
    const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8")).version;
    assert.equal(p.runningVersion(), BUNDLE ? shipped : "0.0.1");
  });

  // A new build on disk: the plugin reloads itself.
  const vaultDir = path.join(TMP, "reload-vault");
  const mainJs = path.join(vaultDir, "plug", "main.js");
  before(() => {
    fs.mkdirSync(path.join(vaultDir, "plug"), { recursive: true });
    fs.writeFileSync(mainJs, "old");
  });
  it("installed from the community directory (no .hotreload): the build is not watched", () => {
    const plain = new SessionAtlasPlugin();
    plain.manifest = { id: "session-atlas", dir: "plug" };
    plain.app = { vault: { adapter: { getBasePath: () => vaultDir } } };
    plain.register = () => { throw new Error("watching without .hotreload"); };
    assert.doesNotThrow(() => plain.watchOwnBuild());
  });
  it("a new build on disk: reloads by itself, once", async () => {
    fs.writeFileSync(path.join(vaultDir, "plug", ".hotreload"), "");
    const wp = new SessionAtlasPlugin();
    wp.manifest = { id: "session-atlas", dir: "plug" };
    wp.app = { vault: { adapter: { getBasePath: () => vaultDir } } };
    let reloads = 0;
    wp.reloadInPlace = () => { reloads++; return true; };
    wp.watchOwnBuild();
    try {
      await sleep(300);
      fs.writeFileSync(mainJs, "new build, longer");
      await sleep(4500);
    } finally {
      fs.unwatchFile(mainJs);
    }
    assert.equal(reloads, 1);
  });
});

describe("agent terminal view", () => {
  it("Shift+Enter sends ESC+Enter (a new line in Claude Code), other Enter keys as is", () => {
    assert.equal(specialKey({ key: "Enter", shiftKey: true }), "\x1b\r");
    assert.equal(specialKey({ key: "Enter" }), null);
    assert.equal(specialKey({ key: "Enter", shiftKey: true, metaKey: true }), null);
    assert.equal(specialKey({ key: "a", shiftKey: true }), null);
  });
  it("an Obsidian theme change recolours the open terminal without extra redraws", () => {
    const palette = { light: { "--background-primary": "#ffffff", "--text-normal": "#222222" },
                      dark: { "--background-primary": "#1e1e1e", "--text-normal": "#dddddd" } };
    let current = palette.light;
    const realStyle = getGlobal("getComputedStyle");
    setGlobal("getComputedStyle", () => ({ getPropertyValue: (n) => current[n] || "" }));
    const term = { options: { theme: {} } };
    let first, switched, again;
    try {
      first = applyTheme(term, {});
      current = palette.dark;
      switched = applyTheme(term, {});
      again = applyTheme(term, {});
    } finally {
      setGlobal("getComputedStyle", realStyle);
    }
    assert.equal(first, true);
    assert.equal(switched, true);
    assert.equal(again, false);
    assert.equal(term.options.theme.background, "#1e1e1e");
    assert.equal(term.options.theme.foreground, "#dddddd");
  });
  it("a hidden tab (zero size) is not fitted, so the program does not redraw", () => {
    assert.ok(canFit({ isConnected: true, clientWidth: 900, clientHeight: 600 }));
    assert.ok(!canFit({ isConnected: true, clientWidth: 0, clientHeight: 0 }));
    assert.ok(!canFit({ isConnected: false, clientWidth: 900, clientHeight: 600 }));
    assert.ok(!canFit(null));
  });
  // The agent tab's name comes from the title the program sends (OSC 0/2).
  it("the program's title goes to the tab name and its state", () => {
    let headerUpdates = 0;
    let layoutSaves = 0;
    const tv = new AgentTerminalView({ updateHeader: () => { headerUpdates++; } }, alone);
    tv.app = { workspace: { requestSaveLayout: () => { layoutSaves++; } } };
    let headerText = "";
    tv.titleEl = { setText: (t) => { headerText = t; } };
    tv.state = { kind: "claude", instance: "claude-x", title: "Claude Code" };
    tv.setLiveTitle("◑ Claude Code Reviewer с LiteLLM");
    tv.setLiveTitle("   ");
    assert.equal(tv.getDisplayText(), "◑ Claude Code Reviewer с LiteLLM");
    assert.equal(tv.getState().title, tv.getDisplayText());
    assert.equal(headerUpdates, 1);
    assert.equal(layoutSaves, 1);
    assert.equal(headerText, tv.getDisplayText());
  });
  it("uses the Claude mark before the tab state is restored", () => {
    const tv = new AgentTerminalView({}, alone);
    assert.equal(tv.getIcon(), "atlas-claude");
  });
  it("shows the background job icon and hint, then restores the agent mark when the job ends", () => {
    let headerUpdates = 0;
    const classes = new Set();
    const attrs = {};
    const leaf = { updateHeader: () => { headerUpdates++; },
                   tabHeaderEl: { classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) } },
                   tabHeaderInnerIconEl: { setAttribute: (k, v) => { attrs[k] = v; }, removeAttribute: (k) => { delete attrs[k]; } } };
    const tv = new AgentTerminalView(leaf, alone);
    tv.state = { kind: "claude" };
    assert.equal(tv.getIcon(), "atlas-claude");
    tv.setBackgroundJob("ab12cd34");
    tv.setBackgroundJob("ab12cd34");
    assert.equal(tv.getIcon(), "server");
    assert.equal(headerUpdates, 1);
    assert.ok(classes.has("sa-background-session"));
    assert.match(attrs["aria-label"], /ab12cd34/);
    tv.setBackgroundJob(null);
    tv.setBackgroundJob(undefined);
    assert.equal(tv.getIcon(), "atlas-claude");
    assert.equal(headerUpdates, 2);
    assert.ok(!classes.has("sa-background-session"));
    assert.equal(attrs["aria-label"], undefined);
    tv.state = { kind: "codex" };
    assert.equal(tv.getIcon(), "atlas-codex");
  });
  it("the tab's view closes (a plugin reload keeps the header): the mark goes with it", async () => {
    const classes = new Set();
    const attrs = {};
    const leaf = { updateHeader() {},
                   tabHeaderEl: { classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) } },
                   tabHeaderInnerIconEl: { setAttribute: (k, v) => { attrs[k] = v; }, removeAttribute: (k) => { delete attrs[k]; } } };
    const tv = new AgentTerminalView(leaf, alone);
    tv.state = { kind: "claude" };
    tv.setBackgroundJob("ab12cd34");
    await tv.onClose();
    assert.ok(!classes.has("sa-background-session"));
    assert.equal(attrs["aria-label"], undefined);
  });
});

describe("plugin start-up", () => {
  it("starts the server on plugin load, not only from the catalog tab", async () => {
    const boot = new SessionAtlasPlugin();
    const ready = [];
    boot.app = { plugins: { enabledPlugins: new Set() },
                 workspace: { on: () => null, onLayoutReady: (fn) => ready.push(fn), getLeavesOfType: () => [] } };
    let started = 0;
    boot.ensureServer = async () => { started++; return true; };
    boot.watchOwnBuild = () => {};
    boot.detectAgents = async () => {};
    boot.firstRunSetup = async () => {};
    boot.startWatch = () => {};
    await boot.onload();
    ready.forEach((fn) => fn());
    assert.equal(started, 1);
  });
  it("a start turns Claude Code limits on: an update says so, a first install lists it", async () => {
    for (const stored of [{ language: "en", mailOnByDefault: true }, null]) {
      const dir = fs.mkdtempSync(path.join(TMP, "limits-"));
      const boot = new SessionAtlasPlugin();
      boot.stored = stored;
      boot.dataDirOverride = dir;
      boot.manifest = { id: "session-atlas", dir: "plugins/session-atlas", version: "1.0.0" };
      const ready = [];
      boot.app = { plugins: { enabledPlugins: new Set() },
                   workspace: { on: () => null, onLayoutReady: (fn) => ready.push(fn), getLeavesOfType: () => [] } };
      boot.shellInfo = { CLAUDE_CONFIG_DIR: path.join(dir, "claude") };
      Object.assign(boot, { ensureServer: async () => true, watchOwnBuild() {}, startWatch() {},
        findPython: async () => ({ path: "/usr/bin/python3" }), embeddedPayload: () => null, runtimeDir: () => path.join(dir, "session-atlas") });
      boot.detectAgents = async () => { boot.settings.agentsFound = { claude: true }; };
      const said = await new Promise(resolve => {
        boot.firstRunSetup = async file => resolve(["install", file]);
        boot.limitsNotice = file => resolve(["update", file]);
        boot.onload().then(() => ready.forEach((fn) => fn()));
      });
      assert.equal(said[0], stored ? "update" : "install");
      assert.ok(said[1].endsWith("claude/settings.json"));
      assert.match(JSON.parse(fs.readFileSync(path.join(dir, "claude", "settings.json"))).statusLine.command, /statusline\.py/);
    }
  });
  it("one plugin registers the catalog and four agent ribbons with the existing defaults", () => {
    assert.equal(alone.ribbons.map((r) => r.icon).join(), "library,atlas-claude,atlas-codex,atlas-opencode,atlas-antigravity");
    assert.equal(alone.settings.explorerClicks, false);   // changes core explorer clicks: opt-in
    assert.equal(alone.settings.language, "auto");          // as in Obsidian
    assert.equal(alone.settings.terminalFontSize, 12);
  });
});

describe("agent marks", () => {
  it("registers each agent mark in the current color", () => {
    const start = registeredIcons.length;
    new SessionAtlasPlugin().addAgentButtons();
    const marks = registeredIcons.slice(start);
    assert.deepEqual(marks.map(([id]) => id), ["atlas-claude", "atlas-codex", "atlas-opencode", "atlas-antigravity"]);
    const sourcePaths = {
      "atlas-claude": { prefix: "m4.7144 15.9555 4.7174-2.6471.079-.2307-", length: 1811 },
      "atlas-codex": { prefix: "M22.2819 9.8211a5.9847 5.9847 0 0 0-.515", length: 1460 },
    };
    for (const [id, svg] of marks.slice(0, 2)) {
      const match = /^<g fill="currentColor" transform="translate\(8 8\) scale\(3\.5\)"><path d="([^"]+)"\/><\/g>$/.exec(svg);
      assert.ok(match, `${id} should be a centered path filled with currentColor`);
      assert.equal(match[1].slice(0, 40), sourcePaths[id].prefix, id);
      assert.equal(match[1].length, sourcePaths[id].length, id);
    }
    assert.match(marks[2][1], /fill="currentColor".*M180 60H60V240H180V60Z/);
  });
  it("leaves both marks in the theme's icon colour, like the other ribbon icons", () => {
    const css = fs.readFileSync(path.join(ROOT, "obsidian-plugin", "styles.css"), "utf8");
    assert.doesNotMatch(css, /atlas-(claude|codex)/);
  });
  it("uses no retired Codex icon ID in source files", () => {
    const oldReferences = [];
    for (const dir of ["atlas", "obsidian-plugin", "tools", "web"]) {
      const files = fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true });
      for (const file of files) {
        if (!file.isFile() || !/\.(?:[cm]?js|py|zsh|html|css)$/.test(file.name)) continue;
        const filename = path.join(file.parentPath, file.name);
        if (fs.readFileSync(filename, "utf8").includes("codex-bot")) oldReferences.push(path.relative(ROOT, filename));
      }
    }
    assert.deepEqual(oldReferences.sort(), []);
  });
});

describe("fresh install", () => {
  const start = async (stored) => {
    const p = new SessionAtlasPlugin();
    const ready = [];
    p.stored = stored;
    p.app = { plugins: { enabledPlugins: new Set() },
              workspace: { on: () => null, onLayoutReady: (fn) => ready.push(fn), getLeavesOfType: () => [] } };
    let runs = 0;
    p.ensureServer = async () => true;
    p.watchOwnBuild = () => {};
    p.startWatch = () => {};
    p.detectAgents = async () => ({ claude: true, codex: false });
    p.firstRunSetup = async () => { runs++; };
    await p.onload();
    ready.forEach((fn) => fn());
    await settle();
    return runs;
  };
  it("the first start without data.json sets up once; a start with settings does not", async () => {
    assert.equal(await start(null), 1);
    assert.equal(await start({ language: "ru" }), 0);
  });

  // Obsidian adds createEl to DOM nodes; a fragment of plain objects is enough here.
  const node = () => ({ children: [], createEl(tag, opts) { const n = node(); Object.assign(n, { tag }, opts); this.children.push(n); return n; } });
  const setup = async ({ state = "off", llm = true, ready = true, agentsFound = { claude: true, codex: true }, claudeDir = null } = {}) => {
    const doc = getGlobal("document");
    doc.createDocumentFragment = node;
    const p = new SessionAtlasPlugin();
    p.settings = { agents: {}, agentsFound, language: "en" };
    p.manifest = { id: "session-atlas" };
    p.shellInfo = { CLAUDE_CONFIG_DIR: claudeDir || path.join(TMP, "claude") };   // setStatusLine is a stand-in: nothing is written
    const opened = [];
    p.app = { setting: { open: () => opened.push("open"), openTabById: (id) => opened.push(id) } };
    const calls = [];
    p.statusLineState = () => ({ state });
    p.setStatusLine = async (on) => { calls.push(on); return { ok: true }; };
    p.readServerConfig = () => (llm === null ? {} : { llm_enabled: llm });
    p.atlasRequest = async () => ({ status: 200, data: { ai_ready: { classify: ready } } });
    const result = await p.firstRunSetup();
    delete doc.createDocumentFragment;
    return { p, calls, result, opened, notice: lastNotice() };
  };
  it("first run without an agent for AI says so and opens the setup", async () => {
    const { p, result, notice, opened } = await setup({ ready: false });
    assert.match(result.lines[0], /wait for an agent/);
    let shown = 0;
    p.openAiSettings = () => { shown++; };
    notice.containerEl.listeners.forEach((fn) => fn());
    assert.equal(shown, 1);
    assert.deepEqual(opened, []);
    const off = await setup({ ready: false, llm: false });      // AI turned off: nothing to set up
    off.notice.containerEl.listeners.forEach((fn) => fn());
    assert.deepEqual(off.opened, ["open", "session-atlas"]);
  });
  it("first run does not install a status line and the notice lists AI and agents", async () => {
    for (const state of ["off", "foreign", "ours", "broken"]) {
      const { calls, result, notice } = await setup({ state });
      assert.deepEqual(calls, [], state);
      assert.equal(notice.duration, 0);
      assert.equal(result.lines.length, 2);
      assert.match(result.lines[0], /AI features/);
      assert.equal(result.lines[1], "agent buttons: Claude Code, Codex");
    }
  });
  it("AI turned off by hand is not listed; no setting means on; only the agents found are named", async () => {
    assert.ok(!(await setup({ llm: false })).result.lines.some((l) => /AI features/.test(l)));
    assert.ok((await setup({ llm: null })).result.lines.some((l) => /AI features/.test(l)));
    const { result } = await setup({ agentsFound: { claude: false, codex: true } });
    assert.equal(result.lines[result.lines.length - 1], "agent buttons: Codex");
  });
  it("limits turned on by an update or an install are named with their file", async () => {
    const { p } = await setup();
    getGlobal("document").createDocumentFragment = node;
    const { lines } = await p.firstRunSetup("~/.claude/settings.json");
    assert.ok(lines.some(line => line.includes("~/.claude/settings.json")));
    let opened = 0;
    p.openOwnSettings = () => { opened++; };
    p.limitsNotice("~/.claude/settings.json");
    assert.match(notices.at(-1), /status line to ~\/\.claude\/settings\.json/);
    assert.equal(lastNotice().duration, 0);
    lastNotice().containerEl.listeners.forEach(fn => fn());
    assert.equal(opened, 1);
  });
  it("a click on the notice opens the plugin's settings", async () => {
    const { notice, opened } = await setup();
    notice.containerEl.listeners.forEach((fn) => fn());
    assert.deepEqual(opened, ["open", "session-atlas"]);
  });
});

describe("one language for the plugin and the model's texts", () => {
  it("config.json gets the plugin's language on every write, also over a hand-set one", () => {
    const p = new SessionAtlasPlugin();
    p.app = { vault: { adapter: { getBasePath: () => TMP }, getName: () => "v" } };
    p.settings = { language: "ru" };
    fs.rmSync(p.configPath(), { force: true });
    assert.equal(p.writeServerConfig().language, "ru");
    fs.writeFileSync(p.configPath(), JSON.stringify({ language: "en", llm_enabled: false }));
    p.settings.language = "auto";
    obsidianLanguage = "ru";
    const next = p.writeServerConfig({ ticket_prefixes: ["AB"] });
    assert.equal(next.language, "ru");
    assert.equal(next.llm_enabled, false);                  // the rest is kept
    p.settings.language = "en";
    assert.equal(JSON.parse(fs.readFileSync(p.configPath(), "utf8")).language, "ru");
    p.writeServerConfig();
    assert.equal(JSON.parse(fs.readFileSync(p.configPath(), "utf8")).language, "en");
  });
});

it("the existing Codex field writes the shared catalog and AI folder", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-s6-home-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const p = new SessionAtlasPlugin();
  p.dataDirOverride = dir;
  p.app = { vault: { adapter: { getBasePath: () => dir }, getName: () => "v" } };
  p.settings = { codexHome: path.join(dir, "catalog") };
  const migrated = p.writeServerConfig();
  assert.equal(migrated.codexHome, p.settings.codexHome);
  assert.equal(migrated.agents, undefined);
  p.settings.codexHome = "";
  const reset = p.writeServerConfig({ codexHome: "" });
  assert.equal(reset.codexHome, "");
  assert.equal(agentHomeDir(p, "codex", reset.codexHome), agentHomeDir(p, "codex"));
});

describe("development install", () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-dev-vault-"));
  after(() => fs.rmSync(vault, { recursive: true, force: true }));
  const install = (marker) => {
    const dir = path.join(vault, marker ? "dev" : "plain");
    fs.mkdirSync(dir, { recursive: true });
    if (marker) fs.writeFileSync(path.join(dir, ".dev"), "");
    const p = new SessionAtlasPlugin();
    p.app = { vault: { adapter: { getBasePath: () => vault } } };
    p.manifest = { id: "session-atlas", dir: path.basename(dir) };
    p.dataDirOverride = undefined;           // the suite points every plugin at a temp folder
    return p;
  };
  it("a regular install talks to port 8787 and keeps its data in session-atlas", () => {
    const p = install(false);
    assert.equal(p.atlasPort(), 8787);
    assert.equal(p.atlasOrigin(), "http://127.0.0.1:8787");
    assert.match(p.dataDir(), /Application Support\/session-atlas$/);
  });
  it("a .dev install runs apart: port 8788 and session-atlas-dev", () => {
    const p = install(true);
    assert.equal(p.atlasPort(), 8788);
    assert.equal(p.atlasOrigin(), "http://127.0.0.1:8788");
    assert.match(p.dataDir(), /Application Support\/session-atlas-dev$/);
  });
});

describe("plugin reload keeps agents in background tabs", () => {
  const { keepHeldTabs } = loadSrc("term-view");
  const fakePty = () => ({ killed: false, exited: false, kill() { this.killed = true; } });
  const leaf = (type, instance) => ({ getViewState: () => ({ type, state: { instance } }) });

  it("a tab still in the layout keeps its process; a closed one is still reclaimed", async () => {
    const win = getGlobal("window");
    const registry = win.__sessionAtlasPtys || (win.__sessionAtlasPtys = new Map());
    const inTab = fakePty();
    const orphan = fakePty();
    registry.set("claude-bg-1", { pty: inTab, timer: win.setTimeout(() => inTab.kill(), 50) });
    registry.set("claude-gone-2", { pty: orphan, timer: win.setTimeout(() => orphan.kill(), 50) });
    const workspace = { iterateAllLeaves: (fn) => [leaf("session-atlas-terminal", "claude-bg-1"),
                                                   leaf("markdown", "claude-gone-2")].forEach(fn) };
    assert.deepEqual(keepHeldTabs(workspace), ["claude-bg-1"]);
    await delay(120);
    assert.equal(inTab.killed, false);
    assert.equal(orphan.killed, true);
    registry.delete("claude-bg-1");
    registry.delete("claude-gone-2");
  });

  it("no workspace API yet: nothing happens", () => {
    assert.deepEqual(keepHeldTabs({}), []);
  });
});

// --- Codex in the plugin's own tabs: the screens are live codex-cli 0.160.0 and 0.167.0 snapshots ---

const cx = readJson("codex_screens.json");
const codexSrc = loadSrc("dialog-codex");
const claudeDialog = loadSrc("dialog");
const CODEX_ID = "019a0000-0000-7000-8000-000000000001";

describe("Codex screens", () => {
  const states = { idle: "idle", idle_draft: "idle", idle_after_turn: "idle", interrupted: "idle", esc_idle: "idle",
                   status: "idle", status_window: null, status_window_narrow: null, busy: "busy", busy_queued: "busy", busy_queued_tab: "busy", exec: "waiting", exec_moved: "waiting",
                   exec_long: "waiting", edit: "waiting", question: "waiting", question_multi: "waiting",
                   plan_implement: "waiting", rate_limit: "waiting",
                   // Reconstructed from a codex-cli 0.171 report: the start-up hook review, drawn at the top of a
                   // fresh pane and at the bottom.
                   hooks_review_top: "waiting", hooks_review_bottom: "waiting" };
  it("every captured screen is in the test", () => {
    assert.deepEqual(Object.keys(cx).sort(), Object.keys(states).sort());
  });
  for (const [name, state] of Object.entries(states)) {
    it(`${name}: ${state}`, () => assert.equal(codexSrc.codexScreenState(cx[name]), state));
  }
  const P = codexSrc.parseCodexDialog;
  it("hook review: three options, never read as the composer", () => {
    for (const screen of [cx.hooks_review_top, cx.hooks_review_bottom]) {
      assert.deepEqual(P(screen).options.map((o) => o.n), [1, 2, 3]);
      assert.equal(codexSrc.composerText(screen), null);
    }
    // A view with a footer this parser does not know yet is still no composer to type into.
    const unknown = cx.hooks_review_bottom.map((l) => l.replace("enter confirm · esc skip", "enter accept · esc dismiss"));
    assert.equal(codexSrc.codexScreenState(unknown), null);
  });
  it("command approval: kind, question, details, options without key hints", () => {
    const d = P(cx.exec);
    assert.equal(d.kind, "permission");
    assert.equal(d.title, "Shell command");
    assert.equal(d.question, "Would you like to run the following command?");
    assert.deepEqual(d.details, ["Environment: local", "Reason: Do you want to create hello.txt in this folder?",
                                 "$ touch hello.txt"]);
    assert.deepEqual(d.options.map((o) => [o.n, o.text, o.key]), [
      [1, "Yes, proceed", "y"], [2, "Yes, and don't ask again for commands that start with `touch`", "p"],
      [3, "No, and tell Codex what to do differently", "esc"]]);
    assert.deepEqual(d.feedback, { n: 3, label: "No, and tell Codex what to do differently", selected: false,
                                   typed: "" });
    assert.ok(d.answerable);
  });
  it("the highlight moved: the same options", () => {
    assert.deepEqual(P(cx.exec_moved).options, P(cx.exec).options);
  });
  it("a long command: the wrapped option label is one line", () => {
    const o = P(cx.exec_long).options[1];
    assert.match(o.text, /^Yes, and don't ask again for commands that start with `mkdir -p build\/output\/reports/);
    assert.match(o.text, /the report\\n' > build\/output\/reports\/summary-of-the-current-folder-contents\.txt/);
    assert.equal(o.key, "p");
    assert.equal(P(cx.exec_long).options.length, 3);
  });
  it("edit approval: kind edit, the destination", () => {
    const d = P(cx.edit);
    assert.equal(d.kind, "edit");
    assert.equal(d.question, "Would you like to make the following edits?");
    assert.ok(d.details.includes("/tmp/probe/work/hello.txt"));
    assert.equal(d.options[1].text, "Yes, and don't ask again for these files");
  });
  it("question: the description column apart from the label", () => {
    const d = P(cx.question);
    assert.equal(d.kind, "question");
    assert.equal(d.question, "Which format should the notes file use?");
    assert.deepEqual(d.options.map((o) => o.text), ["Markdown (Recommended)", "Plain text", "None of the above"]);
    assert.equal(d.options[0].detail, "Readable in Obsidian and on GitHub.");
    assert.equal(d.feedback, null);
  });
  it("two questions: answered only in the tab", () => {
    const d = P(cx.question_multi);
    assert.equal(d.answerable, false);
    assert.equal(d.reason, "dialog.multi");
  });
  it("plan prompt: a choice; the plan's own numbered list is not taken for options", () => {
    const d = P(cx.plan_implement);
    assert.equal(d.kind, "choice");
    assert.equal(d.title, "Implement this plan?");
    assert.deepEqual(d.options.map((o) => o.text), ["Yes, implement this plan", "Yes, clear context and implement",
                                                    "No, stay in Plan mode"]);
  });
  it("model switch prompt: title and question", () => {
    const d = P(cx.rate_limit);
    assert.equal(d.title, "Approaching rate limits");
    assert.equal(d.question, "Switch to gpt-6-luna for lower credit usage?");
    assert.equal(d.options[1].text, "Keep current model");
  });
  it("no footer, no dialog: the same options without the hint line are text", () => {
    assert.equal(P(cx.exec.map((l) => l.replace(/Press enter to confirm or esc to cancel/, ""))), null);
  });
  it("queued messages: steered into the turn, or queued with Tab; a long one is one message", () => {
    assert.deepEqual(codexSrc.codexQueued(cx.busy_queued), ["also check b.md"]);
    assert.deepEqual(codexSrc.codexQueued(cx.busy_queued_tab), ["LIVE-CX-QUEUED after this"]);
    assert.deepEqual(codexSrc.codexQueued(cx.busy), []);
    assert.deepEqual(codexSrc.codexQueued(cx.idle_after_turn), []);
    const tabbed = ["› LIVE-CX-SLOW think", "", "• Working (5s • esc to interrupt)", "",
                    "• Queued follow-up inputs", "  ↳ queued with tab", "  ↳ a second message that is long",
                    "    and wraps onto the next row", "    ⇧← edit last queued message", "",
                    "› Ask Codex to do anything", "", "  gpt-5.1 default · /tmp/w"];
    assert.deepEqual(codexSrc.codexQueued(tabbed), ["queued with tab",
                                                    "a second message that is long and wraps onto the next row"]);
  });
  it("composer text and /status output", () => {
    assert.equal(codexSrc.composerText(cx.idle_draft), "a draft I have not sent yet");
    const out = codexSrc.extractCodexCommandOutput(cx.status, "/status");
    assert.match(out.text, /^>_ OpenAI Codex/);
    assert.match(out.text, /Collaboration mode: {2}Default/);
    assert.match(out.text, /Permissions: +Workspace \(Ask for approval\)/);
    assert.doesNotMatch(out.text, /›|Ask Codex/);
  });
  it("the /status window of Codex 0.179 goes to the card and is closed over the composer", async () => {
    const { commandOutput } = loadSrc("agents/codex-input");
    const written = [];
    const plugin = { screenLines: () => cx.status_window, ptyInput: async () => ({ write: (k) => written.push(k) }) };
    const out = commandOutput(plugin, { leaf: {} }, "/status");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(out.panel, false);
    assert.match(out.text, /^Session status\n\nModel: +gpt-5\.1 .*\n[\s\S]*Token usage:[\s\S]*Limits: .*account$/);
    assert.doesNotMatch(out.text, /Overview|esc close|v0\.179|PROBE-OK/);
    assert.deepEqual(written, ["\x1b"]);
    plugin.screenLines = () => cx.status_window_narrow;
    assert.match(commandOutput(plugin, { leaf: {} }, "/status").text, /^Session status[\s\S]*Model:/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(written.splice(1), ["\x1b"]);
    plugin.screenLines = () => cx.status;
    assert.match(commandOutput(plugin, { leaf: {} }, "/status").text, /Collaboration mode/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(written.length, 1);                       // no window: Esc would interrupt or go back
  });
  it("Claude Code screens are not Codex dialogs, and Codex screens are not Claude ones", () => {
    const claude = { ...readJson("dialog_screens.json"), ...readJson("command_screens.json") };
    for (const [name, lines] of Object.entries(claude)) {
      assert.equal(P(lines), null, `Claude ${name}`);
    }
    for (const [name, lines] of Object.entries(cx)) {
      assert.equal(claudeDialog.parseDialog(lines), null, `Codex ${name}`);
      const out = claudeDialog.extractCommandOutput(lines, "");
      assert.ok(!out || !out.panel, `Codex ${name} as a Claude panel`);
    }
  });
});

describe("Codex tab: answers, reply, stop", () => {
  let cscreen = cx.idle;
  let ids = [CODEX_ID];
  const child = require("child_process");
  const originalExec = child.execFileSync;
  const { codexSessionIds } = loadSrc("agents/codex-rollouts");
  const fixtureHome = fs.mkdtempSync(path.join(TMP, "codex-input-"));
  const fixtureRollout = path.join(fixtureHome, `rollout-fixture-${CODEX_ID}.jsonl`);
  fs.writeFileSync(fixtureRollout, "{}\n");
  const originalHome = plugin.shellInfo;
  const codexLeaf = {
    view: {
      state: { kind: "codex" },
      emulator: {
        pseudoterminal: Promise.resolve({ shell: Promise.resolve({
          pid: 6003, stdin: { write: (chunk) => { typed.push(chunk); if (onType) onType(chunk); } } }) }),
        terminal: { get rows() { return cscreen.length; },
                    buffer: { active: { baseY: 0, getLine: (i) => ({ translateToString: () => cscreen[i] }) } } },
      },
      getDisplayText: () => "Codex",
    },
    detach() {},
  };
  const base = { ptyPid: 6003, claudePid: 7101, sessionId: CODEX_ID, nonce: "x" };
  const send = (type, extra, wait = 50) => exchange(msg(Object.assign({ type }, base, extra)), wait);
  const on = (lines, fn) => { cscreen = lines; return fn(); };
  const withComposer = (text) => cx.interrupted.map((l) => (l.startsWith("› Ask Codex") ? "› " + text : l));
  before(() => {
    leaves = [typingLeaf, codexLeaf, leafB];
    parents[7101] = 6003;
    parents[6003] = 900;
    plugin.parentPid = (pid) => parents[pid] || 0;
    plugin.processName = (pid) => (pid === 7101 ? "codex" : "zsh");
    plugin.shellInfo = { ...originalHome, CODEX_HOME: fixtureHome };
    child.execFileSync = (command, args, options) => command.endsWith("/lsof") && args.includes("7101")
      ? (ids.includes(CODEX_ID) ? `n${fixtureRollout}\n` : "")
      : originalExec(command, args, options);
  });
  after(() => {
    plugin.shellInfo = originalHome;
    child.execFileSync = originalExec;
  });

  it("keeps the terminal on the canonical Codex thread when it holds a segment", async () => {
    const child = require("child_process");
    const exec = child.execFileSync;
    const segment = "019a0000-0000-7000-8000-00000000000f";
    const home = fs.mkdtempSync(path.join(TMP, "codex-segment-"));
    const file = path.join(home, `rollout-2026-11-27T10-00-00-${CODEX_ID}_${segment}.jsonl`);
    fs.writeFileSync(file, "{}\n");
    child.execFileSync = (command, args, opts) => command.endsWith("/lsof") && args.includes("7101")
      ? `n${file}\nn${file}\n`
      : exec(command, args, opts);
    const savedHome = plugin.shellInfo;
    try {
      plugin.shellInfo = { ...savedHome, CODEX_HOME: home };
      assert.deepEqual(Array.from(codexSessionIds(home, 7101)), [CODEX_ID]);
      cscreen = cx.idle;
      const target = await plugin.checkTarget(base);
      assert.deepEqual(Array.from(target.state.sessionIds), [CODEX_ID]);
      assert.equal(target.tab.leaf, codexLeaf);
    } finally {
      plugin.shellInfo = savedHome;
      child.execFileSync = exec;
    }
  });

  it("opens the root's mirror target and sends input when Codex only holds a descendant segment", async () => {
    const child = require("child_process");
    const exec = child.execFileSync;
    const home = fs.mkdtempSync(path.join(TMP, "codex-child-"));
    const day = path.join(home, "sessions", "2026", "11", "27");
    const archive = path.join(home, "archived_sessions");
    fs.mkdirSync(day, { recursive: true });
    fs.mkdirSync(archive);
    const parent = "019a0000-0000-7000-8000-000000000002";
    const descendant = "019a0000-0000-7000-8000-000000000003";
    const segment = "019a0000-0000-7000-8000-00000000000f";
    const file = (dir, id, source) => {
      const name = path.join(dir, `rollout-2026-11-27T10-00-00-${id}.jsonl`);
      fs.writeFileSync(name, JSON.stringify({ type: "session_meta", payload: source }) + "\n");
      return name;
    };
    const root = file(archive, CODEX_ID, { id: CODEX_ID, source: "cli" });
    file(day, parent, { id: parent, source: { subagent: { thread_spawn: { parent_thread_id: CODEX_ID } } } });
    const held = file(day, `${descendant}_${segment}`, {
      id: descendant, thread_source: "subagent", parent_thread_id: parent,
    });
    child.execFileSync = (command, args, opts) => command.endsWith("/lsof") && args.includes("7101")
      ? `n${held}\n`
      : exec(command, args, opts);
    const savedHome = plugin.shellInfo;
    try {
      plugin.shellInfo = { ...savedHome, CODEX_HOME: home };
      cscreen = cx.idle;
      const target = await plugin.checkTarget(base, true); // shared by the mirror and its input verifier
      assert.equal(target.tab?.leaf, codexLeaf);
      expectReply(await send("send-text", { text: "to the root" }, 400),
                  "sent", true, ["to the root", "\r"]);
      assert.ok((await plugin.checkTarget({ ...base, sessionId: descendant }, true)).error);
      fs.unlinkSync(root);
      assert.ok((await plugin.checkTarget(base, true)).error);
    } finally {
      plugin.shellInfo = savedHome;
      child.execFileSync = exec;
    }
  });

  it("authorizes only the newest writable root in the recursive Codex inventory", async () => {
    const child = require("child_process");
    const exec = child.execFileSync;
    const savedHome = plugin.shellInfo;
    const home = fs.mkdtempSync(path.join(TMP, "codex-roots-"));
    const other = "019a0000-0000-7000-8000-000000000005";
    const aKid = "019a0000-0000-7000-8000-000000000006";
    const bKid = "019a0000-0000-7000-8000-000000000007";
    const file = (dir, id, mtime, parent) => {
      const folder = path.join(home, dir);
      fs.mkdirSync(folder, { recursive: true });
      const name = path.join(folder, `rollout-synthetic-${id}.jsonl`);
      fs.writeFileSync(name, JSON.stringify({ type: "session_meta", payload: parent
        ? { thread_source: "subagent", parent_thread_id: parent } : { id } }) + "\n");
      fs.utimesSync(name, mtime, mtime);
      return name;
    };
    const a = file("sessions", CODEX_ID, 10);
    const b = file("archived_sessions/nested/elsewhere", other, 20);
    const ca = file("sessions/flat", aKid, 30, CODEX_ID);
    const cb = file("sessions/custom/date/layout", bKid, 40, other);
    let opened = [];
    child.execFileSync = (command, args, opts) => {
      if (command.endsWith("/lsof") && args.includes("7101")) {
        return "p7101\n" + opened.map(([f, access], i) => `f${i + 10}\na${access}\nn${f}\n`).join("");
      }
      if (command === "ps" && args.includes("command=")) return `codex --no-daemon resume ${CODEX_ID}`;
      return exec(command, args, opts);
    };
    try {
      plugin.shellInfo = { ...savedHome, CODEX_HOME: home };
      for (const order of [[[a, "u"], [b, "u"]], [[b, "u"], [a, "u"]], [[cb, "w"], [ca, "w"]]]) {
        opened = order;
        assert.deepEqual(Array.from(codexSessionIds(home, 7101)), [other]);
        assert.ok((await plugin.checkTarget(base, true)).error, "a stale card gets no terminal target");
        assert.equal((await plugin.checkTarget({ ...base, sessionId: other }, true)).tab?.leaf, codexLeaf);
      }
      opened = [[a, "u"], [b, "r"]];
      assert.deepEqual(Array.from(codexSessionIds(home, 7101)), [CODEX_ID]);
    } finally {
      plugin.shellInfo = savedHome;
      child.execFileSync = exec;
    }
  });

  it("pending Codex input verifies the tab and process birth and is limited to typing", async () => {
    const sessionId = "pending-codex-7101-Thu-Sep-1-10:00:00-2026";
    const child = require("child_process");
    const exec = child.execFileSync;
    const previousIds = ids;
    let lstart = "Thu Sep  1 10:00:00 2026";
    child.execFileSync = (file, args, opts) => file === "ps" && args.includes("lstart=,command=")
      ? `${lstart} /opt/homebrew/bin/codex\n`
      : exec(file, args, opts);
    const data = { ...base, sessionId };
    try {
      cscreen = cx.idle;
      ids = [];
      assert.equal((await plugin.checkTarget(data, true)).state.pending, true);
      assert.ok((await plugin.checkTarget(data)).error);
      assert.ok((await plugin.checkTarget({ ...data, ptyPid: 6002 }, true)).error);
      expectReply(await send("send-text", { sessionId, text: "first prompt" }, 400),
                  "sent", true, ["first prompt", "\r"]);
      expectReply(await on(cx.exec, () => send("send-text", { sessionId, text: "first prompt" })), "sent", false, []);
      // The first message creates the thread; the card keeps typing until the real card replaces it.
      ids = [CODEX_ID];
      assert.equal((await plugin.checkTarget(data, true)).state.pending, true);
      ids = [];
      lstart = "Thu Sep  1 10:00:01 2026";
      assert.ok((await plugin.checkTarget(data, true)).error);
    } finally {
      ids = previousIds;
      cscreen = cx.idle;
      child.execFileSync = exec;
    }
  });

  it("read: the approval in the card's shape", async () => {
    const r = await on(cx.exec, () => send("read-dialog"));
    assert.equal(r.reply.type, "dialog");
    assert.equal(r.reply.dialog.kind, "permission");
    assert.equal(r.reply.dialog.options[0].text, "Yes, proceed");
  });
  it("read: two questions carry a translated reason", async () => {
    const r = await on(cx.question_multi, () => send("read-dialog"));
    assert.match(r.reply.dialog.reason, /^(Несколько вопросов разом|Several questions at once)/);
  });
  it("read: an idle composer has no dialog", async () => {
    const r = await on(cx.idle, () => send("read-dialog"));
    assert.equal(r.reply.dialog, null);
    assert.match(r.reply.reason, /диалога нет/);
  });
  it("approve: one digit, no Enter", async () =>
    expectReply(await on(cx.exec, () => send("answer-dialog", { option: 1, text: "Yes, proceed" })),
                "answered", true, ["1"]));
  it("decline: its digit", async () =>
    expectReply(await on(cx.exec, () => send("answer-dialog",
      { option: 3, text: "No, and tell Codex what to do differently" })), "answered", true, ["3"]));
  it("the dialog changed before the press: refused", async () =>
    expectReply(await on(cx.edit, () => send("answer-dialog",
      { option: 2, text: "Yes, and don't ask again for commands that start with `touch`" })), "answered", false, []));
  it("question: the option's digit", async () =>
    expectReply(await on(cx.question, () => send("answer-dialog", { option: 2, text: "Plain text" })),
                "answered", true, ["2"]));
  it("two questions: refused", async () =>
    expectReply(await on(cx.question_multi, () => send("answer-dialog", { option: 1, text: "Markdown (Recommended)" })),
                "answered", false, []));
  it("idle: no dialog to answer", async () =>
    expectReply(await on(cx.idle, () => send("answer-dialog", { option: 1, text: "Yes, proceed" })),
                "answered", false, []));
  it("another session in the process: refused", async () =>
    expectReply(await on(cx.exec, () => send("answer-dialog", { option: 1, text: "Yes, proceed",
                                                                 sessionId: "019a0000-0000-7000-8000-00000000000f" })),
                "answered", false, []));
  it("the process is not Codex: refused", async () => {
    plugin.processName = () => "zsh";
    const r = await on(cx.exec, () => send("answer-dialog", { option: 1, text: "Yes, proceed" }));
    plugin.processName = (pid) => (pid === 7101 ? "codex" : "zsh");
    expectReply(r, "answered", false, []);
  });

  // "No, and tell Codex what to do differently": decline, then the text in the composer, then Enter.
  const tell = "Use printf instead of echo and keep the file in this folder";
  const feedback = async (reactions, ok, extra) => {
    cscreen = cx.exec;
    onType = (chunk) => { if (reactions[chunk] !== undefined) cscreen = reactions[chunk]; };
    const r = await send("answer-dialog", Object.assign({ option: 3, text: "No, and tell Codex what to do differently",
                                                          feedback: tell }, extra), ok ? 700 : 3500);
    onType = null;
    return r;
  };
  it("feedback: decline, the composer, the text, Enter", async () =>
    expectReply(await feedback({ 3: cx.interrupted, [tell]: withComposer(tell) }, true), null, true, ["3", tell, "\r"]));
  it("feedback: the dialog did not close, nothing typed", async () =>
    expectReply(await feedback({}, false), null, false, ["3"]));
  it("feedback: other text in the composer, Enter not pressed", async () =>
    expectReply(await feedback({ 3: cx.interrupted, [tell]: withComposer("something else") }, false), null, false,
                ["3", tell]));
  it("feedback through an approving option: refused", async () =>
    expectReply(await feedback({}, false, { option: 1, text: "Yes, proceed" }), null, false, []));

  it("reply when idle: text, then Enter", async () =>
    expectReply(await on(cx.idle, () => send("send-text", { text: "list the files" }, 400)), null, true,
                ["list the files", "\r"]));
  it("reply with an image: the path pasted quoted, as Codex attaches it (the data folder has a space)", async () => {
    const pic = path.join(plugin.dataDir(), "uploads", "codex reply.png");
    fs.mkdirSync(path.dirname(pic), { recursive: true });
    fs.writeFileSync(pic, "png");
    expectReply(await on(cx.idle, () => send("send-text", { text: "what is this?", images: [pic] }, 700)), null, true,
                ["\x1b[200~" + JSON.stringify(pic) + "\x1b[201~ ", "what is this?", "\r"]);
  });
  it("reply while busy: Codex queues it", async () =>
    expectReply(await on(cx.busy, () => send("send-text", { text: "also check b.md" }, 400)), null, true,
                ["also check b.md", "\r"]));
  it("reply during an approval: refused", async () =>
    expectReply(await on(cx.exec, () => send("send-text", { text: "y" }, 400)), null, false, []));
  it("reply on an unknown screen: refused", async () => {
    const r = await on(["", "Some full-screen view", ""], () => send("send-text", { text: "hello" }, 400));
    expectReply(r, null, false, []);
    assert.match(r.reply.reason, /экран Codex|Codex screen/);
  });
  it("/status: the output from the screen", async () => {
    cscreen = cx.status;
    const before = replies.length;
    await send("send-text", { text: "/status", nonce: "cx-status" }, 2100);
    const out = replies.slice(before).find((x) => x.msg.type === "command-output");
    assert.ok(out, "no command-output");
    assert.match(out.msg.text, /Collaboration mode/);
  });
  it("a Claude-only command is not read from a Codex screen", async () => {
    cscreen = cx.idle;
    const before = replies.length;
    await send("send-text", { text: "/context", nonce: "cx-ctx" }, 2100);
    assert.equal(replies.slice(before).find((x) => x.msg.type === "command-output"), undefined);
  });

  it("stop while busy: one Esc", async () =>
    expectReply(await on(cx.busy, () => send("interrupt")), "stopped", true, ["\x1b"]));
  it("stop in an approval: one Esc", async () =>
    expectReply(await on(cx.edit, () => send("interrupt")), "stopped", true, ["\x1b"]));
  it("stop when idle: refused (Esc edits the last message, Ctrl-C would quit)", async () =>
    expectReply(await on(cx.idle, () => send("interrupt")), "stopped", false, []));

  it("tab list: a Codex tab carries its screen state", async () => {
    cscreen = cx.question;
    const before = replies.length;
    plugin.handleMessage(msg({ type: "list-tabs" }));
    await settle(300);
    const tabs = replies.slice(before).find((x) => x.msg.type === "tabs").msg.tabs;
    assert.deepEqual(tabs.find((t) => t.ptyPid === 6003), { ptyPid: 6003, title: "Codex", agent: "codex",
                                                            screen: "waiting" });
    assert.equal(tabs.find((t) => t.ptyPid === 6001).agent, undefined);
  });
  it("tab list: messages queued on a Codex screen come with the tab", async () => {
    cscreen = cx.busy_queued;
    const before = replies.length;
    plugin.handleMessage(msg({ type: "list-tabs" }));
    await settle(300);
    const tabs = replies.slice(before).find((x) => x.msg.type === "tabs").msg.tabs;
    assert.deepEqual(tabs.find((t) => t.ptyPid === 6003), { ptyPid: 6003, title: "Codex", agent: "codex",
                                                            screen: "busy", queued: ["also check b.md"] });
  });

  it("notification: the server sees busy, the tab shows an approval", async () => {
    const codexSession = (activity) => ({ session_id: CODEX_ID, title: "Codex probe", agent: "codex",
                                          activity, status: activity, ancestors: [7101, 6003] });
    plugin.settings = { notify: true };
    plugin.lastActivity = null;
    cscreen = cx.busy;
    plugin.fetchActive = async () => ({ sessions: [codexSession("busy")] });
    await plugin.pollActive();
    notices.length = 0;
    cscreen = cx.exec;
    await plugin.pollActive();
    assert.equal(notices.length, 1);
    assert.match(notices[0], /Codex probe/);
    assert.match(notices[0], /нужно твоё решение/);
    assert.equal(plugin.stored.openSessions[0].agent, "codex");
  });
  it("notification: a session not marked codex keeps the server's status", async () => {
    notices.length = 0;
    plugin.fetchActive = async () => ({ sessions: [{ session_id: "c1", activity: "busy", ancestors: [6003] }] });
    await plugin.pollActive();
    assert.equal(plugin.lastActivity.get("c1"), "busy");
  });
});

describe("Codex resume from the catalog and after a restart", () => {
  const ID = "019a1026-ef90-7e02-8a9d-3472664a8e96";
  const SCRIPT = path.join(SRC, "..", "scripts", "agent-resume-terminal.zsh");
  it("parsed: codex resume <id>", () => {
    assert.deepEqual(agents.parseLaunch(`cd '/Users/u/Code/p' && codex resume ${ID}`),
                     { agent: "codex", cwd: "/Users/u/Code/p", mode: "resume", sessionId: ID, prompt: "" });
  });
  it("parsed: codex fork <id> is a copy start", () => {
    assert.deepEqual(agents.parseLaunch(`cd '/Users/u/Code/p' && codex fork ${ID}`),
                     { agent: "codex", cwd: "/Users/u/Code/p", mode: "resume-fork", sessionId: ID, prompt: "" });
    for (const bad of [`cd /p && codex fork`, `cd /p && codex fork ${ID} x`, `cd /p && codex forks ${ID}`]) {
      assert.equal(agents.parseLaunch(bad), null, bad);
    }
  });
  it("opens a Codex tab with the copy start", async () => {
    const p = new SessionAtlasPlugin();
    const states = [];
    p.agentScriptPath = () => SCRIPT;
    p.app = { vault: { configDir: "c", adapter: { getBasePath: () => TMP } },
              workspace: { getLeaf: () => ({ setViewState: async (st) => recordLaunch(p, states, st) }), revealLeaf() {} } };
    p.settings = { language: "en" };
    await p.openCommandInTerminal(`cd '/Users/u/Code/p' && codex fork ${ID}`, "/Users/u/Code/p", "Probe");
    const w = loadSrc("shell-words").shellWords(states[0].args[3]);
    assert.equal(states[0].state.kind, "codex");
    assert.deepEqual(w.slice(2, 3).concat(w.slice(4)), ["codex", "fork", ID]);
  });
  it("opens a Codex tab with the resume start", async () => {
    const p = new SessionAtlasPlugin();
    const states = [];
    p.agentScriptPath = () => SCRIPT;
    p.app = { vault: { configDir: "c", adapter: { getBasePath: () => TMP } },
              workspace: { getLeaf: () => ({ setViewState: async (st) => recordLaunch(p, states, st) }), revealLeaf() {} } };
    p.settings = { language: "en" };
    await p.openCommandInTerminal(`cd '/Users/u/Code/p' && codex resume ${ID}`, "/Users/u/Code/p", "Probe");
    const w = loadSrc("shell-words").shellWords(states[0].args[3]);
    assert.equal(states[0].state.kind, "codex");
    assert.deepEqual(w.slice(2, 3).concat(w.slice(4)), ["codex", "resume", ID]);
  });

  it("does not open a shell tab if a managed Codex resume fails after creating its leaf", async () => {
    const p = new SessionAtlasPlugin();
    const leaves = new Set();
    p.agentScriptPath = () => SCRIPT;
    p.settings = { language: "en" };
    p.app = { workspace: {
      getLeaf() {
        const leaf = {
          async setViewState(state) {
            if (state.state.kind === "codex") throw new Error("managed terminal failed after creating its leaf");
          },
          detach() { leaves.delete(leaf); },
        };
        leaves.add(leaf);
        return leaf;
      },
      revealLeaf() {},
    }};
    assert.equal(await p.openCommandInTerminal(`cd /tmp && codex resume ${ID}`, "/tmp", "Converted session"), false);
    assert.equal(leaves.size, 0);
  });

  it("opens one Codex tab when a second resume arrives before the first registers", async () => {
    const p = new SessionAtlasPlugin();
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const opened = [];
    p.openAgent = async (kind, opts) => {
      opened.push([kind, opts.seed.sessionId]);
      await pending;
      return true;
    };
    const command = `cd /tmp && codex resume ${ID}`;
    const first = p.openCommandInTerminal(command, "/tmp", "Converted session");
    const second = p.openCommandInTerminal(command, "/tmp", "Converted session");
    finish();
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.deepEqual(opened, [["codex", ID]]);
  });

  // The tab script with a stand-in codex: the start is recorded, so the tab gets it back later.
  const run = (dir, instance, ...seed) => {
    const work = path.join(dir, "work");
    const r = require("node:child_process").spawnSync("zsh", [SCRIPT, "codex", instance, ...seed], {
      cwd: work, timeout: 20000, encoding: "utf8",
      env: { PATH: `${path.join(dir, "bin")}:/usr/bin:/bin`, HOME: dir, PWD: work, CALLS: path.join(dir, "calls"),
             OBS_AGENT_TERMINAL_STATE_DIR: path.join(dir, "state"), OBS_AGENT_TERMINAL_NO_SHELL: "1",
             OBS_AGENT_CODEX_TRACK_EVERY: "0.1", OBS_AGENT_TERMINAL_CODEX_SESSIONS_DIR: path.join(dir, "sessions"),
             OBS_AGENT_TERMINAL_ARGS_DIR: path.join(dir, "args") } });
    assert.equal(r.status, 0, r.stderr);
    return fs.readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n").pop();
  };
  it("script: a seed resumes the session and the registry keeps it", () => {
    const dir = fs.mkdtempSync(path.join(TMP, "codex-script-"));
    const work = path.join(dir, "work");
    fs.mkdirSync(work);
    fs.mkdirSync(path.join(dir, "bin"));
    const sessionDir = path.join(dir, "sessions", "2026", "10", "03");
    fs.mkdirSync(sessionDir, { recursive: true });
    const leaf = `rollout-2026-10-03T17-40-56-${ID}.jsonl`;
    fs.writeFileSync(path.join(sessionDir, leaf),
                     JSON.stringify({ timestamp: "t", type: "session_meta", payload: { id: ID, cwd: work } }) + "\n");
    fs.writeFileSync(path.join(dir, "bin", "codex"), '#!/bin/zsh\n[[ "$1" == --help ]] && exit 0\n'
      + 'print -r -- "$*" >> "$CALLS"\n'
      + `exec -a codex /bin/sleep 1 3>> "$OBS_AGENT_TERMINAL_CODEX_SESSIONS_DIR/2026/10/03/${leaf}"\n`,
    { mode: 0o755 });
    assert.equal(run(dir, "codex-1", "resume", ID), `resume ${ID}`);
    // After a restart the tab runs without a seed, or with another one: the registry wins.
    assert.equal(run(dir, "codex-1", "restore"), `resume ${ID}`);
    assert.equal(run(dir, "codex-1", "resume", "019a0000-0000-7000-8000-00000000000f"), `resume ${ID}`);
  });
});

describe("Agent Mail launch flags at start", () => {
  it("onload prepares the flags once the layout is ready, before background tabs load", async () => {
    const p = new SessionAtlasPlugin();
    const ready = [];
    let written = 0;
    const order = [];
    p.writeMailArgs = async () => { written++; await new Promise((r) => setTimeout(r, 20)); order.push("flags"); };
    p.loadAgentTabsWhenRestored = async () => { order.push("tabs"); return 0; };
    p.app = { plugins: { enabledPlugins: new Set() },
              workspace: { on: () => null, onLayoutReady: (fn) => ready.push(fn), getLeavesOfType: () => [] } };
    await p.onload();
    assert.equal(written, 0);
    for (const fn of ready.filter((f) => String(f).includes("writeMailArgs"))) await fn();
    assert.equal(written, 1);
    assert.deepEqual(order, ["flags", "tabs"]);
  });
});

describe("Agent Mail is turned on once for earlier installs", () => {
  const start = async (stored) => {
    const p = new SessionAtlasPlugin();
    p.stored = stored;
    p.writeMailArgs = async () => {};
    p.app = { plugins: { enabledPlugins: new Set() },
              workspace: { on: () => null, onLayoutReady: () => {}, getLeavesOfType: () => [] } };
    await p.onload();
    return p;
  };
  it("a saved off from before 2.13 becomes on, and the choice is saved", async () => {
    const p = await start({ wakeOnMail: false, agentArgs: { claude: "", codex: "" } });
    assert.equal(p.settings.wakeOnMail, true);
    assert.equal(p.stored.mailOnByDefault, true);
    assert.equal(p.stored.wakeOnMail, true);
  });
  it("an off chosen after that stays off", async () => {
    const p = await start({ wakeOnMail: false, mailOnByDefault: true, agentArgs: { claude: "", codex: "" } });
    assert.equal(p.settings.wakeOnMail, false);
  });
});

describe("Codex new sessions from the catalog", () => {
  const ID = "6e4043ad-81c1-49a2-87f4-47c469933cf3";
  const P = agents.parseLaunch;
  // Strings exactly as shlex.quote prints them on the server (atlas/actions.py agent_command).
  it("codex with a handoff prompt: a new thread without an id", () => {
    assert.deepEqual(P(`cd '/Users/u/it'"'"'s' && codex 'Read /h/launch-019e0000-0123456789ab.md and continue the work.'`),
                     { agent: "codex", cwd: "/Users/u/it's", mode: "new", sessionId: "",
                       prompt: "Read /h/launch-019e0000-0123456789ab.md and continue the work." });
  });
  it("bare codex and guarded one-word or flag-like prompts", () => {
    assert.deepEqual(P("cd /x && codex"), { agent: "codex", cwd: "/x", mode: "new", sessionId: "", prompt: "" });
    assert.equal(P("cd /x && codex ' resume'").prompt, " resume");
    assert.equal(P("cd /x && codex ' --yolo'").prompt, " --yolo");
    assert.equal(P(`cd /x && claude --session-id ${ID} ' update'`).prompt, " update");
  });
  for (const bad of ["cd /x && codex resume", "cd /x && codex exec", "cd /x && codex --yolo",
                     "cd /x && codex '--yolo now'", "cd /x && codex -m o3 'do it'", "cd /x && codex 'a b' 'c d'",
                     "cd /x && codex 'do it' --yolo", "cd /x && codex ''", "cd /x && codex '   '",
                     "cd /x && codex 'a b'; id", "cd /x && codex \"a $(id)\"", "cd x && codex 'a b'",
                     `cd /x && codex fork ${ID} 'a b'`, `cd /x && codex resume ${ID} 'a b'`,
                     `cd /x && claude --session-id ${ID} update`, `cd /x && claude --session-id ${ID} '-v x'`,
                     `cd /x && claude 'a b'`, "cd /x && claude"]) {
    it(`rejects: ${bad}`, () => assert.equal(P(bad), null));
  }
  it("tab arguments: an empty id keeps the prompt in its place", () => {
    const args = agents.agentArgs("/s/a.zsh", "codex", "codex-x-1", { mode: "new", sessionId: "", prompt: "it's $HOME" });
    assert.deepEqual(loadSrc("shell-words").shellWords(args[3]), ["exec", "/s/a.zsh", "codex", "codex-x-1", "new", "", "it's $HOME"]);
    const bare = agents.agentArgs("/s/a.zsh", "codex", "codex-x-2", { mode: "new", sessionId: "", prompt: "" });
    assert.deepEqual(loadSrc("shell-words").shellWords(bare[3]), ["exec", "/s/a.zsh", "codex", "codex-x-2", "new", ""]);
  });
  it("opens a Codex tab with the new start and the prompt", async () => {
    const p = new SessionAtlasPlugin();
    const states = [];
    p.agentScriptPath = () => path.join(SRC, "..", "scripts", "agent-resume-terminal.zsh");
    p.app = { vault: { configDir: "c", adapter: { getBasePath: () => TMP } },
              workspace: { getLeaf: () => ({ setViewState: async (st) => recordLaunch(p, states, st) }), revealLeaf() {} } };
    p.settings = { language: "en" };
    await p.openCommandInTerminal("cd '/Users/u/Code/p' && codex 'сделай отчёт'", "/Users/u/Code/p", "Probe");
    assert.equal(states[0].state.kind, "codex");
    assert.equal(states[0].state.cwd, "/Users/u/Code/p");
    assert.deepEqual(loadSrc("shell-words").shellWords(states[0].args[3]).slice(4), ["new", "", "сделай отчёт"]);
  });
  it("a tab that shows a background job tells the page its job; others do not", () => {
    const p = new SessionAtlasPlugin();
    p.tabGroupInfo = () => null;
    p.tabAgent = () => "claude";
    assert.deepEqual(p.tabInfo({ leaf: { view: { backgroundJob: "ab12cd34" } }, pid: 5, title: "t" }),
                     { ptyPid: 5, title: "t", background: "ab12cd34" });
    assert.deepEqual(p.tabInfo({ leaf: { view: { backgroundJob: null } }, pid: 6, title: "u" }), { ptyPid: 6, title: "u" });
  });
  it("only the catalog frame can request a verified terminal connection", async () => {
    const p = new SessionAtlasPlugin();
    const replies = [];
    const source = { postMessage: (...args) => replies.push(args) };
    const frame = { contentWindow: source, isConnected: true };
    p.app = { workspace: { getLeavesOfType: () => [{ view: { frame } }] } };
    const requests = [];
    p.checkTarget = async data => { requests.push(data); return { error: "wrong session" }; };
    const data = { source: "session-atlas", pageProtocol: PAGE_PROTOCOL, type: "open-card-terminal", request: "card",
      claudePid: 10, ptyPid: 9, sessionId: "expected session" };
    p.handleMessage({ origin: "http://localhost:8787", source, data });
    p.handleMessage({ origin: p.atlasOrigin(), source: {}, data });
    assert.deepEqual(requests, []);
    p.handleMessage({ origin: p.atlasOrigin(), source, data });
    await Promise.resolve();
    assert.deepEqual(requests, [data]);
    assert.deepEqual(replies, [[{ source: "session-atlas-host", type: "card-terminal", request: "card" }, p.atlasOrigin(), []]]);
  });
  it("the tabs reply tells the page which agents are on", async () => {
    const p = new SessionAtlasPlugin();
    p.terminalReport = async () => ({ tabs: [], health: { ok: true } });
    p.restorable = [{session_id:"restore-me",at:Date.now()}];
    p.app = {workspace:{getLeavesOfType:() => [
      {isDeferred:true, getViewState:() => ({state:{instance:"loading",kind:"codex"}})},
      {view:{pty:{exited:true}}, getViewState:() => ({state:{instance:"closed",kind:"codex"}})},
    ]}};
    const sent = [];
    const target = { postMessage: (msg, origin) => sent.push([msg, origin]) };
    p.settings = { agents: { codex: true } };
    await p.replyTabs(target);
    p.settings = { agents: { claude: true } };
    await p.replyTabs(target);
    assert.deepEqual(sent.map(([m]) => m.agents), [
      { claude: true, codex: true, opencode: false, antigravity: false }, { claude: true, codex: false, opencode: false, antigravity: false },
    ]);
    assert.deepEqual(sent[0][0].workspaceInstances,["loading","closed"]);
    assert.deepEqual(sent[0][0].restoreCandidates,["restore-me"]);
    assert.equal(sent[0][0].launchAttempts,1);
    assert.ok(sent.every(([m, origin]) => m.type === "tabs" && m.source === "session-atlas-host" && origin === p.atlasOrigin()));
  });
});

describe("Resume with: the converted session opens in the target agent's tab", () => {
  // Commands exactly as atlas/convert.py returns them (actions.resume_command, shlex.quote).
  const CODEX_ID = "01a10ad8-a38c-7395-aae0-0f2def2075ab";       // a UUID v7 the server made
  const CLAUDE_ID = "9ceb5b95-bc2e-42d9-be43-aaa4eba3fcd7";
  const CWD = "/Users/u/it's work";
  const Q = `'/Users/u/it'"'"'s work'`;
  const P = agents.parseLaunch;
  it("parsed as the target agent's ordinary resume", () => {
    assert.deepEqual(P(`cd ${Q} && codex resume ${CODEX_ID}`),
                     { agent: "codex", cwd: CWD, mode: "resume", sessionId: CODEX_ID, prompt: "" });
    assert.deepEqual(P(`cd ${Q} && claude --resume ${CLAUDE_ID}`),
                     { agent: "claude", cwd: CWD, mode: "resume", sessionId: CLAUDE_ID, prompt: "" });
  });
  it("keeps the registered UUID's spelling", () => {
    assert.equal(P(`cd /x && codex resume ${CODEX_ID.toUpperCase()}`).sessionId, CODEX_ID.toUpperCase());
  });
  for (const bad of [`cd /x && codex --resume ${CODEX_ID}`, `cd /x && claude resume ${CLAUDE_ID}`,
                     `cd /x && codex resume ${CODEX_ID}; id`]) {
    it(`rejects: ${bad}`, () => assert.equal(P(bad), null));
  }
  for (const [agent, command, id] of [["codex", `cd ${Q} && codex resume ${CODEX_ID}`, CODEX_ID],
                                      ["claude", `cd ${Q} && claude --resume ${CLAUDE_ID}`, CLAUDE_ID]]) {
    it(`opens a ${agent} tab through the tab script with the resume start`, async () => {
      const p = new SessionAtlasPlugin();
      const states = [];
      p.agentScriptPath = () => path.join(SRC, "..", "scripts", "agent-resume-terminal.zsh");
      p.app = { vault: { configDir: "c", adapter: { getBasePath: () => TMP } },
                workspace: { getLeaf: () => ({ setViewState: async (st) => recordLaunch(p, states, st) }), revealLeaf() {} } };
      p.settings = { language: "en", agents: { claude: true, codex: true } };
      await p.openCommandInTerminal(command, CWD, "Lighthouse lamp");
      assert.equal(states.length, 1);
      assert.equal(states[0].state.kind, agent);
      assert.equal(states[0].state.cwd, CWD);
      assert.equal(states[0].state.title, "Lighthouse lamp");
      const w = loadSrc("shell-words").shellWords(states[0].args[3]);
      assert.equal(w[2], agent);
      assert.deepEqual(w.slice(4), ["resume", id]);
    });
  }
});


// --- the close guard after a plugin reload ---

describe("close guard survives a plugin reload", () => {
  const GUARD_EVENTS = ["auxclick", "click", "mousedown", "pointerdown"];
  const guardedOn = (p, doc) => (p.domEvents || []).filter((e) => e.target === doc).map((e) => e.type).sort();

  it("the next plugin copy guards the same document again (disable/enable, hot reload)", () => {
    const doc = {};
    const before = new SessionAtlasPlugin();
    before.installCloseGuard(doc);
    // Unloading removed the first copy's listeners; the second copy must put its own.
    const after = new SessionAtlasPlugin();
    after.installCloseGuard(doc);
    assert.deepEqual(guardedOn(after, doc), GUARD_EVENTS);
  });
  it("one copy installs once per document", () => {
    const doc = {};
    const p = new SessionAtlasPlugin();
    p.installCloseGuard(doc);
    p.installCloseGuard(doc);
    assert.deepEqual(guardedOn(p, doc), GUARD_EVENTS);
  });
  it("popout windows already open at load are guarded too", () => {
    const popout = {};
    const p = new SessionAtlasPlugin();
    p.app = { workspace: { iterateAllLeaves: (fn) => [{ view: { containerEl: { ownerDocument: popout } } }, {}].forEach(fn) } };
    p.installCloseGuards();
    assert.deepEqual(guardedOn(p, popout), GUARD_EVENTS);
  });
  it("a tab opened after the guard was installed asks before closing", () => {
    const p = new SessionAtlasPlugin();
    const header = {};
    const later = [];
    p.settings = { language: "en" };
    p.pendingCloseConfirms = new WeakSet();
    p.app = { workspace: { iterateAllLeaves: (fn) => later.forEach(fn) } };
    p.installCloseGuard({});
    later.push({ tabHeaderEl: header, view: { getViewType: () => "session-atlas-terminal", getDisplayText: () => "New" },
                 getViewState: () => ({}), detach() { this.detached = true; } });
    const count = modals.length;
    const target = { closest: (sel) => (sel === ".workspace-tab-header-inner-close-button" ? { closest: () => header } : header) };
    const click = { target, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} };
    p.onCloseButton(click, true);
    assert.equal(modals.length, count + 1);
    modals[modals.length - 1].close();
    assert.ok(!later[0].detached);
  });
});

// --- copying from the agent terminal ---

describe("terminal copy", () => {
  before(() => { alone.settings.language = "en"; });   // menu titles below are the English ones
  const copy = loadSrc("term-copy");
  const key = (extra) => Object.assign({ type: "keydown", metaKey: true, key: "c", code: "KeyC" }, extra);

  it("⌘C copies, also on a Cyrillic layout; other keys do not", () => {
    assert.ok(copy.isCopyKey(key()));
    assert.ok(copy.isCopyKey(key({ key: "с" })), "Russian layout: the key is «с», its place is KeyC");
    assert.ok(copy.isCopyKey(key({ key: "C" })));
    assert.ok(!copy.isCopyKey(key({ metaKey: false })));
    assert.ok(!copy.isCopyKey(key({ type: "keyup" })));
    assert.ok(!copy.isCopyKey(key({ shiftKey: true })));
    assert.ok(!copy.isCopyKey(key({ ctrlKey: true })), "Ctrl+C belongs to the program");
    assert.ok(!copy.isCopyKey(key({ key: "v", code: "KeyV" })));
    assert.ok(!copy.isCopyKey(key({ key: "j", code: "KeyC" })), "a Latin layout goes by the letter");
  });

  // ⌘C or Edit → Copy while the keyboard is not in the terminal arrives as the page's "copy" event.
  it("a page-wide Copy takes the active agent tab's selection, never a text field's", () => {
    const leaf = {};
    const term = (sel) => ({ hasSelection: () => !!sel, getSelection: () => sel });
    const ev = (target) => ({ clipboardData: {}, target });
    const body = { tagName: "BODY", classList: { contains: () => false } };
    const helper = { tagName: "TEXTAREA", classList: { contains: (c) => c === "xterm-helper-textarea" } };
    const field = { tagName: "INPUT", classList: { contains: () => false } };
    const editable = { tagName: "DIV", isContentEditable: true, classList: { contains: () => false } };
    assert.ok(copy.copyTarget(ev(body), leaf, leaf, term("abc")));
    assert.ok(copy.copyTarget(ev(helper), leaf, leaf, term("abc")), "the terminal's own input field");
    assert.ok(!copy.copyTarget(ev(body), leaf, {}, term("abc")), "another tab is active");
    assert.ok(!copy.copyTarget(ev(body), leaf, leaf, term("")), "nothing selected: the page copies as usual");
    assert.ok(!copy.copyTarget(ev(field), leaf, leaf, term("abc")), "a text field copies its own text");
    assert.ok(!copy.copyTarget(ev(editable), leaf, leaf, term("abc")), "a note being edited copies its own text");
    assert.ok(!copy.copyTarget({ target: body }, leaf, leaf, term("abc")), "no clipboard data to fill");
  });

  // xterm inside Obsidian believes it runs in Node (process.title), not on macOS, so its own ⌥ rule is off.
  it("⌥ or Shift held selects although the program holds the mouse; ⌥ does not make a block", () => {
    const service = { shouldForceSelection: (e) => !!e.shiftKey && false, shouldColumnSelect: (e) => !!e.altKey };
    const term = { _core: { _selectionService: service } };
    assert.equal(copy.selectWithModifier(term), true);
    assert.equal(service.shouldForceSelection({ altKey: true }), true);
    assert.equal(service.shouldForceSelection({ shiftKey: true }), true);
    assert.equal(service.shouldForceSelection({}), false);
    assert.equal(service.shouldColumnSelect({ altKey: true }), false);
    assert.equal(copy.selectWithModifier({}), false, "no hook: reported, not thrown");
  });

  it("copying writes the selection to the clipboard; nothing selected, nothing written", async () => {
    const written = [];
    const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { configurable: true,
      value: { clipboard: { writeText: async (t) => { written.push(t); } } } });
    try {
      assert.equal(copy.copySelection({ hasSelection: () => true, getSelection: () => "picked text" }), true);
      assert.equal(copy.copySelection({ hasSelection: () => false, getSelection: () => "" }), false);
      await settle(10);
    } finally {
      if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
      else delete globalThis.navigator;
    }
    assert.deepEqual(written, ["picked text"]);
  });

  it("the async clipboard refused: the hidden field and copy command take over", async () => {
    const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { configurable: true,
      value: { clipboard: { writeText: async () => { throw new Error("denied"); } } } });
    const area = { removed: false, select() {}, remove() { this.removed = true; } };
    const commands = [];
    const doc = { createElement: () => area, body: { appendChild() {} },
                  execCommand: (c) => { commands.push([c, area.value]); return true; } };
    try {
      assert.equal(await copy.writeClipboard("fallback text", doc), true);
    } finally {
      if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
      else delete globalThis.navigator;
    }
    assert.deepEqual(commands, [["copy", "fallback text"]]);
    assert.ok(area.removed);
  });

  it("the right-click menu: Copy only with a selection, Paste always", () => {
    const tv = new AgentTerminalView({}, alone);
    let prevented = false;
    const event = { preventDefault: () => { prevented = true; } };
    const menu = tv.showMenu(event, { hasSelection: () => false });
    assert.ok(prevented, "the native menu is replaced");
    assert.deepEqual(menu.items.map((i) => [i.title, i.disabled]), [["Copy", true], ["Paste", false]]);
    assert.equal(menu.shownAt, event);
    const withSelection = tv.showMenu(event, { hasSelection: () => true });
    assert.equal(withSelection.items[0].disabled, false);
  });

  it("right-click over a path: Open, Show in Finder and Copy path come first", async () => {
    const opened = [];
    const plugin = Object.assign(Object.create(alone), { openLocalPath: async (p, o) => { opened.push([p, o.reveal]); } });
    const tv = new AgentTerminalView({}, plugin);
    tv.hoveredPath = "/Users/alex/Code/app/README.md";
    const menu = tv.showMenu({ preventDefault() {} }, { hasSelection: () => false });
    assert.deepEqual(menu.items.map((i) => i.title), ["Open", "Show in Finder", "Copy path", "---", "Copy", "Paste"]);
    menu.items[0].click();
    menu.items[1].click();
    await settle();
    assert.deepEqual(opened, [["/Users/alex/Code/app/README.md", false], ["/Users/alex/Code/app/README.md", true]]);
    tv.hoveredPath = null;
    assert.deepEqual(tv.showMenu({ preventDefault() {} }, { hasSelection: () => false }).items.map((i) => i.title), ["Copy", "Paste"]);
  });

  it("looks up captions only in the verified session and drops a reply after a rebind", async () => {
    const registryFile = path.join(TMP, "links.tsv");
    const id = "019a1026-ef90-7e02-8a9d-3472664a8e96";
    const bind = sid => fs.writeFileSync(registryFile, ["codex", "codex-tab", sid, TMP, 1, "attempt", "verified", 1].join("\t"));
    let resolve, calls = 0;
    const plugin = Object.assign(Object.create(alone), { registryFile, fetchAtlasJson: async url => {
      calls++;
      assert.equal(new URL(url, "http://localhost").searchParams.get("session_id"), id);
      return new Promise(r => { resolve = r; });
    } });
    const tv = new AgentTerminalView({}, plugin);
    tv.state = { kind: "codex", instance: "codex-tab" };
    tv.pty = { atlasLaunch: { attempt: "attempt", startedAt: 0, provisional: id } };
    assert.equal(await tv.linkLabels(), null);
    assert.equal(calls, 0);
    bind(id);
    const first = tv.linkLabels(), second = tv.linkLabels();
    assert.equal(calls, 1);
    bind(id.slice(0, -1) + "7");
    resolve({ session_id: id, turns: [{ reply: "[Note](wrong.md)" }] });
    assert.deepEqual(await Promise.all([first, second]), [null, null]);
  });

  it("a link the program marks: a file opens here, a web page in the browser, a missing file says so", async () => {
    const opened = [];
    const plugin = Object.assign(Object.create(alone), { openLocalPath: async (p, o) => { opened.push([p, o.reveal]); } });
    const tv = new AgentTerminalView({}, plugin);
    tv.state = { cwd: os.tmpdir() };
    const realOpen = window.open;
    const browser = [];
    window.open = (u) => browser.push(u);
    const before = noticeObjects.length;
    try {
      tv.openLink({ metaKey: false }, `vscode://file${TEST_DATA}:12`);
      tv.openLink({ metaKey: true }, `file://${encodeURI(TEST_DATA)}`);
      tv.openLink({}, "https://example.com/a");
      tv.openLink({ shiftKey: true }, "https://example.com/selection");
      tv.openLink({}, "javascript:alert(1)");
      tv.openLink({}, "obsidian://new?name=oops");
      tv.openLink({}, "file:///no/such/file.md");
    } finally {
      window.open = realOpen;
    }
    await settle();
    assert.deepEqual(opened, [[TEST_DATA, false], [TEST_DATA, true]]);
    assert.deepEqual(browser, ["https://example.com/a"]);
    assert.equal(noticeObjects.length - before, 1, "one notice for the missing file");
  });
});

// --- processes held when the plugin is turned off and on ---

describe("tabs closed with the plugin: the agents are offered back", () => {
  const held = loadSrc("held");
  const reg = () => getGlobal("window").__sessionAtlasPtys || new Map();
  const fakePty = (pid) => ({ pid, killed: false, exited: false, kill() { this.killed = true; },
                              onData() {}, onExit() {} });
  const agentLeaf = (instance) => ({ getViewState: () => ({ type: "session-atlas-terminal", state: { instance } }) });
  let layout = [];
  const opened = [];
  const hp = new SessionAtlasPlugin();
  hp.settings = { language: "en", openSessions: [] };
  hp.app = { workspace: {
    iterateAllLeaves: (fn) => layout.forEach(fn),
    getLeavesOfType: () => [],
    getLeaf: () => ({ setViewState: async (st) => { opened.push(st); } }),
    revealLeaf() {}, setActiveLeaf() {},
  } };
  const delays = [];
  const timers = new Map();
  let nextTimer = 0;
  const win = getGlobal("window");
  const realSetTimeout = win.setTimeout;
  const realClearTimeout = win.clearTimeout;
  before(() => {
    win.setTimeout = (fn, ms) => {
      delays.push(ms);
      timers.set(++nextTimer, fn);
      return nextTimer;
    };
    win.clearTimeout = (id) => { timers.delete(id); };
  });
  after(() => {
    win.setTimeout = realSetTimeout;
    win.clearTimeout = realClearTimeout;
    for (const key of ["claude-h1", "claude-h2", "claude-h3", "claude-h4"]) reg().delete(key);
  });

  describe("reclaim timer", () => {
    const key = "claude-reclaim";

    function hold(t, doc) {
      const previousDocument = getGlobal("document");
      setGlobal("document", doc);
      t.after(() => {
        setGlobal("document", previousDocument);
        reg().delete(key);
        timers.clear();
        delays.length = 0;
      });
      const pty = fakePty(7107);
      held.holdForReclaim(key, pty, { instance: key });
      assert.deepEqual(delays, [held.RECLAIM_MS]);
      return pty;
    }

    function fireTimer() {
      assert.equal(timers.size, 1);
      const [id, fn] = timers.entries().next().value;
      timers.delete(id);
      fn();
    }

    it("ends an unclaimed process on the first fire when there is no document", (t) => {
      const pty = hold(t, undefined);
      fireTimer();
      assert.equal(pty.killed, true);
      assert.deepEqual(delays, [held.RECLAIM_MS]);
    });

    it("re-arms while hidden and ends the process on the next fire once visible", (t) => {
      const doc = { hidden: true };
      const pty = hold(t, doc);
      fireTimer();
      assert.equal(pty.killed, false);
      assert.deepEqual(delays, [held.RECLAIM_MS, held.RECLAIM_MS]);
      doc.hidden = false;
      fireTimer();
      assert.equal(pty.killed, true);
    });

    it("ends the process while still hidden when the original hold reaches the cap", (t) => {
      const start = held.OFFER_HOLD_MS * 2;
      let now = start;
      t.mock.method(Date, "now", () => now);
      const pty = hold(t, { hidden: true });
      now += held.RECLAIM_MS;
      fireTimer();
      assert.equal(pty.killed, false);
      now = start + held.OFFER_HOLD_MS;
      fireTimer();
      assert.equal(pty.killed, true);
      assert.equal(timers.size, 0);
    });

    it("keeps a process in the layout by cancelling the re-armed timer", (t) => {
      const pty = hold(t, { hidden: true });
      fireTimer();
      const workspace = { iterateAllLeaves: (fn) => fn(agentLeaf(key)) };
      assert.deepEqual(held.keepHeldTabs(workspace), [key]);
      assert.equal(timers.size, 0);
      assert.equal(pty.killed, false);
    });
  });

  it("a tab closed by the unload holds its process for the reclaim time", () => {
    const pty = fakePty(7101);
    held.holdForReclaim("claude-h1", pty, { kind: "claude", instance: "claude-h1", title: "Fix the build", command: "x" });
    assert.equal(delays.pop(), held.RECLAIM_MS);
    assert.equal(reg().get("claude-h1").held, true);
    assert.equal(pty.killed, false);
  });
  it("no tab in the layout: offered and held for the answer, not the two minutes", () => {
    const tabs = hp.heldTabs();
    assert.deepEqual(tabs.map((t) => [t.ptyPid, t.title, t.agent]), [[7101, "Fix the build", "claude"]]);
    assert.equal(delays.pop(), held.OFFER_HOLD_MS);
    hp.heldTabs();
    assert.equal(delays.length, 0, "an open offer is not restarted on every poll");
  });
  // Updating from a version before 2.2 (or toggling it): its unload left {pty, timer} entries only.
  it("an entry left by an older version is offered too, as its kind, and held past its old timer", () => {
    const old = { pty: fakePty(7105), timer: 12345 };
    reg().set("codex-h5", old);
    reg().set("pty-h6", { pty: fakePty(7106), timer: null });          // attached to a live tab: not held
    const tabs = hp.heldTabs().filter((t) => [7105, 7106].includes(t.ptyPid));
    assert.deepEqual(tabs.map((t) => [t.ptyPid, t.title, t.agent]), [[7105, "Codex", "codex"]]);
    assert.equal(old.held, true);
    assert.deepEqual(old.state, { kind: "codex", instance: "codex-h5", title: "Codex" });
    assert.ok(delays.includes(held.OFFER_HOLD_MS));
    delays.length = 0;
    reg().delete("codex-h5");
    reg().delete("pty-h6");
  });
  it("a held process whose tab is still in the layout (quiet reload) is not offered", () => {
    held.holdForReclaim("claude-h2", fakePty(7102), { kind: "claude", instance: "claude-h2", title: "Background" });
    delays.length = 0;
    layout = [agentLeaf("claude-h2")];
    assert.deepEqual(held.keepHeldTabs(hp.app.workspace), ["claude-h2"]);
    assert.deepEqual(hp.heldTabs().map((t) => t.ptyPid), [7101]);
    layout = [];
  });
  it("the page gets the held tabs with the terminal tabs", async () => {
    const out = [];
    hp.terminalReport = async () => ({ tabs: [], health: { ok: true, reason: null } });
    await hp.replyTabs({ postMessage: (m) => out.push(m) });
    assert.deepEqual(out[0].held.map((h) => h.ptyPid).sort(), [7101, 7102]);
  });
  it("a notice offers them once, not on every poll", () => {
    noticeObjects.length = 0;
    hp.heldNoticed = new Set();
    hp.offerHeldTabs();
    hp.offerHeldTabs();
    assert.equal(noticeObjects.length, 1);
    assert.match(noticeObjects[0].msg, /tabs: 2/);
  });
  it("a held session counts as open: an Obsidian restart offers it back", async () => {
    hp.terminalTabs = async () => [];
    await hp.trackOpenSessions([{ agent: "claude", session_id: "s-held", title: "Fix the build", ancestors: [9, 7101] },
                                { agent: "claude", session_id: "s-elsewhere", title: "iTerm", ancestors: [9] }]);
    assert.deepEqual(hp.settings.openSessions.map((x) => x.session_id), ["s-held"]);
  });
  it("Go to on its card opens a tab on the same process", async () => {
    opened.length = 0;
    await hp.actOnTab("focus-tab", 7101, "Fix the build");
    assert.equal(opened.length, 1);
    assert.equal(opened[0].type, "session-atlas-terminal");
    assert.equal(opened[0].state.instance, "claude-h1");
    assert.equal(opened[0].state.command, "x");
    assert.equal(reg().get("claude-h1").pty.killed, false);
  });
  it("the banner's Bring back: only held pids from the catalog", async () => {
    opened.length = 0;
    const reattach = (origin, ptyPids) => hp.handleMessage({ origin, source: frame,
      data: { source: "session-atlas", pageProtocol: PAGE_PROTOCOL, type: "reattach-held", ptyPids } });
    reattach(EVIL, [7102]);
    reattach(good.origin, ["7102", 1]);
    await settle(20);
    assert.equal(opened.length, 0);
    reattach(good.origin, [7102, 4242]);
    await settle(20);
    assert.deepEqual(opened.map((o) => o.state.instance), ["claude-h2"]);
  });
  it("End: the held process ends; an attached one is not touched", () => {
    const attached = fakePty(7104);
    reg().set("claude-h4", { pty: attached, timer: null, held: false });
    const pty = fakePty(7103);
    held.holdForReclaim("claude-h3", pty, { kind: "codex", instance: "claude-h3", title: "Codex" });
    assert.equal(hp.releaseHeldTabs([7103, 7104]), 1);
    assert.equal(held.releaseHeld("claude-h4"), false, "a process in a tab is the tab's to end");
    assert.equal(pty.killed, true);
    assert.equal(attached.killed, false);
    assert.ok(!reg().has("claude-h3"));
  });
  it("a held process that exited by itself is forgotten", () => {
    reg().get("claude-h1").pty.exited = true;
    assert.ok(!hp.heldTabs().some((t) => t.ptyPid === 7101));
    assert.ok(!reg().has("claude-h1"));
  });
});

it("Claude Code and Codex resume refuse shell fallback after a failed managed launch", async () => {
  const plugin = new SessionAtlasPlugin();
  const opened = [];
  plugin.settings = { language: "en" };
  plugin.openAgent = async () => false;
  plugin.app = { workspace: {
    getLeaf: () => ({ setViewState: async state => opened.push(state.state) }),
    revealLeaf() {},
  } };
  const id = "6e4043ad-81c1-49a2-87f4-47c469933cf3";
  for (const command of [`cd /tmp && claude --resume ${id}`, `cd /tmp && codex resume ${id}`]) {
    await plugin.openCommandInTerminal(command, "/tmp", "Retry");
  }
  assert.deepEqual(opened, []);
});

for (const shellRemains of [false, true]) it(
  `an exited OpenCode launch is retried with the expected ID (shell remains: ${shellRemains})`, async () => {
  const plugin = new SessionAtlasPlugin();
  const sid = "ses_" + "f".repeat(26);
  const instance = "opencode-exited";
  const root = fs.mkdtempSync(path.join(TMP, "open-code-retry-"));
  const dir = path.join(root, "opencode-tabs");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, instance + ".json"),
    JSON.stringify({ nonce: "a".repeat(32), pid: process.pid, current: sid, last: sid }));
  const attempt = "b".repeat(32);
  if (shellRemains) fs.writeFileSync(path.join(dir, instance + ".exited"), attempt);
  const leaf = { view: { pty: { exited: !shellRemains, openCodeAttempt: attempt } },
    getViewState: () => ({ type: "session-atlas-terminal", state: { kind: "opencode", instance, seedId: sid } }) };
  plugin.dataDirOverride = root;
  plugin.registryFile = path.join(root, "registry");
  plugin.settings = { language: "en" };
  const opened = [];
  plugin.openAgent = async (kind, opts) => { opened.push([kind, opts.seed.sessionId]); return false; };
  let revealed = false;
  plugin.app = { workspace: { iterateAllLeaves: fn => fn(leaf), revealLeaf: () => { revealed = true; } } };
  assert.equal(await plugin.openCommandInTerminal(`cd /tmp && opencode /tmp --session ${sid}`, "/tmp", "Copy"), false);
  assert.deepEqual(opened, [["opencode", sid]]);
  assert.equal(revealed, false);
});

it("OpenCode resume only acknowledges a fresh route for the requested session", async () => {
  const plugin = new SessionAtlasPlugin();
  const sid = "ses_" + "a".repeat(26);
  const instance = "opencode-await";
  const nonce = "b".repeat(32);
  const root = fs.mkdtempSync(path.join(TMP, "open-code-confirm-"));
  const dir = path.join(root, "opencode-tabs");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, instance + ".json"),
    JSON.stringify({ nonce, pid: process.pid, current: sid, last: sid }));
  const route = path.join(dir, instance + "." + nonce + ".route");
  const leaf = { view: { pty: { exited: false } },
    getViewState: () => ({ type: "session-atlas-terminal", state: { kind: "opencode", instance, seedId: sid } }) };
  plugin.dataDirOverride = root;
  plugin.settings = { language: "en" };
  plugin.registryFile = path.join(root, "registry");
  plugin.app = { workspace: { iterateAllLeaves: fn => fn(leaf), revealLeaf() {} } };
  const write = (current, at) => fs.writeFileSync(route,
    JSON.stringify({ nonce, pid: process.pid, current, route: "session", at }));
  write(sid, Date.now() - 9000);
  let acknowledged = false;
  const launched = plugin.openCommandInTerminal(`cd /tmp && opencode /tmp --session ${sid}`, "/tmp", "Copy")
    .then(ok => { acknowledged = true; return ok; });
  await delay(50);
  assert.equal(acknowledged, false);
  write("ses_" + "z".repeat(26), Date.now());
  await delay(150);
  assert.equal(acknowledged, false);
  write(sid, Date.now());
  assert.equal(await launched, true);
});

it("OpenCode Move and Resume share a launch across plugin reload and can retry a failure", async () => {
  const plugin = new SessionAtlasPlugin();
  const sid = "ses_" + "b".repeat(26);
  const command = `cd /tmp && opencode /tmp --session ${sid}`;
  const launches = [];
  const workspace = {};
  const reloaded = new SessionAtlasPlugin();
  for (const instance of [plugin, reloaded]) {
    instance.app = { workspace };
    instance.openAgent = (_agent, options) => new Promise(resolve => launches.push([options.label, resolve]));
  }
  for (const succeeded of [false, true]) {
    const move = plugin.openCommandInTerminal(command, "/tmp", "Move");
    await Promise.resolve();
    const resume = reloaded.openCommandInTerminal(command, "/tmp", "Resume");
    await Promise.resolve();
    assert.deepEqual(launches.map(([label]) => label), ["Move"]);
    launches.pop()[1](succeeded);
    assert.deepEqual(await Promise.all([move, resume]), [succeeded, succeeded]);
  }
});

it("launch attempts join across frames and an unknown check never opens a terminal", async () => {
  const p = new SessionAtlasPlugin();
  const replies = [];
  let opens = 0;
  let complete;
  p.openCommandInTerminal = (_command, _cwd, _title, onOpened) => {
    opens++;
    return new Promise(resolve => { complete = () => { onOpened("same-instance"); resolve(true); }; });
  };
  const send = (type, launchRequest, attempt) => p.handleMessage({
    ...good, source:{postMessage:reply => replies.push(reply)}, data:{...good.data,type,launchRequest,attempt},
  });
  send("resume","first","attempt");
  send("resume","second","attempt");
  send("check-launch","check","attempt");
  send("check-launch","lost","unknown");
  await Promise.resolve();
  assert.equal(opens,1);
  complete();
  await settle(10);
  assert.equal(replies.find(row => row.request === "lost").unknown,true);
  assert.deepEqual(replies.filter(row => row.ok).map(row => row.instance),["same-instance","same-instance","same-instance"]);
});


it("a stale source stays silent while the healthy source notifies and marks unread", async () => {
  const p = new SessionAtlasPlugin();
  p.settings = { notify: true };
  p.offerHeldTabs = () => {};
  p.setWaitingCount = () => {};
  p.terminalTabs = async () => [];
  p.activeLeaf = () => null;
  p.trackOpenSessions = async () => {};
  p.unread = new Set();
  p.seenAt = new Map();
  const notified = [];
  p.notifyWaiting = async card => notified.push(card.session_id);
  const old = { session_id: "old", agent: "claude", status: "busy" };
  const working = { session_id: "healthy", agent: "codex", status: "busy" };
  p.fetchActive = async () => ({ sessions: [old, working] });
  await p.pollActive();
  p.lastStop.set("old", Date.parse("2026-09-11T00:00:00Z"));
  p.fetchActive = async () => ({ sessions: [{ ...old, stale: true, status: "waiting",
    status_at: "2026-09-11T00:01:00Z" }, { ...working, status: "waiting" }] });
  await p.pollActive();
  assert.deepEqual(notified, ["healthy"]);
  assert.deepEqual(p.unreadIds(), ["healthy"]);
  assert.equal(p.lastActivity.get("old"), "busy");
});

it("a failed first poll after a server restart preserves activity and unread history", async () => {
  const p = new SessionAtlasPlugin();
  p.settings = { notify: true };
  p.offerHeldTabs = () => {};
  p.setWaitingCount = count => { p.waitingCount = count; };
  p.terminalTabs = async () => [];
  p.activeLeaf = () => null;
  p.trackOpenSessions = async () => {};
  p.unread = new Set();
  p.seenAt = new Map();
  const notified = [];
  p.notifyWaiting = async card => notified.push(card.session_id);
  const old = { session_id: "old", agent: "claude", status: "idle", last_message_at: "2026-09-11T00:00:00Z" };
  const working = { session_id: "working", agent: "claude", status: "busy" };
  const healthy = { session_id: "healthy", agent: "codex", status: "idle" };
  p.fetchActive = async () => ({ sessions: [old, working, healthy] });
  await p.pollActive();
  p.unread.add("old");
  p.unread.add("healthy");
  p.fetchActive = async () => ({ sessions: [], poll_health: { claude: false, codex: true } });
  await p.pollActive();
  assert.deepEqual(p.unreadIds(), ["old"]);
  assert.equal(p.lastStop.get("old"), Date.parse(old.last_message_at));
  assert.equal(p.lastActivity.get("working"), "busy");
  assert.equal(p.waitingCount, 0);
  assert.deepEqual(notified, []);
  const recovered = { ...old, last_message_at: "2026-09-11T00:03:00Z" };
  p.fetchActive = async () => ({ sessions: [recovered, { ...working, status: "waiting" }] });
  await p.pollActive();
  assert.deepEqual(p.unreadIds(), ["old", "working"]);
  assert.deepEqual(notified, ["working"]);
});

it("stale cards do not count in the waiting badge", async () => {
  const p = new SessionAtlasPlugin();
  p.offerHeldTabs = () => {};
  p.setWaitingCount = count => { p.waitingCount = count; };
  p.trackOpenSessions = async () => {};
  p.fetchActive = async () => ({ sessions: [
    { session_id: "stale", agent: "claude", status: "waiting", stale: true },
    { session_id: "fresh", agent: "claude", status: "waiting" },
  ] });
  await p.pollActive();
  assert.equal(p.waitingCount, 1);
});

it("the plugin does not overlay stale cards with tab screen state", async () => {
  const p = new SessionAtlasPlugin();
  const leaf = {};
  p.tabForSession = async () => ({ leaf });
  p.screenLines = () => cx.exec;
  const card = { session_id: CODEX_ID, agent: "codex", status: "busy" };
  const stale = { ...card, stale: true };
  const [unobserved, observed] = await p.withTabScreens([stale, card]);
  assert.equal(unobserved, stale);
  assert.equal(observed.status, "waiting");
});

const FIXTURE_CLAUDE_ID = "6e4043ad-81c1-49a2-87f4-47c469933cf3";

it("restore never saves a stale card as a newly open tab", async () => {
  const p = new SessionAtlasPlugin();
  p.settings = { openSessions: [] };
  p.tabForSession = async () => ({ leaf: {} });
  p.saveData = async () => {};
  const old = { session_id: FIXTURE_CLAUDE_ID, agent: "claude", title: "stale", stale: true };
  const fresh = { session_id: CODEX_ID, agent: "codex", title: "healthy" };
  await p.trackOpenSessions([old, fresh], Date.now(), { claude: false, codex: true });
  assert.deepEqual(p.settings.openSessions.map(row => row.session_id), [CODEX_ID]);
});

it("restore keeps candidates of a failed source even when their stale cards appear", async () => {
  const p = new SessionAtlasPlugin();
  const now = Date.now();
  const claude = { session_id: FIXTURE_CLAUDE_ID, agent: "claude", at: now };
  const codex = { session_id: CODEX_ID, agent: "codex", at: now };
  p.settings = { openSessions: [] };
  p.restorable = [claude, codex];
  p.restorePending = new Set([codex]);
  p.fetchAtlasJson = async () => assert.fail("a failed source has no fresh restore evidence");
  await p.trackOpenSessions([{ ...claude, stale: true }, { ...codex, stale: true }], now,
    { claude: false, codex: false });
  assert.deepEqual(p.restorable, [claude, codex]);
  assert.deepEqual([...p.restorePending], [codex]);
});

it("restore preserves saved tabs across an empty failed poll", async () => {
  const p = new SessionAtlasPlugin();
  const now = Date.now();
  const claude = { session_id: FIXTURE_CLAUDE_ID, agent: "claude", at: now };
  const codex = { session_id: CODEX_ID, agent: "codex", at: now };
  p.settings = { openSessions: [claude, codex] };
  p.saveData = async () => {};
  await p.trackOpenSessions([], now, { claude: false, codex: true });
  assert.deepEqual(p.settings.openSessions.map(row => row.session_id), [FIXTURE_CLAUDE_ID]);
  await p.trackOpenSessions([], now, { claude: true, codex: true });
  assert.deepEqual(p.settings.openSessions, []);
});

it("reading an OpenCode target keeps the generic screen dialog fallback", async () => {
  const p = new SessionAtlasPlugin();
  p.checkTarget = async () => ({ tab: { leaf: {} }, state: { agent: "opencode", status: "waiting" } });
  p.screenLines = () => readJson("dialog_screens.json").bash;
  let received;
  p.answerPage = (_target, reply) => { received = reply; };
  await p.readDialog({}, { sessionId: "ses_" + "a".repeat(26), ptyPid: 42 });
  assert.equal(received.dialog.agent, "opencode");
  assert.equal(received.dialog.kind, "permission");
  assert.equal(received.dialog.answerable, true);
});
