"""Schedule and coalesce paced catalog passes in a child process."""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import threading
import time

from . import search_health

# The index catches up on every page open and list request: otherwise the UI shows a catalog
# that is days old until you press "update index". A pass with no changes takes hundredths
# of a second, but a live session is appended constantly and reread in full: 2-5 s.
# Such a pass runs in the background; the response gets current data and a flag to redraw later.
CATCHUP_EVERY = 15.0  # no more often: search sends a request on every keystroke
DUE_RETRY = 3.0       # a due full pass that failed is retried, but not on every request
CATCHUP_WAIT = 0.3    # a fast pass finishes in time; a long one does not block typing
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_catchup_lock = threading.Lock()
_catchup_proc = None
_catchup_at = 0.0
_catchup_after = None


class _Pass:
    """Indexer pass in a separate process: in a thread it holds the GIL, and search during
        the pass answers in 0.5-0.8 s instead of 0.1."""

    def __init__(self, command: list[str] | None = None) -> None:
        env = dict(os.environ, PYTHONPATH=REPO_ROOT)
        # stderr goes to a file, not a pipe: nobody reads a pipe until exit, and a full pipe
        # buffer would stall the indexer forever.
        self.err = tempfile.TemporaryFile()  # noqa: SIM115 — lives as long as the pass, closed in is_alive
        command = command or [sys.executable, "-m", "atlas.cli", "index", "--paced"]
        try:
            self.proc = subprocess.Popen(command, cwd=REPO_ROOT, env=env, stdout=subprocess.DEVNULL, stderr=self.err)
        except OSError:
            self.err.close()
            raise
        self.started, self.ended = time.monotonic(), None
        self._done = threading.Event()
        threading.Thread(target=self._note_end, name="index-pass", daemon=True).start()

    def _note_end(self) -> None:
        self.proc.wait()
        self.ended = time.monotonic()
        self._done.set()

    def is_alive(self) -> bool:
        if not self._done.is_set():     # alive until its end time is known: the rest rule needs it
            return True
        if not self.err.closed:
            if self.proc.returncode:
                self.err.seek(0)
                err = self.err.read().decode(errors="replace")[-4000:]
                print(f"atlas index: exit code {self.proc.returncode}\n{err}", file=sys.stderr)
            self.err.close()  # report once
        return False

    def stop(self) -> None:
        """An old indexing process must not keep writing after the server is replaced."""
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
        self.err.close()

    def join(self, timeout: float | None = None) -> None:
        self._done.wait(timeout)        # the waiter thread holds the process: no polling here


def _index_pass_alive() -> bool:
    current = _catchup_proc
    return current is not None and current.is_alive()


def _start_catchup():
    global _catchup_proc, _catchup_at
    _catchup_at = time.monotonic()
    _catchup_proc = _Pass()
    return _catchup_proc


def _catch_up_after(current):
    global _catchup_after
    current.join()
    with _catchup_lock:
        if _catchup_after is current:
            _catchup_after = None
            current.is_alive()  # close stderr and report a failed pass before replacing it
            try:
                _start_catchup()
            except (OSError, RuntimeError) as exc:
                print(f"atlas index: follow-up catch-up: {type(exc).__name__}: {exc}", file=sys.stderr)


def _cancel_catchup_after():
    global _catchup_after
    _catchup_after = None


def _expedite_catchup():
    global _catchup_after
    with _catchup_lock:
        if _catchup_after is not None:
            return
        if _index_pass_alive():
            threading.Thread(target=_catch_up_after, args=(_catchup_proc,), daemon=True).start()
            _catchup_after = _catchup_proc
        else:
            _start_catchup()


def catch_up(now: bool = False, wait: bool = True) -> bool:
    """Catch up the index. True: a pass still runs in the background, response data may be stale.
    `now` skips the pause between passes: a full pass is due. `wait` False starts a pass without
    giving it CATCHUP_WAIT to finish (stats answer from a snapshot anyway)."""
    with _catchup_lock:
        if _catchup_after is not None or _index_pass_alive():
            return True     # do not wait for another pass: each keystroke would add 0.3 s
        search_health.maybe_start()
        if time.monotonic() - _catchup_at < (DUE_RETRY if now else CATCHUP_EVERY):
            return False
        # Passes do not run back to back: after a long one the index rests as long as it ran.
        ended = getattr(_catchup_proc, "ended", None)
        if not now and ended is not None and time.monotonic() - ended < ended - _catchup_proc.started:
            return False
        current = _start_catchup()
    if wait:
        current.join(CATCHUP_WAIT)
    return current.is_alive()


def stop():
    with _catchup_lock:
        _cancel_catchup_after()
        if _catchup_proc is not None:
            _catchup_proc.stop()
