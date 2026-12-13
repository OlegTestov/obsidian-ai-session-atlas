"""Long prompt-free tails, made entirely from synthetic JSONL records."""
from __future__ import annotations

import fcntl
import os
import time

import pytest

from atlas import codex_feed, feed, feed_seek
from tests.conftest import assistant_text, cx, cx_agent, cx_exec, cx_meta, cx_user, rec, tool_result, user_text
from tests.test_codex_segments import TID, A, base_ref, rollout as rollout, size, turn

REPLY = "Finished another check"
CONTINUATION = "Continue working toward the active thread goal."


def goal_message(legacy=False, body=CONTINUATION):
    start, end = ('<goal_context>', '</goal_context>') if legacy else (
        '<codex_internal_context source="goal">', '</codex_internal_context>')
    return cx("response_item", {"type": "message", "role": "user",
                               "content": [{"type": "input_text", "text": f"{start}\n{body}\n{end}"}]})


def long_rollout(write_rollout, gap, prompts=True, legacy=False, *,
                 goal_before_gap=False, goal_body=CONTINUATION):
    start = [cx_meta(TID)]
    if prompts:
        start += [cx_user("Earlier", ts="2026-09-01T09:59:00Z"), cx_user("Last real prompt"),
                  cx_agent("Initial reply")]
    path = write_rollout(start, thread_id=TID)
    last_prompt_end = size(start[:-1]) if prompts else None
    goal = goal_message(legacy, goal_body)
    pad = cx("response_item", {"type": "function_call_output", "call_id": "padding",
                               "output": "x " * 2048}).encode()
    with open(path, "ab") as fh:
        if goal_before_gap:
            fh.write(goal.encode())
        for _ in range(gap // len(pad)):
            fh.write(pad)
        fh.write(("" if goal_before_gap else goal).encode() + (cx_exec("make check") + cx_agent(REPLY)).encode())
    return path, last_prompt_end


@pytest.mark.parametrize("legacy", [False, True], ids=["current", "legacy"])
def test_codex_continued_tail_and_previous(monkeypatch, write_rollout, legacy):
    monkeypatch.setattr(feed_seek, "BLOCK", 4096)
    monkeypatch.setattr(feed, "FIRST_WINDOW", 8192)
    monkeypatch.setattr(feed, "MAX_WINDOW", 16384)
    path, _ = long_rollout(write_rollout, 90_000, legacy=legacy)
    last = feed.feed_page(path, turns=1, with_events=True, agent="codex")
    assert last["has_more"]
    [tail] = last["turns"]
    assert tail["continued"] and tail["goal"] and not tail["prompt"]
    assert tail["reply"] == REPLY and tail["reply_at"] and tail["started_at"]
    assert tail["steps"][0]["detail"] == ["make check"]
    assert tail["events"]["events"][0]["status"] == "ok"
    page = feed.feed_page(path, turns=1, before_id=tail["id"], history=last["history"], agent="codex")
    [prompt] = page["turns"]
    assert prompt["prompt"] == "Last real prompt" and prompt["reply"] == "Initial reply"
    assert page["has_more"]
    older = feed.feed_page(path, before_id=prompt["id"], history=page["history"], agent="codex")
    assert [t["prompt"] for t in older["turns"]] == ["Earlier"] and not older["has_more"]

    with open(path, "a") as fh:
        fh.write(cx_agent("A later update", ts="2026-09-01T10:02:00Z"))
    updated_page = feed.feed_page(path, since_id=tail["id"], history=last["history"], agent="codex")
    [updated] = updated_page["turns"]
    assert updated["id"] == tail["id"] and updated["reply"] == "A later update"
    with open(path, "a") as fh:
        fh.write(cx_user("New real prompt", ts="2026-09-01T10:03:00Z"))
    resumed = feed.feed_page(path, turns=1, since_id=tail["id"], history=updated_page["history"], agent="codex")
    assert not resumed.get("reset") and resumed["has_more"] is None
    rebuilt, prompt = resumed["turns"]
    assert rebuilt["id"] == tail["id"] and rebuilt["reply"] == "A later update"
    assert rebuilt["steps"][0]["detail"] == ["make check"]
    assert prompt["prompt"] == "New real prompt"
    prior = feed.feed_page(path, turns=1, before_id=rebuilt["id"], history=resumed["history"], agent="codex")
    assert [t["prompt"] for t in prior["turns"]] == ["Last real prompt"]


@pytest.mark.parametrize("body,expected_goal", [(CONTINUATION, True), ("Updated the goal objective.", False)])
def test_goal_label_checks_the_continuation_text_before_the_window(monkeypatch, write_rollout, body, expected_goal):
    monkeypatch.setattr(feed, "FIRST_WINDOW", 8192)
    monkeypatch.setattr(feed, "MAX_WINDOW", 16384)
    path, _ = long_rollout(write_rollout, 90_000, goal_before_gap=True, goal_body=body)
    [tail] = feed.feed_page(path, agent="codex")["turns"]
    assert tail["continued"] and tail.get("goal", False) is expected_goal


def test_codex_without_real_prompts_is_empty(monkeypatch, write_rollout):
    monkeypatch.setattr(feed, "FIRST_WINDOW", 8192)
    monkeypatch.setattr(feed, "MAX_WINDOW", 16384)
    path, _ = long_rollout(write_rollout, 90_000, prompts=False)
    page = feed.feed_page(path, agent="codex")
    assert page["turns"] == [] and not page["has_more"]


def test_claude_continued_tail_and_previous(tmp_path, monkeypatch):
    monkeypatch.setattr(feed, "FIRST_WINDOW", 8192)
    monkeypatch.setattr(feed, "MAX_WINDOW", 16384)
    path = tmp_path / "claude.jsonl"
    path.write_text(user_text("Real Claude prompt") + assistant_text("Initial Claude reply")
                    + rec(type="progress", data="x" * 4096) * 20
                    + user_text("<task-notification>Background job completed</task-notification>")
                    + rec(type="assistant", timestamp="2026-09-01T10:03:00Z", message={"content": [
                        {"type": "tool_use", "id": "t1", "name": "Read", "input": {"file_path": "report.md"}}]})
                    + assistant_text(REPLY))
    latest = feed.feed_page(str(path), agent="claude")
    [tail] = latest["turns"]
    assert tail["continued"] and not tail.get("goal")
    assert tail["reply"] == REPLY and tail["steps"][0]["detail"] == ["report.md"]
    prior = feed.feed_page(str(path), before_id=tail["id"], agent="claude")
    [prompt] = prior["turns"]
    assert prompt["prompt"] == "Real Claude prompt" and prompt["reply"] == "Initial Claude reply"
    assert not prior["has_more"]


def test_long_claude_turn_survives_live_merge_and_bounded_previous(tmp_path, monkeypatch):
    path = tmp_path / "claude.jsonl"
    call = rec(type="assistant", timestamp="2026-09-01T10:01:00Z", message={"content": [
        {"type": "tool_use", "id": "check", "name": "Bash", "input": {"command": "make check"}}]})
    path.write_text(user_text("Original prompt", uuid="original") + assistant_text("Initial reply")
                    + rec(type="progress", data="x" * (1024 * 1024)) * 24 + call + assistant_text(REPLY))
    [tail] = feed.feed_page(str(path), agent="claude")["turns"]
    with path.open("a") as fh:
        fh.write(assistant_text("Rebuilt reply") + user_text("New prompt", uuid="new") + assistant_text("New reply"))
    resumed = feed.feed_page(str(path), since_id=tail["id"], agent="claude")
    assert [(t["id"], t["reply"]) for t in resumed["turns"]] == [(tail["id"], "Rebuilt reply"), ("new", "New reply")]
    assert not resumed.get("reset")
    assert resumed["turns"][0]["gap_before"]
    assert resumed["turns"][0]["steps"][0]["detail"] == ["make check"]
    original_window = feed._window

    def bounded_window(path, size, window, *args, **kwargs):
        assert window <= feed.MAX_WINDOW
        return original_window(path, size, window, *args, **kwargs)

    monkeypatch.setattr(feed, "_window", bounded_window)
    previous = feed.feed_page(str(path), before_id=resumed["turns"][0]["id"], agent="claude")
    assert [t["id"] for t in previous["turns"]] == ["original"] and not previous["has_more"]


@pytest.mark.parametrize("new_prompt", [False, True])
def test_stale_flat_cursor_returns_a_replacement(monkeypatch, write_rollout, new_prompt):
    monkeypatch.setattr(feed, "FIRST_WINDOW", 8192)
    monkeypatch.setattr(feed, "MAX_WINDOW", 16384)
    path, _ = long_rollout(write_rollout, 90_000)
    first = feed.feed_page(path, turns=1, agent="codex")
    [old] = first["turns"]
    pad = cx("response_item", {"type": "function_call_output", "call_id": "padding", "output": "x " * 2048})
    reply_time = "2026-09-01T11:00:00Z"
    with open(path, "a") as fh:
        fh.write(pad * 10 + (cx_user("New prompt", ts=reply_time) if new_prompt else "")
                 + cx_exec("make more") + cx_agent("Later reply", ts=reply_time))

    polled = feed.feed_page(path, turns=1, since_id=old["id"], history=first["history"], agent="codex")
    assert polled["reset"] and polled.get("replaces") == old["id"]
    [latest] = polled["turns"]
    assert latest["id"] != old["id"] and latest["reply"] == "Later reply"
    assert bool(latest.get("continued")) is not new_prompt
    assert polled["turns"] == feed.feed_page(path, turns=1, history=polled["history"], agent="codex")["turns"]
    if not new_prompt:
        previous = feed.feed_page(path, turns=1, before_id=latest["id"], history=polled["history"], agent="codex")
        assert [t["prompt"] for t in previous["turns"]] == ["Last real prompt"]


def test_claude_poll_reuses_frozen_prompt_seek_after_append(tmp_path, monkeypatch):
    monkeypatch.setattr(feed, "FIRST_WINDOW", 1024)
    monkeypatch.setattr(feed, "MAX_WINDOW", 4096)
    path = tmp_path / "claude.jsonl"
    path.write_text(user_text("Original prompt") + tool_result("x" * 2048) * 10 + assistant_text(REPLY))
    [tail] = feed.feed_page(str(path), agent="claude")["turns"]
    find_prompt = feed_seek.find_prompt
    seeks = []

    def track_seek(fh, end, agent):
        seeks.append(end)
        return find_prompt(fh, end, agent)

    monkeypatch.setattr(feed_seek, "find_prompt", track_seek)
    with path.open("a") as fh:
        fh.write(assistant_text("Updated reply"))
    [updated] = feed.feed_page(str(path), since_id=tail["id"], agent="claude")["turns"]
    assert updated["id"] == tail["id"] and updated["reply"] == "Updated reply"
    [previous] = feed.feed_page(str(path), before_id=tail["id"], agent="claude")["turns"]
    assert previous["prompt"] == "Original prompt"
    assert seeks == []

    # A same-size rewrite can change the prompt without changing the cursor's size.
    path.write_text(path.read_text().replace("Original prompt", "Replaced prompt"))
    [previous] = feed.feed_page(str(path), before_id=tail["id"], agent="claude")["turns"]
    assert previous["prompt"] == "Replaced prompt"


def test_claude_seek_skips_tool_only_records_and_keeps_mixed_prompts(tmp_path, monkeypatch):
    prompt = rec(type="user", uuid="mixed", timestamp="2026-09-01T10:00:00Z",
                 message={"role": "user", "content": [
                     {"type": "tool_result", "content": "result"},
                     {"type": "image"}, {"type": "text", "text": "After the tool"}]})
    path = tmp_path / "claude.jsonl"
    path.write_text(prompt + tool_result("tool output " * 100) * 10)
    loads = feed_seek.json.loads
    decoded = []

    def track_decode(raw):
        decoded.append(raw)
        return loads(raw)

    with path.open("rb") as fh, monkeypatch.context() as m:
        m.setattr(feed_seek.json, "loads", track_decode)
        found = feed_seek.find_prompt(fh, path.stat().st_size, "claude")
    assert found.record["uuid"] == "mixed"
    assert decoded == [prompt.encode()]


def test_claude_seek_keeps_string_prompt_with_nested_tool_metadata(tmp_path):
    path = tmp_path / "claude.jsonl"
    path.write_text(rec(type="user", uuid="string", timestamp="2026-09-01T10:00:00Z",
                        metadata={"content": [{"type": "tool_result", "content": "result"}]},
                        message={"role": "user", "content": "Keep this prompt"}))
    with path.open("rb") as fh:
        found = feed_seek.find_prompt(fh, path.stat().st_size, "claude")
    assert found.record["uuid"] == "string"


def test_join_keeps_the_record_crossing_the_window_start(tmp_path, monkeypatch):
    monkeypatch.setattr(feed, "FIRST_WINDOW", 1024)
    monkeypatch.setattr(feed, "MAX_WINDOW", 16384)
    prompt = user_text("Prompt", uuid="prompt")
    prefix = prompt + rec(type="progress", data="p" * 240)
    crossing = assistant_text("The reply at the join")
    end = assistant_text(REPLY)
    offset = len(prefix) + len(crossing) // 2
    padding = rec(type="progress", data="")
    needed = offset + feed.MAX_WINDOW - len(prefix) - len(crossing) - len(end) - len(padding)
    path = tmp_path / "join.jsonl"
    path.write_text(prefix + crossing + rec(type="progress", data="x" * needed) + end)
    assert path.stat().st_size - feed.MAX_WINDOW == offset
    assert len(prompt) < offset < len(prompt) + feed.FIRST_WINDOW
    [tail] = feed.feed_page(str(path), agent="claude")["turns"]
    [previous] = feed.feed_page(str(path), before_id=tail["id"], agent="claude")["turns"]
    assert previous["reply"] == "The reply at the join"
    assert not tail.get("gap_before")


@pytest.mark.parametrize("agent", ["claude", "codex"])
def test_previous_recovers_prompt_with_oversized_image(tmp_path, write_rollout, agent):
    image = "A" * (feed.MAX_WINDOW + 4)
    if agent == "claude":
        # Put the text after the image to catch prefix-only recovery.
        prompt = rec(type="user", uuid="image-prompt", timestamp="2026-09-01T10:00:00Z",
                     message={"content": [{"type": "image", "source": {"data": image}},
                                          {"type": "text", "text": "Describe the image"}]})
        path = str(tmp_path / "image.jsonl")
        work = assistant_text(REPLY)
    else:
        prompt = cx("event_msg", {"type": "user_message", "images": [image], "message": "Describe the image"})
        path = write_rollout([cx_meta(TID)], thread_id=TID)
        work = cx_agent(REPLY)
    with open(path, "ab") as fh:
        fh.write((prompt + work).encode())
    latest = feed.feed_page(path, agent=agent)
    [tail] = latest["turns"]
    previous = feed.feed_page(path, before_id=tail["id"], history=latest.get("history"), agent=agent)
    [turn] = previous["turns"]
    assert turn["prompt"] == "Describe the image" and turn["images"] == 1
    assert not previous["has_more"]


def test_segmented_continuation_respects_ancestor_cutoff_and_duplicate_turns(rollout):
    prefix = [cx_meta(TID), *turn("First", 1), *turn("Last retained prompt", 2),
              *turn("Shadowed prompt", 3, "duplicate")]
    rollout(*prefix[1:], *turn("Past cutoff", 4))
    head = rollout(segment=A, history=base_ref(TID, size(prefix)))
    with open(head, "a") as fh:
        for i in range(16):
            key = "duplicate" if i == 0 else f"goal-{i}"
            fh.write(cx("event_msg", {"type": "task_started", "turn_id": key})
                     + goal_message() + cx_exec("make segment") + cx_agent(REPLY))
    latest = feed.feed_page(head, turns=1, agent="codex")
    [tail] = latest["turns"]
    assert tail["continued"] and tail["goal"] and latest["has_more"]
    assert tail["gap_before"]
    with open(head, "a") as fh:
        fh.write("".join(turn("New prompt during the click", 10)))
    resumed = feed.feed_page(head, turns=1, since_id=tail["id"], history=latest["history"], agent="codex")
    rebuilt, new = resumed["turns"]
    assert rebuilt["id"] == tail["id"] and rebuilt["reply"] == REPLY and rebuilt["gap_before"]
    assert new["prompt"] == "New prompt during the click"
    previous = feed.feed_page(head, turns=1, before_id=rebuilt["id"], history=resumed["history"], agent="codex")
    [prompt] = previous["turns"]
    assert prompt["prompt"] == "Last retained prompt" and previous["has_more"]
    older = feed.feed_page(head, before_id=prompt["id"], history=previous["history"], agent="codex")
    assert [t["prompt"] for t in older["turns"]] == ["First"] and not older["has_more"]


@pytest.mark.parametrize("fake", [
    {"type": "user_message", "message": "<task-notification>Tool finished</task-notification>"},
    {"type": "item_completed", "item": {"type": "UserMessage", "content": []}},
])
def test_projected_seek_skips_groups_without_real_prompts(rollout, fake):
    prefix = [cx_meta(TID), *turn("Real prompt", 1)]
    rollout(*prefix[1:])
    tail_records = [cx("event_msg", {"type": "task_started", "turn_id": "fake"}), cx("event_msg", fake)]
    for i in range(14):
        tail_records.extend([cx("event_msg", {"type": "task_started", "turn_id": f"work-{i}"}),
                             cx_agent(f"Synthetic reply {i}")])
    head = rollout(*tail_records, segment=A, history=base_ref(TID, size(prefix)))
    latest = feed.feed_page(head, turns=1, agent="codex")
    [tail] = latest["turns"]
    assert latest["has_more"] and tail["continued"]
    previous = feed.feed_page(head, turns=1, before_id=tail["id"], history=latest["history"], agent="codex")
    assert [t["prompt"] for t in previous["turns"]] == ["Real prompt"]


@pytest.mark.parametrize("new_prompt", [False, True])
def test_projected_poll_bounds_work_after_a_stale_cursor(rollout, monkeypatch, new_prompt):
    prefix = [cx_meta(TID), *turn("Earlier", 1)]
    rollout(*prefix[1:])

    def work(i):
        return cx("event_msg", {"type": "task_started", "turn_id": f"work-{i}"}) + cx_agent(f"Reply {i}")

    head = rollout(*(work(i) for i in range(14)), segment=A, history=base_ref(TID, size(prefix)))
    first = feed.feed_page(head, turns=1, agent="codex")
    [old] = first["turns"]
    assert old["continued"]
    with open(head, "a") as fh:
        fh.writelines(work(i) for i in range(14, 414))
        if new_prompt:
            fh.writelines(turn("New prompt", 2))
    convert = codex_feed.Converter.convert
    converted = []

    def track_convert(self, record):
        converted.append(record["type"])
        return convert(self, record)

    monkeypatch.setattr(codex_feed.Converter, "convert", track_convert)
    latest = feed.feed_page(head, turns=1, since_id=old["id"], history=first["history"], agent="codex")
    assert len(converted) < 100
    assert latest["reset"] and latest["replaces"] == old["id"]
    [current] = latest["turns"]
    assert bool(current.get("continued")) is not new_prompt
    assert current["reply"] == ("reply New prompt" if new_prompt else "Reply 413")


@pytest.mark.skipif(os.environ.get("ATLAS_RUN_SLOW") != "1", reason="writes a 180 MB rollout")
def test_cold_codex_backward_seek_180_mb(write_rollout):
    path, expected = long_rollout(write_rollout, 180_000_000)
    # macOS F_NOCACHE bypasses the page cache on both the test copy and the read descriptor.
    if os.uname().sysname != "Darwin":
        pytest.skip("cold scan benchmark uses macOS F_NOCACHE")
    cold_path = path + ".cold"
    with open(path, "rb") as source, open(cold_path, "wb") as cold:
        fcntl.fcntl(cold, 48, 1)  # F_NOCACHE
        while True:
            block = source.read(1024 * 1024)
            if not block:
                break
            cold.write(block)
        cold.flush()
        os.fsync(cold.fileno())
    with open(cold_path, "rb") as fh:
        fcntl.fcntl(fh, 48, 1)
        start = time.perf_counter()
        found = feed_seek.last_prompt(fh, os.path.getsize(cold_path), "codex")
        elapsed = time.perf_counter() - start
    print(f"Cold backward seek over {os.path.getsize(cold_path):,} bytes: {elapsed * 1000:.1f} ms")
    assert found == expected
    assert elapsed < 0.4
