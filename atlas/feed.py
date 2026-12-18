"""Session turns for paged conversations and step views.

A turn starts with your message (see `claude_tail.is_message`). Tool calls collapse into short
lines: "edited 3 files", "commands: 2". The transcript tail is read with a growing window
until it holds enough turns; a prompt outside that window may have a continued turn in the tail.
"""
from __future__ import annotations

import hashlib
import json
import os
from collections import OrderedDict, deque

from . import (
    agents,
    cards,
    claude_tail,
    codex_feed,
    codex_parse,
    codex_rollouts,
    codex_zst,
    feed_seek,
    prompt_queue,
    steps,
)
from .messages import msg, plural as nplural

DEFAULT_TURNS = 8
MAX_TURNS = 20
FIRST_WINDOW = 512 * 1024
MAX_WINDOW = 16 * 1024 * 1024
PROMPT_CHARS = 2000
REPLY_CHARS = 4000
CONVERSATION_MESSAGES = 16
DETAIL_ITEMS = 6
CONTINUED_ID = "continued"

EDIT_TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit"}
SEARCH_TOOLS = {"Grep", "Glob"}
AGENT_TOOLS = {"Task", "Agent"}
WEB_TOOLS = {"WebFetch", "WebSearch"}


def plural(n: int, one: str, few: str, many: str) -> str:
    m10, m100 = n % 10, n % 100
    if m10 == 1 and m100 != 11:
        return one
    if 2 <= m10 <= 4 and not 12 <= m100 <= 14:
        return few
    return many


def _short(text: str, limit: int = 70) -> str:
    text = " ".join(str(text or "").split())
    return text if len(text) <= limit else text[:limit - 1] + "…"


def _tool_key(name: str, args: dict) -> tuple[str, str | None]:
    """Group and detail line for one call."""
    if name in EDIT_TOOLS:
        path = args.get("file_path") or args.get("notebook_path") or ""
        return "edit", os.path.basename(path) or None
    if name == "Bash":
        return "bash", _short(args.get("description") or args.get("command") or "")
    if name == "Read":
        return "read", os.path.basename(args.get("file_path") or "") or None
    if name in SEARCH_TOOLS:
        return "search", _short(args.get("pattern") or "", 40) or None
    if name in AGENT_TOOLS:
        return "agent", _short(args.get("description") or "")
    if name in WEB_TOOLS:
        return "web", _short(args.get("url") or args.get("query") or "", 60) or None
    if name.startswith("mcp__"):
        parts = name.split("__")
        server = parts[1] if len(parts) > 1 else "mcp"
        return "mcp:" + server, parts[-1]
    return "other:" + name, None


def summarize(calls: list[tuple[str, dict]]) -> list[dict]:
    """[(name, args)] -> [{kind, text, detail[]}] in order of each group's first appearance."""
    groups: OrderedDict[str, dict] = OrderedDict()
    for name, args in calls:
        key, detail = _tool_key(name, args if isinstance(args, dict) else {})
        g = groups.setdefault(key, {"n": 0, "detail": []})
        g["n"] += 1
        if detail and detail not in g["detail"]:
            g["detail"].append(detail)
    out = []
    for key, g in groups.items():
        n = g["n"]
        if key == "edit":
            files = len(g["detail"]) or n
            text = nplural("feed.edited", files)
        elif key == "bash":
            text = nplural("feed.commands", n)
        elif key == "read":
            files = len(g["detail"]) or n
            text = nplural("feed.read", files)
        elif key == "search":
            text = nplural("feed.searched", n)
        elif key == "agent":
            text = nplural("feed.agents", n)
        elif key == "web":
            text = msg("feed.web", n=n)
        elif key.startswith("mcp:"):
            text = f"{key[4:]}: {n}"
        else:
            text = f"{key.split(':', 1)[1]}: {n}"
        kind = key.split(":", 1)[0]
        out.append({"kind": kind, "text": text, "detail": g["detail"][:DETAIL_ITEMS]})
    return out


def _prompt(rec: dict):
    content = (rec.get("message") or {}).get("content")
    return claude_tail.prompt_text(content), claude_tail._images_in(content)


