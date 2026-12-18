"""Codex compresses idle rollouts to `.jsonl.zst`: they stay in the catalog, search, card and feed.

The fixture was compressed by Codex 0.178.0 itself (feature `local_thread_store_compression`), from a
synthetic rollout: two prompts, "compressed quokka question" and "second zebra prompt".
"""
from __future__ import annotations

import json
import os
import shutil
import urllib.request
from pathlib import Path

import pytest

from atlas import codex_rollouts, codex_zst, db, feed, index, search, touched

TID = "019e2000-0000-7000-8000-00000000c0de"
FIXTURE = Path(__file__).parent / "fixtures" / f"rollout-2026-09-01T10-00-00-{TID}.jsonl.zst"
needs_decoder = pytest.mark.skipif(not codex_zst.available(), reason="no zstd decoder on this machine")


def _conn(atlas_env):
    return db.connect(os.path.join(str(atlas_env["home"]), "atlas.sqlite3"))


def _index(atlas_env):
    conn = _conn(atlas_env)
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    return conn


def _source(conn):
    return conn.execute("SELECT source_path FROM sessions WHERE session_id=?", (TID,)).fetchone()[0]


def _day(codex_home):
    folder = Path(codex_home) / "sessions" / "2026" / "09" / "01"
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def _compressed(codex_home) -> Path:
    target = _day(codex_home) / FIXTURE.name
    shutil.copyfile(FIXTURE, target)
    return target


def _plain_bytes(tmp_path) -> bytes:
    out = tmp_path / "plain.jsonl"
    with open(out, "wb") as fh:
        codex_zst._decompress(str(FIXTURE), fh)
    return out.read_bytes()


@needs_decoder
def test_a_compressed_rollout_is_indexed_searched_and_shown(atlas_env, codex_home, live_server):
    source = _compressed(codex_home)
    conn = _index(atlas_env)
    assert {r["session_id"] for r in search.search(conn, "quokka")} == {TID}
    assert {r["session_id"] for r in search.search(conn, "zebra")} == {TID}
    assert search.load_session(conn, TID)["agent"] == "codex"
    assert _source(conn) == str(source)
    base, _ = live_server
    with urllib.request.urlopen(f"{base}/api/session/{TID}?view=state&agent=codex", timeout=5) as r:
        assert json.load(r)["state"]["last_answer"] == "final zebra reply"
    page = feed.feed_page(str(source), agent="codex")
    texts = json.dumps(page["turns"], ensure_ascii=False)
    assert "compressed quokka question" in texts and "final zebra reply" in texts


@needs_decoder
def test_compression_keeps_the_session_and_its_manual_edits(atlas_env, codex_home, tmp_path):
    plain = _day(codex_home) / FIXTURE.name[:-len(".zst")]
    plain.write_bytes(_plain_bytes(tmp_path))
    conn = _index(atlas_env)
    conn.execute("INSERT INTO user_overrides (session_id, topic, updated_at) VALUES (?, ?, 't')",
                 (TID, "kept topic"))
    conn.commit()
    plain.unlink()                      # what Codex does: write the .zst, then remove the source
    source = _compressed(codex_home)
    conn = _index(atlas_env)
    assert _source(conn) == str(source)
    assert search.load_session(conn, TID)["topic"] == "kept topic"
    assert [r["session_id"] for r in search.search(conn, "quokka")] == [TID]


@needs_decoder
def test_the_plain_file_wins_while_both_copies_exist(atlas_env, codex_home, tmp_path):
    source = _compressed(codex_home)
    plain = source.with_name(source.name[:-len(".zst")])
    plain.write_bytes(_plain_bytes(tmp_path))
    threads, physical, complete = codex_rollouts.scan_inventory(codex_home)
    assert complete and threads[TID] == [str(plain)] and physical[TID] == str(plain)


@needs_decoder
def test_the_touched_files_match_the_plain_rollout(codex_home, tmp_path):
    plain_home = tmp_path / "plain"
    plain = plain_home / FIXTURE.name[:-len(".zst")]
    plain_home.mkdir()
    plain.write_bytes(_plain_bytes(tmp_path))
    source = _compressed(codex_home)
    compressed = touched.session_files(str(source), agent="codex")
    assert compressed == touched.session_files(str(plain), agent="codex")
    assert compressed["cwd"] == "/Users/u/Code/demo"


