"""Find the last real prompt without decoding the intervening transcript."""
from __future__ import annotations

import json
import os
import re
from collections import OrderedDict
from threading import Lock
from typing import NamedTuple

from . import active, agents, codex_feed

BLOCK = 1024 * 1024
MARKS = {agents.CODEX: (b'"user_message"', b'"UserMessage"'), agents.CLAUDE: (b'"user"',)}
_TOOL_RESULT = re.compile(
    rb'"message"\s*:\s*\{\s*(?:"role"\s*:\s*"user"\s*,\s*)?'
    rb'"content"\s*:\s*\[\s*\{\s*'
    rb'(?:"tool_use_id"\s*:\s*"(?:[^"\\]|\\.)*"\s*,\s*)?'
    rb'"type"\s*:\s*"tool_result"'
)
_PROMPT_MARKS = re.compile(rb'"(?:text|image)"')
_SNAPSHOTS = 32
_MAX_CACHED_PROMPT = 256 * 1024
_SNAPSHOT_CHECK = 4096
_joins = OrderedDict()
_join_lock = Lock()


class Prompt(NamedTuple):
    start: int
    end: int
    record: dict | None


def _line_start(fh, pos):
    while pos:
        start = max(0, pos - BLOCK)
        fh.seek(start)
        nl = fh.read(pos - start).rfind(b"\n")
        if nl >= 0:
            return start + nl + 1
        pos = start
    return 0


def last_prompt(fh, end: int, agent: str) -> int | None:
    prompt = find_prompt(fh, end, agent)
    return prompt.end if prompt else None


def find_prompt(fh, end: int, agent: str) -> Prompt | None:
    """Locate a complete prompt and retain only the text and image count."""
    found = _last_record(fh, 0, end, MARKS[agent], lambda rec: _prompt_record(rec, agent),
                         skip=_tool_only if agent == agents.CLAUDE else None)
    return Prompt(*found) if found else None


def _tool_only(raw: bytes) -> bool:
    # A mixed message can still contain text or images, including escaped JSON keys.
    return (bool(_TOOL_RESULT.search(raw, 0, 2048)) and raw.count(b'"message"') == 1
            and not _PROMPT_MARKS.search(raw)
            and not (b"\\" in raw and b"\\u" in raw))


def _join(fh, size, agent, first_window, max_window):
    prompt = find_prompt(fh, size, agent)
    if prompt is None:
        return None, 0, False
    tail_start = max(prompt.end, size - max_window)
    nearby = prompt.end + first_window
    if tail_start <= nearby:
        # Give Previous the full line that the recent window would cut.
        join = next_line(fh, tail_start, min(size, prompt.end + max_window))
        if join is not None:
            return prompt, join, False
    return prompt, min(size, nearby), True


def _read_join(fh, result, agent, with_record):
    prompt, join, gap = result
    if prompt is None or prompt.record is not None or not with_record:
        return result
    length = prompt.end - prompt.start
    raw = os.pread(fh.fileno(), length, prompt.start)
    if len(raw) != length or not raw.endswith(b"\n"):
        return None
    try:
        rec = json.loads(raw)
    except ValueError:
        return None
    record = _prompt_record(rec, agent) if isinstance(rec, dict) else None
    return (prompt._replace(record=record), join, gap) if record is not None else None


def flat_join(path, size, agent, first_window, max_window, *, with_record=True):
    """Find the prompt page's end and whether it reaches the live tail."""
    with open(path, "rb") as fh:
        if agent != agents.CLAUDE:
            return _join(fh, size, agent, first_window, max_window)
        key = path, size, first_window, max_window
        st = os.fstat(fh.fileno())
        stamp = st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns
        with _join_lock:
            cached = _joins.get(key)
            if cached is not None:
                _joins.move_to_end(key)
        old_stamp, check, cached_result = cached or (None, None, None)
        start = max(0, size - _SNAPSHOT_CHECK)
        prefix_end = check if stamp == old_stamp else os.pread(fh.fileno(), size - start, start)
        # An append keeps the frozen cursor valid. A replacement or same-size rewrite can change it.
        result = None
        if stamp == old_stamp or (old_stamp is not None and stamp[:2] == old_stamp[:2]
                                  and st.st_size > old_stamp[2] and check == prefix_end):
            result = _read_join(fh, cached_result, agent, with_record)
            if result is not None and stamp == old_stamp:
                return result
        if result is None:
            result = _join(fh, size, agent, first_window, max_window)
        prompt, join, gap = result
        # A poll needs only the offsets. Previous reads the large record on demand.
        if prompt is not None and prompt.end - prompt.start > _MAX_CACHED_PROMPT:
            prompt = prompt._replace(record=None)
        with _join_lock:
            _joins[key] = stamp, prefix_end, (prompt, join, gap)
            _joins.move_to_end(key)
            if len(_joins) > _SNAPSHOTS:
                _joins.popitem(last=False)
        return result


def next_line(fh, start: int, end: int) -> int | None:
    """First line boundary at or after start, within the supplied read budget."""
    if start == 0:
        return 0
    fh.seek(start - 1)
    if fh.read(1) == b"\n":
        return start
    while fh.tell() < end:
        if fh.readline(min(BLOCK, end - fh.tell())).endswith(b"\n"):
            return fh.tell()
    return None


def has_goal(fh, start: int, end: int) -> bool:
    """Look beyond the displayed tail for the goal context that started this work."""
    return _last_record(fh, start, end, codex_feed.GOAL_MARKS, codex_feed.is_goal_item) is not None


def _last_record(fh, begin, end, marks, matches, *, skip=None):
    # Keep the marker overlap between blocks and decode one candidate line at a time.
    overlap = max(map(len, marks)) - 1
    stop = end
    while stop > begin:
        start = max(begin, stop - BLOCK)
        fh.seek(start)
        chunk = fh.read(min(end, stop + overlap) - start)
        limit = len(chunk)
        while limit:
            # A marker can end in the overlap, but starts there are in the previous block.
            match = max(chunk.rfind(mark, 0, min(limit, stop - start + len(mark) - 1)) for mark in marks)
            if match < 0:
                break
            nl = chunk.rfind(b"\n", 0, match)
            line_start = start + nl + 1 if nl >= 0 else max(begin, _line_start(fh, start))
            fh.seek(line_start)
            raw = fh.readline(end - line_start)
            if raw.endswith(b"\n") and (skip is None or not skip(raw)):
                try:
                    rec = json.loads(raw)
                except ValueError:
                    rec = None
                match = matches(rec) if isinstance(rec, dict) else None
                if match:
                    return line_start, fh.tell(), match
            limit = max(0, line_start - start)
            stop = line_start
        stop = min(stop, start)
    return None


def _prompt_record(rec: dict, agent: str) -> dict | None:
    if agent == agents.CODEX:
        return codex_feed.prompt_record(rec)
    if rec.get("type") != "user" or not active.is_message(rec):
        return None
    content = rec["message"]["content"]
    if isinstance(content, list):
        content = [block if block["type"] == "text" else {"type": "image"}
                   for block in content if isinstance(block, dict) and block.get("type") in ("text", "image")]
    return {"type": "user", "uuid": rec.get("uuid"), "timestamp": rec["timestamp"], "message": {"content": content}}
