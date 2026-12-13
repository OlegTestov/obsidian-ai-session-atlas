from __future__ import annotations

import json
import os
import shutil
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path

import pytest

from atlas import agent_opencode, agents, cli, codex_rollouts, db, index, search, search_rows
from atlas.catalog_contract import SourceFacts
from atlas.parse import SessionFacts, _turn, iter_complete_lines
from tests.conftest import cx_agent, cx_meta, cx_user, rec, user_text, write_codex_state
from tests.test_agents import FAKE_ID, fake_catalog as fake_catalog, fake_registry as fake_registry

pytestmark = pytest.mark.usefixtures("atlas_env")

CLAUDE_ID = "11111111-2222-3333-4444-555555555555"
CODEX_ID = "019e0000-1111-7000-8000-000000000003"
OTHER_ID = "019e0000-1111-7000-8000-000000000004"
FIXTURE = Path(__file__).parent / "fixtures" / "opencode"
PROJECTION = ("sessions", "sources", "session_forks", "activity", "fts", "fts_paths", "parse_state",
              "opencode_details", "opencode_answer_times")


def _projection(conn):
    return {table: [tuple(row) for row in conn.execute(f"SELECT * FROM {table} ORDER BY session_id")]
            for table in PROJECTION}


@pytest.mark.parametrize("kind,legacy", [
    ("claude", False), ("codex", False), ("opencode", False), ("opencode", True),
])
def test_changed_root_requires_a_readable_inventory_before_removing_old_projection(
        kind, legacy, atlas_env, write_session, write_rollout, tmp_path, monkeypatch):
    opencode = tmp_path / "old-opencode"
    opencode.mkdir()
    monkeypatch.setenv("ATLAS_OPENCODE_HOME", str(opencode))
    if kind == "claude":
        write_session("project", [user_text("Claude boundary text")], CLAUDE_ID)
    elif kind == "codex":
        write_rollout([cx_meta(CODEX_ID), cx_user("Codex boundary text")], thread_id=CODEX_ID)
    else:
        shutil.copyfile(FIXTURE / "opencode.db", opencode / "opencode.db")

    conn = db.connect()
    assert index.index_all(conn)["indexed"] > 0
    before = _projection(conn)
    key = "source_root:" + kind
    if legacy:
        conn.execute("DELETE FROM meta WHERE key=?", (key,))
        conn.commit()
    old_root = db.get_meta(conn, key)
    new_root = tmp_path / "replacement"
    kwargs = {}
    if kind == "opencode":
        monkeypatch.setenv("ATLAS_OPENCODE_HOME", str(new_root))
    else:
        kwargs["roots"] = {kind: str(new_root)}

    assert index.index_all(conn, **kwargs)["removed"] == 0
    assert _projection(conn) == before
    assert db.get_meta(conn, key) == old_root

    new_root.mkdir()
    scan = os.scandir

    def deny(path):
        if str(path) == str(new_root):
            raise PermissionError("fixture root is unreadable")
        return scan(path)

    with monkeypatch.context() as patch:
        patch.setattr(os, "scandir", deny)
        assert index.index_all(conn, **kwargs)["removed"] == 0
        assert _projection(conn) == before
        assert db.get_meta(conn, key) == old_root
    if kind == "opencode":
        assert index.index_all(conn, **kwargs)["removed"] == 0
        assert _projection(conn) == before
        assert db.get_meta(conn, key) == old_root
        database = new_root / "opencode.db"
        shutil.copyfile(FIXTURE / "opencode.db", database)
        with closing(sqlite3.connect(database)) as source, source:
            source.execute("DELETE FROM session_v2")
    assert index.index_all(conn, **kwargs)["removed"] == len(before["sessions"])
    assert _projection(conn) == {table: [] for table in PROJECTION}
    assert db.get_meta(conn, key) == str(new_root)


