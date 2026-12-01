"""Claude's pending input and the human prompts delivered from that queue.

Claude Code writes the queue as `queue-operation` records: `enqueue` with text, `dequeue` when
the first one is taken, `remove` when one is dropped (often a background task notice), `popAll`
when all are taken. Tool notifications go through the same queue; they are counted but not returned.
"""
from __future__ import annotations

import json
import os
import re
from datetime import datetime

MARK = re.compile(rb'"(?:queue-operation|queued_command)"')
TAIL_BYTES = 2 * 1024 * 1024
TEXT_CHARS = 400
ENQUEUE_DELAY_SECONDS = 3
# Not your messages: background task and subagent notifications.
SYSTEM_PREFIXES = ("<task-notification>", "<teammate-message", "<agent-message",
                   "Another Claude session sent")

_cache: dict[str, tuple] = {}      # path -> (inode, size, queue)


def delivered_prompt(rec: dict) -> dict | None:
    """Project a delivered human prompt onto the user-message format."""
    if rec.get("type") != "attachment" or rec.get("isSidechain") or rec.get("isMeta"):
        return None
    item = rec.get("attachment")
    if not isinstance(item, dict) or item.get("type") != "queued_command":
        return None
    origin = item.get("origin")
    if (item.get("commandMode") != "prompt" or item.get("humanTurn") is not True
            or not isinstance(origin, dict) or origin.get("kind") != "human"):
        return None
    at = item.get("timestamp")
    if not isinstance(at, str) or not at:
        return None
    content = item.get("prompt")
    if isinstance(content, list):
        content = [
            {"type": "text", "text": b["text"]} if b["type"] == "text" else {"type": "image"}
            for b in content if isinstance(b, dict) and (b.get("type") == "image"
                or (b.get("type") == "text" and isinstance(b.get("text"), str) and b["text"].strip()))
        ]
    if not ((isinstance(content, str) and content.strip()) or (isinstance(content, list) and content)):
        return None
    return {"type": "user", "mid_turn": True, "uuid": rec.get("uuid"), "timestamp": at,
            "message": {"content": content}}


def prompt_text(content) -> str:
    return (content if isinstance(content, str)
            else " ".join(block["text"] for block in content if block["type"] == "text")).strip()


def _records(blob: bytes):
    pos = 0
    while match := MARK.search(blob, pos):
        start = blob.rfind(b"\n", 0, match.start()) + 1
        end = blob.find(b"\n", match.end())
        if end < 0:
            break
        try:
            rec = json.loads(blob[start:end])
        except ValueError:
            rec = None
        if isinstance(rec, dict):
            yield rec
        pos = end + 1


def replay(records) -> list[dict]:
    """Queue after all operations, in order. [{text, at}], your messages only."""
    queue: list[dict] = []
    typed: dict[str, list[float]] = {}
    for rec in records:
        if rec.get("type") == "attachment":
            delivered = delivered_prompt(rec)
            if delivered:
                text = prompt_text(delivered["message"]["content"])
                at = _time(delivered["timestamp"])
                if text and at is not None:
                    typed.setdefault(text, []).append(at)
            continue
        if rec.get("type") != "queue-operation":
            continue
        op, content = rec.get("operation"), rec.get("content")
        if op == "enqueue":
            text = content if isinstance(content, str) else ""
            at = rec.get("timestamp")
            item = {"text": text, "at": at}
            waiting = typed.get(text.strip())
            if waiting and (now := _time(at)) is not None:
                waiting[:] = [stamp for stamp in waiting if stamp >= now - ENQUEUE_DELAY_SECONDS]
                matches = [(stamp, i) for i, stamp in enumerate(waiting) if stamp <= now]
                if matches:
                    waiting.pop(max(matches)[1])
                    # The attachment already shows this input. Leave its enqueue in the FIFO for remove.
                    item["delivered"] = True
            queue.append(item)
        elif op == "dequeue":
            if queue:
                queue.pop(0)
        elif op == "remove":
            same = [i for i, q in enumerate(queue) if content and q["text"] == content]
            if same:
                queue.pop(same[0])
            elif queue and not content:
                queue.pop(0)
        elif op == "popAll":
            queue.clear()
            typed.clear()
    return [{"text": q["text"][:TEXT_CHARS], "at": q["at"]} for q in queue
            if not q.get("delivered") and q["text"].strip() and not q["text"].startswith(SYSTEM_PREFIXES)]


def _time(value):
    if not isinstance(value, str):
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except (ValueError, OverflowError, OSError):
        return None


def queued_messages(path: str | None) -> list[dict]:
    if not path:
        return []
    try:
        st = os.stat(path)
    except OSError:
        return []
    cached = _cache.get(path)
    if cached and cached[:2] == (st.st_ino, st.st_size):
        return cached[2]
    try:
        with open(path, "rb") as fh:
            fh.seek(max(0, st.st_size - TAIL_BYTES))
            blob = fh.read()
    except OSError:
        return []
    queue = replay(_records(blob))
    _cache[path] = (st.st_ino, st.st_size, queue)
    return queue
