"""Agent metadata and validation shared by catalog and launcher entry points."""
from __future__ import annotations

import builtins
import json
import logging
import re
from importlib import import_module
from pathlib import Path
from threading import Lock
from types import MappingProxyType
from typing import TYPE_CHECKING, Iterable, NamedTuple

# Agent Mail owns the shared grammar so its copied script can still run by itself.
if __package__:
    from .agent_mail import UUID_PATTERN, mail_registry
else:
    from agent_mail import UUID_PATTERN, mail_registry  # Codex invokes its hook as a script.

if TYPE_CHECKING:
    import sqlite3

    from .catalog_contract import CatalogAdapter, CatalogPolicy
    from .parse import SessionFacts

_FIELDS = {"id", "label", "short", "idPattern"}
_OPTIONAL = {"launch", "install", "ai_backend", "closedCatalog", "page", "mailPrefix",
             "mailCodec", "mailPattern", "mailDelivery", "manual_ai_backend", "artifact_source_backends",
             "aiModels", "flags"}
PAGE_FLAGS = {"terminalReply", "terminalAnswer", "terminalStop", "limitsStatusline", "screenStatus", "multiQuestion"}
_INSTALL_TEXT = {"homeEnv", "homeDefault", "legacyHome", "legacyPluginHome", "legacyBin", "alternateHomeEnv",
                 "processName", "processPath", "pythonModule"}
_INSTALL_LISTS = {"locations", "managers", "bundled", "helpers", "versionArgs"}


def _strings(value):
    return isinstance(value, list) and builtins.all(isinstance(part, str) and part for part in value)


def _validate_install(kind, value):
    if (not isinstance(value, dict) or value.keys() - (_INSTALL_TEXT | _INSTALL_LISTS | {"nodeMajor", "minMajor"})
            or any(not isinstance(value[k], str) or not value[k] for k in _INSTALL_TEXT & value.keys())
            or any(not _strings(value[k]) for k in _INSTALL_LISTS & value.keys())
            or set(value.get("managers", ())) - {"node", "python"}
            or type(value.get("nodeMajor", 0)) is not int or value.get("nodeMajor", 0) < 0
            or type(value.get("minMajor", 0)) is not int or value.get("minMajor", 0) < 0
            or any(not re.fullmatch(r"[A-Z_][A-Z0-9_]*", value[key])
                   for key in {"homeEnv", "alternateHomeEnv"} & value.keys())):
        raise ValueError(f"Malformed install contract for agent {kind!r}")
    pattern = value.get("processName", "^$")
    if not pattern.startswith("^") or not pattern.endswith("$"):
        raise ValueError(f"Unanchored process name for agent {kind!r}")
    for key in ("processName", "processPath"):
        if key in value:
            re.compile(value[key], re.ASCII)


def _validate_page(kind, page):
    choices = {"costDetails": {"recorded", "estimate", "reported"}, "commandArguments": {"aliases", "models"},
               "modelLabel": {"compact"}}
    labels = {"renameNotice", "availabilityKey"}
    switches = {"chatOption", "defaultLaunch", "legacyFilter"}
    if (not isinstance(page, dict) or page.keys() - (choices.keys() | labels | switches)
            or any(page[key] not in tuple(allowed) for key, allowed in choices.items() if key in page)
            or any(not isinstance(page.get(key, ""), str) for key in labels)
            or any(type(page.get(key, False)) is not bool for key in switches)):
        raise ValueError(f"Malformed page contract for agent {kind!r}")


class UnknownAgent(ValueError):
    """Unknown identity or missing native implementation for a registered agent."""


