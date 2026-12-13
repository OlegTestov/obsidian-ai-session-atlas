"""Project OpenCode service and v2 transcript evidence into Active cards."""
from __future__ import annotations

import json
import sqlite3
import time

from . import (
    activity,
    agent_opencode as source,
    agents,
    cards,
    live_processes,
    opencode_parse as parse,
    search,
)
from .cards import make_card

TAIL_ROWS = 64
MESSAGE_SCAN_ROWS = 96
MAX_CARD_RECORD_BYTES = 1024 * 1024



def _data(row):
    try:
        return parse._object(json.loads(row["data"]))
    except (ValueError, TypeError, RecursionError):
        return {}


def _messages(db, sid):
    # Card polling only needs a summary. Do not copy giant tools or media into Python;
    # the independently paged conversation can still read the source record in full.
    prompts = db.execute("""
        SELECT time_created, CASE WHEN length(CAST(data AS BLOB))<=? THEN data END AS data
        FROM session_message WHERE session_id=? AND type='user' ORDER BY seq DESC LIMIT ?
    """, (MAX_CARD_RECORD_BYTES, sid, MESSAGE_SCAN_ROWS))
    user = next(((row, text) for row in prompts if (text := parse.text_value(_data(row).get("text")))), None)
    rows = db.execute("""
        SELECT id, type, seq, time_created, CASE WHEN length(CAST(data AS BLOB))<=? THEN data END AS data
        FROM session_message WHERE session_id=? ORDER BY seq DESC LIMIT ?
    """, (MAX_CARD_RECORD_BYTES, sid, MESSAGE_SCAN_ROWS))
    tail, answer = [], None
    for row in rows:
        kind = row["type"]
        if kind not in {"user", "assistant", "idle", "compaction"}:
            continue
        recent = len(tail) < TAIL_ROWS
        if not recent and not (kind == "assistant" and answer is None):
            continue
        data = _data(row)
        if recent:
            tail.append((row, data))
        if answer is None and _settled(row, data) and (text := parse.assistant_text(data)):
            answer = {**dict(row), "time_completed": parse.answer_time(row, data)}, text
        if len(tail) == TAIL_ROWS and answer:
            break
    return tail, user, answer


def _settled(row, data):
    return row["type"] == "assistant" and parse.completed(data)


def _timestamp(pair):
    return cards.iso_ms(pair[0]["time_created"]) if pair else None


def queued_entries(raw):
    return [{"id": row["id"], "text": text, "at": cards.iso_ms(parse._object(row.get("time")).get("created"))}
            for row in map(parse._object, raw or []) if row.get("type") == "user"
            and row.get("delivery") == "queue" and isinstance(row.get("id"), str)
            if (text := parse.text_value(parse._object(row.get("payload")).get("text")))]


def _pending(sid, pid, running, live):
    from .opencode_live_actions import project_pending

    if running is None:
        return None, None, None, False
    if not running:
        live.pending.pop(sid, None)
        return None, None, None, bool(pid)

    prefix = f"session/{sid}"
    # A partial read can update one list while retaining the last observation of the other.
    previous = live.pending.get(sid, {})
    items = {}
    known = bool(pid)
    for kind in ("permission", "form"):
        result = live.read(f"{prefix}/{kind}", list)
        if result is None:
            known = False
            items[kind] = previous.get(kind)
        else:
            items[kind] = result[0] if result else None
    live.pending[sid] = items

    kind = "permission" if items["permission"] else "form"
    item = items[kind]
    waiting = ("permission prompt" if kind == "permission" else "question") if item else None
    dialog = project_pending(sid, kind, item) if item and pid else None
    inbox = live.read(prefix + "/inbox", list)
    return waiting, dialog, inbox, known



def _provider_limit(tail, running):
    if running is None:
        return None
    for row, data in tail:
        kind = row["type"]
        if kind == "user":
            break
        retry = parse._object(data.get("retry")) if running and kind == "assistant" else {}
        error = parse._object(retry.get("error") if retry else data.get("error"))
        if kind not in {"assistant", "idle"} or (kind == "idle" and running):
            continue
        error_type = error.get("type")
        marker = {"provider.rate-limit": "rate", "provider.quota": "quota"}.get(
            error_type if isinstance(error_type, str) else None)
        if marker:
            return {"kind": marker, "retry_at": cards.iso_ms(retry.get("at"))}
        if kind == "assistant" or (kind == "idle" and data.get("outcome") != "failed"):
            # A newer result or in-progress assistant supersedes previous provider errors.
            break
    return None


