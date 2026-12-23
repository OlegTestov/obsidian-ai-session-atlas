"""Slow page reads, for development: `"debug": true` in config.json turns it on, no restart needed.

One line per slow GET in `slow-requests.jsonl`: time, route, agent kind, status and
durations. Never an address parameter, a session id or any text from a session.
"""
from __future__ import annotations

import json
import os
import re
import sys
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlparse

from . import agents, config
from .db import atlas_home

SLOW_SECONDS = 2.0
MAX_BYTES = 1_000_000
MAX_FRAMES = 12
_WORD = re.compile(r"[a-z][a-z_-]{0,24}")
_lock = threading.Lock()
_running = 0


def path() -> str:
    return os.path.join(atlas_home(), "slow-requests.jsonl")


def _route(raw: str) -> str:
    return "/".join(part if not part or _WORD.fullmatch(part) else ":id" for part in raw.split("/")[:6])


def _millis(value) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if 0 < number < 1e14 else None


def _where(thread_id: int) -> list[str]:
    """Function names of a request that still runs, innermost first. No arguments or values."""
    frame, out = sys._current_frames().get(thread_id), []
    while frame is not None and len(out) < MAX_FRAMES:
        code = frame.f_code
        out.append(f"{os.path.basename(code.co_filename)}:{frame.f_lineno} {code.co_name}")
        frame = frame.f_back
    return out


def _write(row: dict) -> None:
    target = path()
    with _lock:
        try:
            if os.path.exists(target) and os.path.getsize(target) > MAX_BYTES:
                os.replace(target, target + ".1")
            fd = os.open(target, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
            with os.fdopen(fd, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(row) + "\n")
        except OSError:
            pass                          # the log must never break a response


@contextmanager
def watch(handler):
    """Times one GET. `X-Atlas-Sent` (page clock, ms) shows how long it waited before the server
    took it."""
    global _running
    url = urlparse(handler.path)
    if config.get("debug") is not True or not url.path.startswith("/api/"):
        yield
        return
    started, arrived = time.monotonic(), time.time()
    seen: dict = {}
    me = threading.get_ident()
    timer = threading.Timer(SLOW_SECONDS, lambda: seen.update(where=_where(me)))
    timer.daemon = True
    with _lock:
        _running += 1
        running = _running
    timer.start()
    try:
        yield
    finally:
        timer.cancel()
        with _lock:
            _running -= 1
        took = time.monotonic() - started
        sent = _millis(handler.headers.get("X-Atlas-Sent"))
        waited = max(0.0, arrived - sent / 1000) if sent else 0.0
        if took + waited >= SLOW_SECONDS:
            kind = (parse_qs(url.query).get("kind") or [None])[0]
            _write({"ts": datetime.fromtimestamp(arrived, timezone.utc).isoformat(timespec="milliseconds"),
                    "route": _route(url.path), "kind": kind if kind in agents.all() else None,
                    "status": getattr(handler, "answered", None), "ms": round(took * 1000),
                    "waited_ms": round(waited * 1000), "running": running, **seen})
