"""What leaves the machine and through what. Fail-closed: nothing leaves without explicit permission."""
from __future__ import annotations

import fcntl
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
import time
from contextlib import suppress
from datetime import datetime, timezone
from pathlib import Path

from . import agents, antigravity_exec, codex_app, codex_exec, config, db, prompts
from .messages import msg

EXTRACTOR_VERSION = 1
PREVIEW_TTL_SECONDS = 30 * 60

# Only an explicitly listed backend counts as local. litellm alone does not mean local:
# it routes on to an external provider.
LOCAL_BACKENDS = {"ollama", "lmstudio", "llamacpp"}
EXTERNAL_BACKEND = CLAUDE_BACKEND = "claude-cli"
CODEX_BACKEND = "codex-cli"
ANTIGRAVITY_BACKEND = "antigravity-cli"
OPENCODE_BACKEND = "opencode-service"
OPENCODE_MODEL = re.compile(r"([A-Za-z0-9_.:@+-]{1,160})/([A-Za-z0-9_.:@/+-]{1,180})")
CLAUDE_LIMIT_FALLBACK_MODEL = codex_exec.SOL_MODEL
RUNNABLE_BACKENDS = frozenset(json.loads(Path(__file__).with_name("ai_backends.json").read_text(encoding="utf-8")))
BACKENDS = {kind: backend for kind in agents.all()
            if (backend := agents.get(kind).get("ai_backend")) in RUNNABLE_BACKENDS}
MANUAL_BACKENDS = {**BACKENDS, **{kind: backend for kind in agents.all()
                                if (backend := agents.get(kind).get("manual_ai_backend")) in RUNNABLE_BACKENDS}}
LEGACY_MANUAL = next(((kind, field["key"]) for kind in MANUAL_BACKENDS
                      for field in agents.get(kind).get("aiModels", ()) if field.get("legacyManual")), (None, None))
BACKEND_AGENTS = {backend: kind for kind, backend in MANUAL_BACKENDS.items()}

DEFAULT_MODEL = "claude-opus-5-6"
DEFAULT_EFFORT = "low"

# Models with a 1M window without the `[1m]` suffix, measured by contextWindow in `claude -p` output:
# these report 1 000 000, same as `[1m]`.
NATIVE_1M = {"claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-6"}
WINDOW_1M = 1_000_000
WINDOW_DEFAULT = 200_000


def has_1m_window(model: str) -> bool:
    return model.endswith("[1m]") or model in NATIVE_1M


# Send budget in characters (≈ divide by 4 for tokens). A handoff takes almost the whole window;
# a short description does not need that much.
# Measured on a real session: 2 798 964 characters gave 1 315 799 tokens, i.e. ~2.1 characters
# per token. Dividing by 4, as for English, is wrong: Cyrillic costs twice as much.
CHARS_PER_TOKEN = 2.1

# Budget in tokens, with headroom for the prompt template and the answer (window limit is 1M).
TOKEN_BUDGET = {
    "handoff": 750_000,
    "catalog_summary": 50_000,
}
DEFAULT_TOKEN_BUDGET = 20_000


def budget_chars(artifact_kind: str, scale: float = 1.0, *, backend_name: str | None = None) -> int:
    tokens = TOKEN_BUDGET.get(artifact_kind, DEFAULT_TOKEN_BUDGET)
    # Budgets assume a 1M window; a model with a standard window gets the same share of its own.
    backend_name = backend_name or artifact_backend()
    model, _ = model_for(artifact_kind, backend_name)
    window = WINDOW_1M if has_1m_window(model) else WINDOW_DEFAULT
    chars = int(tokens * window / WINDOW_1M * CHARS_PER_TOKEN * scale)
    if backend_name == ANTIGRAVITY_BACKEND:
        chars = min(chars, int(antigravity_exec.BUDGET_CHARS * scale))
    return chars

# A preview cannot show 3 MB whole: return the head and tail, put the full text in a file.
PREVIEW_HEAD = 6_000
PREVIEW_TAIL = 2_000


def model_label(model: str, backend_name: str) -> str:
    """How the preview names the model: Codex's default has no name of its own."""
    return codex_exec.model_label(model) if _backend_name(backend_name) == CODEX_BACKEND else model


