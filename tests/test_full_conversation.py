"""Ordered conversation segments from synthetic Claude, Codex and OpenCode records."""
import json
import os
from pathlib import Path

import pytest

from atlas import claude_tail, cli, db, feed, feed_seek, index, opencode_feed, prompt_queue, search, store
from tests.conftest import assistant_text, assistant_tool, cx, cx_agent, cx_exec, cx_meta, cx_user, rec, user_text
from tests.test_prompt_queue import op

AT = "2026-09-01T10:02:30.000Z"


def queued(prompt, mode="prompt", origin="human", human=True, **extra):
    at = extra.setdefault("timestamp", AT)
    return rec(type="attachment", uuid="queued", timestamp=at, attachment={
        "type": "queued_command", "commandMode": mode, "origin": {"kind": origin},
        "humanTurn": human, "prompt": prompt, "timestamp": AT, **extra,
    })


def timeline(turn):
    return [
        (entry["kind"], [chip["text"] for chip in entry["steps"]] if entry["kind"] == "steps"
         else turn["reply"] if entry["kind"] == "reply" else entry["text"])
        for entry in turn["timeline"]
        if entry["kind"] != "omitted"
    ]


def test_claude_conversation_interleaves_blocks_steps_and_real_human_input(write_session):
    shell = assistant_tool("Bash", {"command": "ls"})
    path = write_session("p", [
        user_text("Start here", uuid="start"),
        rec(type="assistant", timestamp=AT, message={"content": [
            {"type": "text", "text": "First"},
            {"type": "tool_use", "name": "Bash", "input": {"command": "pwd"}},
            {"type": "text", "text": "Second"},
        ]}),
        shell, shell, shell, op("enqueue", "And this", ts=AT), queued("And this"), op("remove", "And this"),
        queued("Notification", "task-notification", "task-notification"),
        queued("Wrong mode", mode="task-notification"), queued("Peer input", origin="peer"),
        queued("Synthetic", human=False),
        assistant_text("Third"), assistant_tool("Read", {"file_path": "README.md"}),
    ])
    [live] = feed.feed_page(path, full_text=True, agent="claude")["turns"]
    assert timeline(live) == [
        ("assistant", "First"), ("steps", ["1 command"]), ("assistant", "Second"),
        ("steps", ["3 commands"]), ("user", "And this"), ("reply", "Third"), ("steps", ["read 1 file"]),
    ]
    assert next(item for item in live["timeline"] if item["kind"] == "user")["at"] == AT
    with open(path, "a") as fh:
        fh.write(assistant_text("Final answer"))
    page = feed.feed_page(path, since_id=live["id"], full_text=True, agent="claude")
    [updated] = page["turns"]
    assert updated["id"] == "start" and page["has_more"] is None
    assert timeline(updated)[-3:] == [("assistant", "Third"), ("steps", ["read 1 file"]), ("reply", "Final answer")]
    [steps] = feed.feed_page(path, with_events=True, agent="claude")["turns"]
    assert "timeline" not in steps and len(steps["steps"]) == 2


def test_delivered_claude_prompt_is_indexed_once_and_queue_clears(atlas_env, write_session):
    prompt = "remember the jacaranda"
    enqueued = AT.replace(".000Z", ".200Z")
    path = write_session("p", [user_text("Start here"), assistant_text("Working")])
    root = str(atlas_env["projects"])
    with db.connect(str(atlas_env["home"] / "atlas.sqlite3")) as conn:
        index.index_all(conn, roots={"claude": root})
        assert not search.search(conn, "jacaranda", scope="prompts")
        with open(path, "a") as fh:
            fh.write(queued([{"type": "text", "text": "remember"},
                             {"type": "image", "source": {"data": "privatebase64"}},
                             {"type": "text", "text": "the jacaranda"}])
                     + queued("unsearchablepeer", origin="peer")
                     + queued("unsearchablenotice", "task-notification", "task-notification")
                     + op("enqueue", prompt, ts=enqueued))
        assert not prompt_queue.queued_messages(path)
        assert claude_tail.last_messages(path)["prompt"] == prompt
        with open(path, "a") as fh:
            fh.write(op("remove", prompt) + assistant_text("Done"))
        index.index_all(conn, roots={"claude": root})
        found, = search.search(conn, "jacaranda", scope="prompts")
        assert found["human_turns"] == 2 and found["last_prompt"] == prompt
        assert search.load_prompts(conn, found["session_id"]) == ["Start here", prompt]
        assert search.local_state(conn, found["session_id"])["last_prompt"] == prompt
        for word in ("unsearchablepeer", "unsearchablenotice", "privatebase64"):
            assert not search.search(conn, word, scope="all")
        assert not prompt_queue.queued_messages(path)
    [turn] = feed.feed_page(path, agent="claude")["turns"]
    [message] = [entry for entry in turn["timeline"] if entry["kind"] == "user"]
    assert message["text"] == prompt and message["images"] == 1
    assert "privatebase64" not in json.dumps(turn)


