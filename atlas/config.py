"""User settings: `config.json` in the data folder. The plugin writes it; editing by hand also works.

Everything that differs between people lives here: where notes and projects are, which work
domains exist, what tickets look like, what is sensitive, which models to call. Without the file,
neutral defaults apply: the catalog works but knows no domains or tickets.

The file is re-read when its mtime changes: the server is long-lived and settings change on the fly.
"""
from __future__ import annotations

import functools
import hashlib
import json
import os
import re
import threading
import time
from pathlib import Path

from . import agents

DEFAULTS = {
    "language": "en",                 # topics, descriptions and handoffs: the plugin writes its resolved language
    # Note folders (Obsidian vault): the folder itself is a project, its first level is an area.
    "vaults": [],                     # [{"path": "~/…", "id": "vault"}]
    # Roots whose first level is a standalone project; in containers the project is one level deeper.
    "workspace_roots": ["~/Code", "~/Projects", "~/Developer", "~/src"],
    "workspace_containers": [],       # ["~/Code/MCPs"]
    # Work domains for filters and the classifier. Empty: no domains are assigned.
    "domains": json.loads(Path(__file__).with_name("default-domains.json").read_text(encoding="utf-8")),
    "vault_domain_rules": [],         # [["Work", "work"], …]: vault area → domain
    "project_domains": {},            # {"claude-config": "tools"}: project → domain
    "sensitive": {"vault_areas": [], "projects": []},   # never sent to the model
    "ticket_prefixes": [],            # ["ABC", "OPS"] → tickets ABC-123; empty: no ticket search
    "llm_enabled": True,              # buttons with a preview; hourly auto-classification is its own switch, off
    # Codex cost: {"gpt-6-sol": {"input": 2, "cached_input": 0.2, "cache_write": 2.5, "output": 10}}
    # per 1M tokens; adds a model or fixes a built-in price (atlas/openai_costs.py), null = unpriced.
    "openai_prices": {},
    # Which agent runs the AI features: auto
    # (the first installed of Claude Code, Codex, Antigravity) | claude | codex | antigravity.
    "ai_agent": "auto",
    "manual_ai_agent": None,          # None reads the legacy OpenCode opt-in, "same" follows classification
    "codex_exec_config": [],          # extra `-c key=value` for codex exec (it skips config.toml)
    "agents": {},                    # interactive command and catalog data folder by kind
    "codexHome": "",                 # Codex data folder saved in the plugin
    "claude_bin": None,               # path to claude; the plugin finds it via the login shell
    "codex_bin": None,                # path to codex, the same way; reads Codex's usage limits
    "codex_usage_enabled": True,      # automatic account usage checks while the catalog is visible
    "opencode_home": "",              # empty: XDG_DATA_HOME/opencode or ~/.local/share/opencode
    "debug": False,                   # development: log slow page reads (atlas/slow_log.py)
    "service_label": "io.github.session-atlas",
}
for _kind in agents.all():
    for _field in agents.get(_kind).get("aiModels", ()):
        if _field.get("legacy"):
            _key, _, _task = _field["legacy"].partition(".")
            if _task:
                DEFAULTS.setdefault(_key, {})[_task] = _field["fallback"]
            else:
                DEFAULTS[_key] = _field["fallback"]

_lock = threading.Lock()
_cache = {"path": None, "mtime": None, "data": None, "checked": 0.0}
RECHECK_SECONDS = 1.0                 # path resolution reads settings thousands of times per pass


def path(env=None) -> str:
    from .db import atlas_home  # db does not depend on config: no import cycle
    return os.path.join(atlas_home(env), "config.json")


def _merge(base: dict, extra: dict) -> dict:
    """Unknown top-level keys are dropped; a nested dict is merged with all its keys,
    since it can hold keys of its own (project_domains: {"claude-config": …})."""
    out = dict(base)
    for key, value in (extra or {}).items():
        if key in base and isinstance(base[key], dict) and isinstance(value, dict):
            out[key] = dict(base[key], **value)
        elif key in base:
            out[key] = value
    return out


