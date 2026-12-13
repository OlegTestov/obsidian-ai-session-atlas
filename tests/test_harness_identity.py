import json
import os
from contextlib import closing
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

from atlas import (
    actions,
    active,
    agent_codex,
    agents,
    claude_live,
    codex_live,
    codex_procs,
    convert,
    convert_write,
    db,
    index,
    opencode_live,
    server,
    store,
)
from tests.conftest import cx_meta, cx_user, user_text, write_config

SID = "01234567-89ab-cdef-0123-456789abcdef"


def _request(route, body=None):
    handler = object.__new__(server.Handler)
    handler.path, handler.headers = route, {}
    handler._guard = lambda **_: True
    handler._body = lambda _: body
    responses = []
    handler._json = lambda status, payload: responses.append((status, payload))
    (handler.do_GET if body is None else handler.do_POST)()
    result, = responses
    return result


@pytest.mark.parametrize("route", ["/api/preview", "/api/job", "/api/export", "/api/commands?agent=opencode"])
def test_opencode_unsupported_route_error_matches_legacy_api(route):
    sid = "ses_" + "a" * 26
    with closing(db.connect()) as conn, conn:
        conn.execute("INSERT INTO sessions(session_id, source_path, agent) VALUES (?,?,?)",
                     (sid, "/fixture", "opencode"))
    command = route.startswith("/api/commands")
    feature = "command catalog" if command else "AI features"
    assert _request(route, None if command else {"session_id": sid}) == (
        400, {"error": f"Agent 'opencode' does not support {feature}"})


@pytest.mark.parametrize("title", ["", " \t", 12])
def test_opencode_invalid_rename_is_a_bad_request(title):
    sid = "ses_" + "a" * 26
    with closing(db.connect()) as conn, conn:
        conn.execute("INSERT INTO sessions(session_id, source_path, agent) VALUES (?,?,?)",
                     (sid, "/fixture", "opencode"))
    assert _request("/api/rename", {"session_id": sid, "title": title}) == (400, {"error": "empty title"})


def test_explicit_override_preserves_legacy_ids():
    with closing(db.connect()) as conn, conn:
        conn.execute("INSERT INTO sessions(session_id, source_path, agent) VALUES (?,?,?)",
                     ("legacy-id", "/fixture", "claude"))
    for sid in ("legacy-id", "unindexed-legacy-id"):
        assert _request("/api/override", {"session_id": sid, "agent": "claude", "topic": "Manual"}) == (
            200, {"ok": True})
    status, payload = _request("/api/override", {"session_id": "legacy-id", "agent": "codex"})
    assert status == 400
    assert "the request specified codex" in payload["error"]


@pytest.fixture(autouse=True)
def isolate_collision_logs(monkeypatch):
    monkeypatch.setattr(agents, "_logged_collisions", set())


def test_missing_same_kind_source_keeps_the_session_indexed(write_session):
    write_session("p1", [user_text("First copy")], session_id=SID)
    write_session("p2", [user_text("Second copy")], session_id=SID)
    with closing(db.connect()) as conn:
        index.index_all(conn)
        path = conn.execute("SELECT source_path FROM sessions WHERE session_id=?", (SID,)).fetchone()[0]
        os.unlink(path)
        for _ in range(3):
            index.index_all(conn)
        assert agents.session_agent(conn, SID) == "claude"
        assert conn.execute("SELECT COUNT(*) FROM sources WHERE session_id=?", (SID,)).fetchone()[0] == 1


@pytest.mark.parametrize("first,second", [("claude", "codex"), ("codex", "claude")])
def test_catalog_collision_preserves_the_established_row(first, second, write_session, write_rollout, caplog):
    writers = {
        "claude": lambda: write_session("p", [user_text("Claude transcript")], session_id=SID),
        "codex": lambda: write_rollout([cx_meta(SID), cx_user("Codex transcript")], thread_id=SID),
    }
    conn = db.connect()
    writers[first]()
    index.index_all(conn)
    actions.rename_session(conn, SID, "Manual title", write_to_transcript=False)
    tables = ("sessions", "sources", "fts", "activity", "parse_state", "user_overrides")

    def snapshot():
        return {table: [tuple(row) for row in conn.execute(
            f"SELECT * FROM {table} WHERE session_id=?", (SID,))] for table in tables}

    before = snapshot()
    caplog.clear()
    writers[second]()
    assert index.index_all(conn)["indexed"] == 0
    assert agents.session_agent(conn, SID) == first
    assert snapshot() == before
    assert caplog.text.count(f"session id collision: {SID}") == 1


