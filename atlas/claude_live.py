"""Claude Code process files, parked sessions and card projection."""
from __future__ import annotations

import glob
import json
import os
import sqlite3

from . import agents, costs, live_processes, paths, prompt_queue, search, tasks
from .cards import PREVIEW_CHARS, Poll, activity, as_datetime, catalog_transcript, iso_ms, make_card, markdown_tail
from .claude_activity import live_subagents, schedule_state, shell_tasks
from .claude_tail import last_messages
from .resolve import HEADLESS_ENTRYPOINTS


def session_directory(projects_root=None):
    home = (os.path.dirname(projects_root) if projects_root and projects_root != os.environ.get("ATLAS_PROJECTS_ROOT")
            else paths.claude_dir())
    return os.environ.get("ATLAS_CLAUDE_SESSIONS") or os.path.join(home, "sessions")


def alive_jobs(files: list[dict], table: dict) -> dict[str, dict]:
    """Background jobs (`kind: bg`) by their short id, only those whose process still runs."""
    return {str(d["jobId"]): d for d in files
            if d.get("jobId") and live_processes._alive(d["pid"], d.get("procStart"), table)}


def parked_job(data: dict, jobs: dict) -> dict | None:
    """Claude Code 2.1.289+ parks a session: the work goes on in a background job with its own
    process, session file and transcript, while the tab's own file says `idle`."""
    job_id = data.get("parkedJobId")
    return jobs.get(str(job_id)) if job_id else None


def parked_status(own: dict, job: dict | None) -> tuple:
    """(status, waitingFor) of a card: a dialog in either process blocks typing, then work."""
    if job is None:
        return own.get("status"), own.get("waitingFor") if own.get("status") == "waiting" else None
    for data in (job, own):
        if data.get("status") == "waiting":
            return "waiting", data.get("waitingFor")
    for data in (job, own):
        if data.get("status") in ("busy", "shell"):
            return data["status"], None
    return job.get("status") or own.get("status"), None


def _claude_transcript(conn, session_id, projects_root):

    path = catalog_transcript(conn, session_id, agents.CLAUDE)
    if path:
        return path
    found = glob.glob(os.path.join(glob.escape(projects_root), "*", glob.escape(session_id) + ".jsonl"))
    return found[0] if found else None


def _read_files(sessions_dir: str) -> list[dict]:
    out = []
    try:
        names = os.listdir(sessions_dir)
    except FileNotFoundError:
        return out
    for name in names:
        if name.startswith(".") or not name.endswith(".json"):
            continue
        path = os.path.join(sessions_dir, name)
        try:
            with open(path, encoding="utf-8") as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            continue
        if isinstance(data, dict) and isinstance(data.get("pid"), int) and data.get("sessionId"):
            out.append(data)
    return out


def is_interactive(data: dict) -> bool:
    """Background runs (`claude -p`, SDK, reviewers, hooks) are not human tabs."""
    return data.get("kind") == "interactive" and data.get("entrypoint") not in HEADLESS_ENTRYPOINTS


def list_live(conn, context):

    table = context.processes
    from . import jobs as bg_jobs

    projects_root = context.root(agents.CLAUDE)
    sessions_dir = session_directory(projects_root)

    out, collisions = [], set()

    def add(data, tab_pid=None):
        sid = str(data["sessionId"])
        if sid not in collisions:
            if agents.collision(conn, sid, agents.CLAUDE):
                collisions.add(sid)
            else:
                out.append(_claude_card(conn, data, jobs, table, projects_root, tab_pid=tab_pid))

    files = _read_files(sessions_dir)
    jobs = alive_jobs(files, table)
    for data in files:
        if is_interactive(data) and live_processes._alive(data["pid"], data.get("procStart"), table):
            add(data)
    # A job whose tab closed runs on; `claude attach` shows it in a tab again, and the card follows
    # that tab's attach client (the job's own process lives under Claude Code's daemon).
    parked = {str(d.get("parkedJobId")) for d in files if d.get("parkedJobId")
              and is_interactive(d) and live_processes._alive(d["pid"], d.get("procStart"), table)}
    clients = bg_jobs.attach_clients(table)
    for job_id, data in sorted(bg_jobs.running_jobs(files, table).items()):
        if job_id in clients and job_id not in parked:
            add(data, clients[job_id])
    return Poll(out)


