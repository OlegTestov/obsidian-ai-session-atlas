"""Codex rollout discovery and transcript reads for the catalog."""
from __future__ import annotations

import hashlib
import os
import re
import sys
import uuid
from collections import defaultdict

from . import agents, catalog, codex_app, codex_parse, codex_procs, codex_rollouts, codex_zst, db, search_journal
from .catalog_contract import CatalogPolicy, Discovery, SourceContext, SourceFacts, SourceRef, missing_root_is_empty
from .messages import msg

source_root = codex_rollouts.codex_home


def discover(context: SourceContext) -> Discovery:
    try:
        entries = os.scandir(context.root)
    except FileNotFoundError:
        return Discovery("complete" if missing_root_is_empty(context) else "unavailable", [])
    except OSError:
        return Discovery("unavailable", [])
    folders = set()
    root_complete = True
    try:
        with entries:
            folders.update(entry.name for entry in entries if entry.name in {"sessions", "archived_sessions"})
    except OSError:
        root_complete = False
    threads, _, complete = codex_rollouts.scan_inventory(context.root, folders=folders)
    if complete:
        codex_zst.prune()
    refs = sorted(SourceRef(agents.CODEX, path) for paths in threads.values() for path in paths)
    return Discovery("complete" if root_complete and complete else "partial", refs)


def read(ref: SourceRef, *, conn, title=None, subagents=(), rollouts=(),
         home=None) -> SourceFacts:
    from . import store

    home = home or source_root()
    path = ref.locator
    parent, converted_at = store.continuation_of(conn, codex_parse.session_id_of(path) or "")
    turns: set = set()             # copied turns across segments and subagents count once
    facts = codex_parse.parse_group(path, rollouts, title=title, continued_from=parent, home=home,
                                   copied_until=converted_at, turns=turns)
    if not facts.session_id:
        raise ValueError("no thread id in the rollout name or its session_meta")
    children = sorted(codex_rollouts.preferred_copies(subagents, home).values())
    if not facts.sensitive_location:
        facts.sensitive_location = codex_parse.sensitive_copies(set(subagents).difference(children))
    return SourceFacts(facts, (codex_parse.parse_file(p, turns=turns) for p in children))


def _index_head(rollouts, saved, home):
    copies, saved = codex_rollouts.saved_copy(rollouts, saved, home)
    # An orphaned subagent remains searchable on its own, as before.
    return codex_rollouts.select(copies, saved, allow_subagent=True)


def rollout_paths(home):
    return [ref.locator for ref in discover(SourceContext(home)).refs]


def _index_one(conn, ref, st):
    from . import store

    home = source_root()
    sid = codex_parse.session_id_of(ref.locator)
    paths = rollout_paths(home)
    rollouts = [p for p in paths if codex_parse.session_id_of(p) == sid]
    titles, selected, error = codex_parse.catalog_state(home, (sid,) if sid else ())
    known = {row["path"]: row for row in conn.execute("SELECT * FROM sources WHERE session_id=?", (sid,))}
    path = _index_head(rollouts, _saved_path(selected, sid, known, rollouts), home) or ref.locator
    siblings = [p for p in rollouts if p != path]
    subagents = codex_rollouts.codex_subagents(paths).get(path, [])
    title = titles.get(sid)
    sig = _codex_signature(path, None if error else title, siblings + subagents)
    if error:
        title = _stored_title(conn, sid) or title
    store.store_full(conn, path, st if path == ref.locator else os.stat(path), sig, subagents, None,
                    agent=ref.agent, title=title, rollouts=siblings, home=home)


def _codex_signature(path: str, title: str | None, files=()) -> str:
    """File changes and renames in Codex both invalidate the grouped row."""
    sig = catalog.signature(path, files, include_ctime=True) + f"|p:{codex_parse.PARSE_VERSION}"
    return sig + ("|t:" + hashlib.sha1(title.encode()).hexdigest()[:12] if title else "")


def _untitled(sig: str | None) -> str:
    return re.sub(r"\|t:[0-9a-f]{12}$", "", sig or "")


def _saved_path(selected, sid, known, rollouts):
    """Without Codex's own choice, stay on the rollout the catalog already uses."""
    return next((path for path in known if path in rollouts), None) if selected is None else selected.get(sid)


def _stored_title(conn, sid):
    """The title Codex gave earlier, never one derived from the first prompt."""
    row = conn.execute("SELECT title FROM sessions WHERE session_id=? AND title_source='recorded'", (sid,)).fetchone()
    return row["title"] if row else None