def test_queued_message_metadata_cannot_replace_the_latest_delivered_prompt(atlas_env, write_session):
    root = str(atlas_env["projects"])
    path = write_session("p", [user_text("Start here"), queued("Follow the route"),
                               rec(type="last-prompt", lastPrompt="Start here")])
    with db.connect(str(atlas_env["home"] / "atlas.sqlite3")) as conn:
        index.index_all(conn, roots={"claude": root})
        assert conn.execute("SELECT last_prompt FROM sessions").fetchone()[0] == "Follow the route"
        with open(path, "a") as fh:
            fh.write(user_text("Next request"))
        index.index_all(conn, roots={"claude": root})
        assert conn.execute("SELECT last_prompt FROM sessions").fetchone()[0] == "Next request"


def test_delivery_does_not_remove_a_second_queued_copy(write_session):
    text = "Send the result"
    later = AT.replace("30.000", "31.000")
    enqueued = AT.replace(".000Z", ".200Z")
    path = write_session("p", [queued(text), op("enqueue", text, ts=enqueued), op("enqueue", text, ts=later)])
    assert prompt_queue.queued_messages(path) == [{"text": text, "at": later}]
    with open(path, "a") as fh:
        fh.write(queued(text, timestamp=later.replace(".000Z", ".500Z"))
                 + op("enqueue", text, ts=later.replace(".000Z", ".700Z")))
    assert prompt_queue.queued_messages(path) == [{"text": text, "at": later}]
    with open(path, "a") as fh:
        fh.write(op("remove", text))
    assert prompt_queue.queued_messages(path) == [{"text": text, "at": later}]
    with open(path, "a") as fh:
        fh.write(op("remove", text))
    assert prompt_queue.queued_messages(path) == []


def test_stale_attachment_time_does_not_move_the_card_back(write_session):
    newer = AT.replace("30.000", "32.000")
    path = write_session("p", [user_text("Start"), assistant_text("Working", ts=newer), queued("Steer")])
    found = claude_tail.last_messages(path)
    assert (found["last_at"], found["prompt_at"], found["reply_at"]) == (newer, newer, newer)
    assert found["prompt"] == "Steer"
    [turn] = feed.feed_page(path, agent="claude")["turns"]
    assert turn["timeline"][-1]["at"] == AT


def test_unmatched_enqueue_stays_pending(write_session):
    text = "Send the result"
    later = AT.replace("30.000", "35.000")
    path = write_session("p", [queued(text), op("enqueue", text, ts=later)])
    assert prompt_queue.queued_messages(path) == [{"text": text, "at": later}]


def test_conversation_caps_interim_count_and_length(write_session):
    path = write_session("p", [user_text("Start here"), *(
        assistant_text(f"{i} " + "x" * 8000 + f" tail {i}") + assistant_tool("Bash", {"command": "ls"})
        for i in range(50)), assistant_text("Final answer")])
    [turn] = feed.feed_page(path, full_text=True, agent="claude")["turns"]
    interims = [entry for entry in turn["timeline"] if entry["kind"] == "assistant"]
    assert 0 < len(interims) <= 16
    assert turn["timeline"][0] == {"kind": "omitted", "messages": 50 - len(interims), "steps": 34}
    assert all(len(entry["text"]) <= feed.REPLY_CHARS + 4 < entry["text_len"] for entry in interims)
    assert interims[-1]["text"].endswith("tail 49")
    assert turn["reply"] == "Final answer"


