"""The development log of slow page reads."""
from __future__ import annotations

import json
import os
import threading
import time

import pytest

from atlas import config, slow_log


class Request:
    answered = 200

    def __init__(self, path, headers=None):
        self.path, self.headers = path, headers or {}


@pytest.fixture
def debug(atlas_env, monkeypatch):
    monkeypatch.setattr(slow_log, "SLOW_SECONDS", 0.05)

    def switch(value):
        os.makedirs(os.path.dirname(config.path()), exist_ok=True)
        with open(config.path(), "w", encoding="utf-8") as fh:
            json.dump({"debug": value}, fh)
        config.reset()
    yield switch
    config.reset()


def rows():
    try:
        with open(slow_log.path(), encoding="utf-8") as fh:
            return [json.loads(line) for line in fh]
    except FileNotFoundError:
        return []


def slow_step():
    time.sleep(0.15)
    # A busy machine can start the timer's thread late: stay in this step until it has looked.
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and any(isinstance(t, threading.Timer) for t in threading.enumerate()):
        time.sleep(0.01)


@pytest.mark.parametrize("value", [False, "true", 1, None])
def test_off_unless_exactly_true(debug, value):
    debug(value)
    with slow_log.watch(Request("/api/active")):
        slow_step()
    assert rows() == []


def test_a_slow_read_is_logged_without_ids_or_text(debug):
    debug(True)
    sid = "a18c394e-a733-440f-b468-0f1c9abb088c"
    with slow_log.watch(Request(f"/api/active/feed/{sid}?kind=codex&session_id={sid}&q=secret")):
        slow_step()
    row, = rows()
    assert (row["route"], row["kind"], row["status"]) == ("/api/active/feed/:id", "codex", 200)
    assert row["ms"] >= 100 and row["running"] == 1
    assert any(step.endswith("slow_step") for step in row["where"])
    raw = json.dumps(row)
    assert sid not in raw and "secret" not in raw
    assert os.stat(slow_log.path()).st_mode & 0o777 == 0o600


def test_fast_reads_and_static_files_are_not_logged(debug):
    debug(True)
    with slow_log.watch(Request("/api/active")):
        pass
    with slow_log.watch(Request("/static/js/core.js")):
        slow_step()
    assert rows() == []


@pytest.mark.parametrize("sent,logged", [(-0.5, True), (0, False), (60, False), ("x", False), ("nan", False)])
def test_time_spent_waiting_for_the_server_counts(debug, sent, logged):
    debug(True)
    header = sent if isinstance(sent, str) else str((time.time() + sent) * 1000)
    with slow_log.watch(Request("/api/active", {"X-Atlas-Sent": header})):
        pass
    assert bool(rows()) is logged
    if logged:
        assert rows()[0]["waited_ms"] >= 400


def test_an_error_still_reaches_the_caller_and_the_log(debug):
    debug(True)
    with pytest.raises(ValueError), slow_log.watch(Request("/api/active")):
        slow_step()
        raise ValueError
    with slow_log.watch(Request("/api/active")):
        slow_step()
    assert [row["running"] for row in rows()] == [1, 1]


def test_the_log_is_bounded(debug, monkeypatch):
    debug(True)
    monkeypatch.setattr(slow_log, "MAX_BYTES", 10)
    for _ in range(3):
        with slow_log.watch(Request("/api/active")):
            slow_step()
    assert len(rows()) == 1 and os.path.exists(slow_log.path() + ".1")
