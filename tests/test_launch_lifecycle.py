"""Launch attempts in the real zsh launcher with isolated native stand-ins."""
from __future__ import annotations

import json
import os
import shlex
import subprocess
from pathlib import Path

import pytest

from tests.test_agent_script import HOOK, NEW, OLD, SCRIPT, _env

FIRST = "a" * 32
SECOND = "b" * 32


def _launch(env, work, agent, instance, attempt, *seed):
    return subprocess.Popen(
        ["/bin/zsh", str(SCRIPT), agent, instance, *seed], cwd=work,
        env={**env, "OBS_AGENT_LAUNCH_ATTEMPT": attempt, "OBS_AGENT_STRICT_LAUNCH": "1"},
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL,
    )


def _result(proc, code=0):
    out, err = proc.communicate(timeout=15)
    assert proc.returncode == code, (out, err)
    return out, err


def _mappings(env):
    registry = Path(env["OBS_AGENT_TERMINAL_STATE_DIR"], "resume.tsv")
    return [line.split("\t") for line in registry.read_text().splitlines()]


def _stub(env, kind, body):
    binary = Path(env["PATH"].split(":")[0]) / kind
    binary.write_text('#!/bin/zsh\n[[ "$1" == --help ]] && exit 0\n' + body)
    binary.chmod(0o755)


def test_allocated_claude_id_stays_provisional_after_a_crash(tmp_path):
    env, work = _env(tmp_path)
    _stub(env, "claude", "exit 12\n")
    with _launch(env, work, "claude", "preassigned", FIRST, "new", NEW, "first prompt") as proc:
        _result(proc, 12)
    assert [(row[2], row[5], row[6]) for row in _mappings(env)] == [(NEW, FIRST, "provisional")]
    marker = Path(env["OBS_AGENT_TERMINAL_STATE_DIR"], "preassigned.exited")
    assert marker.read_text().split()[:2] == [FIRST, "12"]


def test_claude_hook_verifies_the_preassigned_id_and_then_switches(tmp_path):
    env, work = _env(tmp_path)
    cmd = shlex.quote(str(HOOK))
    _stub(env, "claude", f"print -r -- '{{\"session_id\":\"{NEW}\"}}' | {cmd}\n")
    with _launch(env, work, "claude", "preassigned", FIRST, "new", NEW) as proc:
        _result(proc)
    assert [(row[2], row[5]) for row in _mappings(env)] == [(NEW, FIRST)]
    Path(env["OBS_AGENT_TERMINAL_CLAUDE_PROJECTS_DIR"], "-some-project", NEW + ".jsonl").write_text("{}\n")
    _stub(env, "claude", f"print -r -- '{{\"session_id\":\"{NEW}\"}}' | {cmd}\n"
                        f"print -r -- '{{\"session_id\":\"{OLD}\"}}' | {cmd}\n")
    with _launch(env, work, "claude", "preassigned", SECOND, "restore") as proc:
        out, _ = _result(proc)
    assert f"claude --resume {OLD}".encode() in out
    assert [(row[2], row[5]) for row in _mappings(env)] == [(OLD, SECOND)]


def test_claude_fork_hook_ignores_the_parent_until_the_child_binds(tmp_path):
    env, work = _env(tmp_path)
    hook = shlex.quote(str(HOOK))
    _stub(env, "claude", f"print -r -- '{{\"session_id\":\"{OLD}\"}}' | {hook}\n"
          'cat "$OBS_AGENT_TERMINAL_STATE_DIR/resume.tsv" > "$CALLS"\n'
          f"print -r -- '{{\"session_id\":\"{NEW}\"}}' | {hook}\n")
    with _launch(env, work, "claude", "fork-tab", FIRST, "fork", OLD) as proc:
        _result(proc)
    assert Path(env["CALLS"]).read_bytes() == b""
    assert [(row[2], row[5], row[6]) for row in _mappings(env)] == [(NEW, FIRST, "verified")]


