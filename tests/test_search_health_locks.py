from __future__ import annotations

import fcntl
import sqlite3
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from threading import Event

import pytest

from atlas import db, index, search_health, server
from tests.test_search_health import _journal


def test_snapshot_waits_for_index_lock_and_blocks_sqlite_writers(atlas_env, monkeypatch):
    started, copying = Event(), Event()
    home = atlas_env["home"]
    clone_file = search_health._clone_file
    copied = []

    def inspect(source, target):
        copying.set()
        with closing(sqlite3.connect(source.parent / db.DB_FILENAME, timeout=0)) as writer:
            with pytest.raises(sqlite3.OperationalError, match="locked"):
                writer.execute("BEGIN IMMEDIATE")
            assert writer.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] == 1
        clone_file(source, target)
        copied.append(source.name)

    def check():
        started.set()
        return search_health.check()

    monkeypatch.setattr(search_health, "_clone_file", inspect)
    with closing(db.connect()), ThreadPoolExecutor() as pool:
        with index.writer_lock(home):
            future = pool.submit(check)
            assert started.wait(5)
            assert not copying.wait(0.2)
        assert future.result(timeout=5)["result"] == "ok"
    assert copied == [db.DB_FILENAME, db.DB_FILENAME + "-wal"]


def test_rebuild_waits_for_index_lock_and_starts_in_sqlite_transaction(atlas_env, monkeypatch):
    confirming, release_confirmation, rebuilding = Event(), Event(), Event()
    home = atlas_env["home"]
    integrity = search_health._integrity
    open_live = search_health._open_live
    transactions = []
    checked = []

    def corrupt(conn, table):
        checked.append(table)
        if len(checked) == 3:
            confirming.set()
            assert release_confirmation.wait(5)
        if table == "fts" and len(checked) <= 3:
            problem = sqlite3.DatabaseError("corruption diagnostic")
            problem.sqlite_errorname = "SQLITE_CORRUPT_VTAB"
            raise problem
        return integrity(conn, table)

    def traced(path, **kwargs):
        live = open_live(path, **kwargs)
        statements = []

        def trace(sql):
            statements.append(sql)
            if "VALUES('rebuild')" in sql:
                transactions.append((live.in_transaction, "BEGIN IMMEDIATE" in statements))
                rebuilding.set()

        live.set_trace_callback(trace)
        return live

    monkeypatch.setattr(search_health, "_integrity", corrupt)
    monkeypatch.setattr(search_health, "_open_live", traced)
    with closing(db.connect()), ThreadPoolExecutor() as pool:
        future = pool.submit(search_health.check)
        assert confirming.wait(5)
        with index.writer_lock(home):
            release_confirmation.set()
            assert not rebuilding.wait(0.2)
        assert future.result(timeout=5)["result"] == "repaired"
    assert transactions == [(True, True)]


@pytest.mark.parametrize("fail_second_commit", [False, True])
def test_rebuild_commits_and_checkpoints_each_table_separately(atlas_env, monkeypatch, fail_second_commit):
    home = atlas_env["home"]
    integrity = search_health._integrity
    open_live = search_health._open_live
    writer_lock = index.writer_lock
    checks = dict.fromkeys(search_health.TABLES, 0)
    steps = []
    started = 1_800_000_000

    def corrupt(conn, table):
        checks[table] += 1
        if checks[table] <= 2:
            raise sqlite3.DatabaseError("fts5: checksum mismatch")
        integrity(conn, table)

    @contextmanager
    def lock(home):
        try:
            with writer_lock(home):
                steps.append("lock")
                yield
        finally:
            steps.append("unlock")

    def traced(path, **kwargs):
        live = open_live(path, **kwargs)
        rebuilt = None

        def trace(sql):
            nonlocal rebuilt
            if "VALUES('rebuild')" in sql:
                rebuilt = sql.split()[2].split("(")[0]
                steps.append(rebuilt)
                live.set_authorizer(authorize)
            elif sql in ("BEGIN IMMEDIATE", "COMMIT", "ROLLBACK", "PRAGMA wal_checkpoint(PASSIVE)"):
                steps.append(sql)

        def authorize(action, code, name, database, trigger):
            if (fail_second_commit and rebuilt == "fts_paths"
                    and action == sqlite3.SQLITE_TRANSACTION and code == "COMMIT"):
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        live.set_trace_callback(trace)
        live.set_authorizer(authorize)
        return live

    monkeypatch.setattr(index, "writer_lock", lock)
    monkeypatch.setattr(search_health, "_integrity", corrupt)
    monkeypatch.setattr(search_health, "_open_live", traced)
    monkeypatch.setattr(search_health.time, "time", lambda: started)
    with closing(db.connect()) as conn:
        result = search_health.check()
        start = steps.index("fts")
        committed = ["COMMIT", "unlock", "PRAGMA wal_checkpoint(PASSIVE)"]
        first = ["lock", "BEGIN IMMEDIATE", "fts", *committed]
        second = ["lock", "BEGIN IMMEDIATE", "fts_paths"]
        second += ["ROLLBACK", "unlock"] if fail_second_commit else committed
        assert steps[start - 2:start - 2 + len(first + second)] == first + second
        assert result["rebuild"]["fts"] == "ok"
        assert result["rebuild_committed"]
        assert search_health.status(conn)["repaired_at"] == result["checked_at"]
        if fail_second_commit:
            assert result["rebuild"]["fts_paths"] in ("SQLITE_AUTH", "DatabaseError")
            assert result["result"] == "skipped" and result["repaired"] == ["fts"]
            monkeypatch.setattr(search_health.time, "time", lambda: started + 600)
            assert not search_health.due(conn)
            monkeypatch.setattr(search_health.time, "time", lambda: started + 6 * 3600)
            assert search_health.due(conn)
        else:
            assert result["rebuild"]["fts_paths"] == "ok"
            assert result["result"] == "repaired" and result["repaired"] == ["fts", "fts_paths"]
    assert _journal(home)[-1]["rebuild"] == result["rebuild"]


