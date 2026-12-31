"""AI features through Antigravity: one `agy --print` per request, isolated like `claude -p` and `codex exec`.

`agy` has no switch for "no tools" or "do not save", and permission rules do not cover its web search and
subagents. A transcript is untrusted text, so each request gets a temporary HOME: a hook there refuses every
tool, your rules, hooks, skills and MCP servers are not in it, and the conversation is deleted with it.
The sign-in still applies: it is in the macOS keychain, linked from the temporary HOME.
"""
from __future__ import annotations

import json
import os
import shutil
import tempfile
import threading
import time

from . import agent_resolver, agents, codex_app, config
from .messages import msg

DEFAULT_MODEL, DEFAULT_EFFORT = "gemini-4-neon", "low"
FREE_MODEL = "gemini-helium"       # Neon comes with paid plans only; Helium is on every plan
EFFORTS = {"max": "xhigh"}         # agy's models go up to xhigh
CANDIDATES = ("~/.local/bin/agy", "/opt/homebrew/bin/agy", "/usr/local/bin/agy")
# agy cuts a prompt at about 190 KB without an error: three bytes per character at worst, plus the template.
MAX_BYTES = 185_000
BUDGET_CHARS = 58_000
MODELS_TTL = 3600.0

REFUSE = """printf '%s' '{"decision":"deny","reason":"Tools are off"}'"""
HOOKS = {"atlas": {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": REFUSE}]}]}}
# The second layer, in case a hook does not run.
SETTINGS = {"permissions": {"allow": [], "ask": [], "deny": [
    "read_file(*)", "write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "mcp(*)"]}}

_lock = threading.Lock()
_models: dict[str, tuple[float, str]] = {}      # binary -> (when, `agy models` output)


class TooLong(RuntimeError):
    """The input would be cut: the caller retries with less (runner.PromptTooLong)."""


def find() -> str | None:
    forced = agent_resolver.forced_bin(agents.ANTIGRAVITY)
    if forced is not None:
        return forced if forced and os.access(forced, os.X_OK) else None
    value, _ = agent_resolver.configured(agents.ANTIGRAVITY, "bin")
    if isinstance(value, str) and value.strip():
        value = os.path.expanduser(value.strip())
        path = value if os.path.isabs(value) else shutil.which(value)
        return path if path and os.access(path, os.X_OK) else None
    for path in [shutil.which("agy"), *(os.path.expanduser(c) for c in CANDIDATES)]:
        if path and os.access(path, os.X_OK):
            return path
    return None


def _home(root: str) -> tuple[dict, str]:
    """(environment, working folder) of an empty HOME that refuses every tool."""
    rules, cwd = os.path.join(root, ".gemini", "config"), os.path.join(root, "work")
    for folder in (rules, cwd, os.path.join(root, "Library")):
        os.makedirs(folder)
    with open(os.path.join(rules, "hooks.json"), "w", encoding="utf-8") as fh:
        json.dump(HOOKS, fh)
    # A link: removing the temporary HOME removes the link, never the keychain.
    os.symlink(os.path.expanduser("~/Library/Keychains"), os.path.join(root, "Library", "Keychains"))
    return dict(os.environ, HOME=root), cwd


def _call(binary: str, args: list[str], timeout: float, prompt: str | None = None):
    root = tempfile.mkdtemp(prefix="atlas-agy-")
    try:
        env, cwd = _home(root)
        return codex_app.run_group([binary, *args], timeout, cwd, input=prompt, env=env)
    finally:
        shutil.rmtree(root, ignore_errors=True)      # agy may still be writing a log there


def _listed(binary: str) -> str:
    """`agy models`: what this account can use. Empty when it cannot be read."""
    with _lock:
        at, text = _models.get(binary, (0.0, ""))
        if text and time.monotonic() - at < MODELS_TTL:
            return text
        try:
            proc = _call(binary, ["models"], 30)
            text = proc.stdout if proc.returncode == 0 else ""
        except (OSError, RuntimeError, ValueError, codex_app.subprocess.TimeoutExpired):
            text = ""
        if text:
            _models[binary] = (time.monotonic(), text)
        return text


def model_for(_artifact_kind: str) -> tuple[str, str]:
    value = config.ai_settings(agents.ANTIGRAVITY)["model"]
    if isinstance(value, (list, tuple)) and len(value) == 2 and all(isinstance(v, str) and v for v in value):
        model, effort = value
    else:
        model, effort = DEFAULT_MODEL, DEFAULT_EFFORT
    binary = find()
    if model == DEFAULT_MODEL and binary:
        listed = _listed(binary)
        if listed and DEFAULT_MODEL not in listed:
            model = FREE_MODEL
    return model, EFFORTS.get(effort, effort)


def argv(model: str, effort: str) -> list[str]:
    return ["--settings", json.dumps(SETTINGS), "--disable-slash-commands", "--model", model, "--effort", effort,
            "--output-format", "json"]          # the prompt goes on stdin, never on the command line


def run(prompt: str, model: str, effort: str, timeout: float) -> str:
    """The model's answer; raises RuntimeError with Antigravity's own reason on failure."""
    binary = find()
    if not binary:
        raise RuntimeError(msg("runner.no_antigravity"))
    if len(prompt.encode("utf-8")) > MAX_BYTES:
        raise TooLong(msg("runner.antigravity_too_long"))
    proc = _call(binary, argv(model, effort), timeout, prompt)
    try:
        data = json.loads(proc.stdout)
    except ValueError:
        data = None
    data = data if isinstance(data, dict) else {}
    text = data.get("response")
    if proc.returncode == 0 and data.get("status") == "SUCCESS" and isinstance(text, str) and text.strip():
        return text.strip()
    detail = str(data.get("error") or (proc.stderr or "").strip() or msg("runner.antigravity_error"))
    if "authentication" in detail.lower():
        detail = msg("runner.antigravity_login")
    raise RuntimeError(detail[:500])