@pytest.mark.parametrize("kind", ["claude", "codex"])
def test_legacy_fork_restore_clears_the_parent_mapping(tmp_path, kind):
    env, work = _env(tmp_path)
    env["OBS_AGENT_IGNORE_RESTORE_MAPPING"] = "1"
    state = Path(env["OBS_AGENT_TERMINAL_STATE_DIR"])
    state.mkdir()
    (state / "resume.tsv").write_text(f"{kind}\told-fork\t{OLD}\t{work}\t1\n")
    sessions = Path(env["HOME"], ".codex/sessions")
    sessions.mkdir(parents=True)
    (sessions / f"rollout-2026-01-01-{OLD}.jsonl").write_text("{}\n")
    _stub(env, kind, 'printf "%s\\0" "$@" > "$CALLS"\n')
    with _launch(env, work, kind, "old-fork", FIRST, "restore") as proc:
        _result(proc)
    words = Path(env["CALLS"]).read_bytes().split(b"\0")
    if kind == "claude":
        assert words[-3] == b"--session-id"
        assert words[-2] != OLD.encode()
        assert [row[2] for row in _mappings(env)] == [words[-2].decode()]
    else:
        assert words == [b"", b""]
        assert _mappings(env) == []


def test_claude_attach_uses_the_requested_live_job(tmp_path):
    env, work = _env(tmp_path)
    sessions = Path(env["HOME"], ".claude/sessions")
    sessions.mkdir(parents=True)
    for job in ("11111111", "22222222"):
        (sessions / f"{job}.json").write_text(json.dumps({"pid": os.getpid(), "jobId": job, "sessionId": OLD}))
    _stub(env, "claude", 'printf "%s\\0" "$@" > "$CALLS"\n')
    with _launch(env, work, "claude", "job-tab", FIRST, "attach", "22222222") as proc:
        _result(proc)
    assert Path(env["CALLS"]).read_bytes() == b"attach\x0022222222\x00"


@pytest.mark.parametrize("kind", ["claude", "codex"])
def test_declining_takeover_exits_cleanly(tmp_path, kind):
    env, work = _env(tmp_path)
    env.update(OBS_AGENT_RUNNING_ANSWER="n", OBS_AGENT_LAUNCH_ATTEMPT=FIRST, OBS_AGENT_STRICT_LAUNCH="1")
    pid = 1234567
    claude = Path(env["HOME"], ".claude/sessions")
    claude.mkdir(parents=True)
    (claude / f"{pid}.json").write_text(json.dumps({"pid": pid, "sessionId": OLD}))
    codex = Path(env["HOME"], ".codex/sessions")
    codex.mkdir(parents=True)
    (codex / f"rollout-2026-01-01-{OLD}.jsonl").write_text("{}\n")
    _stub(env, kind, 'print unexpected > "$CALLS"\n')
    command = f'''
function /usr/sbin/lsof {{ print {pid}; }}
ps() {{
  case "$*" in
    "-ww -o command= -p {pid}") print "codex resume {OLD}" ;;
    "-o ppid=,command= -p {pid}") print "0 codex" ;;
    "-o ppid= -p {pid}") print "0" ;;
    *) /bin/ps "$@" ;;
  esac
}}
kill() {{ if [[ "${{2:-}}" == {pid} ]]; then [[ "$1" == -0 ]]; else builtin kill "$@"; fi; }}
source "$@"
'''
    result = subprocess.run(["/bin/zsh", "-fc", command, "takeover", str(SCRIPT), kind, "move-tab", "resume", OLD],
                            cwd=work, env=env, capture_output=True, timeout=15)
    assert result.returncode == 0, (result.stdout, result.stderr)
    assert b"Left running there." in result.stdout
    assert not Path(env["CALLS"]).exists()
    assert _mappings(env) == []


def test_missing_managed_codex_target_prints_the_terminal_notice(tmp_path):
    env, work = _env(tmp_path)
    _stub(env, "codex", 'print unexpected > "$CALLS"\n')
    with _launch(env, work, "codex", "missing", FIRST, "resume", OLD) as proc:
        _, err = _result(proc, 64)
    assert err == b"The requested codex session is unavailable.\n"
    assert not Path(env["CALLS"]).exists()


