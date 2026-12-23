"""Registered live sources and shared process/card coordination."""
from __future__ import annotations

import logging
import sqlite3
import subprocess
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from functools import cached_property

from . import agents, forks, live_processes
from .cards import Poll, as_datetime, make_card

# Six five-second page polls allow a brief observation gap without keeping abandoned cards around.
STALE_SECONDS = 30


def pending_card(agent: str, pid: int, table: dict, cwd: str) -> dict | None:
    """An interactive process that hasn't written a conversation yet."""
    from .relocate import host_app

    lstart = table[pid][1]
    started = live_processes.process_start_iso(lstart)
    if not started:
        return None
    return make_card(agent, f"pending-{agent}-{pid}-" + "-".join(lstart.split()), **{
        "pending": True,
        "pid": pid,
        "ancestors": live_processes.ancestors(pid, table),
        "host_app": host_app(pid, table),
        "status": "idle",
        "activity": "idle",
        "cwd": cwd,
        "started_at": started,
        "process_started_at": started,
        "last_message_at": None,
    })


def live_transcript(conn: sqlite3.Connection, session_id: str, projects_root: str | None = None,
                    sessions_dir: str | None = None, table: dict | None = None, *,
                    agent: str | None = None) -> str | None:
    """The transcript a card reads: a parked session's job when it has the newer messages."""
    kind = agents.resolve_session(conn, session_id, agent, unindexed=True)
    lookup = agents.operation(kind, "live_transcript")
    return lookup(conn, session_id, projects_root, sessions_dir, table,
                  indexed=agents.session_agent(conn, session_id) is not None)


RECENT_HOURS = 8
RECENT_LIMIT = 8


def recently_closed(conn: sqlite3.Connection, live_ids: set[str], now: datetime | None = None,
                    hours: int = RECENT_HOURS, limit: int = RECENT_LIMIT,
                    agents: list[str] | None = None) -> list[dict]:
    """Interactive sessions with work in the last few hours whose process has already exited.

    The "Active" card disappears with the process; from here one button returns to the session
    without searching for it.
    """
    now = now or datetime.now(timezone.utc)
    cutoff = (now - timedelta(hours=hours)).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    from .agents import all as all_agents, get

    picked = [kind for kind in (agents or all_agents()) if get(kind).get("closedCatalog", True)]
    if not picked:
        return []
    kinds = ",".join("?" * len(picked))
    # A parked conversation is one entry: its job while the parent's card is live, then the job
    # (resuming it opens the whole conversation), not the parent it was handed over from.
    rows = conn.execute(
        f"""SELECT s.session_id, s.agent, COALESCE(u.title, s.title) AS title,
                  COALESCE(u.title, '') <> '' AS renamed, s.last_activity_at,
                  s.human_turns, s.cost_usd, s.cwd_last, s.continued_from,
                  (SELECT c.summary FROM classification c WHERE c.session_id = s.session_id) AS summary
             FROM sessions s LEFT JOIN user_overrides u ON u.session_id = s.session_id
            WHERE s.session_kind = 'interactive' AND s.last_activity_at >= ? AND s.agent IN ({kinds})
              AND NOT EXISTS (SELECT 1 FROM sessions j WHERE j.session_id = s.continued_in)
            ORDER BY s.last_activity_at DESC LIMIT ?""",
        (cutoff, *picked, limit + len(live_ids))).fetchall()
    out = [dict(r) for r in rows
           if r["session_id"] not in live_ids and r["continued_from"] not in live_ids]
    nums = forks.numbers(conn) if out else {}
    for r in out:
        del r["continued_from"]
        r["title"] = forks.shown(r, nums)
        del r["renamed"]
    return out[:limit]



@dataclass
class LiveContext:
    table: dict | None = None
    run: object = None
    roots: dict = field(default_factory=dict)

    def root(self, kind):
        return self.roots.get(kind) or agents.adapter(kind).source_root()

    @cached_property
    def processes(self):
        return live_processes.process_table() if self.table is None else self.table


class LiveCards(list):
    """Snapshot shared by page and plugin, with per-source completeness and catch-up state."""

    def __init__(self):
        super().__init__()
        self.health = {}
        self.catalog_requested = set()
        self.observed = {}
        self.service_available = {}
        self.processes = None      # the process table this snapshot was made from


_poll_errors = set()


def log_poll_error(kind, error):
    key = kind, type(error)
    if key not in _poll_errors:
        _poll_errors.add(key)
        logging.getLogger(__name__).warning("%s Active failed (%s)", agents.label(kind), type(error).__name__)


def _process_identity(context, pid):
    if pid is not None:
        try:
            row = context.processes.get(pid)
        except (OSError, subprocess.SubprocessError):
            return None
        if row and row[1] and not (len(row) > 2 and row[2].strip() == "<defunct>"):
            return pid, row[1]
    return None


def _retain_cards(snapshot, previous, context, kind, poll, now):
    observed = getattr(previous, "observed", {})
    for card in previous or ():
        if card["agent"] != kind:
            continue
        sid, pid = card["session_id"], card.get("pid")
        when, identity = observed.get((kind, sid), (0, None))
        if identity is None or now - when >= STALE_SECONDS:
            continue
        if agents.capabilities(kind)["liveSource"] == "service" and (poll.tabs or {}).get(sid) != pid:
            continue
        if identity == _process_identity(context, pid):
            snapshot.append({**card, "stale": True, "eligibility": {}})
            snapshot.observed[kind, sid] = when, identity


def list_active(conn: sqlite3.Connection, *, table=None, run=None, roots=None,
                previous=None, on_catalog_ready=None) -> LiveCards:
    context = LiveContext(table, run, roots or {})
    snapshot = LiveCards()
    now = time.monotonic()
    for kind in agents.all():
        if not agents.supports(kind, "list_live"):
            continue
        try:
            poll = agents.operation(kind, "list_live")(conn, context)
        except Exception as exc:
            log_poll_error(kind, exc)
            poll = Poll([], healthy=False)
        snapshot.health[kind] = poll.healthy
        if poll.service_available is not None:
            snapshot.service_available[kind] = poll.service_available
        if poll.healthy:
            caps = agents.capabilities(kind)
            for card in poll.cards:
                snapshot.append({**card, "eligibility": {
                    "reply": caps["terminalReply"], "answer": caps["terminalAnswer"],
                    "stop": caps["terminalStop"], "move": caps["move"],
                    "commands": not card.get("pending") and bool(caps["commands"]),
                    "terminal": bool(caps["liveSource"]), "plan": caps["plan"],
                    **card.get("eligibility", {}),
                }})
                snapshot.observed[kind, card["session_id"]] = now, _process_identity(context, card.get("pid"))
        else:
            _retain_cards(snapshot, previous, context, kind, poll, now)
    snapshot.processes = vars(context).get("processes")
    snapshot.sort(key=lambda card: as_datetime(card["last_message_at"]), reverse=True)
    ready = {(card["agent"], card["session_id"]) for card in snapshot
             if card.get("catalog_pending") and not card.get("stale")}
    requested = getattr(previous, "catalog_requested", set())
    snapshot.catalog_requested = ready | {key for key in requested if not snapshot.health.get(key[0])}
    if on_catalog_ready and ready - requested:
        try:
            on_catalog_ready()
        except Exception as exc:
            logging.getLogger(__name__).warning("Active catalog catch-up: %s", exc)
    return snapshot


def background_jobs(conn, *, kinds=None, **options):
    return [job for kind in (agents.all() if kinds is None else kinds) if agents.supports(kind, "background_jobs")
            for job in agents.operation(kind, "background_jobs")(conn, **options)]
