// The "next session that needs you" command: order, cycling, and which tabs count.
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import Module from "node:module";
import { loadSrc } from "./helpers/load-src.mjs";

const notices = [];
const realLoad = Module._load;
Module._load = (request, parent, isMain) =>
  request === "obsidian" ? { Notice: class { constructor(text) { notices.push(text); } } } : realLoad(request, parent, isMain);
const { NextAttentionMethods, nextAttention } = loadSrc("next-attention");

const tab = (leaf, waiting, since) => ({ leaf, waiting, since });

describe("nextAttention", () => {
  it("questions lead, then unread answers, the longest wait first", () => {
    const tabs = [tab("unread", false, 1), tab("late", true, 30), tab("early", true, 20), tab("unknown", true, NaN)];
    const seen = [];
    let at = "elsewhere";
    for (let i = 0; i < 5; i++) seen.push(at = nextAttention(tabs, at));
    assert.deepEqual(seen, ["early", "late", "unknown", "unread", "early"]);
  });

  it("does not offer the tab you are already in", () => {
    assert.equal(nextAttention([tab("a", true, 1)], "a"), null);
    assert.equal(nextAttention([], "a"), null);
  });
});

describe("goToNextAttention", () => {
  let plugin, went;
  beforeEach(() => {
    notices.length = 0;
    went = [];
    plugin = Object.assign(Object.create(NextAttentionMethods.prototype), {
      t: (key) => key,
      activeLeaf: () => "note",
      app: { workspace: { getLeavesOfType: () => ["idle", "read", "question"],
        setActiveLeaf: (leaf, how) => went.push(["active", leaf, how]), revealLeaf: (leaf) => went.push(["reveal", leaf]) } },
      leafSessions: new Map([["idle", ["i"]], ["read", ["r"]], ["question", ["q"]], ["closed", ["c"]]]),
      lastActivity: new Map([["i", "idle"], ["r", "idle"], ["q", "waiting"], ["c", "waiting"]]),
      lastStop: new Map([["r", 1], ["q", 5], ["c", 0]]),
      unread: new Set(["r"]),
    });
  });

  it("opens the tab with the question, skipping closed and already read ones", () => {
    plugin.goToNextAttention();
    assert.deepEqual(went, [["active", "question", { focus: true }], ["reveal", "question"]]);
    assert.deepEqual(plugin.attentionTabs().map((t) => t.leaf).sort(), ["question", "read"]);
    assert.deepEqual(notices, []);
  });

  it("says so when nobody waits, also before the first poll", () => {
    plugin.lastActivity = plugin.unread = plugin.lastStop = plugin.leafSessions = undefined;
    plugin.goToNextAttention();
    assert.deepEqual([went, notices], [[], ["next.none"]]);
  });
});
