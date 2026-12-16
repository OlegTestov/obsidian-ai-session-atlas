"""Session actions: resume commands and the job registry. Nothing runs silently."""
from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import uuid
from datetime import datetime, timezone

from . import agents, prompts
from .launch_argv import Launch, copy_command
from .messages import msg

JOB_KINDS = ("catalog_summary", "handoff", "classification")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def valid_session_id(value: str, agent: str) -> bool:
    return agents.valid_id(agent, value)


def resume_cwd(conn: sqlite3.Connection, session_id: str) -> str | None:
    """The folder the session was started from, not the last cwd: Claude looks up a session by project."""
    row = conn.execute(
        "SELECT cwds, cwd_last, source_path FROM sessions WHERE session_id=?", (session_id,)
    ).fetchone()
    if row is None:
        return None
    try:
        cwds = json.loads(row["cwds"] or "[]")
    except json.JSONDecodeError:
        cwds = []
    for candidate in cwds:                       # the first cwd is the one whose slug holds the transcript
        if candidate and os.path.isdir(candidate):
            return candidate
    return row["cwd_last"] if row["cwd_last"] and os.path.isdir(row["cwd_last"]) else None


def resume_launch(cwd, session_id, *, agent, fork=False):
    agents.require_mode(agent, "fork" if fork else "resume")
    if cwd and valid_session_id(session_id, agent):
        return Launch(agent, "fork" if fork else "resume", cwd, session_id)
    return None


def resume_command(cwd, session_id, fork=False, *, agent):
    return copy_command(resume_launch(cwd, session_id, agent=agent, fork=fork))


def session_fork_launch(cwd, session_id, agent, *, requested=False):
    # Explicit requests must go through require_mode, even when the card offers no fork.
    if requested or "fork" in agents.launch_modes(agent):
        return resume_launch(cwd, session_id, agent=agent, fork=True)
    return None


def validated_workspace(conn, cwd, session_id, agent):
    """Check that the native history still identifies the indexed project before launch or transfer."""
    if agents.supports(agent, "validate_workspace"):
        if not cwd or not valid_session_id(session_id, agent):
            return None
        if not agents.operation(agent, "validate_workspace")(conn, cwd, session_id):
            return None
    return cwd


def session_resume_launch(conn, cwd, session_id, agent):
    agents.require_mode(agent, "resume")
    cwd = validated_workspace(conn, cwd, session_id, agent)
    if agents.supports(agent, "attach_resume") and valid_session_id(session_id, agent):
        attached = agents.operation(agent, "attach_resume")(conn, cwd, session_id)
        if attached:
            return attached
    return resume_launch(cwd, session_id, agent=agent), cwd


def handoff_launch(cwd, new_id, handoff_path, agent):
    agents.require_op(agent, "handoff")
    if cwd and valid_session_id(new_id, agent):
        return Launch(agent, "new", cwd, new_id, prompt=prompts.resume(handoff_path))
    return None


def open_in_terminal(cwd: str, command: str) -> tuple[bool, str]:
    """Requires the Automation permission in TCC. On denial, return an error instead of silence."""
    script = (
        'tell application "Terminal"\n'
        f"  do script {json.dumps(command)}\n"
        "  activate\n"
        "end tell"
    )
    try:
        proc = subprocess.run(["osascript", "-e", script], capture_output=True,
                              text=True, timeout=15)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return False, msg("terminal.osascript_failed", error=exc)
    if proc.returncode != 0:
        hint = msg("terminal.automation_hint")
        return False, (proc.stderr.strip() or msg("terminal.osascript_error")) + hint
    return True, msg("terminal.sent")


# --- rename ---

MAX_TITLE = 200


def rename_session(conn: sqlite3.Connection, session_id: str, title: str,
                   write_to_transcript: bool = True) -> dict:
    """Keep the catalog override even if the native title write fails."""
    title = " ".join((title or "").split())[:MAX_TITLE]
    if not title:
        raise ValueError(msg("rename.empty"))
    agent = agents.resolve_session(conn, session_id)
    agents.require_op(agent, "rename")
    write = agents.operation(agent, "write_title") if agents.supports(agent, "write_title") else None
    path = conn.execute("SELECT source_path FROM sessions WHERE session_id=?", (session_id,)).fetchone()[0]
    conn.execute(
        "INSERT INTO user_overrides (session_id, title, updated_at) VALUES (?,?,datetime('now')) "
        "ON CONFLICT(session_id) DO UPDATE SET title=excluded.title, updated_at=datetime('now')",
        (session_id, title),
    )
    conn.commit()

    written = False
    error = None
    if write_to_transcript and write:
        written, error = write(path, session_id, title)
    return {"title": title, "written_to_transcript": written, "error": error}


