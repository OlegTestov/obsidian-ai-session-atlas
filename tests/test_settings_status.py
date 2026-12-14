"""Live catalog facts used only for settings presentation and restart confirmation."""
import json
import urllib.request

from atlas import actions, autoclassify, db, runner


def test_index_status_reports_queued_and_running_ai_even_without_indexing(live_server):
    base, _ = live_server

    def busy():
        with urllib.request.urlopen(f"{base}/api/index-status", timeout=20) as response:
            return json.load(response).get("ai_busy", False)

    with db.connect() as conn:
        assert not busy()
        job, _ = actions.claim_job(conn, "sample", "handoff", "fixture")
        assert busy()
        actions.set_job_state(conn, job, "running")
        assert busy()
        actions.set_job_state(conn, job, "done")
        assert not busy()


def test_pause_exposes_structured_change_without_changing_the_agent(atlas_env, monkeypatch):
    with db.connect() as conn:
        monkeypatch.setattr(runner, "backend", lambda: runner.CLAUDE_BACKEND)
        original = autoclassify.set_enabled(conn, True)
        monkeypatch.setattr(runner, "backend", lambda: runner.CODEX_BACKEND)
        status = autoclassify.status(conn)
        assert status["agent"] == original["agent"] == "Claude Code"
        assert status["agent_change"] == {"was": "Claude Code", "now": "Codex"}
        assert "Codex" in status["paused"]
        assert not autoclassify.set_enabled(conn, False).get("agent_change")
