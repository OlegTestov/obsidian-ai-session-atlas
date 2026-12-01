"""User-owned card layouts, stored outside the rebuildable session index."""
from __future__ import annotations

import errno
import fcntl
import json
import logging
import os
import shutil
import tempfile
import time
from contextlib import ExitStack, contextmanager
from hashlib import sha256
from pathlib import Path
from threading import Lock
from uuid import UUID, uuid4, uuid5

from .db import atlas_home
from .workspace_model import BUILD, migrate, positions, read_snapshot

RECOVERY_TTL_SECONDS = 600
_LOG = logging.getLogger("atlas.workspaces")
_LOCK = Lock()
_pending: tuple[tuple, str, int] | None = None
_warned = None
_lock_warned = False


def _migration(path):
    candidates = [path.with_name("workspaces.json"), path.with_name("workspaces.json.bak")]
    for index, source in enumerate(candidates):
        try:
            result = migrate(source)
        except (FileNotFoundError, ValueError, RecursionError):
            continue
        if index:
            result["recovery"] = "restored"
        return result
    if any(source.exists() for source in candidates):
        return {"revision": 0, "boards": [], "build": BUILD, "recovery": "reset"}
    return None


def _sync_directory(directory: Path) -> None:
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        try:
            os.fsync(fd)
        except OSError as error:
            if error.errno not in (errno.EINVAL, errno.ENOTSUP, errno.EBADF):
                raise
    finally:
        os.close(fd)


def _write(path: Path, value: dict, *, damaged=()) -> None:
    with ExitStack() as rollback, tempfile.NamedTemporaryFile(
        dir=path.parent, prefix=".workspaces-", delete=False,
    ) as output:
        temporary = Path(output.name)
        try:
            output.write(json.dumps(value, ensure_ascii=False).encode("utf-8"))
            output.flush()
            os.fsync(output.fileno())
            for source in damaged:
                _quarantine(path, source, rollback)
            if damaged:
                _sync_directory(path.parent)
            os.replace(temporary, path)
            # The original data now lives in quarantine, even if the final directory sync fails.
            rollback.pop_all()
            _sync_directory(path.parent)
        finally:
            temporary.unlink(missing_ok=True)


def _quarantine(primary: Path, source: Path, rollback: ExitStack) -> None:
    digest = sha256(source.read_bytes()).hexdigest()
    destination = primary.with_name(f"{primary.name}.corrupt-{digest}")
    if destination.exists():
        return
    partial = destination.with_name(f"{destination.name}.{uuid4().hex}.tmp")
    try:
        # Copying leaves the source's stat identity intact if replacement fails; a crash leaves only a temp file.
        shutil.copy2(source, partial)
        with partial.open("rb") as copy:
            os.fsync(copy.fileno())
        os.replace(partial, destination)
    finally:
        partial.unlink(missing_ok=True)
    rollback.callback(destination.unlink, missing_ok=True)


def _clear_recovery(value: dict) -> bool:
    value.pop("recovered_at", None)
    return value.pop("recovery", None) is not None


def _read_candidate(path: Path, damaged: list) -> dict | None:
    try:
        return read_snapshot(path)
    except (ValueError, RecursionError):
        damaged.append(path)
    except FileNotFoundError:
        pass


def _stamp(path: Path) -> tuple | None:
    try:
        info = path.stat()
    except FileNotFoundError:
        return None
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _load(path: Path, backup: Path, *, write_back=True, allow_read_only=False) -> dict:
    global _pending, _warned
    damaged = []
    current = _read_candidate(path, damaged)
    if current is None and not damaged and not backup.exists():
        current = _migration(path)
    migrated = current is not None and "generation" not in current
    if current is not None and not migrated:
        _pending = None
        return current
    if current is None:
        current = _read_candidate(backup, damaged)
        if current is not None:
            current["recovery"] = "restored"
        else:
            current = {"revision": 0, "boards": [], "build": BUILD}
            if damaged:
                current["recovery"] = "reset"

    # One workspace store per server. Keep its first observation until the files change or it persists.
    identity = path, _stamp(path), _stamp(backup), current.get("recovery")
    if not path.exists() and not backup.exists():
        identity += tuple(_stamp(path.with_name(name)) for name in ("workspaces.json", "workspaces.json.bak"))
    if _pending is None or _pending[0] != identity:
        _pending = identity, uuid4().hex, int(time.time())
    _, generation, recovered_at = _pending
    current["generation"] = generation
    if migrated:
        for board, index, slot in positions(current["boards"]):
            slot["item"] = uuid5(UUID(generation), f"{board['id']}:{index}").hex
    if "recovery" in current:
        current["recovered_at"] = recovered_at
    if not write_back:
        return current

    try:
        _write(path, current, damaged=damaged)
        if backup in damaged:
            backup.unlink()
            _sync_directory(backup.parent)
    except OSError as error:
        if not allow_read_only:
            raise
        if _pending[0] != _warned:
            _warned = _pending[0]
            _LOG.warning("Could not persist the loaded workspace layout: %s", error)
    else:
        _pending = None
    return current


@contextmanager
def _locked_paths(*, allow_read_only=False):
    home = Path(atlas_home())
    # The in-process lock also protects the pending generation when the volume cannot flock.
    global _lock_warned
    with _LOCK, ExitStack() as stack:
        writable = True
        try:
            lock = stack.enter_context(open(home / "workspaces.lock", "ab"))
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
            _lock_warned = False
        except OSError as error:
            if not allow_read_only:
                raise
            writable = False
            if not _lock_warned:
                _lock_warned = True
                _LOG.warning("Could not lock the workspace layout for write-back: %s", error)
        yield home / "workspaces-v2.json", home / "workspaces-v2.json.bak", writable
