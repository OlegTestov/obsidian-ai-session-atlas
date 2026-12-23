"""An unreadable Codex state database is not a rename: titles stay and nothing is indexed again."""
from __future__ import annotations

import json
import os
import sqlite3
from pathlib import Path

import pytest

from atlas import agents, codex_parse, index
from tests.conftest import write_codex_state
from tests.test_codex import OTHER, TID, _conn, _session


def _pass(conn, env, **kw):
    return index.index_all(conn, roots={"claude": str(env["projects"])}, **kw)


def write_codex_state_name(home, sid, name):
    with sqlite3.connect(os.path.join(home, "state_5.sqlite")) as state:
        state.execute("UPDATE threads SET name=? WHERE id=?", (name, sid))
    state.close()


def _titles(conn):
    return dict(conn.execute("SELECT session_id, title FROM sessions"))


@pytest.fixture
def catalog(atlas_env, write_rollout, codex_home, monkeypatch):
    paths = [write_rollout(_session(prompt="first prompt"), thread_id=TID),
             write_rollout(_session(prompt="other prompt"), thread_id=OTHER)]
    write_codex_state(codex_home, {TID: ("Named one", None), OTHER: ("Named two", None)})
    conn = _conn(atlas_env)
    _pass(conn, atlas_env)
    real = codex_parse._state_connection

    def broken(*args, **kwargs):
        raise sqlite3.OperationalError("database is locked")

    def state(readable):
        monkeypatch.setattr(codex_parse, "_state_connection", real if readable else broken)

    return conn, atlas_env, paths, state


def test_a_failed_read_keeps_titles_and_indexes_nothing(catalog):
    conn, env, _, state = catalog
    state(False)
    assert _pass(conn, env)["full"] == 0
    assert _titles(conn) == {TID: "Named one", OTHER: "Named two"}
    state(True)
    assert _pass(conn, env)["full"] == 0
    events = [json.loads(x) for x in (Path(env["home"]) / "search-checks.jsonl").read_text().splitlines()]
    assert [(e["event"], e["error"]) for e in events] == [("codex_state_unavailable", "database is locked")]


def _closed_by_codex(home):
    """The state database as Codex leaves it on exit: WAL mode, no `-wal` and no `-shm` file."""
    path = os.path.join(home, "state_5.sqlite")
    with sqlite3.connect(path) as state:
        assert state.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",)
        state.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    state.close()
    for suffix in ("-wal", "-shm"):
        Path(path + suffix).unlink(missing_ok=True)
    return path


def test_titles_are_read_while_no_codex_runs(catalog, codex_home):
    conn, env, _, _ = catalog
    write_codex_state_name(codex_home, TID, "Renamed before exit")
    _closed_by_codex(codex_home)
    _pass(conn, env)
    assert _titles(conn)[TID] == "Renamed before exit"
    assert not (Path(env["home"]) / "search-checks.jsonl").exists()


def _refusing(monkeypatch, message):
    """SQLite that refuses the ordinary read-only open, on any platform."""
    real, opened = sqlite3.connect, []

    class Refused:
        def execute(self, *_):
            raise sqlite3.OperationalError(message)

        def close(self):
            pass

    def connect(target, *args, **kwargs):
        opened.append(str(target))
        return real(target, *args, **kwargs) if "immutable=1" in str(target) else Refused()

    monkeypatch.setattr(codex_parse.sqlite3, "connect", connect)
    return opened


def test_only_a_database_without_a_writer_is_read_as_unchanging(catalog, codex_home, monkeypatch):
    path = _closed_by_codex(codex_home)
    opened = _refusing(monkeypatch, "unable to open database file")
    assert codex_parse.titles_of(codex_home, [TID]) == {TID: "Named one"}
    assert len(opened) == 2
    Path(path + "-wal").touch()                     # a writer: its last changes are in this file
    assert codex_parse.catalog_state(codex_home)[2] is not None
    assert len(opened) == 3


def test_a_locked_database_is_not_read_as_unchanging(catalog, codex_home, monkeypatch):
    _closed_by_codex(codex_home)
    opened = _refusing(monkeypatch, "database is locked")
    assert str(codex_parse.catalog_state(codex_home)[2]) == "database is locked"
    assert len(opened) == 1


