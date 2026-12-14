"""Read one OpenCode 2 session for Resume from the catalog's pinned SQLite locator."""
from __future__ import annotations

import json
import sqlite3

from . import agent_opencode as source, agents, opencode_parse as parse
from .convert_read import CALL_LIMIT, OUTPUT_LIMIT, TEXT_LIMIT, Conversation, clip


def _tool(block, name, ts):
    # Raw arguments and errors can contain entire files, even for failed calls.
    args = parse.tool_args(block)
    text, output = "", None
    if name in ("read", "write", "edit"):
        text = parse.tool_path(args)
    elif name in ("shell", "bash"):
        text = parse.text_value(args.get("command"))
        state = parse._object(block.get("state"))
        if state.get("status") == "completed":
            result = parse.assistant_text(state)
            if result:
                output = clip(result, OUTPUT_LIMIT)
    return {"role": "tool", "name": name, "text": clip(text, CALL_LIMIT), "output": output, "ts": ts}


def _items(row):
    data = parse._object(json.loads(row["data"]))
    ts = parse._when(row["time_created"])
    if row["type"] == "user":
        if text := parse.text_value(data.get("text")):
            yield {"role": "user", "text": clip(text, TEXT_LIMIT), "ts": ts}
        return
    for block in parse.content_items(data.get("content")):
        if block.get("type") == "text":
            if text := parse.text_value(block.get("text")):
                yield {"role": "assistant", "text": clip(text, TEXT_LIMIT), "ts": ts}
        elif block.get("type") == "tool" and (name := parse.text_value(block.get("name"))):
            yield _tool(block, name, ts)


def _conversation(db, sid):
    if source.schema_state(db) != "v2":
        raise FileNotFoundError
    row = db.execute("SELECT directory FROM session_v2 WHERE id=? COLLATE BINARY", (sid,)).fetchone()
    if row is None:
        raise FileNotFoundError
    conv = Conversation(agents.OPENCODE, sid)
    conv.cwd = row["directory"]

    # Find the boundary before decoding any of the potentially large discarded turns.
    boundary = None
    for row in db.execute("""
        SELECT seq, data FROM session_message
         WHERE session_id=? COLLATE BINARY AND type='compaction'
         ORDER BY seq DESC
    """, (sid,)):
        data = parse._object(json.loads(row["data"]))
        summary = parse.text_value(data.get("summary"))
        if data.get("status") == "completed" or ("status" not in data and summary):
            boundary = row["seq"]
            conv.summary = summary
            break
    rows = db.execute("""
        SELECT type, time_created, data FROM session_message
         WHERE session_id=? COLLATE BINARY AND type IN ('user','assistant') AND (? IS NULL OR seq>?)
         ORDER BY seq
    """, (sid, boundary, boundary))
    for row in rows:
        conv.items.extend(_items(row))
    return conv


def read(locator: str, session_id: str) -> Conversation:
    if not agents.valid_id(agents.OPENCODE, session_id):
        raise FileNotFoundError
    try:
        path = (source.data_home() / source.DATABASE).resolve(strict=True)
        if locator != source._session_ref(path, session_id).locator:
            raise FileNotFoundError
        with source.open_readonly(path) as db:
            return _conversation(db, session_id)
    except (OSError, sqlite3.Error, ValueError, TypeError, OverflowError, RecursionError):
        # The conversion layer handles unavailable transcripts. Never surface corrupt row contents.
        raise FileNotFoundError from None