def _prompt_stamp(rec: dict, prompt: str) -> str:
    return f"{rec.get('timestamp') or ''}:{hashlib.sha1(prompt.encode('utf-8', 'replace')).hexdigest()[:8]}"


def _new_turn(rec: dict, full_text: bool) -> dict:
    prompt, images = _prompt(rec)
    # `id` is the key clients merge on, so it must not depend on the read window: the record's uuid, else
    # the time plus a short hash of the text (Codex records carry no uuid).
    stamp = _prompt_stamp(rec, prompt)
    return {"id": rec.get("uuid") or stamp, "prompt": prompt if full_text else prompt[:PROMPT_CHARS],
            "prompt_len": len(prompt),
            "prompt_at": rec.get("timestamp"), "images": images,
            "calls": [], "reply": None, "reply_at": None, "interrupted": False,
            "collector": steps.Collector()}


class Conversation:
    """Keep the newest utterances and the call ranges between them."""

    def __init__(self):
        self.messages = deque(maxlen=CONVERSATION_MESSAGES)
        self.total = self.calls_at = 0
        self.reply = None

    def add(self, entry, calls):
        message = (self.total, self.calls_at, calls, entry)
        self.messages.append(message)
        self.calls_at = calls
        self.total += 1
        return message

    def assistant(self, text, at, calls):
        self.reply = self.add({"kind": "assistant", "at": at, "text": cards.markdown_tail(text, REPLY_CHARS),
                               "text_len": len(text)}, calls)

    def user(self, rec, calls):
        text, images = _prompt(rec)
        self.add({"kind": "user", "id": rec.get("uuid") or _prompt_stamp(rec, text),
                  "at": rec.get("timestamp"), "text": text[:PROMPT_CHARS],
                  "text_len": len(text), "images": images}, calls)

    def finish(self, turn, calls):
        if not self.messages or (self.total == 1 and self.reply is not None and self.calls_at == len(calls)):
            return  # The existing prompt, steps and reply fields cover this turn.
        messages = list(self.messages)
        if self.reply is not None and not any(message is self.reply for message in messages):
            messages = [self.reply, *messages[1:]]
        timeline = []
        next_message = previous_end = 0
        for message in messages:
            number, start, end, entry = message
            if number > next_message:
                timeline.append({"kind": "omitted", "messages": number - next_message,
                                 "steps": start - previous_end})
            if start != end:
                timeline.append({"kind": "steps", "steps": summarize(calls[start:end])})
            timeline.append({"kind": "reply"} if message is self.reply else entry)
            next_message, previous_end = number + 1, end
        if self.calls_at < len(calls):
            timeline.append({"kind": "steps", "steps": summarize(calls[self.calls_at:])})
        turn["timeline"] = timeline


