"""Resolve interactive settings and install layouts for both the plugin and the server."""
from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
from glob import glob
from pathlib import Path
from threading import Lock, Thread

from . import agents, config

EXPANSION = re.compile(r"\{([A-Z_][A-Z0-9_]*|home)(?::-([^}]*))?\}")
PROGRAM = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.+-]*")
VERSION = re.compile(r"\bv?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b")
NODE_BINS = (
    "{NVM_BIN}", "{NVM_DIR:-~/.nvm}/versions/node/*/bin", "{FNM_MULTISHELL_PATH}/bin",
    "{FNM_DIR:-~/Library/Application Support/fnm}/node-versions/*/installation/bin",
    "~/.local/share/fnm/node-versions/*/installation/bin", "{VOLTA_HOME:-~/.volta}/bin",
    "{BUN_INSTALL:-~/.bun}/bin", "{PNPM_HOME:-~/Library/pnpm}",
    "~/.yarn/bin", "~/.config/yarn/global/node_modules/.bin", "~/.npm-global/bin", "{NPM_CONFIG_PREFIX}/bin",
)
PYTHON_BINS = ("{UV_TOOL_BIN_DIR}", "{PIPX_BIN_DIR}", "{XDG_BIN_HOME}", "~/.local/bin",
               "{PYTHONUSERBASE}/bin", "~/Library/Python/3.*/bin")
SHIMS = ("{MISE_DATA_DIR:-~/.local/share/mise}/shims", "{ASDF_DATA_DIR:-~/.asdf}/shims",
         "{PYENV_ROOT:-~/.pyenv}/shims", "~/.nodenv/shims")
XDG_KEYS = ("XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME")
CACHE_SECONDS = 300
CACHE_LIMIT = 64
_cache = {}
_in_flight = set()
_cache_lock = Lock()


def install(kind):
    return agents.get(kind).get("install", {})


def probe_keys():
    keys = {"PATH", *XDG_KEYS}
    templates = [*NODE_BINS, *PYTHON_BINS, *SHIMS, "{PIPX_HOME}"]
    for kind in agents.all():
        row = install(kind)
        keys.update(row[field] for field in ("homeEnv", "alternateHomeEnv") if field in row)
        templates.extend((*row.get("locations", ()), row.get("homeDefault", "")))
    keys.update(match[1] for template in templates for match in EXPANSION.finditer(template) if match[1] != "home")
    return tuple(sorted(keys))


def forced_bin(kind, env=None):
    if env is None:
        env = os.environ
    return env.get(f"ATLAS_{kind.upper().replace('-', '_')}_BIN")


def expand(value, env):
    if not isinstance(value, str) or any(c in value for c in "\0\r\n"):
        raise ValueError("Invalid agent path")
    if value == "~" or value.startswith("~/"):
        if env is os.environ:
            return os.path.expanduser(value)
        if "HOME" in env:
            return env["HOME"].rstrip("/") + value[1:] or "/"
    return value


def _template(template, env):
    missing = False

    def lookup(match):
        nonlocal missing
        value = env.get(match[1]) or match[2]
        missing |= not value
        return expand(value, env) if value else ""

    value = expand(EXPANSION.sub(lookup, template), env)
    return value if not missing else ""


def configured(kind, key, saved=None, legacy=None):
    """A present empty value is an explicit reset and masks its legacy key."""
    legacy = config.load() if legacy is None else legacy
    for row in (saved, (legacy.get("agents") or {}).get(kind)):
        if isinstance(row, dict) and key in row:
            return row[key], "override"
    # Before 2.24, claude_bin and codex_bin were rewritten by the startup probe.
    # Their consumers use them as detection hints, separate from interactive overrides.
    return (legacy.get(install(kind).get("legacyHome")) if key == "home" else None), "legacy"