def index(conn, discovery, context, run):
    from . import store

    stats = run.stats
    home, full = context.root, context.full
    paths_ = [ref.locator for ref in discovery.refs]
    if not paths_:
        return
    children = codex_rollouts.codex_subagents(paths_)
    folded = {p for subs in children.values() for p in subs}
    threads = defaultdict(list)
    for path in paths_:
        sid = codex_parse.session_id_of(path)
        if path not in folded:
            threads[sid].append(path)
    titles, selected, error = codex_parse.catalog_state(home, threads)
    if error:
        # The raw message can quote a title.
        search_journal.write(db.atlas_home(), "codex_state_unavailable", error=search_journal.error_label(error))
    previous = defaultdict(list)
    for path, row in run.known.items():
        previous[row["session_id"]].append(path)
    for sid, rollouts in threads.items():
        if sid and agents.collision(conn, sid, agents.CODEX):
            continue
        saved = _saved_path(selected, sid, previous[sid], rollouts)
        path = _index_head(rollouts, saved, home)
        if not path:
            run.present.update(previous[sid])
            continue
        run.present.add(path)
        stats["seen"] += 1
        stats["codex"] += 1
        title = titles.get(sid)
        subagents = children.get(path, [])
        siblings = [p for p in rollouts if p != path]
        stats["subagent_files"] += len(subagents)
        # Stored without a title mark, so the next successful read refreshes the title.
        sig = _codex_signature(path, None if error else title, siblings + subagents)
        row = run.known.get(path)
        if not full and (_untitled(row["sig"]) == sig if error and row else not catalog.changed(row, sig)):
            run.stats["skipped"] += 1
            continue
        if error:
            title = _stored_title(conn, sid) or title
        try:
            store.store_full(conn, path, os.stat(path), sig, subagents, None, agent=agents.CODEX,
                             title=title, rollouts=siblings, home=home)
            conn.commit()
            stats["full"] += 1
            stats["indexed"] += 1
        except Exception as exc:
            run.failed(path, exc, sid=sid)


# Find an agent-assigned thread by the launch file mentioned in its first prompt.
CODEX_HANDOFF_NAME = re.compile(r"^launch-[0-9A-Za-z-]{1,8}-[0-9a-f]{12}\.md$")


def handoff_name(sid):
    return f"launch-{sid[:8]}-{uuid.uuid4().hex[:12]}.md"


def after_store(conn, facts):
    """Codex cannot start with a given id, so its launch is registered under a placeholder and
    takes the thread's id once a thread whose first prompt names the launch's handoff file appears."""
    session_id, first_prompt = facts.session_id, facts.first_user_text
    if not first_prompt or conn.execute(
            "SELECT 1 FROM pending_launches WHERE new_session_id=?", (session_id,)).fetchone():
        return
    rows = conn.execute(
        "SELECT new_session_id, handoff_path FROM pending_launches WHERE confirmed_at IS NULL "
        "ORDER BY created_at DESC").fetchall()
    for row in rows:
        path = row["handoff_path"] or ""
        if CODEX_HANDOFF_NAME.match(os.path.basename(path)) and path in first_prompt:
            conn.execute(
                "UPDATE pending_launches SET new_session_id=?, confirmed_at=? WHERE new_session_id=?",
                (session_id, catalog.now(), row["new_session_id"]))
            return


def write_title(_path, session_id: str, title: str) -> tuple[bool, str | None]:
    """Codex renames its own thread (`thread/name/set`); its rollout is never written here.
    Any failure keeps the catalog name and says why."""
    try:
        codex_app.set_thread_name(codex_rollouts.codex_home(), session_id, title)
    except codex_app.CodexError as exc:
        if exc.code == codex_app.METHOD_NOT_FOUND:
            return False, msg("rename.codex_old")
        return False, msg("rename.codex_failed", error=exc)
    return True, None


def _codex_subagents(session_id: str) -> list[str]:
    """The thread's subagent rollouts (theirs too): part of its session, so they go with it."""
    paths = rollout_paths(codex_rollouts.codex_home())
    children = codex_rollouts.codex_subagents(paths)
    return sorted({c for p in paths if codex_parse.session_id_of(p) == session_id
                   for c in children.get(p, [])})


def _codex_running(session_id: str, table: dict | None = None) -> bool:
    from .live_processes import process_table

    return codex_procs.running(session_id, process_table() if table is None else table)


