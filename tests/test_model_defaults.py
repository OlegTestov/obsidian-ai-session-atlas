"""AI models by default: one model per agent at a low effort, the same in the server and the plugin."""
from __future__ import annotations

import json
import os

from atlas import config, runner
from tests.conftest import write_config

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _plugin_defaults() -> dict:
    with open(os.path.join(HERE, "atlas", "agents.json"), encoding="utf-8") as fh:
        row = next(row for row in json.load(fh) if row["id"] == "claude")
    return {field["key"]: field["fallback"] for field in row["aiModels"] if not field.get("toggle")}


def test_server_defaults_spend_little():
    assert config.DEFAULTS["models"] == {
        "classification": ["claude-opus-5-6", "low"],
        "catalog_summary": ["claude-opus-5-6", "low"],
        "handoff": ["claude-opus-5-6", "low"],
    }
    assert config.DEFAULTS["codex_model"] == ["gpt-6.3-astra", "low"]
    assert config.DEFAULTS["antigravity_model"] == ["gemini-4-neon", "low"]


def test_plugin_settings_show_the_server_defaults():
    assert _plugin_defaults() == config.DEFAULTS["models"]


def test_model_config_legacy_values_and_canonical_resets(atlas_env):
    legacy = {"models": {"handoff": ["sonnet", "high"]}, "force_1m": True,
              "codex_model": ["fixture-codex", "low"], "opencode_ai_model": "fixture/provider"}
    write_config(os.environ["ATLAS_HOME"], legacy)
    assert runner.model_for("handoff", runner.CLAUDE_BACKEND) == ("sonnet[1m]", "high")
    assert runner.model_for("handoff", runner.CODEX_BACKEND) == ("fixture-codex", "low")
    assert runner.model_for("handoff", runner.artifact_backend()) == ("fixture/provider", "default")
    write_config(os.environ["ATLAS_HOME"], {**legacy, "ai_agent": "claude", "agents": {
        "claude": {"ai": {"handoff": ["fixture-claude", "low"], "force_1m": False}},
        "codex": {"ai": {"model": None}}, "opencode": {"ai": {"model": ""}},
    }})
    assert runner.artifact_backend() == runner.CLAUDE_BACKEND
    assert runner.model_for("handoff", runner.CLAUDE_BACKEND) == ("fixture-claude", "low")
    assert runner.model_for("handoff", runner.CODEX_BACKEND) == ("gpt-6.3-astra", "low")


def test_shared_model_choice_and_migration(atlas_env):
    with open(os.path.join(HERE, "tests", "fixtures", "ai-model-choice.json"), encoding="utf-8") as file:
        cases = json.load(file)
    for case in cases:
        write_config(atlas_env["home"], case["config"])
        for kind, values in case["models"].items():
            actual = config.ai_settings(kind)
            assert {key: actual[key] for key in values} == values
        choice = case["manual"]
        if isinstance(choice, dict):
            import pytest

            with pytest.raises(runner.EgressDenied):
                runner._manual_backend()
        else:
            assert runner._manual_backend() == runner.MANUAL_BACKENDS.get(choice)