def test_indexed_requests_reject_conflicts_and_conversion_names_its_target(write_session, live_server, tmp_path):
    path = write_session("p", [user_text("Original prompt", cwd=str(tmp_path), uuid="prompt")], session_id=SID)
    conn = db.connect()
    index.index_all(conn)
    base, token = live_server

    def post(route, body):
        req = Request(base + route, data=json.dumps(body).encode(), headers={"Origin": base, "X-Atlas-Token": token})
        with urlopen(req, timeout=10) as response:
            return json.load(response)

    for route in ("/api/rename", "/api/override", "/api/relocate", "/api/delete/preview", "/api/resume-with/plan"):
        with pytest.raises(HTTPError) as err:
            post(route, {"session_id": SID, "agent": "codex", "target_agent": "claude", "title": "Foreign title"})
        assert err.value.code == 400
        assert "the request specified codex" in json.load(err.value)["error"]
    with open(path, encoding="utf-8") as file:
        assert "Foreign title" not in file.read()
    assert conn.execute("SELECT count(*) FROM user_overrides").fetchone()[0] == 0
    try:
        plan = post("/api/resume-with/plan", {"session_id": SID, "agent": "claude", "target_agent": "codex"})
    except HTTPError as exc:
        pytest.fail(exc.read().decode())
    assert plan["agent"] == "codex"


def test_unindexed_feed_requires_kind_and_verifies_native_source(write_session, live_server):
    with closing(db.connect()) as conn:
        index.ensure_indexed(conn)
    write_session("p", [user_text("Claude-only prompt")], session_id=SID)
    base, _ = live_server
    url = f"{base}/api/active/feed/{SID}"
    for suffix, code in (("", 400), ("?agent=codex", 404)):
        with pytest.raises(HTTPError) as err:
            urlopen(url + suffix, timeout=10)
        assert err.value.code == code
    with urlopen(url + "?agent=claude", timeout=10) as response:
        assert json.load(response)["turns"][0]["prompt"] == "Claude-only prompt"
    with closing(db.connect()) as conn:
        assert agents.session_agent(conn, SID) is None


def test_unindexed_codex_feed_finds_rollout_without_a_live_process(write_rollout, live_server, monkeypatch):
    with closing(db.connect()) as conn:
        index.ensure_indexed(conn)
    write_rollout([cx_meta(SID), cx_user("Codex-only prompt")], thread_id=SID)
    monkeypatch.setattr(codex_procs, "selected_rollout", lambda *args, **kwargs: None)
    base, _ = live_server
    with urlopen(f"{base}/api/active/feed/{SID}?agent=codex&view=turns", timeout=10) as response:
        assert json.load(response)["turns"][0]["prompt"] == "Codex-only prompt"


def test_override_accepts_legacy_catalog_and_pending_ids(write_session, live_server):
    write_session("p", [user_text("Legacy transcript")], session_id="legacy-id")
    base, token = live_server
    with closing(db.connect()) as conn:
        index.index_all(conn)
        assert agents.session_agent(conn, "legacy-id") == "claude"
        for sid in ("legacy-id", SID):
            req = Request(base + "/api/override", data=json.dumps({"session_id": sid, "topic": "Manual"}).encode(),
                          headers={"Origin": base, "X-Atlas-Token": token})
            with urlopen(req, timeout=10) as response:
                assert json.load(response) == {"ok": True}
            assert conn.execute("SELECT topic FROM user_overrides WHERE session_id=?", (sid,)).fetchone()[0] == "Manual"


def test_ai_off_validates_session_before_rejecting_model_work(atlas_env, write_session, live_server):
    write_config(db.atlas_home(), {"llm_enabled": False})
    write_session("p", [user_text("Claude prompt")], session_id=SID)
    oc_id = "ses_12345678901234567890123456"
    with closing(db.connect()) as conn:
        index.index_all(conn)
        conn.execute("INSERT INTO sessions(session_id, source_path, agent) VALUES (?,?,?)",
                     (oc_id, "/fixture", "opencode"))
        conn.commit()
    base, token = live_server
    for sid, code in (("bad-id", 400), (oc_id, 400), (SID, 403), ("11111111-1111-4111-8111-111111111111", 403)):
        req = Request(base + "/api/job", data=json.dumps({"session_id": sid, "kind": "handoff"}).encode(),
                      headers={"Origin": base, "X-Atlas-Token": token})
        with pytest.raises(HTTPError) as err:
            urlopen(req, timeout=10)
        assert err.value.code == code


def test_legacy_catalog_row_gets_its_kind_when_read():
    conn = db.connect()
    conn.execute("INSERT INTO sessions(session_id, source_path) VALUES (?,?)", (SID, "/fixture.jsonl"))
    assert agents.resolve_session(conn, SID) == "claude"