def test_an_older_name_in_the_session_index_does_not_replace_the_title(catalog, codex_home):
    conn, env, _, state = catalog
    write_codex_state_name(codex_home, TID, "Newest name")
    with open(os.path.join(codex_home, "session_index.jsonl"), "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"id": TID, "thread_name": "Older name"}) + "\n")
    assert _pass(conn, env)["full"] == 1
    state(False)
    assert _pass(conn, env)["full"] == 0
    assert _titles(conn)[TID] == "Newest name"


@pytest.mark.parametrize("how", ["pass", "full", "one"])
def test_a_session_indexed_meanwhile_keeps_its_title(catalog, codex_home, how):
    conn, env, paths, state = catalog
    state(False)
    with open(paths[0], "a", encoding="utf-8") as fh:
        fh.write("\n")
    if how == "one":
        index.index_one(conn, str(paths[0]), agents.CODEX)
        conn.commit()
    else:
        assert _pass(conn, env, full=how == "full")["full"] == (2 if how == "full" else 1)
    assert _titles(conn)[TID] == "Named one"
    assert _pass(conn, env)["full"] == 0                      # still unreadable: not repeated
    os.unlink(os.path.join(codex_home, "state_5.sqlite"))
    write_codex_state(codex_home, {TID: ("Renamed", None), OTHER: ("Named two", None)})
    state(True)
    _pass(conn, env)
    assert _titles(conn) == {TID: "Renamed", OTHER: "Named two"}
    assert _pass(conn, env)["full"] == 0


def test_a_new_session_uses_its_prompt_until_the_title_is_readable(catalog, write_rollout):
    conn, env, _, state = catalog
    new = "019e2000-0000-7000-8000-0000000000aa"
    write_rollout(_session(prompt="brand new"), thread_id=new)
    state(False)
    assert _pass(conn, env)["full"] == 1
    assert _titles(conn)[new] == "brand new"
    with open(next(r[0] for r in conn.execute("SELECT path FROM sources WHERE session_id=?", (new,))), "a") as fh:
        fh.write("\n")
    _pass(conn, env)
    source = conn.execute("SELECT title_source FROM sessions WHERE session_id=?", (new,)).fetchone()[0]
    assert source == "first-prompt"                           # a derived title never becomes Codex's own


@pytest.mark.parametrize("how", ["pass", "full", "one", "forgotten"])
def test_the_title_survives_several_changes_during_one_outage(catalog, how):
    conn, env, paths, state = catalog
    state(False)
    for _ in range(3):
        with open(paths[0], "a", encoding="utf-8") as fh:
            fh.write("\n")
        if how == "forgotten":                                # retry_full: the source must be read again
            conn.execute("UPDATE sources SET sig=NULL")
            conn.commit()
        if how == "one":
            index.index_one(conn, str(paths[0]), agents.CODEX)
            conn.commit()
        else:
            _pass(conn, env, full=how == "full")
        assert _titles(conn)[TID] == "Named one"


def test_without_codex_choice_the_known_rollout_stays():
    from atlas import agent_codex

    assert agent_codex._saved_path(None, TID, ["/b"], ["/a", "/b"]) == "/b"
    assert agent_codex._saved_path({TID: "/a"}, TID, ["/b"], ["/a", "/b"]) == "/a"
    assert agent_codex._saved_path({}, TID, ["/b"], ["/a", "/b"]) is None
    assert agent_codex._saved_path(None, TID, ["/gone"], ["/a"]) is None


def test_titles_do_not_depend_on_the_path_column(tmp_path):
    with sqlite3.connect(tmp_path / "state_5.sqlite") as state:
        state.execute("CREATE TABLE threads (id TEXT, title TEXT)")
        state.execute("INSERT INTO threads VALUES (?, 'Named one')", (TID,))
    state.close()
    assert codex_parse.catalog_state(str(tmp_path), (TID,)) == ({TID: "Named one"}, None, None)


def test_the_journal_never_quotes_a_title(atlas_env, write_rollout, codex_home):
    write_rollout(_session(prompt="first prompt"), thread_id=TID)
    write_codex_state(codex_home, {TID: ("x", None)})
    with sqlite3.connect(os.path.join(codex_home, "state_5.sqlite")) as state:
        state.execute("UPDATE threads SET title=CAST(X'FF534543524554' AS TEXT)")
    state.close()
    _pass(_conn(atlas_env), atlas_env)
    text = (Path(atlas_env["home"]) / "search-checks.jsonl").read_text()
    assert "codex_state_unavailable" in text and "SECRET" not in text


def test_a_missing_database_is_not_an_error(tmp_path):
    assert codex_parse.catalog_state(str(tmp_path)) == ({}, {}, None)