@pytest.mark.parametrize("kind", ["claude", "codex", "opencode"])
def test_deleted_catalog_root_requires_a_readable_parent(
        kind, atlas_env, write_session, write_rollout, tmp_path, monkeypatch):
    parent = tmp_path / "volume"
    root = parent / "source"
    root.mkdir(parents=True)
    if kind == "claude":
        path = Path(write_session("project", [user_text("Claude boundary text")], CLAUDE_ID))
        shutil.move(str(path.parent), str(root / path.parent.name))
        kwargs = {"roots": {kind: str(root)}}
    elif kind == "codex":
        path = Path(write_rollout([cx_meta(CODEX_ID), cx_user("Codex boundary text")], thread_id=CODEX_ID))
        shutil.move(str(path.parents[3]), str(root / "sessions"))
        kwargs = {"roots": {kind: str(root)}}
    else:
        shutil.copyfile(FIXTURE / "opencode.db", root / "opencode.db")
        monkeypatch.setenv("ATLAS_OPENCODE_HOME", str(root))
        kwargs = {}

    conn = db.connect()
    assert index.index_all(conn, **kwargs)["indexed"] > 0
    before = _projection(conn)
    shutil.rmtree(root)
    parent.rmdir()
    assert index.index_all(conn, **kwargs)["removed"] == 0
    assert _projection(conn) == before

    parent.mkdir()
    scan = os.scandir

    def deny(folder):
        if Path(folder) == parent:
            raise PermissionError("fixture parent is unreadable")
        return scan(folder)

    with monkeypatch.context() as patch:
        patch.setattr(os, "scandir", deny)
        assert index.index_all(conn, **kwargs)["removed"] == 0
        assert _projection(conn) == before

    root.symlink_to(parent / "unmounted", target_is_directory=True)
    assert index.index_all(conn, **kwargs)["removed"] == 0
    assert _projection(conn) == before
    root.unlink()
    assert index.index_all(conn, **kwargs)["removed"] == len(before["sessions"])
    assert _projection(conn) == {table: [] for table in PROJECTION}


def test_indexed_symlink_root_with_a_deleted_target_keeps_its_projection(atlas_env, write_session, tmp_path):
    write_session("project", [user_text("symlinkmarker")], CLAUDE_ID)
    target = atlas_env["projects"]
    root = tmp_path / "symlink-root"
    root.symlink_to(target, target_is_directory=True)
    conn = db.connect()
    assert index.index_all(conn, roots={"claude": str(root)})["indexed"] == 1
    assert db.get_meta(conn, "source_root:claude") == os.path.realpath(target)
    before = _projection(conn)

    shutil.rmtree(target)
    assert index.index_all(conn, roots={"claude": str(root)})["removed"] == 0
    assert _projection(conn) == before


def test_partial_claude_inventory_indexes_found_transcripts_on_first_pass(write_session, monkeypatch):
    blocked = Path(write_session("blocked", [user_text("protectedmarker")], CLAUDE_ID)).parent
    write_session("project", [user_text("initialmarker")], CODEX_ID)
    conn = db.connect()
    assert index.index_all(conn)["indexed"] == 2
    key = "source_root:claude"
    with conn:
        conn.execute("DELETE FROM meta WHERE key=?", (key,))
    write_session("project", [user_text("updatedmarker")], CODEX_ID)
    write_session("project", [user_text("newmarker")], OTHER_ID)

    scan = os.scandir

    def deny(folder):
        # Privileged test runners can list mode 000 directories.
        if os.geteuid() == 0 and Path(folder) == blocked:
            raise PermissionError("fixture subdirectory")
        return scan(folder)

    blocked.chmod(0)
    try:
        with monkeypatch.context() as patch:
            patch.setattr(os, "scandir", deny)
            result = index.index_all(conn)
    finally:
        blocked.chmod(0o700)

    assert (result["indexed"], result["removed"], result["errors"]) == (2, 0, 1)
    for marker in ("protectedmarker", "updatedmarker", "newmarker"):
        assert search.search(conn, marker, scope="all")
    assert db.get_meta(conn, key) is None


