from __future__ import annotations

import errno
import fcntl
import gzip
import json
import sqlite3
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from urllib.request import urlopen

import pytest

from atlas import catchup, cli, db, index, search_health, search_rows, server, store
from tests.conftest import assistant_tool, user_text

MARKER = "privatejournalmarker"


def _journal(home):
    path = home / "search-journal.jsonl"
    return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []


def _index(conn, env):
    return index.index_all(conn, roots={"claude": str(env["projects"])})


def test_healthy_clone_replays_wal_without_holding_live_writer_lock(atlas_env, write_session, monkeypatch):
    write_session("p", [user_text(MARKER)])
    home = atlas_env["home"]
    leftovers = home / "search-check"
    leftovers.mkdir()
    (leftovers / "leftover").touch()
    integrity = search_health._integrity
    seen = []

    def inspect(clone, table):
        assert not (leftovers / "leftover").exists()
        assert (leftovers / "atlas.sqlite3-wal").exists()
        assert clone.execute("SELECT COUNT(*) FROM fts WHERE fts MATCH ?", (MARKER,)).fetchone()[0] == 2
        with (home / "index.lock").open("a") as lock, closing(db.connect()) as live:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            live.execute("BEGIN IMMEDIATE")
        seen.append(table)
        return integrity(clone, table)

    monkeypatch.setattr(search_health, "_integrity", inspect)
    with closing(db.connect()) as conn:
        assert _index(conn, atlas_env)["indexed"] == 1
        result = search_health.check()
        assert search_health.status(conn) == {
            "checked_at": result["checked_at"], "result": "ok", "repaired_at": None, "error": None,
        }
    assert seen == ["fts", "fts_paths"]
    assert result["tables"] == dict.fromkeys(seen, "ok")
    assert not leftovers.exists()
    entry = _journal(home)[-1]
    assert entry["event"] == "check" and entry["result"] == "ok"
    assert entry["snapshot_at"] <= entry["checked_at"]
    assert entry["seconds"] >= 0 and entry["phase_seconds"].keys() == {"clone"}


@pytest.mark.parametrize(("table", "column", "marker"), [
    ("fts", "user_text", MARKER), ("fts_paths", "blob", "privatepathmarker"),
])
def test_repair_restores_search_and_preserves_rowids(atlas_env, write_session, table, column, marker):
    write_session("p", [user_text(MARKER), assistant_tool("Bash", {"command": "cat /tmp/privatepathmarker"})])
    with closing(db.connect()) as conn:
        assert _index(conn, atlas_env)["indexed"] == 1
        rowid = conn.execute(f"SELECT rowid FROM {table} WHERE turn=1").fetchone()[0]
        mapping = [tuple(row) for row in conn.execute("SELECT * FROM fts_rows ORDER BY 1, 2")]
        original = conn.execute(f"SELECT {column} FROM {table} WHERE rowid=?", (rowid,)).fetchone()[0]
        placeholder = "fixture payload for the catalog shadow table"[:len(original)]
        conn.execute(f"UPDATE {table} SET {column}=? WHERE rowid=?", (placeholder, rowid))
        conn.commit()
    # Equal-sized bytes change only content on SQLite builds that protect FTS shadow tables.
    path = Path(db.db_path())
    catalog = path.read_bytes()
    assert catalog.count(placeholder.encode()) == 1
    path.write_bytes(catalog.replace(placeholder.encode(), original.encode()))
    with closing(db.connect()) as conn:
        assert conn.execute(f"SELECT rowid FROM {table} WHERE {table} MATCH ? AND turn=1",
                            (marker,)).fetchone() is None
        with pytest.raises(sqlite3.DatabaseError):
            conn.execute(f"INSERT INTO {table}({table},rank) VALUES('integrity-check',1)")
        conn.commit()
        result = search_health.check()
        assert result["result"] == "repaired" and result["repaired"] == [table]
        assert result["tables"][table] == "ok"
        assert search_health.status(conn)["repaired_at"] == result["checked_at"]
        conn.execute(f"INSERT INTO {table}({table},rank) VALUES('integrity-check',1)")
        assert conn.execute(f"SELECT rowid FROM {table} WHERE {table} MATCH ? AND turn=1",
                            (marker,)).fetchone()[0] == rowid
        assert [tuple(row) for row in conn.execute("SELECT * FROM fts_rows ORDER BY 1, 2")] == mapping
    entry = _journal(atlas_env["home"])[-1]
    assert entry["event"] == "check" and entry["repaired"] == [table]
    original_error = entry["clone_tables"][table]
    assert original_error in ("malformed", "fts5 checksum mismatch", "fts5 corruption", "SQLITE_CORRUPT_VTAB")
    assert entry["confirm_tables"] == {table: original_error}
    assert entry["rebuild"] == {table: "ok"}
    assert entry["verify_tables"] == {table: "ok"}
    assert entry["phase_seconds"].keys() == {"clone", "confirm", "rebuild", "verify"}


