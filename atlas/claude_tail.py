"""Bounded transcript tails and message markers for live cards and the conversation feed."""
from __future__ import annotations

import json
import os
import re

from . import prompt_queue
from .cards import as_datetime as _as_datetime
from .parse import COMPACT_PREFIX

TAIL_BYTES = 256 * 1024

# Not conversation messages: written by the machinery around, not by a human or Claude's reply.
NOT_A_MESSAGE = ("Another Claude session sent a message", "<task-notification>",
                 "<teammate-message", COMPACT_PREFIX,
                 # Wrappers around commands: /goal output, hook notes, CLI warnings.
                 "<local-command-stdout>", "<local-command-stderr>", "<local-command-caveat>",
                 "A session-scoped Stop hook is now active", "Caveat: The messages below",
                 "[Request interrupted by user")
# Esc in the tab or "Stop" on the card: Claude Code writes this as a user record. Not a message, but
# after it your request no longer "awaits a reply": it is interrupted.
INTERRUPTED = "[Request interrupted by user"
_COMMAND_RE = re.compile(r"<command-name>\s*(/?[^<\s]+)\s*</command-name>")
_ARGS_RE = re.compile(r"<command-args>(.*?)</command-args>", re.S)
_PASTED_RE = re.compile(r"</?pasted_content[^>]*>")
TAIL_MAX = 8 * 1024 * 1024     # search stops here: a live session has a message closer to the end


def _text_of(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(b.get("text") or "" for b in content
                        if isinstance(b, dict) and b.get("type") == "text")
    return ""


def prompt_text(content) -> str:
    """Your message for the card: a slash command as you typed it, without service tags."""
    # Claude Code wraps pasted text in tags; show the text itself.
    text = _PASTED_RE.sub("", _text_of(content)).strip()
    m = _COMMAND_RE.search(text)
    if m:
        name = m.group(1) if m.group(1).startswith("/") else "/" + m.group(1)
        args = _ARGS_RE.search(text)
        return name + (" " + args.group(1).strip() if args and args.group(1).strip() else "")
    return text


def _images_in(content) -> int:
    if not isinstance(content, list):
        return 0
    return sum(1 for b in content if isinstance(b, dict) and b.get("type") == "image")


def is_message(rec: dict) -> bool:
    """A conversation message: your request or a text reply from Claude.

    Tool results, subagent notifications and compaction summaries are appended without you;
    counting them would make "last message" show "just now" for a session where nobody wrote.
    """
    kind = rec.get("type")
    if kind not in ("user", "assistant") or not isinstance(rec.get("timestamp"), str):
        return False
    if rec.get("isMeta") or rec.get("isSidechain"):
        return False
    content = (rec.get("message") or {}).get("content")
    text = _text_of(content).strip()
    if not text:
        return kind == "user" and bool(_images_in(content))
    return kind == "assistant" or not text.startswith(NOT_A_MESSAGE)




def _progress_of(rec: dict) -> str | None:
    if rec.get("type") != "assistant" or rec.get("isSidechain"):
        return None
    content = (rec.get("message") or {}).get("content")
    if not isinstance(content, list):
        return None
    notes = [b.get("thinking") or "" for b in content
             if isinstance(b, dict) and b.get("type") == "thinking"]
    text = " ".join(n.strip() for n in notes if n.strip())
    return text or None


def last_messages(path: str | None) -> dict:
    """Time of the last message and Claude's last text reply, read from the transcript tail.

    The index lags behind, so the file itself is read. Message: see `is_message`.
    """
    out = {"last_at": None, "reply": None, "reply_at": None, "progress": None,
           "progress_at": None, "prompt": None, "prompt_at": None, "prompt_images": 0,
           "interrupted_at": None}
    if not path:
        return out
    try:
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            window = TAIL_BYTES
            while True:
                fh.seek(max(0, size - window))
                for raw in reversed(fh.read().split(b"\n")):
                    try:
                        rec = json.loads(raw)
                    except ValueError:
                        continue      # first line of the window is cut; the last may be mid-write
                    if not isinstance(rec, dict):
                        continue
                    rec = prompt_queue.delivered_prompt(rec) or rec
                    # Opus 5.5 writes notes between tool calls as thinking blocks with text:
                    # for a working session this is "what it is doing now".
                    if out["progress"] is None:
                        note = _progress_of(rec)
                        if note:
                            out["progress"], out["progress_at"] = note, rec.get("timestamp")
                    if out["last_at"] is None and out["interrupted_at"] is None \
                            and rec.get("type") == "user" and _text_of(
                                (rec.get("message") or {}).get("content")).startswith(INTERRUPTED):
                        out["interrupted_at"] = rec.get("timestamp")
                    if not is_message(rec):
                        continue
                    if out["last_at"] is None or _as_datetime(rec["timestamp"]) > _as_datetime(out["last_at"]):
                        out["last_at"] = rec["timestamp"]
                    # Your message after Claude's last reply: Claude has not answered it yet.
                    if rec["type"] == "user" and out["prompt"] is None:
                        content = (rec.get("message") or {}).get("content")
                        out["prompt"] = prompt_text(content)
                        out["prompt_images"] = _images_in(content)
                    if out["prompt"] is not None:
                        # The attachment keeps its typing time in Conversation. The card clock
                        # is bounded by the utterances already visible before it.
                        out["prompt_at"] = out["last_at"]
                    if rec["type"] == "assistant":
                        out["reply"] = _text_of((rec.get("message") or {}).get("content")).strip()
                        out["reply_at"] = rec["timestamp"]
                        return out
                if window >= size or window >= TAIL_MAX:
                    return out
                window *= 4           # a tail made only of tool calls: look deeper
    except OSError:
        return out


def last_message_at(path: str | None) -> str | None:
    return last_messages(path)["last_at"]