@pytest.mark.parametrize("recovery", [False, True])
def test_partial_claude_inventory_retries_only_unseen_sources_after_full_pass(write_session, monkeypatch, recovery):
    hidden = Path(write_session("blocked", [user_text("protectedmarker")], CLAUDE_ID))
    readable = write_session("project", [user_text("readablemarker")], OTHER_ID)
    conn = db.connect()
    assert index.index_all(conn)["full"] == 2
    with conn:
        if recovery:
            search_rows.repair(conn)
        else:
            db.set_meta(conn, "needs_reindex", "1")

    scan = os.scandir

    def deny(folder):
        if Path(folder) == hidden.parent:
            raise PermissionError("fixture subdirectory")
        return scan(folder)

    with monkeypatch.context() as patch:
        patch.setattr(os, "scandir", deny)
        passes = [index.index_all(conn, paced=True) for _ in range(3)]
        assert [result["full"] for result in passes] == [1, 0, 0]
        assert [result["removed"] for result in passes] == [0, 0, 0]
        assert db.get_meta(conn, "needs_reindex") == "0"
        assert not search_rows.pending(conn)
        assert conn.execute("SELECT sig FROM sources WHERE path=?", (str(hidden),)).fetchone()[0] is None
        assert [row[0] for row in conn.execute("SELECT path FROM parse_state")] == [readable]
        assert search.search(conn, "protectedmarker", scope="all")

    result = index.index_all(conn, paced=True)
    assert (result["full"], result["tail"], result["removed"]) == (1, 0, 0)
    assert index.index_all(conn, paced=True)["indexed"] == 0


def test_partial_codex_inventory_keeps_the_parent_and_defers_the_subagent(
        atlas_env, write_rollout, monkeypatch):
    parent = Path(write_rollout([cx_meta(CODEX_ID), cx_user("parentmarker")], thread_id=CODEX_ID,
                                archived=True))
    meta = json.loads(cx_meta(OTHER_ID))
    meta["payload"].update(parent_thread_id=CODEX_ID, thread_source="subagent")
    child = Path(write_rollout([json.dumps(meta) + "\n", cx_agent("firstchildmarker")], thread_id=OTHER_ID))
    conn = db.connect()
    assert index.index_all(conn)["indexed"] == 1
    before = _projection(conn)
    assert [row["session_id"] for row in search.search(conn, "firstchildmarker", scope="all")] == [CODEX_ID]
    with child.open("a", encoding="utf-8") as stream:
        stream.write(cx_agent("latechildmarker", ts="2026-09-01T10:03:00.000Z"))
    scan = os.scandir

    def deny(folder):
        if Path(folder) == parent.parent:
            raise PermissionError("fixture archive unreadable")
        return scan(folder)

    # The permission change invalidates the previously cached directory inventory.
    parent.parent.chmod(0)
    try:
        with monkeypatch.context() as patch:
            patch.setattr(os, "scandir", deny)
            summary = index.index_all(conn)
            assert (summary["indexed"], summary["removed"], summary["errors"]) == (0, 0, 1)
            assert _projection(conn) == before
            assert not search.search(conn, "latechildmarker", scope="all")
    finally:
        parent.parent.chmod(0o700)

    assert index.index_all(conn)["indexed"] == 1
    assert [row["session_id"] for row in conn.execute("SELECT session_id FROM sessions")] == [CODEX_ID]
    assert [row["session_id"] for row in search.search(conn, "latechildmarker", scope="all")] == [CODEX_ID]


@pytest.mark.parametrize("recovery", [False, True])
def test_unavailable_root_retries_only_its_sources_after_full_pass(
        atlas_env, write_session, write_rollout, monkeypatch, recovery):
    hidden = write_session("project", [user_text("protectedmarker")], CLAUDE_ID)
    write_rollout([cx_meta(CODEX_ID), cx_user("readablemarker")], thread_id=CODEX_ID)
    conn = db.connect()
    assert index.index_all(conn)["indexed"] == 2
    with conn:
        if recovery:
            search_rows.repair(conn)
        else:
            db.set_meta(conn, "needs_reindex", "1")
    scan = os.scandir

    def deny(folder):
        if Path(folder) == atlas_env["projects"]:
            raise PermissionError("fixture root")
        return scan(folder)

    with monkeypatch.context() as patch:
        patch.setattr(os, "scandir", deny)
        passes = [index.index_all(conn, paced=True) for _ in range(3)]
        assert [result["indexed"] for result in passes] == [1, 0, 0]
        assert [result["removed"] for result in passes] == [0, 0, 0]
        assert db.get_meta(conn, "needs_reindex") == "0"
        assert not search_rows.pending(conn)
        assert conn.execute("SELECT sig FROM sources WHERE path=?", (hidden,)).fetchone()[0] is None
        assert not conn.execute("SELECT 1 FROM parse_state WHERE path=?", (hidden,)).fetchone()
        assert search.search(conn, "protectedmarker", scope="all")

    result = index.index_all(conn, paced=True)
    assert (result["indexed"], result["full"], result["tail"]) == (1, 1, 0)
    assert index.index_all(conn, paced=True)["indexed"] == 0


