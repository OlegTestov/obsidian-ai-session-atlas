"""The "Stats" view for a period: sessions, tokens, active time, API-priced cost, cache hit rate.

Counted by replies, not sessions: a session started before the period contributes only the part
that falls within it. A reply copied by a resumed session counts once.
Subagents count toward tokens and cost, but not time (see atlas/activity.py).
Claude replies carry their cost from the index; Codex replies are priced here (atlas/openai_costs.py).
`agents` narrows every number, the previous period included, to sessions of those agents.
"""
from __future__ import annotations

import logging
import sqlite3
import time
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from functools import lru_cache

from . import agents as registry, cache_rewrites, config, forks
from .messages import msg

PERIODS = {"today": None, "7d": 7, "30d": 30, "90d": 90, "all": None}
TOP = 30                     # breakdown rows: the page trims them to what is visible
SESSIONS_EACH = 10
_LOG = logging.getLogger(__name__)


def window(period: str, now: datetime | None = None) -> tuple[datetime | None, datetime]:
    """(start, end) in local time. "Today" starts at midnight, "all" has no start."""
    now = now or datetime.now().astimezone()
    if period == "today":
        return now.replace(hour=0, minute=0, second=0, microsecond=0), now
    days = PERIODS.get(period)
    return (now - timedelta(days=days) if days else None), now


def _utc(dt: datetime | None) -> str:
    # Transcript timestamps look like `2026-09-27T18:42:01.304Z`: compare strings of the same form.
    if dt is None:
        return ""
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


_ROWS = """
WITH d AS (
  SELECT a.key, MIN(a.session_id) AS sid, MIN(a.ts) AS ts, a.kind,
         MAX(a.active_s) AS act, MAX(a.model) AS model,
         MAX(a.input) AS inp, MAX(a.output) AS out, MAX(a.reasoning) AS reasoning, MAX(a.cache_read) AS cr,
         MAX(a.cache_write) AS cw, MAX(a.cost) AS cost, MAX(a.tools) AS tools,
         MAX(COALESCE(NULLIF(s.agent, ''), :legacy_agent)) AS agent, MAX(a.sub) AS sub,
         MAX(COALESCE(s.session_kind, '') <> 'interactive') AS bg
    FROM activity a JOIN sessions s ON s.session_id = a.session_id
   WHERE a.ts >= :since AND a.ts < :until AND (:auto OR s.session_kind = 'interactive'){agents}
   GROUP BY a.key, CASE WHEN s.agent IN ('', {legacy_group}) THEN '' ELSE s.agent END)
SELECT d.*, strftime('%Y-%m-%d %H', d.ts, 'localtime') AS lh,
       CAST(strftime('%w', d.ts, 'localtime') AS INTEGER) AS wd
  FROM d"""


def _rows(conn: sqlite3.Connection, since: datetime | None, until: datetime, auto: bool,
          agents: list[str] | None = None, prices: dict | None = None) -> list[dict]:
    # The original transcript agents share copied message identities across converted sessions.
    legacy = {f"legacy{i}": kind for i, kind in enumerate(registry.all())
              if registry.get(kind).get("page", {}).get("legacyFilter")}
    params = {"since": _utc(since), "until": _utc(until) or "9", "auto": 1 if auto else 0,
              "legacy_agent": registry.CLAUDE, **legacy}
    where = ""
    if agents:
        params.update({f"ag{i}": a for i, a in enumerate(agents)})
        where = f" AND s.agent IN ({','.join(f':ag{i}' for i in range(len(agents)))})"
    rows = []
    group = ",".join(":" + key for key in legacy) or "NULL"
    for raw in conn.execute(_ROWS.format(agents=where, legacy_group=group), params):
        r = dict(raw)
        try:
            agent = registry.require_op(r["agent"], "reply_cost")
        except registry.UnknownAgent as exc:
            _LOG.warning("Skipping activity for session %s (key %s): %s", r["sid"], r["key"], exc)
            continue
        if r["kind"] == "a" and registry.supports(agent, "activity_price"):
            r["cost"] = registry.operation(agent, "activity_price")(r, prices)
        rows.append(r)
    return rows


def wall_seconds(rows) -> float:
    """Screen time: active spans of all sessions, merged where they ran in parallel."""
    spans = []
    for r in rows:
        act = r["act"] or 0
        if act <= 0:
            continue
        end = datetime.fromisoformat(r["ts"].replace("Z", "+00:00")).timestamp()
        spans.append((end - act, end))
    spans.sort()
    total, cur_start, cur_end = 0.0, None, None
    for start, end in spans:
        if cur_end is None or start > cur_end:
            if cur_end is not None:
                total += cur_end - cur_start
            cur_start, cur_end = start, end
        else:
            cur_end = max(cur_end, end)
    if cur_end is not None:
        total += cur_end - cur_start
    return total


