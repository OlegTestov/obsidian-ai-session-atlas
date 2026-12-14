"""Read OpenCode 2's catalog snapshot without contacting its service."""
from __future__ import annotations

import json
import os
import sqlite3
import sys
from collections import defaultdict
from contextlib import closing, contextmanager
from pathlib import Path
from typing import NamedTuple

from . import agent_resolver, agents, catalog, config, db, search_rows
from .catalog_contract import CatalogPolicy, Discovery, SourceContext, SourceFacts, SourceRef, missing_root_is_empty

DATABASE = "opencode.db"
VERSION = 7
SESSION = ("id", "title", "directory", "version", "parent_id", "fork_session_id", "fork_boundary",
           "time_created", "time_updated", "time_archived")
MESSAGE = ("id", "session_id", "type", "seq", "time_created", "time_updated", "data")


def data_home() -> Path:
    return Path(agent_resolver.data_home(agents.OPENCODE)).absolute()


source_root = data_home


class Snapshot(NamedTuple):
    fingerprint: list
    stat: os.stat_result
    rows: int
    changed: list


@contextmanager
def open_readonly(path: Path, *, timeout=3.0):
    path = path.resolve(strict=True)
    before = _stat_key(path.stat())
    cold = _wal_stat(path) is None
    uri = path.as_uri() + "?mode=ro" + ("&immutable=1" if cold else "")
    with closing(sqlite3.connect(uri, uri=True, timeout=timeout)) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only=1")
        conn.execute("BEGIN")
        yield conn
    if cold and (_wal_stat(path) is not None or _stat_key(path.stat()) != before):
        raise OSError("OpenCode database changed during a cold read")


def schema_state(conn) -> str:
    tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if "session_v2" not in tables:
        return "v1" if {"session", "message", "part"} <= tables else "unsupported"
    for name, required in (("session_v2", SESSION), ("session_message", MESSAGE)):
        actual = {row["name"] for row in conn.execute(f"PRAGMA table_info({name})")}
        if not set(required) <= actual:
            return "unsupported"
    return "v2"