def test_partial_full_pass_keeps_the_checkpoint_of_a_moved_session(write_session, monkeypatch):
    hidden = Path(write_session("old-project", [user_text("originalmarker")], CLAUDE_ID))
    conn = db.connect()
    assert index.index_all(conn)["full"] == 1
    moved = Path(write_session("new-project", [user_text("movedmarker")], CLAUDE_ID))
    scan = os.scandir

    def deny(folder):
        if Path(folder) == hidden.parent:
            raise PermissionError("fixture subdirectory")
        return scan(folder)

    monkeypatch.setattr(os, "scandir", deny)
    assert index.index_all(conn, full=True)["full"] == 1
    assert conn.execute("SELECT sig FROM sources WHERE path=?", (str(hidden),)).fetchone()[0] is None
    assert [row[0] for row in conn.execute("SELECT path FROM parse_state")] == [str(moved)]
    with moved.open("a", encoding="utf-8") as stream:
        stream.write(user_text("appendedmarker"))
    result = index.index_all(conn)
    assert (result["full"], result["tail"]) == (0, 1)
    assert search.search(conn, "appendedmarker", scope="all")


@pytest.mark.parametrize("kind", ["claude", "codex"])
def test_inventory_root_iteration_failure_keeps_rows(kind, atlas_env, write_session, write_rollout, monkeypatch):
    if kind == "claude":
        root = atlas_env["projects"]
        path = write_session("project", [user_text("iterationmarker")], CLAUDE_ID)
    else:
        root = Path(codex_rollouts.codex_home())
        path = write_rollout([cx_meta(CODEX_ID), cx_user("iterationmarker")], thread_id=CODEX_ID)
    conn = db.connect()
    assert index.index_all(conn)["indexed"] == 1
    before = _projection(conn)
    Path(path).unlink()
    scan = os.scandir

    class BrokenListing:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def __iter__(self):
            with scan(root) as listing:
                yield from listing
            raise OSError("fixture root iteration failed")

    with monkeypatch.context() as patch:
        patch.setattr(os, "scandir", lambda folder: BrokenListing() if Path(folder) == root else scan(folder))
        summary = index.index_all(conn)
        assert (summary["removed"], summary["errors"]) == (0, 1)
        assert _projection(conn) == before
    assert index.index_all(conn)["removed"] == 1


@pytest.mark.parametrize("kind", ["claude", "codex"])
def test_partial_subdirectory_inventory_does_not_authorize_purge_or_rebuild(
        kind, atlas_env, write_session, write_rollout, monkeypatch, capsys):
    if kind == "claude":
        path = write_session("project", [user_text("prerebuildmarker")], CLAUDE_ID)
    else:
        path = write_rollout([cx_meta(CODEX_ID), cx_user("prerebuildmarker")], thread_id=CODEX_ID)
    conn = db.connect()
    index.index_all(conn)
    before = _projection(conn)
    path = Path(path)
    path.unlink()
    scan = os.scandir

    def deny(folder):
        if str(folder) == str(path.parent):
            raise PermissionError("fixture subdirectory")
        return scan(folder)

    with monkeypatch.context() as patch:
        patch.setattr(os, "scandir", deny)
        assert index.index_all(conn)["removed"] == 0
        assert cli.cmd_rebuild(conn, None) == 0
        assert search.search(conn, "prerebuildmarker", scope="all")
        after = _projection(conn)
        if kind == "claude":
            # The projection stays searchable while its source awaits a full re-parse.
            assert after.pop("parse_state") == []
            before.pop("parse_state")
            assert conn.execute("SELECT sig FROM sources WHERE path=?", (str(path),)).fetchone()[0] is None
            after.pop("sources")
            before.pop("sources")
        assert after == before
    capsys.readouterr()
    assert index.index_all(conn)["removed"] == 1
    assert not search.search(conn, "prerebuildmarker", scope="all")