# --- job registry -----------------------------------------------------------

def claim_job(conn: sqlite3.Connection, session_id: str, action_kind: str,
              content_hash: str) -> tuple[str, bool]:
    """Returns (job_id, created). A repeated click returns the same job_id, not a second run."""
    row = conn.execute(
        "SELECT job_id FROM jobs WHERE session_id=? AND action_kind=? AND content_hash=? "
        "AND state IN ('queued','running')",
        (session_id, action_kind, content_hash),
    ).fetchone()
    if row:
        return row["job_id"], False
    job_id = uuid.uuid4().hex
    try:
        conn.execute(
            "INSERT INTO jobs (job_id, session_id, action_kind, content_hash, state, "
            "created_at, updated_at) VALUES (?,?,?,?,'queued',?,?)",
            (job_id, session_id, action_kind, content_hash, _now(), _now()),
        )
        conn.commit()
    except sqlite3.IntegrityError:               # race between two requests: the first one wins
        conn.rollback()
        row = conn.execute(
            "SELECT job_id FROM jobs WHERE session_id=? AND action_kind=? AND content_hash=? "
            "AND state IN ('queued','running')",
            (session_id, action_kind, content_hash),
        ).fetchone()
        return (row["job_id"] if row else job_id), False
    return job_id, True


def set_job_state(conn: sqlite3.Connection, job_id: str, state: str,
                  result: str | None = None, error: str | None = None) -> None:
    conn.execute(
        "UPDATE jobs SET state=CASE WHEN state='cancel_requested' AND ? IN ('done','failed') "
        "THEN 'cancelled' ELSE ? END, "
        "result=CASE WHEN state='cancel_requested' THEN result ELSE COALESCE(?, result) END, "
        "error=CASE WHEN state='cancel_requested' THEN error ELSE COALESCE(?, error) END, "
        "updated_at=? WHERE job_id=? AND (? != 'running' OR state != 'cancel_requested')",
        (state, state, result, error, _now(), job_id, state),
    )
    conn.commit()


def interrupt_jobs(conn: sqlite3.Connection) -> None:
    """The server's worker threads cannot survive its restart; completed results stay intact."""
    conn.execute("UPDATE jobs SET state='cancelled', updated_at=? WHERE state='cancel_requested'", (_now(),))
    conn.execute("UPDATE jobs SET state='failed', error=?, updated_at=? "
                 "WHERE state IN ('queued','running')",
                 (msg("job.interrupted"), _now()))
    conn.commit()


def get_job(conn: sqlite3.Connection, job_id: str) -> dict | None:
    row = conn.execute("SELECT * FROM jobs WHERE job_id=?", (job_id,)).fetchone()
    return dict(row) if row else None


def cancel_job(conn: sqlite3.Connection, job_id: str) -> bool:
    """Cancel is an intent, not a process kill: the worker checks the flag itself."""
    cur = conn.execute(
        "UPDATE jobs SET state='cancel_requested', updated_at=? "
        "WHERE job_id=? AND state IN ('queued','running')",
        (_now(), job_id),
    )
    conn.commit()
    return cur.rowcount > 0


def is_cancelled(conn: sqlite3.Connection, job_id: str) -> bool:
    row = conn.execute("SELECT state FROM jobs WHERE job_id=?", (job_id,)).fetchone()
    return bool(row) and row["state"] == "cancel_requested"


# --- new session launch -----------------------------------------------------

def handoff_name(source_session_id: str, agent: str) -> str:
    return agents.operation(agent, "handoff")(source_session_id)


