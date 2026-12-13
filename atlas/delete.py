"""File-backed deletion: verify native paths before changing the filesystem or catalog."""
from __future__ import annotations

import contextlib
import glob
import json
import os
import shutil
import sqlite3
import tempfile
from typing import Callable, NamedTuple

from . import agents, db, index, search_rows, store
from .messages import msg

HISTORY = "history.jsonl"            # Claude Code input history (up arrow)
DB_TABLES = ("sources", "user_overrides", "enrichment", "classification", "jobs", "egress_grants",
             "conversions", "index_costs")


class DeleteError(RuntimeError):
    pass


class FileDeletion(NamedTuple):
    home: str
    paths: list[tuple[str, str]]
    running: bool
    notes: list[str]
    outside_error: str = "delete.outside"
    native_delete: Callable[[str, str], dict] | None = None


def _agent(conn, session_id, requested):
    try:
        return agents.resolve_session(conn, session_id, requested, unindexed=True)
    except agents.SessionIdentityError as exc:
        raise DeleteError(str(exc)) from exc


def _size(path: str) -> int:
    if os.path.islink(path) or not os.path.isdir(path):
        try:
            return os.lstat(path).st_size
        except OSError:
            return 0
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            with contextlib.suppress(OSError):
                total += os.lstat(os.path.join(root, name)).st_size
    return total


def _files_in(path: str) -> int:
    if not os.path.isdir(path) or os.path.islink(path):
        return 1
    return sum(len(files) for _root, _dirs, files in os.walk(path))


def _history_lines(path: str, session_id: str) -> int:
    try:
        with open(path, encoding="utf-8") as fh:
            return sum(1 for line in fh if session_id in line and _line_sid(line) == session_id)
    except OSError:
        return 0


def _line_sid(line: str) -> str | None:
    """Claude Code writes `sessionId`, Codex `session_id`."""
    try:
        rec = json.loads(line)
    except ValueError:
        return None
    if not isinstance(rec, dict):
        return None
    return rec.get("sessionId") or rec.get("session_id")


def _handoffs(conn: sqlite3.Connection, session_id: str) -> list[str]:
    """Catalog handoffs are named by 8 id characters: take one only if no other session shares the prefix."""
    short = session_id[:8]
    others = conn.execute("SELECT COUNT(*) FROM sessions WHERE session_id LIKE ? AND session_id<>?",
                          (short + "%", session_id)).fetchone()[0]
    if others:
        return []
    folder = os.path.join(db.atlas_home(), "handoffs")
    names = glob.glob(os.path.join(glob.escape(folder), f"????-??-??-{short}.md"))
    names += glob.glob(os.path.join(glob.escape(folder), f"launch-{short}.md"))
    return sorted(names)


def footprint(conn, session_id, *, agent=None, passive=False):
    """What will be deleted, for the confirmation dialog. Changes nothing."""
    agent = _agent(conn, session_id, agent)
    files = agents.operation(agent, "deletion_files")(session_id)
    return _footprint(conn, session_id, agent, files)


def _footprint(conn, session_id, agent, files):
    found = files.paths
    items = [{"kind": kind, "path": p, "bytes": _size(p), "files": _files_in(p)} for kind, p in found]
    items += [{"kind": "handoff", "path": p, "bytes": _size(p), "files": 1}
              for p in _handoffs(conn, session_id)]
    row = conn.execute("SELECT title FROM sessions WHERE session_id=?", (session_id,)).fetchone()
    if row is None and not found:
        raise DeleteError(msg("server.no_such_session"))
    return {
        "session_id": session_id,
        "agent": agent,
        "title": row["title"] if row else None,
        "items": items,
        "bytes": sum(i["bytes"] for i in items),
        "history_lines": _history_lines(os.path.join(files.home, HISTORY), session_id),
        "indexed": row is not None,
        "running": files.running,
        "notes": files.notes,
    }


def _drop_history(path: str, session_id: str) -> int:
    """This session's lines from the input history. The file is rewritten whole and atomically."""
    try:
        with open(path, encoding="utf-8") as fh:
            lines = fh.readlines()
    except OSError:
        return 0
    keep = [line for line in lines if not (session_id in line and _line_sid(line) == session_id)]
    removed = len(lines) - len(keep)
    if removed:
        mode = os.stat(path).st_mode & 0o777
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".history-")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.writelines(keep)
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    return removed


def _remove(path: str) -> None:
    if os.path.isdir(path) and not os.path.islink(path):
        shutil.rmtree(path)
    elif os.path.lexists(path):
        os.remove(path)


def delete_session(conn, session_id, *, agent=None, children=None, generation=None):
    agent = _agent(conn, session_id, agent)
    files = agents.operation(agent, "deletion_files")(session_id)
    plan = _footprint(conn, session_id, agent, files)
    if plan["running"]:
        raise DeleteError(msg("delete.running"))
    roots = (os.path.realpath(files.home), os.path.realpath(db.atlas_home()))
    for item in plan["items"]:
        # Only inside our own folders: the path comes from glob, but where it points is checked too.
        parent = os.path.realpath(os.path.dirname(item["path"]))
        if not any(parent == r or parent.startswith(r + os.sep) for r in roots):
            raise DeleteError(msg(files.outside_error, path=item["path"]))
    native = files.native_delete(files.home, session_id) if files.native_delete else {}
    for item in plan["items"]:
        _remove(item["path"])                      # what `codex delete` left, or all of it if it failed
    history = _drop_history(os.path.join(files.home, HISTORY), session_id)
    with index.writer_lock():
        # A pass may have indexed a different owner or a new source during native deletion.
        try:
            agents.resolve_session(conn, session_id, agent, unindexed=True)
        except agents.SessionIdentityError as exc:
            raise DeleteError(str(exc)) from exc
        paths = conn.execute("SELECT source_path FROM sessions WHERE session_id=? "
                             "UNION SELECT path FROM sources WHERE session_id=?", (session_id, session_id))
        if any(os.path.lexists(row[0]) for row in paths):
            raise DeleteError(msg("delete.changed"))
        with search_rows.writing(conn):
            store.purge(conn, session_id, gone=True, op="delete")
            for table in DB_TABLES:
                conn.execute(f"DELETE FROM {table} WHERE session_id=?", (session_id,))
            conn.execute("DELETE FROM pending_launches WHERE new_session_id=? OR source_session_id=?",
                          (session_id, session_id))
        conn.commit()
    return {"session_id": session_id, "removed": len(plan["items"]), "bytes": plan["bytes"],
            "history_lines": history, **native}