def _load(path: Path):
    rows = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(rows, list) or not rows:
        raise ValueError("Agent registry must be a nonempty array")
    registry, patterns = {}, {}
    for row in rows:
        if (not isinstance(row, dict) or row.keys() - _OPTIONAL != _FIELDS
                or not builtins.all(isinstance(v, str) and v.strip() for v in (row[key] for key in _FIELDS))
                or not re.fullmatch(r"[a-z][a-z0-9-]*", row["id"])
                or type(row.get("closedCatalog", True)) is not bool
                or any(not isinstance(row[key], str) or not row[key].strip()
                       for key in {"ai_backend", "manual_ai_backend"} & row.keys())
                or ("artifact_source_backends" in row and not _strings(row["artifact_source_backends"]))):
            raise ValueError(f"Malformed agent registry entry: {row!r}")
        kind = row["id"]
        if kind in registry:
            raise ValueError(f"Duplicate agent id: {kind!r}")
        pattern = UUID_PATTERN if row["idPattern"] == "uuid" else row["idPattern"]
        if not pattern.startswith("^") or not pattern.endswith("$"):
            raise ValueError(f"Unanchored session id pattern for agent {kind!r}")
        try:
            patterns[kind] = re.compile(pattern, re.ASCII)
        except re.error as exc:
            raise ValueError(f"Invalid session id pattern for agent {kind!r}: {exc}") from exc
        launch = row.get("launch", {})
        if not isinstance(launch, dict):
            raise ValueError(f"Malformed launch contract for agent {kind!r}")
        if launch:
            if (not _strings(launch.get("modes")) or not launch["modes"]
                    or set(launch["modes"]) - {"new", "resume", "fork", "attach"}
                    or not _strings(launch.get("command")) or not launch["command"]
                    or not builtins.all(re.fullmatch(r"[a-zA-Z0-9_-]+", command) for command in launch["command"])
                    or launch.get("prompt") not in ("argv", "composer")
                    or not isinstance(launch.get("preassignedId"), bool)
                    or ("attach" in launch["modes"]) != bool(launch.get("jobIdPattern"))):
                raise ValueError(f"Malformed launch contract for agent {kind!r}")
            if "jobIdPattern" in launch:
                re.compile(launch["jobIdPattern"], re.ASCII)
            reserved = launch.get("reserved", {})
            if not isinstance(reserved, dict) or not _strings(reserved.get("subcommands", [])):
                raise ValueError(f"Malformed reserved options for agent {kind!r}")
            keyed = reserved.get("keyed")
            if keyed is not None:
                if (not isinstance(keyed, dict) or not _strings(keyed.get("flags"))
                        or not isinstance(keyed.get("protectedKey"), str)):
                    raise ValueError(f"Malformed protected options for agent {kind!r}")
                re.compile(keyed["protectedKey"], re.ASCII)
        fields = row.get("aiModels", [])
        if (not isinstance(fields, list) or any(
                not isinstance(field, dict) or not builtins.all(isinstance(field.get(key), str) and field[key].strip()
                    for key in ("key", "legacy", "label")) or "fallback" not in field
                or any(type(field.get(flag, False)) is not bool for flag in ("toggle", "providerModel", "legacyManual"))
                for field in fields)):
            raise ValueError(f"Malformed aiModels contract for agent {kind!r}")
        if not _strings(row.get("flags", [])) or set(row.get("flags", ())) - (PAGE_FLAGS | {"cachePricing"}):
            raise ValueError(f"Malformed flags for agent {kind!r}")
        _validate_install(kind, row.get("install", {}))
        _validate_page(kind, row.get("page", {}))
        registry[kind] = MappingProxyType(row)
    mail_registry(rows)
    return registry, patterns


_REGISTRY, _PATTERNS = _load(Path(__file__).with_name("agents.json"))


def all() -> tuple[str, ...]:
    return tuple(_REGISTRY)


def get(kind: str):
    if not isinstance(kind, str) or kind not in _REGISTRY:
        raise UnknownAgent(f"Unknown agent: {kind!r}")
    return _REGISTRY[kind]


CLAUDE, CODEX, OPENCODE = (get(kind)["id"] for kind in ("claude", "codex", "opencode"))
ANTIGRAVITY = get("antigravity")["id"]
ALL = all()