def background_jobs(conn: sqlite3.Connection, sessions_dir: str | None = None,
                    projects_root: str | None = None, table: dict | None = None) -> list[dict]:
    """Claude Code background jobs no tab shows: neither an attach client nor a live tab whose work
    was parked there. They run on unseen (memory, MCP servers) until stopped or brought back."""
    from . import jobs as bg_jobs
    from .agent_claude import source_root
    projects_root = projects_root or source_root()
    table = live_processes.process_table() if table is None else table
    files = _read_files(sessions_dir or session_directory())
    parked = {str(d.get("parkedJobId")) for d in files if d.get("parkedJobId")
              and is_interactive(d) and live_processes._alive(d["pid"], d.get("procStart"), table)}
    clients = bg_jobs.attach_clients(table)
    out = []
    for job_id, data in sorted(bg_jobs.running_jobs(files, table).items()):
        if job_id in clients or job_id in parked:
            continue
        sid = str(data["sessionId"])
        if agents.collision(conn, sid, agents.CLAUDE):
            continue
        meta = search._load_session(conn, sid) or {}
        found = last_messages(_claude_transcript(conn, sid, projects_root))
        status = data.get("status")
        out.append({"job_id": job_id, "session_id": sid, "agent": "claude",
                    "title": meta.get("title") or data.get("name") or sid[:8],
                    "status": status, "waiting_for": data.get("waitingFor") if status == "waiting" else None,
                    "cwd": data.get("cwd"), "last_message_at": found["last_at"],
                    "cost_usd": meta.get("cost_usd")})
    out.sort(key=lambda j: as_datetime(j["last_message_at"]), reverse=True)
    return out


def _claude_card(conn: sqlite3.Connection, data: dict, jobs: dict, table: dict, projects_root: str,
                 tab_pid: int | None = None) -> dict:
    """A Claude Code card. tab_pid: the process in the tab when it is not the session's own (attach)."""
    from .relocate import host_app  # relocate itself depends on this module
    pid = data["pid"]
    sid = str(data["sessionId"])
    meta = search._load_session(conn, sid) or {}
    path = _claude_transcript(conn, sid, projects_root)
    found = last_messages(path)
    # Parked: the job is this card's work; its transcript copies the parent's and goes on.
    job = parked_job(data, jobs)
    job_sid = str(job["sessionId"]) if job else None
    if job_sid and agents.collision(conn, job_sid, agents.CLAUDE):
        job, job_sid = None, None
    job_path = _claude_transcript(conn, job_sid, projects_root) if job_sid else None
    live_sid, live_path = sid, path
    if job_path:
        job_found = last_messages(job_path)
        if _newer(job_found, found):
            found, live_sid, live_path = job_found, job_sid, job_path
    tail = found["last_at"]
    reply = found["reply"] or ""
    cost = costs.parked_cost(path, job_path) if job_path else costs.session_cost(path)
    plan = schedule_state(live_path)
    status, waiting_for = parked_status(data, job)
    background = {"shells": shell_tasks(pid, table) + (shell_tasks(job["pid"], table) if job else 0),
                  "agents": live_subagents(path, job_path),
                  "wake_at": plan["wake_at"], "crons": plan["crons"], "goal": plan["goal"]}
    # The index is not mixed in: its last_activity_at also counts service records.
    return make_card(agents.CLAUDE, sid, meta=meta, **{
        # The process in the tab: input from the card goes there, the tab is found by its parents.
        "pid": tab_pid or pid,
        "ancestors": live_processes.ancestors(tab_pid or pid, table),
        "host_app": host_app(tab_pid or pid, table),
        "status": status,
        "activity": activity(status, background),
        "background": background,
        # waiting: a dialog is open (a multiple-choice question, a command permission).
        "waiting_for": waiting_for,
        # A parked session's background job and the transcript the card reads.
        "job_session_id": job_sid,
        "transcript_session_id": live_sid,
        "cwd": data.get("cwd"),
        "indexed": bool(meta),
        "title": meta.get("title") or data.get("name") or sid[:8],
        # Recorded by Claude Code on exit (as of a date) and the current estimate from tokens.
        "cost_usd": cost["recorded"] if cost["recorded"] is not None else meta.get("cost_usd"),
        "cost_recorded_at": cost["recorded_at"],
        "cost_now": cost["now"],
        "cost_partial": cost["partial"],
        "model": cost["context_model"],
        "context_tokens": cost["context_tokens"],
        "context_window": costs.context_window(cost["context_model"], cost["context_tokens"])
        if cost["context_tokens"] else None,
        "started_at": meta.get("started_at") or iso_ms(data.get("startedAt")),
        "process_started_at": iso_ms(data.get("startedAt")),
        "last_message_at": tail,
        # A dialog opens from a tool call, which moves no message time; unread marks compare with this.
        "status_at": iso_ms(max((d.get("statusUpdatedAt") for d in (data, job or {})
                                  if isinstance(d.get("statusUpdatedAt"), (int, float))), default=None)),
        # Reply tail: a question to you is usually at the end; the start reports work done.
        "reply_tail": markdown_tail(reply),
        "reply_len": len(reply),
        "reply_at": found["reply_at"],
        "progress": (found["progress"] or "")[-PREVIEW_CHARS:] or None,
        "prompt": markdown_tail(found["prompt"]) if found["prompt"] else None,
        "prompt_at": found["prompt_at"],
        "prompt_images": found["prompt_images"],
        "interrupted_at": found["interrupted_at"],
        "queued": prompt_queue.queued_messages(live_path),
        "tasks": (tasks.progress(job_sid) if job_sid else None) or tasks.progress(sid),
        "progress_at": found["progress_at"],
    })


