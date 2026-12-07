from __future__ import annotations

import errno
import sqlite3
from contextlib import closing

import pytest

from atlas import db, search_health
from tests.test_search_health import MARKER, _journal

FTS_BLOB_ERROR = 'fts5: corruption found reading blob 137438953482 from table "fts"'


@pytest.mark.parametrize(("error", "reason"), [
    (sqlite3.OperationalError("database is locked"), "database is locked"),
    (sqlite3.OperationalError("database is busy"), "database is busy"),
    (sqlite3.OperationalError("database or disk is full"), "database or disk is full"),
    (sqlite3.OperationalError("disk I/O error"), "disk I/O error"),
    (sqlite3.OperationalError(FTS_BLOB_ERROR), "OperationalError"),
    (RuntimeError(MARKER), "RuntimeError"),
])
def test_transient_check_failure_backs_off(atlas_env, monkeypatch, error, reason):
    started = 1_800_000_000
    monkeypatch.setattr(search_health.time, "time", lambda: started)

    def fail(conn, table):
        raise error

    monkeypatch.setattr(search_health, "_integrity", fail)
    with closing(db.connect()) as conn:
        result = search_health.check()
        assert result["result"] == "skipped" and result["reason"] == reason
        assert search_health.status(conn)["error"] == reason
        assert search_health.status(conn)["result"] == "skipped"
        assert not result["rebuild"]
        monkeypatch.setattr(search_health.time, "time", lambda: started + 15)
        assert not search_health.due(conn)
        monkeypatch.setattr(search_health.time, "time", lambda: started + 599)
        assert not search_health.due(conn)
        monkeypatch.setattr(search_health.time, "time", lambda: started + 600)
        assert search_health.due(conn)
    assert _journal(atlas_env["home"])[-1]["reason"] == reason


@pytest.mark.parametrize(("message", "label"), [
    (FTS_BLOB_ERROR, "fts5 corruption"),
    ("database disk image is malformed", "malformed"),
    ("fts5: checksum mismatch", "fts5 checksum mismatch"),
])
def test_corruption_without_error_attributes_is_repaired(atlas_env, monkeypatch, message, label):
    integrity = search_health._integrity
    fts_checks = 0

    def corrupt(conn, table):
        nonlocal fts_checks
        if table == "fts":
            fts_checks += 1
            if fts_checks <= 2:
                raise sqlite3.DatabaseError(message)
        integrity(conn, table)

    monkeypatch.setattr(search_health, "_integrity", corrupt)
    with closing(db.connect()) as conn:
        result = search_health.check()
        assert result["result"] == "repaired"
        assert search_health.status(conn)["repaired_at"] == result["checked_at"]
    entry = _journal(atlas_env["home"])[-1]
    assert entry["clone_tables"]["fts"] == entry["confirm_tables"]["fts"] == label
    journal = (atlas_env["home"] / "search-journal.jsonl").read_text()
    assert message not in journal and "137438953482" not in journal


def test_clean_verify_after_failed_rebuild_does_not_claim_repair(atlas_env, monkeypatch):
    integrity = search_health._integrity
    started = 1_800_000_000
    fts_checks = 0

    def corrupt(conn, table):
        nonlocal fts_checks
        if table == "fts":
            fts_checks += 1
            if fts_checks <= 2:
                raise sqlite3.DatabaseError("database disk image is malformed")
        integrity(conn, table)

    class CorruptRebuild(sqlite3.Connection):
        def execute(self, sql, *args):
            if "VALUES('rebuild')" in sql:
                raise sqlite3.DatabaseError("database disk image is malformed")
            return super().execute(sql, *args)

    monkeypatch.setattr(search_health, "_integrity", corrupt)
    monkeypatch.setattr(search_health, "_open_live",
                        lambda path, **kwargs: sqlite3.connect(path, factory=CorruptRebuild, **kwargs))
    monkeypatch.setattr(search_health.time, "time", lambda: started)
    with closing(db.connect()) as conn:
        result = search_health.check()
        assert result["verify_tables"] == {"fts": "ok"}
        assert result["repaired"] == [] and not result["rebuild_committed"]
        assert result["result"] == "skipped"
        assert result["rebuild"] == {"fts": "malformed"}
        assert search_health.status(conn)["repaired_at"] is None
        monkeypatch.setattr(search_health.time, "time", lambda: started + 600)
        assert not search_health.due(conn)
        monkeypatch.setattr(search_health.time, "time", lambda: started + 6 * 3600 - 1)
        assert not search_health.due(conn)
        monkeypatch.setattr(search_health.time, "time", lambda: started + 6 * 3600)
        assert search_health.due(conn)
    assert _journal(atlas_env["home"])[-1]["repaired"] == []