_ADAPTERS = {}
_OPERATIONS = {}
_MODES = {}
_CATALOG = {}
_logged_collisions = set()
_collision_log_lock = Lock()

# The adapter supports this capability through an existing route or another runtime.

# Native operation names, legacy error labels and caller signatures.
OPS = {
    "after_store": ("after_store", "(conn, facts)"),
    "service_action": ("active service action", "(operation, body)"),
    "background_jobs": ("background jobs", "(conn, **options)"),
    "archive": ("archive", "(conn, sid, archived)"),
    "artifact_source_manual": ("AI features", "(path, sid)"),
    "attach_resume": ("attach_resume", "(conn, cwd, sid)"),
    "validate_workspace": ("validate_workspace", "(conn, cwd, sid)"),
    "commands": ("command catalog", "()"),
    "catalog_status": ("catalog availability", "(conn)"),
    "card_excerpt": ("file-backed search detail", "(path, sid)"),
    "local_state": ("search detail", "(conn, sid)"),
    "load_prompts": ("catalog prompts", "(conn, sid, limit)"),
    "activity_price": ("query-time pricing", "(row, prices, *, warm=False)"),
    "ai_model": ("AI model selection", "(artifact_kind)"),
    "convert_reader": ("conversion reads", "(path, sid)"),
    "convert_writer": ("conversion writes", "(cwd) -> Destination"),
    "delete": ("session deletion", "(conn, sid, *, agent, children, generation)"),
    "delete_preview": ("session deletion", "(conn, sid, *, agent, passive)"),
    "deletion_files": ("session deletion", "(sid)"),
    "feed_records": ("feed record projection", "(fh, lines, start, with_events, first_prompt)"),
    "feed_lineage": ("feed lineage", "(path)"),
    "feed_goal": ("feed goal", "(fh, after, end)"),
    "decode_prompt": ("feed prompt decoding", "(record)"),
    "seek_prompt": ("feed prompt seek", "(fh, end)"),
    "seek_event_prompt": ("feed event prompt seek", "(fh, end)"),
    "feed_page": ("conversation feed", "(path, turns, **options)"),
    "fork": ("fork", "(conn, sid, request_id, *, confirm_unknown)"),
    "handoff": ("handoff launch", "(sid)"),
    "index_one": ("immediate indexing", "(conn, ref, stat)"),
    "inferred_fork_parent": ("inferred_fork_parent", "(facts)"),
    "launch_argv": ("terminal launch", "(intent, executable, defaults)"),
    "settings_service": ("service settings", "(home, executable)"),
    "limits": ("limits", "(*, live)"),
    "list_live": ("list_live", "(conn, context) -> cards.Poll"),
    "live_transcript": ("live transcript", "(conn, sid, projects_root, sessions_dir, table, *, indexed)"),
    "parse_session": ("transcript parsing", "(path, sid)"),
    "plan_text": ("active plan", "(transcript, screen_path=None, plans_dir=None)"),
    "rename": ("rename", "(conn, sid, title, *, write_to_transcript)"),
    "reply_cost": ("statistics pricing", "native usage fields"),
    "restore_candidate": ("restore candidate", "(conn, sid)"),
    "resume_service": ("resume_service", "(sid)"),
    "service_feed": ("service_feed", "(sid, view, turns, **cursors)"),
    "stop_for_move": ("session relocation", "(sid, pid, context, *, app)"),
    "terminal_launch": ("session launch", "(cwd, command)"),
    "touched_files": ("touched files", "(path) or (path, *, agent)"),
    "write_title": ("rename", "(path, sid, title)"),
}
CAPABILITY_OPS = {
    "rename": "rename", "delete": "delete", "fork": "fork",
    "convertFrom": "convert_reader", "convertTo": "convert_writer", "handoff": "handoff",
    "move": "stop_for_move", "plan": "plan_text",
    "commands": "commands", "liveSource": "list_live", "limits": "limits", "cost": "reply_cost",
    "serviceControls": "service_action", "serviceResume": "resume_service",
    "backgroundJobs": "background_jobs", "archive": "archive",
}
_MODE_VALUES = {
    "commands": {"terminal", "service"}, "liveSource": {"tab", "service", "process"}, "cost": {"table", "reported"},
}


