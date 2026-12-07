from __future__ import annotations

import sqlite3
from contextlib import closing
from pathlib import Path

import pytest

from atlas import db, search_rows, store
from tests.conftest import user_text
from tests.test_search_health import _index, _journal


@pytest.fixture
def indexed(atlas_env, write_session):
    sid = Path(write_session("p", [user_text("index fixture")])).stem
    with closing(db.connect()) as conn:
        _index(conn, atlas_env)
        yield conn, sid, atlas_env["home"]


def test_rollback_clears_pending_entries_before_plain_commit(indexed):
    conn, sid, home = indexed
    before = _journal(home)
    with search_rows.writing(conn):
        store.purge(conn, sid)
    conn.rollback()
    conn.execute("UPDATE meta SET value=value WHERE key='schema_version'")
    conn.commit()
    assert _journal(home) == before


def test_new_managed_write_discards_counts_from_an_ended_transaction(indexed):
    conn, sid, home = indexed
    before = _journal(home)
    store.purge(conn, sid)
    assert conn.fts_writes
    conn.execute("ROLLBACK")
    store.purge(conn, sid)
    conn.commit()
    assert [entry["op"] for entry in _journal(home)[len(before):]] == ["purge"]


def test_commit_without_transaction_does_not_publish_pending_counts(indexed):
    conn, sid, home = indexed
    before = _journal(home)
    store.purge(conn, sid)
    assert conn.fts_writes
    conn.execute("ROLLBACK")
    conn.commit()
    assert not conn.fts_writes
    assert _journal(home) == before


def test_sqlite_rollback_clears_pending_and_active_counts(indexed, monkeypatch):
    conn, sid, home = indexed
    before = _journal(home)
    store.purge(conn, sid)
    assert conn.fts_writes
    finish = search_rows._clear_committed_marker

    def inspect(conn):
        assert not conn.in_transaction
        assert not conn.fts_writes and conn.fts_write is None
        finish(conn)

    monkeypatch.setattr(search_rows, "_clear_committed_marker", inspect)
    with pytest.raises(sqlite3.IntegrityError), search_rows.writing(conn, op="snapshot", session_id=sid):
        assert conn.fts_write is not None
        conn.execute("INSERT OR ROLLBACK INTO meta VALUES ('schema_version', 'conflict')")
    conn.execute("UPDATE meta SET value=value WHERE key='schema_version'")
    conn.commit()
    assert _journal(home) == before
    assert conn.execute("SELECT count(*) FROM fts").fetchone()[0] == 2


def test_connection_context_publishes_only_committed_entries(indexed):
    conn, sid, home = indexed
    before = _journal(home)
    with pytest.raises(RuntimeError, match="abort transaction"), conn:
        store.purge(conn, sid)
        raise RuntimeError("abort transaction")
    conn.execute("UPDATE meta SET value=value WHERE key='schema_version'")
    conn.commit()
    assert _journal(home) == before
    with conn:
        store.purge(conn, sid)
    after = _journal(home)
    assert len(after) == len(before) + 1 and after[-1]["op"] == "purge"
    assert after[-1]["session_id"] == sid


def test_commit_inside_writing_journals_partial_change(indexed):
    conn, sid, home = indexed
    before = _journal(home)
    with pytest.raises(RuntimeError, match="commit inside"), search_rows.writing(conn, op="purge", session_id=sid):
        store.purge(conn, sid)
        conn.commit()
    conn.execute("UPDATE meta SET value=value WHERE key='schema_version'")
    conn.commit()
    journal = _journal(home)
    assert len(journal) == len(before) + 1
    entry = journal[-1]
    assert entry["event"] == "fts_write" and entry["op"] == "purge"
    assert entry["partial"] is True and entry["session_id"] == sid
    assert entry["rows_deleted"] == 3 and entry["rows_inserted"] == 0
    assert conn.execute("SELECT count(*) FROM fts").fetchone()[0] == 0


@pytest.mark.parametrize("keep_agent", [None, "claude"])
def test_drop_derived_journals_drop(indexed, keep_agent):
    conn, sid, home = indexed
    db.drop_derived(conn, keep_agent=keep_agent)
    entry = _journal(home)[-1]
    assert entry["event"] == "fts_write" and entry["op"] == "drop" and entry["reason"] == "drop_derived"
    assert conn.execute("SELECT count(*) FROM fts WHERE session_id=?", (sid,)).fetchone()[0] == (2 if keep_agent else 0)


def test_drop_derived_rolls_back_earlier_drops_on_error(indexed):
    conn, sid, home = indexed
    before = _journal(home)

    def authorize(action, table, column, database, trigger):
        if action == sqlite3.SQLITE_DROP_VTABLE and table == "fts_paths":
            return sqlite3.SQLITE_DENY
        return sqlite3.SQLITE_OK

    conn.set_authorizer(authorize)
    try:
        with pytest.raises(sqlite3.DatabaseError, match="not authorized"):
            db.drop_derived(conn)
    finally:
        conn.set_authorizer(lambda *args: sqlite3.SQLITE_OK)
    assert conn.execute("SELECT count(*) FROM fts WHERE session_id=?", (sid,)).fetchone()[0] == 2
    assert conn.execute("SELECT count(*) FROM sessions WHERE session_id=?", (sid,)).fetchone()[0] == 1
    assert _journal(home) == before


def test_purge_cache_leaves_fts_and_its_journal_intact(indexed):
    conn, sid, home = indexed
    before = _journal(home)
    db.purge_cache(conn)
    assert conn.execute("SELECT count(*) FROM fts WHERE session_id=?", (sid,)).fetchone()[0] == 2
    assert _journal(home) == before


def test_old_schema_migration_journals_fts_drop(indexed):
    conn, _, home = indexed
    db.set_meta(conn, "schema_version", "11")
    conn.commit()
    with closing(db.connect()) as upgraded:
        assert upgraded.execute("SELECT count(*) FROM fts").fetchone()[0] == 0
        assert db.get_meta(upgraded, "needs_reindex") == "1"
    entry = _journal(home)[-1]
    assert entry["event"] == "fts_write" and entry["op"] == "drop" and entry["reason"] == "_migrate"


@pytest.mark.parametrize("caller", ["drop_derived", "purge_cache"])
def test_schema_commit_publishes_pending_session_writes(indexed, caller):
    conn, sid, home = indexed
    store.purge(conn, sid)
    assert _journal(home)[-1]["op"] == "snapshot"
    getattr(db, caller)(conn)
    expected = ["snapshot", "purge", "drop"] if caller == "drop_derived" else ["snapshot", "purge"]
    assert [entry["op"] for entry in _journal(home)] == expected
