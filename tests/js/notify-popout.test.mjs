import { test } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import { loadSrc } from "./helpers/load-src.mjs";

function noticeDocument() {
  const doc = {
    querySelector(selector) { return selector === ".notice-container" ? this.stack : null; },
    body: { createDiv({ cls }) {
      assert.equal(cls, "notice-container");
      return doc.stack = {
        children: new Set(),
        appendChild(el) {
          el.ownerDocument?.stack.children.delete(el);
          el.ownerDocument = doc;
          this.children.add(el);
        },
      };
    } },
  };
  return doc;
}

const settings = noticeDocument();
settings.body.createDiv({ cls: "notice-container" });
class Notice {
  constructor(message, duration) {
    this.duration = duration;
    const box = this.containerEl = {
      isConnected: true, addClass() {},
      addEventListener(type, fn) { this[type] = fn; },
      createEl() { return this.close = { setAttribute() {}, addEventListener: this.addEventListener }; },
    };
    settings.stack.appendChild(box);
  }
  hide() {
    this.containerEl.ownerDocument.stack.children.delete(this.containerEl);
    this.containerEl.isConnected = false;
  }
}
const original = Module._load;
Module._load = (id, ...args) => id === "obsidian" ? { Notice } : id === "electron" ? {} : original(id, ...args);
const { NotifyMethods } = loadSrc("notify");
Module._load = original;

for (const existing of [true, false]) test(`waiting notices use the main document (existing stack: ${existing})`, async t => {
  const main = noticeDocument();
  if (existing) main.body.createDiv({ cls: "notice-container" });
  globalThis.document = settings;
  t.after(() => { delete globalThis.document; settings.stack.children.clear(); });
  const actions = [];
  const plugin = Object.assign(new NotifyMethods(), {
    app: { workspace: { rootSplit: existing ? { doc: main } : { win: { document: main } } } },
    settings: { noticeHold: "sticky" }, t: key => key, activeLeaf: () => null,
    tabForSession: async () => ({ pid: 123, leaf: {} }), actOnTab: (...args) => actions.push(args),
  });
  const show = async () => {
    await plugin.notifyWaiting({ session_id: "s", title: "Test" });
    const notice = plugin.openNotices.get("s");
    assert.equal(notice.containerEl.ownerDocument === main, true);
    assert.equal(settings.stack.children.size, 0);
    assert.equal(main.stack.children.size, 1);
    return notice;
  };
  const old = await show();
  assert.equal(old.duration, 0);
  const next = await show();
  assert.equal(old.containerEl.isConnected, false);
  let stopped = false;
  next.containerEl.close.click({ stopPropagation() { stopped = true; } });
  assert.ok(stopped);
  assert.deepEqual(actions, []);
  assert.equal(plugin.openNotices.size, 0);
  plugin.settings.noticeHold = "30";
  const timed = await show();
  assert.equal(timed.duration, 30000);
  timed.containerEl.click();
  assert.deepEqual(actions, [["focus-tab", 123, "Test"]]);
  timed.hide();
  assert.equal(main.stack.children.size, 0);
});