def build(records, with_events: bool = False, *, full_text: bool = False, continued: bool = False) -> list[dict]:
    """Turns in order, optionally including a prompt-less tail of earlier work."""
    turns: list[dict] = []
    for rec in records:
        delivered = prompt_queue.delivered_prompt(rec)
        rec = delivered or rec
        kind = rec.get("type")
        mid_turn = False
        if kind == "user" and claude_tail.is_message(rec):
            mid_turn = bool(rec.get("mid_turn"))
            if not mid_turn or (with_events and delivered is None):
                turns.append(_new_turn(rec, full_text))
                continue
        if not turns and continued and ((mid_turn and not with_events) or _agent_activity(rec)):
            turns.append({"id": CONTINUED_ID, "continued": True, "prompt": None, "prompt_len": 0,
                          "prompt_at": None, "started_at": rec.get("timestamp"), "images": 0,
                          "calls": [], "reply": None, "reply_at": None, "interrupted": False,
                          "collector": steps.Collector()})
        if not turns:
            continue
        turn = turns[-1]
        if not with_events:
            conversation = turn.get("conversation")
            if conversation is None:
                turn["conversation"] = conversation = Conversation()
            if mid_turn:
                conversation.user(rec, len(turn["calls"]))
        if kind == "goal_continuation" and turn.get("continued"):
            turn["goal"] = True
        content = (rec.get("message") or {}).get("content")
        if kind == "user" and claude_tail._text_of(content).startswith(claude_tail.INTERRUPTED):
            turn["interrupted"] = True
        if kind == "user" and isinstance(content, list) and not rec.get("isSidechain"):
            turn["collector"].result(rec, content)
        if kind != "assistant" or rec.get("isSidechain") or not isinstance(content, list):
            continue
        turn["collector"].assistant(rec, content)
        for block in content:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "tool_use":
                turn["calls"].append((block.get("name") or "?", block.get("input") or {}))
            elif block.get("type") == "text" and (block.get("text") or "").strip():
                turn["reply"] = block["text"].strip()
                turn["reply_at"] = rec.get("timestamp")
                if not with_events:
                    conversation.assistant(turn["reply"], turn["reply_at"], len(turn["calls"]))
    seen: dict = {}
    for turn in turns:
        # Only an identical time and text repeats an id; it would make since_id/before_id pick the first turn.
        n = seen[turn["id"]] = seen.get(turn["id"], 0) + 1
        if n > 1 and turn["id"]:
            turn["id"] = f"{turn['id']}#{n}"
        calls = turn.pop("calls")
        collector = turn.pop("collector")
        turn["steps"] = summarize(calls)
        reply = turn["reply"] or ""
        if with_events:
            turn["events"] = collector.finish(reply)
        elif conversation := turn.pop("conversation", None):
            conversation.finish(turn, calls)
        turn["reply_len"] = len(reply)
        if reply and not full_text:
            turn["reply"] = cards.markdown_tail(reply, REPLY_CHARS)
    return turns


def _agent_activity(rec: dict) -> bool:
    if rec.get("type") == "goal_continuation":
        return True
    if rec.get("type") != "assistant" or rec.get("isSidechain") or rec.get("isMeta"):
        return False
    content = (rec.get("message") or {}).get("content")
    return isinstance(content, list) and any(
        isinstance(block, dict) and block.get("type") in ("tool_use", "text", "thinking") for block in content
    )


def _window(path: str, size: int, window: int, agent: str, *,
            with_events=False, first_prompt=None) -> list[dict]:
    start = max(0, size - window)
    with open(path, "rb") as fh:
        if start:
            fh.seek(start - 1)
        cut = start and fh.read(1) != b"\n"
        lines = fh.read(size - start).split(b"\n")
        lines.pop()                        # leave an uncommitted final line for the next poll
        if cut and lines:
            start += len(lines[0]) + 1
            lines = lines[1:]
        if agents.supports(agent, "feed_records"):
            return agents.operation(agent, "feed_records")(fh, lines, start, with_events, first_prompt)
    out = []
    for raw in lines:
        try:
            rec = json.loads(raw)
        except ValueError:
            continue
        if isinstance(rec, dict):
            out.append(rec)
    return out


def _codex_history(lineage, stat, previous) -> dict:
    # A growing head keeps its identity. A new head or a different ancestor prefix changes it.
    parts = [(codex_parse.rollout_ids(part.path) or part.path, part.end) for part in lineage]
    identity = parts, stat.st_dev, stat.st_ino
    fingerprint = hashlib.blake2b(repr(identity).encode("utf-8", "surrogatepass"), digest_size=16).hexdigest()
    size = stat.st_size
    page = {"history": f"{fingerprint}.{size}"}
    old, _, old_size = (previous or "").partition(".")
    if (len(old) == len(fingerprint) and 0 < len(old_size) <= 20 and old_size.isascii() and old_size.isdecimal()
            and (old != fingerprint or int(old_size) > size)):
        page["history_changed"] = True
    return page


def _continued_offset(cursor: str | None) -> int | None:
    prefix, _, offset = (cursor or "").partition(":")
    if prefix == CONTINUED_ID and 0 < len(offset) <= 20 and offset.isascii() and offset.isdecimal():
        return int(offset)
    return None


def _flat_prompt_window(path, end, window, agent, prompt, with_events=False):
    if prompt.start >= max(0, end - window):
        return _window(path, end, window, agent, with_events=with_events), window >= end
    # A single prompt can exceed the byte cap. The seek has retained its text and image count.
    rest = _window(path, end, end - prompt.end, agent, with_events=with_events, first_prompt=prompt.record)
    records = [prompt.record, *rest]
    with open(path, "rb") as fh:
        whole = feed_seek.last_prompt(fh, prompt.start, agent) is None
    return records, whole