def agent_name(backend_name: str) -> str:
    return agents.label(BACKEND_AGENTS[_backend_name(backend_name)])


def has_claude() -> bool:
    try:
        find_claude()
    except RuntimeError:
        return False
    return True


class InvalidAIAgent(agents.UnknownAgent):
    def __init__(self, choice):
        self.choice = choice
        super().__init__(msg("server.invalid_ai_agent", value=repr(choice)))


class NoAIAgent(InvalidAIAgent):
    """Automatic choice and nothing to choose from: the AI features wait for an agent."""

    def __init__(self):
        self.choice = "auto"
        agents.UnknownAgent.__init__(self, msg("runner.no_agent"))


def configured_agent() -> str:
    choice = config.get("ai_agent")
    if not choice:                          # unset, empty or false meant auto before the registry
        return "auto"
    if not isinstance(choice, str) or (choice != "auto" and choice not in BACKENDS):
        raise InvalidAIAgent(choice)
    return choice


def backend() -> str:
    """Which agent runs the AI features: `ai_agent` in config.json.
    Auto: the first installed of Claude Code, Codex and Antigravity; NoAIAgent when there is none."""
    choice = configured_agent()
    if choice != "auto":
        return BACKENDS[choice]
    for name in (CLAUDE_BACKEND, CODEX_BACKEND, ANTIGRAVITY_BACKEND):
        if installed(name):
            return name
    raise NoAIAgent


def installed(backend_name: str) -> bool:
    if backend_name == CLAUDE_BACKEND:
        return has_claude()
    return bool(antigravity_exec.find() if backend_name == ANTIGRAVITY_BACKEND else codex_app.find_codex())


def readiness() -> dict:
    """Is there an agent to run the AI features: `classify` for topics, `artifacts` for summaries and notes."""
    try:
        classify = installed(backend())
    except InvalidAIAgent:
        classify = False
    try:
        artifacts = classify if (manual := _manual_backend()) is None else \
            manual == OPENCODE_BACKEND or installed(manual)
    except (InvalidAIAgent, EgressDenied):
        artifacts = False
    return {"classify": classify, "artifacts": artifacts}


def _opencode_model_valid(value):
    return isinstance(value, str) and OPENCODE_MODEL.fullmatch(value.strip()) is not None


def _manual_backend() -> str | None:
    choice = config.get("manual_ai_agent")
    kind, key = LEGACY_MANUAL
    value = config.ai_settings(kind)[key] if kind is not None else None
    model_cleared = not value or (isinstance(value, str) and not value.strip())
    if choice == "same":
        return None
    if choice is not None:
        if not isinstance(choice, str) or choice not in MANUAL_BACKENDS:
            raise InvalidAIAgent(choice)
        selected = MANUAL_BACKENDS[choice]
        return None if choice == kind and model_cleared else selected
    if model_cleared:
        return None
    if not _opencode_model_valid(value):
        raise EgressDenied(msg("runner.opencode_model"))
    return MANUAL_BACKENDS[kind]


def artifact_backend() -> str:
    return _manual_backend() or backend()


def artifact_source_enabled(kind):
    backends = agents.get(kind).get("artifact_source_backends", ())
    if not backends or not agents.supports(kind, "artifact_source_manual"):
        return False
    try:
        selected = _manual_backend()
        if selected is None and any(candidate in backends for candidate in BACKENDS.values()):
            selected = backend()
    except (InvalidAIAgent, EgressDenied):
        return False
    return selected in backends and (selected != OPENCODE_BACKEND or
                                     _opencode_model_valid(config.ai_settings(BACKEND_AGENTS[selected])["model"]))


def _backend_name(name: str | None) -> str:
    if name is None:
        return backend()
    if name not in RUNNABLE_BACKENDS or name not in BACKEND_AGENTS:
        raise agents.UnknownAgent(f"Unknown AI backend: {name!r}")
    return name


def _provider_model(_artifact_kind):
    value = config.ai_settings(BACKEND_AGENTS[OPENCODE_BACKEND])["model"]
    if not _opencode_model_valid(value):
        raise EgressDenied(msg("runner.opencode_model"))
    return value.strip(), "default"


