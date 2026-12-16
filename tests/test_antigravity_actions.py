"""Catalog action requests in process, with synthetic logs and a recording terminal."""
import os
from contextlib import closing
from pathlib import Path
from unittest.mock import Mock

import pytest

from atlas import actions, agents, autoclassify, catchup, classify, cli, db, enrich, index, runner
from tests.test_antigravity import SID, conversation
from tests.test_harness_identity import _request


@pytest.fixture
def terminal(monkeypatch):
    calls = []

    def record(cwd, command):
        calls.append((cwd, command))
        return True, "ok"

    monkeypatch.setattr(actions, "open_in_terminal", record)
    return calls


@pytest.fixture
def catalog(atlas_env, tmp_path, monkeypatch, terminal):
    agent = agents.ANTIGRAVITY
    work = (tmp_path / "example folder").resolve()
    work.mkdir()
    path = conversation(Path(os.environ["ATLAS_ANTIGRAVITY_HOME"]), work)
    monkeypatch.setattr(catchup, "catch_up", lambda **kwargs: False)
    with closing(db.connect()) as conn:
        assert index.index_all(conn, agent=agent)["indexed"] == 1
    return agent, str(work), terminal, path


def test_catalog_resume_and_feed(catalog):
    agent, cwd, calls, _ = catalog
    status, card = _request(f"/api/session/{SID}?agent={agent}")
    assert status == 200, card
    assert card["state"]["last_prompt"] == "searchneedle"
    info = card["actions"]
    assert info["resume_launch"] == {"agent": agent, "mode": "resume", "cwd": cwd, "sessionId": SID}
    assert info["can_open_terminal"]
    assert info["fork_launch"] is info["fork_command"] is None
    status, feed = _request(f"/api/active/feed?kind={agent}&session_id={SID}")
    assert status == 200, feed
    assert feed["turns"][0]["prompt"] == "searchneedle"
    command = info["resume_command"]
    # The catalog sends only the id and command. The indexed owner controls dispatch.
    assert _request("/api/terminal", {"session_id": SID, "command": command}) == (
        200, {"ok": True, "message": "ok"})
    assert calls == [(cwd, command)]


def test_terminal_rejects_fork_and_stale_command(catalog):
    agent, _, calls, _ = catalog
    body = {"session_id": SID, "agent": agent}
    status, error = _request("/api/terminal", dict(body, fork=True))
    assert status == 400 and "fork" in error["error"]
    status, response = _request("/api/terminal", dict(body, command="stale"))
    assert status == 409
    assert response["command"].endswith(SID)
    assert not calls


def test_terminal_still_accepts_supported_fork(atlas_env, tmp_path, terminal):
    with closing(db.connect()) as conn, conn:
        conn.execute("INSERT INTO sessions(session_id, source_path, agent, cwd_last) VALUES (?, ?, 'codex', ?)",
                     (SID, str(tmp_path / "synthetic.jsonl"), str(tmp_path)))
        command = actions.actions_for(conn, SID)["fork_command"]
    assert command.endswith("codex fork " + SID)
    for fields in ({"fork": True}, {"command": command}):
        assert _request("/api/terminal", {"session_id": SID, **fields})[0] == 200
    assert terminal == [(str(tmp_path), command)] * 2


def test_catalog_requires_terminal_and_resume_support(catalog, monkeypatch):
    agent, _, _, _ = catalog
    supports = agents.supports
    monkeypatch.setattr(agents, "supports", lambda kind, op: op != "terminal_launch" and supports(kind, op))
    with closing(db.connect()) as conn:
        info = actions.actions_for(conn, SID)
        assert info["resume_command"] and not info["can_open_terminal"]
        monkeypatch.setattr(agents, "launch_modes", lambda kind: ["new"])
        info = actions.actions_for(conn, SID)
        assert info["agent"] == agent
        assert info["resume_command"] is info["resume_launch"] is None


def test_missing_workdir_disables_terminal(catalog):
    agent, cwd, calls, _ = catalog
    Path(cwd).rmdir()
    status, card = _request(f"/api/session/{SID}?agent={agent}")
    assert status == 200, card
    assert not card["actions"]["can_open_terminal"]
    assert card["actions"]["resume_command"] is None
    assert _request("/api/terminal", {"session_id": SID})[0] == 400
    assert not calls


def test_missing_transcript_before_reindex(catalog):
    agent, _, calls, path = catalog
    path.unlink()
    status, card = _request(f"/api/session/{SID}?agent={agent}")
    assert status == 200 and card["agent"] == agent
    assert card["state"] is None
    assert _request(f"/api/prompts/{SID}?agent={agent}") == (200, {"prompts": []})
    assert _request(f"/api/active/feed?kind={agent}&session_id={SID}")[0] == 404
    assert not calls