def _configured_home(value, method, env):
    if not value:
        return None
    full = expand(value.strip() if isinstance(value, str) else value, env)
    if not full:
        return None
    if not os.path.isabs(full) and method != "legacy":
        raise ValueError("Agent data folder must be an absolute path")
    return str(Path(full).absolute()) if method == "legacy" else os.path.normpath(full)


def data_home(kind, *, saved=None, legacy=None, env=None, alternate=True):
    legacy = config.load(env) if legacy is None else legacy
    env = os.environ if env is None else env
    row = install(kind)
    value, method = configured(kind, "home", saved, legacy)
    home = _configured_home(value, method, env)
    if method == "override" and home:
        return home
    if alternate and (value := env.get(row.get("alternateHomeEnv", ""))):
        return os.path.abspath(expand(value, env))
    value = env.get(row.get("homeEnv", ""))
    return home or (expand(value, env) if value else _template(row.get("homeDefault", "~"), env))


def launch_settings(kind, *, saved=None, legacy=None, env=None, **_):
    legacy = config.load(env) if legacy is None else legacy
    env = os.environ if env is None else env
    value, method = configured(kind, "home", saved, legacy)
    home = _configured_home(value, method, env)
    value, _ = configured(kind, "bin", saved, legacy)
    command = expand(value, env) if value else None
    result = {"launchHome": home, "command": command}
    if command and os.path.isabs(command):
        if not executable(command):
            raise ValueError("Agent command is missing or is not executable")
        result["realpath"] = os.path.realpath(command)
        sibling_node = os.path.join(os.path.dirname(command), "node")
        if executable(sibling_node) and (_shebang(command) or [])[:2] == ["/usr/bin/env", "node"]:
            result["execInterpreter"] = sibling_node
    elif command and not PROGRAM.fullmatch(command):
        raise ValueError("Enter one executable. Put options in Default arguments.")
    return result


def executable(path):
    return bool(path and os.path.isabs(path) and os.path.isfile(path) and os.access(path, os.X_OK))


def _run(argv, env, cwd, timeout):
    try:
        proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                cwd=cwd, env=env, start_new_session=True)
    except OSError:
        return None, ""
    try:
        out, err = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        with suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGKILL)
        proc.stdout.close()
        proc.stderr.close()
        with suppress(subprocess.TimeoutExpired):
            proc.wait(timeout=0.25)
        return None, ""
    return proc.returncode, (out + b"\n" + err).decode("utf-8", "replace")


def _probe(names, env, shell, timeout):
    bash = os.path.basename(shell) == "bash"
    lookup = "type -P" if bash else "whence -p"
    keys = probe_keys()
    assignments = " ".join(f'"{key}=${{{key}-}}"' for key in keys)
    commands = "\n".join(f'printf "%s=%s\\n" "{name}" "$({lookup} -- {shlex.quote(name)} 2>/dev/null)"'
                         for name in names)
    code = "printf '%s\\n' '' __ATLAS_INSTALL__ " + assignments + "\n" + commands
    _, output = _run([shell, "-lic", code], {**env, "TERM": "dumb"}, env.get("HOME"), timeout)
    return dict(line.split("=", 1) for line in output.partition("\n__ATLAS_INSTALL__\n")[2].splitlines()
                if "=" in line and line.split("=", 1)[0] in (*names, *keys))


def _paths(templates, env):
    def version_order(value):
        return [int(n) for n in re.findall(r"\d+", value)]

    for template in templates:
        pattern = _template(template, env)
        if pattern:
            yield from sorted(glob(pattern), key=version_order, reverse=True) if "*" in pattern else (pattern,)


def _brew(env):
    return env.get("ATLAS_RESOLVER_TEST_PREFIXES", "/opt/homebrew:/usr/local:/opt/local").split(":")