def test_claude_prompt_submission_marker_requires_the_prompt_hook(tmp_path):
    env, work = _env(tmp_path)
    state = Path(env["OBS_AGENT_TERMINAL_STATE_DIR"])
    command = shlex.quote(str(HOOK))
    start = shlex.quote(json.dumps({"session_id": NEW, "hook_event_name": "SessionStart"}))
    _stub(env, "claude", f"print -r -- {start} | {command}\n")
    with _launch(env, work, "claude", "argv-prompt", FIRST, "new", NEW, "first prompt") as proc:
        _result(proc)
    assert not (state / "argv-prompt.submitted").exists()
    submit = shlex.quote(json.dumps({"session_id": NEW, "hook_event_name": "UserPromptSubmit"}))
    _stub(env, "claude", f"print -r -- {submit} | {command}\n")
    with _launch(env, work, "claude", "argv-prompt-two", SECOND, "new", NEW, "first prompt") as proc:
        _result(proc)
    assert (state / "argv-prompt-two.submitted").read_text().strip() == SECOND


def _codex_rollout(cwd, sid, fd):
    jsonl = shlex.quote(json.dumps({"type": "session_meta", "payload": {"id": sid, "cwd": str(cwd)}}))
    file = f"\"$CODEX_HOME/sessions/rollout-2026-12-11T12-00-00-{sid}.jsonl\""
    message = shlex.quote(json.dumps({"type": "event_msg", "payload": {"type": "user_message"}}))
    return f"print -rl -- {jsonl} {message} > {file}\nexec {fd}>> {file}\n"


def test_same_folder_starts_bind_only_the_rollout_their_process_owns(tmp_path):
    env, work = _env(tmp_path)
    env.update(CODEX_HOME=str(tmp_path / "codex"), OBS_AGENT_CODEX_TRACK_EVERY="0.08")
    Path(env["CODEX_HOME"], "sessions").mkdir(parents=True)
    _stub(env, "codex", 'if [[ "$1" == "first prompt" ]]; then\n'
          + _codex_rollout(work, OLD, 3) + "else\n" + _codex_rollout(work, NEW, 3)
          + "fi\nexec -a codex /bin/sleep 1\n")
    with _launch(env, work, "codex", "one", FIRST, "new", "", "first prompt") as one, \
         _launch(env, work, "codex", "two", SECOND, "new", "", "second prompt") as two:
        _result(one)
        _result(two)
    assert sorted((row[1], row[2], row[5], row[6]) for row in _mappings(env)) == [
        ("one", OLD, FIRST, "verified"), ("two", NEW, SECOND, "verified"),
    ]
    state = Path(env["OBS_AGENT_TERMINAL_STATE_DIR"])
    assert (state / "one.submitted").read_text().strip() == FIRST
    assert (state / "two.submitted").read_text().strip() == SECOND


def test_ambiguous_codex_start_leaves_no_mapping(tmp_path):
    env, work = _env(tmp_path)
    env.update(CODEX_HOME=str(tmp_path / "codex"), OBS_AGENT_CODEX_TRACK_EVERY="0.08")
    Path(env["CODEX_HOME"], "sessions").mkdir(parents=True)
    _stub(env, "codex", _codex_rollout(work, OLD, 3) + _codex_rollout(work, NEW, 4)
          + "exec -a codex /bin/sleep 1\n")
    with _launch(env, work, "codex", "ambiguous", FIRST, "new", "", "first prompt") as proc:
        _result(proc)
    assert [row[2] for row in _mappings(env)] == ["prompt-sent"]


@pytest.mark.parametrize("line", ["--session-id " + OLD, "--model 'unterminated"])
def test_invalid_legacy_settings_stop_before_exec(tmp_path, line):
    env, work = _env(tmp_path)
    options = Path(env["OBS_AGENT_TERMINAL_ARGS_DIR"])
    options.mkdir()
    (options / "claude").write_text(line)
    with _launch(env, work, "claude", "refused", FIRST, "new", NEW) as proc:
        _, err = _result(proc, 64)
    assert b"launch" in err
    assert not Path(env["CALLS"]).exists()
    assert _mappings(env) == []


