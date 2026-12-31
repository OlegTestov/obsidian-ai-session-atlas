"""Read Antigravity CLI's summary index and user-facing transcript, never its private state."""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
import stat
import sys
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import unquote, urlsplit

from . import agent_resolver, agents, catalog, store
from .catalog_contract import CatalogPolicy, Discovery, SourceFacts, SourceRef, missing_root_is_empty

KIND = agents.ANTIGRAVITY


def source_root():
    return Path(agent_resolver.data_home(KIND)).absolute()


def transcript(root, sid):
    return root / "brain" / sid / ".system_generated" / "logs" / "transcript.jsonl"


def _local_folder(raw):
    try:
        values = json.loads(raw)
        if isinstance(values, list) and values and isinstance(values[0], str):
            uri = urlsplit(values[0])
            folder = unquote(uri.path)
            if (uri.scheme == "file" and uri.netloc in ("", "localhost") and os.path.isabs(folder)
                    and not any(ord(c) < 32 for c in folder)):
                return folder
    except (ValueError, TypeError):
        pass
    return None


def _persisted(root, sid):
    native = root / "conversations" / (sid + ".db")
    path = transcript(root, sid)
    for entry in (native, path):
        if entry.resolve(strict=True) != root.resolve() / entry.relative_to(root) or not entry.is_file():
            raise FileNotFoundError
    return path


def _state(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("Unexpected summary file")
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _rows(path, immutable):
    uri = path.as_uri() + "?mode=ro" + ("&immutable=1" if immutable else "")
    with closing(sqlite3.connect(uri, uri=True, timeout=1)) as db:
        db.execute("PRAGMA query_only=ON")
        return list(db.execute("SELECT conversation_id, title, workspace_uris, parent_conversation_id "
                               "FROM conversation_summaries"))


def _summaries(root):
    path = root / "conversation_summaries.db"
    wal = Path(str(path) + "-wal")
    before = _state(path), _state(wal)
    if before[0] is None:
        raise FileNotFoundError
    if before[1] is None:
        rows = _rows(path, True)
    else:
        # Even a read-only WAL connection may create -shm beside its database.
        # Let SQLite reconstruct that index only in a private disposable directory.
        with TemporaryDirectory(prefix="atlas-summary-") as tmp:
            copy = Path(tmp) / path.name
            shutil.copyfile(path, copy)
            shutil.copyfile(wal, Path(tmp) / wal.name)
            rows = _rows(copy, False)
    if before != (_state(path), _state(wal)):
        raise OSError("Conversation inventory changed during scan")
    return rows


def discover(ctx):
    root = Path(ctx.root)
    refs, info = [], {}
    try:
        rows = _summaries(root)
    except FileNotFoundError:
        return Discovery("complete" if missing_root_is_empty(ctx) else "unavailable", [], {})
    except (OSError, sqlite3.Error, ValueError):
        return Discovery("unavailable", [])
    status = "complete"
    for sid, title, uris, parent in rows:
        if not agents.valid_id(KIND, sid):
            continue
        # agy clean can leave brain artifacts behind after deleting the conversation.
        try:
            path = _persisted(root, sid)
        except FileNotFoundError:
            continue
        except (OSError, RuntimeError):
            status = "partial"
            continue
        refs.append(SourceRef(KIND, str(path)))
        info[str(path)] = (sid, title if isinstance(title, str) else "", _local_folder(uris), bool(parent))
    return Discovery(status, refs, info)


def read(ref, *, metadata=None, **_):
    from .antigravity_log import project

    return SourceFacts(project(ref.locator, *(metadata or (Path(ref.locator).parents[2].name,))))


def index(conn, discovery, ctx, run):
    for ref in discovery.refs:
        path = ref.locator
        info = discovery.payload[path]
        run.present.add(path)
        run.stats["seen"] += 1
        try:
            st = os.stat(path)
            sig = catalog.signature(path, [], include_ctime=True) + json.dumps(info)
            if not ctx.full and not ctx.parser_changed and not catalog.changed(run.known.get(path), sig):
                run.stats["skipped"] += 1
                continue
            metadata = (*info, *store.continuation_of(conn, info[0]))
            if store.store_full(conn, path, st, sig, [], None, agent=KIND, metadata=metadata) is not None:
                conn.commit()
                run.stats["indexed"] += 1
                run.stats["full"] += 1
        except (OSError, ValueError, sqlite3.Error) as exc:
            run.failed(path, exc, sid=info[0])


def launch_argv(intent, executable, defaults):
    from .launch_argv import prompt_word

    agents.require_mode(KIND, intent.mode)
    if intent.mode == "resume":
        if not agents.valid_id(KIND, intent.sessionId):
            raise ValueError("Expected an Antigravity conversation UUID")
        return [executable, *defaults, "--conversation", intent.sessionId]
    prompt = ["--prompt-interactive", prompt_word(intent.prompt)] if intent.prompt.strip() else []
    return [executable, *defaults, *prompt]


def _current(path, sid):
    try:
        if path and agents.valid_id(KIND, sid) and Path(path) == _persisted(source_root(), sid):
            return path
    except (OSError, RuntimeError):
        pass
    raise FileNotFoundError


def live_transcript(conn, sid, *_args, indexed):
    from .cards import catalog_transcript

    try:
        return _current(catalog_transcript(conn, sid, KIND), sid)
    except FileNotFoundError:
        return None


def validate_workspace(conn, cwd, sid):
    if not cwd or not live_transcript(conn, sid, indexed=True):
        return False
    try:
        _workspace(sid, cwd)
    except FileNotFoundError:
        return False
    return True


def _workspace(sid, expected=None):
    try:
        for key, _, uris, _ in _summaries(source_root()):
            if key == sid:
                folder = _local_folder(uris)
                if (folder and (not expected or folder == expected) and os.path.isdir(folder)
                        and os.path.realpath(folder) == folder):
                    return folder
    except (OSError, sqlite3.Error, ValueError):
        pass
    raise FileNotFoundError


def card_excerpt(path, sid):
    from . import card_excerpt as excerpts
    from .antigravity_log import project

    path = _current(path, sid)
    return excerpts.read(project, path, sid, (path,))


def parse_session(path, sid):
    from .antigravity_log import project

    return project(_current(path, sid), sid)


def convert_reader(path, sid):
    from .antigravity_log import conversation

    path = _current(path, sid)
    folder = _workspace(sid)
    result = conversation(path, sid)
    result.cwd = folder
    return result


def conversion(cwd):
    from .antigravity_write import destination

    return destination(source_root(), cwd)


def catalog_status(conn):
    return {"available": conn.execute("SELECT 1 FROM sessions WHERE agent=? LIMIT 1", (KIND,)).fetchone() is not None}


N = agents.Native
agents.register(
    KIND, sys.modules[__name__], catalog=CatalogPolicy(parser_revision=1),
    list_live=N("antigravity_live", "list_live"), modes={"liveSource": "process"},
    catalog_status=catalog_status, ai_model=N("antigravity_exec", "model_for"),
    launch_argv=launch_argv, terminal_launch=N("actions", "open_in_terminal"),
    card_excerpt=card_excerpt, parse_session=parse_session, convert_reader=convert_reader, convert_writer=conversion,
    validate_workspace=validate_workspace, rename=N("actions", "rename_session"),
    feed_page=N("antigravity_log", "feed_page"), live_transcript=live_transcript,
    touched_files=lambda path: {"cwd": None, "files": []},
)