def _continued_turns(path, records, agent, snapshot, prompt, gap, with_events, full_text):
    tail = build(records, with_events, full_text=full_text, continued=True)
    if not tail or not tail[0].get("continued"):
        return []
    tail[0]["id"] = f"{CONTINUED_ID}:{snapshot}"
    if gap:
        tail[0]["gap_before"] = True
    if prompt is not None and not tail[0].get("goal") and agents.supports(agent, "feed_goal"):
        with open(path, "rb") as fh:
            if agents.operation(agent, "feed_goal")(fh, prompt.end, snapshot):
                tail[0]["goal"] = True
    return tail


def _continued_page(path, agent, lineage, size, turns, groups, with_events, full_text, before_id, since_id):
    """Resume from the snapshot that first exposed the continued turn."""
    previous = _continued_offset(before_id)
    snapshot = previous if previous is not None else _continued_offset(since_id)
    if snapshot is None or not 0 < snapshot <= size:
        return None
    prompt = None
    if lineage:
        if not previous:
            live_records, _, _ = codex_feed.lineage_window(lineage, groups, anchor=snapshot)
            if not live_records:
                return None
        frozen = lineage if snapshot == size else [*lineage[:-1], codex_rollouts.Part(path, snapshot)]
        records, whole, skipped = codex_feed.lineage_window(frozen, groups if previous else 1, seek_prompt=True)
        gap = skipped > groups
        if not previous:
            records = live_records
    else:
        if not previous and size - snapshot > MAX_WINDOW:
            return None  # The ordinary bounded refresh will reset a stale cursor.
        prompt, end, gap = feed_seek.flat_join(path, snapshot, agent, FIRST_WINDOW, MAX_WINDOW,
                                             with_record=previous is not None, with_events=with_events)
        if prompt is None:
            return None
        if previous:
            records, whole = _flat_prompt_window(path, end, MAX_WINDOW, agent, prompt, with_events)
        else:
            records = _window(path, size, size - max(0, snapshot - MAX_WINDOW), agent, with_events=with_events)
    if previous:
        built = build(records, with_events, full_text=full_text)
        return {"turns": built[-turns:], "has_more": len(built) > turns or not whole}
    tail = _continued_turns(path, records, agent, snapshot, prompt, gap, with_events, full_text)
    return {"turns": tail, "has_more": None} if tail else None


