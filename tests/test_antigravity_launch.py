"""A managed tab must pass settings on both new and resumed Antigravity sessions."""
import subprocess

import pytest

from atlas import agents
from atlas.launch_argv import Launch, argv
from tests.test_agent_script import OLD, SCRIPT, _env

KIND = agents.ANTIGRAVITY


@pytest.mark.parametrize("mode", ["new", "resume"])
def test_tab_argv(tmp_path, mode):
    env, work = _env(tmp_path)
    (tmp_path / "bin" / "claude").rename(tmp_path / "bin" / "agy")
    args = tmp_path / "args"
    args.mkdir()
    (args / KIND).write_text('--model "test model"')
    sid = OLD if mode == "resume" else None
    prompt = "hello world" if mode == "new" else ""
    launch = Launch(KIND, mode, str(work), sid, prompt=prompt)
    expected = ["--conversation", OLD] if mode == "resume" else ["--prompt-interactive", prompt]
    assert argv(launch) == ["agy", *expected]
    subprocess.run(["zsh", str(SCRIPT), KIND, "test-1", mode, sid or "", prompt],
                   cwd=work, env=env, capture_output=True, check=True, timeout=10)
    assert (tmp_path / "calls").read_text().strip().split("\x1f") == ["--model", "test model", *expected]
    assert agents.launch_modes(KIND) == ["new", "resume"]


def test_antigravity_recovers_only_a_live_lock(tmp_path):
    env, work = _env(tmp_path)
    binary = tmp_path / "bin" / "agy"
    locks = tmp_path / ".gemini" / "antigravity-cli" / "presence"
    locks.mkdir(parents=True)
    (locks / "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb.lock").touch()
    binary.write_text(f"""#!/bin/zsh
if [[ "$1" == --conversation ]]; then
    print -r -- "$2" > "$CALLS"
    exit 0
fi
exec 8>"$HOME/.gemini/antigravity-cli/presence/{OLD}.lock"
for i in {{1..80}}; do
    grep -q {OLD} "$HOME/state/resume.tsv" && exit 0
    sleep 0.1
done
exit 1
""")
    binary.chmod(0o700)
    for mode in ("new", "restore"):
        subprocess.run(["zsh", str(SCRIPT), "antigravity", "agy-test", mode],
                       cwd=work, env=env, capture_output=True, check=True, timeout=14)
    assert (tmp_path / "calls").read_text().strip() == OLD


@pytest.mark.parametrize("option", ["--conversation=abcd", "-r", "--print", "--resume=latest"])
def test_user_arguments_cannot_select_another_session(tmp_path, option):
    env, work = _env(tmp_path)
    proc = subprocess.run(["zsh", str(SCRIPT), KIND, "fixture", "settings-preview", "check"],
                          input=option, text=True, cwd=work, env=env, capture_output=True, timeout=10)
    assert proc.returncode == 65


def test_active_requires_this_tabs_verified_mapping(atlas_env, tmp_path, monkeypatch):
    from atlas import active, db

    monkeypatch.setenv("OBS_AGENT_TERMINAL_STATE_DIR", str(tmp_path))
    registry = tmp_path / "resume.tsv"
    when = "Mon Jan 01 10:00:00 2024"
    launcher = f"/bin/zsh /tmp/agent-resume-terminal.zsh {KIND} test-1 new"
    table = {30: (1, when, launcher), 31: (30, when, "/test/agy --model sample")}
    conn = db.connect()

    def poll():
        return agents.operation(KIND, "list_live")(conn, active.LiveContext(table=table)).cards

    assert not poll()
    verified = f"{KIND}\ttest-1\t{OLD}\t/project\t1704103200\t{'a' * 32}\tverified\t1704103201.0\n"
    registry.write_text(verified.replace("verified", "provisional"))
    assert not poll()
    registry.write_text(verified)
    card, = poll()
    assert (card["pid"], card["session_id"], card["agent"]) == (31, OLD, KIND)
    assert card["ancestors"] == [30]
    assert card["catalog_pending"]
    table[30] = (1, when, launcher.replace("test-1", "test-11"))
    assert not poll()
    table.pop(31)
    assert not poll()


@pytest.mark.parametrize("bad", ["--mode plan logout", "-conversation=latest"])
def test_positional_and_session_override_rejected_in_preview_and_launch(tmp_path, bad):
    env, work = _env(tmp_path)
    args = tmp_path / "args"
    args.mkdir()
    (args / KIND).write_text(bad)
    for mode in ("settings-preview", "new"):
        proc = subprocess.run(["zsh", str(SCRIPT), KIND, "fixture", mode],
                              input=bad, text=True, cwd=work, env=env, capture_output=True, timeout=10)
        assert proc.returncode in (64, 65, 67)