def register_pending_launch(conn: sqlite3.Connection, source_session_id: str,
                            handoff_path: str) -> str:
    """derived_from appears only once the new session's transcript is actually found."""
    new_id = str(uuid.uuid4())
    conn.execute(
        "INSERT INTO pending_launches (new_session_id, source_session_id, handoff_path, "
        "created_at) VALUES (?,?,?,?)",
        (new_id, source_session_id, handoff_path, _now()),
    )
    conn.commit()
    return new_id


def confirm_launches(conn: sqlite3.Connection) -> int:
    """Confirms the launches whose sessions have appeared in the catalog."""
    rows = conn.execute(
        "SELECT p.new_session_id FROM pending_launches p JOIN sessions child ON child.session_id=p.new_session_id "
        "LEFT JOIN sessions parent ON parent.session_id=p.source_session_id WHERE p.confirmed_at IS NULL "
        "AND (parent.agent IS NULL OR parent.agent=child.agent)"
    ).fetchall()
    confirmed = 0
    for row in rows:
        conn.execute(
            "UPDATE pending_launches SET confirmed_at=? WHERE new_session_id=?",
            (_now(), row["new_session_id"]),
        )
        confirmed += 1
    conn.commit()
    return confirmed


def lineage(conn: sqlite3.Connection, session_id: str) -> dict:
    derived_from = conn.execute(
        "SELECT source_session_id, handoff_path, confirmed_at FROM pending_launches "
        "WHERE new_session_id=? AND confirmed_at IS NOT NULL", (session_id,)
    ).fetchone()
    children = conn.execute(
        "SELECT new_session_id, confirmed_at FROM pending_launches "
        "WHERE source_session_id=? AND confirmed_at IS NOT NULL",
        (session_id,),
    ).fetchall()
    return {
        "derived_from": dict(derived_from) if derived_from else None,
        "derived": [dict(r) for r in children],
    }


def actions_for(conn: sqlite3.Connection, session_id: str, *, allow_live_job: bool = False) -> dict:
    """Everything a card needs: ready commands and warnings, without running anything."""
    row = conn.execute(
        "SELECT last_activity_at, content_hash, agent, cwd_last, COALESCE(d.archived,0) archived, "
        "human_turns, machine_turns FROM sessions LEFT JOIN opencode_details d USING(session_id) WHERE session_id=?",
        (session_id,)).fetchone()
    if row is None:
        if not allow_live_job:
            return {"error": msg("server.no_such_session")}
        for kind in agents.all():
            if agents.supports(kind, "attach_resume"):
                resume, cwd = session_resume_launch(conn, None, session_id, kind)
                if resume is not None:
                    break
        else:
            return {"error": msg("server.no_such_session")}
    else:
        kind = row["agent"]
    if agents.supports(kind, "resume_service"):
        from . import opencode_service

        # Imported history can be forked before the first new turn is counted.
        empty = not (row["human_turns"] or row["machine_turns"]) and not conn.execute(
            "SELECT 1 FROM conversions WHERE session_id=?", (session_id,)).fetchone()
        result = {"agent": kind, "archived": bool(row["archived"]), "empty": empty,
                  "lineage": lineage(conn, session_id)}
        try:
            resumed = agents.operation(kind, "resume_service")(session_id)
            result.update(resume_command=resumed["command"], resume_launch=resumed["launch"])
        except opencode_service.ServiceError as exc:
            result["resume_error"] = str(exc)
        return result
    if row is not None:
        resume, cwd = None, resume_cwd(conn, session_id)
        if "resume" in agents.launch_modes(kind):
            resume, cwd = session_resume_launch(conn, cwd, session_id, kind)
    fork = session_fork_launch(cwd, session_id, kind)
    resume_command, fork_command = copy_command(resume), copy_command(fork)
    warnings = []
    if cwd is None:
        warnings.append(msg("actions.no_workdir"))
    warnings.append(msg("actions.resume_copy"))
    return {
        "resume_cwd": cwd,
        "content_hash": row["content_hash"] if row else None,
        "agent": kind,
        "resume_command": resume_command,
        "resume_launch": resume.request() if resume else None,
        "fork_command": fork_command,
        "fork_launch": fork.request() if fork else None,
        "can_open_terminal": bool(resume_command or fork_command) and agents.supports(kind, "terminal_launch"),
        "warnings": warnings,
        "lineage": lineage(conn, session_id),
    }
