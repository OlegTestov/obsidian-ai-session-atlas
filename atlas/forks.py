"""Copies Claude Code made of a session (`--fork-session`, /branch).

A copy carries its source's title, so two entries in the list read the same. Copies with equal
titles get display numbers such as "Title (2)" and "Title (3)". A rename on either
side can change those numbers, so they are calculated on reading.
"""
from __future__ import annotations

import re
import sqlite3
from contextlib import suppress
from itertools import count
from typing import NamedTuple

TITLE_NUMBER = re.compile(r" \(([2-9]|[1-9][0-9]+)\)$")


class ForkTitle(NamedTuple):
    base: str
    number: int


def catalog_titles(conn: sqlite3.Connection):
    return conn.execute(
        "SELECT s.session_id, COALESCE(NULLIF(u.title, ''), s.title) AS title, "
        "COALESCE(u.title, '') <> '' AS renamed FROM sessions s "
        "LEFT JOIN user_overrides u ON u.session_id = s.session_id"
    )


def conversion_names(conn: sqlite3.Connection) -> tuple[set[str], set[str]]:
    pending, bases = set(), set()
    for title, indexed in conn.execute(
        "SELECT t.title, s.session_id IS NOT NULL FROM conversion_titles t "
        "LEFT JOIN sessions s ON s.session_id = t.session_id"
    ):
        if not indexed:
            pending.add(title)
        # A recorded conversion title always ends in the number assigned at creation.
        match = TITLE_NUMBER.search(title)
        if match:
            bases.add(title[:match.start()])
    return pending, bases


def numbering(title: str, bases: set[str]) -> tuple[str, int]:
    suffix = TITLE_NUMBER.search(title)
    if suffix and title[:suffix.start()] in bases:
        return title[:suffix.start()], int(suffix[1]) + 1
    return title, 2


def numbers(conn: sqlite3.Connection) -> dict[str, ForkTitle]:
    """Cached per connection until any write: a list of 60 rows asked for it 60 times (1.4 s)."""
    token = (conn.execute("PRAGMA data_version").fetchone()[0], conn.total_changes)
    cached = getattr(conn, "_fork_numbers", None)
    if cached is not None and cached[0] == token:
        return cached[1]
    result = _numbers(conn)
    with suppress(AttributeError):      # a plain sqlite3.Connection has no attributes: it recomputes
        conn._fork_numbers = (token, result)
    return result


def _numbers(conn: sqlite3.Connection) -> dict[str, ForkTitle]:
    """The display base and number of each same-title copy; the source of a family has none.

    Copies of one source with the same title are one family, and so is the source while its title
    is the same: a copy of a copy never takes a sibling's number. A source that has left the
    catalog still counts as the first, so its copies keep their numbers. A session renamed in
    Atlas shows its own name and is left out of the count."""
    edges = conn.execute(
        """SELECT f.session_id AS child, f.parent_id AS parent, f.at, c.title,
                  p.session_id AS found, p.title AS parent_title FROM session_forks f
             JOIN sessions c ON c.session_id = f.session_id
             LEFT JOIN sessions p ON p.session_id = f.parent_id
            WHERE COALESCE(c.title, '') <> ''""").fetchall()
    if not edges:
        return {}
    root: dict = {}

    def find(x):
        while root.setdefault(x, x) != x:
            root[x] = root[root[x]]
            x = root[x]
        return x

    made, titles, gone = {}, {}, set()
    for e in edges:
        siblings = ("copies of", e["parent"], e["title"])
        root[find(e["child"])] = find(siblings)
        made[e["child"]] = e["at"] or ""
        titles[e["child"]] = e["title"]
        if e["found"] is None:
            gone.add(siblings)                # stands in for the source in the count
        elif e["parent_title"] == e["title"]:
            root[find(siblings)] = find(e["parent"])
    renamed = {r["session_id"] for r in conn.execute(
        "SELECT session_id FROM user_overrides WHERE COALESCE(title, '') <> ''")}
    families: dict = {}
    for node in list(root):
        if (isinstance(node, str) and node not in renamed) or node in gone:
            families.setdefault(find(node), []).append(node)
    copies = set()
    for family in families.values():
        # The source first, then the copies in the order they were made.
        family.sort(key=lambda n: (n in made, made.get(n, ""), str(n)))
        copies.update(sid for sid in family[1:] if isinstance(sid, str))
    if not copies:
        return {}
    catalog = list(catalog_titles(conn))
    pending, conversion_bases = conversion_names(conn)
    bases = {row["title"] for row in catalog} | conversion_bases
    taken = {row["title"] for row in catalog if row["session_id"] not in copies}
    taken.update(pending)
    out = {}
    for sid in sorted(copies, key=lambda sid: (made[sid], sid)):
        base, first = numbering(titles[sid], bases)
        for number in count(first):
            candidate = label(base, number)
            if candidate not in taken:
                out[sid] = ForkTitle(base, number)
                taken.add(candidate)
                break
    return out


def label(title: str | None, number: int | None) -> str | None:
    return f"{title} ({number})" if title and number else title


def shown(row, nums: dict[str, ForkTitle]) -> str | None:
    """An Atlas rename has no allocation and is shown as typed."""
    fork = nums.get(row["session_id"])
    return label(*fork) if fork else row["title"]


def lineage(conn: sqlite3.Connection, session_id: str, nums: dict[str, ForkTitle]) -> dict:
    """The session this one is a copy of, and its own copies, with the titles the list shows."""
    def titled(rows) -> list[dict]:
        return [{"session_id": r["session_id"], "title": shown(r, nums)}
                for r in rows]

    source = conn.execute(
        "SELECT s.session_id, COALESCE(NULLIF(u.title, ''), s.title) AS title FROM session_forks f "
        "JOIN sessions s ON s.session_id = f.parent_id "
        "LEFT JOIN user_overrides u ON u.session_id = s.session_id WHERE f.session_id=?",
        (session_id,)).fetchall()
    copies = conn.execute(
        "SELECT s.session_id, COALESCE(NULLIF(u.title, ''), s.title) AS title FROM session_forks f "
        "JOIN sessions s ON s.session_id = f.session_id "
        "LEFT JOIN user_overrides u ON u.session_id = s.session_id "
        "WHERE f.parent_id=? ORDER BY f.at, s.session_id", (session_id,)).fetchall()
    found = titled(source)
    return {"forked_from": found[0] if found else None, "forks": titled(copies)}
