""""Resume with…": continue a session in the other agent.

The source transcript is only read. A new native session of the target agent is written from it
(atlas/convert_write.py) with a fresh id and opened with that agent's ordinary resume. The link is
kept in `conversions` (authoritative: a transcript cannot tell it was copied), and the index skips
the copied records up to `at`, as it does for a parked conversation's job: nothing is counted twice.
"""
from __future__ import annotations

import logging
import os
import sqlite3
import uuid
from datetime import datetime, timezone
from itertools import count

from . import (
    actions,
    agent_claude,
    agent_codex,
    agents,
    codex_procs,
    codex_rollouts,
    convert_read,
    convert_write,
    forks,
    index,
)
from .convert_write import ConvertError
from .launch_argv import response as launch_response
from .messages import msg

__all__ = ["ConvertError", "plan", "resume_with"]


def _target(target: str) -> str:
    if target not in agents.all():
        raise ConvertError(msg("launch.bad_agent"))
    return agents.require_op(target, "convert_writer")


def _source(conn: sqlite3.Connection, session_id: str, target: str) -> dict:
    _target(target)
    row = conn.execute("SELECT agent, source_path FROM sessions WHERE session_id=?",
                       (session_id,)).fetchone()
    if row is None:
        raise ConvertError(msg("server.no_such_session"))
    agents.require_op(row["agent"], "convert_reader")
    cwd = actions.resume_cwd(conn, session_id)
    if not cwd:
        raise ConvertError(msg("server.no_workdir"))
    named = conn.execute("SELECT COALESCE(NULLIF(u.title, ''), s.title) AS title FROM sessions s "
                         "LEFT JOIN user_overrides u ON u.session_id = s.session_id WHERE s.session_id=?",
                         (session_id,)).fetchone()
    path = row["source_path"]
    if row["agent"] == agents.CODEX:
        path = codex_procs.selected_rollout(session_id) or path
    return {"agent": row["agent"], "path": path, "cwd": cwd, "title": named["title"]}


def _messages(src: dict, session_id: str, target: str):
    try:
        conv = convert_read.read(src["path"], session_id, src["agent"])
    except FileNotFoundError:
        raise ConvertError(msg("convert.no_transcript")) from None
    if not conv.items and not conv.summary:
        raise ConvertError(msg("convert.empty"))
    conv.cwd = src["cwd"]
    return convert_write.turns(conv)


def plan(conn: sqlite3.Connection, session_id: str, target: str) -> dict:
    """What "Resume with…" would do, without writing anything: for the confirmation dialog."""
    src = _source(conn, session_id, target)
    if src["agent"] == target:
        return {"agent": target, "same_agent": True, "cwd": src["cwd"]}
    messages, omitted = _messages(src, session_id, target)
    return {"agent": target, "same_agent": False, "cwd": src["cwd"], "messages": len(messages),
            "chars": sum(len(text) for _, text, _ in messages), "omitted": omitted,
            "folder": _target_dir(target, os.path.realpath(src["cwd"]))}


def _target_dir(target: str, cwd: str) -> str:
    if _target(target) == agents.CLAUDE:
        try:
            return convert_write.claude_folder(agent_claude.source_root(), cwd)
        except ConvertError:
            raise ConvertError(msg("convert.long_folder")) from None
    return os.path.join(codex_rollouts.codex_home(), "sessions")


def _free_title(conn: sqlite3.Connection, title: str | None) -> str | None:
    if not title:
        return title
    nums = forks.numbers(conn)
    catalog = list(forks.catalog_titles(conn))
    pending, conversion_bases = forks.conversion_names(conn)
    taken = {forks.shown(row, nums) for row in catalog} | pending
    bases = {row["title"] for row in catalog} | conversion_bases
    base, first = forks.numbering(title, bases)
    base = " ".join(base.split())
    for number in count(first):
        suffix = f" ({number})"
        candidate = base[:actions.MAX_TITLE - len(suffix)].rstrip() + suffix
        if candidate not in taken:
            return candidate


def resume_with(conn: sqlite3.Connection, session_id: str, target: str) -> dict:
    """Writes the new session and returns how to open it. The own agent is an ordinary resume."""
    src = _source(conn, session_id, target)
    if src["agent"] == target:
        return {"agent": target, "session_id": session_id, "cwd": src["cwd"], "converted": False,
                **launch_response(actions.session_resume_launch(conn, src["cwd"], session_id, target)[0])}
    messages, omitted = _messages(src, session_id, target)
    # Claude Code files a session under its physical working folder (getcwd resolves links).
    cwd = os.path.realpath(src["cwd"])
    at = datetime.now(timezone.utc)
    stamp = convert_write.iso(at)
    if target == agents.CLAUDE:
        new_id = str(uuid.uuid4())
        path = os.path.join(_target_dir(target, cwd), new_id + ".jsonl")
        records = agents.operation(target, "convert_writer")(messages, new_id, cwd, None, at)
    else:
        new_id = convert_write.uuid7()
        path = convert_write.codex_path(codex_rollouts.codex_home(), new_id, at)
        records = agents.operation(target, "convert_writer")(messages, new_id, cwd, at,
                                                           convert_write.codex_provider(codex_rollouts.codex_home()))
    text = convert_write.serialize(records)
    # Share the indexer lock: a large indexing transaction can exceed SQLite's busy timeout.
    # Prepare history above, then publish the link before the discoverable transcript.
    with index.writer_lock():
        agents.resolve_session(conn, session_id, src["agent"])
        if agents.collision(conn, new_id, target):
            raise ConvertError(msg("session_id.collision"))
        title = _free_title(conn, src["title"])
        trailer = (convert_write.serialize([convert_write.claude_title(new_id, title)])
                   if target == agents.CLAUDE and title else "")
        # The link goes first: an index pass between the two writes must already skip the copies.
        with conn:
            conn.execute("INSERT INTO conversions (session_id, source_session_id, source_agent, agent, path, at) "
                         "VALUES (?,?,?,?,?,?)", (new_id, session_id, src["agent"], target, path, stamp))
            if title:
                conn.execute("INSERT INTO conversion_titles (session_id, title) VALUES (?,?)", (new_id, title))
        try:
            convert_write.write_new(path, text + trailer)
        except OSError:
            try:
                with conn:
                    conn.execute("DELETE FROM conversions WHERE session_id=?", (new_id,))
            except sqlite3.Error:
                logging.getLogger(__name__).warning("Could not remove conversion link %s", new_id, exc_info=True)
            raise
    result = {"agent": target, "session_id": new_id, "cwd": cwd, "converted": True, "path": path,
              "source_session_id": session_id, "omitted": omitted, "messages": len(messages),
              "title": title, **launch_response(actions.resume_launch(cwd, new_id, agent=target))}
    if target == agents.CODEX and title:
        # Codex finds the new rollout by its id. Run the native rename outside the indexer's lock.
        _, warning = agent_codex.write_title(path, new_id, title)
        if warning:
            result["title_warning"] = warning
    return result
