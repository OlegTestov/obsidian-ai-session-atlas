"""Claude Code file discovery and transcript reads for the catalog."""
from __future__ import annotations

import glob
import json
import os
import re
import sqlite3
import sys
import time

from . import agents, catalog, costs, paths, search_rows, store
from .catalog_contract import CatalogPolicy, Discovery, SourceContext, SourceFacts, SourceRef, missing_root_is_empty
from .messages import msg


def card_excerpt(path, sid):
    from . import card_excerpt as excerpts, parse

    return excerpts.read(parse.parse_file, path, sid, (path,))


def source_root():
    return os.environ.get("ATLAS_PROJECTS_ROOT") or os.path.join(paths.claude_dir(), "projects")


def discover(context: SourceContext) -> Discovery:
    refs = []
    try:
        projects = os.scandir(context.root)
    except FileNotFoundError:
        return Discovery("complete" if missing_root_is_empty(context) else "unavailable", [])
    except OSError:
        return Discovery("unavailable", [])
    status = "complete"
    try:
        with projects:
            for project in projects:
                if project.name.startswith(".") or "session-atlas-runner" in project.name:
                    continue
                try:
                    if project.is_dir():
                        with os.scandir(project.path) as entries:
                            refs.extend(SourceRef(agents.CLAUDE, entry.path) for entry in entries
                                        if not entry.name.startswith(".") and entry.name.endswith(".jsonl"))
                except OSError:
                    status = "partial"
    except OSError:
        status = "partial"
    return Discovery(status, sorted(refs))


def read(ref: SourceRef, *, conn, title=None, subagents=(), checkpoint=None) -> SourceFacts:
    from . import parse

    path = ref.locator
    session_id = os.path.splitext(os.path.basename(path))[0]
    if checkpoint is not None:
        facts = parse.parse_tail(path, checkpoint)
        facts.session_id, facts.source_path = session_id, path
        return SourceFacts(facts)
    parent, handed_over = store.continuation_of(conn, session_id)
    facts = parse.parse_file(path, session_id, continued_from=parent, copied_until=handed_over)
    return SourceFacts(facts, (parse.parse_file(p, session_id) for p in subagents))


def _index_one(conn, ref, st):
    store.store_full(conn, ref.locator, st, catalog.signature(ref.locator, []), [], "", agent=ref.agent)


def index(conn, discovery, context, run):
    stats = run.stats
    full = context.full
    outdated_paths = {row[0] for row in conn.execute(
        "SELECT path FROM parse_state WHERE version<>?", (store.STATE_VERSION,))}
    collisions = set()
    for ref in discovery.refs:
        path = ref.locator
        stats["seen"] += 1
        session_id = os.path.splitext(os.path.basename(path))[0]
        if session_id in collisions:
            continue
        if agents.collision(conn, session_id, ref.agent):
            collisions.add(session_id)
            continue
        run.present.add(path)
        try:
            st = os.stat(path)
            subagents = discover_subagents(path)
            stats["subagent_files"] += len(subagents)
            sig = catalog.signature(path, subagents)
            source = run.known.get(path)
            stale = path in outdated_paths
            if not (full or stale or catalog.changed(source, sig)):
                run.stats["skipped"] += 1
                continue
            sub_sig = catalog.files_signature(subagents)
            # An appended file is read from where the last pass stopped; otherwise in full.
            if full or stale or source is None \
                    or not store.store_tail(conn, path, st, sig, sub_sig):
                if run.paced and not (full or stale) and source is not None and _deferred(conn, session_id):
                    stats["deferred"] += 1        # its sources row is kept: seen as changed again
                    continue
                started = time.monotonic()
                store.store_full(conn, path, st, sig, subagents, sub_sig, agent=ref.agent)
                _note_cost(conn, session_id, time.monotonic() - started)   # same transaction
                stats["full"] += 1
            else:
                stats["tail"] += 1
            conn.commit()
            stats["indexed"] += 1
        except Exception as exc:
            run.failed(path, exc, sid=session_id, retry=path not in outdated_paths, ignore_missing=True)
    if discovery.status == "partial":
        _relink_continuations(conn, context, run)


# A live session with subagents cannot be read on from the last offset when a subagent file
# changed: it is parsed in full. For a large one (644 MB with 260 subagents: ~60 s) that would
# repeat every pass while its agents work, so it waits a multiple of what its last full parse took.
FULL_COST_MIN_S = 5.0        # a cheaper full parse is never put off
FULL_SPACING = 10            # put off for at most this many times its last cost…
FULL_SPACING_MAX_S = 900.0   # …and never longer than this


def _clock() -> float:
    return time.time()       # wall clock: each pass is a new process


def _deferred(conn: sqlite3.Connection, session_id: str) -> bool:
    row = conn.execute("SELECT full_s, at FROM index_costs WHERE session_id=?", (session_id,)).fetchone()
    if row is None or row[0] < FULL_COST_MIN_S:
        return False
    # A clock set back must not stretch the wait: the time since is never negative.
    return 0 <= _clock() - row[1] < min(FULL_SPACING * row[0], FULL_SPACING_MAX_S)


