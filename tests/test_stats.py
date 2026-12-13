"""The "Statistics" tab: active time, a reply counted once, subagents, an appended file, period."""
from __future__ import annotations

import os
from datetime import datetime, timezone

from atlas import db, index, stats
from tests.conftest import rec, tool_result, user_text

NOW = datetime(2026, 9, 1, 18, 0, tzinfo=timezone.utc)


def answer(mid, ts, tools=(), model="claude-opus-5", uuid=None, sidechain=False, **usage):
    base = {"input_tokens": 100, "output_tokens": 10, "cache_read_input_tokens": 1000,
            "cache_creation_input_tokens": 0}
    base.update(usage)
    content = [{"type": "tool_use", "id": f"t{i}", "name": name, "input": args}
               for i, (name, args) in enumerate(tools)] or [{"type": "text", "text": "ок"}]
    return rec(type="assistant", timestamp=ts, uuid=uuid or mid + ts, isSidechain=sidechain,
               cwd="/Users/u/Code/demo", entrypoint="cli",
               message={"id": mid, "role": "assistant", "model": model, "usage": base,
                        "content": content})


def prompt(text, ts, uid):
    return user_text(text, ts=ts, uuid=uid)


def _index(atlas_env):
    conn = db.connect()
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    return conn


def _totals(conn, period="all"):
    return stats.summary(conn, period, now=NOW)["totals"]


def test_active_time_skips_long_pauses(atlas_env, write_session):
    write_session("p", [
        prompt("сделай отчёт", "2026-09-01T10:00:00.000Z", "u1"),
        answer("m1", "2026-09-01T10:01:00.000Z", tools=[("Bash", {"command": "ls"})]),
        tool_result("ok", ts="2026-09-01T10:03:00.000Z"),
        answer("m2", "2026-09-01T10:04:00.000Z"),
        prompt("ещё", "2026-09-01T11:00:00.000Z", "u2"),          # a 56-minute pause is not work
        answer("m3", "2026-09-01T11:02:00.000Z"),
    ])
    t = _totals(_index(atlas_env))
    assert t["active_s"] == 60 + 180 + 120
    assert t["wall_s"] == t["active_s"]
    assert (t["sessions"], t["prompts"], t["answers"]) == (1, 2, 3)


def test_answer_split_into_records_and_copied_by_resume_counts_once(atlas_env, write_session):
    first = [prompt("задача", "2026-09-01T10:00:00.000Z", "u1"),
             answer("m1", "2026-09-01T10:01:00.000Z", uuid="a"),
             answer("m1", "2026-09-01T10:01:01.000Z", uuid="b",
                    tools=[("Skill", {"skill": "browse"})])]
    write_session("p", first)
    # A resumed session carries a copy of the same history plus its own new reply.
    write_session("p", [*first, prompt("дальше", "2026-09-01T12:00:00.000Z", "u9"),
                                answer("m2", "2026-09-01T12:01:00.000Z")])
    conn = _index(atlas_env)
    t = _totals(conn)
    assert t["answers"] == 2 and t["prompts"] == 2
    assert t["tokens"]["output"] == 20
    assert t["tokens"]["total"] == 2 * (100 + 10 + 1000)
    skills = stats.summary(conn, "all", now=NOW)["skills"]
    assert skills == [{"name": "browse", "count": 1}]


def test_subagent_tokens_count_but_its_time_does_not(atlas_env, write_session):
    path = write_session("p", [prompt("проверь", "2026-09-01T10:00:00.000Z", "u1"),
                               answer("m1", "2026-09-01T10:01:00.000Z",
                                      tools=[("Agent", {"subagent_type": "Explore"})])])
    sub = os.path.join(path[:-len(".jsonl")], "subagents")
    os.makedirs(sub)
    with open(os.path.join(sub, "agent-a1.jsonl"), "w") as fh:
        fh.write(answer("s1", "2026-09-01T10:01:30.000Z"))
        # Even without the isSidechain flag the time is not counted: the subagent file runs in parallel.
        fh.write(answer("s2", "2026-09-01T10:05:00.000Z"))
    s = stats.summary(_index(atlas_env), "all", now=NOW)
    assert s["totals"]["answers"] == 3
    assert s["totals"]["active_s"] == 60
    assert s["agents"] == [{"name": "Explore", "count": 1}]


def test_appended_tail_is_not_counted_twice(atlas_env, write_session):
    path = write_session("p", [prompt("раз", "2026-09-01T10:00:00.000Z", "u1"),
                               answer("m1", "2026-09-01T10:01:00.000Z")])
    conn = _index(atlas_env)
    with open(path, "a") as fh:
        fh.write(prompt("/loop 5m", "2026-09-01T10:03:00.000Z", "u2")
                 .replace("/loop 5m", "<command-name>/loop</command-name><command-args>5m</command-args>"))
        fh.write(answer("m2", "2026-09-01T10:04:00.000Z"))
    os.utime(path, None)
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    s = stats.summary(conn, "all", now=NOW)
    assert (s["totals"]["answers"], s["totals"]["prompts"]) == (2, 2)
    assert s["totals"]["active_s"] == 60 + 120 + 60
    assert s["skills"] == [{"name": "/loop", "count": 1}]


