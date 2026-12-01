"""Server-authoritative workspace operations."""
from __future__ import annotations

import time
from copy import deepcopy

from .workspace_model import BUILD, Duplicate, positions, sequence, validate_boards
from .workspace_ops import Conflict, Transaction
from .workspace_store import RECOVERY_TTL_SECONDS, _clear_recovery, _load, _locked_paths, _write

__all__ = ["Conflict", "GenerationChanged", "operate", "read"]


class GenerationChanged(Conflict):
    pass


def _expire(current, now):
    expired = False
    for board, index, slot in positions(current["boards"]):
        if slot["lease"] is not None and slot["lease"]["expires"] < now:
            board["slots"][index] = None
            expired = True
    return expired


def _commit(path, backup, previous, current, *, changed):
    if changed:
        current["revision"] = previous["revision"] + 1
        _write(backup, previous)
    _write(path, current)


def _visible(current):
    recovered_at = current.get("recovered_at")
    if type(recovered_at) is not int or not 0 <= int(time.time()) - recovered_at < RECOVERY_TTL_SECONDS:
        _clear_recovery(current)
    return {**current, "build": BUILD}


def read():
    with _locked_paths(allow_read_only=True) as (path, backup, writable):
        previous = _load(path, backup, write_back=writable, allow_read_only=True)
        current = deepcopy(previous)
        if writable and _expire(current, time.time()):
            try:
                _commit(path, backup, previous, current, changed=True)
            except OSError:
                current = previous
    return _visible(current)


def operate(generation, ops, *, build=BUILD):
    ops = sequence(ops, "ops")
    with _locked_paths() as (path, backup, _):
        previous = _load(path, backup)
        expired = deepcopy(previous)
        now = time.time()
        expiry_changed = _expire(expired, now)
        current = deepcopy(expired)
        try:
            if generation != previous["generation"] or build != BUILD:
                raise GenerationChanged()
            tx = Transaction(current["boards"], now)
            results = tx.apply(ops)
            validate_boards(current["boards"])
        except (Conflict, ValueError) as error:
            if expiry_changed:
                _commit(path, backup, previous, expired, changed=True)
            if isinstance(error, Duplicate):
                conflict = Conflict()
                conflict.snapshot = _visible(expired)
                raise conflict from error
            if isinstance(error, Conflict):
                error.snapshot = _visible(expired)
            raise
        changed = current["boards"] != previous["boards"]
        cleared = _clear_recovery(current)
        if changed or cleared:
            current["build"] = BUILD
            _commit(path, backup, previous, current, changed=changed)
        return {**_visible(current), "results": results}