def _stat_key(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _wal_stat(path):
    try:
        return _stat_key(Path(str(path) + "-wal").stat())
    except FileNotFoundError:
        return None


def _fingerprint(path, st):
    return [str(path), _stat_key(st), _wal_stat(path), VERSION, config.index_fingerprint()]


def _sessions(conn):
    fields = ", ".join(SESSION)
    return conn.execute(f"""
        SELECT {fields},
               (SELECT MAX(seq) FROM session_message WHERE session_id = s.id) AS max_seq,
               (SELECT MAX(time_updated) FROM session_message WHERE session_id = s.id) AS message_updated,
               (SELECT COUNT(*) FROM session_message WHERE session_id = s.id) AS message_count
          FROM session_v2 s ORDER BY id
    """).fetchall()


def _groups(rows):
    parents = {r["id"]: r["parent_id"] for r in rows}
    groups = defaultdict(list)
    for row in rows:
        sid = root = row["id"]
        visited = set()
        while parents.get(root) in parents and root not in visited:
            visited.add(root)
            root = parents[root]
        # Orphans and invalid cycles don't cause otherwise readable messages to be lost.
        if root in visited or parents.get(root):
            root = sid
        groups[root].append(row)
    return groups


def _signature(path_stat, group, fork_source_title):
    return json.dumps([VERSION, path_stat.st_dev, path_stat.st_ino, config.index_fingerprint(),
                       [tuple(row) for row in group], fork_source_title], ensure_ascii=False)


def _session_ref(path, sid):
    return SourceRef(agents.OPENCODE, f"{path.as_uri()}#{sid}")


def read(ref: SourceRef, *, conn, row, subagents=(), fork_source_title=None) -> SourceFacts:
    from . import opencode_parse

    def project(session, source_title=None):
        messages = conn.execute("""
            SELECT id, type, seq, time_created, data FROM session_message
             WHERE session_id = ? ORDER BY seq
        """, (session["id"],))
        return opencode_parse.project(session, messages, fork_source_title=source_title)

    facts = project(row, fork_source_title)
    facts.source_path = ref.locator
    return SourceFacts(facts, [project(child) for child in subagents])



def artifact_facts(locator, sid):
    from .messages import msg

    path = (data_home() / DATABASE).resolve(strict=True)
    ref = _session_ref(path, sid)
    if locator != ref.locator or not agents.valid_id(agents.OPENCODE, sid):
        raise LookupError(msg("runner.no_session", sid=sid))
    with open_readonly(path) as source:
        if schema_state(source) == "v2":
            row = source.execute("SELECT * FROM session_v2 WHERE id=?", (sid,)).fetchone()
            if row:
                return read(ref, conn=source, row=row).facts
    raise LookupError(msg("runner.no_session", sid=sid))


def _changed_sources(source, rows, path, st, known, previous, full):
    refs, changed = [], []
    roots = {row["id"]: row for row in rows}
    for sid, group in _groups(rows).items():
        if not agents.valid_id(agents.OPENCODE, sid):
            raise ValueError("Unexpected OpenCode session ID")
        ref = _session_ref(path, sid)
        refs.append(ref)
        row = roots[sid]
        original = roots.get(row["fork_session_id"])
        source_title = original["title"] if original else None
        sig = _signature(st, group, source_title)
        if full or ref.locator not in previous or known.get(ref.locator) != sig:
            children = [row for row in group if row["id"] != sid]
            snapshot = read(ref, conn=source, row=row, subagents=children, fork_source_title=source_title)
            changed.append((ref, sig, snapshot, row["time_archived"]))
    return refs, changed


def _legacy_state(conn):
    return json.dumps([db.get_meta(conn, "opencode_state"), db.get_meta(conn, "opencode_fingerprint")])


def discover(context: SourceContext) -> Discovery:
    full, previous, known = context.full, context.previous, context.signatures or {}
    saved_state, saved_cache = json.loads(context.state or "[null,null]")
    path = Path(context.root) / DATABASE
    cache = ""
    try:
        try:
            path = path.resolve(strict=True)
        except FileNotFoundError:
            missing = json.dumps(["missing", ""])
            if missing_root_is_empty(context):
                # Legacy catalogs still record which database the existing rows came from.
                prefix = path.resolve().as_uri() + "#"
                if context.previous_root is not None or any(p.startswith(prefix) for p in previous):
                    return Discovery("complete", [], state=missing)
            return Discovery("unavailable", [], state=missing)
        st = path.stat()
        fingerprint = _fingerprint(path, st)
        cache = json.dumps([fingerprint, sorted(previous)])
        if not full and previous <= known.keys() and saved_cache == cache:
            if saved_state != "v2":
                return Discovery("unavailable", [])
            return Discovery("complete", [SourceRef(agents.OPENCODE, p) for p in sorted(previous)])
        with open_readonly(path) as source:
            state = schema_state(source)
            if state == "v2":
                rows = _sessions(source)
                refs, changed = _changed_sources(source, rows, path, st, known, previous, full)
        if state == "v2":
            return Discovery("complete", refs, Snapshot(fingerprint, st, len(rows), changed))
    except FileNotFoundError:
        state = "missing"
    except (OSError, sqlite3.Error, ValueError, OverflowError) as exc:
        # Damaged rows and JSON can put source text in exception details.
        print(f"atlas index: OpenCode read failed ({type(exc).__name__})", file=sys.stderr)
        state = "unavailable"
    saved = json.dumps([state, cache if state in {"v1", "unsupported"} else ""])
    return Discovery("partial" if state == "unavailable" else "unavailable", [], state=saved)


def index(conn, discovery, _context, run):
    from . import store

    found = {ref.locator for ref in discovery.refs}
    stats = run.stats
    snapshot = discovery.payload
    if snapshot is None:
        stats["seen"] += len(found)
        stats["skipped"] += len(found)
        run.present.update(found)
        return
    indexed = 0
    for ref, sig, (facts, children), archived in snapshot.changed:
        if store.store_snapshot(
                conn, ref.locator, snapshot.stat, sig, facts, children) is None:
            found.discard(ref.locator)
            continue
        indexed += 1
        answer = facts.last_completed_answer
        conn.execute("INSERT OR REPLACE INTO opencode_details VALUES (?,?,?)",
                     (facts.session_id, bool(archived), " ".join(answer.split())[:600]))
        conn.execute("INSERT OR REPLACE INTO opencode_answer_times VALUES (?,?)",
                     (facts.session_id, facts.last_completed_answer_at))
    stats["indexed"] += indexed
    stats["full"] += indexed
    stats["seen"] += len(found)
    stats["skipped"] += len(found) - indexed
    stats["subagent_files"] += snapshot.rows - len(found)
    run.present.update(found)
    cache = json.dumps([snapshot.fingerprint, sorted(found)]) if indexed == len(snapshot.changed) else ""
    run.state[agents.OPENCODE] = json.dumps(["v2", cache])


def after_pass(conn, _ctx, _run):
    # Older indexers can delete the catalog row without knowing about its answer timestamp.
    conn.execute("DELETE FROM opencode_answer_times WHERE NOT EXISTS ("
                 "SELECT 1 FROM sessions WHERE sessions.session_id=opencode_answer_times.session_id)")


def session_metadata(sid):
    if not agents.valid_id(agents.OPENCODE, sid):
        return None
    try:
        with open_readonly(data_home() / DATABASE) as conn:
            row = (conn.execute("SELECT directory, time_archived FROM session_v2 WHERE id=?", (sid,)).fetchone()
                   if schema_state(conn) == "v2" else None)
        return row
    except (OSError, sqlite3.Error):
        return None


def session_directory(sid):
    row = session_metadata(sid)
    return row["directory"] if row else None


def status(conn):
    from .opencode_service import binary

    rows = conn.execute("SELECT 1 FROM sessions WHERE agent=? LIMIT 1", (agents.OPENCODE,)).fetchone()
    state = json.loads(catalog.adapter_state(conn, agents.OPENCODE, _legacy_state))[0] or "missing"
    return {"state": state, "available": bool(binary() or rows)}


def local_state(conn, sid):
    detail = conn.execute("SELECT last_answer FROM opencode_details WHERE session_id=?", (sid,)).fetchone()
    files = conn.execute("SELECT COUNT(*) FROM session_files WHERE session_id=?", (sid,)).fetchone()[0]
    answer = detail["last_answer"] if detail else ""
    return {"last_answer": " ".join(answer.split())[:600], "branch": None, "files": files}


def load_prompts(conn, sid, limit):
    mapped = not search_rows.pending(conn)
    source = "fts_rows r JOIN fts ON fts.rowid=r.row_id AND r.index_name='fts'" if mapped else "fts"
    table = "r" if mapped else "fts"
    rows = conn.execute(
        f"SELECT fts.user_text FROM {source} WHERE {table}.session_id=? AND {table}.turn>0 ORDER BY {table}.turn",
        (sid,))
    return [row["user_text"] for row in rows if row["user_text"]][:limit]


N = agents.Native
def launch_argv(intent, executable, defaults):
    session = ["--session", intent.sessionId] if intent.sessionId else []
    prompt = ["--prompt", intent.prompt] if intent.prompt else []
    return [executable, intent.cwd, *session, *defaults, *prompt]


def settings_service(home, executable):
    from . import opencode_service as service

    found = service.discover(require_binary=False)
    if found.registration:
        client = service.Client(found)
        expected = Path(home) / DATABASE
        actual = client.database_path(expected)
        if actual and actual != expected.resolve():
            return {"error": str(service.ServiceError("profile", path=actual))}
        if actual is None:
            return {"error": str(service.ServiceError("profile"))}
        return {"version": found.version}
    if service.registration_path().exists() and found.state not in ("stopped", "not_installed"):
        return {"error": str(service.ServiceError("profile"))}
    if executable is None:
        return {}
    try:
        return {"version": service.launch_version(service.path_binary() or executable)}
    except service.ServiceError as exc:
        return {"problem": str(exc)}


def archive(conn, sid, archived):
    from . import index, opencode_actions

    result = opencode_actions.archive(sid, archived)
    with index.writer_lock():
        row = session_metadata(sid)
        if row and bool(row["time_archived"]) == result["archived"]:
            conn.execute("UPDATE opencode_details SET archived=? WHERE session_id=?", (result["archived"], sid))
            conn.commit()
    return result


agents.register(
    agents.OPENCODE, sys.modules[__name__],
    catalog=CatalogPolicy(discover_last=True, index_partial=False, legacy_state=_legacy_state, after_pass=after_pass),
    launch_argv=launch_argv,
    settings_service=settings_service,
    modes={"commands": "service", "liveSource": "service", "cost": "reported"},
    catalog_status=status, local_state=local_state, load_prompts=load_prompts,
    ai_model=N("runner", "_provider_model"),
    convert_writer=N("opencode_convert", "destination"),
    convert_reader=N("opencode_convert_read", "read"),
    rename=N("opencode_actions", "rename"), delete=N("opencode_actions", "catalog_delete"),
    fork=N("opencode_actions", "fork"), archive=archive,
    service_action=N("opencode_live_actions", "run"),
    list_live=N("opencode_live", "poll_live"), reply_cost=N("opencode_parse", "reported_cost"),
    service_feed=N("opencode_feed", "read"), artifact_source_manual=artifact_facts,
    resume_service=N("opencode_actions", "resume"), delete_preview=N("opencode_actions", "catalog_delete_preview"),
)
