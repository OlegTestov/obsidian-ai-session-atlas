"""S4 contracts through the request handler, with synthetic native input."""
from __future__ import annotations

import io
import json
from datetime import datetime, timezone
from pathlib import Path

import pytest

from atlas import active, agents, card_routes, claude_live, db, index, live_processes, server
from atlas.cards import Poll, make_card
from atlas.opencode_live_actions import StaleGeneration
from tests.conftest import user_text

CLAUDE = "a0000000-0000-4000-8000-000000000001"
CODEX = "b0000000-0000-4000-8000-000000000001"
CLOSED = "c0000000-0000-4000-8000-000000000001"
SERVICE = "ses_" + "s" * 26


@pytest.fixture
def request_api(atlas_env, monkeypatch):
    monkeypatch.setattr(server, "_active_cached", {"at": 0.0, "sessions": None})
    monkeypatch.setattr(server, "_background_cached", {"at": 0.0, "jobs": None})
    monkeypatch.setattr(server, "_warmed", {"en", "ru"})
    monkeypatch.setattr(card_routes.catchup, "catch_up", lambda **_: False)
    monkeypatch.setattr(active, "background_jobs", lambda *_args, **_kw: [])

    def request(path, body=None, headers=None):
        replies = []
        handler = object.__new__(server.Handler)
        handler.path = path
        host = next(iter(server.ALLOWED_HOSTS))
        origin = next(iter(server.ALLOWED_ORIGINS))
        serialized = json.dumps(body).encode()
        handler.headers = {
            "Host": host, "Origin": origin, "X-Atlas-Token": server.csrf_token(),
            "Content-Length": str(len(serialized)), **(headers or {}),
        }
        handler.rfile = io.BytesIO(serialized)
        handler._json = lambda code, data: replies.append((code, data))
        (handler.do_GET if body is None else handler.do_POST)()
        result, = replies
        return result

    return request


def test_source_gap_keeps_cards_and_excludes_closed_until_recovery(request_api, monkeypatch):
    from atlas import claude_live, codex_live

    monkeypatch.setattr(server.time, "monotonic", lambda: 0.5)
    first = make_card("claude", CLAUDE, pid=4101, status="waiting", activity="waiting", queued=[{"text": "last known"}])
    other = make_card("codex", CODEX, status="busy", activity="busy")
    monkeypatch.setattr(claude_live, "list_live", lambda *_: Poll([first]))
    monkeypatch.setattr(codex_live, "poll_live", lambda *_: Poll([other]))
    monkeypatch.setattr(live_processes, "process_table", lambda: {4101: (1, "birth", "fixture")})
    with db.connect() as conn:
        ts = datetime.now(timezone.utc).isoformat()
        conn.executemany("INSERT INTO sessions(session_id, source_path, agent, session_kind, last_activity_at)"
                         " VALUES (?, ?, ?, 'interactive', ?)",
                         [(CLAUDE, "/fixture/active", "claude", ts), (CLOSED, "/fixture/closed", "claude", ts)])
    assert request_api("/api/active")[1]["poll_health"]["claude"] is True

    def fail(*_args):
        raise OSError("fixture process poll failed")

    monkeypatch.setattr(claude_live, "list_live", fail)
    other.update(status="idle", activity="idle")
    server._invalidate_active()
    code, failed = request_api("/api/active")
    assert code == 200 and failed["poll_health"]["claude"] is False and failed["poll_health"]["codex"] is True
    stale, healthy = failed["sessions"]
    assert {k: stale[k] for k in first} == first
    assert stale["stale"] is True and not any(stale["eligibility"].values())
    assert healthy["status"] == "idle" and healthy["eligibility"]["reply"] is True
    assert failed["recent_closed"] == []

    monkeypatch.setattr(claude_live, "list_live", lambda *_: Poll([]))
    server._invalidate_active()
    _, recovered = request_api("/api/active")
    assert recovered["poll_health"]["claude"] is True
    assert [s["session_id"] for s in recovered["sessions"]] == [CODEX]
    assert {s["session_id"] for s in recovered["recent_closed"]} == {CLAUDE, CLOSED}