def test_rebuild_keeps_untracked_session_until_its_directory_is_inventory_complete(
        write_session, monkeypatch, capsys):
    path = Path(write_session("project", [user_text("untrackedmarker")], CLAUDE_ID))
    conn = db.connect()
    index.index_all(conn)
    with conn:
        conn.execute("DELETE FROM sources WHERE session_id=?", (CLAUDE_ID,))
    path.unlink()
    scan = os.scandir

    def deny(folder):
        if str(folder) == str(path.parent):
            raise PermissionError("fixture subdirectory")
        return scan(folder)

    with monkeypatch.context() as patch:
        patch.setattr(os, "scandir", deny)
        assert cli.cmd_rebuild(conn, None) == 0
        assert search.search(conn, "untrackedmarker", scope="all")
    assert cli.cmd_rebuild(conn, None) == 0
    assert not search.search(conn, "untrackedmarker", scope="all")
    capsys.readouterr()


def test_codex_archive_stat_failure_keeps_projection(write_rollout, monkeypatch):
    path = Path(write_rollout([cx_meta(CODEX_ID), cx_user("archived marker")], thread_id=CODEX_ID,
                              archived=True))
    conn = db.connect()
    index.index_all(conn)
    before = _projection(conn)
    stat = os.stat

    def deny(name, *args, **kwargs):
        if str(name) == str(path.parent):
            raise PermissionError("fixture archive stat failed")
        return stat(name, *args, **kwargs)

    path.unlink()
    with monkeypatch.context() as patch:
        patch.setattr(os, "stat", deny)
        assert index.index_all(conn)["removed"] == 0
        assert _projection(conn) == before
    assert index.index_all(conn)["removed"] == 1


@pytest.mark.parametrize("archived", [False, True])
def test_codex_folder_vanishing_after_listing_defers_removal(archived, write_rollout, codex_home, monkeypatch):
    write_rollout([cx_meta(CODEX_ID), cx_user("vanishing marker")], thread_id=CODEX_ID, archived=archived)
    folder = Path(codex_home) / ("archived_sessions" if archived else "sessions")
    conn = db.connect()
    assert index.index_all(conn)["indexed"] == 1
    before = _projection(conn)
    codex_rollouts._inventory_cache.pop(codex_home, None)
    stamp = codex_rollouts._stamp

    def vanish(name):
        if Path(name) == folder and folder.exists():
            shutil.rmtree(folder)
        return stamp(name)

    with monkeypatch.context() as patch:
        patch.setattr(codex_rollouts, "_stamp", vanish)
        result = index.index_all(conn)
        assert (result["removed"], result["errors"]) == (0, 1)
        assert _projection(conn) == before
    assert index.index_all(conn)["removed"] == 1


def test_codex_uses_the_pass_root_for_rollouts_and_titles(atlas_env, tmp_path, monkeypatch):
    home = tmp_path / "codex-data"
    archive = home / "archived_sessions"
    archive.mkdir(parents=True)
    (archive / f"rollout-2026-09-01T10-00-00-{CODEX_ID}.jsonl").write_text(
        cx_meta(CODEX_ID) + cx_user("chosenrootmarker"))
    write_codex_state(str(home), {CODEX_ID: ("fallback", "Chosen root title")})
    from atlas import codex_parse

    parse = codex_parse.parse_group
    seen = []

    def record(*args, **kwargs):
        seen.append(kwargs.get("home"))
        return parse(*args, **kwargs)

    monkeypatch.setattr(codex_parse, "parse_group", record)
    conn = db.connect()
    assert index.index_all(conn, roots={"codex": str(home)})["indexed"] == 1
    assert seen == [str(home)]
    assert search.search(conn, "chosenrootmarker", scope="all")[0]["title"] == "Chosen root title"


