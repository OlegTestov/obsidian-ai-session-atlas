"""AI features through `agy --print` (a stand-in agy): isolation, the model for the plan, and who runs what."""
from __future__ import annotations

import json
import os
import subprocess
import sys

import pytest

from atlas import antigravity_exec, autoclassify, codex_exec, config, db, index, runner
from tests.conftest import user_text, write_config
from tests.test_harness_identity import _request

SCRIPT = r'''
import json, os, sys
home, args = os.environ["HOME"], sys.argv[1:]
mode = os.environ.get("AGY_MODE", "")
hooks = json.load(open(home + "/.gemini/config/hooks.json"))
with open(os.environ["AGY_LOG"], "a") as fh:
    fh.write(json.dumps({"args": args, "home": home, "cwd": os.getcwd(), "hooks": hooks,
        "keychain": os.path.realpath(home + "/Library/Keychains"),
        "stdin": "" if args == ["models"] else sys.stdin.read()}) + "\n")
if args == ["models"]:
    if mode == "no_list":
        sys.exit(1)
    print("gemini-helium-low\tGemini Helium (Low)")
    if mode != "free":
        print("gemini-4-neon-low\tGemini Neon (Low)")
elif mode == "login":
    print("Error: authentication required", file=sys.stderr); sys.exit(1)
elif mode == "error":
    print(json.dumps({"status": "ERROR", "error": "quota exceeded for today"})); sys.exit(1)
elif mode == "empty":
    print(json.dumps({"status": "SUCCESS", "response": " "}))
else:
    print(json.dumps({"status": "SUCCESS", "response": " ready \n"}))
'''


@pytest.fixture
def agy(tmp_path, monkeypatch):
    script, log = tmp_path / "agy", tmp_path / "agy.log"
    script.write_text(f"#!{sys.executable}\n{SCRIPT}")
    script.chmod(0o755)
    monkeypatch.setenv("ATLAS_ANTIGRAVITY_BIN", str(script))
    monkeypatch.setenv("AGY_LOG", str(log))
    antigravity_exec._models.clear()
    return lambda: [json.loads(x) for x in log.read_text().splitlines()] if log.exists() else []


@pytest.fixture
def only(monkeypatch):
    """Which of the other two agents are installed."""
    def choose(claude=False, codex=False):
        monkeypatch.setattr(runner, "has_claude", lambda: claude)
        monkeypatch.setattr(runner.codex_app, "find_codex", lambda: "/bin/codex" if codex else None)
    choose()
    return choose


def test_a_request_runs_in_an_empty_home_with_every_tool_refused(atlas_env, agy, only):
    prompt = "--private text " + "x" * 300
    assert runner.run_isolated(prompt, model="gemini-4-neon", effort="low") == "ready"
    run, = agy()
    assert run["stdin"] == prompt and prompt not in run["args"]
    assert run["home"] != os.path.expanduser("~") and not os.path.exists(run["home"])   # deleted after the run
    assert os.path.realpath(run["cwd"]).startswith(os.path.realpath(run["home"]))
    assert run["keychain"] == os.path.realpath(os.path.expanduser("~/Library/Keychains"))
    hook, = run["hooks"]["atlas"]["PreToolUse"]
    assert hook["matcher"] == "*"
    answer = subprocess.run(["sh", "-c", hook["hooks"][0]["command"]], capture_output=True, text=True, check=True)
    assert json.loads(answer.stdout)["decision"] == "deny"
    rules = json.loads(run["args"][run["args"].index("--settings") + 1])["permissions"]
    assert {"read_file(*)", "write_file(*)", "command(*)", "read_url(*)", "mcp(*)"} <= set(rules["deny"])
    assert run["args"][run["args"].index("--model") + 1] == "gemini-4-neon"
    assert run["args"][run["args"].index("--effort") + 1] == "low"


@pytest.mark.parametrize("mode,model", [("", "gemini-4-neon"), ("free", "gemini-helium"), ("no_list", "gemini-4-neon")])
def test_neon_when_the_plan_has_it_and_helium_otherwise(atlas_env, agy, only, monkeypatch, mode, model):
    monkeypatch.setenv("AGY_MODE", mode)
    for kind in ("classification", "catalog_summary", "handoff"):
        assert runner.model_for(kind, runner.ANTIGRAVITY_BACKEND) == (model, "low")


