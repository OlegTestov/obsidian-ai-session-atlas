"""Golden argv captured by the 2.23.3 adapters at 777b4e9 with stub processes and service."""
import json
import os
import shlex
import subprocess
from pathlib import Path

import pytest

from atlas import launch_argv
from tests.test_agent_script import OLD, SCRIPT, SCRIPTS, _env

GOLDEN = json.loads((Path(__file__).parent / "fixtures/launcher/argv-2.23.3.json").read_text())
CWD = "/fixture/path with 'quote"
MAIL = {
    "claude": ["--mcp-config={\"mcpServers\":{}}", "--allowedTools=mcp__agent-mail__*"],
    "codex": ["-c", 'mcp_servers.agent-mail.command="/path with space/mail"'],
    "opencode": [],
}
NEW = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
NATIVE_ROWS = [row for row in GOLDEN["launches"] if row["agent"] in ("claude", "codex")]


def defaults_for(settings):
    if settings == "daemon":
        return ["--model", "model with space", "--no-daemon"]
    return ["--model", "model with space", "--flag=value"] if settings in ("user", "both") else []


def native_call(tmp_path, agent, *seed, defaults="", mail=(), daemon=False, strict=True, mapped="", preview=False):
    env, work = _env(tmp_path)
    env.update(ZDOTDIR=env["HOME"], CODEX_HOME=str(tmp_path / "codex"))
    env["OBS_AGENT_MAIL_ARGS_DIR"] = str(tmp_path / "mail")
    if strict:
        env["OBS_AGENT_STRICT_LAUNCH"] = "1"
    if daemon:
        env["GOLDEN_NO_DAEMON"] = "1"
    for folder, line in ((env["OBS_AGENT_TERMINAL_ARGS_DIR"], defaults),
                         (env["OBS_AGENT_MAIL_ARGS_DIR"], shlex.join(mail))):
        Path(folder).mkdir()
        Path(folder, agent).write_text(line, encoding="utf-8")
    stub = Path(env["PATH"].split(":")[0], agent)
    stub.write_text("""#!/bin/zsh
if [[ "${1:-}" == --help ]]; then
  [[ -n "${GOLDEN_NO_DAEMON:-}" ]] && print -- --no-daemon
  exit 0
fi
printf '%s\\0' "${0:t}" "$@" > "$CALLS"
""", encoding="utf-8")
    stub.chmod(0o755)
    if agent == "opencode":
        env["OBS_AGENT_ATLAS_PYTHON"] = str(stub)
        env["OBS_AGENT_ATLAS_HOME"] = str(tmp_path / "atlas")
        env["OBS_AGENT_LAUNCH_ATTEMPT"] = NEW.replace("-", "")
        stub.write_text("""#!/bin/zsh
shift 4
[[ "$1" == --exit-hint ]] && exit 0
shift 5
printf '%s\\0' opencode "$@" > "$CALLS"
""", encoding="utf-8")
    rollouts = Path(env["CODEX_HOME"], "sessions")
    rollouts.mkdir(parents=True)
    (rollouts / f"rollout-2026-01-01-{OLD}.jsonl").write_text("{}\n")
    if mapped in ("parked", "ended") or (agent == "claude" and seed[:1] == ("attach",)):
        sessions = tmp_path / ".claude/sessions"
        sessions.mkdir(parents=True)
        pid = os.getpid()
        job = {"pid": pid, "jobId": "deadbeef", "sessionId": OLD}
        if mapped == "ended":
            job["procStart"] = "previous process"
        (sessions / f"{pid}.json").write_text(json.dumps(job))
    sid = {"parked": OLD, "ended": "", "missing": "99999999-2222-3333-4444-555555555555"}.get(mapped, mapped)
    if sid:
        state = Path(env["OBS_AGENT_TERMINAL_STATE_DIR"])
        state.mkdir()
        (state / "resume.tsv").write_text(f"{agent}\tgolden-tab\t{sid}\t{work}\t1\n")
    # Stub UUID allocation and process discovery, leaving the real launcher and both adapters in charge.
    command = f"function /usr/bin/uuidgen {{ print {NEW}; }}\n" + """
function /usr/bin/pgrep { return 1; }
function /usr/sbin/lsof { return 1; }
source "$@"
"""
    result = subprocess.run(["/bin/zsh", "-fc", command, "golden", str(SCRIPT), agent, "golden-tab", *seed],
                            cwd=work, env=env, input=(defaults + "\n").encode() if preview else None,
                            capture_output=True, timeout=15)
    calls = Path(env["CALLS"])
    return result, calls.read_bytes() if calls.exists() else b""