def test_period_takes_only_its_part_of_a_long_session(atlas_env, write_session):
    write_session("p", [prompt("вчера", "2026-08-31T10:00:00.000Z", "u1"),
                        answer("m1", "2026-08-31T10:01:00.000Z"),
                        prompt("сегодня", "2026-09-01T17:00:00.000Z", "u2"),
                        answer("m2", "2026-09-01T17:01:00.000Z")])
    conn = _index(atlas_env)
    since, _ = stats.window("today", NOW.astimezone())
    s = stats.summary(conn, "today", now=NOW.astimezone())
    expected = 1 if since <= datetime(2026, 9, 1, 17, 0, tzinfo=timezone.utc) else 2
    assert s["totals"]["answers"] == expected
    assert s["previous"]["answers"] >= 0
    assert _totals(conn)["answers"] == 2


def test_wall_time_merges_parallel_sessions():
    rows = [{"act": 600, "ts": "2026-09-01T10:10:00.000Z"},
            {"act": 600, "ts": "2026-09-01T10:15:00.000Z"},      # runs in parallel with the first
            {"act": 60, "ts": "2026-09-01T12:00:00.000Z"}]
    assert stats.wall_seconds(rows) == 900 + 60


def test_mcp_calls_group_by_server():
    assert stats.tool_group("mcp__mcp-atlassian__jira_get_issue") == ("tools", "MCP mcp-atlassian")
    assert stats.tool_group("Skill:browse") == ("skills", "browse")
    assert stats.tool_group("Bash") == ("tools", "Bash")


def test_answer_continued_in_the_next_pass_adds_its_time(atlas_env, write_session):
    path = write_session("p", [prompt("раз", "2026-09-01T10:00:00.000Z", "u1"),
                               answer("m1", "2026-09-01T10:01:00.000Z", uuid="a")])
    conn = _index(atlas_env)
    with open(path, "a") as fh:                  # second block of the same reply — already in the tail
        fh.write(answer("m1", "2026-09-01T10:02:00.000Z", uuid="b",
                        tools=[("Bash", {"command": "ls"})]))
    os.utime(path, None)
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    s = stats.summary(conn, "all", now=NOW)
    assert s["totals"]["answers"] == 1
    assert s["totals"]["active_s"] == 120
    assert s["tools"] == [{"name": "Bash", "count": 1}]


BIG = {"input_tokens": 1_000_000}      # a cost that survives rounding to cents


def _background(line):
    cli, sdk = '"entrypoint":"cli"', '"entrypoint":"sdk-cli"'
    return line.replace('"entrypoint": "cli"', '"entrypoint": "sdk-cli"').replace(cli, sdk)


def _mixed(write_session):
    write_session("human", [prompt("задача", "2026-09-01T10:00:00.000Z", "u1"),
                            answer("hm1", "2026-09-01T10:01:00.000Z", **BIG)])
    write_session("nightly", [_background(prompt("nightly", "2026-09-01T03:00:00.000Z", "n1")),
                              _background(answer("bm1", "2026-09-01T03:01:00.000Z", **BIG))])


def test_auto_cost_is_the_background_part_of_the_cost(atlas_env, write_session):
    _mixed(write_session)
    conn = _index(atlas_env)
    both = stats.summary(conn, "all", automation=True, now=NOW)["totals"]
    human = stats.summary(conn, "all", automation=False, now=NOW)["totals"]
    assert human["auto_cost"] == 0
    assert both["cost"] > human["cost"] > 0
    assert both["auto_cost"] == round(both["cost"] - human["cost"], 2) > 0


def test_auto_cost_of_background_only_period_is_the_whole_cost(atlas_env, write_session):
    write_session("nightly", [_background(prompt("nightly", "2026-09-01T03:00:00.000Z", "n1")),
                              _background(answer("bm1", "2026-09-01T03:01:00.000Z", **BIG))])
    t = stats.summary(_index(atlas_env), "all", automation=True, now=NOW)["totals"]
    assert t["cost"] > 0 and t["auto_cost"] == t["cost"]


def test_auto_cost_is_zero_without_background_runs(atlas_env, write_session):
    write_session("human", [prompt("задача", "2026-09-01T10:00:00.000Z", "u1"),
                            answer("hm1", "2026-09-01T10:01:00.000Z", **BIG)])
    t = stats.summary(_index(atlas_env), "all", automation=True, now=NOW)["totals"]
    assert t["cost"] > 0 and t["auto_cost"] == 0


def test_background_rows_are_left_out_when_the_checkbox_is_off(atlas_env, write_session):
    _mixed(write_session)
    conn = _index(atlas_env)
    off = stats.summary(conn, "all", automation=False, now=NOW)["totals"]
    on = stats.summary(conn, "all", automation=True, now=NOW)["totals"]
    assert (off["sessions"], on["sessions"]) == (1, 2)
    assert off["answers"] == 1 and on["answers"] == 2


def test_previous_period_counts_background_cost_the_same_way(atlas_env, write_session):
    write_session("old", [_background(prompt("nightly", "2026-08-31T12:00:00.000Z", "n1")),
                          _background(answer("bm1", "2026-08-31T12:01:00.000Z", **BIG))])
    s = stats.summary(_index(atlas_env), "today", automation=True, now=NOW)
    assert s["previous"]["auto_cost"] == s["previous"]["cost"] > 0
