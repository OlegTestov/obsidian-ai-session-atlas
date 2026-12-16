"""Create a new text-only agy conversation. Verified with Antigravity CLI 1.5.30.

The CLI loads the trajectory from its per-conversation SQLite file. The readable
log alone cannot restore context. Only agy maintains the shared summary index.
"""
from __future__ import annotations

import os
import re
import shutil
import sqlite3
import tempfile
import uuid
from contextlib import closing
from datetime import timedelta
from pathlib import Path

from . import convert_write as writer
from .agent_antigravity import transcript
from .convert_read import TEXT_LIMIT
from .messages import msg

_SCHEMA = """
PRAGMA user_version=1;
CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
CREATE TABLE steps (
    idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0,
    has_subtrajectory NUMERIC NOT NULL DEFAULT false, metadata BLOB, error_details BLOB, permissions BLOB,
    task_details BLOB, render_info BLOB, step_payload BLOB, step_format INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_steps_status ON steps(status);
CREATE INDEX idx_steps_step_type ON steps(step_type);
CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB);
CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
CREATE TABLE trajectory_metadata_blob (id TEXT DEFAULT 'main' PRIMARY KEY, data BLOB);
CREATE TABLE battle_mode_infos (idx INTEGER PRIMARY KEY, data BLOB);
"""

_USER, _REPLY, _DONE = 14, 15, 3


def _varint(value):
    out = bytearray()
    while value >= 128:
        out.append((value & 127) | 128)
        value >>= 7
    out.append(value)
    return bytes(out)


def _field(number, value):
    """Protobuf subset used here: unsigned integers and length-delimited text or messages."""
    tag = number << 3
    if isinstance(value, int):
        return _varint(tag) + _varint(value)
    data = value.encode("utf-8") if isinstance(value, str) else value
    return _varint(tag | 2) + _varint(len(data)) + data


def _timestamp(when):
    return _field(1, int(when.timestamp())) + _field(2, when.microsecond * 1000)


def _step(index, origin, when, user, text):
    # CortexStepMetadata: creation, source, completion, execution, origin and status.
    ts = _timestamp(when)
    meta = (_field(1, ts) + _field(3, 4 if user else 2) + _field(8, ts) + _field(12, str(uuid.uuid4()))
            + _field(20, origin) + _field(26, _field(1, _field(1, _DONE) + _field(2, ts))))
    # UserInput contains both the plain response and its single text item.
    # PlannerResponse contains visible text only, never tools or permissions.
    if user:
        kind, body = _USER, _field(19, _field(2, text) + _field(3, _field(1, text)))
    else:
        kind, body = _REPLY, _field(20, _field(1, text))
    payload = _field(1, kind) + _field(4, _DONE) + _field(5, meta) + body
    return index, kind, _DONE, meta, payload


def _publish(root, sid, tid, metadata, steps, path, log):
    conversations, brain = root / "conversations", root / "brain"
    for folder in (root, conversations, brain):
        if folder.is_symlink():
            raise OSError("Unexpected Antigravity directory link")
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Stage privately. Publish the database last and never replace an existing ID.
    with tempfile.TemporaryDirectory(dir=conversations, prefix=".atlas-") as tmp:
        staged = Path(tmp) / "history"
        staged.touch(mode=0o600, exist_ok=False)
        try:
            with closing(sqlite3.connect(str(staged))) as db, db:
                db.executescript(_SCHEMA)
                db.execute("INSERT INTO trajectory_meta VALUES (?,?,4,17)", (tid, sid))
                db.execute("INSERT INTO trajectory_metadata_blob VALUES ('main',?)", (metadata,))
                db.executemany("INSERT INTO steps(idx,step_type,status,metadata,step_payload) VALUES (?,?,?,?,?)",
                               steps)
        except sqlite3.Error as exc:
            raise OSError("Cannot create Antigravity history") from exc
        session = brain / sid
        session.mkdir(mode=0o700)
        try:
            writer.write_new(str(path), log)
            os.link(staged, conversations / (sid + ".db"))
        except OSError:
            shutil.rmtree(session, ignore_errors=True)
            raise


def _parts(messages):
    # A summary and adjacent messages can form a turn larger than agy's per-step
    # model input limit. Keep each part within Atlas's own round-trip limit too.
    for role, body, _ in messages:
        text = re.sub(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]", "", body.replace("\r\n", "\n"))
        while len(text) > TEXT_LIMIT:
            cut = text.rfind("\n", TEXT_LIMIT // 2, TEXT_LIMIT) + 1 or TEXT_LIMIT
            yield role, text[:cut]
            text = text[cut:]
        yield role, text


def destination(root, cwd):
    def prepare(messages, at):
        sid, tid = str(uuid.uuid4()), str(uuid.uuid4())
        path = transcript(root, sid)
        uri = Path(cwd).as_uri()
        # A fresh CLI trajectory, with strictly ordered copied turns no later than the handover.
        parts = list(_parts(messages))
        start = at - timedelta(milliseconds=len(parts))
        metadata = (_field(1, _field(1, uri)) + _field(2, _timestamp(start)) + _field(3, str(uuid.uuid4()))
                    + _field(6, sid) + _field(7, uri) + _field(18, "default-cli-project") + _field(25, 2))
        origin = _field(1, tid) + _field(4, sid)
        steps, records = [], []
        for i, (role, text) in enumerate(parts):
            user = role in ("user", "context")
            when = start + timedelta(milliseconds=i)
            # agy renders imported steps without speaker names. Keep the log plain
            # so another transfer never accumulates labels from the previous one.
            heading = msg("convert.role." + role)
            steps.append(_step(i, origin, when, user, f"━━ {heading} ━━\n\n{text}"))
            records.append({"step_index": i, "type": "USER_INPUT" if user else "PLANNER_RESPONSE",
                            "source": "USER_EXPLICIT" if user else "MODEL", "content": text,
                            "created_at": writer.iso(when)})
        log = writer.serialize(records)
        return writer.Draft(sid, str(path), lambda title: _publish(root, sid, tid, metadata, steps, path, log))

    return writer.Destination(str(root / "conversations"), prepare, separate_roles=True)
