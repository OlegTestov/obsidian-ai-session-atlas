"""Tail reading of appended data: the same index as a full pass, without rewriting the session."""
from __future__ import annotations

import os

from atlas import db, index, search
from tests.conftest import assistant_text, assistant_tool, rec, user_text


def _conn(home, name="atlas.sqlite3"):
    return db.connect(os.path.join(str(home), name))


def _dump(conn):
    """Everything the user sees: cards, search and index rows."""
    sessions = [dict(r) for r in conn.execute(
        "SELECT session_id, title, human_turns, machine_turns, last_activity_at, last_prompt "
        "FROM sessions ORDER BY session_id")]
    rows = sorted(tuple(r) for r in conn.execute(
        "SELECT session_id, turn, title, user_text, assistant_text, commands, paths, tickets, "
        "summaries FROM fts"))
    tickets = sorted(tuple(r) for r in conn.execute("SELECT * FROM session_tickets"))
    return sessions, rows, tickets


def test_appended_turns_are_read_from_where_the_last_pass_stopped(atlas_env, write_session,
                                                                   tmp_path):
    path = write_session("p", [user_text("первый запрос про прокси", ts="2026-09-27T09:00:00.000Z"),
                               assistant_text("ответ про прокси", ts="2026-09-27T09:01:00.000Z")],
                         session_id="live")
    conn = _conn(atlas_env["home"])
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    with open(path, "a", encoding="utf-8") as fh:        # the session keeps going
        fh.write(assistant_text("ещё ответ на первый", ts="2026-09-27T09:02:00.000Z"))
        fh.write(user_text("второй запрос ABC-1359", ts="2026-09-27T09:03:00.000Z"))
        fh.write(assistant_tool("Bash", {"command": "pytest -q"}, ts="2026-09-27T09:04:00.000Z"))
        fh.write(assistant_text("тесты зелёные", ts="2026-09-27T09:05:00.000Z"))
    stats = index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    assert stats["tail"] == 1 and stats["full"] == 0

    fresh = _conn(tmp_path, "fresh.sqlite3")
    index.index_all(fresh, roots={"claude": str(atlas_env["projects"])}, full=True)
    assert _dump(conn) == _dump(fresh)
    # the second prompt is a separate turn, the first one gets the appended answer
    turns = dict(conn.execute("SELECT turn, user_text FROM fts WHERE turn>0 ORDER BY turn"))
    assert turns == {1: "первый запрос про прокси", 2: "второй запрос ABC-1359"}
    assert search.search(conn, "1359") and search.search(conn, "зелёные", scope="all")


def test_unfinished_last_line_is_left_for_the_next_pass(atlas_env, write_session):
    path = write_session("p", [user_text("старт", ts="2026-09-27T09:00:00.000Z")], session_id="s")
    conn = _conn(atlas_env["home"])
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    with open(path, "a") as fh:
        fh.write('{"type":"user","timestamp":"2026-09-27T09:01')     # the record is still being written
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    with open(path, "a") as fh:
        fh.write(':00.000Z","message":{"role":"user","content":"продолжение"},'
                 '"cwd":"/Users/u/Code/demo","entrypoint":"cli"}\n')
    stats = index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    assert stats["tail"] == 1
    assert search.search(conn, "продолжение")


def test_rewritten_file_is_indexed_from_scratch(atlas_env, write_session):
    path = write_session("p", [user_text("первая версия файла")], session_id="s")
    conn = _conn(atlas_env["home"])
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    with open(path, "w") as fh:                           # same file, different start
        fh.write(user_text("совсем другое содержимое") + user_text("и ещё строка"))
    stats = index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    assert stats["full"] == 1 and stats["tail"] == 0
    assert not search.search(conn, "версия") and search.search(conn, "содержимое")


def test_subagent_change_goes_through_a_full_pass(atlas_env, write_session):
    path = write_session("p", [user_text("родитель")], session_id="parent")
    conn = _conn(atlas_env["home"])
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    sub = os.path.join(os.path.dirname(path), "parent", "subagents")
    os.makedirs(sub)
    with open(os.path.join(sub, "agent-a.jsonl"), "w") as fh:
        fh.write(assistant_text("сабагент нашёл деплой"))
    stats = index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    assert stats["full"] == 1
    assert search.search(conn, "деплой", scope="all")


def _row_ids(conn):
    return {(table, turn): row_id for table, turn, row_id in conn.execute(
        "SELECT index_name, turn, row_id FROM fts_rows")}