def test_conversation_keeps_final_reply_when_newer_messages_fill_the_cap(write_session):
    cmd = assistant_tool("Bash", {"command": "ls"})
    path = write_session("p", [
        user_text("Root"), cmd, assistant_text("Earlier note"), assistant_text("Final answer"),
        cmd, queued("Steer 0"), cmd, queued("Steer 1"), cmd,
        *(queued(f"Steer {i}") for i in range(2, 17)),
    ])
    [turn] = feed.feed_page(path, agent="claude")["turns"]
    assert turn["timeline"][:3] == [
        {"kind": "omitted", "messages": 1, "steps": 1},
        {"kind": "reply"},
        {"kind": "omitted", "messages": 2, "steps": 2},
    ]
    assert timeline(turn) == [("reply", "Final answer"), ("steps", ["1 command"]),
                              *(("user", f"Steer {i}") for i in range(2, 17))]


@pytest.mark.parametrize("needs_price", [False, True])
def test_unreadable_claude_upgrade_does_not_starve_cli_index(write_session, write_rollout, monkeypatch, needs_price):
    sid = "11111111-1111-1111-1111-111111111111"
    tid = "019e0000-cccc-7000-8000-0000000000ff"
    answer = rec(type="assistant", timestamp=AT,
                 message={"id": "m1", "model": "claude-haiku-4-5", "usage": {"output_tokens": 10},
                          "content": [{"type": "text", "text": "Working"}]})
    path = write_session("p", [user_text("Claude root"), answer, queued("Follow up")],
                         session_id=sid)
    conn = db.connect()
    with monkeypatch.context() as old:
        old.setattr(prompt_queue, "delivered_prompt", lambda rec: None)
        old.setattr(store, "STATE_VERSION", 4)
        old.setitem(index.agents._CATALOG, "claude",
                    index.agents.catalog_policy("claude")._replace(parser_revision=4))
        assert cli.main(["index"]) == 0
    db.set_meta(conn, "copies_scanned", "0")
    if needs_price:
        conn.execute("UPDATE activity SET cost=NULL WHERE session_id=? AND model IS NOT NULL", (sid,))
    conn.commit()
    assert index.reindex_due(conn)

    def claude_state():
        return tuple(conn.execute(
            "SELECT p.version, s.human_turns FROM parse_state p JOIN sessions s USING(session_id) "
            "WHERE s.session_id=?", (sid,)).fetchone())

    os.chmod(path, 0)
    try:
        write_rollout([cx_meta(tid), cx_user("New Codex"), cx_agent("Reply")], thread_id=tid)
        assert cli.main(["index", "--paced"]) == 0
        row = conn.execute("SELECT agent FROM sessions WHERE session_id=?", (tid,)).fetchone()
        assert row and row[0] == "codex"
        assert not index.reindex_due(conn)
        assert db.get_meta(conn, "copies_scanned") == "1"
        assert cli.main(["index", "--paced"]) == 0
        assert claude_state() == (4, 1)
    finally:
        os.chmod(path, 0o600)
    assert cli.main(["index", "--paced"]) == 0
    assert claude_state() == (store.STATE_VERSION, 2)
    assert conn.execute("SELECT cost FROM activity WHERE session_id=? AND key='m1'", (sid,)).fetchone()[0] > 0


def test_claude_steering_survives_continued_tail_and_previous(write_session, monkeypatch):
    monkeypatch.setattr(feed, "FIRST_WINDOW", 1024)
    monkeypatch.setattr(feed, "MAX_WINDOW", 4096)
    path = write_session("p", [
        user_text("Root prompt", uuid="root"), assistant_text("Initial"),
        rec(type="progress", data="x" * 7000), queued("A late direction"),
    ])
    [tail] = feed.feed_page(path, agent="claude")["turns"]
    assert tail["continued"] and tail["gap_before"]
    assert timeline(tail) == [("user", "A late direction")]
    with open(path, "a") as fh:
        fh.write(assistant_text("Following it"))
    [updated] = feed.feed_page(path, since_id=tail["id"], agent="claude")["turns"]
    assert updated["id"] == tail["id"]
    assert timeline(updated) == [("user", "A late direction"), ("reply", "Following it")]
    [first] = feed.feed_page(path, before_id=tail["id"], agent="claude")["turns"]
    assert first["id"] == "root" and first["reply"] == "Initial"


