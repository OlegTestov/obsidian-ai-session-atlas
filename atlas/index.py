"""Public catalog entry points and the process-wide writer lock."""
from __future__ import annotations

import fcntl
import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Mapping

from . import agents, catalog, config, db, search_rows
from .catalog_contract import SourceRef


@contextmanager
def writer_lock(home=None):
    """Inter-process lock: manual index, CLI refresh and the server timer never write at once."""
    path = os.path.join(db.atlas_home() if home is None else home, "index.lock")
    with open(path, "w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def index_one(conn: sqlite3.Connection, path: str, agent: str) -> None:
    """A transcript Atlas has just written ("Resume with…"): in the catalog without waiting for a pass."""
    write = agents.operation(agent, "index_one")
    ref = SourceRef(agent, path)
    with writer_lock():
        st = os.stat(path)
        write(conn, ref, st)
        conn.commit()


def index_all(conn: sqlite3.Connection, roots: Mapping[str, str] | None = None,
              *, full: bool = False, only_if_flagged: bool = False,
              paced: bool = False, rebuild: bool = False, agent: str | None = None) -> dict:
    with writer_lock():
        return catalog.run(conn, roots or {}, full=full, only_if_flagged=only_if_flagged,
                           paced=paced, rebuild=rebuild, agent=agent)


def reindex_due(conn: sqlite3.Connection, *, read_only: bool = False) -> bool:
    """Settings invalidate all projections; parser revisions refresh only their own kind."""
    fingerprint = config.index_fingerprint()
    if db.get_meta(conn, "config_fingerprint") != fingerprint:
        # A page read must not wait on the writer. The index command records the change
        # and the due flag together before starting its pass.
        if read_only:
            return True
        db.set_meta(conn, "config_fingerprint", fingerprint)
        db.set_meta(conn, "needs_reindex", "1")
        conn.commit()
    return (db.get_meta(conn, "needs_reindex") == "1" or search_rows.pending(conn)
            or bool(catalog.stale_revisions(conn, {kind: agents.catalog_policy(kind) for kind in agents.all()}))
            or bool(catalog.changed_roots(conn, {kind: agents.adapter(kind).source_root() for kind in agents.all()})))


def ensure_indexed(conn: sqlite3.Connection, roots: Mapping[str, str] | None = None) -> dict | None:
    """Runs the due pass in this process; the server leaves it to a background pass instead."""
    if not reindex_due(conn):
        return None
    return index_all(conn, roots=roots, only_if_flagged=True)


def index_age_seconds(conn: sqlite3.Connection) -> float | None:
    value = db.get_meta(conn, "indexed_through")
    if not value:
        return None
    return (datetime.now(timezone.utc) - datetime.fromisoformat(value)).total_seconds()
