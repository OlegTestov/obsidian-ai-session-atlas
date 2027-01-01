"""Scan states kept between server starts: same numbers as a full read, without the full read."""
from __future__ import annotations

import os
import sqlite3
import stat

import pytest

from atlas import cost_store, costs
from tests.conftest import rec
from tests.test_costs import _answer

T = "2026-12-31T0%d:00:00.000Z"
PAD = rec(type="user", message={"role": "user", "content": "x" * cost_store.MIN_BYTES})


def _restart():
    costs._cache.clear()
    cost_store._saved.clear()
    cost_store._pending.clear()


@pytest.fixture(autouse=True)
def _clean():
    _restart()
    yield
    _restart()


@pytest.fixture
def read(monkeypatch):
    """Bytes parsed since the last clear."""
    sizes, scan = [], costs._scan
    monkeypatch.setattr(costs, "_scan", lambda blob, state: (sizes.append(len(blob)), scan(blob, state))[1])
    return sizes


def _big(path, *answers):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(PAD + "".join(answers), encoding="utf-8")
    return str(path)


def _m(n, hour=1):
    return _answer(f"m{n}", "claude-opus-5-6", T % hour, output_tokens=100_000)       # $2 each


def _stored():
    conn = sqlite3.connect(cost_store._path())
    try:
        return dict(conn.execute("SELECT path, offset FROM states"))
    finally:
        conn.close()


def test_after_a_restart_only_new_bytes_are_read(tmp_path, read):
    path = _big(tmp_path / "s.jsonl", _m(1), rec(type="cost-state", totalCostUSD=10.0), _m(2, 2))
    sub = _big(tmp_path / "s" / "subagents" / "a.jsonl", _m(3, 0), _m(4, 3))
    first = costs.session_cost(path)
    assert first["now"] == pytest.approx(14.0) and first["recorded"] == 10.0
    _restart()
    read.clear()
    assert costs.session_cost(path) == first and read == []
    _restart()
    with open(path, "a") as fh:
        fh.write(_m(2, 2) + _m(5, 4))                 # a repeated line of a counted reply and a new one
    with open(sub, "a") as fh:
        fh.write(_m(6, 4))
    grown = costs.session_cost(path)
    assert grown["now"] == pytest.approx(18.0) and sum(read) < 2000
    _restart()
    os.unlink(cost_store._path())
    assert costs.session_cost(path) == grown          # equal to a full read


def test_the_store_is_private_and_small_files_stay_out(tmp_path):
    small = tmp_path / "small.jsonl"
    small.write_text(_m(1), encoding="utf-8")
    costs.session_cost(str(small))
    assert not os.path.exists(cost_store._path())
    costs.session_cost(_big(tmp_path / "s.jsonl", _m(1)))
    assert stat.S_IMODE(os.stat(cost_store._path()).st_mode) == 0o600


def test_other_prices_mean_a_new_count(tmp_path, monkeypatch):
    path = _big(tmp_path / "s.jsonl", _m(1))
    assert costs.session_cost(path)["now"] == pytest.approx(2.0)
    _restart()
    monkeypatch.setitem(costs.PRICES, "claude-opus-5-6", (8.0, 40.0, 0.05))
    monkeypatch.setattr(costs, "_RATES", "other")
    assert costs.session_cost(path)["now"] == pytest.approx(4.0)


def _cheap(n):
    return _answer(f"c{n}", "claude-sonnet-5-6", T % 1, output_tokens=100_000)          # $1 each


@pytest.mark.parametrize("answers", [(_cheap(1), _cheap(2), _cheap(3)), ()])
def test_a_file_rewritten_in_place_is_read_again(tmp_path, answers):
    """Same path and inode: longer with other content, then shorter than the saved offset."""
    path = _big(tmp_path / "s.jsonl", _m(7), _m(8))
    costs.session_cost(path)
    _restart()
    inode = os.stat(path).st_ino
    _big(tmp_path / "s.jsonl", *answers)
    assert os.stat(path).st_ino == inode
    assert costs.session_cost(path)["now"] == (pytest.approx(1.0 * len(answers)) if answers else None)


def test_a_state_past_the_end_is_not_used(tmp_path, monkeypatch):
    path = _big(tmp_path / "s.jsonl", _m(1))
    costs.session_cost(path)
    monkeypatch.setattr(cost_store, "_tail", lambda *_: _tail_of(path))
    assert cost_store.load(path, os.stat(path).st_ino, os.path.getsize(path), costs._RATES, False)
    assert cost_store.load(path, os.stat(path).st_ino, os.path.getsize(path) - 1, costs._RATES, False) is None


def _tail_of(path):
    conn = sqlite3.connect(cost_store._path())
    try:
        return conn.execute("SELECT tail FROM states WHERE path=?", (path,)).fetchone()[0]
    finally:
        conn.close()


def test_a_parked_job_saved_without_rows_is_read_again(tmp_path):
    job = _big(tmp_path / "job.jsonl", _m(1, 1), _m(2, 5))
    parent = _big(tmp_path / "p.jsonl", _m(1, 1))
    costs.session_cost(job)                           # as a session of its own: no rows
    _restart()
    assert costs.parked_cost(parent, job)["now"] == pytest.approx(4.0)
    _restart()
    assert costs.parked_cost(parent, job)["now"] == pytest.approx(4.0)


def test_a_damaged_store_is_replaced_and_a_locked_one_kept(tmp_path):
    path = _big(tmp_path / "s.jsonl", _m(1))
    costs.session_cost(path)
    store = cost_store._path()
    with open(store, "wb") as fh:
        fh.write(b"not a database" * 1000)
    _restart()
    assert costs.session_cost(path)["now"] == pytest.approx(2.0)
    assert list(_stored()) == [path]
    cost_store._drop_damaged(sqlite3.OperationalError("database is locked"))
    assert os.path.exists(store)


def test_a_state_is_saved_again_only_after_real_growth(tmp_path):
    path = _big(tmp_path / "s.jsonl", _m(1))
    costs.session_cost(path)
    first = _stored()[path]
    with open(path, "a") as fh:
        fh.write(_m(2))
    assert costs.session_cost(path)["now"] == pytest.approx(4.0)
    assert _stored()[path] == first
    with open(path, "a") as fh:
        fh.write(PAD)
    costs.session_cost(path)
    assert _stored()[path] == os.path.getsize(path)


def test_vanished_transcripts_leave_the_store(tmp_path):
    old, new = _big(tmp_path / "old.jsonl", _m(1)), tmp_path / "new.jsonl"
    costs.session_cost(old)
    os.unlink(old)
    costs.session_cost(_big(new, _m(1)))
    assert list(_stored()) == [str(new)]


def test_a_store_of_an_older_format_is_read_again_and_replaced(tmp_path, read):
    path = _big(tmp_path / "s.jsonl", _m(1))
    first = costs.session_cost(path)
    conn = sqlite3.connect(cost_store._path())
    with conn:
        current = f"{cost_store._FORMAT}:"
        conn.execute("UPDATE states SET state=?, rates=replace(rates, ?, '1:')", (b"old bytes", current))
    conn.close()
    _restart()
    read.clear()
    assert costs.session_cost(path) == first and read
    _restart()
    read.clear()
    assert costs.session_cost(path) == first and read == []
