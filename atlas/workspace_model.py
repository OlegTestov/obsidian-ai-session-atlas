"""Validation and one-way conversion of workspace snapshots."""
from __future__ import annotations

import json
import re
from pathlib import Path
from uuid import uuid4

from . import codex_procs, codex_rollouts

SIZE_MAX = 5
NAME_MAX = 80
BOARD_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")


class Duplicate(ValueError):
    pass


def _build():
    root = Path(__file__).resolve().parent.parent
    try:
        return (root / ".version").read_text(encoding="utf-8").strip()
    except FileNotFoundError:
        return json.loads((root / "manifest.json").read_text(encoding="utf-8"))["version"]


BUILD = _build()


def sequence(value, field):
    if not isinstance(value, list):
        raise ValueError(field)
    return value


def name_of(name):
    if not isinstance(name, str) or not 1 <= len(name.strip()) <= NAME_MAX or not name.strip().isprintable():
        raise ValueError("name")
    return name.strip()


def dimensions(columns, rows):
    if any(type(n) is not int or not 1 <= n <= SIZE_MAX for n in (columns, rows)):
        raise ValueError("size")
    return columns * rows


def token(value, field, *, nullable=False):
    if value is None and nullable:
        return None
    if not isinstance(value, str) or not 1 <= len(value) <= 200 or not value.isprintable():
        raise ValueError(field)
    return value


def root_session(value):
    sid = token(value, "session", nullable=True)
    if sid is None:
        return None
    root, _ = codex_procs.restore_thread(sid, codex_rollouts.codex_home())
    return root


def make_item(binding):
    if not isinstance(binding, dict):
        raise ValueError("item")
    return {
        "item": uuid4().hex,
        "host": token(binding.get("host"), "host", nullable=True),
        "tab": token(binding.get("tab"), "tab", nullable=True),
        "session": root_session(binding.get("session")),
        "lease": None,
    }


def item_id(item):
    return item["item"] if item else None


def positions(boards):
    for board in boards:
        for position, slot in enumerate(board["slots"]):
            if slot is not None:
                yield board, position, slot


def validate_item(slot):
    if not isinstance(slot, dict) or set(slot) - {"attempt"} != {"item", "host", "tab", "session", "lease"}:
        raise ValueError("item")
    token(slot["item"], "item")
    for field in ("host", "tab", "session"):
        token(slot[field], field, nullable=True)
    if slot["host"] is not None and slot["tab"] is None:
        raise ValueError("host requires a tab")
    lease = slot["lease"]
    if "attempt" in slot:
        token(slot["attempt"], "attempt")
        if slot["tab"] is None or lease is not None:
            raise ValueError("bound attempt requires a tab")
    if lease is None:
        return
    if not isinstance(lease, dict) or set(lease) != {"attempt", "expires"}:
        raise ValueError("lease")
    token(lease["attempt"], "attempt")
    if type(lease["expires"]) not in (int, float) or not 0 <= lease["expires"] <= 2**53 - 1:
        raise ValueError("expiry")
    if any(slot[field] is not None for field in ("host", "tab", "session")):
        raise ValueError("leased binding")


def launch_attempt(slot):
    lease = slot["lease"]
    return lease["attempt"] if lease else slot.get("attempt")


def item_keys(slot):
    yield "item", slot["item"]
    if slot["tab"] is not None:
        yield "tab", slot["tab"]
    if slot["session"] is not None:
        yield "session", slot["session"]
    attempt = launch_attempt(slot)
    if attempt is not None:
        yield "attempt", attempt


def validate_boards(boards):
    seen = set()
    for board in sequence(boards, "boards"):
        if not isinstance(board, dict):
            raise ValueError("board")
        ident = board.get("id")
        key = "board", ident if isinstance(ident, str) else None
        if key[1] is None or not BOARD_ID.fullmatch(ident) or key in seen:
            raise ValueError("board id")
        seen.add(key)
        if name_of(board.get("name")) != board["name"]:
            raise ValueError("name")
        if len(sequence(board.get("slots"), "slots")) != dimensions(board.get("columns"), board.get("rows")):
            raise ValueError("slots")
    for _, _, slot in positions(boards):
        validate_item(slot)
        for key in item_keys(slot):
            if key in seen:
                raise Duplicate(key[0])
            seen.add(key)


def _read(path):
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or type(data.get("revision")) is not int or data["revision"] < 0:
        raise ValueError("workspace file")
    return data


def read_snapshot(path):
    data = _read(path)
    validate_boards(data.get("boards"))
    token(data.get("build"), "build")
    if not isinstance(data.get("generation"), str) or not BOARD_ID.fullmatch(data["generation"]):
        raise ValueError("generation")
    if "recovery" in data and data["recovery"] not in ("restored", "reset"):
        raise ValueError("recovery")
    return data


def legacy_boards(values):
    result = []
    ids = set()
    sessions = set()
    for board in sequence(values, "boards"):
        if not isinstance(board, dict):
            raise ValueError("board")
        ident, name = board.get("id"), board.get("name")
        columns, rows, slots = board.get("columns"), board.get("rows"), board.get("slots")
        if not isinstance(ident, str) or not BOARD_ID.fullmatch(ident) or ident in ids:
            raise ValueError("id")
        name = name_of(name)
        if len(sequence(slots, "slots")) != dimensions(columns, rows):
            raise ValueError("slots")
        for sid in slots:
            if sid is None:
                continue
            if not isinstance(sid, str) or not 1 <= len(sid) <= 200 or not sid.isprintable() or sid in sessions:
                raise ValueError("session id")
            sessions.add(sid)
        ids.add(ident)
        result.append({"id": ident, "name": name, "columns": columns, "rows": rows, "slots": slots})
    return result


def migrate(path):
    current = _read(path)
    boards = legacy_boards(current.get("boards"))
    used = set()
    for board in boards:
        slots = board["slots"]
        for i, sid in enumerate(slots):
            if sid is None:
                continue
            binding = {"tab": sid[10:]} if sid.startswith("atlas-tab:") and len(sid) > 10 else {"session": sid}
            item = make_item(binding)
            if item["session"] in used:
                slots[i] = None
                continue
            if item["session"] is not None:
                used.add(item["session"])
            slots[i] = item
    validate_boards(boards)
    return {"revision": current["revision"], "boards": boards, "build": BUILD}