class Native(NamedTuple):
    module: str
    member: str

    def resolve(self):
        return getattr(import_module("." + self.module, __package__), self.member)


def register(kind, adapter: CatalogAdapter, *, catalog: CatalogPolicy | None = None,
             modes=None, **operations) -> None:
    from .catalog_contract import CatalogPolicy

    row = get(kind)
    if kind in _ADAPTERS:
        raise ValueError(f"Duplicate adapter for agent {kind!r}")
    if unknown := operations.keys() - OPS.keys():
        raise ValueError(f"Unknown operation for agent {kind!r}: {', '.join(sorted(unknown))}")
    for member in ("source_root", "discover", "index", "read"):
        if not callable(getattr(adapter, member, None)):
            raise TypeError(f"Agent {kind!r} catalog adapter is missing {member}")
    if row.get("launch") and "launch_argv" not in operations:
        raise TypeError(f"Agent {kind!r} launch adapter is missing launch_argv")
    if catalog is not None and not isinstance(catalog, CatalogPolicy):
        raise TypeError(f"Agent {kind!r} requires a CatalogPolicy")
    if any(not isinstance(handler, Native) and not callable(handler)
           for handler in operations.values()):
        raise TypeError("An operation must have a handler")
    modes = dict(modes or {})
    if modes.keys() - _MODE_VALUES.keys():
        raise ValueError(f"Unknown capability mode for agent {kind!r}")
    for name, values in _MODE_VALUES.items():
        op = "service_action" if name == "commands" and modes.get(name) == "service" else CAPABILITY_OPS[name]
        if (op in operations) != (modes.get(name) in values):
            raise ValueError(f"Agent {kind!r} must register a valid {name} mode with its handler")
    _ADAPTERS[kind], _OPERATIONS[kind], _MODES[kind] = adapter, operations, modes
    _CATALOG[kind] = catalog or CatalogPolicy()


def catalog_policy(kind: str) -> CatalogPolicy:
    adapter(kind)
    return _CATALOG[kind]


def adapter(kind: str) -> CatalogAdapter:
    get(kind)
    _load_adapters()
    return _ADAPTERS[kind]


def supports(kind: str, op: str) -> bool:
    _load_adapters()
    return isinstance(kind, str) and op in _OPERATIONS.get(kind, {})


def require_op(kind: str, op: str, *, label=None) -> str:
    get(kind)
    if not supports(kind, op):
        raise UnknownAgent(f"Agent {kind!r} does not support {label or OPS.get(op, (op,))[0]}")
    return kind


def operation(kind: str, op: str, *, label=None):
    handler = _OPERATIONS[require_op(kind, op, label=label)][op]
    return handler.resolve() if isinstance(handler, Native) else handler


def cost_mode(kind: str) -> str | None:
    _load_adapters()
    return _MODES.get(kind, {}).get("cost")


def capabilities(kind: str) -> dict:
    get(kind)
    _load_adapters()
    modes = _MODES.get(kind, {})
    caps = {name: modes.get(name) if name in _MODE_VALUES else supports(kind, op)
            for name, op in CAPABILITY_OPS.items()}
    caps.update({name: name in get(kind).get("flags", ()) for name in sorted(PAGE_FLAGS)})
    caps["fork"] |= "fork" in launch_modes(kind)
    return caps


def catalog_availability(conn) -> dict:
    return {get(kind)["page"]["availabilityKey"]: operation(kind, "catalog_status")(conn)["available"]
            for kind in all() if get(kind).get("page", {}).get("availabilityKey")}