def _known(row, names, env):
    locations = [(p, "known location") for p in _paths(row.get("locations", ()), env)]
    managers = row.get("managers", ())
    bins = (*NODE_BINS, *PYTHON_BINS) if "node" in managers and "python" in managers else (
        NODE_BINS if "node" in managers else PYTHON_BINS if "python" in managers else ())
    nvm = _template("{NVM_DIR:-~/.nvm}", env)
    if "node" in managers:
        try:
            with open(nvm + "/alias/default", encoding="utf-8") as file:
                default = file.read(160).strip()
            if re.fullmatch(r"lts/[a-z*]+", default):
                aliases = glob(nvm + "/alias/lts/*") if default == "lts/*" else [nvm + "/alias/" + default]
                versions = []
                for alias in aliases:
                    with suppress(OSError), open(alias, encoding="utf-8") as file:
                        version = file.read(160).strip()
                        if re.fullmatch(r"v[0-9]+(\.[0-9]+){0,2}", version):
                            versions.append(version)
                versions.sort(key=lambda version: tuple(map(int, version[1:].split("."))), reverse=True)
                bins = (*(nvm + "/versions/node/" + version + "/bin" for version in versions), *bins)
            default = default.lstrip("v")
            if re.fullmatch(r"[0-9]+(\.[0-9]+){0,2}", default):
                bins = (nvm + "/versions/node/v" + default + "*/bin", *bins)
        except OSError:
            pass
    for method, directories in (("homebrew", [p + "/bin" for p in _brew(env) if p]),
                                ("version manager", bins), ("shim", SHIMS)):
        locations.extend((os.path.join(d, name), method) for d in _paths(directories, env) for name in names)
    return [(p, method) for p, method in locations if executable(p)]


def _shebang(path):
    with open(path, "rb") as file:
        first = file.readline(512).decode("utf-8", "replace")
    return first[2:].strip().split() if first.startswith("#!") else None


def _interpreter(path, env, cwd, row):
    words = _shebang(path)
    if words is None:
        return None, None
    if not words:
        return None, "Missing interpreter"
    if words[:2] == ["/usr/bin/env", "node"]:
        directories = (os.path.dirname(path), env.get("PATH", os.defpath),
                       *_paths(NODE_BINS, env), *(p + "/bin" for p in _brew(env) if p))
        node = shutil.which("node", path=os.pathsep.join(directories))
        if not executable(node):
            return None, "Node is missing"
        env["PATH"] = os.path.dirname(node) + os.pathsep + env.get("PATH", os.defpath)
        code, output = _run([node, "--version"], env, cwd, 3)
        version = VERSION.search(output)
        if code != 0 or not version or int(version[1].split(".")[0]) < row.get("nodeMajor", 0):
            return node, "Unsupported Node version"
        return node, None
    if not executable(words[0]):
        return None, "Interpreter is missing"
    return words[0], None


def _inspect(path, method, env, cwd, row, check):
    child = dict(env)
    result = {"path": path, "realpath": os.path.realpath(path), "version": None, "method": method}
    try:
        interpreter, error = _interpreter(path, child, cwd, row) if check else (None, None)
    except OSError:
        return None
    if interpreter:
        result["interpreter"] = interpreter
        if os.path.basename(interpreter) == "node":
            result["execInterpreter"] = interpreter
    if not error and check:
        code, output = _run([path, *row.get("versionArgs", ["--version"])], child, cwd, 3)
        version = VERSION.search(output)
        if code == 0 and version:
            result["version"] = version[1]
            if int(version[1].split(".")[0]) < row.get("minMajor", 0):
                error = f"Requires {agents.get(row['kind'])['label']} {row['minMajor']} or later"
        elif code and "postinstall" in output.casefold():
            error = "Installation incomplete (postinstall)"
        elif os.path.basename(os.path.dirname(path)) == "shims":
            error = "Shim is unavailable in this folder"
    if error:
        result["problem"] = error
    if child.get("PATH"):
        result["childPath"] = child["PATH"]
    return result


def _de_shim(path, env, cwd):
    parent = Path(path).parent.parent
    for manager in ("mise", "asdf"):
        tool = shutil.which(manager, path=env.get("PATH", os.defpath))
        if tool and (manager in parent.name or env.get(manager.upper() + "_DATA_DIR") == str(parent)):
            code, out = _run([tool, "which", os.path.basename(path)], env, cwd, 3)
            candidate = out.strip()
            if code == 0 and candidate != path and executable(candidate):
                return candidate
    return None