@pytest.mark.parametrize("strict", [False, True], ids=["legacy", "strict"])
@pytest.mark.parametrize("row", NATIVE_ROWS,
                         ids=lambda r: f"{r['agent']}-{r['seed'][0] or 'ribbon'}-{r['settings']}")
def test_native_argv_matches_2233(tmp_path, row, strict):
    agent, settings = row["agent"], row["settings"]
    mode, sid, prompt, mapped = row["seed"]
    mail = MAIL[agent] if settings in ("mail", "both") else []
    result, argv = native_call(tmp_path, agent, mode, sid, prompt, defaults=shlex.join(defaults_for(settings)),
                               mail=mail, daemon=row["noDaemon"], strict=strict, mapped=mapped)
    assert result.returncode == 0, (result.stdout, result.stderr)
    # The archived capture used a fixed path inside Claude's --settings JSON.
    expected = b"".join(word.replace("/fixture/runtime/scripts", str(SCRIPTS)).encode() + b"\0"
                        for word in row["argv"])
    assert argv == expected


def launch_case(row):
    agent = row["agent"]
    mode, sid, prompt, mapped = row["seed"]
    if mapped == "ended":
        mode, sid = "resume", "11111111-2222-3333-4444-555555555555"
    elif mapped == "missing":
        mode, sid = "new", NEW if agent == "claude" else None
    elif mapped == "parked":
        mode, sid = "attach", "deadbeef"
    elif mapped:
        mode, sid = "resume", mapped
    elif mode == "resume-fork":
        mode = "fork"
    if mode == "attach":
        return launch_argv.Launch(agent, mode, CWD, jobId=sid)
    return launch_argv.Launch(agent, mode or "new", CWD, sid or None, prompt=prompt)


@pytest.mark.parametrize("row", [row for row in GOLDEN["launches"] if row["agent"] == "opencode"],
                         ids=lambda r: f"{r['agent']}-{r['seed'][0] or 'ribbon'}-{r['settings']}")
def test_managed_argv_matches_2233(row):
    launch = launch_case(row)
    settings = row["settings"]
    argv = launch_argv.argv(launch, defaults=defaults_for(settings))
    assert tuple(word.encode() for word in argv) == tuple(word.encode() for word in row["argv"])


@pytest.mark.parametrize("row", GOLDEN["copies"], ids=lambda row: f"{row['agent']}-{row['mode']}")
def test_copied_command_matches_2233(row):
    launch = launch_argv.Launch(*(row[key] for key in launch_argv.Launch._fields))
    assert launch_argv.copy_command(launch).encode() == row["command"].encode()


NATIVE_RESERVED_FLAGS = [
    ("claude", "--resume --continue --session-id --fork-session --print --resume-session-at --from-pr "
               "--teleport --remote --tmux --worktree --bg --help --version --input-format --output-format "
               "-r -c -p -t -w -h -v"),
    ("codex", "--cd --last --all --remote --remote-auth-token-env --help --version -C -h -V"),
]


