// The session's name goes to the clipboard from its tab (copy-name.js), as another agent has to write it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import { ROOT, loadSrc } from "./helpers/load-src.mjs";
import fs from "node:fs";
import path from "node:path";

const realLoad = Module._load;
const notices = [];
class Notice { constructor(text) { notices.push(text); } }
class ItemView {
  constructor(leaf) { this.leaf = leaf; }
  onPaneMenu(menu) { menu.native = true; }
}
Module._load = (r, p, i) => (r === "obsidian"
  ? { ItemView, Menu: class {}, Notice, setIcon(el, icon) { el.icon = icon; } } : realLoad(r, p, i));
const { sessionName, addCopyNameButton, addCopyNameItem } = loadSrc("copy-name");
const { AgentTerminalView } = loadSrc("term-view");
Module._load = realLoad;

const copied = [];
Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout: () => 0, clearTimeout() {} } });
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async (text) => { copied.push(text); } } } });
const plugin = { t: (key, vars) => (vars ? `${key}:${vars.name}` : key), addGroupItems() {}, addBackgroundItems() {} };

function tab(kind, title) {
  const view = new AgentTerminalView({ updateHeader() {} }, plugin);
  view.state = { kind, title };
  const placed = [];
  const ownerDocument = { createElement: () => ({
    on: {}, attrs: {},
    setAttribute(name, value) { this.attrs[name] = value; },
    addEventListener(type, fn) { this.on[type] = fn; },
  }) };
  view.contentEl = { ownerDocument };
  view.titleEl = { ownerDocument, setText(text) { this.text = text; }, insertAdjacentElement(where, el) { placed.push([where, el]); } };
  return { view, placed };
}
function menu() {
  const items = [];
  return { items, addItem(fill) {
    const item = {};
    for (const [method, key] of [["setSection", "section"], ["setTitle", "title"], ["setIcon", "icon"], ["onClick", "click"]]) {
      item[method] = (value) => { item[key] = value; return item; };
    }
    fill(item);
    items.push(item);
  } };
}

describe("copying the session's name", () => {
  it("leaves out the status mark, and nothing else", () => {
    for (const mark of ["✳", "◐", "◓", "◑", "◒", "⠋", "⣿"]) assert.equal(sessionName(`${mark} Obsidian Atlas (5)`), "Obsidian Atlas (5)");
    assert.equal(sessionName("OC | Discount rules"), "OC | Discount rules");
    assert.equal(sessionName("  ◐left  "), "◐left");
    assert.equal(sessionName(undefined), "");
  });
  it("knows the same marks as the mail that looks the name up", () => {
    const source = fs.readFileSync(path.join(ROOT, "atlas", "agent_mail.py"), "utf8").match(/TITLE_STATUS = re\.compile\(r"(.+)"\)/)[1];
    const own = fs.readFileSync(path.join(ROOT, "obsidian-plugin", "src", "copy-name.js"), "utf8").match(/STATUS_MARK = \/(.+)\/;/)[1];
    assert.equal(own, source);
  });
  it("puts one icon after the title; a click copies the current name and shows a check mark", async () => {
    const { view, placed } = tab("claude", "◐ First name");
    view.refreshTitle();
    view.setLiveTitle("✳ Second name");
    assert.equal(placed.length, 1);
    const [where, button] = placed[0];
    assert.equal(where, "afterend");
    assert.equal(button.icon, "copy");
    assert.equal(button.attrs["aria-label"], "terminal.copyName");
    await button.on.click();
    assert.equal(copied.at(-1), "Second name");
    assert.equal(button.icon, "check");
    let prevented = false;
    button.on.keydown({ key: "Tab", preventDefault() { prevented = true; } });
    assert.equal(prevented, false);
    button.on.keydown({ key: "Enter", preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
  });
  it("adds one menu item, however many calls fill the menu", async () => {
    const { view } = tab("codex", "⠙ Fix login");
    const m = menu();
    view.onTabMenu(m);
    view.onPaneMenu(m, "more-options");
    assert.equal(m.native, true);
    assert.deepEqual(m.items.map((x) => x.title), ["terminal.copyName"]);
    await m.items[0].click();
    assert.equal(copied.at(-1), "Fix login");
    assert.equal(notices.at(-1), "terminal.nameCopied:Fix login");
  });
  it("offers nothing in a plain terminal tab", () => {
    const { view, placed } = tab("shell", "zsh");
    view.refreshTitle();
    const m = menu();
    view.onTabMenu(m);
    assert.equal(placed.length, 0);
    assert.equal(m.items.length, 0);
  });
  it("does without an icon where Obsidian shows no title", () => {
    const { view } = tab("claude", "x");
    view.titleEl = null;
    assert.equal(addCopyNameButton(view), null);
    addCopyNameItem(null, view);
  });
});