def model_for(artifact_kind: str, backend_name: str | None = None) -> tuple[str, str]:
    kind = BACKEND_AGENTS[_backend_name(backend_name)]
    if agents.supports(kind, "ai_model"):
        return agents.operation(kind, "ai_model")(artifact_kind)
    settings = config.ai_settings(kind)
    value = settings.get(artifact_kind, settings.get("model"))
    model, effort = (value if isinstance(value, (list, tuple)) and len(value) == 2
                     and all(isinstance(v, str) and v for v in value) else (DEFAULT_MODEL, DEFAULT_EFFORT))
    if settings.get("force_1m") and not has_1m_window(model):
        model += "[1m]"
    return model, effort

ASSISTANT_SAMPLE = 60


class EgressDenied(RuntimeError):
    pass


class LlmDisabled(EgressDenied):
    """AI features are off in settings: no request goes to the model."""


def llm_enabled() -> bool:
    return config.get("llm_enabled") is True


def require_llm() -> None:
    if not llm_enabled():
        raise LlmDisabled(msg("server.llm_off"))


class PromptTooLong(RuntimeError):
    """The window did not fit after all: the character-based estimate depends on language and content."""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# launchd does not inherit the user's PATH: without this, a server under launchd cannot find
# claude in ~/.local/bin, and classification fails with "claude not found in PATH" on every batch.
CLAUDE_CANDIDATES = (
    "~/.local/bin/claude", "/opt/homebrew/bin/claude", "/usr/local/bin/claude",
)


def find_claude() -> str:
    try:
        configured = config.executable_override("claude_bin")
    except ValueError as exc:
        raise RuntimeError(msg("runner.no_claude", paths=", ".join(CLAUDE_CANDIDATES))) from exc
    if configured:
        return configured
    found = shutil.which("claude")
    if found:
        return found
    for candidate in CLAUDE_CANDIDATES:
        path = os.path.expanduser(candidate)
        if os.access(path, os.X_OK):
            return path
    raise RuntimeError(msg("runner.no_claude", paths=", ".join(CLAUDE_CANDIDATES)))


def runner_cwd() -> str:
    """Separate folder: the compressor's transcript lands under its own slug and the indexer skips it."""
    path = os.path.join(db.atlas_home(), "runner")
    os.makedirs(path, mode=0o700, exist_ok=True)
    return path


def _sample(items: list[str], limit: int) -> list[str]:
    """Evenly across the whole session, not head and tail: the decision usually sits in the middle."""
    if len(items) <= limit:
        return items
    step = len(items) / limit
    return [items[int(i * step)] for i in range(limit)]


def _tail_within(items: list[str], budget: int) -> list[str]:
    """Take from the end while it fits: "the last part of the session" is the tail, not the start."""
    out, used = [], 0
    for text in reversed(items):
        cost = len(text) + 2
        if used + cost > budget:
            break
        out.append(text)
        used += cost
    out.reverse()
    return out


def build_payload(conn: sqlite3.Connection, session_id: str,
                  artifact_kind: str = "handoff", scale: float = 1.0, *,
                  backend_name: str | None = None, prepare_retry: bool = False) -> dict:
    """Exactly the text that will leave the machine.

    Priority order: compaction summaries and user prompts go in whole, since they carry
    the goal and decisions and weigh little. The rest of the budget is filled with assistant
    replies, starting from the end.
    """
    row = conn.execute(
        "SELECT source_path, title, started_at, last_activity_at, cwd_last, branch_last, "
        "human_turns, content_hash, agent FROM sessions WHERE session_id=?", (session_id,)
    ).fetchone()
    if row is None:
        raise LookupError(msg("runner.no_session", sid=session_id))

    op = "artifact_source_manual" if agents.supports(row["agent"], "artifact_source_manual") else "parse_session"
    facts = agents.operation(row["agent"], op)(row["source_path"], session_id)
    files = [r["resolved_path"] for r in conn.execute(
        "SELECT resolved_path FROM session_files WHERE session_id=?", (session_id,))]
    links = [f"{r['kind']}: {r['url']}" for r in conn.execute(
        "SELECT kind, url FROM session_links WHERE session_id=?", (session_id,))]
    tickets = [r["ticket"] for r in conn.execute(
        "SELECT ticket FROM session_tickets WHERE session_id=?", (session_id,))]

    # Labels use the page language: the preview shows exactly the text that will leave the machine.
    header = "\n".join([
        msg("fact.session", sid=session_id),
        msg("fact.title", value=row["title"]),
        msg("fact.period", start=row["started_at"], end=row["last_activity_at"]),
        msg("fact.folder", cwd=row["cwd_last"], branch=row["branch_last"]),
        msg("fact.turns", value=row["human_turns"]),
        msg("fact.tickets", value=", ".join(tickets) or "—"),
        msg("fact.files_n", n=len(files), value=", ".join(files[:80]) or "—"),
        msg("fact.links", value=", ".join(links) or "—"),
    ])

    backend_name = backend_name or artifact_backend()
    budget = budget_chars(artifact_kind, scale, backend_name=backend_name)
    payload = _render_payload(session_id, row["content_hash"], facts, header, budget)
    if prepare_retry:
        budget = budget_chars(artifact_kind, 0.6, backend_name=backend_name)
        payload["trimmed"] = (
            _render_payload(session_id, row["content_hash"], facts, header, budget)
            if payload["chars"] > budget else None
        )
    return payload