def _card(conn, row, messages, table, sid, pid, running, live):
    info = search._load_session(conn, sid) or {}
    tail, user, answer = messages
    usage = next(((line, data) for line, data in tail if _settled(line, data)), None)
    prompt = user[1] if user else info.get("last_prompt")
    reply = answer[1] if answer else ""
    indexed_reply_at = None
    if not answer and info:
        # Older snapshots have no trustworthy timestamp for the indexed answer.
        indexed = conn.execute("""
            SELECT d.last_answer, t.ts FROM opencode_details d JOIN sessions s USING(session_id)
            JOIN sources f ON s.source_path=f.path
            LEFT JOIN opencode_answer_times t ON t.session_id=d.session_id AND f.sig LIKE ?
            WHERE d.session_id=? AND (f.sig LIKE '[4,%' OR f.sig LIKE '[5,%' OR f.sig LIKE '[6,%' OR f.sig LIKE ?)
        """, (f"[{source.VERSION},%", sid, f"[{source.VERSION},%")).fetchone()
        if indexed:
            reply = indexed["last_answer"]
            indexed_reply_at = cards.iso_ms(indexed["ts"])
    prompt_at = _timestamp(user)
    if prompt and not user:
        indexed_prompt = conn.execute(
            "SELECT MAX(ts) FROM activity WHERE session_id=? AND kind=? AND sub=0", (sid, activity.PROMPT)
        ).fetchone()
        prompt_at = indexed_prompt[0]
    completed_at = cards.iso_ms(answer[0].get("time_completed")) if answer else None
    reply_at = (completed_at or _timestamp(answer) or indexed_reply_at) if reply else None
    cwd = row["directory"] if row else info.get("cwd_last")
    waiting, dialog, inbox, pending_known = _pending(sid, pid, running, live)
    status = "waiting" if waiting else "busy" if running else "idle"
    pricing = info.get("cost_usd")
    model = context = None
    if usage:
        usage_row, data = usage
        totals = parse._usage(parse.SessionFacts(), usage_row, data, [], 0)
        model = totals["model"]
        if data.get("tokens") or parse._object(data.get("usage")).get("tokens"):
            context = sum(totals[key] for key in ("input", "output", "reasoning", "cache_read", "cache_write"))
    cost_updates = [price for line, data in tail
                    if (not info.get("last_activity_at")
                        or (cards.iso_ms(line["time_created"]) or "") > info["last_activity_at"])
                    and (not row or not row["fork_session_id"] or not line["id"].endswith(f"_{line['seq']}"))
                    if line["type"] in {"assistant", "compaction"}
                    if (price := parse.reported_cost(data)) is not None]
    if cost_updates:
        pricing = (pricing or 0) + sum(cost_updates)
    interrupted = (cards.iso_ms(row["time_idle"]) if row and not running and not waiting
                   and row["idle_outcome"] in {"failed", "interrupted"} else None)
    provider_limit = _provider_limit(tail, running)
    generation = live.client.generation if live.client is not None else None
    return make_card(agents.OPENCODE, sid, meta=info, **{
        **_process_fields(table, pid),
        "status": status, "activity": status, "waiting_for": waiting,
        "cwd": cwd, "indexed": bool(info), "title": info.get("title") or (row["title"] if row else None) or sid,
        "last_prompt": prompt, "cost_now": pricing, "model": model,
        "context_tokens": context,
        "context_window": live.window(cwd, model) if context is not None and running is not None else None,
        "started_at": info.get("started_at") or (cards.iso_ms(row["time_created"]) if row else None),
        "last_message_at": max(filter(None, (prompt_at, reply_at)), key=cards.as_datetime, default=None),
        "reply_tail": cards.markdown_tail(reply), "reply_len": len(reply), "reply_at": reply_at,
        "prompt": cards.markdown_tail(prompt) if prompt else None, "prompt_at": prompt_at,
        "interrupted_at": interrupted, "queued": queued_entries(inbox),
        "service": {"dialog": dialog, "running": running, "pending_known": pending_known,
                    "provider_limit": provider_limit, "generation": generation, "verifying": live.verifying},
        "waiting_evidence": running is not None and (status != "idle" or bool(prompt_at or reply_at)),
        "eligibility": {"reply": running is not None, "answer": bool(dialog),
                        "stop": running is not None, "move": running is True},
        "catalog_pending": bool(pid and row is not None and not info),
    })


def _snapshot(database, sid, budget=None):
    try:
        with source.open_readonly(database, timeout=0) as db:
            if budget is not None:
                db.set_progress_handler(lambda: time.monotonic() >= budget.deadline, 1000)
            row = db.execute("""
                SELECT title, directory, time_created, time_updated, time_idle, idle_outcome, fork_session_id
                FROM session_v2 WHERE id=?
            """, (sid,)).fetchone()
            messages = _messages(db, sid) if row else ([], None, None)
        return row, messages
    except (OSError, sqlite3.Error):
        if budget is not None:
            budget.remaining()
        return None, ([], None, None)


def _process_fields(table, pid):
    return {"pid": pid, "ancestors": [pid] if pid else [],
            "process_started_at": live_processes.process_start_iso(table.get(pid, (0, ""))[1])}


