"""Cross-agent import must use the verified local service, with no automatic prompt."""
import json
import shutil
import sqlite3
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace

import pytest

from atlas import actions, agent_opencode, agents, convert, index, opencode_service
from tests import xresume_corpus as X
from tests.test_xresume import corpus  # noqa: F401


@pytest.mark.parametrize("source", [X.CLAUDE_ID, X.CODEX_ID])
def test_service_import(corpus, monkeypatch, source):  # noqa: F811
    conn = corpus["conn"]
    calls = []

    def send(method, route, body, **options):
        calls.append((method, route, body))
        return {"data": body["info"]}

    def client(_):
        return SimpleNamespace(version=opencode_service.TESTED_VERSION, call=send,
                               require_database=lambda path: calls.append(path))

    monkeypatch.setattr(opencode_service, "ensure", lambda: None)
    monkeypatch.setattr(opencode_service, "Client", client)
    assert convert.plan(conn, source, "opencode")["folder"] == str(agent_opencode.data_home())
    assert calls == []
    r = convert.resume_with(conn, source, "opencode")
    database, (method, route, payload) = calls
    assert database == agent_opencode.data_home() / "opencode.db"
    assert (method, route) == ("POST", "experimental/session/import")
    sid = r["session_id"]
    assert agents.valid_id("opencode", sid) and payload["info"]["id"] == sid
    assert payload["info"]["title"] == r["title"]
    assert payload["location"] == {"directory": corpus["cwd"]}
    assert r["launch"] == {"agent": "opencode", "mode": "resume", "cwd": corpus["cwd"], "sessionId": sid}
    turns = payload["messages"]
    assert source in turns[0]["text"] and turns[-1]["type"] == "idle"
    assert any(m["type"] == "assistant" and m["content"][0]["type"] == "text" for m in turns)
    assert len({m["id"] for m in turns}) == len(turns)
    assert not any(secret in str(payload) for secret in X.SECRETS)
    assert conn.execute("SELECT source_session_id FROM conversions WHERE session_id=?", (sid,)).fetchone()[0] == source


def test_wrong_profile_never_receives_conversation(corpus, monkeypatch):  # noqa: F811
    def reject(_):
        raise opencode_service.ServiceError("profile")

    monkeypatch.setattr(opencode_service, "ensure", lambda: None)
    client = SimpleNamespace(version=opencode_service.TESTED_VERSION, require_database=reject)
    monkeypatch.setattr(opencode_service, "Client", lambda _: client)
    with pytest.raises(convert.ConvertError):
        convert.resume_with(corpus["conn"], X.CLAUDE_ID, "opencode")
    assert not corpus["conn"].execute("SELECT * FROM conversions").fetchall()


@pytest.mark.parametrize("saved", [True, False])
def test_import_lost_reply(corpus, monkeypatch, tmp_path, saved):  # noqa: F811
    home = tmp_path / "profile"
    home.mkdir()
    path = home / "opencode.db"
    shutil.copyfile(Path(__file__).parent / "fixtures" / "opencode" / "opencode.db", path)
    monkeypatch.setenv("ATLAS_OPENCODE_HOME", str(home))
    attempts = []

    def send(method, route, body, **options):
        sid = body["info"]["id"]
        attempts.append(sid)
        if saved:
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("UPDATE session_v2 SET id=?, directory=? WHERE title='OpenCode fixture empty'",
                           (sid, corpus["cwd"]))
                db.executemany("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)", [
                    (m["id"], sid, m["type"], seq, 1000, 1000, json.dumps(m))
                    for seq, m in enumerate(body["messages"])
                ])
        raise opencode_service.ServiceError("request_failed", dispatched=True)

    monkeypatch.setattr(opencode_service, "ensure", lambda: None)
    client = SimpleNamespace(version=opencode_service.TESTED_VERSION, call=send,
                             require_database=lambda path: None)
    monkeypatch.setattr(opencode_service, "Client", lambda _: client)
    conn = corpus["conn"]
    if saved:
        sid = convert.resume_with(conn, X.CLAUDE_ID, "opencode")["session_id"]
        index.index_all(conn, agent="opencode")
        assert conn.execute("SELECT session_id FROM conversions").fetchone()[0] == sid
        assert not actions.actions_for(conn, sid)["empty"]
        assert not conn.execute("SELECT 1 FROM activity WHERE session_id=?", (sid,)).fetchall()
    else:
        with pytest.raises(convert.ConvertError):
            convert.resume_with(conn, X.CLAUDE_ID, "opencode")
        assert not conn.execute("SELECT * FROM conversions").fetchall()
        assert not conn.execute("SELECT * FROM conversion_titles").fetchall()
    assert len(attempts) == 1


def test_unverified_import_api_never_receives_conversation(corpus, monkeypatch):  # noqa: F811
    monkeypatch.setattr(opencode_service, "ensure", lambda: None)
    monkeypatch.setattr(opencode_service, "Client", lambda _: SimpleNamespace(version="2.0.0"))
    with pytest.raises(convert.ConvertError):
        convert.resume_with(corpus["conn"], X.CLAUDE_ID, "opencode")
    assert not corpus["conn"].execute("SELECT * FROM conversions").fetchall()