@pytest.mark.parametrize("kind", ["claude", "codex"])
@pytest.mark.parametrize("previous", ["mapped", "old-prompt", "none"])
def test_idle_layout_restores_cleanly(tmp_path, kind, previous):
    env, work = _env(tmp_path)
    (work / "atlas").mkdir()
    (work / "atlas/__init__.py").write_text("raise RuntimeError('project atlas imported')")
    (work / "json.py").write_text("raise RuntimeError('project json imported')")
    env["OBS_AGENT_ATLAS_PYTHON"] = "/missing/no-clt-python3"
    _stub(env, kind, 'printf "%s\\0" "$@" > "$CALLS"\n')
    state = Path(env["OBS_AGENT_TERMINAL_STATE_DIR"])
    state.mkdir()
    if previous != "none":
        previous_id = "prompt-sent" if previous == "old-prompt" and kind == "codex" else NEW
        (state / "resume.tsv").write_text(f"{kind}\told-tab\t{previous_id}\t{work}\t1\n")
    with _launch(env, work, kind, "old-tab", FIRST, "restore") as proc:
        out, _ = _result(proc)
    words = Path(env["CALLS"]).read_bytes().split(b"\0")
    if kind == "codex":
        assert words == [b"", b""]
        assert _mappings(env) == []
    else:
        assert words[-3] == b"--session-id"
        assert words[-2] != NEW.encode()
        assert (b"starting a fresh session" in out) == (previous != "none")
        assert _mappings(env)[0][6] == "provisional"


@pytest.mark.parametrize(("kind", "line", "expected"), [
    ("claude", "--permission-prompt-tool X --debug api -d api --file a.txt --settings conf.json",
     ["--permission-prompt-tool", "X", "--debug", "api", "-d", "api", "--file", "a.txt", "--settings", "conf.json"]),
    ("claude", "--future-option future --teammate-mode tmux", ["--future-option", "future", "--teammate-mode", "tmux"]),
    ("codex", """-c 'projects."/path".trust_level=trusted' --future-option json""",
     ["-c", 'projects."/path".trust_level=trusted', "--future-option", "json"]),
])
def test_native_launcher_preserves_unreserved_defaults(tmp_path, kind, line, expected):
    env, work = _env(tmp_path)
    options = Path(env["OBS_AGENT_TERMINAL_ARGS_DIR"])
    options.mkdir()
    (options / kind).write_text(line)
    if kind == "claude":
        mail = options.parent / "mail"
        mail.mkdir()
        (mail / "claude").write_text("--allowedTools=mcp__agent-mail__*")
        env["OBS_AGENT_MAIL_ARGS_DIR"] = str(mail)
        expected = ["--allowedTools=mcp__agent-mail__*", *expected]
    _stub(env, kind, 'printf "%s\\0" "$@" > "$CALLS"\n')
    with _launch(env, work, kind, "defaults", FIRST, "restore") as proc:
        _result(proc)
    assert Path(env["CALLS"]).read_bytes().decode().split("\0")[:len(expected)] == expected


@pytest.mark.parametrize("line", [
    "resume --last", "-- --last", "-qC/project", "-cmcp_servers.agent-mail.enabled=false",
    """--config='mcp_servers."agent-mail".command=other'""",
])
def test_native_codex_refuses_reserved_defaults(tmp_path, line):
    env, work = _env(tmp_path)
    options = Path(env["OBS_AGENT_TERMINAL_ARGS_DIR"])
    options.mkdir()
    (options / "codex").write_text(line)
    _stub(env, "codex", 'print unexpected > "$CALLS"\n')
    with _launch(env, work, "codex", "defaults", FIRST, "restore") as proc:
        _result(proc, 64)
    assert not Path(env["CALLS"]).exists()
