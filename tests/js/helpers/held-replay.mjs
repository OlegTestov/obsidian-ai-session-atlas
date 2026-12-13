import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import path from "node:path";
import xterm from "@xterm/xterm";
import { loadSrc, ROOT } from "./load-src.mjs";

// Real parser and serializer. Hold writes until flush so a resize or another unload can
// intervene between term.write and the moment xterm actually interprets the cursor positions.
class Terminal extends xterm.Terminal {
  queue = [];
  parsed = [];
  get element() { return this.box; }
  open(box) { this.box = box; }
  focus() {}
  write(text, done) { this.queue.push({ text, done }); }
  async flush() {
    while (this.queue.length) {
      const { text, done } = this.queue.shift();
      if (text) this.parsed.push([text, this.cols, this.rows]);
      await new Promise(resolve => super.write(text, () => { done?.(); resolve(); }));
    }
  }
}

class FitAddon {
  activate(term) { this.term = term; }
  dispose() {}
  proposeDimensions() {
    if (this.term.box.cellless) return undefined; // the real addon cannot measure cells yet
    return this.term.box.styled ? this.term.box.size : { cols: 154, rows: 24 };
  }
  fit() {
    const dims = this.proposeDimensions();
    if (!dims) return;
    const { cols, rows } = dims;
    this.term.box.fits.push([cols, rows]);
    if (cols !== this.term.cols || rows !== this.term.rows) this.term.resize(cols, rows);
  }
}

const load = Module._load;
Module._load = (id, ...args) => {
  if (id === "obsidian") return { ItemView: class { constructor(leaf) { this.leaf = leaf; } }, Notice: class {}, addIcon() {} };
  if (id === "electron") return {};
  if (id === "@xterm/xterm") return { Terminal };
  if (id === "@xterm/addon-fit") return { FitAddon };
  return load(id, ...args);
};
const { holdForReclaim, registry } = loadSrc("held");
const { AgentTerminalView } = loadSrc("term-view");
Module._load = load;

const state = { kind: "shell", instance: "shell-replay", title: "Terminal" };
const size = { cols: 158, rows: 56 };
const status = "\x1b[52;1H\x1b[2KSTATUS-ROW";
const noop = () => {};

function fixture(t) {
  const timers = new Map();
  let now = 0, id = 0;
  // Only advance renderer deadlines. The real xterm parser still signals completion itself.
  function advance(ms) {
    const end = now + ms;
    while (timers.size) {
      const [key, { at, fn }] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (at > end) break;
      timers.delete(key);
      now = at;
      fn();
    }
    now = end;
  }
  class Observer {
    constructor(fn) { this.fn = fn; }
    observe(target) { this.target = target; target.notify = this.fn; }
    disconnect() { if (this.target) delete this.target.notify; }
  }
  const css = fs.readFileSync(path.join(ROOT, "obsidian-plugin/styles.css"), "utf8")
    .match(/\.session-atlas-terminal-box\s*\{([^}]+)\}/)[1];
  const getComputedStyle = box => ({ getPropertyValue: name =>
    box.styled ? css.match(new RegExp(name + ":\\s*([^;]+);"))?.[1] || "" : "" });
  const window = { __sessionAtlasPtys: new Map(), requestAnimationFrame: () => 1, cancelAnimationFrame: noop,
    getComputedStyle, setTimeout(fn, ms) { timers.set(++id, { fn, at: now + ms }); return id; },
    clearTimeout(key) { timers.delete(key); } };
  const doc = { defaultView: window, body: {}, head: {} };
  const globals = { window, document: doc, getComputedStyle, MutationObserver: Observer, ResizeObserver: Observer };
  const old = Object.fromEntries(Object.keys(globals).map(key => [key, globalThis[key]]));
  Object.assign(globalThis, globals);
  t.after(() => Object.assign(globalThis, old));
  const box = Object.assign(new EventTarget(), { ownerDocument: doc, size, fits: [], clientWidth: 1132, clientHeight: 336 });
  const resizes = [];
  const pty = { pid: 7, exited: false, agentHome: "/fixture", raw: status, recent() { return this.raw; },
    onData(fn) { this.sink = fn; }, onExit(fn) { this.exit = fn; }, emit(text) { this.raw += text; this.sink?.(text); },
    resize: (c, r) => resizes.push([c, r]), kill: () => assert.fail("killed"), write: noop };
  const plugin = { _loaded: true, t: key => key, app: { workspace: { on: noop } } };
  function view() {
    return Object.assign(new AgentTerminalView({}, plugin), { app: plugin.app, box, containerEl: {},
      contentEl: { createDiv({ text }) { assert.fail(text); } }, registerEvent: noop, registerDomEvent: noop });
  }
  async function attach() {
    plugin._loaded = true;
    const next = view();
    await next.setState(state);
    assert.equal(next.pty, pty);
    return next;
  }
  function style() { box.styled = true; doc.head.notify?.(); }
  function resize() { box.notify(); advance(80); }
  function legacy() { registry().set(state.instance, { pty, state, timer: 1, held: true }); }
  function hold() { holdForReclaim(state.instance, pty, state, { ...size, text: "SNAPSHOT" }); }
  return { pty, plugin, box, resizes, view, attach, style, resize, legacy, hold, advance };
}

export { fixture, size, state, status, Terminal };
