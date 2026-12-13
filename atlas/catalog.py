"""Coordinate catalog passes and provide the file adapter toolkit."""
from __future__ import annotations

import os
import sqlite3
import sys
from datetime import datetime, timezone

from . import agents, db, search_rows, store
from .catalog_contract import Discovery, SourceContext


class CatalogRun:
    """Shared bookkeeping under the writer lock. Only complete kinds authorize removal."""

    def __init__(self, conn, paced, policies):
        self.conn = conn
        self.paced = paced
        self.known = {}
        self.present = set()
        self.protected = set()
        self.state = {}
        self.stats = dict.fromkeys(("seen", "indexed", "skipped", "removed", "errors",
                                    "subagent_files", "full", "tail", "deferred"), 0)
        self.stats.update(dict.fromkeys((counter for p in policies.values() for counter in p.counters), 0))

    def keep_session(self, sid: str) -> None:
        self.present.update(row[0] for row in self.conn.execute(
            "SELECT path FROM sources WHERE session_id=?", (sid,)))

    def failed(self, path: str, exc: Exception, *, sid=None, retry=True, ignore_missing=False) -> None:
        self.conn.rollback()
        if sid is not None:
            self.keep_session(sid)
        if ignore_missing and isinstance(exc, FileNotFoundError):
            return
        self.stats["errors"] += 1
        print(f"atlas index: {path}: {type(exc).__name__}: {exc}", file=sys.stderr)
        if retry:
            retry_full(self.conn, path)


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _state_key(kind):
    return "catalog_state:" + kind


def adapter_state(conn, kind, legacy=None):
    state = db.get_meta(conn, _state_key(kind))
    return legacy(conn) if state is None and legacy else state


def source_context(conn, kind, root, full, policy):
    previous, signatures = set(), {}
    state = adapter_state(conn, kind, policy.legacy_state)
    if policy.discover_last:
        for path, locator, sig in conn.execute(
                "SELECT sessions.source_path, sources.path, sources.sig FROM sessions "
                "LEFT JOIN sources USING(session_id) WHERE sessions.agent=?", (kind,)):
            previous.add(path)
            if locator is not None:
                signatures[locator] = sig
    return SourceContext(os.fspath(root), db.get_meta(conn, "source_root:" + kind),
                                full, frozenset(previous), signatures, state)


def _discover(adapter, kind, context, run):
    try:
        discovery = adapter.discover(context)
    except Exception as exc:
        run.stats["errors"] += 1
        print(f"atlas index: {kind} discovery: {type(exc).__name__}: {exc}", file=sys.stderr)
        return Discovery("unavailable", [])
    if discovery.status == "partial":
        run.stats["errors"] += 1
    if discovery.state is not None:
        run.state[kind] = discovery.state
    return discovery


def stale_revisions(conn, policies):
    changed_kinds = {}
    for kind, policy in policies.items():
        if policy.parser_revision is None:
            continue
        key = "parser_revision:" + kind
        version = db.get_meta(conn, key)
        if version is None and policy.legacy_revision_key:
            version = db.get_meta(conn, policy.legacy_revision_key)
        if version != str(policy.parser_revision):
            changed_kinds[kind] = str(policy.parser_revision)
    return changed_kinds


def changed_roots(conn, roots):
    return {kind for kind, root in roots.items()
            if (previous := db.get_meta(conn, "source_root:" + kind)) is not None
            and previous != os.path.realpath(root)}


def run(conn, roots, *, full, only_if_flagged, paced, rebuild, agent=None):
    policies = {kind: agents.catalog_policy(kind) for kind in agents.all()}
    batch = CatalogRun(conn, paced, policies)
    # A legacy writer can invalidate the lookup even when source signatures match.
    with search_rows.writing(conn):
        db.ensure_activity_schema(conn)
        if rebuild:
            search_rows.repair(conn)
        recovery, generation = conn.execute(
            "SELECT recovery,generation FROM fts_guard WHERE id=1").fetchone()
    pending = bool(recovery) or db.get_meta(conn, "needs_reindex") == "1"
    revisions = stale_revisions(conn, policies)
    roots = {kind: roots.get(kind) or agents.adapter(kind).source_root() for kind in policies}
    changed = changed_roots(conn, roots)
    conn.commit()
    full = full or pending
    if only_if_flagged and not full and not (revisions or changed):
        return batch.stats
    parser_only = only_if_flagged and not full
    kinds = revisions.keys() | changed if parser_only else policies.keys()
    if agent is not None:
        kinds = {agent}
    owners = dict(conn.execute("SELECT source_path, agent FROM sessions"))
    complete, retry = {}, {}
    file_kinds = {kind for kind, policy in policies.items() if not policy.discover_last}
    incomplete = set(policies.keys() - kinds)
    full_blocked = set()

    def settle(kind, ctx, discovery):
        policy = policies[kind]
        if discovery.status == "complete":
            complete[kind] = os.path.realpath(ctx.root)
            return True
        sessions = {row[0] for row in conn.execute("SELECT session_id FROM sessions WHERE agent=?", (kind,))}
        batch.protected.update(sessions)
        if policy.discover_last:
            return False
        if discovery.status == "partial":
            incomplete.add(kind)
            if policy.index_partial:
                if full:
                    retry[kind] = {ref.locator for ref in discovery.refs}
                return True
            if policy.hold_partial_recovery:
                full_blocked.add(kind)
        elif sessions:
            incomplete.add(kind)
            if policy.retry_unavailable:
                if pending:
                    retry[kind] = set()
                else:
                    full_blocked.add(kind)
        return False

    for discover_last in (False, True):
        work = []
        for kind, policy in policies.items():
            if kind not in kinds or policy.discover_last != discover_last:
                continue
            adapter = agents.adapter(kind)
            root = roots[kind]
            ctx = source_context(conn, kind, root, full or kind in changed, policy)
            ctx = ctx._replace(parser_changed=kind in revisions)
            discovery = _discover(adapter, kind, ctx, batch)
            if settle(kind, ctx, discovery):
                work.append((kind, adapter, ctx, discovery))
        if not parser_only:
            for kind, _, ctx, _ in work:
                if kind in complete and (before := policies[kind].before_pass):
                    before(conn, ctx._replace(peers_complete=not incomplete))
        if not discover_last:
            batch.known = {row["path"]: row for row in conn.execute("SELECT * FROM sources")}
        for kind, adapter, ctx, discovery in work:
            adapter.index(conn, discovery, ctx, batch)
            if kind in complete and (after := policies[kind].after_pass):
                after(conn, ctx, batch)

    for kind in revisions.keys() & kinds:
        db.set_meta(conn, "parser_revision:" + kind, revisions[kind])
    _remove_absent(conn, batch, incomplete, owners)
    if rebuild:
        _remove_untracked(conn, complete.keys() & file_kinds, batch.present)
    for kind, root in complete.items():
        db.set_meta(conn, "source_root:" + kind, root)
    for kind, state in batch.state.items():
        db.set_meta(conn, _state_key(kind), state)
    db.set_meta(conn, "indexed_through", now())
    with search_rows.writing(conn):
        for kind, found in retry.items():
            _retry_unseen(conn, kind, found, policies[kind].parser_revision)
        if agent is None and full and not full_blocked:
            conn.execute("UPDATE fts_guard SET recovery=0 WHERE id=1 AND generation=?", (generation,))
        remaining = conn.execute("SELECT recovery FROM fts_guard WHERE id=1").fetchone()[0]
        if agent is None:
            db.set_meta(conn, "needs_reindex", "1" if remaining or (full and full_blocked) else "0")
    conn.commit()
    return batch.stats