def _delete_in_codex(home: str, session_id: str) -> dict:
    if codex_app.native_codex() is None:
        return {"codex_deleted": False, "codex_error": None}
    try:
        codex_app.delete_thread(home, session_id)
    except codex_app.CodexError as exc:
        return {"codex_deleted": False, "codex_error": msg("delete.codex_failed", error=exc)}
    return {"codex_deleted": True, "codex_error": None}


def deletion_files(sid):
    from .delete import FileDeletion

    found = [("rollout", p) for p in codex_procs.all_rollouts(sid)]
    found += [("rollout_subagent", p) for p in _codex_subagents(sid)]
    notes = [msg("delete.codex_by_codex" if codex_app.native_codex() else "delete.codex_app_note")]
    return FileDeletion(codex_rollouts.codex_home(), found, _codex_running(sid), notes,
                        "delete.outside_codex", _delete_in_codex)


def before_pass(conn, _ctx):
    catalog.rescan_copies(conn, "codex_copies_scanned", agents.CODEX, codex_rollouts.is_codex_fork_head)


def command_catalog():
    from . import codex_commands

    return {"commands": codex_commands.all_commands(), "models": codex_commands.models()}


def live_transcript(conn, sid, projects_root, sessions_dir, table, *, indexed):
    from .cards import catalog_transcript

    path = codex_procs.selected_rollout(sid, table=table)
    if not indexed:
        return path or codex_procs.find_rollout(sid)
    return path or catalog_transcript(conn, sid, agents.CODEX) or codex_procs.find_rollout(sid)


N = agents.Native
def launch_argv(intent, executable, _defaults):
    from .launch_argv import prompt_word

    if intent.mode in ("resume", "fork"):
        return [executable, intent.mode, intent.sessionId]
    return [executable, *([prompt_word(intent.prompt)] if intent.prompt.strip() else [])]


def feed_records(fh, lines, start, with_events, first_prompt):
    from . import codex_feed, feed_seek

    prior = (lambda: feed_seek.inside_codex_task(fh, start)) if start and not with_events else None
    return codex_feed.records(lines, prior, first_prompt=first_prompt)



def conversion(cwd):
    from . import convert_write as writer

    home = source_root()

    def prepare(messages, at):
        sid = writer.uuid7()
        path = writer.codex_path(home, sid, at)
        text = writer.serialize(writer.codex_records(messages, sid, cwd, at, writer.codex_provider(home)))
        return writer.Draft(sid, path, lambda title: writer.write_new(path, text), write_title)

    return writer.Destination(os.path.join(home, "sessions"), prepare)


agents.register(
    agents.CODEX, sys.modules[__name__],
    # Grouping needs both inventories to find a subagent's parent and a thread's segments.
    catalog=CatalogPolicy(index_partial=False, hold_partial_recovery=True, before_pass=before_pass,
                                 counters=("codex",)),
    launch_argv=launch_argv,
    modes={"commands": "terminal", "liveSource": "tab", "cost": "table"},
    index_one=_index_one,
    commands=command_catalog,
    rename=N("actions", "rename_session"),
    write_title=write_title,
    delete=N("delete", "delete_session"),
    delete_preview=N("delete", "footprint"),
    deletion_files=deletion_files,
    handoff=handoff_name,
    after_store=after_store,
    terminal_launch=N("actions", "open_in_terminal"),
    stop_for_move=N("codex_live", "move_owner"),
    restore_candidate=N("codex_live", "restore_candidate"), list_live=N("codex_live", "poll_live"),
    live_transcript=live_transcript,
    feed_page=N("feed", "feed_page"), feed_records=feed_records, feed_lineage=N("codex_rollouts", "lineage"),
    feed_goal=N("feed_seek", "has_goal"), decode_prompt=N("codex_feed", "prompt_record"),
    seek_prompt=N("feed_seek", "codex_prompt"),
    seek_event_prompt=N("feed_seek", "_codex_record_prompt"),
    touched_files=N("codex_feed", "session_files"), limits=N("codex_live", "limits"),
    reply_cost=N("openai_costs", "reply_cost"),
    activity_price=N("openai_costs", "activity_cost"),
    ai_model=N("codex_exec", "model_for"),
    convert_reader=N("convert_read", "read_codex"), convert_writer=conversion,
    parse_session=N("codex_parse", "parse_lineage"),
    card_excerpt=N("codex_parse", "card_excerpt"),
)