@pytest.mark.parametrize("legacy", [False, True])
def test_replacement_snapshot_must_finish_and_rejects_cached_unsupported_schema(
        atlas_env, tmp_path, monkeypatch, legacy):
    old, new = tmp_path / "old", tmp_path / "replacement"
    old.mkdir()
    new.mkdir()
    database = new / "opencode.db"
    shutil.copyfile(FIXTURE / "opencode.db", old / "opencode.db")
    monkeypatch.setenv("ATLAS_OPENCODE_HOME", str(old))
    conn = db.connect()
    index.index_all(conn)
    key = "source_root:opencode"
    if legacy:
        conn.execute("DELETE FROM meta WHERE key=?", (key,))
        conn.commit()
    before = _projection(conn)
    previous = db.get_meta(conn, key)
    monkeypatch.setenv("ATLAS_OPENCODE_HOME", str(new))
    shutil.copyfile(FIXTURE / "unsupported.db", database)
    for _ in range(2):
        assert index.index_all(conn)["removed"] == 0
        assert db.get_meta(conn, key) == previous
        assert _projection(conn) == before

    shutil.copyfile(FIXTURE / "opencode.db", database)
    opened = agent_opencode.open_readonly

    @contextmanager
    def fail_on_exit(path, **kwargs):
        with opened(path, **kwargs) as snapshot:
            yield snapshot
        raise sqlite3.OperationalError("snapshot validation did not complete")

    with monkeypatch.context() as patch:
        patch.setattr(agent_opencode, "open_readonly", fail_on_exit)
        result = index.index_all(conn)
        assert (result["errors"], result["removed"], result["indexed"]) == (1, 0, 0)
        assert db.get_meta(conn, key) == previous
        assert _projection(conn) == before
    assert index.index_all(conn)["indexed"] == len(before["sessions"])
    assert db.get_meta(conn, key) == str(new)
    assert all(row[1].startswith(database.as_uri() + "#") for row in _projection(conn)["sessions"])


@pytest.mark.parametrize("legacy", [False, True])
def test_missing_opencode_database_at_indexed_root_keeps_projection(
        atlas_env, tmp_path, monkeypatch, legacy):
    home = tmp_path / "opencode"
    home.mkdir()
    database = home / "opencode.db"
    shutil.copyfile(FIXTURE / "opencode.db", database)
    monkeypatch.setenv("ATLAS_OPENCODE_HOME", str(home))
    conn = db.connect()
    assert index.index_all(conn)["indexed"] == 8
    before = _projection(conn)
    key = "source_root:opencode"
    if legacy:
        with conn:
            conn.execute("DELETE FROM meta WHERE key=?", (key,))
    previous = db.get_meta(conn, key)
    renamed = database.rename(home / "opencode.old")
    assert index.index_all(conn)["removed"] == 0
    assert _projection(conn) == before
    assert db.get_meta(conn, key) == previous
    renamed.rename(database)
    assert index.index_all(conn)["removed"] == 0
    assert _projection(conn) == before


def test_opencode_root_alias_does_not_authorize_removal(atlas_env, tmp_path, monkeypatch):
    home = tmp_path / "source"
    home.mkdir()
    database = home / "opencode.db"
    shutil.copyfile(FIXTURE / "opencode.db", database)
    monkeypatch.setenv("ATLAS_OPENCODE_HOME", str(home))
    conn = db.connect()
    index.index_all(conn)
    before = _projection(conn)
    alias = tmp_path / "alias"
    alias.symlink_to(home, target_is_directory=True)
    database.unlink()
    monkeypatch.setenv("ATLAS_OPENCODE_HOME", str(alias))
    assert index.index_all(conn)["removed"] == 0
    assert _projection(conn) == before


@pytest.mark.parametrize("kind", ["claude", "codex"])
def test_failed_read_of_discovered_replacement_keeps_old_session(
        kind, write_session, write_rollout, tmp_path, monkeypatch):
    from atlas import agent_claude, agent_codex

    if kind == "claude":
        old = Path(write_session("project", [user_text("originalmarker")], CLAUDE_ID))
        new = tmp_path / "replacement" / "project" / old.name
    else:
        old = Path(write_rollout([cx_meta(CODEX_ID), cx_user("originalmarker")], thread_id=CODEX_ID))
        new = tmp_path / "replacement" / "archived_sessions" / old.name

    conn = db.connect()
    index.index_all(conn)
    before = _projection(conn)
    new.parent.mkdir(parents=True)
    shutil.copyfile(old, new)
    kwargs = {"roots": {kind: str(new.parent.parent)}}
    original = agent_claude.read

    def deny(ref, **kwargs):
        if ref.locator == str(new):
            raise PermissionError("fixture transcript temporarily unreadable")
        return original(ref, **kwargs)

    with monkeypatch.context() as patch:
        if kind == "claude":
            patch.setattr(agent_claude, "read", deny)
        else:
            patch.setattr(agent_codex, "_index_head", lambda *_: None)
        assert index.index_all(conn, **kwargs)["removed"] == 0
        assert _projection(conn) == before
    assert index.index_all(conn, **kwargs)["removed"] == 1
    assert conn.execute("SELECT source_path FROM sessions").fetchone()[0] == str(new)