def _render_payload(session_id, content_hash, facts, header, budget):
    sections, used = [((msg("payload.header"), 1, len(header)))], len(header)
    blocks = [header]

    def take(title: str, items: list[str], joiner: str = "\n\n") -> None:
        nonlocal used
        if not items:
            return
        kept = _tail_within(items, max(0, budget - used))
        if not kept:
            return
        text = f"\n## {title}\n" + joiner.join(kept)
        blocks.append(text)
        used += len(text)
        sections.append((title, len(kept), len(text)))

    t_summaries, t_prompts = msg("payload.summaries"), msg("payload.prompts")
    t_answers, t_commands = msg("payload.answers"), msg("payload.commands")
    take(t_summaries, facts.summaries)
    take(t_prompts, facts.user_text)
    take(t_answers, facts.assistant_text)
    take(t_commands, facts.commands, joiner="\n")

    text = "\n".join(blocks)
    dropped = {
        "summaries": len(facts.summaries),
        "prompts": len(facts.user_text),
        "answers": len(facts.assistant_text),
        "commands": len(facts.commands),
    }
    kept = {title: count for title, count, _ in sections}
    # "Truncated" means lost pieces, not hitting the budget: commands may not fit
    # even when the total is slightly under the cap.
    truncated = (kept.get(t_summaries, 0) < dropped["summaries"]
                 or kept.get(t_prompts, 0) < dropped["prompts"]
                 or kept.get(t_answers, 0) < dropped["answers"]
                 or kept.get(t_commands, 0) < dropped["commands"])
    return {
        "session_id": session_id,
        "content_hash": content_hash,
        "text": text,
        "chars": len(text),
        "budget": budget,
        "estimated_tokens": int(len(text) / CHARS_PER_TOKEN),
        "truncated": truncated,
        "sections": [{"title": t, "items": c, "chars": n} for t, c, n in sections],
        "totals": dropped,
        "kept": kept,
    }


def sensitivity_of(conn: sqlite3.Connection, session_id: str) -> str:
    override = conn.execute(
        "SELECT sensitivity FROM user_overrides WHERE session_id=?", (session_id,)
    ).fetchone()
    if override and override["sensitivity"]:
        return override["sensitivity"]
    row = conn.execute(
        "SELECT sensitivity_rule FROM sessions WHERE session_id=?", (session_id,)
    ).fetchone()
    return (row["sensitivity_rule"] if row else None) or "unclassified"


def grant_egress(conn: sqlite3.Connection, session_id: str, content_hash: str,
                 artifact_kind: str, backend: str, model: str) -> None:
    conn.execute(
        "INSERT OR REPLACE INTO egress_grants (session_id, content_hash, artifact_kind, "
        "backend, model, granted_at) VALUES (?,?,?,?,?,?)",
        (session_id, content_hash, artifact_kind, backend, model, _now()),
    )
    conn.commit()