def _note_cost(conn: sqlite3.Connection, session_id: str, seconds: float) -> None:
    conn.execute("INSERT OR REPLACE INTO index_costs VALUES (?,?,?)", (session_id, seconds, _clock()))


REPRICE_BATCH = 200          # sessions per pass, newest first: about 30 s of parsing, so a long backlog
                             # does not hold the writer lock for minutes (the update button waits on it)


def _reread_newly_priced(conn: sqlite3.Connection) -> None:
    """Replies stored without a price whose model has one now (an update added it, or an older process
    still running stored them) get it by reading their sessions again: the database keeps no 5-minute /
    1-hour split of a cache write. The sources stay, so a vanished file is still purged."""
    models = [m for (m,) in conn.execute("SELECT DISTINCT a.model FROM activity a JOIN sessions s USING (session_id) "
              "WHERE a.cost IS NULL AND a.model IS NOT NULL AND s.agent = 'claude'")
              if costs.price_for(m) is not None]
    if not models:
        return
    marks = ",".join("?" * len(models))
    stale = (f"SELECT session_id FROM activity WHERE cost IS NULL AND model IN ({marks}) "
             f"AND session_id IN (SELECT session_id FROM sessions WHERE agent='claude') "
             f"GROUP BY session_id ORDER BY MAX(ts) DESC LIMIT {int(REPRICE_BATCH)}")
    with search_rows.writing(conn):      # a write outside the marker would look like an old indexer's
        conn.execute(f"UPDATE sources SET sig = NULL WHERE sig IS NOT NULL AND session_id IN ({stale})", models)
        conn.execute(f"DELETE FROM parse_state WHERE version=? AND session_id IN ({stale})",
                     [store.STATE_VERSION, *models])
    conn.commit()


def _relink_continuations(conn: sqlite3.Connection, _ctx, run) -> None:
    """A job indexed before its parent's `continued-in` was seen still holds the copied history:
    read it again now that the hand-over time is known."""
    rows = conn.execute(
        """SELECT c.child_id, s.source_path FROM session_continuations c
             JOIN sessions s ON s.session_id = c.child_id
            WHERE s.continued_from IS NOT c.session_id AND s.agent = 'claude'""").fetchall()
    for row in {r["child_id"]: r for r in rows}.values():
        path = row["source_path"]
        try:
            st = os.stat(path)
            subagents = discover_subagents(path)
            store.store_full(conn, path, st, catalog.signature(path, subagents), subagents,
                             catalog.files_signature(subagents), agent=agents.CLAUDE)
            conn.commit()
            run.stats["full"] += 1
        except Exception as exc:
            run.failed(path, exc)


def discover_subagents(session_path: str) -> list[str]:
    """A parked conversation's job links the subagents still running at the hand-over to the
    parent's files: those belong to the parent and are indexed there."""
    session_id = os.path.splitext(os.path.basename(session_path))[0]
    folder = os.path.join(os.path.dirname(session_path), session_id, "subagents")
    return sorted(p for p in glob.glob(os.path.join(glob.escape(folder), "*.jsonl"))
                  if not foreign_link(p, folder))


def foreign_link(path: str, folder: str) -> bool:
    if not os.path.islink(path):
        return False
    real = os.path.dirname(os.path.realpath(path))
    return real != os.path.realpath(folder)


FORK_MARK = re.compile(rb'"forkedFrom"|"session_id":\s*"([^"]+)"')
FORK_HEAD_BYTES = 512 << 10   # session metadata and attachments come before the first prompt
_TURN = re.compile(rb'"type":\s*"(?:user|assistant)"')


def _foreign(chunk: bytes, own: bytes) -> bool:
    return any(m.group(1) is None or m.group(1) != own for m in FORK_MARK.finditer(chunk))


def is_copy_head(path: str) -> bool:
    """A Claude Code copy (--fork-session, /branch) starts with the source's records: its first
    prompt or reply names another session. Reading stops there, and never goes past the head."""
    own = os.path.splitext(os.path.basename(path))[0].encode()
    seen = 0
    try:
        with open(path, "rb") as fh:
            while seen < FORK_HEAD_BYTES:
                raw = fh.readline(FORK_HEAD_BYTES - seen)
                if not raw:
                    return False
                seen += len(raw)
                turn = _TURN.search(raw)
                if turn or FORK_MARK.search(raw):
                    if _foreign(raw, own):
                        return True
                    if turn and raw.endswith(b"\n"):
                        return False
    except OSError:
        return False
    return False


def write_title(path, sid, title):
    try:
        line = json.dumps({"type": "custom-title", "customTitle": title, "sessionId": sid},
                          ensure_ascii=False) + "\n"
        # One append so a live writer cannot interleave part of this record.
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(line)
    except OSError as exc:
        return False, msg("rename.append_failed", error=exc)
    return True, None