@pytest.mark.parametrize("pending", [False, True])
def test_failed_snapshot_allows_other_agents_to_purge(write_session, tmp_path, monkeypatch, pending):
    transcript = Path(write_session("project", [user_text("removed Claude")], CLAUDE_ID))
    home = tmp_path / "opencode"
    home.mkdir()
    database = home / "opencode.db"
    shutil.copyfile(FIXTURE / "opencode.db", database)
    monkeypatch.setenv("ATLAS_OPENCODE_HOME", str(home))
    conn = db.connect()
    assert index.index_all(conn)["indexed"] == 9
    transcript.unlink()
    database.write_bytes(b"fixture database unreadable")
    if pending:
        with conn:
            search_rows.repair(conn)
    assert index.index_all(conn)["removed"] == 1
    assert conn.execute("SELECT COUNT(*) FROM sessions WHERE agent='opencode'").fetchone()[0] == 8
    assert conn.execute("SELECT COUNT(*) FROM sessions WHERE agent='claude'").fetchone()[0] == 0
    assert db.get_meta(conn, "needs_reindex") == "0"
    assert not search_rows.pending(conn)


def test_failed_snapshot_does_not_keep_stale_file_sources(write_session, tmp_path, monkeypatch):
    transcript = Path(write_session("project", [user_text("removed Claude")], CLAUDE_ID))
    home = tmp_path / "opencode"
    home.mkdir()
    database = home / "opencode.db"
    shutil.copyfile(FIXTURE / "opencode.db", database)
    monkeypatch.setenv("ATLAS_OPENCODE_HOME", str(home))
    with closing(db.connect()) as conn:
        assert index.index_all(conn)["indexed"] == 9
        orphan = str(transcript.with_name("old-name.jsonl"))
        with conn:
            conn.execute("INSERT INTO sources(path, session_id) VALUES (?,?)", (orphan, CLAUDE_ID))
        transcript.unlink()
        database.write_bytes(b"fixture database unreadable")
        assert index.index_all(conn)["removed"] == 2
        assert conn.execute("SELECT 1 FROM sources WHERE path=?", (orphan,)).fetchone() is None
        assert agents.session_agent(conn, CLAUDE_ID) is None


def test_claude_parser_only_pass_preserves_every_opencode_session(write_session, tmp_path, monkeypatch):
    write_session("project", [user_text("Claude parser revision fixture")], CLAUDE_ID)
    home = tmp_path / "opencode"
    home.mkdir()
    shutil.copyfile(FIXTURE / "opencode.db", home / "opencode.db")
    monkeypatch.setenv("ATLAS_OPENCODE_HOME", str(home))
    with closing(db.connect()) as conn:
        assert index.ensure_indexed(conn)["indexed"] == 9
        query = "SELECT session_id FROM sessions WHERE agent='opencode'"
        sessions = {row[0] for row in conn.execute(query)}
        assert len(sessions) == 8
        with conn:
            conn.execute("DELETE FROM meta WHERE key='parser_revision:claude'")
        assert index.ensure_indexed(conn)["removed"] == 0
        assert {row[0] for row in conn.execute(query)} == sessions


def test_rebuild_keeps_untracked_opencode_session(tmp_path, monkeypatch):
    home = tmp_path / "opencode"
    home.mkdir()
    shutil.copyfile(FIXTURE / "opencode.db", home / "opencode.db")
    monkeypatch.setenv("ATLAS_OPENCODE_HOME", str(home))
    sid = "ses_" + "z" * 26
    with closing(db.connect()) as conn:
        with conn:
            conn.execute("INSERT INTO sessions(session_id, source_path, agent) VALUES (?,?,?)",
                         (sid, (home / "opencode.db").as_uri() + "#" + sid, "opencode"))
        assert index.index_all(conn, rebuild=True)["indexed"] == 8
        assert agents.session_agent(conn, sid) == "opencode"