def check_egress(conn: sqlite3.Connection, session_id: str, content_hash: str,
                 artifact_kind: str, backend: str, model: str) -> None:
    """The grant is tied to the content state: any append invalidates it."""
    if backend in LOCAL_BACKENDS:
        return
    sensitivity = sensitivity_of(conn, session_id)
    grant = conn.execute(
        "SELECT granted_at FROM egress_grants WHERE session_id=? AND content_hash=? "
        "AND artifact_kind=? AND backend=? AND model=?",
        (session_id, content_hash, artifact_kind, backend, model),
    ).fetchone()
    if grant:
        return
    raise EgressDenied(msg("runner.egress_denied", sensitivity=sensitivity,
                           backend=backend, model=model))


# Above this size, check the flags first with a cheap call: otherwise an error in them
# shows up only after megabytes are sent.
PREFLIGHT_ABOVE = 200_000


def _argv(binary: str, model: str, effort: str) -> list[str]:
    return [
        binary, "-p",
        "--model", model,
        "--effort", effort,
        "--setting-sources", "",
        "--strict-mcp-config", "--mcp-config", json.dumps({"mcpServers": {}}),
        "--allowed-tools", "",
        "--disallowed-tools", "Bash,Read,Write,Edit,NotebookEdit,WebFetch,WebSearch,Task",
        "--output-format", "text",
    ]


class ClaudeUsageLimit(RuntimeError):
    """Claude Code reported its account usage limit."""


def _raise_claude_usage_limit(proc: subprocess.CompletedProcess) -> None:
    if proc.returncode == 0:
        return
    stderr = [line.strip() for line in (proc.stderr or "").splitlines() if line.strip()]
    stdout = [line.strip() for line in (proc.stdout or "").splitlines() if line.strip()]
    for line in stderr or (stdout if len(stdout) == 1 else []):
        detail = re.sub(r"^Error: ", "", line).lstrip("⎿ ").strip()
        if re.match(r"^You['’]ve hit your (?:(?:individual spend|[0-9]+[- ](?:hour|day)|weekly|usage) )?limit\b",
                    detail, re.IGNORECASE):
            raise ClaudeUsageLimit(detail[:500])


def excerpt_hash(payload: dict) -> str:
    return hashlib.sha256(payload["text"].encode("utf-8")).hexdigest()


def artifact_fallback(backend_name: str, sensitivity: str) -> str | None:
    if sensitivity != "sensitive" and backend_name == CLAUDE_BACKEND and codex_app.find_codex():
        return CLAUDE_LIMIT_FALLBACK_MODEL
    return None


def preflight(model: str = "claude-haiku-4-5-20251001", effort: str = "low") -> None:
    """A tiny run with the same flags: catches a broken invocation before the expensive send."""
    binary = find_claude()
    env = dict(os.environ)
    env.pop("CLAUDE_EFFORT", None)
    env.pop("ANTHROPIC_API_KEY", None)
    proc = subprocess.run(_argv(binary, model, effort), input=msg("runner.preflight_prompt", prompts.lang()),
                          capture_output=True, text=True, timeout=120,
                          cwd=runner_cwd(), env=env)
    if proc.returncode != 0:
        _raise_claude_usage_limit(proc)
        raise RuntimeError(msg("runner.preflight_failed",
                               detail=(proc.stderr or "").strip()[:300]))



def _open_code_text(prompt, model, timeout, before_send):
    from . import agent_opencode, opencode_service

    selection = OPENCODE_MODEL.fullmatch(model) if isinstance(model, str) else None
    if not selection:
        raise EgressDenied(msg("runner.opencode_model"))
    provider, mid = selection.groups()
    client = opencode_service.verified_client(agent_opencode.data_home() / agent_opencode.DATABASE)
    if client.version != opencode_service.TESTED_VERSION:
        raise opencode_service.ServiceError("version_warning")

    def check_send():
        client.check_verified_database()
        if before_send is not None:
            before_send()

    result = client.call("POST", "experimental/generate/text",
                         {"model": {"providerID": provider, "id": mid}, "prompt": prompt},
                         before_send=check_send, timeout=timeout)
    data = opencode_service._response_data(result, dict)
    text = data.get("text")
    if not isinstance(text, str) or not text.strip():
        raise RuntimeError(msg("runner.opencode_empty"))
    return text