def load(env=None) -> dict:
    p = path(env)
    now = time.monotonic()
    snapshot = _cache.copy()
    data = snapshot["data"]
    if data is not None and snapshot["path"] == p and now - snapshot["checked"] < RECHECK_SECONDS:
        return data
    try:
        mtime = os.stat(p).st_mtime
    except OSError:
        mtime = None
    with _lock:
        if _cache["path"] == p and _cache["mtime"] == mtime and _cache["data"] is not None:
            _cache["checked"] = now
            return _cache["data"]
        data = dict(DEFAULTS)
        if mtime is not None:
            try:
                with open(p, encoding="utf-8") as fh:
                    user = json.load(fh)
                if isinstance(user, dict):
                    data = _merge(DEFAULTS, user)
            except (OSError, ValueError):
                pass                                # broken file: use defaults
        _cache.update(path=p, mtime=mtime, data=data, checked=now)
        return data


def reset() -> None:
    """Make the next load() read the file immediately."""
    with _lock:
        _cache.update(path=None, mtime=None, data=None, checked=0.0)


def get(key: str):
    return load()[key]


def ai_settings(kind: str) -> dict:
    cfg = load()
    rows = cfg.get("agents")
    row = rows.get(kind) if isinstance(rows, dict) else None
    values = row.get("ai") if isinstance(row, dict) else None
    result = {}
    for field in agents.get(kind).get("aiModels", ()):
        key, _, task = field.get("legacy", "").partition(".")
        value = cfg.get(key, field.get("fallback"))
        if task:
            value = value.get(task) if isinstance(value, dict) else None
        name = field["key"]
        result[name] = values.get(name, value) if isinstance(values, dict) else value
    return result


def executable_override(key: str) -> str | None:
    """Return an executable configured path; malformed settings raise ValueError."""
    value = get(key)
    if value is None or value == "":
        return None
    if not isinstance(value, str):
        raise ValueError(key)
    path = os.path.expanduser(value)
    return path if os.access(path, os.X_OK) else None


def expand(p: str) -> str:
    return os.path.normpath(os.path.expanduser(p)) if p else ""


def vaults() -> list[tuple[str, str]]:
    """[(path, project id)]."""
    out = []
    for v in get("vaults") or []:
        if isinstance(v, str):
            v = {"path": v}
        if isinstance(v, dict) and v.get("path"):
            full = expand(v["path"])
            out.append((full, v.get("id") or os.path.basename(full)))
    return out


def workspace_roots() -> tuple[str, ...]:
    return tuple(expand(p) for p in (get("workspace_roots") or []) + (get("workspace_containers") or []))


def workspace_containers() -> tuple[str, ...]:
    return tuple(expand(p) for p in get("workspace_containers") or [])


def domain_ids() -> tuple[str, ...]:
    return tuple(d["id"] for d in get("domains") or [] if isinstance(d, dict) and d.get("id"))


def ticket_re():
    """Ticket regex built from the prefixes. None means no ticket search."""
    return _ticket_re(tuple(get("ticket_prefixes") or ()))


@functools.lru_cache(maxsize=8)
def _ticket_re(prefixes: tuple):
    valid = [re.escape(p) for p in prefixes if isinstance(p, str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9]*", p)]
    if not valid:
        return None
    # Alternation, not literal vertical bars. At least two digits: "ABC-1" in text
    # about prefixes is a fragment, not a ticket.
    return re.compile(r"\b(?:" + "|".join(valid) + r")-\d{2,}\b")


def index_fingerprint() -> str:
    """What the derived index depends on: when it changes, the index is rebuilt."""
    keys = ("vaults", "workspace_roots", "workspace_containers", "vault_domain_rules",
            "project_domains", "sensitive", "ticket_prefixes")
    blob = json.dumps({k: get(k) for k in keys}, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(blob.encode()).hexdigest()[:16]
