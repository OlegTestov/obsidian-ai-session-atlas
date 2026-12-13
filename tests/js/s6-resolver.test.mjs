import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { shellRegistry } from "../../tools/agent_registry.mjs";
import { loadSrc, ROOT } from "./helpers/load-src.mjs";

const { interactiveEnv, resolvedLaunchEnv, serverAgentSettings } = loadSrc("agent-resolver");
const { writePrivateRuntimeFile } = loadSrc("runtime-files");
const { mailMode, protectedLaunchKey } = loadSrc("agent-registry");
const SYSTEM = "/usr/bin:/bin:/usr/sbin:/sbin";
const script = path.join(ROOT, "obsidian-plugin/scripts/agent-resume-terminal.zsh");

test("migration preserves explicit resets and transports only paths", () => {
  const settings = { codexHome: "/legacy/cx", agentSettings: { claude: {
    bin: "", home: "/override/cc", env: [{ name: "TOKEN", secretId: "do-not-export" }], args: "hidden", mail: false,
  } } };
  const previous = { opencode: { home: "/prior/oc" } };
  const expected = { claude: { bin: "", home: "/override/cc" }, opencode: { home: "/prior/oc" } };
  const agents = serverAgentSettings(settings, previous);
  assert.deepEqual(agents, expected);
  assert.deepEqual(serverAgentSettings(settings, agents), expected);
  assert.deepEqual(serverAgentSettings({}, agents), expected);
  assert.equal(mailMode("claude", settings), "none");
  assert.equal(mailMode("codex", settings), "terminal");
  assert.equal(mailMode("opencode", { wakeOnMail: false }), "none");
});

test("environment validates names and reports missing credentials without IDs or values", () => {
  const secretId = "secret-reference";
  for (const name of ["HOME", "SHELL", "ZDOTDIR", "ATLAS_HOME", "OBS_AGENT_SEED", "bad-name", "NAME\n"]) {
    assert.throws(() => interactiveEnv([{ name, secretId }], () => assert.fail("lookup for refused name")), /name/);
  }
  assert.throws(() => interactiveEnv([{ name: "KEY", value: "private" }, { name: "KEY", value: "" }]), /Duplicate.*KEY/);
  assert.throws(() => interactiveEnv([{ name: "KEY", value: "value\0suffix" }]), /^Error: Invalid.*KEY$/u);
  assert.throws(() => interactiveEnv([{ name: "KEY", secretId }], () => null), /^Error: Missing secret for KEY$/u);
  assert.throws(() => interactiveEnv([{ name: "KEY", secretId }], () => null, "ru"),
    /^Error: Не найден секрет для переменной KEY$/u);
  assert.throws(() => interactiveEnv([{ name: "KEY", secretId }], () => { throw new Error("private"); }),
    /^Error: Missing secret for KEY$/u);
  assert.deepEqual({ ...interactiveEnv([{ name: "KEY", secretId }], () => "") }, { KEY: "" });
});