def test_full_pass_rewrites_only_the_rows_that_changed(atlas_env, write_session, tmp_path):
    """A subagent at work causes a full read every couple of minutes. Rewriting all the rows each
    time is what makes FTS5 of SQLite 3.43.2 (macOS) leave deleted rows in the index."""
    lines = [rec_ for n in range(4) for rec_ in (
        user_text(f"запрос {n}", ts=f"2026-09-27T09:0{n}:00.000Z"),
        assistant_tool("Bash", {"command": f"make step{n}"}, ts=f"2026-09-27T09:0{n}:30.000Z"))]
    path = write_session("p", lines, session_id="parent")
    sub = os.path.join(os.path.dirname(path), "parent", "subagents")
    os.makedirs(sub)
    agent = os.path.join(sub, "agent-a.jsonl")
    with open(agent, "w") as fh:
        fh.write(assistant_tool("Bash", {"command": "ls first"}))
    roots = {"claude": str(atlas_env["projects"])}
    conn = _conn(atlas_env["home"])
    index.index_all(conn, roots=roots)
    before = _row_ids(conn)
    with open(agent, "a") as fh:
        fh.write(assistant_tool("Bash", {"command": "ls second"}))
    assert index.index_all(conn, roots=roots)["full"] == 1
    after = _row_ids(conn)
    assert before.keys() == after.keys() and len(before) == 12
    assert {key for key in before if before[key] != after[key]} == {("fts", -1), ("fts_paths", -1)}
    assert search.search(conn, "second", scope="all")

    # Turns that are gone leave the index, a changed one is replaced: the same as a fresh catalog.
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("".join(lines[:4]) + user_text("другой третий", ts="2026-09-27T09:02:00.000Z"))
    os.remove(agent)
    assert index.index_all(conn, roots=roots)["full"] == 1
    fresh = _conn(tmp_path, "fresh.sqlite3")
    index.index_all(fresh, roots=roots, full=True)
    assert _dump(conn) == _dump(fresh)
    paths = "SELECT session_id, blob, turn FROM fts_paths ORDER BY turn"
    assert [tuple(r) for r in conn.execute(paths)] == [tuple(r) for r in fresh.execute(paths)]
    assert _row_ids(conn).keys() == _row_ids(fresh).keys()
    for table in ("fts", "fts_paths"):
        conn.execute(f"INSERT INTO {table}({table}, rank) VALUES('integrity-check', 1)")
        assert sorted(tuple(r) for r in conn.execute(f"SELECT rowid, session_id, turn FROM {table}")) == sorted(
            tuple(r) for r in conn.execute(
                "SELECT row_id, session_id, turn FROM fts_rows WHERE index_name=?", (table,)))
    kept = _row_ids(conn)
    assert all(kept[key] == before[key] for key in (("fts", 1), ("fts_paths", 1), ("fts", 2), ("fts_paths", 2)))


def test_words_in_two_neighbouring_prompts_are_not_near(atlas_env, write_session):
    """Prompts in the index are not joined: proximity across a message boundary does not count."""
    write_session("p", [user_text("про другое"), user_text("открыли окно"),
                        user_text("новостей стало больше")], session_id="apart")
    write_session("p", [user_text("начнём"), user_text("сломалось окно новостей")],
                  session_id="together")
    conn = _conn(atlas_env["home"])
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    order = [h["session_id"] for h in search.search(conn, "окно новостей", order="relevance")]
    assert order[0] == "together"
    near = search._sessions_matching(conn, 'NEAR("окно" "новост"*, 10)', ["apart", "together"])
    assert "apart" not in near and "together" in near


def test_column_weights_line_up_with_columns():
    """session_id is the first column: without a leading zero the weights shift to the next column."""
    w = search._weights()
    assert w[0] == 0.0 and w[1] == search.COLUMN_WEIGHTS["title"]
    assert w[2] == search.COLUMN_WEIGHTS["user_text"] and w[-1] == 0.0
    assert len(w) == len(search.FTS_COLUMNS) + 2              # + session_id and turn


def test_compaction_summary_starts_its_own_turn(atlas_env, write_session):
    from atlas.parse import COMPACT_PREFIX
    write_session("p", [user_text("до компактации"),
                        rec(type="user", timestamp="2026-09-27T09:00:00.000Z", cwd="/Users/u/Code/demo",
                            entrypoint="cli", message={"role": "user",
                                                       "content": COMPACT_PREFIX + " сводка"}),
                        user_text("после компактации")], session_id="c")
    conn = _conn(atlas_env["home"])
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    rows = list(conn.execute("SELECT turn, user_text, summaries FROM fts WHERE turn>0 ORDER BY turn"))
    assert [(r[1], bool(r[2])) for r in rows] == [("до компактации", False), ("", True),
                                                  ("после компактации", False)]


def test_reindex_flag_is_rechecked_under_the_lock(atlas_env, write_session, monkeypatch):
    """The server must not wait for the lock while the CLI rebuilds and then rebuild everything again."""
    write_session("p", [user_text("что-то")])
    conn = _conn(atlas_env["home"])
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    db.set_meta(conn, "needs_reindex", "1")
    conn.commit()
    real_lock = index.writer_lock

    from contextlib import contextmanager

    @contextmanager
    def lock_after_someone_rebuilt():
        with real_lock():
            db.set_meta(conn, "needs_reindex", "0")      # another process got there first
            conn.commit()
            yield
    monkeypatch.setattr(index, "writer_lock", lock_after_someone_rebuilt)
    stats = index.ensure_indexed(conn, roots={"claude": str(atlas_env["projects"])})
    assert stats["indexed"] == 0
