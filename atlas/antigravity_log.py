"""Project only explicit requests and visible answers from Antigravity CLI logs."""
from __future__ import annotations

import json
from datetime import datetime

from . import activity, agents, parse


def _messages(path, *, start=0):
    with open(path, "rb") as fh:
        if start:
            fh.seek(start - 1)
            fh.readline()  # A bounded live read may start partway through a record.
            start = fh.tell()
        for offset, raw in parse.iter_complete_lines(fh):
            offset += start
            try:
                row = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(row, dict):
                continue
            ts, text = row.get("created_at"), row.get("content")
            if not isinstance(text, str) or not text.strip() or not isinstance(ts, str):
                continue
            try:
                datetime.fromisoformat(ts.replace("Z", "+00:00"))
            except ValueError:
                continue
            if row.get("type") == "USER_INPUT" and row.get("source") == "USER_EXPLICIT":
                # Context, editor state and local paths follow the closing request tag.
                text = text.strip()
                if text.startswith("<USER_REQUEST>"):
                    text, end, _ = text[len("<USER_REQUEST>"):].partition("</USER_REQUEST>")
                    if not end:
                        continue
                role = "user"
            elif row.get("type") == "PLANNER_RESPONSE" and row.get("source") == "MODEL":
                role = "assistant"
            else:
                continue
            if text.strip():
                yield role, text.strip(), ts, str(row.get("step_index", offset)), offset


def project(path, sid, title=None, cwd=None, spawned=False, parent=None, copied_until=None):
    facts = parse.SessionFacts(agent=agents.ANTIGRAVITY, source_path=str(path), session_id=sid,
                               cwds=[cwd] if cwd else [], title=title or None, spawned=spawned,
                               continued_from=parent, copied_until=copied_until)
    for role, text, ts, key, offset in _messages(path):
        if copied_until and ts <= copied_until:
            continue
        facts.started_at = facts.started_at or ts
        facts.last_activity_at = ts
        facts.records += 1
        facts.complete_bytes = offset
        parse._harvest_tickets(facts, text)
        if role == "user":
            parse._add_prompt(facts, text)
            facts.last_prompt = text
            activity.note_prompt(facts, {"uuid": key, "timestamp": ts, "message": {"content": text}})
        else:
            facts.machine_turns += 1
            facts.first_assistant_text = facts.first_assistant_text or text
            facts.assistant_text.append(text)
            facts.last_completed_answer = text
            parse._turn(facts)["assistant_text"].append(text)
    return facts


def conversation(path, sid):
    from .convert_read import TEXT_LIMIT, Conversation, clip

    result = Conversation(agents.ANTIGRAVITY, sid)
    for role, text, ts, *_ in _messages(path):
        result.items.append({"role": role, "text": clip(text, TEXT_LIMIT), "ts": ts})
    return result


def feed_page(path, turns=8, with_events=False, *, agent=None, full_text=False, history=None, **cursors):
    from . import feed

    records = ({"type": role, "uuid": key, "timestamp": ts,
                "message": {"role": role, "content": [{"type": "text", "text": text}]}}
               for role, text, ts, key, _ in _messages(path))
    try:
        items = feed.build(records, with_events, full_text=full_text)
    except OSError:
        return {"turns": [], "has_more": False}
    return feed.paginate(items, turns, **cursors)
