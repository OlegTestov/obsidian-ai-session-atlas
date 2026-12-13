"""Check FTS on disposable snapshots and repair confirmed corruption."""
from __future__ import annotations

import ctypes
import errno
import fcntl
import os
import shutil
import sqlite3
import threading
import time
from contextlib import ExitStack, closing, contextmanager
from datetime import datetime, timezone
from pathlib import Path

from . import db, index, search_journal

CHECK_EVERY = 6 * 3600
RETRY_SOON = 10 * 60
TABLES = ("fts", "fts_paths")
META = {"checked_at": "search_checked_at", "result": "search_check_result",
        "repaired_at": "search_repaired_at", "error": "search_last_error"}
RETRY_META = "search_check_retry_seconds"
CHECK_DIR = "search-check"
CHECK_LOCK = "search-check.lock"
CORRUPTION_LABELS = {"malformed", "fts5 corruption", "fts5 checksum mismatch"}
SQLITE_CORRUPT = getattr(sqlite3, "SQLITE_CORRUPT", 11)
PERMANENT_CLONE_ERRORS = {errno.ENOTSUP, errno.EOPNOTSUPP, errno.EXDEV, errno.ENOSYS}
_thread = None
_thread_lock = threading.Lock()
_probe_after = 0.0


def _clone_file(source: Path, target: Path) -> None:
    # macOS cp -c falls back to copying the full file when cloning fails.
    clonefile = getattr(ctypes.CDLL(None, use_errno=True), "clonefile", None)
    if clonefile is None:
        raise OSError(errno.ENOSYS, os.strerror(errno.ENOSYS))
    clonefile.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int]
    clonefile.restype = ctypes.c_int
    if clonefile(os.fsencode(source), os.fsencode(target), 0):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def _sqlite_error(exc: sqlite3.Error) -> str:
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
                   "database or disk is full", "disk I/O error"):
        return message
    return name or type(exc).__name__


def _integrity(conn, table: str) -> None:
    conn.execute(f"INSERT INTO {table}({table},rank) VALUES('integrity-check',1)")


def _remove_clone(folder: Path) -> None:
    if folder.is_symlink():
        folder.unlink()
    elif folder.exists():
        shutil.rmtree(folder)


def cleanup(home=None) -> None:
    home = Path(db.atlas_home() if home is None else home)
    folder = home / CHECK_DIR
    try:
        if folder.is_symlink() or folder.exists():
            with (home / CHECK_LOCK).open("a") as lock:
                # Another process may be checking the catalog during server startup.
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                _remove_clone(folder)
    except OSError:
        pass


def _check_clone(path: Path, report: dict, tables, results) -> None:
    folder = path.parent / CHECK_DIR
    _remove_clone(folder)
    folder.mkdir(mode=0o700)
    try:
        clone = folder / path.name
        wal = path.with_name(path.name + "-wal")
        with closing(_open_live(path)) as live, index.writer_lock(path.parent), live:
            # Server writes bypass index.lock, so SQLite must pin the WAL during both clones.
            live.execute("BEGIN IMMEDIATE")
            report.setdefault("snapshot_at", _checked_at())
            _clone_file(path, clone)
            if wal.exists():
                _clone_file(wal, folder / wal.name)
        # SQLite needs to replay the copied WAL and create its own shared-memory file.
        try:
            with closing(sqlite3.connect(clone)) as conn:
                for table in tables:
                    try:
                        _integrity(conn, table)
                    except sqlite3.Error as exc:
                        results[table] = _sqlite_error(exc)
                    else:
                        results[table] = "ok"
        except sqlite3.Error as exc:
            for table in tables:
                results.setdefault(table, _sqlite_error(exc))
    finally:
        _remove_clone(folder)


def _open_live(path: Path, *, timeout=10.0) -> sqlite3.Connection:
    return sqlite3.connect(path.resolve().as_uri() + "?mode=rw", uri=True, timeout=timeout)


def _rebuild(path: Path, tables, report) -> None:
    with closing(_open_live(path)) as conn:
        # A large rebuild should release both writer locks before checkpointing.
        conn.execute("PRAGMA wal_autocheckpoint=0")
        for table in tables:
            with index.writer_lock(path.parent):
                try:
                    conn.execute("BEGIN IMMEDIATE")
                    conn.execute(f"INSERT INTO {table}({table}) VALUES('rebuild')")
                    conn.commit()
                except Exception as exc:
                    report["rebuild"][table] = _error(exc)
                    # Older sqlite3 context managers can leave a failed commit open.
                    conn.rollback()
                    raise
            report["rebuild"][table] = "ok"
            try:
                conn.execute("PRAGMA wal_checkpoint(PASSIVE)").fetchone()
            except sqlite3.Error as exc:
                report.setdefault("checkpoint_errors", {})[table] = _sqlite_error(exc)


def _corruption(result: str) -> bool:
    return result in CORRUPTION_LABELS or result.startswith("SQLITE_CORRUPT")


@contextmanager
def _timed(report, phase):
    start = time.monotonic()
    try:
        yield
    finally:
        report["phase_seconds"][phase] = round(time.monotonic() - start, 3)


def _snapshot(path, report, phase, tables):
    results = report[phase + "_tables"]
    with _timed(report, phase):
        _check_clone(path, report, tables, results)
    for result in results.values():
        if result != "ok" and not _corruption(result):
            _skip(report, result)
            return []
    return [table for table, result in results.items() if _corruption(result)]


