"""Active snapshots from a synthetic managed tab, without an agent or process scan."""
import json
import os
from contextlib import closing
from pathlib import Path

import pytest

from atlas import active, agents, antigravity_live, db
from tests.test_antigravity import SID, conversation


@pytest.fixture
def tab(atlas_env, tmp_path, monkeypatch):
    monkeypatch.setenv("OBS_AGENT_TERMINAL_STATE_DIR", str(tmp_path))
    path = conversation(Path(os.environ["ATLAS_ANTIGRAVITY_HOME"]), tmp_path)
    registry = tmp_path / "resume.tsv"
    registry.write_text(f"antigravity\ttab\t{SID}\t/project\t1704103200\t{'a' * 32}\tverified\t1704103201.0\n")
    when = "Mon Jan 01 10:00:00 2024"
    table = {30: (1, when, "/bin/zsh /tmp/agent-resume-terminal.zsh antigravity tab new"),
             31: (30, when, "/test/agy")}
    with closing(db.connect()) as conn:
        def poll():
            return antigravity_live.list_live(conn, active.LiveContext(table=table)).cards

        yield path, registry, table, poll


def test_active_reads_new_turns_before_indexing(tab):
    path, _, _, poll = tab
    request, error, answer = path.read_bytes().splitlines(keepends=True)
    path.write_bytes(request)
    card, = poll()
    assert card["catalog_pending"] and card["activity"] == card["status"] == "busy"
    assert card["last_prompt"] == card["prompt"] == "searchneedle"
    assert card["prompt_at"] == card["last_message_at"] == "2026-12-01T10:00:00Z"
    path.write_bytes(request + error + answer[:-1])
    card, = poll()
    assert not card["waiting_evidence"] and not card["reply_tail"]
    path.write_bytes(request + error + answer)
    card, = poll()
    assert card["waiting_evidence"] and card["activity"] == card["status"] == "idle"
    assert card["reply_tail"] == "syntheticanswer" and card["reply_len"] == len("syntheticanswer")
    assert card["last_message_at"] == card["reply_at"] == "2026-12-01T10:00:02Z"
    assert "hiddenword" not in json.dumps(card)
    assert not agents.capabilities("antigravity")["terminalReply"]
    with path.open("ab") as out:
        out.write(request.replace(b"searchneedle", b"next").replace(b"00:00Z", b"00:03Z"))
    card, = poll()
    assert card["activity"] == "busy" and card["prompt"] == "next" and not card["reply_tail"]


def test_no_false_completion_from_uncertain_or_old_tail(tab):
    path, _, _, poll = tab
    lines = path.read_bytes()
    for data in (lines + b'{', lines + b'{}\n', lines + b'bad\n', lines.replace(b"2026-", b"2020-"),
                 lines.splitlines(keepends=True)[-1], lines.replace(b"MODEL", b"SYSTEM")):
        path.write_bytes(data)
        card, = poll()
        assert not card["waiting_evidence"]
    path.unlink()
    assert poll()[0]["waiting_evidence"] is False
    other = path.parent / "other"
    other.write_bytes(lines)
    path.symlink_to(other)
    card, = poll()
    assert not card["waiting_evidence"] and not card["reply_tail"]


def test_previous_launch_cannot_notify_or_claim_a_new_process(tab):
    _, registry, table, poll = tab
    original = registry.read_text()
    registry.write_text(original.replace("1704103201.0", "1704103199.0"))
    assert not poll()
    registry.write_text(original + original.replace("/project", "/copy").replace("verified", "provisional"))
    assert not poll()
    registry.write_text(original)
    table[32] = table[31]
    assert not poll()


def test_long_history_and_reversed_answer_time(tab):
    path, _, _, poll = tab
    valid = path.read_bytes()
    path.write_bytes(b"ignored" * 50000 + b"\n" + valid)
    card, = poll()
    assert card["waiting_evidence"] and card["reply_tail"] == "syntheticanswer"
    path.write_bytes(valid.replace(b"10:00:02Z", b"09:59:59Z"))
    assert not poll()[0]["waiting_evidence"]
