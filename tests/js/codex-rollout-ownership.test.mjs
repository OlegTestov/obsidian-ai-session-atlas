import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadSrc, ROOT } from "./helpers/load-src.mjs";

const { codexSessionIds } = loadSrc("agents/codex-rollouts");
const { threads, cases } = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/fixtures/codex-rollout-ownership.json")));
for (const fixture of cases) {
  test(fixture.name, t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-rollout-owner-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const archive = path.join(home, "archived_sessions");
    fs.mkdirSync(archive);
    const open = [];
    for (const row of [...(fixture.closed ?? []), ...fixture.open]) {
      const id = threads[row.id];
      const name = row.segment ? `${id}_${threads.segment}` : id;
      const file = path.join(archive, `rollout-fixture-${name}.jsonl`);
      const payload = row.parent ? { id, thread_source: "subagent", parent_thread_id: threads[row.parent] } : { id };
      fs.writeFileSync(file, JSON.stringify({ type: "session_meta", payload }) + "\n");
      fs.utimesSync(file, row.mtime, row.mtime);
      if (fixture.open.includes(row)) open.push(`f${open.length + 3}\na${row.write ? "w" : "r"}\nn${file}\n`);
    }
    t.mock.method(childProcess, "execFileSync", command => {
      if (command.endsWith("lsof")) return open.join("");
      if (command === "ps") return `codex -c model=fixture resume ${threads[fixture.resume]}`;
      assert.fail(`Unexpected command ${command}`);
    });
    assert.deepEqual(codexSessionIds(home, 123), [threads[fixture.owner]]);
  });
}
