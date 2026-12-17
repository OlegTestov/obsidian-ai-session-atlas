"""Codex sessions in search, the card, AI payloads and the guarded actions; the schema upgrade."""
from __future__ import annotations

import json
import os
import shlex
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote

import pytest

from atlas import actions, agents, db, index, runner, search
from tests.conftest import cx_agent, cx_context, cx_meta, cx_user, user_text

TID = "019e0000-1111-7000-8000-000000000001"
CLAUDE_ID = "11111111-2222-3333-4444-555555555555"


def _conn(atlas_env):
    return db.connect(os.path.join(str(atlas_env["home"]), "atlas.sqlite3"))


@pytest.fixture
def both(atlas_env, write_session, write_rollout, tmp_path):
    """One Claude Code session and one Codex session sharing a word; both indexed."""
    workdir = tmp_path / "it's here"
    workdir.mkdir()
    write_session("p", [user_text("общий деплой из клода", cwd=str(workdir))], session_id=CLAUDE_ID)
    rollout = write_rollout([cx_meta(TID, cwd=str(workdir)), cx_context(cwd=str(workdir)),
                             cx_user("общий деплой из кодекса"), cx_agent("готово")], thread_id=TID)
    conn = _conn(atlas_env)
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    return {"conn": conn, "cwd": str(workdir), "rollout": rollout}


def test_agent_filter_is_a_known_subset_or_nothing():
    assert agents.parse_filter(None) is None
    assert agents.parse_filter([",".join(agents.all())]) is None   # all = no filter
    assert agents.parse_filter(["claude,codex"]) == ["claude", "codex"]
    assert agents.parse_filter(["codex"]) == ["codex"]
    assert agents.parse_filter(["Codex, unknown-cli"]) == ["codex"]       # unknown values ignored
    assert agents.parse_filter(list(agents.all())) is None
    with pytest.raises(agents.UnknownAgent, match="unknown-cli"):
        agents.parse_filter(["unknown-cli", ""])


def test_search_and_list_filter_by_agent(both):
    conn = both["conn"]

    def ids(**kw):
        return {r["session_id"] for r in search.search(conn, "деплой", **kw)}
    assert ids() == {CLAUDE_ID, TID}
    assert ids(agents=["claude"]) == {CLAUDE_ID}
    assert ids(agents=["codex"]) == {TID}
    assert {r["session_id"] for r in search.recent(conn, agents=["codex"])} == {TID}
    assert {r["agent"] for r in search.recent(conn)} == {"claude", "codex"}
    assert search.load_session(conn, TID)["agent"] == "codex"


def test_api_sessions_takes_the_agent_parameter(both, live_server):
    base, _ = live_server

    def get(qs):
        with urllib.request.urlopen(f"{base}/api/sessions?{qs}", timeout=20) as r:
            return {(row["session_id"], row["agent"]) for row in json.loads(r.read())["results"]}
    assert get("q=" + quote("деплой")) == {
        (CLAUDE_ID, "claude"), (TID, "codex")}
    assert get("agent=codex") == {(TID, "codex")}
    assert get("agent=claude,unknown") == {(CLAUDE_ID, "claude")}
    assert get("agent=claude,codex") == {(CLAUDE_ID, "claude"), (TID, "codex")}
    with urllib.request.urlopen(f"{base}/api/session/{TID}", timeout=20) as r:
        card = json.loads(r.read())
    assert card["agent"] == "codex"
    assert card["actions"]["resume_command"] == f"cd {shlex.quote(both['cwd'])} && codex resume {TID}"
    assert card["state"]["last_prompt"] == "общий деплой из кодекса"


def test_resume_command_per_agent(both):
    conn, cwd = both["conn"], both["cwd"]
    codex = actions.actions_for(conn, TID)
    assert codex["resume_command"].endswith(f"&& codex resume {TID}")
    assert codex["resume_command"].startswith("cd ") and "'\"'\"'" in codex["resume_command"]
    assert codex["fork_command"] == codex["resume_command"].replace(" resume ", " fork ")
    claude = actions.actions_for(conn, CLAUDE_ID)
    assert claude["resume_command"].endswith(f"&& claude --resume {CLAUDE_ID}")
    assert actions.resume_command(cwd, TID, agent="codex") == codex["resume_command"]


def test_restore_resolves_a_nested_codex_subagent(both, write_rollout, live_server):
    parent = "019e0000-1111-7000-8000-000000000002"
    child = "019e0000-1111-7000-8000-000000000003"
    for sid, owner in [(parent, TID), (child, parent)]:
        meta = json.loads(cx_meta(sid, cwd=both["cwd"]))
        meta["payload"].update(thread_source="subagent", parent_thread_id=owner)
        write_rollout([json.dumps(meta)], thread_id=sid)
    base, _ = live_server

    def get(path):
        with urllib.request.urlopen(base + path, timeout=20) as response:
            return json.loads(response.read())

    assert "error" in get(f"/api/session/{child}")
    assert get(f"/api/restore/codex/{child}") == {
        "session_id": TID, "title": search.load_session(both["conn"], TID)["title"],
    }