def _claude_live_transcript(conn, session_id, projects_root, sessions_dir, table, *, indexed):
    from .agent_claude import source_root

    projects_root = projects_root or source_root()
    path = _claude_transcript(conn, session_id, projects_root)
    files = _read_files(sessions_dir or session_directory())
    own = next((d for d in files if str(d["sessionId"]) == session_id and d.get("parkedJobId")),
               None)
    if own is None:
        return path
    job = parked_job(own, alive_jobs(files, live_processes.process_table() if table is None else table))
    job_sid = str(job["sessionId"]) if job else None
    job_path = (_claude_transcript(conn, job_sid, projects_root)
                if job_sid and not agents.collision(conn, job_sid, agents.CLAUDE) else None)
    if job_path and _newer(last_messages(job_path), last_messages(path)):
        return job_path
    return path


def _newer(job_found: dict, own_found: dict) -> bool:

    return as_datetime(job_found["last_at"]) >= as_datetime(own_found["last_at"])


def _attached(session_id: str, pid: int, table: dict, sessions_dir: str) -> bool:
    """The PID is `claude attach <job>` showing this session's running background job."""
    from . import agent_process, jobs
    from .relocate import _command

    job_id = jobs.attach_job(_command(table, pid), agent_process.configured_paths(agents.CLAUDE))
    job = jobs.running_jobs(_read_files(sessions_dir), table).get(job_id) if job_id else None
    return bool(job) and str(job["sessionId"]) == session_id


def _state(pid: int, sessions_dir: str) -> dict | None:
    try:
        with open(os.path.join(sessions_dir, f"{pid}.json"), encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


def move_owner(session_id, pid, context, *, app):
    from .messages import msg
    from .relocate import RelocateError

    table = context.processes
    root = context.root(agents.CLAUDE)
    sessions_dir = session_directory(root)
    data = _state(pid, sessions_dir)
    if data:
        if data.get("sessionId") != session_id or not is_interactive(data):
            raise RelocateError(msg("relocate.foreign_pid"))
        start = data.get("procStart")
        if not live_processes._alive(pid, start, table):
            raise RelocateError(msg("relocate.ended"))
    elif pid not in table:
        raise RelocateError(msg("relocate.ended"))
    elif _attached(session_id, pid, table, sessions_dir):
        start = table[pid][1]
    else:
        raise RelocateError(msg("relocate.foreign_pid"))
    return start, {}
