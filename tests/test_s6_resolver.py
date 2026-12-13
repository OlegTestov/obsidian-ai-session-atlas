"""Install shapes use temporary paths and stub executables under a known HOME."""
from __future__ import annotations

import json
import os
import pwd
import shlex
import subprocess
import sys
import threading
import time
from pathlib import Path
from types import MappingProxyType, SimpleNamespace

import pytest

from atlas import (
    agent_process,
    agent_resolver,
    agents,
    codex_app,
    config,
    db,
    index,
    jobs,
    launch_argv,
    launch_env,
    paths,
    runner,
    server,
)
from tests.conftest import rec, user_text, write_config

BASE = Path(__file__).resolve().parents[1]
SCRIPT = BASE / "obsidian-plugin/scripts/agent-resume-terminal.zsh"
SYSTEM = "/usr/bin:/bin:/usr/sbin:/sbin"
SID = "aaaaaaaa-1111-4111-8111-111111111111"
FUTURE = {
    "gemini": {"managers": ["node"], "nodeMajor": 20},
    "agy": {},
    "freehand": {"managers": ["python"], "pythonModule": "freehand",
                 "helpers": ["mcp", "_daemon", "terminal_child", "web"],
                 "locations": ["{UV_TOOL_BIN_DIR}/freehand", "{PIPX_BIN_DIR}/freehand",
                               "{UV_TOOL_DIR}/freehand-ai/bin/freehand",
                               "{PIPX_HOME}/venvs/freehand-ai/bin/freehand"]},
}
INSTALLS = (
    ("claude", "native", ".local/bin/claude"),
    ("claude", "old-native", ".claude/local/claude"),
    ("claude", "cask", "brew/bin/claude"),
    ("claude", "npm", "npm/bin/claude"),
    ("codex", "standalone", ".local/bin/codex"),
    ("codex", "packages", ".codex/packages/standalone/current/bin/codex"),
    ("codex", "npm", ".nvm/versions/node/v22.5.0/bin/codex"),
    ("codex", "cask", "brew/bin/codex"),
    ("codex", "app", "Applications/Codex.app/Contents/Resources/codex"),
    ("codex", "raw", "custom/codex-aarch64-apple-darwin"),
    ("opencode", "installer", ".opencode/bin/opencode"),
    ("opencode", "installer-v2-name", ".opencode/bin/opencode2"),
    ("opencode", "npm", "npm/bin/opencode"),
    ("opencode", "brew", "brew/bin/opencode"),
    ("opencode", "mise", ".local/share/mise/shims/opencode"),
    ("gemini", "nvm", ".nvm/versions/node/v22.6.1/bin/gemini"),
    ("gemini", "fnm", "Library/Application Support/fnm/node-versions/v22.6.1/installation/bin/gemini"),
    ("gemini", "volta", ".volta/bin/gemini"),
    ("gemini", "pnpm", "Library/pnpm/gemini"),
    ("gemini", "bun", ".bun/bin/gemini"),
    ("gemini", "yarn", ".yarn/bin/gemini"),
    ("gemini", "brew", "brew/bin/gemini"),
    ("agy", "cask", "brew/bin/agy"),
    ("freehand", "uv", "uv/bin/freehand"),
    ("freehand", "uv-venv", "uv/tools/freehand-ai/bin/freehand"),
    ("freehand", "pipx", "pipx/venvs/freehand-ai/bin/freehand"),
    ("freehand", "pip-user", "Library/Python/3.12/bin/freehand"),
)


