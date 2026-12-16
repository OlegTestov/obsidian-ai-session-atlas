import { test } from "node:test";
import { execFileSync } from "node:child_process";
import Module from "node:module";
import assert from "node:assert/strict";
import { loadSrc } from "./helpers/load-src.mjs";

test("synthetic Antigravity snapshots deliver one completion, with no synthetic approval", () => {
  const snapshot = execFileSync("python3", ["-B", "-c", `
import tempfile, json, os
from pathlib import Path
with tempfile.TemporaryDirectory() as d:
    os.environ.update(HOME=d, ATLAS_HOME=d)
    from atlas.antigravity_live import _turn
    from atlas.cards import make_card
    from tests.test_antigravity import conversation, SID
    root = Path(d)
    f = conversation(root, root)
    prompt, error, answer = f.read_bytes().splitlines(keepends=True)
    cards = []
    for data in [prompt, prompt + error, prompt + answer[:-1], prompt + answer, prompt + answer]:
        f.write_bytes(data)
        cards.append(make_card("antigravity", SID, **_turn(root, SID, "2026-12-01T09:00:00Z")))
    print(json.dumps(cards))
`], { encoding: "utf8" });
  const original = Module._load;
  Module._load = (id, ...args) => id === "obsidian" || id === "electron" ? {} : original(id, ...args);
  let waitingTransitions;
  try { ({ waitingTransitions } = loadSrc("notify")); }
  finally { Module._load = original; }
  let previous = new Map();
  const starts = JSON.parse(snapshot).map(card => {
    const { next, started } = waitingTransitions(previous, [card]);
    previous = next;
    return started.map(s => s.activity);
  });
  assert.deepEqual(starts, [[], [], [], ["idle"], []]);
});