@lru_cache(maxsize=4096)      # a few hundred distinct names over 200k replies
def tool_group(name: str) -> tuple[str, str]:
    """(panel, row). MCP is grouped by server, not by call; skills and agents separately."""
    if name.startswith("mcp__"):
        return "tools", "MCP " + name.split("__")[1]
    if name.startswith("Skill:"):
        return "skills", name[6:]
    if name.startswith("Cmd:"):
        return "skills", name[4:]
    if name.startswith("Agent:"):
        return "agents", name[6:]
    return "tools", name


def _totals(rows) -> dict:
    t = Counter()
    sessions = set()
    unknown = set()
    for r in rows:
        sessions.add(r["sid"])
        t["active_s"] += r["act"] or 0
        if r["kind"] == "p":
            t["prompts"] += 1
            continue
        t["answers"] += 1
        for k in ("inp", "out", "cr", "cw", "reasoning"):
            t[k] += r[k] or 0
        if r["cost"] is None:
            unknown.add(r["model"] or "?")
        else:
            t["cost"] += r["cost"]
            t["priced"] += 1
            if r.get("bg"):
                t["auto_cost"] += r["cost"]
    # Cache efficiency across agents: cached ÷ all input (fresh + cache writes + cached).
    fresh = t["inp"] + t["cw"] + t["cr"]
    return {
        "sessions": len(sessions), "prompts": t["prompts"], "answers": t["answers"],
        "tokens": {"input": t["inp"] + t["cw"], "output": t["out"], "cache_read": t["cr"],
                   "cache_write": t["cw"], "reasoning": t["reasoning"],
                   "total": t["inp"] + t["cw"] + t["cr"] + t["out"] + t["reasoning"]},
        "cache_hit": (t["cr"] / fresh) if fresh else None,
        "active_s": round(t["active_s"]), "wall_s": round(wall_seconds(rows)),
        # No priced reply at all is "unknown", not $0 (a Codex-only period with unpriced models).
        "cost": round(t["cost"], 2) if t["priced"] or not unknown else None,
        # Part of `cost` that background runs spent: 0 when none are in the rows (checkbox off).
        "auto_cost": round(t["auto_cost"], 2),
        "unpriced_models": sorted(unknown),
    }


def _message_tokens(row):
    return sum(row[key] or 0 for key in ("inp", "out", "cr", "cw", "reasoning"))


def _series(rows, since: datetime | None, until: datetime) -> dict:
    """Hourly if the period is one day, otherwise daily; empty slots are filled with zeros."""
    hourly = since is not None and until - since <= timedelta(hours=36)
    width = 13 if hourly else 10
    acc: dict[str, Counter] = defaultdict(Counter)
    sess: dict[str, set] = defaultdict(set)
    for r in rows:
        b = r["lh"][:width]
        acc[b]["active_s"] += r["act"] or 0
        acc[b]["cost"] += r["cost"] or 0
        if r["kind"] == "a":
            acc[b]["unknown" if r["cost"] is None else "priced"] += 1
        acc[b]["tokens"] += _message_tokens(r)
        sess[b].add(r["sid"])
    if not acc:
        return {"unit": "hour" if hourly else "day", "points": []}
    first = since.strftime("%Y-%m-%d %H")[:width] if since else min(acc)
    step = timedelta(hours=1) if hourly else timedelta(days=1)
    fmt = "%Y-%m-%d %H" if hourly else "%Y-%m-%d"
    cur, last, points = datetime.strptime(first, fmt), until.strftime(fmt), []
    while (key := cur.strftime(fmt)) <= last and len(points) < 2000:
        c = acc.get(key, Counter())
        cost = None if c["unknown"] and not c["priced"] else round(c["cost"], 2)
        points.append({"t": key, "cost": cost, "tokens": c["tokens"],
                       "active_s": round(c["active_s"]), "sessions": len(sess.get(key, ()))})
        cur += step
    return {"unit": "hour" if hourly else "day", "points": points}