def test_codex_steering_uses_same_turn_and_preserves_steps(write_rollout, monkeypatch):
    monkeypatch.setattr(feed, "FIRST_WINDOW", 1024)
    monkeypatch.setattr(feed, "MAX_WINDOW", 4096)
    tid = "019e0000-cccc-7000-8000-000000000003"
    start = cx("event_msg", {"type": "task_started", "turn_id": "t1"})
    path = write_rollout([cx_meta(tid), start, cx_user("Root prompt"), cx_agent("First note"),
                          cx_exec("make check")], thread_id=tid)
    [first] = feed.feed_page(path, agent="codex")["turns"]
    with open(path, "a") as fh:
        fh.write(cx_agent("First note", AT) + cx_user("Change direction", AT) + cx_agent("Final answer"))
    [updated] = feed.feed_page(path, since_id=first["id"], agent="codex")["turns"]
    assert updated["id"] == first["id"]
    assert timeline(updated) == [("assistant", "First note"), ("steps", ["1 command"]), ("assistant", "First note"),
                                 ("user", "Change direction"), ("reply", "Final answer")]
    original = Path(path).read_text()
    pad = cx("response_item", {"type": "function_call_output", "call_id": "pad", "output": "x" * 6000})
    Path(path).write_text(original.replace(cx_user("Change direction", AT), pad + cx_user("Change direction", AT)))
    [tail] = feed.feed_page(path, agent="codex")["turns"]
    assert tail["continued"] and tail["gap_before"]
    assert timeline(tail) == [("user", "Change direction"), ("reply", "Final answer")]
    [earlier] = feed.feed_page(path, before_id=tail["id"], agent="codex")["turns"]
    assert earlier["id"] == first["id"] and earlier["prompt"] == "Root prompt"


def _codex_text_item(role, text, ts=AT):
    return cx("event_msg", {"type": "item_completed", "item": {
        "type": role, "content": [{"type": "text", "text": text}]}}, ts)


def test_codex_pairs_copies_across_task_start_and_keeps_late_start_steering(write_rollout):
    tid = "019e0000-cccc-7000-8000-000000000003"
    path = write_rollout([cx_meta(tid), cx_user("Root"),
                          cx("event_msg", {"type": "task_started", "turn_id": "t1"}),
                          _codex_text_item("UserMessage", "Root"), cx_exec("ls"),
                          cx_user("Steer", AT), cx_exec("pwd"), cx_agent("Done")], thread_id=tid)
    [turn] = feed.feed_page(path, agent="codex")["turns"]
    assert turn["prompt"] == "Root"
    assert timeline(turn) == [("steps", ["1 command"]), ("user", "Steer"),
                              ("steps", ["1 command"]), ("reply", "Done")]


def test_codex_pairs_batched_copies_by_count(write_rollout):
    tid = "019e0000-cccc-7000-8000-000000000003"
    path = write_rollout([cx_meta(tid), cx_user("Root"), cx_agent("A"), cx_agent("B"), cx_agent("A"),
                          _codex_text_item("AgentMessage", "A"), _codex_text_item("AgentMessage", "B"),
                          _codex_text_item("AgentMessage", "A")], thread_id=tid)
    [turn] = feed.feed_page(path, agent="codex")["turns"]
    assert timeline(turn) == [("assistant", "A"), ("assistant", "B"), ("reply", "A")]


def test_codex_steps_keeps_steering_prompts(write_rollout):
    tid = "019e0000-cccc-7000-8000-000000000003"
    path = write_rollout([cx_meta(tid), cx("event_msg", {"type": "task_started", "turn_id": "t1"}),
                          cx_user("Root"), cx_exec("ls"), cx_user("Steer", AT),
                          cx_exec("pwd"), cx_agent("Done")], thread_id=tid)
    turns = feed.feed_page(path, with_events=True, agent="codex")["turns"]
    assert [(turn["prompt"], turn["steps"][0]["detail"]) for turn in turns] == [
        ("Root", ["ls"]), ("Steer", ["pwd"])]


