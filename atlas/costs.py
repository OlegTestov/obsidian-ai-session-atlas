"""Session cost: what Claude Code recorded on exit, plus a token-based "now" estimate.

Claude Code writes `cost-state` only when the process exits. For a live session it is the total
as of the last exit; everything after that is added from the replies' `message.usage`.
Prices are checked against its own `cost-state` records across all sessions: median error 0%.
"""
from __future__ import annotations

import glob
import json
import os
import re
from functools import wraps
from hashlib import sha256

from . import cost_store

# Base prices per million tokens: input, output, cache-read multiplier.
# Cache write: 5-minute is ×1.25 input, 1-hour is ×2 (each reply has its own breakdown).
PRICES = {
    "claude-opus-5-6": (4.0, 20.0, 0.05),
    "claude-opus-5-5": (4.0, 20.0, 0.05),
    "claude-opus-5": (5.0, 25.0, 0.1),
    "claude-opus-4-8": (5.0, 25.0, 0.1),
    "claude-opus-4-7": (5.0, 25.0, 0.1),
    "claude-opus-4-6": (5.0, 25.0, 0.1),
    "claude-sonnet-5-6": (2.0, 10.0, 0.05),
    "claude-sonnet-5-5": (2.0, 10.0, 0.05),
    "claude-sonnet-5": (2.0, 10.0, 0.1),
    "claude-sonnet-4-6": (3.0, 15.0, 0.1),
    "claude-haiku-5-5": (0.1, 0.5, 0.1),
    "claude-haiku-4-5": (1.0, 5.0, 0.1),
    "claude-fable-5-2": (8.0, 40.0, 0.025),
    "claude-fable-5-1": (10.0, 50.0, 0.025),
    "claude-fable-5": (10.0, 50.0, 0.025),
}
WRITE_5M, WRITE_1H = 1.25, 2.0
# A prompt above the limit (fresh + cache read + cache write) is billed at the long rate.
LONG_PROMPT = {"claude-haiku-5-5": (100_000, (0.5, 2.5, 0.1))}
_RATES = sha256(json.dumps([PRICES, LONG_PROMPT, WRITE_5M, WRITE_1H], sort_keys=True).encode()).hexdigest()
_SUFFIX = re.compile(r"(\[1m\]|-\d{8})$")

COST_MARK = b'"cost-state"'
USAGE_MARK = b'"usage"'
_TS_RE = re.compile(rb'"timestamp"\s*:\s*"([^"]{10,40})"')

# path → (inode, bytes scanned, total, reply ids, unknown models, recorded, when)
_cache: dict[str, tuple] = {}


def _base(model: str) -> str:
    base = _SUFFIX.sub("", model)
    return base if base in PRICES else _SUFFIX.sub("", base)


def price_for(model: str | None, usage: dict | None = None):
    if not model:
        return None
    base = _base(model)
    long = LONG_PROMPT.get(base)
    if long and usage is not None and context_tokens(usage) > long[0]:
        return long[1]
    return PRICES.get(base)


def message_cost(model: str | None, usage: dict) -> float | None:
    """Cost of one model reply, computed the way Claude Code computes it."""
    price = price_for(model, usage)
    if price is None:
        return None
    pin, pout, read = price
    split = usage.get("cache_creation") or {}
    write_5m = split.get("ephemeral_5m_input_tokens")
    write_1h = split.get("ephemeral_1h_input_tokens")
    if write_5m is None and write_1h is None:            # old records without the breakdown
        write_5m, write_1h = usage.get("cache_creation_input_tokens") or 0, 0
    tokens = ((usage.get("input_tokens") or 0) * pin
              + (usage.get("output_tokens") or 0) * pout
              + (usage.get("cache_read_input_tokens") or 0) * pin * read
              + (write_5m or 0) * pin * WRITE_5M + (write_1h or 0) * pin * WRITE_1H)
    return tokens / 1e6


SYNTHETIC = "<synthetic>"


WINDOW_DEFAULT = 200_000
WINDOW_1M = 1_000_000
# 1M window without the [1m] suffix, same as in runner
NATIVE_1M = {"claude-opus-5-5", "claude-opus-5-6", "claude-sonnet-5-6"}


def context_window(model: str | None, tokens: int | None) -> int:
    """Model window. The transcript has no [1m] suffix: more than 200k used means a 1M window."""
    if tokens and tokens > WINDOW_DEFAULT:
        return WINDOW_1M
    return WINDOW_1M if model and _SUFFIX.sub("", model) in NATIVE_1M else WINDOW_DEFAULT


def context_tokens(usage: dict) -> int:
    """How much of the window this request uses: all input, i.e. fresh, cache read and cache write."""
    # Claude Code's own service replies carry no tokens.
    return sum(int(usage.get(k) or 0) for k in
               ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))