def stub(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    path.chmod(0o700)
    return path


@pytest.fixture
def isolated(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    env = {"HOME": str(home), "ZDOTDIR": str(home), "SHELL": "/bin/zsh", "PATH": SYSTEM,
           "NPM_CONFIG_PREFIX": str(home / "npm"),
           "UV_TOOL_BIN_DIR": str(home / "uv/bin"), "UV_TOOL_DIR": str(home / "uv/tools"),
           "PIPX_HOME": str(home / "pipx"), "ATLAS_RESOLVER_TEST_PREFIXES": str(home / "brew"),
           "ATLAS_RESOLVER_TEST_APP_ROOT": str(home), "CALLS": str(tmp_path / "calls"),
           "XDG_DATA_HOME": str(home / "xdg-data"), "XDG_STATE_HOME": str(home / "xdg-state"),
           "XDG_CONFIG_HOME": str(home / "xdg-config")}
    bin_overrides = [key for key in os.environ if key.startswith("ATLAS_") and key.endswith("_BIN")]
    for key in (*agent_resolver.probe_keys(), "ATLAS_CLAUDE_SESSIONS", "ATLAS_PROJECTS_ROOT", *bin_overrides):
        monkeypatch.delenv(key, raising=False)
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    return home, env


@pytest.fixture
def future(monkeypatch):
    def register():
        rows = dict(agents._REGISTRY)
        for kind, install in FUTURE.items():
            rows[kind] = MappingProxyType({"id": kind, "install": install, "launch": {"command": [kind]}})
        monkeypatch.setattr(agents, "_REGISTRY", rows)

    return register


@pytest.mark.parametrize("kind", ["claude", "codex", "opencode"])
def test_native_binary_has_no_interpreter(isolated, kind):
    home, env = isolated
    binary = home / kind
    binary.symlink_to("/usr/bin/true")
    result = agent_resolver.resolve(kind, saved={"bin": str(binary)}, legacy={}, env=env)
    assert result["path"] == str(binary)
    assert "interpreter" not in result
    assert "execInterpreter" not in result


@pytest.mark.parametrize("situation", ["login PATH", "minimal PATH"])
@pytest.mark.parametrize("kind,method,relative", INSTALLS, ids=[f"{k}-{m}" for k, m, _ in INSTALLS])
def test_install_matrix(isolated, future, kind, method, relative, situation):
    if kind in FUTURE:
        future()
    home, env = isolated
    path = home / relative
    binary = path
    if method in {"native", "cask", "uv"}:
        binary = (home / ".local/share/claude/versions/2.1.3" if kind == "claude" and method == "native"
                  else home / "brew/Caskroom" / kind / "2.1.3" / path.name if method == "cask"
                  else home / "uv/tools/freehand-ai/bin/freehand")
    shebang = "/bin/zsh"
    if kind == "gemini" or (kind, method) == ("codex", "npm"):
        node = stub(path.parent / "node", '#!/bin/zsh\n[[ "$1" == --version ]] && { print v22.6.1; exit; }\n'
                    'exec /bin/zsh "$@"\n')
        shebang = "/usr/bin/env node"
    elif kind == "freehand":
        python = home / "uv" / "python3.12"
        python.parent.mkdir(exist_ok=True)
        python.symlink_to("/bin/zsh")
        shebang = str(python)
    stub(binary, f"#!{shebang}\n"
         '[[ "$1" == --version ]] && { print "2.3.2"; exit; }\n'
         '[[ "$1" == --help ]] && exit 0\n'
         'print -rl -- "$@" > "$CALLS"\n'
         'if [[ "$1" == -p ]]; then print fixture; fi\n'
         'if [[ "$1" == exec ]]; then\n'
         '  while (( $# )) && [[ "$1" != -o ]]; do shift; done\n'
         '  print fixture > "$2"\n'
         'fi\n')
    if binary != path:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.symlink_to(binary)
    if situation == "login PATH":
        profile = ".zshrc"
        cli_bin = shlex.quote(str(path.parent))
        (home / profile).write_text(f"print 'fixture startup noise'; export PATH={cli_bin}:$PATH\n")
    override = {"bin": str(path)} if method == "raw" else {}
    if situation == "minimal PATH":
        env.pop("SHELL")
    result = agent_resolver.resolve(kind, saved=override, legacy={}, env=env)
    assert (result["path"], result["realpath"], result["version"]) == (str(path), str(binary), "2.3.2"), result
    if method == "app" and situation == "minimal PATH":
        assert result["method"] == "bundled"
    elif method == "raw":
        assert result["method"] == "override"
    elif situation == "login PATH":
        assert result["method"] == "login shell"
    if shebang == "/usr/bin/env node":
        assert result["interpreter"] == str(node)
        assert result["childPath"].split(":")[0] == str(node.parent)

    if kind in {"claude", "codex"} and situation == "login PATH" and method != "raw":
        launch_env = {**env, "OBS_AGENT_TERMINAL_NO_SHELL": "1",
                      "OBS_AGENT_TERMINAL_STATE_DIR": str(home / "atlas-state")}
        run_tab(kind, "new", SID if kind == "claude" else "", "fixture question", cwd=home, env=launch_env)
        words = Path(env["CALLS"]).read_text().splitlines()
        assert words[-1] == "fixture question"
        assert ("--session-id" in words) == (kind == "claude")
        folder = home / "alternate data"
        transcript = (folder / "projects" / "project" / f"{SID}.jsonl" if kind == "claude"
                      else folder / "sessions" / f"rollout-2026-01-01-{SID}.jsonl")
        transcript.parent.mkdir(parents=True)
        transcript.write_text("{}\n")
        launch_env.update(OBS_AGENT_STRICT_LAUNCH="1", OBS_AGENT_RESOLVED_HOME=str(folder),
                          OBS_AGENT_RESOLVED_HOME_NAME=agent_resolver.install(kind)["homeEnv"])
        run_tab(kind, "resume", SID, cwd=home, env=launch_env)
        words = Path(env["CALLS"]).read_text().splitlines()
        assert words[-2:] == ["--resume" if kind == "claude" else "resume", SID]


def run_tab(kind, *args, cwd, env):
    argv = ["/bin/zsh", "-l", "-i", "-c", 'exec "$@"', "--", str(SCRIPT), kind, f"fixture-{args[0]}", *args]
    return subprocess.run(argv, cwd=cwd, env=env, check=True, capture_output=True, timeout=8)


def test_precedence_reset_and_copy(isolated, monkeypatch):
    home, env = isolated
    default = stub(home / ".local/bin/claude", "#!/bin/zsh\nprint '2.1.3 (Claude Code)'\n")
    override = stub(home / "launcher dir/my claude", "#!/bin/zsh\nexit 19\n")
    legacy = {"claude_bin": str(default)}
    env["ATLAS_CLAUDE_BIN"] = str(override)
    env["CLAUDE_CONFIG_DIR"] = str(home / "inherited")
    (home / "configured").mkdir()
    saved = {"bin": str(override), "home": "~/configured"}
    result = agent_resolver.resolve("claude", saved=saved, legacy=legacy, env=env)
    assert result["method"] == "override" and result["version"] is None
    assert result["home"] == str(home / "configured")
    inherited = str(home / "inherited-codex")
    codex_env = {**env, "CODEX_HOME": inherited}
    codex_legacy = {"codexHome": "~/configured"}
    assert agent_resolver.launch_settings("codex", legacy=codex_legacy, env=codex_env)["launchHome"] == str(
        home / "configured")
    assert agent_resolver.launch_settings("codex", saved={"home": ""}, legacy=codex_legacy,
                                          env=codex_env)["launchHome"] is None
    assert agent_resolver.data_home("codex", saved={"home": ""}, legacy=codex_legacy, env=codex_env) == inherited
    assert agent_resolver.resolve("claude", legacy=legacy, env=env)["method"] == "environment"
    assert agent_resolver.resolve("claude", saved={"bin": ""}, legacy=legacy, env=env)["method"] == "environment"
    env.pop("ATLAS_CLAUDE_BIN")
    assert agent_resolver.resolve("claude", saved={"bin": ""}, legacy=legacy, env=env)["path"] == str(default)
    config_path = Path(config.path())
    write_config(config_path.parent, {"agents": {"claude": saved}, **legacy})
    intent = launch_argv.Launch("claude", "resume", str(home), SID)
    assert shlex.split(launch_argv.copy_command(intent))[3:] == [str(override), "--resume", SID]
    with pytest.raises(ValueError, match="one executable"):
        agent_resolver.resolve("claude", saved={"bin": "claude --foo"}, legacy=legacy, env=env)
    monkeypatch.setenv("ATLAS_CLAUDE_BIN", str(override))
    assert runner.find_claude() == str(default)


def test_scan_timeout_and_install_errors(isolated, future):
    future()
    home, env = isolated
    bad = stub(home / ".local/bin/claude", "#!/bin/zsh\nprint 'run postinstall' >&2\nexit 1\n")
    (home / ".zshrc").write_text("sleep 4\n")
    result = agent_resolver.resolve("claude", legacy={}, env=env, timeout=0.1)
    assert result["path"] == str(bad) and "postinstall" in result["problem"]
    missing = stub(home / "uv/bin/freehand", f"#!{home}/missing/python3.12\n")
    result = agent_resolver.resolve("freehand", legacy={}, env=env, timeout=0.1)
    assert result["path"] == str(missing) and result["problem"] == "Interpreter is missing"


def wait_for_native(kind):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if result := agent_resolver.native(kind):
            return result
        time.sleep(0.01)
    pytest.fail(f"{kind} native lookup did not finish")


def test_lazy_loader_deleted_install_and_helper_argv(isolated, future):
    future()
    home, _ = isolated
    first = stub(home / ".nvm/versions/node/v22/bin/gemini", "#!/bin/zsh\nprint 1.2.3\n")
    second = stub(home / ".nvm/versions/node/v20/bin/gemini", "#!/bin/zsh\nprint 1.0.0\n")
    (home / ".zshrc").write_text("alias gemini='bad'; gemini() { return 64; }\n")
    assert wait_for_native("gemini")["path"] == str(first)
    first.unlink()
    assert wait_for_native("gemini")["path"] == str(second)
    assert agent_process.command_args("codex", "codex-code-mode-host resume") is None
    assert agent_process.command_args("codex", "sh -c /tmp/codex") is None
    assert agent_process.command_args("codex", "node /tmp/codex.js resume") == ["resume"]
    assert agent_process.command_args("freehand", "python3.12 -m freehand") == []
    assert agent_process.command_args("freehand", "Python -m freehand mcp") is None
    assert jobs.attach_clients({42: (1, "start", "/tmp/claude/versions/2.1.3 attach eeeeeeee")}) == {"eeeeeeee": 42}


def test_explicit_resolver_env_owns_probe_scan_and_config(isolated, future, monkeypatch, tmp_path):
    future()
    home, env = isolated
    expected = stub(home / ".nvm/versions/node/v22/bin/gemini", "#!/bin/zsh\nprint 1.2.3\n")
    decoy = tmp_path / "ambient-home"
    decoy_cli = stub(decoy / ".nvm/versions/node/v99/bin/gemini", "#!/bin/zsh\nexit 99\n")
    ambient_config = decoy / "atlas"
    write_config(ambient_config, {"agents": {"gemini": {"bin": str(decoy_cli)}}})
    (decoy / ".zshrc").write_text(f"export PATH={shlex.quote(str(decoy_cli.parent))}:$PATH\n")
    for key, value in {"HOME": decoy, "ZDOTDIR": decoy, "NVM_DIR": decoy / ".nvm",
                       "NVM_BIN": decoy_cli.parent, "ATLAS_HOME": ambient_config}.items():
        monkeypatch.setenv(key, str(value))
    monkeypatch.setenv("PATH", f"{decoy_cli.parent}:{SYSTEM}")
    env.pop("ZDOTDIR")
    env["PATH"] = str(home / "test-bin")
    (home / ".zshrc").write_text(f"export PATH={shlex.quote(env['PATH'])}\nprintf 'probe' > \"$CALLS\"\n")

    def inside(path):
        assert path == "/bin/zsh" or str(path).startswith(str(home) + os.sep), path

    def guard(fn):
        def guarded(path, *args, **kwargs):
            if path:
                inside(path)
            return fn(path, *args, **kwargs)
        return guarded

    run = agent_resolver._run
    which = agent_resolver.shutil.which

    def check_run(argv, child, cwd, timeout):
        inside(argv[0])
        assert cwd == str(home)
        assert not any(str(decoy) in value for value in child.values())
        return run(argv, child, cwd, timeout)

    def check_which(name, *, path):
        for directory in path.split(os.pathsep):
            inside(directory)
        return which(name, path=path)

    monkeypatch.setattr(agent_resolver, "_run", check_run)
    monkeypatch.setattr(agent_resolver.shutil, "which", check_which)
    monkeypatch.setattr(agent_resolver, "glob", guard(agent_resolver.glob))
    monkeypatch.setattr(agent_resolver, "executable", guard(agent_resolver.executable))
    monkeypatch.setattr(agent_resolver, "open", guard(open), raising=False)
    result = agent_resolver.resolve("gemini", env=env)
    assert (result["path"], result["home"], result["method"]) == (str(expected), str(home), "version manager")
    assert result["alternatives"] == []
    assert Path(env["CALLS"]).read_text() == "probe"

    with pytest.raises(ValueError, match="HOME"):
        agent_resolver.resolve("gemini", env={**env, "HOME": ""}, legacy={})


def test_catalog_paths_without_home_match_expanduser(isolated, monkeypatch):
    home, _ = isolated
    monkeypatch.delenv("HOME")
    monkeypatch.setattr(pwd, "getpwuid", lambda _: SimpleNamespace(pw_dir=str(home)))
    for path, get_path in (("~/.claude", paths.claude_dir), ("~/.codex", paths.codex_dir)):
        expected = os.path.expanduser(path)
        assert expected == str(home / path[2:])
        assert get_path() == expected
        assert agent_resolver.expand(path, os.environ) == expected
        assert agent_resolver.expand(path, {}) == path


def test_server_start_sweeps_stale_launch_files_in_its_atlas_home(isolated, monkeypatch):
    home, _ = isolated
    root = Path(config.path()).parent
    stale = time.time() - 2 * 60 * 60
    old_dir = root / "agent-launch-AB12cd"
    old_dir.mkdir(mode=0o700)
    old_env = old_dir / "env"
    old_file = root / "agent-launch-CD34ef"
    recent = root / "agent-launch-EF56gh"
    recent.mkdir(mode=0o700)
    non_atlas = root / "agent-launch-user-backup"
    elsewhere = home / old_file.name
    for file in (old_env, old_file, recent / "env", non_atlas, elsewhere):
        file.write_text("fixture")
    for file in (old_env, old_dir, old_file, non_atlas, elsewhere):
        os.utime(file, (stale, stale))
    link = root / "agent-launch-Link12"
    link.symlink_to(elsewhere)
    os.utime(link, (stale, stale), follow_symlinks=False)

    class IdleServer(server.Server):
        def __init__(self, address, handler):
            super().__init__(address, handler, bind_and_activate=False)

        def serve_forever(self):
            pass

    for name in ("PORT", "ALLOWED_HOSTS", "ALLOWED_ORIGINS"):
        monkeypatch.setattr(server, name, getattr(server, name))
    monkeypatch.setattr(server, "Server", IdleServer)
    server.serve(port=0)
    assert not old_file.exists() and not old_dir.exists()
    assert all(file.is_file() for file in (recent / "env", non_atlas, elsewhere, link))


def test_passive_opencode_discovery_skips_background_resolver(isolated, monkeypatch):
    from atlas import opencode_live, opencode_service

    home, _ = isolated
    def no_probe():
        pytest.fail("passive OpenCode discovery started a resolver probe")

    monkeypatch.setattr(opencode_service, "path_binary", lambda: None)
    monkeypatch.setattr(opencode_service, "binary", no_probe)
    assert opencode_live._identity_key(home / "opencode.db") is None
    assert opencode_service.discover(budget=opencode_service.PollBudget()).state == "not_installed"


@pytest.mark.parametrize("agent_scope", [False, True])
def test_only_changed_home_is_reindexed(isolated, monkeypatch, agent_scope):
    home, _ = isolated
    catalog_home = Path(config.path()).parent
    older, newer = home / "first", home / "second"
    previous_codex = home / "codex"
    for folder, sid, content in ((older, SID, "Old root"), (newer, SID, "New root")):
        projects = folder / "projects" / "p"
        projects.mkdir(parents=True)
        (projects / f"{sid}.jsonl").write_text(rec(sessionId=sid, **json.loads(user_text(content))))
    previous_codex.mkdir()
    monkeypatch.setenv("ATLAS_CODEX_HOME", str(previous_codex))
    write_config(catalog_home, {"agents": {"claude": {"home": str(older)}}})
    with db.connect() as conn:
        assert index.reindex_due(conn)
        index.index_all(conn)
        assert not index.reindex_due(conn)
        native = agents.adapter("codex")
        monkeypatch.setattr(native, "discover", lambda _ctx: pytest.fail("unrelated source was rescanned"))
        if agent_scope:
            monkeypatch.setattr(config, "RECHECK_SECONDS", 60)
            assert config.load()["agents"]["claude"]["home"] == str(older)
            # Match the plugin's atomic write while the running server has a warm cache.
            incoming = catalog_home / "config.json.tmp"
            incoming.write_text(json.dumps({"agents": {"claude": {"home": str(newer)}}}))
            incoming.replace(config.path())
            assert config.load()["agents"]["claude"]["home"] == str(older)
            db.set_meta(conn, "needs_reindex", "1")
            conn.commit()
            replies = []
            handler = SimpleNamespace(_json=lambda status, body: replies.append((status, body)))
            server.Handler._reindex(handler, conn, {"agent": "claude"})
            assert len(replies) == 1 and replies[0][0] == 200
            assert db.get_meta(conn, "needs_reindex") == "1"
        else:
            write_config(catalog_home, {"agents": {"claude": {"home": str(newer)}}})
            assert index.reindex_due(conn)
            index.index_all(conn, only_if_flagged=True)
        root = conn.execute("SELECT source_path FROM sessions WHERE session_id=?", (SID,)).fetchone()
        assert root and str(newer) in root[0]
        assert bool(index.reindex_due(conn)) == agent_scope


def test_native_codex_ignores_interactive_wrapper(isolated):
    home, _ = isolated
    trusted = stub(home / "old-probe/codex", "#!/bin/zsh\nprint 'codex-cli 0.175.0'\n")
    stub(home / ".local/bin/codex", "#!/bin/zsh\nexit 41\n")
    wrapper = stub(home / "wrapper", "#!/bin/zsh\nexit 42\n")
    write_config(Path(config.path()).parent, {"agents": {"codex": {"bin": str(wrapper), "home": "~/other"}},
                                             "codex_bin": str(trusted)})
    (home / "other").mkdir()
    assert codex_app.find_codex() == codex_app.native_codex() == str(trusted)
    assert agent_resolver.resolve("codex")["path"] == str(wrapper)


@pytest.mark.parametrize("field,value", [
    ("bin", "/interactive/wrapper"),
    ("args", "-m private-model"), ("env", [{"name": "OPENAI_BASE_URL", "value": "https://interactive.invalid"}]),
])
def test_interactive_fields_do_not_change_background_execution(isolated, monkeypatch, field, value):
    from types import SimpleNamespace

    from atlas import opencode_service

    home, _ = isolated
    trusted = stub(home / "trusted", "#!/bin/zsh\nexit 0\n")
    base = {"claude_bin": str(trusted), "codex_bin": str(trusted), "opencode_home": str(home / "native-oc")}
    profile = Path(config.path()).parent
    calls = []

    def claude(argv, *, cwd, env, **_):
        calls.append((argv, cwd, env))
        return SimpleNamespace(returncode=0, stdout="fixture", stderr="")

    def codex(argv, _timeout, cwd, env=None, **_):
        out = argv.index("-o") + 1
        Path(argv[out]).write_text("fixture")
        calls.append((argv[:out] + argv[out + 1:], cwd, env or dict(os.environ)))
        return SimpleNamespace(returncode=0)

    def verify(path):
        calls.append(path)
        return SimpleNamespace(version=opencode_service.TESTED_VERSION, check_verified_database=lambda: None,
                               call=lambda *_, **_kw: {"data": {"text": "fixture"}})

    monkeypatch.setattr(runner.subprocess, "run", claude)
    monkeypatch.setattr(codex_app, "run_group", codex)
    monkeypatch.setattr(opencode_service, "verified_client", verify)

    def execute():
        for backend, model in ((runner.CLAUDE_BACKEND, "sonnet"), (runner.CODEX_BACKEND, "codex"),
                               (runner.OPENCODE_BACKEND, "fixture/model")):
            assert runner.run_isolated("fixture", model=model, backend_name=backend) == "fixture"
        result = calls[:]
        calls.clear()
        return result

    write_config(profile, base)
    baseline = execute()
    write_config(profile, {**base, "agents": {kind: {field: value} for kind in agents.all() if kind not in FUTURE}})
    assert execute() == baseline
    assert baseline[0][0][0] == baseline[1][0][0] == str(trusted)
    assert baseline[2] == home / "native-oc/opencode.db"


def test_login_probe_wins_and_alternatives_remain(isolated):
    home, env = isolated
    known = stub(home / ".local/bin/claude", "#!/bin/zsh\nprint '2.1.1 (Claude Code)'\n")
    chosen = stub(home / "other/claude", "#!/bin/zsh\nprint '2.1.2 (Claude Code)'\n")
    directory = shlex.quote(str(chosen.parent))
    config_dir = shlex.quote(str(home / "cc"))
    (home / ".zprofile").write_text(f"export PATH={directory}:$PATH CLAUDE_CONFIG_DIR={config_dir}\n")
    (home / ".zshrc").write_text("alias claude='echo wrong'\n")
    result = agent_resolver.resolve("claude", legacy={}, env=env)
    assert result["path"] == str(chosen)
    assert result["alternatives"] == [str(known)]
    assert result["home"] == str(home / "cc")


def test_node_from_unresolved_bin_and_engine_check(isolated, future):
    future()
    home, env = isolated
    script = stub(home / "node_modules/gemini.js", '#!/usr/bin/env node\nprint "0.73.0"\n')
    cli = home / ".nvm/versions/node/v22/bin/gemini"
    cli.parent.mkdir(parents=True)
    cli.symlink_to(script)
    node = stub(cli.parent / "node", '#!/bin/zsh\n[[ "$1" == --version ]] && { print v22.6.1; exit; }\n'
                'exec /bin/zsh "$@"\n')
    wrong = stub(home / "old/node", "#!/bin/zsh\nprint v18.1.0\n")
    env["PATH"] = f"{wrong.parent}:{SYSTEM}"
    (home / ".zshrc").write_text(f"export PATH={shlex.quote(env['PATH'])}\n")
    result = agent_resolver.resolve("gemini", legacy={}, env=env)
    assert result["path"] == str(cli) and result["realpath"] == str(script)
    assert result["interpreter"] == str(node) and result["version"] == "0.73.0"
    node.unlink()
    assert agent_resolver.resolve("gemini", legacy={}, env=env)["problem"] == "Unsupported Node version"


def test_shared_process_and_environment_vectors(monkeypatch):
    cases = json.loads((BASE / "tests/fixtures/process-argv-vectors.json").read_text())
    rows = {**agents._REGISTRY, **{row["id"]: row for row in cases["agents"]}}
    monkeypatch.setattr(agents, "_REGISTRY", rows)
    for case in cases["process"]:
        assert agent_process.command_args(case["kind"], case["argv"], case.get("paths", ())) == case["args"], case
    for name, valid in cases["env"]:
        assert launch_env.valid_name(name) is valid, name


@pytest.mark.parametrize("kind", ["claude", "codex"])
@pytest.mark.parametrize("manager", ["nvm", "mise"])
def test_tab_uses_project_login_path_without_inventing_home(isolated, kind, manager):
    home, env = isolated
    root = home / "working folder"
    root.mkdir()
    folder_file = ".nvmrc" if manager == "nvm" else ".mise.toml"
    (root / folder_file).write_text("project")
    for title in ("default", "project"):
        stub(home / manager / title / kind, "#!/bin/zsh\n"
             '[[ "$1" == --help ]] && exit 0\n'
             f'print -rl -- {title} "$PWD" "$PATH" "${{CLAUDE_CONFIG_DIR-unset}}" "${{CODEX_HOME-unset}}" > "$CALLS"\n')
    manager_dir = shlex.quote(str(home / manager))
    (home / ".zshrc").write_text(
        f'pick_version() {{ local selected=default; [[ -f {folder_file} ]] && selected=project; '
        f'export PATH={manager_dir}/$selected:{SYSTEM}; }}\nautoload -Uz add-zsh-hook\n'
        'add-zsh-hook chpwd pick_version\npick_version\n')
    assert agent_resolver.resolve(kind, legacy={}, env=env)["path"] == str(home / manager / "default" / kind)
    tab_env = {**env, "OBS_AGENT_TERMINAL_NO_SHELL": "1", "OBS_AGENT_TERMINAL_STATE_DIR": str(home / "tab")}
    run_tab(kind, "new", SID if kind == "claude" else "", cwd=root, env=tab_env)
    assert Path(env["CALLS"]).read_text().splitlines() == [
        "project", str(root), f"{home / manager / 'project'}:{SYSTEM}", "unset", "unset",
    ]
    tab_env.update(CLAUDE_CONFIG_DIR=str(home / "inherited-claude"), CODEX_HOME=str(home / "inherited-codex"))
    run_tab(kind, "new", SID if kind == "claude" else "", cwd=root, env=tab_env)
    assert Path(env["CALLS"]).read_text().splitlines()[-2:] == [tab_env["CLAUDE_CONFIG_DIR"], tab_env["CODEX_HOME"]]


def test_both_brew_prefixes_and_launchd_server_detection(isolated, monkeypatch):
    home, env = isolated
    arm = stub(home / "opt/homebrew/bin/opencode", "#!/bin/zsh\nprint 2.3.2\n")
    intel = stub(home / "usr/local/bin/opencode", "#!/bin/zsh\nprint 1.2.0\n")
    prefixes = f"{arm.parent.parent}:{intel.parent.parent}"
    monkeypatch.setenv("ATLAS_RESOLVER_TEST_PREFIXES", prefixes)
    monkeypatch.delenv("SHELL")
    assert wait_for_native("opencode")["path"] == str(arm)
    assert agent_resolver.resolve("opencode", env={**env, "ATLAS_RESOLVER_TEST_PREFIXES": prefixes},
                                  legacy={})["alternatives"] == [str(intel)]
    arm.unlink()
    rejected = wait_for_native("opencode")
    assert rejected["path"] == str(intel)
    assert rejected["problem"] == "Requires OpenCode 2 or later"


@pytest.mark.parametrize(("default", "chosen"), [("lts/*", "v22.1.0"), ("node", "v24.2.0"), ("v20", "v24.2.0")])
def test_nvm_default_and_removed_version(isolated, default, chosen):
    home, env = isolated
    nvm = home / ".nvm"
    for version in ("v22.1.0", "v24.2.0"):
        stub(nvm / "versions/node" / version / "bin/codex", "#!/bin/zsh\nprint 0.175.0\n")
    (nvm / "alias/lts").mkdir(parents=True)
    (nvm / "alias/lts/jod").write_text("v22.1.0")
    (nvm / "alias/default").write_text(default)
    result = agent_resolver.resolve("codex", legacy={}, env=env)
    assert result["path"] == str(nvm / "versions/node" / chosen / "bin/codex")


def test_probe_deadline_closes_pipes_held_by_process_in_new_session(isolated):
    home, env = isolated
    pidfile = home / "pid"
    code = "import os,time; os.setsid(); open('pid','w').write(str(os.getpid())); time.sleep(20)"
    (home / ".zshrc").write_text(f"{shlex.quote(sys.executable)} -c {shlex.quote(code)} &\nsleep 20\n")
    start = time.monotonic()
    try:
        assert agent_resolver._probe(["codex"], env, "/bin/zsh", 1) == {}
        assert time.monotonic() - start < 3
        assert pidfile.is_file()
    finally:
        if pidfile.is_file():
            os.kill(int(pidfile.read_text()), 9)


def test_native_and_copy_probes_are_single_flight_and_off_the_calling_thread(isolated, monkeypatch):
    home, _ = isolated
    ready = {name: threading.Event() for name in ("copy", "native", "other")}
    release = threading.Event()
    calls = []
    workers = []
    cli = stub(home / "alternate/cx", "#!/bin/zsh\nprint 0.175.0\n")
    second_home = home / "second"
    second_cli = stub(second_home / "codex", "#!/bin/zsh\nprint 0.176.0\n")
    write_config(Path(config.path()).parent, {"agents": {"codex": {"bin": "cx"}}})

    def probe(names, env, shell, timeout):
        source = "other" if env["HOME"] != str(home) else "copy" if "cx" in names else "native"
        calls.append((source, threading.get_ident()))
        ready[source].set()
        assert release.wait(5)
        return {"cx": str(cli), "codex": str(second_cli if source == "other" else cli)}

    def worker(**kwargs):
        thread = threading.Thread(**kwargs)
        workers.append(thread)
        return thread

    monkeypatch.setattr(agent_resolver, "_probe", probe)
    monkeypatch.setattr(agent_resolver, "Thread", worker)
    intent = launch_argv.Launch("codex", "resume", str(home), SID)
    try:
        assert shlex.split(launch_argv.copy_command(intent))[3] == "cx"
        assert ready["copy"].wait(2)
        assert agent_resolver.native("codex") == {}
        assert ready["native"].wait(2)
        for _ in range(5):
            assert shlex.split(launch_argv.copy_command(intent))[3] == "cx"
        assert [source for source, _ in calls] == ["copy", "native"]
        with monkeypatch.context() as env:
            env.setenv("HOME", str(second_home))
            assert agent_resolver.native("codex") == {}
            assert ready["other"].wait(2)
        assert all(thread != threading.get_ident() for _, thread in calls)
        assert len(workers) == 3
    finally:
        release.set()
        for thread in workers:
            thread.join(5)
    assert shlex.split(launch_argv.copy_command(intent))[3] == str(cli)
    assert agent_resolver.native("codex")["path"] == str(cli)
    with monkeypatch.context() as env:
        env.setenv("HOME", str(second_home))
        assert agent_resolver.native("codex")["path"] == str(second_cli)
    assert len(calls) == 3


def test_catalog_and_ai_follow_existing_data_folder_settings(isolated, monkeypatch):
    from types import SimpleNamespace

    from atlas import agent_opencode, codex_exec, opencode_service, paths

    home, _ = isolated
    cli = stub(home / "codex", "#!/bin/zsh\nexit 0\n")
    monkeypatch.setenv("ATLAS_CODEX_BIN", str(cli))
    destinations = []

    def codex(argv, _timeout, cwd, env=None, **_):
        Path(argv[argv.index("-o") + 1]).write_text("fixture")
        destinations.append(Path(env["CODEX_HOME"]))
        return SimpleNamespace(returncode=0)

    def verify(path):
        destinations.append(path)
        return SimpleNamespace(version=opencode_service.TESTED_VERSION, check_verified_database=lambda: None,
                               call=lambda *_, **_kw: {"data": {"text": "fixture"}})

    monkeypatch.setattr(codex_app, "run_group", codex)
    monkeypatch.setattr(opencode_service, "verified_client", verify)
    monkeypatch.chdir(home)
    for folder in ("first", "second"):
        write_config(Path(config.path()).parent, {"codexHome": str(home / folder / "cx"),
                                                 "opencode_home": f"{folder}/oc"})
        assert codex_exec.run("fixture", str(home), "codex", "low", 1) == "fixture"
        assert runner.run_isolated("fixture", model="fixture/model", backend_name=runner.OPENCODE_BACKEND) == "fixture"
        assert destinations[-2:] == [Path(paths.codex_dir()), agent_opencode.data_home() / "opencode.db"]
        assert destinations[-2:] == [home / folder / "cx", home / folder / "oc/opencode.db"]
    monkeypatch.setenv("ATLAS_OPENCODE_HOME", str(home / "inherited"))
    assert agent_opencode.data_home() == home / "inherited"


def test_login_probe_reads_locations_and_homes_from_the_registry(isolated, monkeypatch):
    home, env = isolated
    cli = stub(home / "installer/free-hand", "#!/bin/zsh\nprint 1.2.3\n")
    defined = {"homeEnv": "FUTURE_HOME", "alternateHomeEnv": "ATLAS_FUTURE_HOME",
               "homeDefault": "{FUTURE_DATA}/future", "locations": ["{FUTURE_INSTALL2}/free-hand"], "minMajor": 2}
    row = {"id": "free-hand", "label": "Fixture", "install": defined, "launch": {"command": ["free-hand"]}}
    monkeypatch.setattr(agents, "_REGISTRY", {**agents._REGISTRY, "free-hand": row})
    (home / ".zprofile").write_text(f"export FUTURE_INSTALL2={shlex.quote(str(cli.parent))} "
                                    f"FUTURE_HOME={shlex.quote(str(home / 'rc-home'))} "
                                    f"ATLAS_FUTURE_HOME={shlex.quote(str(home / 'rc-alternate'))}\n")
    result = agent_resolver.resolve("free-hand", legacy={}, env=env)
    assert (result["path"], result["home"], result["problem"]) == (
        str(cli), str(home / "rc-alternate"), "Requires Fixture 2 or later")
    assert agent_resolver.forced_bin("free-hand", {"ATLAS_FREE_HAND_BIN": str(cli)}) == str(cli)


def test_settings_status_keeps_auto_detection_when_a_custom_wrapper_has_no_version(isolated):
    home, _ = isolated
    detected = stub(home / ".local/bin/claude", "#!/bin/zsh\nprint '2.1.3'\n")
    wrapper = stub(home / "with spaces/wrapper", "#!/bin/zsh\nexit 1\n")

    result = agent_resolver.settings_status("claude", saved={"bin": str(wrapper)}, legacy={})
    assert result["path"] == str(wrapper) and result["override"]
    assert not result.get("version") and not result.get("problem")
    assert result["auto"]["path"] == str(detected) and result["auto"]["version"] == "2.1.3"

    wrapper.chmod(0o600)
    rejected = agent_resolver.settings_status("claude", saved={"bin": str(wrapper)}, legacy={})
    assert "not executable" in rejected["error"] and rejected["auto"]["path"] == str(detected)


def test_settings_open_code_refuses_a_mismatched_running_profile(isolated, monkeypatch):
    from atlas import opencode_service

    home, _ = isolated
    first, second = home / "first", home / "second"
    first.mkdir()
    second.mkdir()
    active = first / "opencode.db"
    active.touch()
    calls = []

    def discover(**options):
        calls.append(options)
        return SimpleNamespace(registration=True, version="2.3.2")

    monkeypatch.setattr(opencode_service, "discover", discover)
    monkeypatch.setattr(opencode_service, "Client", lambda _: SimpleNamespace(database_path=lambda expected: active))
    found = agent_resolver.settings_status("opencode", saved={"home": str(first)}, legacy={}, verify_home=True)
    refused = agent_resolver.settings_status("opencode", saved={"home": str(second)}, legacy={}, verify_home=True)
    assert found == {"version": "2.3.2"}
    assert "start the service with the intended profile" in refused["error"]
    assert str(active) in refused["error"]
    assert calls == [{"require_binary": False}] * 2
    assert active.exists() and not (second / "opencode.db").exists()


@pytest.mark.parametrize("case", json.loads((BASE / "tests/fixtures/agent-data-homes.json").read_text()))
def test_shared_agent_data_homes(case):
    kind = case["kind"]
    env = {"HOME": "/fixture", **case["env"]}
    options = {"saved": case.get("saved"), "legacy": case.get("legacy", {}), "env": env}
    assert agent_resolver.data_home(kind, **options) == case["catalog"]
    launch_home = agent_resolver.launch_settings(kind, **options)["launchHome"]
    assert launch_home == case["launch"]
    if "terminal" in case:
        if launch_home:
            env.update(OBS_AGENT_RESOLVED_HOME_NAME=agent_resolver.install(kind)["homeEnv"],
                       OBS_AGENT_RESOLVED_HOME=launch_home)
        script = 'source "$1/agent-env-lib.zsh"; source "$1/agent-sessions-lib.zsh"; print -r -- "${(P)2}"'
        observed = subprocess.run(
            ["/bin/zsh", "-fc", script, "--", str(SCRIPT.parent), kind.upper() + "_HOME_DIR"],
            env=env, check=True, capture_output=True, text=True, timeout=5,
        )
        assert observed.stdout.rstrip("\n") == case["terminal"]