def test_codex_poll_reuses_task_seek_after_append_and_invalidates_after_rewrite(write_rollout, monkeypatch):
    monkeypatch.setattr(feed, "FIRST_WINDOW", 1024)
    monkeypatch.setattr(feed, "MAX_WINDOW", 4096)
    tid = "019e0000-cccc-7000-8000-000000000003"
    pad = cx("response_item", {"type": "function_call_output", "call_id": "pad", "output": "x" * 8000})
    root_at = "2026-09-01T10:00:02.000Z"
    contents = [cx_meta(tid), cx_user("Root", root_at), _codex_text_item("UserMessage", "Root"),
                cx("event_msg", {"type": "task_started", "turn_id": "t1"}),
                pad, cx_user("Steer", AT), cx_agent("Done")]
    path = Path(write_rollout(contents, thread_id=tid))
    with path.open("rb") as fh:
        prompt = feed_seek.find_prompt(fh, path.stat().st_size, "codex")
        assert prompt.record["timestamp"] == root_at
    [tail] = feed.feed_page(str(path), agent="codex")["turns"]
    assert tail["continued"]
    scans = []
    original = feed_seek._matching_records

    def measured(fh, begin, end, marks, *args, **kwargs):
        scans.append((end - begin, marks))
        return original(fh, begin, end, marks, *args, **kwargs)

    monkeypatch.setattr(feed_seek, "_matching_records", measured)
    with path.open("a") as fh:
        fh.write(cx_agent("Newest"))
    [updated] = feed.feed_page(str(path), since_id=tail["id"], agent="codex")["turns"]
    assert updated["id"] == tail["id"] and updated["reply"] == "Newest"
    assert not any(size > 4096 and marks != feed_seek.codex_feed.GOAL_MARKS for size, marks in scans)
    path.write_text("".join(contents).replace('"Root"', '"Next"'))
    [earlier] = feed.feed_page(str(path), before_id=tail["id"], agent="codex")["turns"]
    assert earlier["prompt"] == "Next" and earlier["prompt_at"] == root_at
    root_id = earlier["id"]
    with path.open("a") as fh:
        fh.write(cx("event_msg", {"type": "task_complete", "last_agent_message": "Done"}))
    [finished] = feed.feed_page(str(path), agent="codex")["turns"]
    [earlier] = feed.feed_page(str(path), before_id=finished["id"], agent="codex")["turns"]
    assert earlier["id"] == root_id


def test_codex_previous_keeps_a_steer_with_an_oversized_pre_task_prompt(write_rollout, monkeypatch):
    monkeypatch.setattr(feed, "FIRST_WINDOW", 1024)
    monkeypatch.setattr(feed, "MAX_WINDOW", 4096)
    tid = "019e0000-cccc-7000-8000-000000000003"
    root = "Root " + "x" * 6000
    pad = cx("response_item", {"type": "function_call_output", "call_id": "pad", "output": "x" * 8000})
    path = write_rollout([cx_meta(tid), cx_user(root),
                          cx("event_msg", {"type": "task_started", "turn_id": "t1"}),
                          cx_user("Steer", AT), pad, cx_agent("Done")], thread_id=tid)
    [tail] = feed.feed_page(path, agent="codex")["turns"]
    assert tail["continued"]
    [earlier] = feed.feed_page(path, before_id=tail["id"], full_text=True, agent="codex")["turns"]
    assert earlier["prompt"] == root
    assert timeline(earlier) == [("user", "Steer")]


def test_opencode_keeps_text_and_tools_in_content_order():
    rows = [
        {"id": "p", "type": "user", "time_created": 1000, "data": json.dumps({"text": "Root prompt"})},
        {"id": "a", "type": "assistant", "time_created": 2000, "data": json.dumps({
            "time": {"completed": 3000}, "content": [
                {"type": "text", "text": "First note"},
                {"type": "tool", "name": "bash", "state": {"input": {"command": "pwd"}, "status": "completed"}},
                {"type": "text", "text": "Final answer"},
            ],
        })},
    ]
    [turn] = feed.build(opencode_feed._records(rows))
    assert timeline(turn) == [("assistant", "First note"), ("steps", ["1 command"]), ("reply", "Final answer")]
