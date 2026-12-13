"""Synthetic regressions for recovering prompts across gaps and large Claude pastes."""
import json

import pytest

from atlas import feed, feed_seek
from tests.conftest import assistant_text, cx, cx_agent, cx_meta, rec, tool_result, user_text
from tests.test_codex_segments import TID, A, base_ref, rollout as rollout, size, turn


@pytest.mark.parametrize("agent", ["claude", "projected_codex"])
def test_stale_continuation_pages_back_across_the_replacement_gap(tmp_path, monkeypatch, rollout, agent):
    if agent == "claude":
        monkeypatch.setattr(feed, "FIRST_WINDOW", 1024)
        monkeypatch.setattr(feed, "MAX_WINDOW", 8192)
        path = str(tmp_path / "claude.jsonl")
        padding = tool_result("x" * 2048) * 6
        with open(path, "w") as fh:
            fh.write(user_text("Earlier", uuid="E") + padding + assistant_text("Old reply"))
        appended = padding + "".join(
            user_text(f"New {i}", uuid=f"N{i}") + assistant_text(f"Reply {i}") for i in range(6))
    else:
        prefix = [cx_meta(TID), *turn("Earlier", 1, "E")]
        rollout(*prefix[1:])
        work = [
            cx("event_msg", {"type": "task_started", "turn_id": f"work-{i}"}) + cx_agent(f"Work {i}")
            for i in range(28)
        ]
        path = rollout(*work[:14], segment=A, history=base_ref(TID, size(prefix)))
        appended = "".join(work[14:]) + "".join(
            "".join(turn(f"New {i}", 10 + i, f"N{i}")) for i in range(6))

    def page(**cursor):
        return feed.feed_page(path, turns=2, **cursor, agent="codex" if agent == "projected_codex" else agent)

    first = page()
    [old] = first["turns"]
    assert old["continued"]
    earlier = page(before_id=old["id"], history=first.get("history"))
    assert [t["prompt"] for t in earlier["turns"]] == ["Earlier"]

    with open(path, "a") as fh:
        fh.write(appended)
    latest = page(since_id=old["id"], history=first.get("history"))
    assert latest["reset"] and latest["replaces"] == old["id"] and latest["has_more"]
    assert [t["prompt"] for t in latest["turns"]] == ["New 4", "New 5"]
    loaded_ids = {earlier["turns"][0]["id"], old["id"]}
    assert loaded_ids.isdisjoint(t["id"] for t in latest["turns"])

    # After the card restarts from the replacement, Previous can reach all the skipped prompts.
    for expected in (["New 2", "New 3"], ["New 0", "New 1"], ["Earlier"]):
        older = page(before_id=latest["turns"][0]["id"], history=latest.get("history"))
        assert [t["prompt"] for t in older["turns"]] == expected
        latest = older
    assert not latest["has_more"]


def test_claude_poll_reuses_large_prompt_offsets(tmp_path, monkeypatch):
    monkeypatch.setattr(feed, "FIRST_WINDOW", 1024)
    monkeypatch.setattr(feed, "MAX_WINDOW", 8192)
    path = tmp_path / "claude.jsonl"
    paste = "A large prompt " * 20_000 + "end"
    prompt = user_text(paste, uuid="paste")
    prompt_bytes = prompt.encode()
    path.write_text(prompt + tool_result("x" * 2048) * 10 + assistant_text("Initial reply"))
    [tail] = feed.feed_page(str(path), agent="claude")["turns"]
    assert tail["continued"]

    find_prompt = feed_seek.find_prompt
    loads = feed_seek.json.loads
    seeks, paste_reads = [], []

    def track_seek(fh, end, agent):
        if end:
            seeks.append(end)
        return find_prompt(fh, end, agent)

    def track_decode(raw):
        if raw == prompt_bytes:
            paste_reads.append(1)
        return loads(raw)

    monkeypatch.setattr(feed_seek, "find_prompt", track_seek)
    monkeypatch.setattr(feed_seek.json, "loads", track_decode)
    [warm] = feed.feed_page(str(path), since_id=tail["id"], agent="claude")["turns"]
    assert warm["id"] == tail["id"]
    assert seeks == [] and paste_reads == []
    with path.open("a") as fh:
        fh.write(assistant_text("Updated reply"))
    [updated] = feed.feed_page(str(path), since_id=tail["id"], agent="claude")["turns"]
    assert updated["id"] == tail["id"] and updated["reply"] == "Updated reply"
    assert seeks == [] and paste_reads == []
    [previous] = feed.feed_page(str(path), before_id=tail["id"], full_text=True, agent="claude")["turns"]
    assert previous["id"] == "paste" and previous["prompt"] == paste
    assert seeks == [] and paste_reads == [1]


@pytest.mark.parametrize("id_first", [False, True], ids=["type-first", "tool-use-id-first"])
def test_claude_seek_skips_tool_only_records(tmp_path, monkeypatch, id_first):
    prompt = user_text("Real prompt", uuid="keep")
    block = {"tool_use_id": "t", "type": "tool_result"} if id_first else {"type": "tool_result", "tool_use_id": "t"}
    result = rec(type="user", timestamp="2026-09-01T10:01:00Z",
                 message={"role": "user", "content": [{**block, "content": "out"}]},
                 toolUseResult={"stdout": "out"})
    path = tmp_path / "claude.jsonl"
    path.write_text(prompt + result * 10)
    loads = feed_seek.json.loads
    decoded = []

    def track_decode(raw):
        decoded.append(raw)
        return loads(raw)

    with path.open("rb") as fh, monkeypatch.context() as m:
        m.setattr(feed_seek.json, "loads", track_decode)
        found = feed_seek.find_prompt(fh, path.stat().st_size, "claude")
    assert found.record["uuid"] == "keep"
    assert decoded == [prompt.encode()]


_TOOL_BLOCK = {"tool_use_id": "t", "type": "tool_result", "content": "result"}


@pytest.mark.parametrize("content", [
    "Plain string prompt",
    'Please explain "message":{"content":[{"tool_use_id":"t","type":"tool_result"}]}',
    [_TOOL_BLOCK, {"type": "text", "text": "After the tool"}],
    [_TOOL_BLOCK, {"type": "image", "source": {"type": "base64", "data": "AAAA"}}],
    [_TOOL_BLOCK, {"type": "text", "text": "Привет"}],
], ids=["string", "quoted-json", "mixed-text", "mixed-image", "unicode-escape"])
def test_claude_prefilter_keeps_real_prompts(tmp_path, content):
    prompt = json.dumps({"type": "user", "uuid": "keep", "timestamp": "2026-09-01T10:00:00Z",
                             "message": {"role": "user", "content": content}})
    if isinstance(content, list) and content[-1].get("text") == "Привет":
        prompt = prompt.replace('"text"', r'"t\u0065xt"')
    path = tmp_path / "claude.jsonl"
    path.write_text(prompt + "\n" + tool_result("out") * 5)
    with path.open("rb") as fh:
        found = feed_seek.find_prompt(fh, path.stat().st_size, "claude")
    assert found.record["uuid"] == "keep"