def test_clone_error_is_skipped_and_does_not_log_paths(atlas_env, monkeypatch):
    db.connect().close()
    home = atlas_env["home"]
    started = 1_800_000_000
    monkeypatch.setattr(search_health.time, "time", lambda: started)

    def fail(source, target):
        target.touch()
        raise OSError(errno.ENOTSUP, f"cannot copy {MARKER}", source)

    monkeypatch.setattr(search_health, "_clone_file", fail)
    result = search_health.check(home)
    assert result["result"] == "skipped" and "ENOTSUP" in result["reason"]
    assert not (home / "search-check").exists()
    assert _journal(home)[-1]["reason"] == result["reason"]
    assert MARKER not in (home / "search-journal.jsonl").read_text()
    with closing(db.connect()) as conn:
        assert search_health.status(conn)["result"] == "skipped"
        monkeypatch.setattr(search_health.time, "time", lambda: started + 6 * 3600 - 1)
        assert not search_health.due(conn)
        monkeypatch.setattr(search_health.time, "time", lambda: started + 6 * 3600)
        assert search_health.due(conn)


@pytest.mark.parametrize("persistent", [False, True])
def test_snapshot_confirmation_and_verification(atlas_env, monkeypatch, persistent):
    integrity = search_health._integrity
    calls = []

    def inject(conn, table):
        db_file = Path(conn.execute("PRAGMA database_list").fetchone()[2])
        cloned = db_file.parent.name == "search-check"
        calls.append((cloned, table))
        if cloned and table == "fts" and (persistent or len(calls) == 1):
            raise sqlite3.DatabaseError("fts5: checksum mismatch")
        return integrity(conn, table)

    trace = []
    with closing(db.connect()) as conn:
        # A separate live connection lets the trace distinguish checks from rebuilds.
        open_live = search_health._open_live

        def traced(path, **kwargs):
            live = open_live(path, **kwargs)
            live.set_trace_callback(trace.append)
            return live

        monkeypatch.setattr(search_health, "_open_live", traced)
        monkeypatch.setattr(search_health, "_integrity", inject)
        result = search_health.check()
        status = search_health.status(conn)
    assert calls[:3] == [(True, "fts"), (True, "fts_paths"), (True, "fts")]
    assert result["repaired"] == []
    assert any("BEGIN IMMEDIATE" in sql for sql in trace)
    assert not any("VALUES('integrity-check'" in sql for sql in trace)
    rebuilt = [sql for sql in trace if "VALUES('rebuild')" in sql]
    journal = _journal(atlas_env["home"])
    events = [entry["event"] for entry in journal]
    assert (atlas_env["home"] / "search-corruption" / "open").exists() is persistent   # broken: the case stays open
    if persistent:
        monkeypatch.setattr(search_health, "_integrity", integrity)
        search_health.check()
        assert [p.suffix for p in (atlas_env["home"] / "search-corruption").iterdir()] == [".gz"]
    assert journal[-1]["clone_tables"]["fts"] == "fts5 checksum mismatch"
    if persistent:
        assert len(rebuilt) == 1 and calls[3:] == [(True, "fts")]
        assert result["result"] == "broken" and status["error"] == "fts5 checksum mismatch"
        assert status["repaired_at"] is None
        assert journal[-1]["verify_tables"] == {"fts": "fts5 checksum mismatch"}
        assert events == ["check"]
    else:
        assert rebuilt == [] and calls[3:] == []
        assert result["result"] == "ok" and status["error"] is None
        assert journal[-1]["confirm_tables"] == {"fts": "ok"}
        assert events == ["clone_false_alarm", "check"]