def _scan(blob: bytes, state: list) -> None:
    """Full total over replies, the amount added after the last cost-state, and the record itself."""
    total, after, seen, unknown, recorded, stamp, last_ts, rows, ctx, model = state
    for raw in blob.split(b"\n"):
        if COST_MARK in raw:
            try:
                rec = json.loads(raw)
            except ValueError:
                continue
            if rec.get("type") == "cost-state" and rec.get("totalCostUSD") is not None:
                recorded, stamp, after = float(rec["totalCostUSD"]), last_ts, 0.0
            continue
        match = _TS_RE.search(raw)
        if match:
            last_ts = match.group(1).decode("ascii", "replace")
        if USAGE_MARK not in raw:
            continue
        try:
            rec = json.loads(raw)
        except ValueError:
            continue
        msg = rec.get("message") if isinstance(rec, dict) else None
        if rec.get("type") != "assistant" or not isinstance(msg, dict) or not msg.get("usage"):
            continue
        key = msg.get("id") or rec.get("uuid")
        if key in seen or msg.get("model") == SYNTHETIC:
            continue                     # one reply is written as several lines, one per block
        seen.add(key)
        if not rec.get("isSidechain"):
            ctx, model = context_tokens(msg["usage"]), msg.get("model")
        cost = message_cost(msg.get("model"), msg["usage"])
        if cost is None:
            unknown.add(msg.get("model") or "?")
            continue
        total += cost
        after += cost
        if rows is not None:
            rows.append((rec.get("timestamp") or "", cost))
    state[:] = [total, after, seen, unknown, recorded, stamp, last_ts, rows, ctx, model]


def _file_state(path: str, keep_rows: bool = False) -> list | None:
    try:
        st = os.stat(path)
    except OSError:
        return None
    cached = _cache.get(path)
    if cached and cached[0] == st.st_ino and cached[1] <= st.st_size:
        begin, state = cached[1], list(cached[2:])
    elif stored := cost_store.load(path, st.st_ino, st.st_size, _RATES, keep_rows):
        begin, state = stored
    else:
        begin, state = 0, [0.0, 0.0, set(), set(), None, None, None, [] if keep_rows else None,
                           None, None]
    if begin < st.st_size:
        try:
            with open(path, "rb") as fh:
                fh.seek(begin)
                blob = fh.read()
        except OSError:
            return None
        end = blob.rfind(b"\n") + 1          # leave an unfinished line for the next pass
        _scan(blob[:end], state)
        begin += end
        cost_store.note(path, st.st_ino, begin, state)
    _cache[path] = (st.st_ino, begin, *state)
    return state


def _storing(count):
    """States read for one card go to disk together."""
    @wraps(count)
    def counted(*args):
        try:
            return count(*args)
        finally:
            cost_store.flush(_RATES)
    return counted


@_storing
def session_cost(path: str | None) -> dict:
    """{recorded, recorded_at, now, partial}.

    now is Claude Code's last total plus the replies after it (own and subagents'): this keeps the
    number comparable with what Claude Code shows. The full token total does not match it for
    resumed sessions (three times higher), so it is used only until a record exists.
    Backtest on neighboring records: median −3.9%; outliers come from parallel copies of a session.
    """
    empty = {"recorded": None, "recorded_at": None, "now": None, "partial": False,
             "context_tokens": None, "context_model": None}
    if not path:
        return empty
    main = _file_state(path)
    if main is None:
        return empty
    total, after, _, unknown, recorded, stamp = main[:6]
    unknown = set(unknown)
    folder = os.path.join(path[:-len(".jsonl")], "subagents")
    sub_total = sub_after = 0.0
    for sub in glob.glob(os.path.join(glob.escape(folder), "*.jsonl")):
        state = _file_state(sub, keep_rows=True)
        if not state:
            continue
        unknown |= state[3]
        sub_total += state[0]
        sub_after += sum(c for ts, c in state[7] or [] if stamp and ts > stamp)
    now = recorded + after + sub_after if recorded is not None else (total + sub_total) or None
    return {"recorded": recorded, "recorded_at": stamp, "now": now, "partial": bool(unknown),
            "context_tokens": main[8], "context_model": main[9]}


@_storing
def parked_cost(parent: str, job: str) -> dict:
    """A parked conversation: the parent's cost plus the job's own replies. The job's copies of
    the parent's replies are written before the hand-over and counted already; context is the job's.
    Its subagents linked to the parent's files are the parent's."""
    out = session_cost(parent)
    parent_state = _file_state(parent)
    if _cache.get(job) and _cache[job][9] is None:
        _cache.pop(job)                  # scanned once without rows: they are needed here
    state = _file_state(job, keep_rows=True)
    if parent_state is None or state is None:
        return out
    handed_over = parent_state[6] or ""
    added = sum(c for ts, c in state[7] or [] if ts > handed_over)
    unknown = bool(state[3])
    folder = os.path.join(job[:-len(".jsonl")], "subagents")
    for sub in glob.glob(os.path.join(glob.escape(folder), "*.jsonl")):
        sub_state = None if os.path.islink(sub) else _file_state(sub)
        if sub_state:
            added += sub_state[0]
            unknown = unknown or bool(sub_state[3])
    base = out["now"] if out["now"] is not None else 0.0
    return dict(out, now=(base + added) or None, partial=out["partial"] or unknown,
                context_tokens=state[8] or out["context_tokens"],
                context_model=state[9] or out["context_model"])
