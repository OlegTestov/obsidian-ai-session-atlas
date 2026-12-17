"""Claude Code background jobs (2.1.289+): a session that runs in one opens with `claude attach`.

`claude --resume <id>` refuses a session whose job still runs ("run `claude attach <job>`"). The job
is found by its process file (`kind: bg`, `jobId`), for the job's own session, for the parent whose
file names it (`parkedJobId`) and for the parent whose transcript continued in it (`continued_in`).
A tab showing a job runs the attach client, `claude attach <job>`; the job's process lives under
Claude Code's daemon, so the tab is found by the client.
"""
from __future__ import annotations

import re
import sqlite3

from . import agent_process, agents, claude_live, live_processes

JOB_ID_RE = re.compile(agents.get(agents.CLAUDE)["launch"]["jobIdPattern"])
def attach_job(command, paths=()):
    args = agent_process.command_args(agents.CLAUDE, command, paths)
    return args[1] if args and len(args) == 2 and args[0] == "attach" and JOB_ID_RE.fullmatch(args[1]) else None


def running_jobs(files: list[dict], table: dict) -> dict[str, dict]:
    """Live background jobs by job id; a spare (a process kept warm for the next job) is not one."""
    return {job: d for job, d in claude_live.alive_jobs(files, table).items()
            if JOB_ID_RE.match(job) and d.get("kind") == "bg" and d.get("spare") is not True}


def attach_clients(table: dict) -> dict[str, int]:
    """Job id → pid of a `claude attach <job>` process: the tab that shows the job."""
    out = {}
    paths = agent_process.configured_paths(agents.CLAUDE)
    for pid, row in table.items():
        if len(row) > 2 and (job := attach_job(row[2], paths)):
            out.setdefault(job, pid)
    return out


def live_job(conn: sqlite3.Connection | None, session_id: str, sessions_dir: str | None = None,
             table: dict | None = None) -> dict | None:
    """The running job a session goes on in, or None: {job_id, session_id, cwd}."""
    files = claude_live._read_files(sessions_dir or claude_live.session_directory())
    wanted = {str(d.get("parkedJobId")) for d in files
              if str(d["sessionId"]) == session_id and d.get("parkedJobId")}
    sessions = {session_id}
    if conn is not None:
        row = conn.execute("SELECT continued_in FROM sessions WHERE session_id=?", (session_id,)).fetchone()
        if row and row["continued_in"]:
            sessions.add(row["continued_in"])
    # A process inventory is costly on a busy Mac. Check liveness only for a possible match.
    if not any(d.get("jobId") and (str(d["jobId"]) in wanted or str(d["sessionId"]) in sessions)
               for d in files):
        return None
    jobs = running_jobs(files, live_processes.process_table() if table is None else table)
    for job, d in sorted(jobs.items()):
        if job in wanted or str(d["sessionId"]) in sessions:
            return {"job_id": job, "session_id": str(d["sessionId"]), "cwd": d.get("cwd")}
    return None


def attach_launch(cwd, job_id):
    from .launch_argv import Launch

    if cwd and JOB_ID_RE.fullmatch(job_id or ""):
        return Launch(agents.CLAUDE, "attach", cwd, jobId=job_id)
    return None