test("login rc and its child see no launch secret, and the launcher consumes the private file", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-s6-env-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cli = path.join(tmp, "my codex");
  const capture = path.join(tmp, "capture");
  const probes = path.join(tmp, "probes");
  const rc = path.join(tmp, "rc-env");
  const child = path.join(tmp, "child-env");
  const utilities = path.join(tmp, "utilities");
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(bin);
  const checkEnvironmentFile = `
if [[ -n "${'$'}{OBS_AGENT_ENV_FILE:-}" && -f "$OBS_AGENT_ENV_FILE" ]]; then
  print -r -- 'environment file in process env' >> "$UTILITIES"
fi
for file in "$FIXTURE_DATA"/agent-launch-*/env(N); do
  [[ -r "$file" ]] && print -r -- "$0 found a readable launch environment file" >> "$UTILITIES"
done
zmodload -F zsh/stat b:zstat
for fd in {10..100}; do
  if [[ "$(zstat -f "$fd" +inode 2>/dev/null)" == "$FIXTURE_ENV_INODE" ]]; then
    print -r -- 'inherited launch file descriptor' >> "$UTILITIES"
  fi
done
`;
  for (const [name, executable] of [["mkdir", "/bin/mkdir"], ["touch", "/usr/bin/touch"]]) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/zsh
print -r -- '${name}' >> "$UTILITIES"
${checkEnvironmentFile}
exec ${executable} "$@"
`, { mode: 0o700 });
  }
  fs.writeFileSync(cli, `#!/bin/zsh
if [[ "$1" == --help ]]; then
  ${checkEnvironmentFile}
  print -r -- "${'$'}{TOKEN-unset} ${'$'}{OBS_AGENT_ENV_TOKEN-unset}" >> "$PROBES"
  exit 0
fi
zmodload -F zsh/stat b:zstat
for fd in {10..100}; do
  if [[ "$(zstat -f "$fd" +inode 2>/dev/null)" == "$FIXTURE_ENV_INODE" ]]; then
    print -u2 "Launch file descriptor reached the agent"
    exit 73
  fi
done
printf '%s\0' "$TOKEN" "$PATH" "${'$'}{EMPTY-unset}" "${'$'}{OBS_AGENT_ENV_FILE-unset}" "$@" > "$CAPTURE"
`, { mode: 0o700 });
  const expected = " token \nwith $meta = \"quotes\" ";
  const env = { HOME: tmp, ZDOTDIR: tmp, PATH: `${bin}:${SYSTEM}`, CAPTURE: capture, PROBES: probes, RC: rc, CHILD: child,
    UTILITIES: utilities, FIXTURE_BIN: bin, FIXTURE_DATA: tmp,
    OBS_AGENT_TERMINAL_STATE_DIR: path.join(tmp, "state"), OBS_AGENT_TERMINAL_NO_SHELL: "1",
    OBS_AGENT_ENV_STALE: "stale", OBS_AGENT_RESOLVED_HOME_NAME: "CODEX_HOME", OBS_AGENT_RESOLVED_HOME: "/stale" };
  fs.writeFileSync(path.join(tmp, ".zshrc"), 'export PATH="$FIXTURE_BIN:$PATH" TOKEN=rc-value\n'
    + '/usr/bin/env > "$RC"\n(/usr/bin/env > "$CHILD") &\nwait\n');
  resolvedLaunchEnv("codex", { command: cli }, env);
  assert.equal(env.OBS_AGENT_ENV_STALE, undefined);
  assert.equal(env.OBS_AGENT_RESOLVED_HOME, undefined);
  const rows = [{ name: "TOKEN", secretId: "local-key" }, { name: "PATH", value: "/test only" }, { name: "EMPTY", value: "" },
    { name: "executable", value: "/no/such/cli" }];
  const values = interactiveEnv(rows, () => expected);
  const { writeLaunchEnvironment } = loadSrc("runtime-files");
  const file = writeLaunchEnvironment(tmp, values);
  env.OBS_AGENT_ENV_FILE = file;
  env.FIXTURE_ENV_INODE = String(fs.statSync(file).ino);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  const result = spawnSync("/bin/zsh", ["-lic", 'exec "$@"', "--", script, "codex", "env-test", "new", "",
    "fixture prompt"], { cwd: tmp, env, encoding: "utf8", timeout: 8000 });
  assert.equal(result.status, 0, result.stderr);
  const invocations = fs.readFileSync(utilities, "utf8").trim().split("\n");
  assert.ok(invocations.includes("mkdir") && invocations.includes("touch"));
  assert.ok(invocations.every(name => name === "mkdir" || name === "touch"), invocations);
  assert.equal(fs.readFileSync(probes, "utf8"), "rc-value unset\n");
  assert.deepEqual(fs.readFileSync(capture, "utf8").split("\0"), [expected, "/test only", "", "unset", "fixture prompt", ""]);
  for (const observed of [fs.readFileSync(rc, "utf8"), fs.readFileSync(child, "utf8"), result.stdout, result.stderr]) {
    assert.ok(!observed.includes(expected) && !observed.includes("OBS_AGENT_ENV_TOKEN"));
  }
  assert.ok(!fs.existsSync(file));
  for (const name of fs.readdirSync(env.OBS_AGENT_TERMINAL_STATE_DIR)) {
    assert.ok(!fs.readFileSync(path.join(env.OBS_AGENT_TERMINAL_STATE_DIR, name), "utf8").includes(expected));
  }
  const rejected = writeLaunchEnvironment(tmp, values);
  const failed = spawnSync("/bin/zsh", ["-lic", 'exec "$@"', "--", script, "codex", "env-test", "invalid"],
    { cwd: tmp, env: { ...env, OBS_AGENT_ENV_FILE: rejected }, encoding: "utf8", timeout: 8000 });
  assert.equal(failed.status, 64, failed.stderr);
  assert.ok(!fs.existsSync(rejected));
  const unrelated = path.join(tmp, "keep-this");
  fs.writeFileSync(unrelated, "unrelated");
  const invalid = spawnSync("/bin/zsh", ["-lic", 'exec "$@"', "--", script, "codex", "env-test", "invalid"],
    { cwd: tmp, env: { ...env, OBS_AGENT_ENV_FILE: unrelated }, encoding: "utf8", timeout: 8000 });
  assert.equal(invalid.status, 64, invalid.stderr);
  assert.equal(fs.readFileSync(unrelated, "utf8"), "unrelated");
});

test("args writers tighten existing modes regardless of umask", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-s6-modes-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  for (const name of ["agent-args", "agent-mail-args"]) {
    const dir = path.join(tmp, name);
    fs.mkdirSync(dir, { mode: 0o755 });
    const file = path.join(dir, "codex");
    fs.writeFileSync(file, "old", { mode: 0o644 });
    writePrivateRuntimeFile(dir, "codex", "new");
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file, "utf8"), "new");
  }
});

const vectors = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/fixtures/process-argv-vectors.json")));

test("process arguments and environment names agree in JS and zsh", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-s6-vectors-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const declared = JSON.parse(fs.readFileSync(path.join(ROOT, "atlas/agents.json")));
  const table = path.join(tmp, "agent-kinds.zsh");
  fs.writeFileSync(table, shellRegistry([...declared, ...vectors.agents]));
  const scripts = path.dirname(script);
  const zsh = (command, args) => spawnSync("/bin/zsh", ["-fc",
    'source "$1"; source "$2/agent-process-lib.zsh"; source "$2/agent-env-lib.zsh"; shift 2; ' + command,
    "--", table, scripts, ...args], { env: { HOME: tmp, ZDOTDIR: tmp, PATH: SYSTEM }, encoding: "utf8", timeout: 5000 });
  const { agentArguments } = loadSrc("agent-process", vectors.agents);
  const { validEnvName } = loadSrc("agent-resolver");
  for (const { kind, argv, paths = [], args } of vectors.process) {
    assert.deepEqual(agentArguments(argv, kind, paths), args, argv);
    const outcome = zsh('agent_process_args "$@" || exit 1; for word in "${reply[@]}"; do printf "%s\\0" "$word"; done',
      [kind, argv, ...paths]);
    assert.deepEqual([outcome.status, outcome.stdout], args === null ? [1, ""]
      : [0, args.map(arg => arg + "\0").join("")], argv);
  }
  for (const [name, valid] of vectors.env) {
    assert.equal(validEnvName(name), valid, name);
    assert.equal(zsh('agent_env_name "$1"', [name]).status, valid ? 0 : 1, name);
  }
  assert.ok(protectedLaunchKey("codex", "\t'mcp_servers' . \t\"agent-mail\" .command"));
  assert.ok(!protectedLaunchKey("codex", "mcp_servers . agent-mail-other.command"));
});

test("2.23.3 upgrade refreshes a removed nvm path, keeping explicit folders and automatic commands", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-s6-upgrade-"));
  const old = path.join(tmp, ".nvm/versions/node/v20/bin");
  const next = path.join(tmp, ".nvm/versions/node/v22/bin");
  const codexHome = path.join(tmp, "user codex");
  const openCodeHome = path.join(tmp, "user opencode");
  const atlasHome = path.join(tmp, "atlas");
  const calls = path.join(tmp, "calls");
  for (const dir of [old, next, codexHome, openCodeHome, atlasHome]) fs.mkdirSync(dir, { recursive: true });
  for (const dir of [old, next]) {
    for (const kind of ["claude", "codex"]) {
      fs.writeFileSync(path.join(dir, kind), '#!/bin/sh\n'
        + 'case "$1" in --help) exit 0;; --version) echo 2.3.2; exit 0;; esac\n'
        + 'printf "%s\\n" "$0" "${CLAUDE_CONFIG_DIR-unset}" "${CODEX_HOME-unset}" > "$CALLS"\n',
      { mode: 0o700 });
    }
  }
  const clean = { HOME: tmp, ZDOTDIR: tmp, PATH: SYSTEM, SHELL: "/bin/zsh", CALLS: calls, ATLAS_HOME: atlasHome,
    XDG_DATA_HOME: path.join(tmp, "xdg"), ATLAS_RESOLVER_TEST_PREFIXES: path.join(tmp, "brew"),
    ATLAS_RESOLVER_TEST_APP_ROOT: tmp };
  const keys = [...Object.keys(clean), "ATLAS_CODEX_BIN", "ATLAS_CODEX_HOME", "CODEX_HOME",
    "CLAUDE_CONFIG_DIR", "ATLAS_OPENCODE_HOME"];
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, clean);
  t.after(() => {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const config = { vaults: [{ path: tmp, id: "fixture" }], language: "en", claude_bin: path.join(old, "claude"),
    codex_bin: path.join(old, "codex"), opencode_home: openCodeHome };
  fs.writeFileSync(path.join(atlasHome, "config.json"), JSON.stringify(config, null, 2) + "\n");
  fs.rmSync(old, { recursive: true });
  fs.writeFileSync(path.join(tmp, ".zshrc"), `export PATH='${next}':$PATH\n`);
  const { RuntimeMethods } = loadSrc("runtime");
  const plugin = Object.assign(Object.create(RuntimeMethods.prototype), {
    settings: { codexHome, shellPath: "/bin/zsh" }, dataDir: () => atlasHome, runtimeDir: () => ROOT,
    lang: () => "en", serverPython: "/usr/bin/python3",
  });
  const shell = await plugin.shellProbe();
  assert.equal(shell.claude, path.join(next, "claude"));
  const upgraded = plugin.writeServerConfig();
  assert.equal(upgraded.claude_bin, path.join(next, "claude"));
  assert.equal(upgraded.codex_bin, path.join(next, "codex"));
  assert.equal(upgraded.codexHome, codexHome);
  assert.equal(upgraded.opencode_home, openCodeHome);
  assert.equal(upgraded.agents, undefined);
  const execFile = childProcess.execFile;
  const deadlines = [];
  t.mock.method(childProcess, "execFile", (executable, args, options, callback) => {
    deadlines.push(options.timeout);
    return execFile(executable, args, options, callback);
  });
  const { launchAgentSettings } = loadSrc("agent-resolver");
  const codex = await launchAgentSettings(plugin, "codex", ROOT);
  assert.equal(codex.command, null);
  assert.equal(codex.launchHome, codexHome);
  assert.deepEqual(deadlines, [8000]);
  const python = spawnSync("/usr/bin/python3", ["-B", "-c", [
    "from atlas import agent_opencode, codex_app, launch_argv, runner",
    "from atlas.paths import codex_dir",
    "import json",
    "intent = launch_argv.Launch('codex', 'resume', '/', 'aaaaaaaa-1111-4111-8111-111111111111')",
    "print(json.dumps([runner.find_claude(), codex_app.find_codex(), launch_argv.copy_command(intent),",
    "                  codex_dir(), str(agent_opencode.data_home())]))",
  ].join("\n")], { cwd: ROOT, env: clean, encoding: "utf8", timeout: 5000 });
  assert.equal(python.status, 0, python.stderr);
  assert.deepEqual(JSON.parse(python.stdout), [path.join(next, "claude"), path.join(next, "codex"),
    "cd / && codex resume aaaaaaaa-1111-4111-8111-111111111111", codexHome, openCodeHome]);
  for (const kind of ["claude", "codex"]) {
    const env = { ...clean, OBS_AGENT_TERMINAL_NO_SHELL: "1",
      OBS_AGENT_TERMINAL_STATE_DIR: path.join(atlasHome, "state") };
    resolvedLaunchEnv(kind, await launchAgentSettings(plugin, kind, ROOT), env);
    const launch = spawnSync("/bin/zsh", ["-lic", 'exec "$@"', "--", script, kind, "upgrade", "new", ""],
      { cwd: tmp, env, encoding: "utf8", timeout: 8000 });
    assert.equal(launch.status, 0, launch.stderr);
    assert.deepEqual(fs.readFileSync(calls, "utf8").trimEnd().split("\n"),
      [path.join(next, kind), "unset", kind === "codex" ? codexHome : "unset"]);
  }
  assert.deepEqual(deadlines, [8000, 8000]);
});


test("startup shell parsing discovers vars from a new registry row", () => {
  const agent = {
    id: "future-cli", label: "Future CLI", short: "Future", idPattern: "uuid",
    install: { homeEnv: "FUTURE_HOME", alternateHomeEnv: "ATLAS_FUTURE_HOME", homeDefault: "{FUTURE_DATA}/future",
      locations: ["{FUTURE_INSTALL2}/future-cli"] },
  };
  const { parseShellProbe } = loadSrc("runtime", [agent]);
  const values = { PATH: SYSTEM, FUTURE_HOME: "/test/home", ATLAS_FUTURE_HOME: "/test/atlas",
    FUTURE_DATA: "/test/data", FUTURE_INSTALL2: "/test/install" };
  const text = "\n__ATLAS__\n" + Object.entries(values).map(pair => pair.join("=")).join("\n");
  assert.deepEqual(parseShellProbe(text), values);
});

test("data folder precedence matches the server vectors", () => {
  const { agentHomeDir } = loadSrc("agent-home");
  const cases = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/fixtures/agent-data-homes.json")));
  for (const { kind, env, saved, legacy, catalog } of cases) {
    const plugin = { settings: { agentSettings: { [kind]: saved } }, readServerConfig: () => legacy };
    assert.equal(agentHomeDir(plugin, kind, undefined, { HOME: "/fixture", ...env }), catalog);
  }
});