def feed_page(path: str | None, turns: int = DEFAULT_TURNS, with_events: bool = False,
              before: str | None = None, since: str | None = None,
              before_id: str | None = None, since_id: str | None = None, *,
              agent: str, full_text: bool = False, history: str | None = None) -> dict:
    """A page of the feed. before/before_id: turns earlier than that time/turn (scrolling up); since/since_id:
    the turns from that time/turn on, inclusive, because a live turn keeps growing (the open feed's live end).
    Keyed by turn id or time, not by index from the end: a live session's end keeps growing, so indexes
    would shift. An id works for turns without a time; one that is gone answers `reset` with the last page.
    A stale Codex history token answers `history_changed` with the last page, even if its cursor survives.
    A continuation cursor reads the prompt page that preceded the displayed activity."""
    agents.require_op(agent, "feed_page")
    if not path:
        return {"turns": [], "has_more": False}
    turns = max(1, min(MAX_TURNS, int(turns)))
    try:
        path = codex_zst.local(path)   # byte offsets below count unpacked bytes
        stat = os.stat(path)
    except OSError:
        return {"turns": [], "has_more": False}
    size = stat.st_size
    lineage = agents.operation(agent, "feed_lineage")(path) if agents.supports(agent, "feed_lineage") else []
    history_state = _codex_history(lineage, stat, history) if lineage else {}
    if history_state.get("history_changed"):
        before = before_id = since = since_id = None
    rollout = codex_parse.rollout_ids(path) if lineage else None
    projected = len(lineage) > 1 or bool(rollout and rollout[0] != rollout[1])
    groups = max(12, turns + 2)
    if _continued_offset(before_id) is not None or _continued_offset(since_id) is not None:
        page = _continued_page(path, agent, lineage if projected else [], size, turns, groups,
                               with_events, full_text, before_id, since_id)
        if page is not None:
            return {**page, **history_state}
        if _continued_offset(before_id) is not None:
            before_id = before = None
        elif _continued_offset(since_id) is not None:
            history_state.update(reset=True, replaces=since_id)
            since_id = since = None
    cap = None if (projected or before or since or before_id) else MAX_WINDOW
    seek_prompt = False
    window = FIRST_WINDOW
    prompt = None
    while True:
        if projected:
            records, whole, _ = codex_feed.lineage_window(lineage, groups, seek_prompt=seek_prompt)
        elif seek_prompt:
            records, whole = _flat_prompt_window(path, size, window, agent, prompt, with_events)
        else:
            records = _window(path, size, window, agent, with_events=with_events)
            whole = window >= size
        built = build(records, with_events, full_text=full_text)
        if not built and not whole and (projected or window >= MAX_WINDOW) and not seek_prompt:
            if projected:
                previous, _, skipped = codex_feed.lineage_window(lineage, 1, seek_prompt=True)
                found = bool(build(previous))
                gap = skipped > groups
            else:
                prompt, previous, gap = feed_seek.flat_join(path, size, agent, FIRST_WINDOW, MAX_WINDOW,
                                                           with_events=with_events)
                found = prompt is not None
            if found and not (before or before_id or since):
                tail = _continued_turns(path, records, agent, size, prompt, gap, with_events, full_text)
                if tail:
                    return {"turns": tail, "has_more": True,
                            **({"reset": True} if since_id else {}), **history_state}
            if not found:
                whole = True
            else:
                if not projected:
                    size = previous
                seek_prompt = True
                window = FIRST_WINDOW
                continue

        def at(t: dict) -> str:
            return t.get("prompt_at") or ""

        ids = [t.get("id") for t in built]
        if since_id:
            if since_id in ids:
                return {"turns": built[ids.index(since_id):], "has_more": None, **history_state}
            if whole or (cap and window >= cap):
                return {"turns": built[-turns:], "has_more": len(built) > turns or not whole,
                        "reset": True, **history_state}
        elif since:
            # A turn started at `since` is fully in the window if the window starts no later than it.
            if whole or (built and at(built[0]) <= since):
                first = next((i for i, t in enumerate(built) if at(t) >= since), len(built))
                return {"turns": built[first:], "has_more": None, **history_state}  # a later turn without a time stays
        else:
            if before_id and before_id not in ids:
                if whole:
                    if not before:
                        return {"turns": [], "has_more": False, **history_state}
                    pool = [t for t in built if at(t) < before]
                    return {"turns": pool[-turns:], "has_more": len(pool) > turns, **history_state}
            else:
                pool = built[:ids.index(before_id)] if before_id else [t for t in built if not before or at(t) < before]
                replaces = projected and history_state.get("replaces")
                if len(pool) > turns or whole or (cap and window >= cap) or replaces:
                    return {"turns": pool[-turns:], "has_more": len(pool) > turns or not whole, **history_state}
        window *= 4
        if window > MAX_WINDOW and window // 4 < MAX_WINDOW:
            window = MAX_WINDOW
        groups *= 4


def paginate(built, turns, *, before=None, since=None, before_id=None, since_id=None):
    """Apply Atlas cursors to a complete, chronological feed.build result."""
    limit = max(1, min(MAX_TURNS, int(turns)))
    ids = [row["id"] for row in built]
    if since_id:
        if since_id in ids:
            return {"turns": built[ids.index(since_id):], "has_more": None}
        return {"turns": built[-limit:], "has_more": len(built) > limit, "reset": True}
    if since:
        start = next((i for i, row in enumerate(built) if (row["prompt_at"] or "") >= since), len(built))
        return {"turns": built[start:], "has_more": None}
    if before_id and before_id in ids:
        built = built[:ids.index(before_id)]
    elif before:
        built = [row for row in built if (row["prompt_at"] or "") < before]
    elif before_id:
        built = []
    return {"turns": built[-limit:], "has_more": len(built) > limit}