def test_conversion_preview_is_read_only_and_one_way(catalog):
    agent, cwd, calls, path = catalog
    before = path.read_bytes()
    body = {"session_id": SID, "agent": agent, "target_agent": "claude"}
    status, plan = _request("/api/resume-with/plan", body)
    assert status == 200, plan
    assert plan["messages"] and plan["cwd"] == cwd
    body["target_agent"] = "unknown-cli"
    assert _request("/api/resume-with/plan", body)[0] == 400
    assert path.read_bytes() == before
    assert not calls


def test_disallowed_operations_leave_session_intact(catalog):
    agent, _, calls, path = catalog
    before = path.read_bytes()
    body = {"session_id": SID, "kind": agent, "confirmed": True, "title": "changed"}
    for route in ("session/delete-preview", "session/delete", "session/fork",
                  "session/archive", "launch"):
        status, response = _request("/api/" + route, body)
        assert status == 400, (route, response)
    assert not calls
    assert path.read_bytes() == before
    with closing(db.connect()) as conn:
        assert agents.session_agent(conn, SID) == agent
        for table in ("user_overrides", "pending_launches", "jobs"):
            assert not conn.execute(f"SELECT 1 FROM {table}").fetchone()


def test_excluded_from_classification(catalog):
    with closing(db.connect()) as conn:
        assert SID not in classify.pending(conn, include_automation=True)
        assert SID not in dict(autoclassify.candidates(conn, now=2_000_000_000))


def test_explicit_classification_cannot_bypass_source_filter(catalog):
    with closing(db.connect()) as conn, pytest.raises(agents.UnknownAgent):
        classify.build_signal(conn, SID)


def test_artifact_routes_reject_before_backend_selection(catalog, monkeypatch):
    def unexpected_backend():
        pytest.fail("unsupported artifact reached backend selection")

    monkeypatch.setattr(runner, "artifact_backend", unexpected_backend)
    for path in ("/api/preview", "/api/job", "/api/export"):
        status, response = _request(path, {"session_id": SID, "artifact_kind": "catalog_summary"})
        assert status == 400, (path, response)
        assert "AI features" in response["error"]


@pytest.mark.parametrize("kind", ["handoff", "catalog_summary"])
@pytest.mark.parametrize("confirm", [False, True])
def test_cli_rejects_unsupported_artifacts(catalog, monkeypatch, capsys, kind, confirm):
    backend = Mock(return_value=runner.CLAUDE_BACKEND)
    send = Mock(return_value='{"did": "synthetic"}')
    monkeypatch.setattr(runner, "artifact_backend", backend)
    monkeypatch.setattr(runner, "run_isolated", send)
    args = ["handoff", SID, "--kind", kind]
    if confirm:
        args.append("--confirm")
    result = cli.main(args)
    output = capsys.readouterr()

    send.assert_not_called()
    assert "searchneedle" not in output.err
    assert result == cli.EXIT_ERROR and not output.out
    assert "AI features" in output.err
    backend.assert_not_called()
    with closing(db.connect()) as conn:
        for table in ("egress_grants", "jobs", "enrichment"):
            assert not conn.execute(f"SELECT 1 FROM {table}").fetchone()


def test_confirmed_payload_cannot_bypass_artifact_source_check(catalog, monkeypatch):
    send = Mock(return_value='{"did": "synthetic"}')
    monkeypatch.setattr(runner, "run_isolated", send)
    kind, backend = "catalog_summary", runner.CLAUDE_BACKEND
    payload = {"content_hash": "approved", "text": "searchneedle"}
    with closing(db.connect()) as conn:
        runner.grant_egress(conn, SID, payload["content_hash"], kind, backend, runner.model_for(kind, backend)[0])
        with pytest.raises(agents.UnknownAgent, match="AI features"):
            enrich.produce(conn, SID, kind, "job", backend=backend, confirmed_payload=payload)
    send.assert_not_called()


def test_rename_only_changes_the_catalog(catalog):
    agent, _, _, path = catalog
    before = path.read_bytes()
    status, result = _request("/api/session/rename", {"session_id": SID, "kind": agent, "title": "New title"})
    assert status == 200 and result["title"] == "New title", result
    assert result["written_to_transcript"] is False
    assert path.read_bytes() == before
    assert _request(f"/api/session/{SID}?agent={agent}")[1]["title"] == "New title"