@pytest.mark.parametrize("phase", ["clone", "rebuild", "record"])
def test_check_waits_for_sqlite_writer(atlas_env, monkeypatch, phase):
    path = atlas_env["home"] / db.DB_FILENAME
    integrity = search_health._integrity
    open_live = search_health._open_live
    locked = Event()
    timeouts = []
    fts_checks = 0

    def hold():
        with closing(sqlite3.connect(path)) as writer:
            writer.execute("BEGIN IMMEDIATE")
            locked.set()
            time.sleep(1)

    def traced(path, **kwargs):
        live = open_live(path, **kwargs)
        timeouts.append(live.execute("PRAGMA busy_timeout").fetchone()[0])
        return live

    def corrupt(conn, table):
        nonlocal fts_checks
        if table == "fts" and phase != "clone":
            fts_checks += 1
            if fts_checks == (2 if phase == "rebuild" else 3):
                pool.submit(hold)
                assert locked.wait(5)
            if fts_checks <= 2:
                raise sqlite3.DatabaseError("fts5: checksum mismatch")
        integrity(conn, table)

    monkeypatch.setattr(search_health, "_integrity", corrupt)
    monkeypatch.setattr(search_health, "_open_live", traced)
    with closing(db.connect()) as conn, ThreadPoolExecutor() as pool:
        if phase == "clone":
            pool.submit(hold)
            assert locked.wait(5)
        result = search_health.check()
        assert result["result"] == ("ok" if phase == "clone" else "repaired")
        assert "status_error" not in result
        status = search_health.status(conn)
        assert status["checked_at"] == result["checked_at"]
        assert status["repaired_at"] == (None if phase == "clone" else result["checked_at"])
    assert all(9_000 <= timeout <= 12_000 for timeout in timeouts[:-1])
    assert 28_000 <= timeouts[-1] <= 32_000


def test_concurrent_checks_serialize_snapshot_phases(monkeypatch):
    first, release_first, second_started, second = (Event() for _ in range(4))
    integrity = search_health._integrity

    def inspect(conn, table):
        if table == "fts":
            if first.is_set():
                second.set()
            else:
                first.set()
                assert release_first.wait(5)
        return integrity(conn, table)

    def check_second():
        second_started.set()
        return search_health.check()

    monkeypatch.setattr(search_health, "_integrity", inspect)
    with closing(db.connect()), ThreadPoolExecutor() as pool:
        one = pool.submit(search_health.check)
        try:
            assert first.wait(5)
            two = pool.submit(check_second)
            assert second_started.wait(5)
            assert not second.wait(0.2)
        finally:
            release_first.set()
        assert one.result(timeout=5)["result"] == two.result(timeout=5)["result"] == "ok"
    assert second.is_set()


@pytest.mark.parametrize("checking", [False, True])
def test_server_start_removes_only_idle_leftover_clone(atlas_env, monkeypatch, checking):
    home = atlas_env["home"]
    folder = home / "search-check"
    folder.mkdir()
    (folder / db.DB_FILENAME).touch()
    for name in ("PORT", "ALLOWED_HOSTS", "ALLOWED_ORIGINS"):
        monkeypatch.setattr(server, name, getattr(server, name))
    class IdleServer(server.Server):
        def __init__(self, address, handler):
            super().__init__(address, handler, bind_and_activate=False)

        def serve_forever(self):
            pass

    monkeypatch.setattr(server, "Server", IdleServer)
    with (home / "search-check.lock").open("a") as lock:
        if checking:
            fcntl.flock(lock, fcntl.LOCK_EX)
        server.serve(port=0)
    assert folder.exists() == checking
