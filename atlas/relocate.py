"""Moves a session from iTerm/VS Code into an Obsidian tab.

`--resume` next to a live process would give two processes over one transcript. So the
process is stopped first: on SIGTERM Claude Code exits cleanly, as with Ctrl+C, and the
transcript stays intact; only then is the session reopened in Obsidian. A Codex thread is checked
by the rollout its process holds open and reopened with `codex resume <id>`.
"""
from __future__ import annotations

import os
import re
import signal
import time

from . import agents, live_processes
from .messages import msg

EXIT_WAIT_SECONDS = 8.0
_APP = re.compile(r"/([^/]+)\.app/")


def _command(table: dict, pid: int) -> str:
    entry = table.get(pid) or ()
    return entry[2] if len(entry) > 2 else ""


def host_app(pid: int, table: dict) -> str | None:
    """The app the session runs in: the topmost `.app` in the parent chain.

    Closer ones can be helpers: the Terminal plugin's PTY proxy runs in Python.app.
    """
    found = None
    for ancestor in live_processes.ancestors(pid, table):
        m = _APP.search(_command(table, ancestor))
        if m:
            found = m.group(1)
    return found


class RelocateError(ValueError):
    """The message is shown to the user as is."""


def _gone(pid: int, proc_start: str | None, table_fn) -> bool:
    """Exited: missing from the table or a zombie (`<defunct>`: the parent has not reaped it yet)."""
    table = table_fn()
    return not live_processes._alive(pid, proc_start, table) \
        or _command(table, pid).strip() == "<defunct>"


def stop_for_move(session_id: str, pid, *, table_fn=None,
                  wait: float = EXIT_WAIT_SECONDS, sleep=time.sleep, run=None,
                  agent: str, roots=None) -> dict:
    """Checks that the PID is this exact live session outside Obsidian, then stops it."""
    service_only = not agents.supports(agent, "stop_for_move") and agents.capabilities(agent)["liveSource"] == "service"
    owner = None if service_only else agents.operation(agent, "stop_for_move")
    if not agents.valid_id(agent, session_id):
        raise RelocateError(msg("session_id.invalid"))
    table_fn = table_fn or live_processes.process_table
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 1:
        raise RelocateError(msg("relocate.bad_pid"))
    table = table_fn()
    if owner is None:
        raise RelocateError(msg("relocate.foreign_pid" if pid in table else "relocate.ended"))
    app = host_app(pid, table)
    from .active import LiveContext

    context = LiveContext(table, run, roots or {})
    start, extra = owner(session_id, pid, context, app=app)
    if app == "Obsidian":
        raise RelocateError(msg("relocate.in_obsidian"))
    os.kill(pid, signal.SIGTERM)
    waited = 0.0
    while waited < wait:
        sleep(0.25)
        waited += 0.25
        if _gone(pid, start, table_fn):
            return dict(extra, stopped=True, host_app=app, waited=round(waited, 2))
    raise RelocateError(msg("relocate.not_stopped", app=app or msg("relocate.terminal")))
