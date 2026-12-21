"""Commit-aware search index diagnostics."""
from __future__ import annotations

import contextlib
import fcntl
import gzip
import json
import os
import shutil
import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

MAX_BYTES = 5 * 1024 * 1024
CHECKS_MAX_BYTES = 1024 * 1024
EVIDENCE_DIR = "search-corruption"
EVIDENCE_KEPT = 5
OPEN_CASE = "open"
SQLITE_CORRUPT = getattr(sqlite3, "SQLITE_CORRUPT", 11)


def write(home, event, **fields) -> None:
    entry = {"ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
             "pid": os.getpid(), "event": event, **fields}
    path = Path(home) / "search-journal.jsonl"
    try:
        # A separate lock keeps rotation and append together across server and CLI processes.
        with path.with_suffix(".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            _append(path, entry, MAX_BYTES)
            if event != "fts_write":
                # Session writes can rotate the journal within hours; check results must outlive them.
                _append(Path(home) / "search-checks.jsonl", entry, CHECKS_MAX_BYTES)
    except OSError:
        pass


def _append(path, entry, limit):
    if path.exists() and path.stat().st_size > limit:
        path.replace(path.with_suffix(".1.jsonl"))
    with path.open("a", encoding="utf-8") as out:
        out.write(json.dumps(entry, separators=(",", ":")) + "\n")


def keep_evidence(home) -> None:
    """Save the writes that led to a confirmed corruption before rotation drops them."""
    path = Path(home) / "search-journal.jsonl"
    folder = Path(home) / EVIDENCE_DIR
    try:
        folder.mkdir(mode=0o700, exist_ok=True)
        if (folder / OPEN_CASE).exists():
            return                         # a repair that keeps failing must not push out the first copy
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
        with path.with_suffix(".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with gzip.open(folder / f"{stamp}.jsonl.gz", "wb") as out:
                for part in (path.with_suffix(".1.jsonl"), path):
                    if part.exists():
                        with part.open("rb") as src:
                            shutil.copyfileobj(src, out)
        (folder / OPEN_CASE).touch()
        for old in sorted(folder.glob("*.jsonl.gz"))[:-EVIDENCE_KEPT]:
            old.unlink()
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


def close_evidence(home) -> None:
    """The index is sound again: the next corruption is a new case."""
    with contextlib.suppress(OSError):
        os.unlink(Path(home) / EVIDENCE_DIR / OPEN_CASE)


def error_label(exc: sqlite3.Error) -> str:
    # Older Python lacks SQLite error codes, and FTS5 diagnostics can include blob IDs.
    message = str(exc)
    if isinstance(exc, sqlite3.DatabaseError) and not isinstance(exc, sqlite3.OperationalError):
        if message == "database disk image is malformed":
            return "malformed"
        if message.startswith("fts5:"):
            return "fts5 checksum mismatch" if message == "fts5: checksum mismatch" else "fts5 corruption"
    name = getattr(exc, "sqlite_errorname", None)
    if name and name.startswith("SQLITE_CORRUPT"):
        return name
    if (getattr(exc, "sqlite_errorcode", 0) & 0xFF) == SQLITE_CORRUPT:
        return "SQLITE_CORRUPT"
    if message in ("database is locked", "database table is locked", "database is busy",
                   "database or disk is full", "disk I/O error",
                   "unable to open database file", "file is not a database"):
        return message
    return name or type(exc).__name__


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