def resolve(kind, *, saved=None, legacy=None, env=None, cwd=None, shell=None, timeout=15, native=False, check=True,
            check_home=True):
    env = {key: value for key, value in (os.environ if env is None else env).items()
           if not key.startswith("OBS_AGENT_ENV_") and key not in ("OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD")}
    user_home = env.get("HOME", "")
    if not os.path.isabs(user_home):
        raise ValueError("Agent resolver requires an absolute HOME")
    legacy = config.load(env) if legacy is None else legacy
    row = {**install(kind), "kind": kind}
    names = agents.get(kind).get("launch", {}).get("command", [kind])
    value, method = (None, "") if native else configured(kind, "bin", saved, legacy)
    forced = forced_bin(kind, env)
    if value is None or value == "":
        value, method = forced, "environment"
    home = data_home(kind, saved=saved, legacy=legacy, env=env)
    scan_env = {**env, "home": home}
    shell = shell or env.get("SHELL", "")
    if os.path.basename(shell) not in ("zsh", "bash") or not executable(shell):
        shell = "/bin/zsh"
    if not value and forced == "" and method == "environment":
        return {"home": home, "problem": "Executable lookup disabled"}
    requested = expand(value, env) if value else ""
    absolute = os.path.isabs(requested)
    if absolute:
        if not executable(requested):
            raise ValueError("Agent command is missing or is not executable")
        if not check:
            return {**_inspect(requested, method, env, user_home, row, check), "home": home, "alternatives": []}
    if requested and not absolute and not PROGRAM.fullmatch(requested):
        raise ValueError("Enter one executable. Put options in Default arguments.")
    probe_names = (*names, requested) if requested and not absolute and requested not in names else names
    with ThreadPoolExecutor(max_workers=1) as pool:
        probe = pool.submit(_probe, probe_names, env, shell, timeout)
        known = [] if requested else _known(row, names, scan_env)
        found = probe.result()
    child = {**env, **{key: found[key] for key in probe_keys() if found.get(key)}}
    home = data_home(kind, saved=saved, legacy=legacy, env=child)
    home_info = {"home": home}
    if not check_home:
        home_info["autoHome"] = data_home(kind, saved={"home": ""}, legacy=legacy, env=child)
    if (check_home and check and not native and configured(kind, "home", saved, legacy)[0]
            and (not os.path.isdir(home) or not os.access(home, os.R_OK | os.X_OK))):
        raise ValueError("Agent data folder is missing or is unreadable")
    if not requested:
        known += [item for item in _known(row, names, {**child, "home": home}) if item not in known]
    path_names = (requested,) if requested else names
    login = [(found.get(name), "login shell") for name in path_names]
    inherited = [(shutil.which(name, path=env.get("PATH", os.defpath)), "PATH") for name in path_names]
    app_root = env.get("ATLAS_RESOLVER_TEST_APP_ROOT")
    bundled = [(app_root + p if app_root else p, "bundled") for p in row.get("bundled", ())]
    candidates = ([(requested, method)] if absolute else login + inherited + ([] if requested else known + bundled))
    available = {}
    for path, via in candidates:
        if executable(path) and (requested or "/.npm/_npx/" not in path):
            available.setdefault(path, via)
    problem = None
    for path, via in available.items():
        shim = os.path.basename(os.path.dirname(path)) == "shims"
        check_dir = (cwd or user_home) if shim else user_home
        result = _inspect(path, method if requested else via, child, check_dir, row, check)
        if shim and result and result.get("problem"):
            actual = _de_shim(path, child, cwd or user_home)
            if actual:
                result = _inspect(actual, "manager which", child, user_home, row, check)
        if result is not None and result.get("problem") and not requested:
            problem = problem or result
            continue
        if result is not None:
            return {**result, **home_info, "alternatives": [
                p for p in available if os.path.realpath(p) != result["realpath"]]}
    if requested:
        raise ValueError("Agent command is missing or is not executable")
    return {**(problem or {"problem": "Executable not found"}), **home_info}


