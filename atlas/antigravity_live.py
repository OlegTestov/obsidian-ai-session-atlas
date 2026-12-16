"""Match Antigravity processes to verified Atlas tabs."""
from __future__ import annotations

import math
import os
import re
from pathlib import Path

from . import agent_antigravity, agent_process, agents, antigravity_log, live_processes, search
from .cards import Poll, as_datetime, make_card, markdown_tail


def _registry():
    state = os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state")
    folder = os.environ.get("OBS_AGENT_TERMINAL_STATE_DIR") or os.path.join(state, "obsidian-agent-terminals")
    return Path(folder) / "resume.tsv"


def _bindings(kind):
    by_instance = {}
    seen = set()
    for line in _registry().read_text(encoding="utf-8").splitlines():
        fields = line.split("\t")
        if len(fields) != 8 or fields[0] != kind:
            continue
        instance, sid = fields[1:3]
        if not agents.valid_id(kind, sid) or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,96}", instance):
            continue
        # A copied workspace can reuse an instance in two vaults. Do not guess which one.
        if instance in seen:
            by_instance.pop(instance, None)
            continue
        seen.add(instance)
        if fields[6] != "verified" or not re.fullmatch(r"[a-f0-9]{32}", fields[5]):
            continue
        try:
            when = float(fields[7])
        except ValueError:
            continue
        if math.isfinite(when):
            by_instance[instance] = sid, when
    return by_instance


def _turn(root, sid, started):
    # The catalog can lag a whole turn. Read only the same public fields as the feed.
    fields = {"waiting_evidence": False}
    try:
        path = agent_antigravity._persisted(Path(root), sid)
        size = path.stat().st_size
        end = 0
        prompt_at = reply_at = None
        for role, text, ts, _, offset in antigravity_log._messages(path, start=max(0, size - 256 * 1024)):
            end = offset
            if role == "user":
                prompt_at, reply_at = ts, None
                fields.update(prompt=markdown_tail(text), last_prompt=text, prompt_at=ts,
                              reply_tail="", reply_at=None, reply_len=0)
            else:
                reply_at = ts
                fields.update(reply_tail=markdown_tail(text), reply_len=len(text), reply_at=ts)
            fields["last_message_at"] = ts
        # A partial write, an unknown trailing event or history from before resume
        # must never turn a previously busy poll into a completion notification.
        if not prompt_at or end != size or size != path.stat().st_size or as_datetime(prompt_at) < as_datetime(started):
            return fields
        if not reply_at:
            fields.update(status="busy", activity="busy", status_at=prompt_at)
        elif as_datetime(reply_at) >= as_datetime(prompt_at):
            fields.update(waiting_evidence=True, status_at=reply_at)
    except (OSError, RuntimeError, ValueError):
        return {"waiting_evidence": False}
    return fields


def list_live(conn, context):
    from .relocate import host_app

    kind = agents.ANTIGRAVITY
    try:
        bindings = _bindings(kind)
    except FileNotFoundError:
        return Poll([])
    if not bindings:
        return Poll([])
    table = context.processes
    paths = agent_process.configured_paths(kind)
    cards = {}
    for pid, row in table.items():
        parent = table.get(row[0], ())
        if len(row) < 3 or len(parent) < 3:
            continue
        _, sep, tail = parent[2].partition("/agent-resume-terminal.zsh " + kind + " ")
        if not sep or not (binding := bindings.get(tail.partition(" ")[0])):
            continue
        sid, verified_at = binding
        started = live_processes.process_start_iso(row[1])
        if not started or verified_at < as_datetime(started).timestamp():
            continue
        if agent_process.command_args(kind, row[2], paths) is None or agents.collision(conn, sid, kind):
            continue
        if sid in cards:
            cards[sid] = None
            continue
        meta = search._load_session(conn, sid) or {}
        fields = {"last_message_at": meta.get("last_activity_at"), "prompt": meta.get("last_prompt")}
        fields.update(_turn(context.root(kind), sid, started))
        cards[sid] = make_card(
            kind, sid, pid=pid, ancestors=live_processes.ancestors(pid, table), host_app=host_app(pid, table),
            meta=meta, title=meta.get("title") or agents.label(kind), indexed=bool(meta), catalog_pending=not meta,
            process_started_at=started, started_at=meta.get("started_at") or started,
            cwd=meta.get("cwd_last"), **fields,
        )
    return Poll([card for card in cards.values() if card])
