"""Compare the fixture projection with a fresh checkout of the 2.23.3 indexer."""
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import zipfile
from contextlib import closing
from pathlib import Path

from atlas import agent_opencode, agents, catalog, db, index
from tests.conftest import (
    assistant_text,
    assistant_tool,
    cx_agent,
    cx_context,
    cx_exec,
    cx_meta,
    cx_tokens,
    cx_user,
    image_block,
    rec,
    tool_result,
    user_text,
    write_codex_state,
    write_config,
)

REPO = Path(__file__).resolve().parents[1]
BASE = REPO / "tests" / "fixtures" / "legacy-writers" / "catalog-2.23.3.zip"
CHILD = """
import json
from datetime import datetime, timezone
from atlas import db, index, search, stats, store

store._now = lambda: "2026-12-01T10:00:00+00:00"
import time
if hasattr(index, "_clock"):
    index._clock = lambda: 1800000000
else:
    from atlas import agent_claude
    agent_claude._clock = lambda: 1800000000
time.monotonic = lambda: 100.0
with db.connect() as conn:
    count = index.index_all(conn)
    tables = {}
    for table in db.DERIVED:
        # Without row numbers: a full read keeps the unchanged search rows, 2.23.3 numbered them all anew.
        columns = "index_name, session_id, turn" if table == "fts_rows" else "*"
        tables[table] = sorted((list(r) for r in conn.execute(f"SELECT {columns} FROM {table}")), key=json.dumps)
    terms = ["fixture", "claudechild", "codexchild", "childonlymarker", "printf", "excludedoutput"]
    hits = {term: [r["session_id"] for r in search.search(conn, term, scope="all")] for term in terms}
    summary = stats.summary(conn, "all", now=datetime(2026, 12, 1, tzinfo=timezone.utc))
    print(json.dumps({"tables": tables, "stats": summary, "search": hits, "pass": count}))
"""


def _baseline_tree(tmp_path):
    destination = tmp_path / "baseline"
    destination.mkdir()
    with zipfile.ZipFile(BASE) as archive:
        archive.extractall(destination)
    return destination


def _index(tree, home, roots):
    write_config(str(home), {"workspace_roots": ["/fixture/work"]})
    env = dict(os.environ, HOME=str(home), PYTHONPATH=str(tree), ATLAS_HOME=str(home),
               CLAUDE_CONFIG_DIR=str(roots["claude"].parent), CODEX_HOME=str(roots["codex"]),
               ATLAS_PROJECTS_ROOT=str(roots["claude"]), ATLAS_CODEX_HOME=str(roots["codex"]),
               ATLAS_OPENCODE_HOME=str(roots["opencode"]), ATLAS_OPENCODE_BIN="", ATLAS_CODEX_BIN="")
    result = subprocess.run([sys.executable, "-c", CHILD], cwd=tree, env=env, text=True,
                            capture_output=True)
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


def _rollout(home, n, title, *, archived=False, metadata=None):
    sid = f"019e0000-1111-7000-8000-{n:012d}"
    folder = home / ("archived_sessions" if archived else "sessions/2026/09/01")
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"rollout-2026-09-01T10-00-0{n}-{sid}.jsonl"
    meta = json.loads(cx_meta(sid, cwd="/fixture/work/Codex"))
    meta["payload"].update(metadata or {})
    context = json.loads(cx_context())
    context["payload"]["turn_id"] = sid
    reply = "codexchild" if n == 2 else "fixture reply"
    path.write_text(json.dumps(meta, separators=(",", ":")) + "\n"
                    + json.dumps(context, separators=(",", ":")) + "\n"
                    + cx_user(title) + cx_exec("printf catalogcommand") + cx_agent(reply) + cx_tokens(200, 30, 40))
    return sid, path


