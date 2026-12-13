import errno
import io
import json
import shutil
import sqlite3
import threading
import time
from contextlib import closing
from pathlib import Path

import pytest

from atlas import catchup, db, index, live_processes, opencode_live, opencode_tabs, search, server

FIXTURE = Path(__file__).parent / "fixtures" / "opencode" / "opencode.db"


def _tab(instance, sid, pty, *, verified=True):
    directory = opencode_tabs.tab_dir()
    directory.mkdir(exist_ok=True)
    nonce = "a" * 32
    attempt = "b" * 32
    (directory / f"layout-{instance}.json").write_text(json.dumps({
        "pid": 42, "tabs": [{"instance": instance, "ptyPid": pty, "attempt": attempt}]}))
    (directory / f"{instance}.json").write_text(json.dumps({"nonce": nonce, "pid": pty + 1, "attempt": attempt}))
    (directory / f"{instance}.{nonce}.route").write_text(json.dumps({
        "nonce": nonce, "pid": pty + 1, "route": "session", "current": sid,
        "at": time.time() * 1000 if verified else 0}))


@pytest.fixture
def passes(atlas_env, monkeypatch):
    started = []
    woke = threading.Event()

    class Pass:
        def __init__(self):
            self.ended = None
            self.started = time.monotonic()
            self.done = threading.Event()
            started.append(self)
            if len(started) > 1:
                woke.set()

        def join(self, timeout=None):
            self.done.wait(timeout=timeout)

        def is_alive(self):
            return not self.done.is_set()

        def finish(self):
            self.ended = time.monotonic()
            self.done.set()

    monkeypatch.setattr(catchup, "_Pass", Pass)
    monkeypatch.setattr(catchup, "_catchup_proc", None)
    monkeypatch.setattr(catchup, "_catchup_after", None)
    monkeypatch.setattr(catchup, "_catchup_at", float("-inf"))
    monkeypatch.setattr(catchup.search_health, "maybe_start", lambda: None)
    return started, woke


def test_verified_readable_launches_coalesce_while_a_pass_runs(atlas_env, tmp_path, monkeypatch, passes):
    started, woke = passes
    home = tmp_path / "open"
    home.mkdir()
    database = home / "opencode.db"
    shutil.copyfile(FIXTURE, database)
    monkeypatch.setenv("ATLAS_OPENCODE_HOME", str(home))
    with closing(sqlite3.connect(database)) as conn, conn:
        late, other = conn.execute("SELECT * FROM session_v2 WHERE title IN (?,?) ORDER BY title",
                                   ("OpenCode fixture empty", "OpenCode fixture plain")).fetchall()
        conn.execute("DELETE FROM session_v2 WHERE id=?", (late[0],))

    state = opencode_live.LiveService()
    monkeypatch.setattr(opencode_live, "_live", state)
    state.available = True
    monkeypatch.setattr(state, "active", lambda _: {other[0]})
    monkeypatch.setattr(live_processes, "process_table", lambda: {42: (0, ""), 50: (42, ""), 51: (50, ""),
                                                          60: (42, ""), 61: (60, "")})
    monkeypatch.setattr(server, "_active_cached", {"at": 0.0, "sessions": None})
    queued = []
    schedule = catchup._catch_up_after

    def after(current):
        queued.append(current)
        schedule(current)

    monkeypatch.setattr(catchup, "_catch_up_after", after)
    conn = db.connect()

    def poll():
        server._active_cached["at"] = float("-inf")
        return server.active_sessions(conn)

    catchup.catch_up(wait=False)
    first, = started
    try:
        # A session found only through the service and a verified route with no readable row.
        _tab("first", late[0], 50)
        # A readable session whose route is stale may still appear as service activity.
        _tab("second", other[0], 60, verified=False)
        poll()
        assert catchup._catchup_after is None
        with closing(sqlite3.connect(database)) as writer, writer:
            writer.execute(f"INSERT INTO session_v2 VALUES ({','.join('?' for _ in late)})", late)

        cards = poll()
        assert any(card["session_id"] == late[0] and not card["indexed"] for card in cards)
        assert catchup._catchup_after is first
        _tab("second", other[0], 60)
        poll()
        assert len(started) == 1
        first.finish()
        assert woke.wait(2)
        assert len(started) == 2

        # A repeated poll while the follow-up is still running may not schedule a third pass.
        poll()
        assert catchup._catchup_after is None
        assert queued == [first]
        assert index.index_all(conn)["indexed"] == 8
        assert search.load_session(conn, late[0])
        assert search.load_session(conn, other[0])
        poll()
        assert not poll().catalog_requested
    finally:
        with catchup._catchup_lock:
            catchup._cancel_catchup_after()
            for item in started:
                item.finish()


