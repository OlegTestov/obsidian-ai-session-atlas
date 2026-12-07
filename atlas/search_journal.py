"""Commit-aware search index diagnostics."""
from __future__ import annotations

import fcntl
import json
import os
import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

MAX_BYTES = 5 * 1024 * 1024


def write(home, event, **fields) -> None:
    entry = {"ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
             "pid": os.getpid(), "event": event, **fields}
    path = Path(home) / "search-journal.jsonl"
    try:
        # A separate lock keeps rotation and append together across server and CLI processes.
        with path.with_suffix(".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if path.exists() and path.stat().st_size > MAX_BYTES:
                path.replace(path.with_suffix(".1.jsonl"))
            with path.open("a", encoding="utf-8") as out:
                out.write(json.dumps(entry, separators=(",", ":")) + "\n")
    except OSError:
        pass


def drop(conn, reason: str) -> None:
    if isinstance(conn, Connection):
        write(conn.journal_home, "fts_write", op="drop", reason=reason)
        return
    try:
        filename = conn.execute("PRAGMA database_list").fetchone()[2]
        if filename:
            write(Path(filename).parent, "fts_write", op="drop", reason=reason)
    except sqlite3.Error:
        pass


@dataclass
class Write:
    op: str
    session_id: str
    rows_deleted: int = 0
    rows_inserted: int = 0


class Connection(sqlite3.Connection):
    def __init__(self, path, *args, **kwargs):
        super().__init__(path, *args, **kwargs)
        self.journal_home = Path(path).absolute().parent
        self.fts_writes: list[Write] = []
        self.fts_write: Write | None = None

    def _finish(self, committed: bool) -> None:
        writes, self.fts_writes = self.fts_writes, []
        current, self.fts_write = self.fts_write, None
        if not committed:
            return
        for change in writes:
            write(self.journal_home, "fts_write", **vars(change))
        if current is not None:
            write(self.journal_home, "fts_write", partial=True, **vars(current))

    def commit(self) -> None:
        active = self.in_transaction
        super().commit()
        self._finish(active)

    def rollback(self) -> None:
        super().rollback()
        self._finish(False)

    def __exit__(self, exc_type, exc_value, traceback):
        active = self.in_transaction
        # sqlite3 can commit or roll back directly in C when a context exits.
        try:
            result = super().__exit__(exc_type, exc_value, traceback)
        except BaseException:
            self._finish(False)
            raise
        self._finish(active and exc_type is None)
        return result
