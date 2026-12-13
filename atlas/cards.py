"""Live card fields and the result of a registered source poll."""
from __future__ import annotations

import os
from dataclasses import dataclass
from datetime import datetime, timezone

# Catalog descriptions, timestamps and native state have the same keys across sources.
CATALOG = {"card_line": None, "last_prompt": None, "projects": (), "topic": None,
           "domains": (), "tickets": (), "sensitivity": None, "human_turns": None, "cost_usd": None}
BACKGROUND = {"shells": 0, "agents": 0, "wake_at": None, "crons": 0, "goal": None}
DEFAULTS = {
    **CATALOG, "pid": None, "ancestors": (), "host_app": None, "status": "idle", "activity": "idle",
    "background": None, "waiting_for": None, "job_session_id": None, "transcript_session_id": None,
    "cwd": None, "indexed": False, "started_at": None, "process_started_at": None, "status_at": None,
    "last_message_at": None, "cost_recorded_at": None, "cost_now": None, "cost_partial": False,
    "model": None, "context_tokens": None, "context_window": None, "reply_tail": "", "reply_len": 0,
    "reply_at": None, "prompt": None, "prompt_at": None, "prompt_images": 0, "interrupted_at": None,
    "queued": (), "tasks": None, "progress": None, "progress_at": None,
}
OPTIONAL = {"pending", "catalog_pending", "eligibility", "stale", "service", "waiting_evidence"}


class ServiceActionError(ValueError):
    def __init__(self, state, status, message):
        self.state, self.status = state, status
        super().__init__(message)


def make_card(agent, session_id, *, meta=None, title=None, **fields):
    if unknown := fields.keys() - DEFAULTS.keys() - OPTIONAL:
        raise ValueError(f"Unknown live card fields: {', '.join(sorted(unknown))}")
    card = {k: list(v) if isinstance(v, tuple) else v for k, v in DEFAULTS.items()}
    if meta:
        card.update({key: meta.get(key, card[key]) for key in CATALOG})
    card.update(agent=agent, session_id=session_id, title=title or session_id,
                transcript_session_id=session_id, background=dict(BACKGROUND))
    card.update(fields)
    return card


@dataclass
class Poll:
    """A healthy inventory records closure. A failed service poll can still verify its open tabs."""

    cards: list
    healthy: bool = True
    tabs: dict | None = None
    service_available: bool | None = None


def as_datetime(value):
    if value:
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
        except ValueError:
            pass
    return datetime.min.replace(tzinfo=timezone.utc)


def activity(status: str | None, background: dict) -> str:
    """busy: taking a turn; background: done, background work wakes it; waiting: a dialog."""
    if status in ("busy", "shell"):
        return "busy"
    if status == "waiting":
        return "waiting"
    if background["shells"] or background["agents"] or background["wake_at"] \
            or background["crons"]:
        return "background"
    return "idle"


def iso_ms(ms) -> str | None:
    # A broken session file (NaN, inf, a huge number) must not take the whole Active list down.
    if isinstance(ms, bool) or not isinstance(ms, (int, float)) or not 0 < ms < 4e12:
        return None
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat()


def catalog_transcript(conn, session_id, agent):
    row = conn.execute("SELECT source_path FROM sessions WHERE session_id=? AND agent=?",
                       (session_id, agent)).fetchone()
    if row and row["source_path"] and os.path.exists(row["source_path"]):
        return row["source_path"]
    return None


PREVIEW_CHARS = 1000         # how much of the last reply the card shows
FENCE = "```"


def markdown_tail(text: str, limit: int = PREVIEW_CHARS) -> str:
    """The reply tail for the card, cut so that its Markdown does not break.

    Cuts at a line start, not mid-word or inside `**bold**`; if the cut lands inside a
    code block, the block is reopened, otherwise the rest of the reply would render as code.
    """
    if len(text) <= limit:
        return text
    cut = len(text) - limit
    line = text.find("\n", cut)
    if 0 <= line < len(text) - 1:
        cut = line + 1
    head = text[:cut]
    fences = sum(1 for ln in head.splitlines() if ln.lstrip().startswith(FENCE))
    tail = text[cut:]
    return (FENCE + "\n" + tail) if fences % 2 else tail


