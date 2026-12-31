"""Scan states of large transcripts, kept on disk between server starts.

`costs` reads a transcript once and then only its new bytes, but that memory was lost on every
restart: live sessions with their subagents are gigabytes, half a minute of work. The states live
in their own small file: the catalog can be locked by the indexer and is rebuilt on its own terms.
A missing, old or damaged store only means the transcripts are read again.
"""
from __future__ import annotations

import contextlib
import json
import os
import sqlite3
import zlib
from hashlib import sha256

from .db import atlas_home

FILENAME = "cost-states.sqlite3"
MIN_BYTES = 256 * 1024       # a smaller file is quicker to read than to look up
GROWTH = 50                  # saved again after growing by 1/50: rewriting a state costs more than reading that
TAIL_BYTES = 512             # these bytes before the offset tell the same file from a rewritten one
_FORMAT = 1

_saved: dict[str, int] = {}          # path -> offset of the state on disk
_pending: dict[str, tuple] = {}      # path -> (inode, offset, state): written together by flush()


def _path() -> str:
    return os.path.join(atlas_home(), FILENAME)


def _connect() -> sqlite3.Connection:
    path = _path()
    fresh = not os.path.exists(path)
    conn = sqlite3.connect(path, timeout=1.0)
    if fresh:
        os.chmod(path, 0o600)
    conn.execute("CREATE TABLE IF NOT EXISTS states (path TEXT PRIMARY KEY, rates TEXT, inode INTEGER, "
                 "offset INTEGER, tail TEXT, state BLOB)")
    return conn


def _drop_damaged(error: Exception) -> None:
    # A locked or full disk is an OperationalError: the file itself is fine then.
    if isinstance(error, sqlite3.DatabaseError) and not isinstance(error, sqlite3.OperationalError):
        with contextlib.suppress(OSError):
            os.unlink(_path())


def _tail(path: str, offset: int) -> str:
    with open(path, "rb") as fh:
        fh.seek(max(0, offset - TAIL_BYTES))
        return sha256(fh.read(min(offset, TAIL_BYTES))).hexdigest()


def _pack(state: list) -> bytes:
    total, after, seen, unknown, *rest = state
    return zlib.compress(json.dumps([total, after, sorted(seen), sorted(unknown), *rest]).encode("utf-8"), 1)


def _unpack(blob: bytes) -> list:
    total, after, seen, unknown, recorded, stamp, last_ts, rows, ctx, model = json.loads(zlib.decompress(blob))
    return [total, after, set(seen), set(unknown), recorded, stamp, last_ts,
            None if rows is None else [tuple(r) for r in rows], ctx, model]


def load(path: str, inode: int, size: int, rates: str, need_rows: bool):
    """(offset, state) saved for this very file at these prices, or None."""
    if size < MIN_BYTES:
        return None
    try:
        conn = _connect()
        try:
            row = conn.execute("SELECT offset, tail, state FROM states WHERE path=? AND rates=? AND inode=?",
                               (path, f"{_FORMAT}:{rates}", inode)).fetchone()
        finally:
            conn.close()
        if row is None or row[0] > size or row[1] != _tail(path, row[0]):
            return None
        state = _unpack(row[2])
    except (OSError, sqlite3.Error, zlib.error, ValueError, TypeError) as error:
        _drop_damaged(error)
        return None
    if need_rows and state[7] is None:
        return None
    _saved[path] = row[0]
    return row[0], state


def note(path: str, inode: int, offset: int, state: list) -> None:
    """Remember a state for the next flush, once the file has grown enough since the last one."""
    last = _saved.get(path, 0)
    if offset >= MIN_BYTES and (offset < last or offset - last >= max(MIN_BYTES, offset // GROWTH)):
        _pending[path] = (inode, offset, state)


def flush(rates: str) -> None:
    if not _pending:
        return
    batch = dict(_pending)
    _pending.clear()
    try:
        rows = [(path, f"{_FORMAT}:{rates}", inode, offset, _tail(path, offset), _pack(state))
                for path, (inode, offset, state) in batch.items() if os.path.exists(path)]
        conn = _connect()
        try:
            with conn:
                conn.executemany("INSERT OR REPLACE INTO states VALUES (?,?,?,?,?,?)", rows)
                gone = [(p,) for (p,) in conn.execute("SELECT path FROM states") if not os.path.exists(p)]
                conn.executemany("DELETE FROM states WHERE path=?", gone)
        finally:
            conn.close()
    except (OSError, sqlite3.Error, ValueError, TypeError, RuntimeError) as error:
        _drop_damaged(error)     # RuntimeError: another request added replies to this state meanwhile
        return
    _saved.update({row[0]: row[3] for row in rows})