def _retry_unseen(conn, kind, found, revision):
    # Restoring access may leave file signatures unchanged. Keep a moved session's new checkpoint.
    sources = [(path, sid) for path, sid in conn.execute(
        "SELECT sources.path, sources.session_id FROM sources JOIN sessions USING (session_id) "
        "WHERE sessions.agent=?", (kind,)) if path not in found]
    conn.executemany("UPDATE sources SET sig=NULL WHERE path=? AND session_id=?", sources)
    conn.executemany("DELETE FROM parse_state WHERE path=? AND session_id=? AND (? IS NULL OR version=?)",
                     ((path, sid, revision, revision) for path, sid in sources))


def _remove_absent(conn, run, incomplete, owners):
    for path, row in run.known.items():
        sid = row["session_id"]
        if path not in run.present and sid not in run.protected \
                and (not incomplete or (path in owners and owners[path] not in incomplete)):
            moved = conn.execute("SELECT 1 FROM sources WHERE session_id=? AND path<>?", (sid, path)).fetchone()
            with search_rows.writing(conn):
                if not moved:
                    purge(conn, sid)
                conn.execute("DELETE FROM sources WHERE path=?", (path,))
            run.stats["removed"] += 1


def _remove_untracked(conn, inventoried, present):
    # A legacy catalog can contain sessions whose sources were already lost.
    rows = conn.execute("SELECT session_id, source_path, agent FROM sessions WHERE NOT EXISTS ("
                        "SELECT 1 FROM sources WHERE sources.session_id=sessions.session_id)").fetchall()
    for sid, path, kind in rows:
        if kind in inventoried and path not in present:
            purge(conn, sid)


def signature(session_path: str, subagents: list[str], *, include_ctime=False) -> str:
    """Signature of a session together with its subagents: a change to any file refreshes the parent."""
    return files_signature([session_path, *subagents], include_ctime=include_ctime)


def files_signature(paths: list[str], *, include_ctime=False) -> str:
    parts = []
    for path in paths:
        try:
            st = os.stat(path)
        except FileNotFoundError:
            continue
        changed = f":{st.st_ctime_ns}" if include_ctime else ""
        parts.append(f"{os.path.basename(path)}:{st.st_ino}:{st.st_size}:{st.st_mtime_ns}{changed}")
    return "|".join(parts)


def changed(row: sqlite3.Row | None, sig: str) -> bool:
    """The file is reread in full on any mismatch: parsing one file takes milliseconds."""
    return row is None or row["sig"] != sig


def purge(conn: sqlite3.Connection, session_id: str) -> None:
    store.purge(conn, session_id, gone=True)
    conn.execute("DELETE FROM index_costs WHERE session_id=?", (session_id,))


def retry_full(conn: sqlite3.Connection, path: str) -> None:
    """A broken source must not repeat the whole recovery. Retry just it, even after chmod only.

    Forget the tail checkpoint too: missing turns in an old catalog need a full parse when the
    source becomes readable again. Authoritative and paid data remain untouched.
    """
    with search_rows.writing(conn):
        row = conn.execute("SELECT session_id FROM sources WHERE path=?", (path,)).fetchone()
        if row:
            conn.execute("UPDATE sources SET sig=NULL WHERE path=?", (path,))
            conn.execute("DELETE FROM parse_state WHERE session_id=? AND version=?",
                         (row["session_id"], store.STATE_VERSION))
    conn.commit()


def rescan_copies(conn, marker, kind, is_copy):
    """Populate lineage for transcripts indexed before their parser understood forks."""
    if db.get_meta(conn, marker) == "1":
        return
    for row in conn.execute("SELECT source_path FROM sessions WHERE agent=?", (kind,)).fetchall():
        if is_copy(row["source_path"]):
            retry_full(conn, row["source_path"])
    db.set_meta(conn, marker, "1")
    conn.commit()