def test_rename_keeps_codex_transcript_untouched(both):
    conn = both["conn"]
    before = Path(both["rollout"]).read_bytes()
    result = actions.rename_session(conn, TID, "Мой заголовок", write_to_transcript=True)
    assert result["written_to_transcript"] is False and "Codex" in result["error"]
    assert Path(both["rollout"]).read_bytes() == before
    assert search.load_session(conn, TID)["title"] == "Мой заголовок"     # catalog rename works
    claude = actions.rename_session(conn, CLAUDE_ID, "Клод", write_to_transcript=True)
    assert claude["written_to_transcript"] is True and claude["error"] is None


def test_ai_payload_reads_a_codex_session(both):
    payload = runner.build_payload(both["conn"], TID, "catalog_summary")
    assert "общий деплой из кодекса" in payload["text"] and "готово" in payload["text"]
    assert payload["totals"]["prompts"] == 1 and payload["totals"]["answers"] == 1


def test_upgrade_from_schema_10_rebuilds_claude_rows_as_claude(atlas_env, write_session):
    write_session("p", [user_text("старая работа")], session_id=CLAUDE_ID)
    conn = _conn(atlas_env)
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    conn.execute("INSERT INTO user_overrides(session_id, title, updated_at) VALUES(?,?,?)",
                 (CLAUDE_ID, "ручное", "2026-10-01"))
    # The schema before Codex support: no agent column.
    conn.execute("DROP INDEX ix_sessions_agent")
    conn.execute("ALTER TABLE sessions DROP COLUMN agent")
    conn.execute("UPDATE meta SET value='10' WHERE key='schema_version'")
    conn.commit()
    conn.close()

    conn = _conn(atlas_env)
    assert "agent" in {r[1] for r in conn.execute("PRAGMA table_info(sessions)")}
    assert db.get_meta(conn, "schema_version") == str(db.SCHEMA_VERSION)
    index.ensure_indexed(conn, roots={"claude": str(atlas_env["projects"])})
    row = conn.execute("SELECT agent FROM sessions WHERE session_id=?", (CLAUDE_ID,)).fetchone()
    assert row["agent"] == "claude"
    assert search.load_session(conn, CLAUDE_ID)["title"] == "ручное"


def test_card_can_open_without_parsing_and_reuses_only_current_excerpts(both, live_server, monkeypatch):
    from atlas import codex_parse

    calls = []
    parse = codex_parse._parse

    def counted(*args, **kwargs):
        calls.append(args[0])
        return parse(*args, **kwargs)

    monkeypatch.setattr(codex_parse, "_parse", counted)
    base, _ = live_server

    def get(query):
        with urllib.request.urlopen(f"{base}/api/session/{TID}{query}", timeout=5) as response:
            return json.load(response)

    card = get("?view=card")
    assert not calls
    assert card["state_pending"] and card["actions"]["resume_command"]
    state = get("?view=state&agent=codex")
    assert state["state"]["last_answer"] == "готово"
    assert get("")["state"] == state["state"]
    assert len(calls) == 1
    with open(both["rollout"], "a") as out:
        out.write(cx_agent("fresh reply"))
    assert get("?view=state&agent=codex")["state"]["last_answer"] == "fresh reply"
    assert len(calls) == 2
    Path(both["rollout"]).unlink()
    assert get("?view=state&agent=codex") == {"state": None}


def test_search_reads_do_not_wait_for_the_index_writer_after_config_change(both, live_server, monkeypatch):
    from atlas import catchup

    calls = []
    monkeypatch.setattr(catchup, "catch_up", lambda **kw: calls.append(kw) or True)
    conn = both["conn"]
    db.set_meta(conn, "config_fingerprint", "previous")
    conn.commit()
    conn.execute("BEGIN IMMEDIATE")
    try:
        for url in ("/api/sessions", f"/api/session/{TID}?view=card", f"/api/session/{TID}?view=state&agent=codex"):
            with urllib.request.urlopen(live_server[0] + url, timeout=2) as response:
                assert json.load(response).get("error") is None
        assert any(call.get("now") for call in calls)
    finally:
        conn.rollback()
    assert db.get_meta(conn, "config_fingerprint") == "previous"
    assert index.reindex_due(conn)
    assert db.get_meta(conn, "config_fingerprint") != "previous"