@pytest.mark.parametrize("cancel", [True, False])
def test_waiting_catchup_owns_the_handoff_on_completion(monkeypatch, passes, cancel):
    started, woke = passes
    release = threading.Event()
    entered = threading.Event()
    left = threading.Event()
    after = catchup._catch_up_after

    def wait(current):
        entered.set()
        try:
            if release.wait(5):
                after(current)
        finally:
            left.set()

    monkeypatch.setattr(catchup, "_catch_up_after", wait)
    catchup.catch_up(wait=False)
    first, = started
    try:
        catchup._expedite_catchup()
        assert entered.wait(2)
        first.finish()
        monkeypatch.setattr(catchup, "_catchup_at", float("-inf"))
        assert catchup.catch_up(now=True, wait=False) is True
        assert len(started) == 1
        if cancel:
            with catchup._catchup_lock:
                catchup._cancel_catchup_after()
    finally:
        release.set()
        assert left.wait(2)
        if cancel:
            assert not woke.is_set() and len(started) == 1
        else:
            assert woke.is_set() and len(started) == 2


def test_idle_launch_bypasses_the_ordinary_throttle(monkeypatch, passes):
    started, _ = passes
    monkeypatch.setattr(catchup, "_catchup_at", time.monotonic())
    assert catchup.catch_up(wait=False) is False
    catchup._expedite_catchup()
    assert len(started) == 1


def test_followup_spawn_failure_logs_and_releases_the_slot(monkeypatch, passes, capsys):
    started, _ = passes
    finished = threading.Event()
    errors = []
    after = catchup._catch_up_after

    def run_after(current):
        try:
            after(current)
        except Exception as exc:
            errors.append(exc)
        finally:
            finished.set()

    def fail():
        raise OSError(errno.EAGAIN, "fixture follow-up spawn failure")

    monkeypatch.setattr(catchup, "_catch_up_after", run_after)
    catchup.catch_up(wait=False)
    first, = started
    with monkeypatch.context() as patch:
        patch.setattr(catchup, "_Pass", fail)
        catchup._expedite_catchup()
        first.finish()
        assert finished.wait(2)

    assert not errors
    assert "fixture follow-up spawn failure" in capsys.readouterr().err
    assert catchup._catchup_after is None
    monkeypatch.setattr(catchup, "_catchup_at", float("-inf"))
    assert catchup.catch_up(now=True, wait=False) is True
    assert len(started) == 2


def test_waiter_thread_start_failure_leaves_the_followup_slot_free(monkeypatch, passes):
    started, _ = passes

    def fail(_thread):
        raise RuntimeError("fixture waiter thread start failure")

    catchup.catch_up(wait=False)
    first, = started
    with monkeypatch.context() as patch:
        patch.setattr(threading.Thread, "start", fail)
        with pytest.raises(RuntimeError, match="fixture waiter thread start failure"):
            catchup._expedite_catchup()
    assert catchup._catchup_after is None
    first.finish()
    monkeypatch.setattr(catchup, "_catchup_at", float("-inf"))
    assert catchup.catch_up(now=True, wait=False) is True
    assert len(started) == 2


def test_pass_closes_temporary_stderr_when_spawn_fails(atlas_env, monkeypatch):
    err = io.BytesIO()

    def fail(_command, **kwargs):
        assert kwargs["stderr"] is err
        assert not err.closed
        raise OSError(errno.EAGAIN, "fixture spawn failure")

    monkeypatch.setattr(catchup.tempfile, "TemporaryFile", lambda: err)
    monkeypatch.setattr(catchup.subprocess, "Popen", fail)
    with pytest.raises(OSError, match="fixture spawn failure"):
        catchup._Pass()
    assert err.closed


def test_spawn_failure_keeps_live_cards_and_records_request(atlas_env, tmp_path, monkeypatch, caplog):
    home = tmp_path / "open"
    home.mkdir()
    database = home / "opencode.db"
    shutil.copyfile(FIXTURE, database)
    monkeypatch.setenv("ATLAS_OPENCODE_HOME", str(home))
    with closing(sqlite3.connect(database)) as conn:
        sid = conn.execute("SELECT id FROM session_v2 WHERE title='OpenCode fixture plain'").fetchone()[0]
    _tab("first", sid, 50)

    state = opencode_live.LiveService()
    monkeypatch.setattr(opencode_live, "_live", state)
    state.available = True
    monkeypatch.setattr(state, "active", lambda _: {sid})
    monkeypatch.setattr(live_processes, "process_table", lambda: {42: (0, ""), 50: (42, ""), 51: (50, "")})
    monkeypatch.setattr(server, "_active_cached", {"at": 0.0, "sessions": None})
    monkeypatch.setattr(catchup, "_catchup_proc", None)
    monkeypatch.setattr(catchup, "_catchup_after", None)
    monkeypatch.setattr(catchup, "_catchup_at", float("-inf"))
    attempts = []

    def failed_pass():
        attempts.append(sid)
        raise OSError(errno.EAGAIN, "fixture spawn failure")

    monkeypatch.setattr(catchup, "_Pass", failed_pass)
    conn = db.connect()
    for _ in range(2):
        server._active_cached["at"] = float("-inf")
        card, = [card for card in server.active_sessions(conn) if card["session_id"] == sid]
        assert card["title"] == "OpenCode fixture plain"
        assert not card["indexed"]
    assert attempts == [sid]
    assert server._active_cached["sessions"].catalog_requested == {("opencode", sid)}
    assert caplog.text.count("fixture spawn failure") == 1