def test_unrecognized_sqlite_messages_are_filtered(atlas_env, monkeypatch):
    def fail(conn, table):
        raise sqlite3.OperationalError(f"near {MARKER}")

    monkeypatch.setattr(search_health, "_integrity", fail)
    with closing(db.connect()) as conn:
        assert search_health.check()["result"] == "skipped"
        assert search_health.status(conn)["error"] == "OperationalError"
        assert all(MARKER not in value for (value,) in conn.execute("SELECT value FROM meta"))
    assert MARKER not in (atlas_env["home"] / "search-journal.jsonl").read_text()


def test_disk_full_during_snapshot_is_transient(atlas_env, monkeypatch):
    def fail(source, target):
        raise OSError(errno.ENOSPC, MARKER)

    monkeypatch.setattr(search_health, "_clone_file", fail)
    with closing(db.connect()):
        result = search_health.check()
    assert result["result"] == "skipped" and result["retry_seconds"] == 600
    assert "ENOSPC" in result["reason"]


@pytest.mark.parametrize("phase", ["confirm", "verify"])
def test_io_error_during_later_snapshot_is_transient(atlas_env, monkeypatch, phase):
    integrity = search_health._integrity
    failing_pass = 2 if phase == "confirm" else 3
    count = 0

    def fail(conn, table):
        nonlocal count
        if table == "fts":
            count += 1
            if count == failing_pass:
                raise sqlite3.OperationalError("disk I/O error")
            raise sqlite3.DatabaseError("fts5: checksum mismatch")
        integrity(conn, table)

    monkeypatch.setattr(search_health, "_integrity", fail)
    with closing(db.connect()) as conn:
        result = search_health.check()
        assert search_health.status(conn)["result"] == "skipped"
    assert result["reason"] == "disk I/O error" and result["retry_seconds"] == 600
    assert result[phase + "_tables"] == {"fts": "disk I/O error"}
    assert result["rebuild_committed"] == (phase == "verify")


def test_probe_failure_is_recorded_and_delays_next_probe(atlas_env, monkeypatch):
    db.connect().close()
    monkeypatch.setattr(search_health, "_probe_after", 0)
    monkeypatch.setattr(search_health.time, "monotonic", lambda: 100)

    def fail(conn):
        raise RuntimeError(MARKER)

    monkeypatch.setattr(search_health, "due", fail)
    search_health._probe(atlas_env["home"])
    assert search_health._probe_after == 700
    with closing(db.connect()) as conn:
        assert search_health.status(conn)["error"] == "RuntimeError"
    assert _journal(atlas_env["home"])[-1]["result"] == "skipped"


def test_probe_backs_off_when_live_writer_blocks_metadata(atlas_env, monkeypatch):
    open_live = search_health._open_live

    def without_wait(path, **kwargs):
        live = open_live(path, **kwargs)
        live.execute("PRAGMA busy_timeout=0")
        return live

    monkeypatch.setattr(search_health, "_open_live", without_wait)
    monkeypatch.setattr(search_health, "_probe_after", 0)
    monkeypatch.setattr(search_health.time, "monotonic", lambda: 100)
    with closing(db.connect()) as conn:
        conn.execute("BEGIN IMMEDIATE")
        search_health._probe(atlas_env["home"])
        assert search_health.status(conn)["checked_at"] is None
    assert search_health._probe_after == 700
    entry = _journal(atlas_env["home"])[-1]
    assert entry["result"] == "skipped"
    assert entry["reason"] == entry["status_error"] == "database is locked"