def test_due_uses_last_check_and_six_hour_interval(monkeypatch):
    started = 1_800_000_000
    with closing(db.connect()) as conn:
        assert search_health.due(conn)
        monkeypatch.setattr(search_health.time, "time", lambda: started)
        assert search_health.check()["result"] == "ok"
        assert search_health.due(conn) is False
        monkeypatch.setattr(search_health.time, "time", lambda: started + 6 * 3600 - 1)
        assert search_health.due(conn) is False
        monkeypatch.setattr(search_health.time, "time", lambda: started + 6 * 3600)
        assert search_health.due(conn) is True


def test_maybe_start_checks_only_when_idle_and_due(monkeypatch):
    threads = []
    calls = []

    class Thread:
        def __init__(self, *, target, name, daemon):
            assert daemon and name == "search-check"
            self.target = target
            threads.append(self)

        def start(self):
            pass

        def is_alive(self):
            return True

    db.connect().close()
    monkeypatch.setattr(search_health, "_thread", None)
    monkeypatch.setattr(search_health, "_probe_after", 0)
    monkeypatch.setattr(search_health.threading, "Thread", Thread)
    def check(home):
        calls.append(home)
        return {"result": "ok"}

    monkeypatch.setattr(search_health, "check", check)
    monkeypatch.setattr(catchup, "_catchup_proc", SimpleNamespace(is_alive=lambda: True))
    search_health.maybe_start()
    assert threads == []
    monkeypatch.setattr(catchup, "_catchup_proc", None)
    search_health.maybe_start()
    monkeypatch.setattr(search_health, "_probe_after", 0)
    search_health.maybe_start()
    assert len(threads) == 1 and calls == []
    threads[0].target()
    assert len(calls) == 1
    with closing(db.connect()) as conn:
        db.set_meta(conn, "search_checked_at", "2099-01-01T00:00:00+00:00")
        conn.commit()
    threads[0].target()
    assert len(calls) == 1


def test_catch_up_offers_a_check_only_when_pass_is_idle(monkeypatch):
    calls = []
    monkeypatch.setattr(search_health, "maybe_start", lambda: calls.append(True))
    monkeypatch.setattr(catchup, "_catchup_at", server.time.monotonic())
    monkeypatch.setattr(catchup, "_catchup_proc", SimpleNamespace(is_alive=lambda: True))
    assert catchup.catch_up(wait=False) is True and calls == []
    monkeypatch.setattr(catchup, "_catchup_proc", None)
    assert catchup.catch_up(wait=False) is False and calls == [True]


def test_committed_snapshot_tail_and_purge_journal(atlas_env, write_session):
    path = Path(write_session("p", [user_text(MARKER)]))
    with closing(db.connect()) as conn:
        assert _index(conn, atlas_env)["indexed"] == 1
        with path.open("a") as out:
            out.write(user_text("later request", ts="2026-09-01T10:01:00Z"))
        assert _index(conn, atlas_env)["tail"] == 1
        path.unlink()
        assert _index(conn, atlas_env)["removed"] == 1
    home = atlas_env["home"]
    journal = _journal(home)
    assert [(e["op"], e["session_id"], e["rows_deleted"], e["rows_inserted"]) for e in journal] == [
        ("snapshot", path.stem, 0, 3), ("tail", path.stem, 3, 4), ("purge", path.stem, 4, 0),
    ]
    assert all(e["event"] == "fts_write" and e["pid"] > 0 and e["ts"].endswith("+00:00") for e in journal)
    assert MARKER not in (home / "search-journal.jsonl").read_text()
    assert str(path) not in (home / "search-journal.jsonl").read_text()


