import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const antigravity = "11223344-2222-4333-8444-555555555555";
export const seed = `
import json, sqlite3, sys
from pathlib import Path
home, sid = sys.argv[1:]
work = Path(home) / "Workspace with spaces"
work.mkdir()
root = Path(home) / ".gemini" / "antigravity-cli"
(root / "conversations").mkdir(parents=True)
(root / "conversations" / (sid + ".db")).touch()
with sqlite3.connect(root / "conversation_summaries.db") as db:
    db.execute("CREATE TABLE conversation_summaries(conversation_id,title,workspace_uris,parent_conversation_id)")
    db.execute("INSERT INTO conversation_summaries VALUES (?,?,?,?)", (sid, "", json.dumps([work.as_uri()]), ""))
logs = root / "brain" / sid / ".system_generated" / "logs"
logs.mkdir(parents=True)
request = dict(step_index=0, type="USER_INPUT", source="USER_EXPLICIT", created_at="2026-12-01T10:00:00Z",
               content="<USER_REQUEST>Antigravity fixture question</USER_REQUEST>")
(logs / "transcript.jsonl").write_text(json.dumps(request)+"\\n")
`;

// Check the copy under the exact ID handed to agy, without creating a missing database.
export function assertNativeCopy(python, home, sid, sourceId) {
  assert.match(sid, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  assert.notEqual(sid, sourceId);
  const root = path.join(home, ".gemini", "antigravity-cli");
  const database = path.join(root, "conversations", sid + ".db");
  const count = execFileSync(python, ["-c", `
import sqlite3, sys
from pathlib import Path
with sqlite3.connect(Path(sys.argv[1]).as_uri() + "?mode=ro", uri=True) as db:
    print(db.execute("SELECT COUNT(*) FROM steps").fetchone()[0])
`, database], { encoding: "utf8", env: { HOME: home, PATH: process.env.PATH } });
  assert.ok(Number(count) >= 2, "native conversation has multiple steps");
  const file = path.join(root, "brain", sid, ".system_generated", "logs", "transcript.jsonl");
  const steps = fs.readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.ok(steps.some(step => step.type === "USER_INPUT" && step.content.includes(sourceId)),
    "user history identifies the source conversation");
  assert.ok(steps.some(step => step.type === "PLANNER_RESPONSE" && step.content.trim()),
    "assistant history has its own response");
  return steps;
}