RESERVED_OPTIONS = [
    *((agent, flag) for agent, flags in NATIVE_RESERVED_FLAGS for flag in flags.split()),
    ("claude", f"--session-id={NEW}"), ("claude", "-vr"),
    ("claude", "--future-option -vr"),
    ("claude", "attach deadbeef"),
    ("codex", "resume --last"), ("codex", "-- --last"), ("codex", "-qC/project"),
    ("codex", "-c mcp_servers.agent-mail.command=other"),
    ("codex", "-cmcp_servers.agent-mail.command=other"),
    ("codex", "--search -cmcp_servers.agent-mail.command=other"),
    ("codex", "--search -qcmcp_servers.agent-mail.command=other"),
    ("codex", "--search -qC/project"),
    ("codex", """--config='mcp_servers."agent-mail".command=other'"""),
    ("codex", """--config='\t"mcp_servers" . "agent-mail" .command=other'"""),
    ("codex", "-c mcp_servers={}"), ("opencode", "--session=ses_abc"),
    ("opencode", "-qsc"), ("opencode", "-c"), ("opencode", "--prompt=hi"),
    ("opencode", "--standalone"), ("opencode", "--continue"), ("opencode", "serve"),
]


UNRESERVED_OPTIONS = [
    ("claude", "--chrome --channels 'plugin:a b'"),
    ("claude", "--permission-prompt-tool X --debug api -d api --file a.txt --settings custom.json"),
    ("claude", "--teammate-mode tmux --future-option 'future value'"),
    ("claude", "--append-system-prompt '-v means verbose' --future-option '-verbose' --model 'two words'"),
    ("codex", """-c 'projects."/path".trust_level=trusted' --future-option value"""),
    ("codex", '-c model_reasoning_effort="high" --no-daemon'),
    ("codex", '--config=mcp_servers.other.command=example'),
    ("codex", """--config='  mcp_servers . "agent-mail-test" .command=example'"""),
    ("codex", "--future-option '-Version with space' --search"),
    ("opencode", "--port 4096 --hostname localhost --future-option value"),
    ("opencode", '-m provider/model --agent "My agent"'),
]


@pytest.mark.parametrize(("agent", "options", "allowed"), [
    *((agent, options, False) for agent, options in RESERVED_OPTIONS),
    *((agent, options, True) for agent, options in UNRESERVED_OPTIONS),
])
def test_reserved_options_are_checked_by_the_real_launcher(tmp_path, agent, options, allowed):
    words = shlex.split(options)
    sid = NEW if agent == "claude" else ""
    result, argv = native_call(tmp_path, agent, "new", sid, defaults=options)
    invalid = 1 if agent == "opencode" else 64
    assert result.returncode == (0 if allowed else invalid), (result.stdout, result.stderr)
    if allowed:
        assert argv.split(b"\0")[1:1 + len(words)] == [word.encode() for word in words]
    else:
        assert b"Reserved or invalid" in result.stderr
        assert argv == b""
        if agent == "opencode":
            assert (tmp_path / "atlas/opencode-tabs/golden-tab.exited").read_text() == NEW.replace("-", "")


def test_invalid_legacy_quoting_is_an_explicit_launch_error(tmp_path):
    result, argv = native_call(tmp_path, "codex", "new", defaults="--model 'unfinished")
    assert result.returncode == 64
    assert b"Invalid quoting in extra launch arguments." in result.stderr
    assert argv == b""


@pytest.mark.parametrize(("agent", "subcommand"), [("claude", "attach"), ("codex", "resume"), ("opencode", "serve")])
def test_reserved_subcommands_are_refused_in_settings(tmp_path, agent, subcommand):
    preview, argv = native_call(tmp_path, agent, "settings-preview", defaults=subcommand, preview=True)
    assert preview.returncode == 65, (preview.stdout, preview.stderr)
    assert b"Reserved or invalid" in preview.stderr
    assert not argv


def test_claude_attach_ignores_defaults(tmp_path):
    result, argv = native_call(tmp_path, "claude", "attach", "deadbeef", defaults="--resume " + NEW)
    assert result.returncode == 0, (result.stdout, result.stderr)
    assert argv == b"claude\0attach\0deadbeef\0"