@needs_decoder
def test_a_compressed_parent_keeps_its_whole_shared_history(codex_home, tmp_path):
    """A continued thread names its parent and a byte offset in the parent's unpacked text."""
    source = _compressed(codex_home)
    whole = len(_plain_bytes(tmp_path))
    assert codex_rollouts.session_meta(str(source))["cwd"] == "/Users/u/Code/demo"
    child_id = "019e2000-0000-7000-8000-0000000c4110"
    meta = {"timestamp": "2026-09-02T10:00:00.000Z", "type": "session_meta",
            "payload": {"id": child_id, "timestamp": "2026-09-02T10:00:00.000Z", "cwd": "/Users/u/Code/demo",
                        "history_base": {"thread_id": TID, "end_byte_offset": whole}}}
    child = _day(codex_home) / f"rollout-2026-09-02T10-00-00-{child_id}.jsonl"
    child.write_text(json.dumps(meta, separators=(",", ":")) + "\n")
    parts = codex_rollouts.lineage(str(child), codex_home)
    assert [part.path for part in parts] == [str(source), str(child)]
    assert parts[0].end == whole
    texts = json.dumps(list(codex_rollouts.records(parts[0])), ensure_ascii=False)
    assert "final zebra reply" in texts


@needs_decoder
def test_a_longer_compressed_copy_beats_a_shorter_plain_one(codex_home, tmp_path):
    source = _compressed(codex_home)
    archived = Path(codex_home) / "archived_sessions"
    archived.mkdir()
    head = _plain_bytes(tmp_path).split(b"\n")
    (archived / FIXTURE.name[:-len(".zst")]).write_bytes(b"\n".join(head[:3]) + b"\n")
    _, physical, _ = codex_rollouts.scan_inventory(codex_home)
    assert physical[TID] == str(source)


def test_codex_names_the_file_before_it_was_compressed(codex_home):
    source = _compressed(codex_home)
    saved = str(source)[:-len(".zst")]
    paths, chosen = codex_rollouts.saved_copy([str(source)], saved, codex_home)
    assert paths == [str(source)] and chosen == str(source)


@needs_decoder
def test_the_unpacked_copy_follows_the_source_and_is_pruned(atlas_env, codex_home, tmp_path):
    source = _compressed(codex_home)
    first = codex_zst.local(str(source))
    assert os.path.basename(first) == source.name[:-len(".zst")]
    assert Path(first).read_bytes() == _plain_bytes(tmp_path)
    assert codex_zst.local(str(source)) == first
    os.utime(source, ns=(source.stat().st_atime_ns, source.stat().st_mtime_ns + 10**9))
    second = codex_zst.local(str(source))
    assert second != first and not os.path.exists(first) and os.path.exists(second)
    assert codex_zst.prune() == 0
    source.unlink()
    assert codex_zst.prune() == 1 and not os.path.exists(second)


def test_a_plain_path_is_read_in_place(tmp_path):
    path = str(tmp_path / "rollout.jsonl")
    assert codex_zst.local(path) == path


def test_without_a_decoder_the_catalog_says_how_to_read_them(atlas_env, codex_home, live_server, monkeypatch):
    _compressed(codex_home)

    def no_decoder(source, target):
        raise codex_zst.Unavailable("no zstd decoder")

    monkeypatch.setattr(codex_zst, "available", lambda: False)
    monkeypatch.setattr(codex_zst, "_decompress", no_decoder)
    conn = _index(atlas_env)
    assert search.load_session(conn, TID) is None
    base, _ = live_server
    request = urllib.request.Request(f"{base}/api/index-status", headers={"X-Atlas-Lang": "en"})
    with urllib.request.urlopen(request, timeout=5) as r:
        status = json.load(r)
    assert status["sources_note"]["unreadable"] == 1
    assert "brew install zstd" in status["sources_note"]["message"]


def test_with_a_decoder_the_status_has_no_note(atlas_env, codex_home, live_server, monkeypatch):
    _compressed(codex_home)
    monkeypatch.setattr(codex_zst, "available", lambda: True)
    base, _ = live_server
    with urllib.request.urlopen(f"{base}/api/index-status", timeout=5) as r:
        assert "sources_note" not in json.load(r)


def test_the_zstd_program_is_found_outside_path(monkeypatch, tmp_path):
    program = tmp_path / "zstd"
    program.write_text("#!/bin/sh\n")
    program.chmod(0o755)
    monkeypatch.setattr(codex_zst.shutil, "which", lambda name: None)
    monkeypatch.setattr(codex_zst, "ZSTD_CANDIDATES", ("/nonexistent/zstd", str(program)))
    assert codex_zst._zstd_program() == str(program)
    monkeypatch.setattr(codex_zst, "ZSTD_CANDIDATES", ("/nonexistent/zstd",))
    assert codex_zst._zstd_program() is None