def _refresh(kind, key, legacy, env, native):
    try:
        try:
            result = resolve(kind, legacy=legacy, env=env, native=native, check=native)
        except (OSError, ValueError) as exc:
            result = {"problem": str(exc)}
        with _cache_lock:
            _cache[key] = (result, time.monotonic())
            if len(_cache) > CACHE_LIMIT:
                _cache.pop(next(iter(_cache)))
    finally:
        with _cache_lock:
            _in_flight.discard(key)


def _cached(kind, *, native):
    env = dict(os.environ)
    legacy = config.load(env)
    inputs = [env, configured(kind, "home", legacy=legacy)]
    if not native:
        inputs.append(configured(kind, "bin", legacy=legacy))
    # Login rc and version probes can consume variables outside the list of detected locations.
    key = (kind, native, hashlib.sha256(json.dumps(inputs, sort_keys=True).encode()).digest())
    with _cache_lock:
        result, then = _cache.get(key, ({}, -CACHE_SECONDS))
        path = result.get("path")
        usable = not path or (executable(path) and os.path.realpath(path) == result["realpath"])
        if usable and time.monotonic() - then < CACHE_SECONDS:
            return result
        if key not in _in_flight:
            _in_flight.add(key)
            Thread(target=_refresh, args=(kind, key, legacy, env, native), daemon=True).start()
        return result if usable else {}


def native(kind):
    """Serve the last usable native result while a worker refreshes it."""
    return _cached(kind, native=True)


def copy_override(kind):
    """A bare override remains a command name until the background lookup resolves it."""
    value, _ = configured(kind, "bin")
    if not value:
        return None
    command = launch_settings(kind)["command"]
    if os.path.isabs(command):
        return command
    return _cached(kind, native=False).get("path") or command


def settings_status(kind, *, saved=None, legacy=None, verify_home=False, **options):
    env = dict(os.environ)
    service = agents.operation(kind, "settings_service") if agents.supports(kind, "settings_service") else None
    if verify_home:
        home = data_home(kind, saved=saved, legacy=legacy, env=env)
        if (saved or {}).get("home") and (not os.path.isdir(home) or not os.access(home, os.R_OK | os.X_OK)):
            return {"error": "Agent data folder is missing or is unreadable"}
        return service(home, None) if service else {}
    with ThreadPoolExecutor(max_workers=1) as pool:
        automatic = {**(saved or {}), "bin": ""}
        auto = pool.submit(resolve, kind, saved=automatic, legacy=legacy, check_home=False, **options)
        override, _ = configured(kind, "bin", saved, legacy)
        if override:
            try:
                result = resolve(kind, saved=saved, legacy=legacy, check_home=False, **options)
            except ValueError as exc:
                result = {"error": str(exc)}
        detected = auto.result()
    result = result if override else detected
    status = {**result, "auto": detected, "override": bool(override)}
    with suppress(ValueError):
        status["launch"] = launch_settings(kind, saved=saved, legacy=legacy, env=env)
    if override:
        alternatives = [detected.get("path"), *detected.get("alternatives", ()), *result.get("alternatives", ())]
        status["alternatives"] = list(dict.fromkeys(p for p in alternatives if p and p != result.get("path")))
    if service:
        status["service"] = service(detected["home"], detected.get("path", ""))
    return status


def main():
    from .messages import use_lang

    request = json.load(sys.stdin)
    with use_lang(request.pop("lang", None)):
        try:
            action = launch_settings if request.pop("launch", False) else resolve
            if request.pop("status", False):
                action = settings_status
            result = action(**request)
        except OSError:
            result = {"error": "Agent resolver could not complete."}
        except ValueError as exc:
            result = {"error": str(exc)}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