def _corpus(tmp_path):
    roots = {kind: tmp_path / kind for kind in ("claude", "codex", "opencode")}
    project = roots["claude"] / "project"
    parent = "11111111-2222-3333-4444-555555555555"
    child = "22222222-2222-3333-4444-555555555555"
    subs = project / parent / "subagents"
    subs.mkdir(parents=True)
    cwd = "/fixture/work/Claude"
    event = json.loads(assistant_text("fixture priced reply", cwd=cwd))
    event["message"].update(id="fixture-reply", model="claude-opus-4-6",
                            usage={"input_tokens": 13, "output_tokens": 17})
    (project / (parent + ".jsonl")).write_text(
        user_text("fixture original", cwd=cwd, uuid="fixture-user") + rec(**event)
        + assistant_tool("Read", {"file_path": "README.md"}, cwd=cwd)
        + tool_result("excludedoutput") + image_block() + rec(type="custom-title", customTitle="Fixture Claude title"))
    (project / (child + ".jsonl")).write_text(
        user_text("fixture copy", cwd=cwd, forkedFrom={"sessionId": parent})
        + user_text("fixture continuation", cwd=cwd))
    (subs / "agent-fixture.jsonl").write_text(assistant_text("claudechild"))
    gone = project / "will-delete.jsonl"
    gone.write_text(user_text("fixture deleted session", cwd=cwd))

    codex = roots["codex"]
    tid, moved_rollout = _rollout(codex, 1, "fixture parent")
    subagent = {"subagent": {"thread_spawn": {"parent_thread_id": tid}}}
    _rollout(codex, 2, "fixture child task", metadata={"source": subagent})
    fork, _ = _rollout(codex, 3, "fixture fork", metadata={"forked_from_id": tid})
    archived, archived_rollout = _rollout(codex, 4, "fixture archived", archived=True)
    write_codex_state(str(codex), {tid: ("auto fixture", "Fixture Codex name"), fork: ("Fixture fork", None)})
    (codex / "session_index.jsonl").write_text(rec(id=archived, thread_name="Fixture archive name"))

    roots["opencode"].mkdir()
    database = roots["opencode"] / "opencode.db"
    shutil.copyfile(REPO / "tests/fixtures/opencode/opencode.db", database)
    return roots, project, gone, archived_rollout, moved_rollout, database


def test_catalog_matches_2_23_3_through_incremental_moves_and_deletions(tmp_path):
    baseline = _baseline_tree(tmp_path)
    roots, project, gone, archived, rollout, database = _corpus(tmp_path)

    def equivalent():
        old = _index(baseline, tmp_path / "old-index", roots)
        new = _index(REPO, tmp_path / "new-index", roots)
        # The older registry predates the optional Antigravity filter.
        assert "antigravity_available" not in old["stats"]
        old["stats"]["antigravity_available"] = False
        for table, rows in old["tables"].items():
            assert new["tables"][table] == rows, table
        assert {k: v for k, v in new.items() if k != "tables"} == {k: v for k, v in old.items() if k != "tables"}
        return new

    initial = equivalent()
    assert initial["pass"]["indexed"] == 14
    assert len(initial["tables"]["session_forks"]) >= 3
    assert initial["search"]["claudechild"] == ["11111111-2222-3333-4444-555555555555"]
    assert initial["search"]["codexchild"] == ["019e0000-1111-7000-8000-000000000001"]
    assert initial["search"]["childonlymarker"] and initial["search"]["printf"]
    assert not initial["search"]["excludedoutput"]

    upgraded_home = tmp_path / "upgraded-index"
    shutil.copytree(tmp_path / "old-index", upgraded_home)
    with closing(db.connect(str(upgraded_home / db.DB_FILENAME))) as conn:
        assert db.get_meta(conn, "schema_version") == "15"
        assert not catalog.stale_revisions(conn, {agents.CLAUDE: agents.catalog_policy(agents.CLAUDE)})
        assert agent_opencode.status(conn)["state"] == "v2"
    upgraded = _index(REPO, upgraded_home, roots)
    assert upgraded["tables"] == initial["tables"]
    assert upgraded["stats"] == initial["stats"]
    assert upgraded["search"] == initial["search"]
    assert upgraded["pass"]["indexed"] == 0

    gone.unlink()
    project.rename(project.with_name("moved-project"))
    archived.unlink()
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("DELETE FROM session_v2 WHERE title='OpenCode fixture empty'")
    updated_rollout = archived.with_name(rollout.name)
    rollout.rename(updated_rollout)
    with updated_rollout.open("a") as out:
        out.write(cx_user("fixture after archive", ts="2026-09-01T11:00:00.000Z"))
    after = equivalent()
    assert after["pass"]["removed"] == 6
    assert after["pass"]["indexed"] == 3
    assert len(after["tables"]["sessions"]) == len(initial["tables"]["sessions"]) - 3
    assert equivalent()["pass"]["indexed"] == 0


def test_missing_roots_with_no_prior_sessions_do_not_complete_or_block_recovery(atlas_env, tmp_path):
    conn = db.connect()
    offline = tmp_path / "unmounted"
    index.index_all(conn, roots={"claude": str(offline / "projects"), "codex": str(offline / "codex")}, full=True)
    for kind in ("claude", "codex"):
        assert db.get_meta(conn, "source_root:" + kind) is None
    assert db.get_meta(conn, "needs_reindex") == "0"