def test_rollback_discards_journal_record_even_on_a_later_commit(atlas_env, write_session):
    path = Path(write_session("p", [user_text(MARKER)]))
    home = atlas_env["home"]
    with closing(db.connect()) as conn:
        _index(conn, atlas_env)
        before = _journal(home)
        store.purge(conn, path.stem)
        assert _journal(home) == before
        conn.rollback()
        with pytest.raises(RuntimeError, match="outer write"), search_rows.writing(conn):
            store.purge(conn, path.stem)
            raise RuntimeError("outer write")
        conn.commit()
        assert _journal(home) == before
        assert conn.execute("SELECT COUNT(*) FROM fts").fetchone()[0] == 2
        with conn:
            store.purge(conn, path.stem)
        assert _journal(home)[-1]["op"] == "purge"
        assert len(_journal(home)) == len(before) + 1


def test_journal_rotation_and_io_errors(atlas_env, monkeypatch):
    from atlas import search_journal

    home = atlas_env["home"]
    path = home / "search-journal.jsonl"
    rotated = home / "search-journal.1.jsonl"
    monkeypatch.setattr(search_journal, "MAX_BYTES", 100)
    path.write_text("x" * 101)
    rotated.write_text("previous rotation")
    search_journal.write(home, "check", result="ok")
    assert rotated.read_text() == "x" * 101
    assert _journal(home)[0]["result"] == "ok"
    path.unlink()
    path.mkdir()
    search_journal.write(home, "check", result="ok")


def test_check_results_outlive_session_writes(atlas_env, monkeypatch):
    from atlas import search_journal

    home = atlas_env["home"]
    monkeypatch.setattr(search_journal, "MAX_BYTES", 100)
    search_journal.write(home, "check", result="repaired")
    for _ in range(20):
        search_journal.write(home, "fts_write", op="tail", session_id="s")
    assert "repaired" not in "".join(p.read_text() for p in home.glob("search-journal*.jsonl"))
    kept = [json.loads(line) for line in (home / "search-checks.jsonl").read_text().splitlines()]
    assert [e["result"] for e in kept] == ["repaired"]


def test_corruption_keeps_the_writes_before_it(atlas_env, monkeypatch):
    from atlas import search_journal

    home = atlas_env["home"]
    (home / "search-journal.1.jsonl").write_text("older\n")
    (home / "search-journal.jsonl").write_text("newer\n")
    folder = home / "search-corruption"
    search_journal.keep_evidence(home)
    first = list(folder.glob("*.gz"))
    search_journal.keep_evidence(home)                        # the repair failed: still the same case
    assert list(folder.glob("*.gz")) == first
    for _ in range(7):
        search_journal.close_evidence(home)
        search_journal.keep_evidence(home)
    saved = sorted(folder.glob("*.gz"))
    assert len(saved) == search_journal.EVIDENCE_KEPT
    assert gzip.decompress(saved[-1].read_bytes()) == b"older\nnewer\n"


def test_index_status_reports_search_health(live_server, monkeypatch):
    monkeypatch.setattr(catchup, "catch_up", lambda **kwargs: False)
    db.connect().close()
    checked = search_health.check()
    base, _ = live_server
    with urlopen(f"{base}/api/index-status", timeout=5) as response:
        result = json.load(response)["search_index"]
    assert result == {"checked_at": checked["checked_at"], "result": "ok", "repaired_at": None, "error": None}


@pytest.mark.parametrize(("result", "exit_code"), [("ok", 0), ("repaired", 0), ("broken", 3), ("skipped", 4)])
def test_check_search_cli(result, exit_code, monkeypatch, capsys):
    monkeypatch.setattr(search_health, "check", lambda: {"result": result, "tables": {"fts": "ok"}})
    assert cli.main(["check-search"]) == exit_code
    envelope = json.loads(capsys.readouterr().out)
    assert envelope == {"schema_version": 1, "indexed_through": None, "index_age_seconds": None,
                        "command": "check-search", "result": result, "tables": {"fts": "ok"}}