@pytest.mark.parametrize("closed_by", ["tab", "process", "defunct", "pid_reuse", "expiry"])
def test_unsuccessful_poll_result_retains_only_recent_open_cards(atlas_env, monkeypatch, closed_by):
    from atlas import opencode_live, opencode_tabs

    table = {4101: (1, "birth", "fixture")}
    tabs = {SERVICE: 4101}
    last = make_card("opencode", SERVICE, pid=4101, status="busy", activity="busy")
    now = [100.0]
    monkeypatch.setattr(active.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(opencode_tabs, "active_tabs", lambda _: tabs)
    monkeypatch.setattr(opencode_live, "list_live", lambda *_, **_options: [last])
    with db.connect() as conn:
        previous = active.list_active(conn, table=table)
        def fail(*_args):
            raise RuntimeError("fixture poll failure")
        monkeypatch.setattr(opencode_live, "list_live", fail)
        now[0] += 1
        cards = active.list_active(conn, table=table, previous=previous)
        assert cards.health["opencode"] is False
        stale, = [s for s in cards if s["agent"] == "opencode"]
        assert stale["status"] == "busy" and stale["stale"] is True
        now[0] = 110
        cards = active.list_active(conn, table=table, previous=cards)
        assert cards.health["opencode"] is False
        assert [s for s in cards if s["agent"] == "opencode"] == [stale]
        if closed_by == "tab":
            tabs.clear()
        elif closed_by == "process":
            table.clear()
        elif closed_by == "defunct":
            table[4101] = (1, "birth", "<defunct>")
        elif closed_by == "pid_reuse":
            table[4101] = (1, "another birth", "fixture")
        else:
            now[0] = 100 + active.STALE_SECONDS
        dropped = active.list_active(conn, table=table, previous=cards)
        assert not any(s["agent"] == "opencode" for s in dropped)
        tabs[SERVICE] = 4101
        table[4101] = (1, "birth", "fixture")
        assert not any(s["agent"] == "opencode" for s in active.list_active(conn, table=table, previous=dropped))


def test_failed_source_skips_background_jobs(request_api, monkeypatch):
    monkeypatch.setattr(claude_live, "list_live", lambda *_: Poll([], healthy=False))
    seen = []
    monkeypatch.setattr(active, "background_jobs", lambda _conn, *, kinds: seen.extend(kinds) or [{"agent": "claude"}])
    assert request_api("/api/active")[1]["background_jobs"] == []
    assert seen == []


@pytest.mark.parametrize("verifying", [False, True])
def test_stopped_or_verifying_service_is_a_healthy_open_tab_observation(request_api, monkeypatch, verifying):
    from concurrent.futures import Future

    from atlas import opencode_live, opencode_tabs

    state = opencode_live.LiveService()
    monkeypatch.setattr(opencode_live, "_live", state)
    closed = "ses_" + "x" * 26
    table = {4101: (1, "birth", "fixture"), 4102: (1, "birth", "fixture")}
    tabs = {SERVICE: 4101, closed: 4102}
    monkeypatch.setattr(live_processes, "process_table", lambda: table)
    monkeypatch.setattr(opencode_tabs, "active_tabs", lambda _: tabs)
    monkeypatch.setattr(state, "active", lambda _: None)
    if verifying:
        state._verification = Future()
    assert request_api("/api/active")[1]["count"] == 2
    del tabs[closed]  # A still-running process is no longer an open service tab.
    server._invalidate_active()
    code, payload = request_api("/api/active")
    assert code == 200 and payload["poll_health"]["opencode"] is True
    assert payload["service_available"] == {"opencode": False} and payload["opencode_poll_ok"] is False
    card, = payload["sessions"]
    assert card["session_id"] == SERVICE and card["status"] == "idle" and not card.get("stale")
    assert card["service"] == {key[len("opencode_"):]: value
                               for key, value in card.items() if key.startswith("opencode_")}
    assert card["service"]["verifying"] is verifying and card["service"]["running"] is None
    assert card["eligibility"]["reply"] is False


def test_opencode_move_preserves_native_error(request_api, monkeypatch):
    from atlas.messages import msg

    monkeypatch.setattr(live_processes, "process_table", lambda: {4101: (1, "birth", "fixture")})
    for path in ("/api/relocate", "/api/session/move"):
        for pid, reason in [(4101, "relocate.foreign_pid"), (4102, "relocate.ended")]:
            assert request_api(path, {"kind": "opencode", "agent": "opencode", "session_id": SERVICE, "pid": pid},
                               {"X-Atlas-Lang": "en"}) == (400, {"error": msg(reason, lang="en")})


def test_catalog_ready_ignores_stale_cards(atlas_env, monkeypatch):
    table = {4101: (1, "birth", "fixture")}
    card = make_card("claude", CLAUDE, pid=4101, catalog_pending=True)
    monkeypatch.setattr(claude_live, "list_live", lambda *_: Poll([card]))
    with db.connect() as conn:
        previous = active.list_active(conn, table=table)
        previous.catalog_requested.clear()
        monkeypatch.setattr(claude_live, "list_live", lambda *_: Poll([], healthy=False))
        called = []
        found = active.list_active(conn, table=table, previous=previous, on_catalog_ready=lambda: called.append(True))
    assert found[0]["stale"] and found[0]["catalog_pending"]
    assert not called and found.catalog_requested == set()


def test_unreadable_claude_file_skipped_by_poll_and_native_guard(request_api, tmp_path, monkeypatch):
    import builtins

    from atlas.agent_claude import is_running

    monkeypatch.setenv("ATLAS_CLAUDE_SESSIONS", str(tmp_path))
    monkeypatch.setattr(live_processes, "process_table", lambda: {4101: (1, "birth", "fixture")})
    row = {"pid": 4101, "sessionId": CLAUDE, "kind": "interactive", "status": "idle"}
    (tmp_path / "live.json").write_text(json.dumps(row))
    (tmp_path / "denied.json").write_text(json.dumps({**row, "sessionId": CLOSED}))
    (tmp_path / ".hidden.json").write_text(json.dumps({**row, "sessionId": CODEX}))

    def read(path, *args, **kwargs):
        if str(path).endswith("denied.json"):
            raise PermissionError("fixture cannot open one process file")
        return builtins.open(path, *args, **kwargs)

    monkeypatch.setattr(claude_live, "open", read, raising=False)
    code, payload = request_api("/api/active")
    assert code == 200 and payload["poll_health"]["claude"] is True
    assert [s["session_id"] for s in payload["sessions"]] == [CLAUDE]
    assert is_running(CLAUDE) and not is_running(CLOSED) and not is_running(CODEX)


def test_card_rejects_undeclared_fields():
    with pytest.raises(ValueError, match="wating_for"):
        make_card("codex", CODEX, wating_for="typo")


def test_server_eligibility_distinguishes_agent_and_pending_cards(request_api, monkeypatch):
    from atlas import codex_live

    pending = make_card("codex", "pending-codex-4101", pending=True)
    monkeypatch.setattr(claude_live, "list_live", lambda *_: Poll([make_card("claude", CLAUDE)]))
    monkeypatch.setattr(codex_live, "poll_live", lambda *_: Poll([make_card("codex", CODEX), pending]))
    _, payload = request_api("/api/active")
    claude, codex, pending = [s["eligibility"] for s in payload["sessions"]]
    assert claude["commands"] and claude["plan"]
    assert codex["commands"] and not codex["plan"]
    assert pending["reply"] and pending["terminal"] and not pending["commands"]


def test_active_route_checks_request_before_dispatch(request_api, monkeypatch):
    from atlas import opencode_live_actions

    calls = []

    def native(operation, body):
        calls.append((operation, body["session_id"]))
        return {"ok": True}

    monkeypatch.setattr(opencode_live_actions, "run", native)
    body = {"kind": "opencode", "session_id": SERVICE}
    for path, data, headers, expected in (
        ("/api/active/stop", body, {"Host": "invalid"}, 403),
        ("/api/active/stop", body, {"Origin": "http://localhost:1"}, 403),
        ("/api/active/stop", body, {"X-Atlas-Token": ""}, 403),
        ("/api/active/stop", body, {"Sec-Fetch-Mode": "cors"}, 410),
        ("/api/active/stop", body, {"X-Atlas-Page": "0"}, 410),
        ("/api/active/stop", {"session_id": SERVICE}, {}, 400),
        ("/api/active/stop", {**body, "agent": "codex"}, {}, 400),
        ("/api/active/stop", {"session_id": CODEX, "kind": "codex"}, {}, 400),
        ("/api/active/write_title", body, {}, 404),
        ("/api/session/write_title", body, {}, 404),
    ):
        code, result = request_api(path, data, headers)
        assert code == expected
        if code == 410:
            assert result["state"] == "reload" and "reload" in result["error"]
        assert calls == []
    assert request_api("/api/active/stop", body, {"X-Atlas-Page": card_routes.PAGE_PROTOCOL}) == (200, {"ok": True})
    assert calls == [("stop", SERVICE)]


def test_generic_route_preserves_legacy_error_and_rechecks_native_target(request_api, monkeypatch):
    from atlas import opencode_live_actions

    calls = []

    def check(operation, body):
        calls.append((operation, body["generation"]))
        raise StaleGeneration()

    monkeypatch.setattr(opencode_live_actions, "run", check)
    body = {"session_id": SERVICE, "generation": "fixture-generation"}
    code, legacy = request_api("/api/opencode/active/permission", body)
    assert code == 409 and legacy["state"] == "live_stale" and legacy["reason"] == "generation_changed"
    assert request_api("/api/active/permission", {**body, "kind": "opencode"}) == (code, legacy)
    assert calls == [("permission", "fixture-generation")] * 2


def test_limits_map_preserves_legacy_keys_and_can_add_sources(request_api, monkeypatch):
    from atlas import codex_live, limits

    monkeypatch.setattr(limits, "read_limits", lambda: {"source": "statusline"})
    monkeypatch.setattr(codex_live, "limits", lambda *, live: {"source": "own", "live": live})
    status, data = request_api("/api/limits")
    assert status == 200
    assert data == {"limits": {"source": "statusline"}, "codex_limits": {"source": "own", "live": True},
                    "limits_by_agent": {"claude": {"source": "statusline"}, "codex": {"source": "own", "live": True}}}


def test_page_capability_fixture_matches_production_registration():
    fixture = Path(__file__).with_name("fixtures") / "active-page-registry.json"
    assert agents.page_registry() == json.loads(fixture.read_text())


@pytest.mark.parametrize("old_version", [None, "obsolete"])
def test_stale_browser_rename_requests_reload_before_writing(request_api, write_session, old_version):
    transcript = Path(write_session("fixture", [user_text("Original title")], CLAUDE))
    with db.connect() as conn:
        index.index_all(conn)
    original = transcript.read_bytes()
    body = {"session_id": CLAUDE, "title": "After rename", "to_claude": True}
    headers = {"Sec-Fetch-Mode": "cors", **({"X-Atlas-Page": old_version} if old_version else {})}
    code, response = request_api("/api/rename", body, headers)
    assert code == 410 and response["state"] == "reload"
    assert transcript.read_bytes() == original
    with db.connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM user_overrides WHERE session_id=?", (CLAUDE,)).fetchone()[0] == 0
    code, _ = request_api("/api/rename", body, {**headers, "X-Atlas-Page": card_routes.PAGE_PROTOCOL})
    assert code == 200 and b"After rename" in transcript.read_bytes()


def test_claude_unreadable_directory_does_not_report_empty(request_api, monkeypatch):
    from atlas import claude_live, codex_live

    monkeypatch.setattr(codex_live, "poll_live", lambda *_: Poll([]))
    monkeypatch.setattr(live_processes, "process_table", lambda: {})
    read = claude_live.os.listdir

    def denied(path):
        if path == claude_live.session_directory():
            raise PermissionError("fixture cannot list process files")
        return read(path)

    monkeypatch.setattr(claude_live.os, "listdir", denied)
    assert request_api("/api/active")[1]["poll_health"]["claude"] is False


def test_failed_process_command_is_a_poll_error(monkeypatch):
    from subprocess import CalledProcessError, CompletedProcess

    def run(*_args, **kwargs):
        if kwargs.get("check"):
            raise CalledProcessError(1, ["ps"])
        return CompletedProcess(["ps"], 1, stdout="")

    monkeypatch.setattr(live_processes.subprocess, "run", run)
    with pytest.raises(CalledProcessError):
        live_processes.process_table()
