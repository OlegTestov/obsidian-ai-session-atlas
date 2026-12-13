"""Find the last real prompt without decoding the intervening transcript."""
from __future__ import annotations

import json
import os
import re
from collections import OrderedDict
from threading import Lock
from typing import NamedTuple

from . import agents, claude_tail, codex_feed, codex_parse

BLOCK = 1024 * 1024
CODEX_MARKS = (b'"user_message"', b'"UserMessage"')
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
_codex_tasks = OrderedDict()
_goals = OrderedDict()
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
    return agents.operation(agent, "seek_prompt")(fh, end)


def claude_prompt(fh, end):
    found = _last_record(fh, 0, end, (b'"user"',), _claude_record, skip=_tool_only)
    return Prompt(*found) if found else None


def codex_prompt(fh, end):
    if (first := _codex_task_prompt(fh, end)) and (prompt := _read_prompt(fh, first, codex_feed.prompt_record)):
        return prompt
    found = _codex_record_prompt(fh, end)
    # The rollout can end at task_complete, past the last steer.
    first = _codex_task_prompt(fh, found.start) if found else None
    if first and (prompt := _read_prompt(fh, first, codex_feed.prompt_record)):
        return prompt
    return found


def _codex_record_prompt(fh, end):
    found = _last_record(fh, 0, end, CODEX_MARKS, codex_feed.prompt_record)
    return Prompt(*found) if found else None


def _cached(cache, key):
    with _join_lock:
        value = cache.get(key)
        if value is not None:
            cache.move_to_end(key)
        return value


def _remember(cache, key, value):
    with _join_lock:
        cache[key] = value
        cache.move_to_end(key)
        if len(cache) > _SNAPSHOTS:
            cache.popitem(last=False)


def _snapshot(fh, end, old_stamp, check):
    st = os.fstat(fh.fileno())
    stamp = st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns
    if stamp == old_stamp:
        return stamp, check, True
    start = max(0, end - _SNAPSHOT_CHECK)
    prefix_end = os.pread(fh.fileno(), end - start, start)
    # An append keeps the frozen cursor valid. A replacement or same-size rewrite can change it.
    valid = (old_stamp is not None and stamp[:2] == old_stamp[:2]
             and st.st_size > old_stamp[2] and check == prefix_end)
    return stamp, prefix_end, valid


def _first_codex_prompt(fh, start, end):
    fh.seek(start)
    while fh.tell() < end:
        offset = fh.tell()
        raw = fh.readline(end - offset)
        if not raw.endswith(b"\n"):
            break
        if any(mark in raw for mark in CODEX_MARKS):
            try:
                rec = json.loads(raw)
            except ValueError:
                continue
            if isinstance(rec, dict) and codex_feed.prompt_record(rec):
                return Prompt(offset, fh.tell(), None)
    return None


def _late_codex_prompt(fh, boundary_start):
    candidates = []
    for start, end, match in _matching_records(fh, 0, boundary_start, codex_feed.START_CONTEXT_MARKS,
                                               codex_feed.before_task_start):
        if match is True:
            break
        candidates.append((start, end, match))
    waiting = {}
    first = None
    for start, end, (channel, text) in reversed(candidates):
        if codex_parse._first_copy(waiting, channel, text):
            first = Prompt(start, end, None)
    return first


def _codex_task_prompt(fh, end):
    """Keep the offsets of the active task and its first prompt across tail windows and appends."""
    if end and os.pread(fh.fileno(), 1, end - 1) != b"\n":
        end = _line_start(fh, end)
    key = fh.name
    old_stamp, check, scanned, boundary, first = _cached(_codex_tasks, key) or (None, None, 0, None, None)
    stamp, _, valid = _snapshot(fh, scanned, old_stamp, check)
    if valid and (boundary is None or end >= boundary[1]) and end <= scanned:
        return first if first is not None and first.end <= end else None
    resume = scanned if valid and end > scanned else 0
    latest = _last_record(fh, resume, end, codex_feed.TASK_MARKS, codex_feed.task_boundary)
    if latest is not None or not resume:
        boundary, first = latest, None
        if boundary and boundary[2] == "start":
            first = _late_codex_prompt(fh, boundary[0])
    if first is None and boundary and boundary[2] == "start":
        first = _first_codex_prompt(fh, max(resume, boundary[1]), end)
    check_start = max(0, end - _SNAPSHOT_CHECK)
    check = os.pread(fh.fileno(), end - check_start, check_start)
    _remember(_codex_tasks, key, (stamp, check, end, boundary, first))
    return first


