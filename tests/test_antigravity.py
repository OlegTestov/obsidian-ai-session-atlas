"""Only the CLI's local, persisted conversation records belong in the catalog."""

import json
import os
import sqlite3
from pathlib import Path

from atlas import actions, agents, db, index, search

SID = "01234567-89ab-cdef-0123-456789abcdef"


def conversation(root, work):
    (root / "conversations").mkdir(parents=True)
    (root / "conversations" / (SID + ".db")).touch()
    logs = root / "brain" / SID / ".system_generated" / "logs"
    logs.mkdir(parents=True)
    with sqlite3.connect(root / "conversation_summaries.db") as conn:
        conn.execute("CREATE TABLE conversation_summaries(conversation_id,title,workspace_uris,parent_conversation_id)")
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?,?,?,?)", (SID, "Summary", json.dumps([work.as_uri()]), "")
        )
    path = logs / "transcript.jsonl"
    path.write_text(
        "".join(
            json.dumps(
                {
                    "step_index": i,
                    "type": kind,
                    "source": source,
                    "content": content,
                    "created_at": f"2026-12-01T10:00:0{i}Z",
                }
            )
            + "\n"
            for i, (kind, source, content) in enumerate(
                [
                    (
                        "USER_INPUT",
                        "USER_EXPLICIT",
                        "<USER_REQUEST>\nsearchneedle\n</USER_REQUEST>\n<ADDITIONAL_METADATA>hiddenword",
                    ),
                    ("ERROR_MESSAGE", "SYSTEM", "otherhiddenword"),
                    ("PLANNER_RESPONSE", "MODEL", "syntheticanswer"),
                ]
            )
        )
    )
    return path


def test_local_catalog(atlas_env, tmp_path):
    root = Path(os.environ["ATLAS_ANTIGRAVITY_HOME"])
    work = tmp_path / "folder name"
    work.mkdir()
    path = conversation(root, work)
    conn = db.connect()
    assert index.index_all(conn)["errors"] == 0
    assert [r["session_id"] for r in search.search(conn, "searchneedle")] == [SID]
    assert not search.search(conn, "hiddenword")
    assert search.load_prompts(conn, SID) == ["searchneedle"]
    assert actions.resume_cwd(conn, SID) == str(work)
    assert index.index_all(conn)["indexed"] == 0
    assert agents.operation("antigravity", "convert_reader")(str(path), SID).items[0]["text"] == "searchneedle"
    page = agents.operation("antigravity", "feed_page")(str(path), 8)
    assert page["turns"][0]["reply"] == "syntheticanswer"
    (root / "conversations" / (SID + ".db")).unlink()
    index.index_all(conn)
    assert not search.search(conn, "searchneedle")


def test_deleted_conversation_cannot_be_resumed_from_stale_card(atlas_env, tmp_path):
    root = Path(os.environ["ATLAS_ANTIGRAVITY_HOME"])
    path = conversation(root, tmp_path)
    conn = db.connect()
    index.index_all(conn)
    (root / "conversations" / (SID + ".db")).unlink()
    assert path.is_file()
    assert actions.session_resume_launch(conn, str(tmp_path), SID, "antigravity") == (None, None)


def test_workspace_redirect_invalidates_resume_and_conversion(atlas_env, tmp_path):
    import pytest

    root = Path(os.environ["ATLAS_ANTIGRAVITY_HOME"])
    work = tmp_path / "work"
    work.mkdir()
    path = conversation(root, work)
    conn = db.connect()
    index.index_all(conn)
    work.rename(tmp_path / "moved")
    work.symlink_to(tmp_path / "moved", target_is_directory=True)
    assert actions.session_resume_launch(conn, str(work), SID, "antigravity") == (None, None)
    with pytest.raises(FileNotFoundError):
        agents.operation("antigravity", "convert_reader")(str(path), SID)


def test_wal_scan_never_creates_shared_memory_in_native_profile(tmp_path):
    from atlas.agent_antigravity import _summaries

    root = tmp_path / "copy"
    root.mkdir()
    name = "conversation_summaries.db"
    db_path = tmp_path / name
    with sqlite3.connect(db_path) as writer:
        writer.execute("PRAGMA journal_mode=WAL")
        writer.execute("CREATE TABLE conversation_summaries("
                       "conversation_id,title,workspace_uris,parent_conversation_id)")
        writer.execute("INSERT INTO conversation_summaries VALUES (?,?,?,?)", (SID, "WAL", "[]", ""))
        writer.commit()
        for filename in (name, name + "-wal"):
            (root / filename).write_bytes((tmp_path / filename).read_bytes())
    before = {p.name: p.read_bytes() for p in root.iterdir()}
    assert _summaries(root) == [(SID, "WAL", "[]", "")]
    assert {p.name: p.read_bytes() for p in root.iterdir()} == before