@pytest.mark.parametrize("mode", ["rewrite", "journal"])
def test_test_only_readers_own_snapshot_or_journal_checkpoint(fake_catalog, mode, monkeypatch):
    adapter = fake_catalog.adapter
    path = fake_catalog.source
    seen = []

    def write(*events, append=False, partial=False):
        with path.open("ab" if append else "wb") as stream:
            for role, value in events:
                line = rec(role=role, value=value).encode()
                stream.write(line.rstrip(b"\n") if partial else line)

    def read(ref, *, conn, subagents, checkpoint=None):
        assert ref.locator == str(path)
        with path.open("rb") as stream:
            saved = conn.execute("SELECT offset, state FROM parse_state WHERE path=?", (ref.locator,)).fetchone()
            start = saved["offset"] if mode == "journal" and saved else 0
            seen.append(start)
            stream.seek(start)
            events = json.loads(saved["state"]) if start else []
            consumed = 0
            for end, raw in iter_complete_lines(stream):
                consumed = end
                events.append(json.loads(raw))
            offset = start + consumed
        facts = SessionFacts(session_id=FAKE_ID, source_path=ref.locator, agent="fake",
                             title="Toy catalog reader", human_turns=1)
        turn = _turn(facts)
        for event in events:
            if event["role"] == "user":
                turn["user_text"].append(event["value"])
            else:
                turn.setdefault("tool_result", []).append(event["value"])
                turn.setdefault("title", []).append(event["value"])
        facts.complete_bytes = offset
        return SourceFacts(facts)

    def index_journal(conn, discovery, ctx, run):
        from atlas import catalog, store

        for ref in discovery.refs:
            stat = path.stat()
            facts, subs = adapter.read(ref, conn=conn, subagents=())
            assert store.store_snapshot(conn, ref.locator, stat, catalog.signature(ref.locator, []),
                                        facts, subs) == FAKE_ID
            events = [{"role": role, "value": value} for turn in facts.turns
                      for role, values in (("user", turn["user_text"]), ("tool_result", turn.get("tool_result", ())))
                      for value in values]
            conn.execute("INSERT INTO parse_state VALUES (?,?,?,?,?,?,?,?)",
                         (FAKE_ID, ref.locator, stat.st_ino, facts.complete_bytes,
                          store.tail_sig(ref.locator, facts.complete_bytes), "", 1, json.dumps(events)))
            run.present.add(ref.locator)
            run.stats["indexed"] += 1
        conn.commit()

    monkeypatch.setattr(adapter, "read", read)
    if mode == "journal":
        monkeypatch.setattr(adapter, "index", index_journal)
    write(("user", "originalmarker"), ("tool_result", "excludedmarker"))
    initial_bytes = path.stat().st_size
    with closing(db.connect()) as conn:
        assert index.index_all(conn)["indexed"] == 1
        assert search.search(conn, "originalmarker", scope="all")
        assert not search.search(conn, "excludedmarker", scope="all")
    if mode == "journal":
        write(("user", "replacementmarker"), append=True, partial=True)
    else:
        write(("user", "replacementmarker"), ("tool_result", "excludedmarker"))
    with closing(db.connect()) as conn:
        assert index.index_all(conn)["indexed"] == 1
        assert seen == [0, initial_bytes if mode == "journal" else 0]
        if mode == "journal":
            assert not search.search(conn, "replacementmarker", scope="all")
    if mode == "journal":
        with path.open("ab") as stream:
            stream.write(b"\n")
    with closing(db.connect()) as conn:
        if mode == "journal":
            assert index.index_all(conn)["indexed"] == 1
            assert seen[-1] == initial_bytes
        assert bool(search.search(conn, "originalmarker", scope="all")) == (mode == "journal")
        assert search.search(conn, "replacementmarker", scope="all")
        assert not search.search(conn, "excludedmarker", scope="all")