def inside_codex_task(fh, end):
    return _codex_task_prompt(fh, end) is not None


def _tool_only(raw: bytes) -> bool:
    # A mixed message can still contain text or images, including escaped JSON keys.
    return (bool(_TOOL_RESULT.search(raw, 0, 2048)) and raw.count(b'"message"') == 1
            and not _PROMPT_MARKS.search(raw)
            and not (b"\\" in raw and b"\\u" in raw))


def _join(fh, size, agent, first_window, max_window, with_events=False):
    operation = "seek_event_prompt" if with_events and agents.supports(agent, "seek_event_prompt") else "seek_prompt"
    prompt = agents.operation(agent, operation)(fh, size)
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


def _read_prompt(fh, prompt, decode):
    length = prompt.end - prompt.start
    raw = os.pread(fh.fileno(), length, prompt.start)
    if len(raw) != length or not raw.endswith(b"\n"):
        return None
    try:
        rec = json.loads(raw)
    except ValueError:
        return None
    record = decode(rec) if isinstance(rec, dict) else None
    return prompt._replace(record=record) if record is not None else None


def flat_join(path, size, agent, first_window, max_window, *, with_record=True, with_events=False):
    """Find the prompt page's end and whether it reaches the live tail."""
    with open(path, "rb") as fh:
        key = path, size, agent, first_window, max_window, with_events
        cached = _cached(_joins, key)
        old_stamp, check, cached_result = cached or (None, None, None)
        stamp, prefix_end, valid = _snapshot(fh, size, old_stamp, check)
        result = None
        if valid:
            prompt, join, gap = cached_result
            if prompt is not None and prompt.record is None and with_record:
                prompt = _read_prompt(fh, prompt, agents.operation(agent, "decode_prompt"))
                if prompt is not None:
                    result = prompt, join, gap
            else:
                result = cached_result
            if result is not None and stamp == old_stamp:
                return result
        if result is None:
            result = _join(fh, size, agent, first_window, max_window, with_events)
        prompt, join, gap = result
        # A poll needs only the offsets. Previous reads the large record on demand.
        if prompt is not None and prompt.end - prompt.start > _MAX_CACHED_PROMPT:
            prompt = prompt._replace(record=None)
        _remember(_joins, key, (stamp, prefix_end, (prompt, join, gap)))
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
    key = fh.name, start, end
    old_stamp, check, found = _cached(_goals, key) or (None, None, False)
    stamp, prefix_end, valid = _snapshot(fh, end, old_stamp, check)
    if not valid:
        found = _last_record(fh, start, end, codex_feed.GOAL_MARKS, codex_feed.is_goal_item) is not None
    if stamp != old_stamp:
        _remember(_goals, key, (stamp, prefix_end, found))
    return found


def _last_record(fh, begin, end, marks, matches, *, skip=None):
    return next(_matching_records(fh, begin, end, marks, matches, skip=skip), None)


def _matching_records(fh, begin, end, marks, matches, *, skip=None):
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
                    yield line_start, fh.tell(), match
            limit = max(0, line_start - start)
            stop = line_start
        stop = min(stop, start)


def _claude_record(rec: dict) -> dict | None:
    if rec.get("type") != "user" or not claude_tail.is_message(rec):
        return None
    content = rec["message"]["content"]
    if isinstance(content, list):
        content = [block if block["type"] == "text" else {"type": "image"}
                   for block in content if isinstance(block, dict) and block.get("type") in ("text", "image")]
    return {"type": "user", "uuid": rec.get("uuid"), "timestamp": rec["timestamp"], "message": {"content": content}}