def _claude_paths(home: str, session_id: str) -> list[tuple[str, str]]:
    home = glob.escape(home)
    sid = glob.escape(session_id)
    found = [("transcript", p) for p in glob.glob(os.path.join(home, "projects", "*", sid + ".jsonl"))]
    found += [("subagents", p) for p in glob.glob(os.path.join(home, "projects", "*", sid)) if os.path.isdir(p)]
    for kind, pattern in (("file_history", ("file-history", sid)), ("session_env", ("session-env", sid)),
                          ("tasks", ("tasks", sid)), ("todos", ("todos", sid + "-*.json"))):
        found += [(kind, p) for p in glob.glob(os.path.join(home, *pattern))]
    return found


def is_running(session_id: str, sessions_dir: str | None = None, table: dict | None = None) -> bool:
    from . import claude_live, live_processes

    table = live_processes.process_table() if table is None else table
    for data in claude_live._read_files(sessions_dir or claude_live.session_directory()):
        if str(data.get("sessionId")) == session_id and live_processes._alive(
                data["pid"], data.get("procStart"), table):
            return True
    return False


def deletion_files(sid):
    from .delete import FileDeletion

    home = os.path.dirname(os.path.abspath(source_root()))
    return FileDeletion(home, _claude_paths(home, sid), is_running(sid), [])


def attach_resume(conn, cwd, sid):
    from . import jobs

    job = jobs.live_job(conn, sid)
    if job:
        cwd = cwd or (job["cwd"] if job["cwd"] and os.path.isdir(job["cwd"]) else None)
        return jobs.attach_launch(cwd, job["job_id"]), cwd
    return None


def before_pass(conn, ctx):
    if ctx.peers_complete:
        _reread_newly_priced(conn)
    catalog.rescan_copies(conn, "copies_scanned", agents.CLAUDE, is_copy_head)


def command_catalog():
    from . import commands

    return {"commands": commands.all_commands()}


N = agents.Native
def launch_argv(intent, executable, _defaults):
    from .launch_argv import prompt_word

    if intent.mode == "attach":
        return [executable, "attach", intent.jobId]
    if intent.mode in ("resume", "fork"):
        return [executable, "--resume", intent.sessionId] + (["--fork-session"] if intent.mode == "fork" else [])
    prompt = [prompt_word(intent.prompt)] if intent.prompt else []
    return [executable, "--session-id", intent.sessionId or "", *prompt]


def conversion(cwd):
    import uuid

    from . import convert_write as writer

    try:
        folder = writer.claude_folder(source_root(), cwd)
    except writer.ConvertError:
        raise writer.ConvertError(msg("convert.long_folder")) from None

    def prepare(messages, at):
        sid = str(uuid.uuid4())
        path = os.path.join(folder, sid + ".jsonl")
        text = writer.serialize(writer.claude_records(messages, sid, cwd, None, at))

        def publish(title):
            trailer = writer.serialize([writer.claude_title(sid, title)]) if title else ""
            writer.write_new(path, text + trailer)

        return writer.Draft(sid, path, publish)

    return writer.Destination(folder, prepare)


agents.register(
    agents.CLAUDE, sys.modules[__name__],
    catalog=CatalogPolicy(parser_revision=store.STATE_VERSION, legacy_revision_key="claude_parser_revision",
                                 before_pass=before_pass, after_pass=_relink_continuations),
    launch_argv=launch_argv,
    modes={"commands": "terminal", "liveSource": "tab", "cost": "table"},
    index_one=_index_one,
    commands=command_catalog,
    rename=N("actions", "rename_session"),
    write_title=write_title,
    delete=N("delete", "delete_session"),
    delete_preview=N("delete", "footprint"),
    deletion_files=deletion_files,
    handoff=lambda sid: f"launch-{sid[:8]}.md",
    attach_resume=attach_resume,
    terminal_launch=N("actions", "open_in_terminal"),
    stop_for_move=N("claude_live", "move_owner"),
    list_live=N("claude_live", "list_live"), background_jobs=N("claude_live", "background_jobs"),
    plan_text=N("plans", "plan_text"),
    live_transcript=N("claude_live", "_claude_live_transcript"),
    feed_page=N("feed", "feed_page"), decode_prompt=N("feed_seek", "_claude_record"),
    seek_prompt=N("feed_seek", "claude_prompt"),
    touched_files=N("touched", "claude_files"),
    limits=lambda *, live: N("limits", "read_limits").resolve()(),
    reply_cost=N("costs", "message_cost"),
    convert_reader=N("convert_read", "read_claude"), convert_writer=conversion,
    parse_session=N("parse", "parse_file"),
    card_excerpt=card_excerpt,
    inferred_fork_parent=lambda facts: facts.copied_from,
)
