"""A poll of the live list reads only what its cards need."""
from __future__ import annotations

import json
import os
import sqlite3

import pytest

from atlas import active, codex_parse, server
from tests.conftest import write_codex_state

A = "019e0000-1111-7000-8000-00000000000a"
B = "019e0000-2222-7000-8000-00000000000b"
C = "019e0000-3333-7000-8000-00000000000c"


@pytest.mark.parametrize("stored", [str.lower, str.upper])
@pytest.mark.parametrize("asked", [str.lower, str.upper])
def test_titles_of_equals_the_full_read(codex_home, stored, asked):
    write_codex_state(codex_home, {
        stored(A): ("auto  a", None), stored(B): ("auto b", "Named b"), stored(C): (None, None)})
    with open(os.path.join(codex_home, "session_index.jsonl"), "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"id": A.upper(), "thread_name": "Index a"}) + "\n")
        fh.write(json.dumps({"id": C, "thread_name": "Index c"}) + "\n")
    for ids in ([], [asked(A)], [asked(A), asked(B), asked(C)], ["019e0000-4444-7000-8000-00000000000d"]):
        full = codex_parse.thread_titles(codex_home, ids)
        assert codex_parse.titles_of(codex_home, ids) == {tid: full[tid] for tid in ids if tid in full}
    assert codex_parse.titles_of(codex_home, [asked(A)]) == {asked(A): "Index a"}


def test_titles_of_reads_only_its_rows(codex_home, monkeypatch):
    write_codex_state(codex_home, {A: ("a", None), B: ("b", None), C: ("c", None)})
    cleaned = []
    clean = codex_parse._clean_title
    monkeypatch.setattr(codex_parse, "_clean_title", lambda value: cleaned.append(value) or clean(value))
    assert codex_parse.titles_of(codex_home, [B]) == {B: "b"}
    assert "b" in cleaned and not {"a", "c"} & set(cleaned)


def test_titles_of_finds_its_rows_by_the_key(codex_home):
    path = write_codex_state(codex_home, {A: ("a", None), B: ("b", None)})
    with sqlite3.connect(path) as state:
        plans, run = [], state.execute

        class Traced:
            def execute(self, sql, args=()):
                if " WHERE " in sql:
                    plans.extend(row[3] for row in run("EXPLAIN QUERY PLAN " + sql, args))
                return run(sql, args)

        assert set(codex_parse._read_titles(Traced(), [B])) == {B}
    state.close()
    assert plans and all(plan.startswith("SEARCH") for plan in plans)


def test_a_rename_shows_on_the_next_poll(codex_home):
    path = write_codex_state(codex_home, {A: ("before", None)})
    assert codex_parse.titles_of(codex_home, [A]) == {A: "before"}
    with sqlite3.connect(path) as state:
        state.execute("UPDATE threads SET name='after'")
    state.close()
    assert codex_parse.titles_of(codex_home, [A]) == {A: "after"}


def test_one_response_lists_processes_once(monkeypatch):
    seen, clock = [], {"t": 100.0}
    cards = active.LiveCards()
    cards.processes = {1: (0, "birth", "x", "??")}
    monkeypatch.setattr(server, "_active_cached", {"at": 0.0, "sessions": None})
    monkeypatch.setattr(server, "_background_cached", {"at": 0.0, "jobs": None})
    monkeypatch.setattr(server.time, "monotonic", lambda: clock["t"])
    monkeypatch.setattr(active, "list_active", lambda *a, **k: cards)
    monkeypatch.setattr(active, "background_jobs", lambda conn, kinds=None, table=None: seen.append(table) or [])
    server.active_sessions(None)
    server.background_sessions(None)
    clock["t"] += server.ACTIVE_REUSE_SECONDS + 1      # an old table must not decide what is alive now
    server.background_sessions(None)
    assert seen == [cards.processes, None]


def test_the_snapshot_keeps_the_table_it_was_made_from(atlas_env):
    from atlas import db
    table = {1: (0, "birth", "launchd", "??")}
    with db.connect() as conn:
        assert active.list_active(conn, table=None, run=None).processes is not None
        snapshot = active.list_active(conn, table=table)
    assert snapshot.processes in (None, table)