def page_registry() -> list[dict]:
    _load_adapters()
    private = {"install", "manual_ai_backend", "artifact_source_backends", "aiModels", "flags"}
    return [dict({key: value for key, value in get(kind).items() if key not in private},
                 capabilities=capabilities(kind)) for kind in all()]


def id_pattern(kind: str) -> str:
    get(kind)
    return _PATTERNS[kind].pattern


def valid_id(kind: str, sid) -> bool:
    get(kind)
    return isinstance(sid, str) and _PATTERNS[kind].fullmatch(sid) is not None


def launch_modes(kind: str) -> Iterable[str]:
    return get(kind).get("launch", {}).get("modes", ())


def require_mode(kind: str, mode: str) -> None:
    if mode not in launch_modes(kind):
        label = "new session launch" if mode == "new" else mode
        raise UnknownAgent(f"Agent {kind!r} does not support {label}")


def preassigned_id(kind: str) -> bool:
    return get(kind).get("launch", {}).get("preassignedId", False)


def label(kind: str) -> str:
    return get(kind)["label"]


def parse_filter(values) -> list[str] | None:
    """Known values in request order. A filter with only unknown values is an error."""
    picked: list[str] = []
    unknown: list[str] = []
    for value in values or []:
        for part in str(value).split(","):
            part = part.strip().lower()
            if part in _REGISTRY:
                if part not in picked:
                    picked.append(part)
            elif part:
                unknown.append(part)
    if unknown and not picked:
        get(unknown[0])
    return None if not unknown and (not picked or len(picked) == len(_REGISTRY)) else picked


def session_agent(conn: sqlite3.Connection, session_id: str) -> str | None:
    row = conn.execute("SELECT agent FROM sessions WHERE session_id=?", (session_id,)).fetchone()
    return get(row["agent"])["id"] if row else None


class SessionIdentityError(UnknownAgent):
    """A session request cannot be bound to the named harness."""


def resolve_session(conn: sqlite3.Connection, session_id: str, requested: str | None = None,
                    *, unindexed: bool = False, validate_id: bool = True) -> str:
    from .messages import msg

    if not isinstance(session_id, str):
        raise SessionIdentityError(msg("session_id.invalid"))
    owner = session_agent(conn, session_id)
    if owner is not None and requested is not None and owner != requested:
        raise SessionIdentityError(msg("session_id.agent_mismatch", agent=requested, owner=owner))
    if owner is None and (not unindexed or requested is None):
        raise SessionIdentityError(msg("server.no_such_session" if not unindexed else "session_id.agent_required"))
    kind = owner if owner is not None else requested
    if validate_id and not valid_id(kind, session_id):
        raise SessionIdentityError(msg("session_id.invalid"))
    return kind


def collision(conn: sqlite3.Connection, session_id: str, kind: str) -> bool:
    owner = session_agent(conn, session_id)
    if owner is None or owner == kind:
        return False
    pair = (session_id, frozenset((owner, kind)))
    with _collision_log_lock:
        if pair in _logged_collisions:
            return True
        _logged_collisions.add(pair)
    logging.getLogger(__name__).warning("session id collision: %s belongs to %s; skipping %s",
                                        session_id, owner, kind)
    return True


def parse_session(path: str, session_id: str, agent: str) -> SessionFacts:
    return operation(agent, "parse_session")(path, session_id)


def _load_adapters() -> None:
    # Metadata also runs standalone for the Codex hook.
    if __package__:
        for kind in _REGISTRY:
            if kind not in _ADAPTERS:
                module = ".agent_" + kind.replace("-", "_")
                try:
                    import_module(module, __package__)
                except ModuleNotFoundError as exc:
                    if exc.name != __package__ + module:
                        raise
                    raise UnknownAgent(f"Agent {kind!r} has no catalog adapter module {module[1:]}") from exc
                if kind not in _ADAPTERS:
                    raise UnknownAgent(f"Agent {kind!r} did not register a catalog adapter")
