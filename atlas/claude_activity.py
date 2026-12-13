"""Background activity reported by Claude Code process and transcript evidence."""
from __future__ import annotations

import glob
import json
import os
import time
from datetime import datetime, timezone

from .cards import as_datetime
from .live_processes import AGENT_FRESH_SECONDS

# A Claude Code background command (Monitor, background Bash) is a child shell with an env snapshot.
# MCP servers are child processes too, but they run their own command.
SHELL_TASK_MARK = "/.claude/shell-snapshots/snapshot-"


def shell_tasks(pid: int, table: dict) -> int:
    return sum(1 for child, row in table.items()
               if row[0] == pid and len(row) > 2 and SHELL_TASK_MARK in row[2])


def live_subagents(*transcripts: str | None, now: float | None = None) -> int:
    """Subagents writing right now. A parked conversation's job links the subagents running at
    the hand-over to the parent's files, so one file is counted once."""
    now = now or time.time()
    fresh = set()
    for transcript in transcripts:
        if not transcript:
            continue
        folder = os.path.join(transcript[:-len(".jsonl")], "subagents")
        for path in glob.glob(os.path.join(glob.escape(folder), "*.jsonl")):
            try:
                if now - os.stat(path).st_mtime < AGENT_FRESH_SECONDS:
                    fresh.add(os.path.realpath(path))
            except OSError:
                continue
    return len(fresh)


# What wakes a session without you: /loop (ScheduleWakeup, CronCreate) and /goal.
_SCHEDULE_MARKS = (b'"ScheduleWakeup"', b'"CronCreate"', b'"CronDelete"', b'goal_status')
SCHEDULE_TAIL = 4 * 1024 * 1024


_schedule_cache: dict[str, tuple] = {}     # path → (inode, size, wakeup, cron, goal)


def _marked_lines(blob: bytes):
    """Only lines with markers, found by byte search without splitting the whole tail into lines."""
    starts = set()
    for mark in _SCHEDULE_MARKS:
        pos = blob.find(mark)
        while pos >= 0:
            starts.add(blob.rfind(b"\n", 0, pos) + 1)
            pos = blob.find(mark, pos + len(mark))
    for start in sorted(starts):
        end = blob.find(b"\n", start)
        yield blob[start:end if end >= 0 else len(blob)]


def schedule_state(path: str | None, now: float | None = None) -> dict:
    """The /loop wakeup, live cron jobs and the active /goal, read from the transcript tail."""
    out = {"wake_at": None, "crons": 0, "goal": None}
    if not path:
        return out
    try:
        st = os.stat(path)
    except OSError:
        return out
    cached = _schedule_cache.get(path)
    if cached and cached[:2] == (st.st_ino, st.st_size):
        wake, crons, goal = cached[2:]
    else:
        try:
            with open(path, "rb") as fh:
                fh.seek(max(0, st.st_size - SCHEDULE_TAIL))
                tail = fh.read()
        except OSError:
            return out
        wake, crons, goal = None, 0, None
        for raw in _marked_lines(tail):
            try:
                rec = json.loads(raw)
            except ValueError:
                continue
            attachment = rec.get("attachment")
            if isinstance(attachment, dict) and attachment.get("type") == "goal_status":
                goal = attachment.get("condition") if attachment.get("met") is False else None
                continue
            for block in ((rec.get("message") or {}).get("content") or []):
                if not isinstance(block, dict) or block.get("type") != "tool_use":
                    continue
                args = block.get("input") or {}
                if block.get("name") == "ScheduleWakeup":
                    at = as_datetime(rec.get("timestamp")).timestamp()
                    wake = None if args.get("stop") else at + float(args.get("delaySeconds") or 0)
                elif block.get("name") == "CronCreate":
                    crons += 1
                elif block.get("name") == "CronDelete":
                    crons = max(0, crons - 1)
        _schedule_cache[path] = (st.st_ino, st.st_size, wake, crons, goal)
    now = now or time.time()
    if wake and wake > now:
        out["wake_at"] = datetime.fromtimestamp(wake, tz=timezone.utc).isoformat()
    out["crons"], out["goal"] = crons, goal
    return out