def run_isolated(prompt: str, model: str = DEFAULT_MODEL, effort: str = DEFAULT_EFFORT,
                 timeout: int = 900, backend_name: str | None = None, schema: dict | None = None, *,
                 before_send=None) -> str:
    """`claude -p` without settings, hooks, plugins, MCP and tools: otherwise the compressor loads
    your environment and creates transcripts of its own. The Codex backend: `codex_exec.run`, where
    `schema` (JSON Schema of the answer) is enforced; `claude -p` follows the prompt alone."""
    require_llm()                  # last line of defense: every model call passes through here
    selected = _backend_name(backend_name)
    if selected == OPENCODE_BACKEND:
        return _open_code_text(prompt, model, timeout, before_send)
    if selected == CODEX_BACKEND:
        try:
            if before_send is not None:
                before_send()
            return codex_exec.run(prompt, runner_cwd(), model, effort, timeout, schema)
        except codex_exec.TooLong as exc:
            raise PromptTooLong(str(exc)) from exc
    if selected == ANTIGRAVITY_BACKEND:
        try:
            if before_send is not None:
                before_send()
            return antigravity_exec.run(prompt, model, effort, timeout)
        except antigravity_exec.TooLong as exc:
            raise PromptTooLong(str(exc)) from exc
    if selected != CLAUDE_BACKEND:
        raise agents.UnknownAgent(f"Unknown AI backend: {selected!r}")
    binary = find_claude()
    if len(prompt) > PREFLIGHT_ABOVE:
        preflight(effort=effort)
    argv = _argv(binary, model, effort)
    env = dict(os.environ)
    env.pop("CLAUDE_EFFORT", None)      # the level is set by a flag; the environment variable would interfere
    env.pop("ANTHROPIC_API_KEY", None)
    if before_send is not None:
        before_send()
    proc = subprocess.run(argv, input=prompt, capture_output=True, text=True,
                          timeout=timeout, cwd=runner_cwd(), env=env)
    if proc.returncode != 0:
        _raise_claude_usage_limit(proc)
        # The reason comes in stdout: with an empty stderr, a bare "returned an error" is useless.
        detail = ((proc.stderr or "").strip() or (proc.stdout or "").strip()
                  or msg("runner.cli_error"))
        if "Prompt is too long" in detail:
            raise PromptTooLong(detail[:300])
        raise RuntimeError(detail[:500])
    return proc.stdout.strip()


def _save_preview_text(text: str, digest: str) -> str:
    folder = os.path.join(db.atlas_home(), "payloads", "previews")
    os.makedirs(folder, mode=0o700, exist_ok=True)
    # A cleanup must not remove a fresh replacement installed by another preview.
    with open(os.path.join(folder, ".lock"), "ab") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        cutoff = time.time() - PREVIEW_TTL_SECONDS
        with os.scandir(folder) as entries:
            for entry in entries:
                if not re.fullmatch(r"[0-9a-f]{64}\.txt", entry.name):
                    continue
                try:
                    if entry.stat(follow_symlinks=False).st_mtime < cutoff:
                        os.unlink(entry.path)
                except OSError:
                    pass
        path = os.path.join(folder, f"{digest}.txt")
        fd, temporary = tempfile.mkstemp(dir=folder)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(text)
            os.replace(temporary, path)
        finally:
            with suppress(FileNotFoundError):
                os.unlink(temporary)
    return path


def preview_payload(conn: sqlite3.Connection, session_id: str, artifact_kind: str, *,
                    payload: dict | None = None) -> dict:
    """3 MB cannot be shown: return the head and tail, write the full text to a file for checking."""
    payload = payload if payload is not None else build_payload(conn, session_id, artifact_kind)
    text = payload["text"]
    if len(text) > PREVIEW_HEAD + PREVIEW_TAIL:
        shown = (text[:PREVIEW_HEAD]
                 + msg("payload.skipped", n=f"{len(text) - PREVIEW_HEAD - PREVIEW_TAIL:,}")
                 + text[-PREVIEW_TAIL:])
    else:
        shown = text
    digest = excerpt_hash(payload)
    path = _save_preview_text(text, digest)
    return {**payload, "text": shown, "full_path": path, "excerpt_hash": digest}
