"""With AI features off, no request reaches the model: neither from a button nor on schedule."""
from __future__ import annotations

import importlib.util
import json
import os
import urllib.error
import urllib.request

import pytest

from atlas import autoclassify, config, db, index, runner
from tests.conftest import user_text, write_config
from tests.test_actions_security import _post

SID = "11111111-1111-1111-1111-111111111111"


def _llm(on: bool) -> None:
    write_config(os.environ["ATLAS_HOME"], {"llm_enabled": on})
    config.reset()


def test_runner_refuses_before_touching_claude(monkeypatch):
    _llm(False)
    monkeypatch.setattr(runner, "find_claude", lambda: pytest.fail("claude must not be looked up"))
    with pytest.raises(runner.LlmDisabled):
        runner.run_isolated("hello")


def test_isolated_runner_refuses_registry_backend_without_dispatch(monkeypatch):
    _llm(True)
    backend = "future-registered-backend"
    monkeypatch.setattr(runner, "RUNNABLE_BACKENDS", {*runner.RUNNABLE_BACKENDS, backend})
    monkeypatch.setitem(runner.BACKEND_AGENTS, backend, "future")
    monkeypatch.setattr(runner, "find_claude", lambda: pytest.fail("unknown backend must not run Claude"))
    with pytest.raises(runner.agents.UnknownAgent, match=backend):
        runner.run_isolated("fixture", backend_name=backend)


def test_manual_agent_choice_without_legacy_registration(monkeypatch):
    get_agent = runner.agents.get

    def without_legacy(kind):
        row = get_agent(kind)
        return {**row, "aiModels": [{key: value for key, value in field.items() if key != "legacyManual"}
                                     for field in row.get("aiModels", ())]}

    monkeypatch.setattr(runner.agents, "get", without_legacy)
    spec = importlib.util.spec_from_file_location("atlas.runner_fixture", runner.__file__)
    reloaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(reloaded)
    monkeypatch.setattr(config, "get", lambda key: None)
    assert reloaded._manual_backend() is None
    monkeypatch.setattr(config, "get", lambda key: "claude")
    assert reloaded._manual_backend() == runner.CLAUDE_BACKEND


def test_default_config_has_llm_on():
    # Buttons with a preview only: the hourly pass has its own switch, off (test_autoclassify).
    os.remove(os.path.join(os.environ["ATLAS_HOME"], "config.json"))
    config.reset()
    assert runner.llm_enabled() is True


@pytest.mark.parametrize("path, body", [
    ("/api/job", {"session_id": SID, "artifact_kind": "handoff", "confirmed": True}),
    ("/api/classify", {"confirmed": True}),
    ("/api/auto-classify", {"enabled": True}),
])
def test_model_routes_answer_403_when_off(live_server, path, body):
    base, token = live_server
    _llm(False)
    with pytest.raises(urllib.error.HTTPError) as exc:
        _post(base + path, body, {"Origin": base, "X-Atlas-Token": token, "X-Atlas-Lang": "en"})
    assert exc.value.code == 403
    assert "AI features are off" in json.loads(exc.value.read())["error"]


def test_turning_auto_classify_off_is_always_allowed(live_server):
    base, token = live_server
    _llm(False)
    r = _post(base + "/api/auto-classify", {"enabled": False},
              {"Origin": base, "X-Atlas-Token": token})
    assert r.status == 200


def test_classify_passes_the_gate_when_on(live_server):
    base, token = live_server
    _llm(True)
    r = _post(base + "/api/classify", {"confirmed": True, "backend": runner.backend()},
              {"Origin": base, "X-Atlas-Token": token})
    assert r.status == 200


@pytest.mark.parametrize("on", [False, True])
def test_facets_tell_the_page_whether_ai_is_on(live_server, on):
    base, _ = live_server
    _llm(on)
    with urllib.request.urlopen(base + "/api/facets", timeout=10) as r:
        assert json.loads(r.read())["llm_enabled"] is on


def test_scheduler_does_nothing_when_off(atlas_env):
    conn = db.connect(os.path.join(str(atlas_env["home"]), "atlas.sqlite3"))
    _llm(True)
    autoclassify.set_enabled(conn, True)
    _llm(False)
    assert autoclassify.tick(conn, now=10**10) is None
    _llm(True)
    assert autoclassify.tick(conn, now=10**10, run=lambda *a, **k: [],
                             summary=lambda *a, **k: None) is not None


def test_unimplemented_registry_backend_is_refused_before_consent(monkeypatch, live_server, write_session):
    _llm(True)
    write_session("fixture", [user_text("Fixture prompt")], session_id=SID)
    with db.connect() as conn:
        index.index_all(conn)
    monkeypatch.setitem(runner.BACKEND_AGENTS, "fixture-cli", "claude")
    monkeypatch.setattr(runner, "artifact_backend", lambda: "fixture-cli")
    monkeypatch.setattr(runner, "find_claude", lambda: pytest.fail("unexpected Claude fallback"))
    monkeypatch.setattr(runner, "grant_egress", lambda *a: pytest.fail("unexpected consent"))
    with pytest.raises(ValueError, match="Unknown AI backend"):
        runner.run_isolated("fixture", backend_name="fixture-cli", before_send=lambda: pytest.fail("unexpected send"))
    base, token = live_server
    with pytest.raises(urllib.error.HTTPError) as exc:
        _post(base + "/api/job", {"session_id": SID, "confirmed": True, "backend": "fixture-cli"},
              {"Origin": base, "X-Atlas-Token": token})
    assert exc.value.code == 400
    assert "Unknown AI backend" in json.loads(exc.value.read())["error"]