def _breakdowns(conn: sqlite3.Connection, rows) -> dict:
    ids = {r["sid"] for r in rows}
    names = {}
    for chunk in _chunks(sorted(ids), 500):
        marks = ",".join("?" * len(chunk))
        for r in conn.execute(f"""
            SELECT s.session_id, COALESCE(u.title, s.title) AS title,
                   COALESCE(u.title, '') <> '' AS renamed,
                   (SELECT project_id FROM session_projects p
                     WHERE p.session_id = s.session_id AND p.role = 'primary') AS project,
                   COALESCE(u.domain, c.domain, (SELECT domain FROM session_domains d
                     WHERE d.session_id = s.session_id LIMIT 1)) AS domain,
                   COALESCE(u.topic, c.topic) AS topic
              FROM sessions s LEFT JOIN user_overrides u ON u.session_id = s.session_id
              LEFT JOIN classification c ON c.session_id = s.session_id
             WHERE s.session_id IN ({marks})""", chunk):
            names[r["session_id"]] = r
    by = {"project": defaultdict(Counter), "domain": defaultdict(Counter), "topic": defaultdict(Counter),
          "model": defaultdict(Counter), "session": defaultdict(Counter), "agent": defaultdict(Counter)}
    agent_sessions: dict[str, set] = defaultdict(set)
    calls = {"tools": Counter(), "skills": Counter(), "agents": Counter()}
    hours = [0.0] * 24
    week = [[0.0] * 24 for _ in range(7)]
    for r in rows:
        meta = names.get(r["sid"])
        cost, act = r["cost"] or 0, r["act"] or 0
        tokens = _message_tokens(r)
        keys = {"project": (meta["project"] if meta else None) or "—",
                "domain": (meta["domain"] if meta else None) or "—",
                "topic": (meta["topic"] if meta else None) or msg("stats.no_topic"),
                "session": r["sid"], "agent": r["agent"]}
        agent_sessions[r["agent"]].add(r["sid"])
        if r["kind"] == "a":
            model = r["model"] or "?"
            keys["model"] = (_short_model(model) if registry.get(r["agent"]).get("page", {}).get("modelLabel")
                             == "compact" else model)
        for dim, key in keys.items():
            c = by[dim][key]
            c["cost"] += cost
            c["priced"] += r["kind"] == "a" and r["cost"] is not None
            c["active_s"] += act
            c["tokens"] += tokens
            c["prompts"] += r["kind"] == "p"
            c["answers"] += r["kind"] == "a"
        if r["tools"]:
            for t in r["tools"].split(","):
                if t:
                    panel, name = tool_group(t)
                    calls[panel][name] += 1
        hour = int(r["lh"][11:13])
        hours[hour] += act
        week[(r["wd"] + 6) % 7][hour] += act          # Monday is the first row

    def top(dim, n=TOP, key="cost"):
        items = sorted(by[dim].items(), key=lambda kv: -kv[1][key])[:n]
        # A row whose replies all lack a price shows "—", not $0.
        return [{"name": k, "cost": round(v["cost"], 2) if v["priced"] or not v["answers"] else None,
                 "active_s": round(v["active_s"]),
                 "tokens": v["tokens"], "prompts": v["prompts"], "answers": v["answers"]}
                for k, v in items]

    # The page sorts by cost, tokens or time itself, so sessions are the top ones by each.
    picked = {}
    for key in ("cost", "tokens", "active_s"):
        for item in top("session", SESSIONS_EACH, key):
            picked[item["name"]] = item
    sessions = list(picked.values())
    nums = forks.numbers(conn) if sessions else {}
    for s in sessions:
        meta = names.get(s["name"])
        s["session_id"] = s["name"]
        s["name"] = (forks.shown(meta, nums) if meta else None) or s["name"][:8]
        s["project"] = meta["project"] if meta else None
    return {
        "projects": top("project"), "domains": top("domain"), "topics": top("topic"),
        "models": top("model"),
        "by_agent": [dict(item, sessions=len(agent_sessions[item["name"]]))
                     for item in top("agent")],
        "sessions": sessions,
        **{panel: [{"name": k, "count": v} for k, v in c.most_common(15)]
           for panel, c in calls.items()},
        "hours": [round(h) for h in hours],
        "week": [[round(h) for h in day] for day in week],
    }


@lru_cache(maxsize=1024)
def _short_model(model: str | None) -> str:
    return (model or "?").replace("claude-", "").split("[")[0]


def _chunks(seq, n):
    for i in range(0, len(seq), n):
        yield seq[i:i + n]


def summary(conn: sqlite3.Connection, period: str = "7d", automation: bool = False,
            now: datetime | None = None, agents: list[str] | None = None,
            prices: dict | None = None) -> dict:
    """`agents`: registered catalog agents (atlas.agents.parse_filter); None means every agent.
    `prices`: `openai_prices` read once by the caller; None reads config.json now."""
    # One snapshot of the data and one of the prices: the current and the previous span agree.
    own = not conn.in_transaction
    if own:
        conn.execute("BEGIN")
    try:
        return _summary(conn, period, automation, now, agents,
                        config.get("openai_prices") or {} if prices is None else prices)
    finally:
        if own and conn.in_transaction:
            conn.rollback()


def _summary(conn, period, automation, now, agents, prices) -> dict:
    period = period if period in PERIODS else "7d"
    started = time.monotonic()
    since, until = window(period, now)
    rows = _rows(conn, since, until, automation, agents, prices)
    out = {"period": period, "since": since.isoformat() if since else None,
           "until": until.isoformat(), "automation": automation, "agent_filter": agents,
           "totals": _totals(rows), "series": _series(rows, since, until),
           **registry.catalog_availability(conn)}
    out.update(_breakdowns(conn, rows))
    out["cache_rewrites"] = cache_rewrites.summarize(
        conn, [r for r in rows if registry.cost_mode(r["agent"]) == "table"], out["totals"]["cost"], prices,
        _utc(since) if since else None)
    # The previous span of equal length, for "more / less than usual" comparison.
    if since is not None:
        prev = _rows(conn, since - (until - since), since, automation, agents, prices)
        out["previous"] = _totals(prev)
    out["took_ms"] = round((time.monotonic() - started) * 1000)
    return out
