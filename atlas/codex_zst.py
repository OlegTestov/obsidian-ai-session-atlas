"""Codex can compress idle rollouts to `.jsonl.zst`. Atlas reads them through a decompressed copy.

The `.zst` path stays the session's source: discovery, change checks and actions use it. Readers that
seek by byte offsets open `local(path)`, a plain JSONL copy in Atlas's cache, made once per file state.
"""
from __future__ import annotations

import contextlib
import hashlib
import os
import shutil
import subprocess
import tempfile

from . import db

SUFFIX = ".jsonl.zst"
CACHE = "codex-unpacked"
# Homebrew and MacPorts folders: a GUI-launched service often has neither on PATH.
ZSTD_CANDIDATES = ("/opt/homebrew/bin/zstd", "/usr/local/bin/zstd", "/opt/local/bin/zstd")


class Unavailable(OSError):
    """No zstd decoder: neither Python 3.14+ `compression.zstd` nor a `zstd` program."""


def compressed(path: str) -> bool:
    return path.endswith(SUFFIX)


def _cache_root() -> str:
    return os.path.join(db.atlas_home(), CACHE)


def _key(path: str) -> str:
    return hashlib.sha256(os.path.abspath(path).encode("utf-8", "surrogatepass")).hexdigest()[:24]


def _zstd_program() -> str | None:
    found = shutil.which("zstd")
    if found:
        return found
    return next((p for p in ZSTD_CANDIDATES if os.access(p, os.X_OK)), None)


def available() -> bool:
    try:
        from compression import zstd  # noqa: F401  (Python 3.14+)
        return True
    except ImportError:
        return _zstd_program() is not None


def _decompress(source: str, target) -> None:
    try:
        from compression import zstd
    except ImportError:
        zstd = None
    if zstd is not None:
        with zstd.open(source, "rb") as src:
            shutil.copyfileobj(src, target, 1 << 20)
        return
    program = _zstd_program()
    if program is None:
        raise Unavailable(f"no zstd decoder for {source}")
    try:
        subprocess.run([program, "-dcq", "--", source], stdout=target, stderr=subprocess.DEVNULL,
                       stdin=subprocess.DEVNULL, check=True)
    except subprocess.CalledProcessError as exc:
        raise OSError(f"zstd could not decompress {source}") from exc


def local(path: str) -> str:
    """A readable plain JSONL path: the path itself, or a cached copy of a compressed rollout."""
    if not compressed(path):
        return path
    st = os.stat(path)
    folder = os.path.join(_cache_root(), _key(path))
    stamp = f"{st.st_size}-{st.st_mtime_ns}-{st.st_ino}"
    # Keep the rollout's own name: readers take the thread and rollout IDs from it.
    target = os.path.join(folder, stamp, os.path.basename(path)[:-len(".zst")])
    if os.path.isfile(target):
        return target
    os.makedirs(os.path.dirname(target), mode=0o700, exist_ok=True)
    # Written first, so prune() never takes a copy in progress for an orphan.
    with open(os.path.join(folder, "source"), "w", encoding="utf-8") as fh:
        fh.write(os.path.abspath(path))
    fd, temporary = tempfile.mkstemp(dir=os.path.dirname(target), prefix=".unpack-")
    try:
        with os.fdopen(fd, "wb") as out:
            _decompress(path, out)
        os.replace(temporary, target)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(temporary)
        raise
    for name in os.listdir(folder):   # an older state of the same file is no longer read
        if name not in (stamp, "source"):
            shutil.rmtree(os.path.join(folder, name), ignore_errors=True)
    return target


def prune() -> int:
    """Drop copies whose compressed source is gone: Codex removed it or decompressed it back."""
    root, removed = _cache_root(), 0
    try:
        names = os.listdir(root)
    except OSError:
        return 0
    for name in names:
        folder = os.path.join(root, name)
        try:
            with open(os.path.join(folder, "source"), encoding="utf-8") as fh:
                source = fh.read()
        except OSError:
            source = ""
        if not source or not os.path.exists(source):
            shutil.rmtree(folder, ignore_errors=True)
            removed += 1
    return removed


def unreadable(home: str) -> int:
    """Compressed rollouts the catalog cannot read here: 0 whenever a decoder exists."""
    if available():
        return 0
    from . import codex_rollouts

    threads, _, _ = codex_rollouts.scan_inventory(home)
    return sum(1 for paths in threads.values() for path in paths if compressed(path))