def test_a_model_from_the_settings_is_kept(atlas_env, agy, only, monkeypatch):
    monkeypatch.setenv("AGY_MODE", "free")
    write_config(str(atlas_env["home"]), {"antigravity_model": ["gemini-4-hydrogen", "max"]})
    assert runner.model_for("handoff", runner.ANTIGRAVITY_BACKEND) == ("gemini-4-hydrogen", "xhigh")
    assert agy() == []


@pytest.mark.parametrize("mode,reason", [("login", "agy"), ("error", "quota exceeded"), ("empty", "Antigravity")])
def test_a_failure_brings_its_reason(atlas_env, agy, only, monkeypatch, mode, reason):
    monkeypatch.setenv("AGY_MODE", mode)
    with pytest.raises(RuntimeError, match=reason):
        runner.run_isolated("p", model="gemini-4-neon", effort="low")


def test_text_agy_would_cut_is_refused_and_budgets_stay_below(atlas_env, agy, only):
    with pytest.raises(runner.PromptTooLong):
        runner.run_isolated("я" * 100_000, model="gemini-4-neon", effort="low")
    assert agy() == []
    for kind in ("handoff", "catalog_summary"):
        assert runner.budget_chars(kind, backend_name=runner.ANTIGRAVITY_BACKEND) * 3 < antigravity_exec.MAX_BYTES


@pytest.mark.parametrize("claude,codex,expected", [
    (True, True, runner.CLAUDE_BACKEND), (False, True, runner.CODEX_BACKEND),
    (False, False, runner.ANTIGRAVITY_BACKEND),
])
def test_auto_takes_the_first_installed(atlas_env, agy, only, claude, codex, expected):
    only(claude, codex)
    assert runner.backend() == expected
    assert runner.readiness() == {"classify": True, "artifacts": True}


def test_no_agent_means_waiting_and_nothing_is_sent(atlas_env, only):
    assert runner.readiness() == {"classify": False, "artifacts": False}
    with pytest.raises(runner.NoAIAgent, match="Claude Code, Codex"):
        runner.run_isolated("p")
    conn = db.connect()
    db.set_meta(conn, autoclassify.KEY_ENABLED, "1")
    conn.commit()
    assert "Antigravity" in autoclassify.status(conn)["paused"]
    assert autoclassify.tick(conn) is None


def test_without_an_agent_the_server_says_what_to_install_and_the_catalog_works(atlas_env, only, write_session):
    write_config(str(atlas_env["home"]), {"llm_enabled": True})
    config.reset()
    write_session("p", [user_text("searchneedle")])
    conn = db.connect()
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    sid = conn.execute("SELECT session_id FROM sessions").fetchone()[0]
    for path, body in (("/api/preview", {"session_id": sid, "artifact_kind": "catalog_summary"}),
                       ("/api/classify/preview", {}), ("/api/auto-classify", {"enabled": True})):
        status, answer = _request(path, body)
        assert status == 400 and "Antigravity" in answer["error"], (path, status, answer)
    for path in ("/api/facets", "/api/index-status"):
        status, answer = _request(path)
        assert status == 200 and answer["ai_ready"] == {"classify": False, "artifacts": False}
    assert _request(f"/api/session/{sid}")[0] == 200


def test_a_chosen_agent_that_is_missing_is_not_ready(atlas_env, only):
    only(claude=True)
    write_config(str(atlas_env["home"]), {"ai_agent": "codex"})
    assert runner.readiness() == {"classify": False, "artifacts": False}
    write_config(str(atlas_env["home"]), {"ai_agent": "codex", "manual_ai_agent": "claude"})
    assert runner.readiness() == {"classify": False, "artifacts": True}


def test_codex_uses_astra_unless_the_settings_name_another(atlas_env):
    assert codex_exec.model_for("handoff") == ("gpt-6.3-astra", "low")
    write_config(str(atlas_env["home"]), {"codex_model": ["default", "medium"]})
    config.reset()
    assert codex_exec.model_for("handoff") == ("default", "medium")