def _run_check(path, report):
    suspect = _snapshot(path, report, "clone", TABLES)
    if not suspect:
        return
    confirmed = _snapshot(path, report, "confirm", suspect)
    false_alarms = [table for table in suspect if report["confirm_tables"][table] == "ok"]
    if false_alarms:
        search_journal.write(path.parent, "clone_false_alarm", tables=false_alarms)
    if not confirmed:
        return
    with _timed(report, "rebuild"):
        try:
            _rebuild(path, confirmed, report)
        except Exception as exc:
            report["rebuild_error"] = _error(exc)
            _skip(report, report["rebuild_error"])
    rebuilt = [table for table, result in report["rebuild"].items() if result == "ok"]
    report["rebuild_committed"] = bool(rebuilt)
    verify = confirmed if _corruption(report.get("rebuild_error", "")) else rebuilt
    if not verify:
        return
    remaining = _snapshot(path, report, "verify", verify)
    report["repaired"] = [table for table in rebuilt if report["verify_tables"][table] == "ok"]
    if remaining:
        errors = (report["verify_tables"][table] for table in remaining)
        report.pop("reason", None)
        report.update(result="broken", error="; ".join(dict.fromkeys(errors)))
    elif report["repaired"] and report["result"] != "skipped":
        report["result"] = "repaired"


def _checked_at() -> str:
    return datetime.fromtimestamp(time.time(), timezone.utc).isoformat(timespec="seconds")


def _record(path: Path, report: dict) -> None:
    with closing(_open_live(path, timeout=30.0)) as conn, conn:
        for key in ("checked_at", "result", "error"):
            db.set_meta(conn, META[key], report[key] or "")
        db.set_meta(conn, RETRY_META, str(report["retry_seconds"]))
        if report["repaired"]:
            db.set_meta(conn, META["repaired_at"], report["checked_at"])


def check(home=None) -> dict:
    home = Path(db.atlas_home() if home is None else home)
    path = home / db.DB_FILENAME
    start = time.monotonic()
    report = _new_report()
    with ExitStack() as stack:
        try:
            lock = stack.enter_context((home / CHECK_LOCK).open("a"))
            # The synchronous CLI and the server share the snapshot directory.
            fcntl.flock(lock, fcntl.LOCK_EX)
            _run_check(path, report)
        except Exception as exc:
            _skip_error(report, exc)
        _finish(path, report, start)
    return report


def _new_report() -> dict:
    return {"result": "ok", "clone_tables": {}, "confirm_tables": {}, "rebuild": {},
            "rebuild_committed": False, "verify_tables": {}, "phase_seconds": {},
            "repaired": [], "error": None, "retry_seconds": CHECK_EVERY}


def _error(exc: Exception) -> str:
    if isinstance(exc, sqlite3.Error):
        return _sqlite_error(exc)
    if isinstance(exc, OSError):
        return errno.errorcode.get(exc.errno, type(exc).__name__)
    return type(exc).__name__


def _skip(report, reason, retry_seconds=RETRY_SOON):
    if "rebuild_error" in report:
        retry_seconds = CHECK_EVERY
    report.update(result="skipped", reason=reason, error=reason, retry_seconds=retry_seconds)


def _skip_error(report, exc):
    permanent = isinstance(exc, OSError) and exc.errno in PERMANENT_CLONE_ERRORS
    _skip(report, _error(exc), CHECK_EVERY if permanent else RETRY_SOON)


def _finish(path: Path, report: dict, start: float) -> None:
    report["checked_at"] = _checked_at()
    report["tables"] = {**report["clone_tables"], **report["confirm_tables"], **report["verify_tables"]}
    try:
        _record(path, report)
    except Exception as exc:
        report["status_error"] = _error(exc)
    report["seconds"] = round(time.monotonic() - start, 3)
    search_journal.write(path.parent, "check", **report)


def status(conn) -> dict:
    values = dict(conn.execute("SELECT key,value FROM meta WHERE key IN (?,?,?,?)", tuple(META.values())))
    return {field: values.get(key) or None for field, key in META.items()}


def due(conn) -> bool:
    values = dict(conn.execute("SELECT key,value FROM meta WHERE key IN (?,?)", (META["checked_at"], RETRY_META)))
    checked = values.get(META["checked_at"])
    if not checked:
        return True
    try:
        age = time.time() - datetime.fromisoformat(checked).timestamp()
    except (ValueError, OverflowError, OSError):
        return True
    return age >= (RETRY_SOON if values.get(RETRY_META) == str(RETRY_SOON) else CHECK_EVERY)


def _probe(home: Path) -> None:
    global _probe_after
    path = home / db.DB_FILENAME
    start = time.monotonic()
    try:
        uri = path.resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=0.1)) as conn:
            if not due(conn):
                return
        report = check(home)
    except Exception as exc:
        report = _new_report()
        _skip_error(report, exc)
        _finish(path, report, start)
    if report["result"] == "skipped" or "status_error" in report:
        # A busy or full catalog may also reject the status write.
        delayed = report["result"] == "skipped" or "rebuild_error" in report
        delay = report["retry_seconds"] if delayed else RETRY_SOON
        _probe_after = time.monotonic() + delay


def maybe_start() -> None:
    global _thread, _probe_after
    try:
        from . import catchup

        with _thread_lock:
            if time.monotonic() < _probe_after or (_thread is not None and _thread.is_alive()):
                return
            if catchup._index_pass_alive():
                return
            home = Path(db.atlas_home())
            _thread = threading.Thread(target=lambda: _probe(home), name="search-check", daemon=True)
            _probe_after = time.monotonic() + 15
            _thread.start()
    except Exception:
        pass