def test_conversion_does_not_publish_a_colliding_id(write_session, tmp_path, monkeypatch, caplog):
    source = "01234567-89ab-cdef-0123-000000000001"
    write_session("p", [user_text("Source", cwd=str(tmp_path), uuid="prompt")], session_id=source)
    write_session("p", [user_text("Owner")], session_id=SID)
    with closing(db.connect()) as conn:
        index.index_all(conn)
        monkeypatch.setattr(convert_write, "uuid7", lambda: SID)
        with pytest.raises(convert.ConvertError, match="already belongs to another agent"):
            convert.resume_with(conn, source, "codex")
        assert conn.execute("SELECT COUNT(*) FROM conversions").fetchone()[0] == 0
    assert agent_codex.rollout_paths(agent_codex.source_root()) == []
    assert caplog.text.count(f"session id collision: {SID}") == 1


@pytest.mark.parametrize("owner", ["claude", "codex"])
def test_colliding_live_session_never_reaches_its_card(owner, atlas_env, write_session, write_rollout,
                                                monkeypatch, caplog):
    claude_path = write_session("p", [user_text("Claude prompt")], session_id=SID)
    codex_path = write_rollout([cx_meta(SID), cx_user("Codex prompt")], thread_id=SID)
    conn = db.connect()
    conn.execute("INSERT INTO sessions(session_id, source_path, agent) VALUES (?,?,?)",
                 (SID, claude_path if owner == "claude" else codex_path, owner))
    conn.commit()
    monkeypatch.setattr(claude_live, "_read_files", lambda _: [{"pid": 42, "sessionId": SID, "kind": "interactive"}])
    monkeypatch.setattr(codex_procs, "rollouts_for", lambda *_, **_options: {43: codex_path})
    monkeypatch.setattr(codex_live, "_last_live", [])
    monkeypatch.setattr(opencode_live, "list_live", lambda *_, **_options: [])
    table = {42: (1, "", "claude"), 43: (1, "", "codex")}
    for _ in range(2):
        assert [card["agent"] for card in active.list_active(conn, table=table)] == [owner]
    assert codex_live._last_live == ([codex_path] if owner == "codex" else [])
    assert caplog.text.count(f"session id collision: {SID}") == 1


def test_colliding_claude_job_is_hidden_from_background_list(atlas_env, monkeypatch):
    with closing(db.connect()) as conn:
        conn.execute("INSERT INTO sessions(session_id, source_path, agent) VALUES (?, ?, 'codex')", (SID, "/fixture"))
        jobs = [{"pid": 42, "sessionId": SID, "jobId": "12345678", "kind": "bg"},
                {"pid": 43, "sessionId": "other", "jobId": "12345679", "kind": "bg"}]
        monkeypatch.setattr(claude_live, "_read_files", lambda _: jobs)
        table = {42: (1, "", "claude"), 43: (1, "", "claude")}
        assert [job["job_id"] for job in active.background_jobs(conn, table=table)] == ["12345679"]


def test_collision_log_distinguishes_harness_pairs(caplog):
    with closing(db.connect()) as conn:
        conn.execute("INSERT INTO sessions(session_id, source_path) VALUES (?,?)", (SID, "/fixture.jsonl"))
        assert agents.collision(conn, SID, "codex")
        assert agents.collision(conn, SID, "opencode")
        conn.execute("UPDATE sessions SET agent='codex' WHERE session_id=?", (SID,))
        assert agents.collision(conn, SID, "claude")
        assert caplog.text.count(f"session id collision: {SID}") == 2


def test_codex_restore_refuses_a_native_root_owned_by_claude(write_rollout):
    write_rollout([cx_meta(SID), cx_user("Codex prompt")], thread_id=SID)
    with closing(db.connect()) as conn:
        assert codex_live.restore_candidate(conn, SID)["session_id"] == SID
        conn.execute("INSERT INTO sessions(session_id, source_path) VALUES (?,?)", (SID, "/fixture.jsonl"))
        assert codex_live.restore_candidate(conn, SID) == {"session_id": None, "title": None}


def test_claude_tail_cannot_update_another_owner_with_a_legacy_checkpoint(write_session):
    path = write_session("p", [user_text("Claude prompt", uuid="first")], session_id=SID)
    with closing(db.connect()) as conn:
        index.index_all(conn)
        checkpoint = conn.execute("SELECT sub_sig FROM parse_state WHERE session_id=?", (SID,)).fetchone()
        conn.execute("UPDATE sessions SET agent='codex' WHERE session_id=?", (SID,))
        with open(path, "a", encoding="utf-8") as file:
            file.write(user_text("Foreign append", uuid="second"))
        assert store.store_tail(conn, path, os.stat(path), "fixture-signature", checkpoint["sub_sig"]) is False
        assert agents.session_agent(conn, SID) == "codex"
