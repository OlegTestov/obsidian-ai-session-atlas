// Global setup: a fixture corpus in a temp dir, two live agent processes and the server on a free port.
// Every agent folder the server reads is redirected into the temp dir, HOME included, so a run
// never sees (or deletes from) the real ~/.claude and ~/.codex.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { IDS, PHRASES, writeCorpus } from "./corpus.mjs";
import { terminalRenderer } from "../../esbuild.config.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PYTHON = process.env.E2E_PYTHON || "python3";
const RESERVED = new Set([8787, 8788]);      // the real catalog and the dev install
// A pre-prompt process has no rollout to identify its Codex home. Give this run's stand-ins their
// own argv[0] and keep ambient Codex processes out of the fixture server's process table.
const FIXTURE_SERVER = `
import sys
from atlas import cli, codex_procs
try:
    from atlas import live_processes
except ImportError:  # Running the reference recorder against the pinned base.
    from atlas import active as live_processes

fixture_codex = sys.argv.pop(1)
fixture_shells = set(map(int, sys.argv.pop(1).split(",")))
process_table = live_processes.process_table

def fixture_process_table():
    table = {}
    for pid, row in process_table().items():
        command = row[2].split(None, 1)
        native = getattr(codex_procs, "BINARY", None)
        is_codex = bool(command and (native.search(command[0]) if native else
                                    codex_procs.is_interactive_command(row[2])))
        if not command or command[0] == fixture_codex or not is_codex:
            table[pid] = (1, *row[1:]) if pid in fixture_shells else row
    return table

live_processes.process_table = fixture_process_table
raise SystemExit(cli.main())
`;
// argv: Codex home, thread id, goal, queued text. Schemas as codex-cli 0.167 creates them.
const CODEX_STATE = `
import json, os, sqlite3, sys
home, tid, goal, text = sys.argv[1:5]
g = sqlite3.connect(os.path.join(home, "goals_1.sqlite"))
g.execute("CREATE TABLE thread_goals (thread_id TEXT PRIMARY KEY NOT NULL, goal_id TEXT NOT NULL, objective TEXT NOT NULL, status TEXT NOT NULL, token_budget INTEGER, tokens_used INTEGER NOT NULL DEFAULT 0, time_used_seconds INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL)")
g.execute("INSERT INTO thread_goals VALUES (?, 'g1', ?, 'active', NULL, 0, 0, 1, 1)", (tid, goal))
g.commit()
q = sqlite3.connect(os.path.join(home, "queue_1.sqlite"))
q.execute("CREATE TABLE queued_items (id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, payload_json TEXT NOT NULL, queue_order INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL)")
item = {"UserInput": {"content": [{"type": "text", "text": text, "text_elements": []}], "client_id": "e2e"}}
q.execute("INSERT INTO queued_items VALUES ('q1', ?, ?, 0, 1, 1)", (tid, json.dumps(item)))
q.commit()
`;

/**
 * Where the temp corpus goes. atlas/resolve.py folds /tmp into /private/tmp, as on macOS (the only
 * supported system); on Linux /tmp is a real folder, so the corpus must live elsewhere there.
 */
function tempBase() {
  const tmp = fs.realpathSync(os.tmpdir());
  if (process.platform === "darwin" || !(tmp === "/tmp" || tmp.startsWith("/tmp/"))) return tmp;
  const base = process.env.RUNNER_TEMP || path.join(os.homedir(), ".cache");
  fs.mkdirSync(base, { recursive: true });
  return base;
}

async function freePort() {
  for (;;) {
    const port = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.on("error", reject);
      srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)); });
    });
    if (!RESERVED.has(port)) return port;
  }
}

/**
 * A stand-in agent process: `bash` (the "terminal tab") runs a `sleep` whose argv[0] is the agent
 * name, so `ps` lists it as `/…/codex 3600` / `claude 3600`. Codex's one also holds its rollout open
 * read-only, which is how the server maps a live `codex` to its thread (lsof).
 */
function startAgent(name, holdOpen) {
  const script = holdOpen ? '(exec -a "$1" sleep 3600 < "$2") & echo $!; wait'
    : '(exec -a "$1" sleep 3600) & echo $!; wait';
  const shell = spawn("/bin/bash", ["-c", script, "agent", name, holdOpen || ""],
                      { detached: true, stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    let out = "";
    shell.stdout.on("data", d => {
      out += d;
      const m = out.match(/^(\d+)\n/);
      if (m) resolve({ shell: shell.pid, pid: Number(m[1]) });
    });
    shell.on("error", reject);
    shell.on("exit", code => reject(new Error(`${name} stand-in exited early (${code})`)));
  });
}

/** `ps` start time in UTC, the same text Claude Code writes as procStart. */
function procStart(pid) {
  return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)],
                      { env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).toString().trim();
}

/**
 * A stand-in `codex` for the usage read: speaks the app server's JSON-RPC on stdio like codex 0.160.0
 * and answers `account/rateLimits/read` with a spent 5-hour window. Each method asked is logged, so a
 * spec can check that nothing but the usage read happens. The real codex is never run.
 */
function writeCodexStandIn(root) {
  const bin = path.join(root, "codex-standin");
  const log = path.join(root, "codex-standin.log");
  const resets = Math.round(Date.now() / 1000);
  const result = { rateLimits: { limitId: "codex", primary: { usedPercent: 100, windowDurationMins: 300,
    resetsAt: resets + 2 * 3600 }, secondary: { usedPercent: 68, windowDurationMins: 10080, resetsAt: resets + 6 * 86400 } },
    rateLimitsByLimitId: { codex: null } };
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require("fs");
const path = require("path");
// \`codex delete --force <id>\`: Codex removes the thread's rollouts itself.
if (process.argv[2] === "delete") {
  fs.appendFileSync(${JSON.stringify(log + ".own")}, "delete " + process.argv.slice(3).join(" ") + "\\n");
  const id = process.argv[process.argv.length - 1], home = process.env.CODEX_HOME;
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  for (const f of walk(home)) if (f.endsWith("-" + id + ".jsonl")) fs.rmSync(f);
  process.exit(0);
}
let buf = "";
const out = o => process.stdout.write(JSON.stringify(o) + "\\n");
process.stdin.on("data", d => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const req = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    // Rename goes to its own log: the limits check expects only the handshake and the usage read here.
    if (req.method !== "thread/name/set") fs.appendFileSync(${JSON.stringify(log)}, req.method + "\\n");
    if (req.method === "initialize") out({ id: req.id, result: { userAgent: "standin" } });
    else if (req.method === "account/rateLimits/read") out({ id: req.id, result: ${JSON.stringify(result)} });
    else if (req.method === "thread/name/set") {
      fs.appendFileSync(${JSON.stringify(log + ".own")}, "name " + req.params.threadId + " " + req.params.name + "\\n");
      out({ id: req.id, result: {} });
    }
  }
});
`, { mode: 0o755 });
  return { bin, log };
}

/**
 * The server runs from a temp tree: `atlas` linked from the repo, `web` copied with the built card renderer
 * added, as a release build ships it. The repo's web/ is never written, and the real server code decides
 * whether the nonce'd tags and the static files exist.
 */
function appTree(root) {
  const app = path.join(root, "app");
  fs.mkdirSync(app);
  fs.symlinkSync(path.join(REPO, "atlas"), path.join(app, "atlas"), "dir");
  fs.cpSync(path.join(REPO, "web"), path.join(app, "web"), { recursive: true });
  const renderer = terminalRenderer();
  fs.writeFileSync(path.join(app, "web", "js", "card-terminal-renderer.js"), renderer.js);
  fs.writeFileSync(path.join(app, "web", "js", "card-terminal-renderer.css"), renderer.css);
  return app;
}

async function waitFor(fn, what, timeoutMs = 30000) {
  const until = Date.now() + timeoutMs;
  let last;
  while (Date.now() < until) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (e) { last = e; }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}${last ? ": " + last.message : ""}`);
}

export default async function globalSetup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tempBase(), "atlas-e2e-")));
  const cleanup = [];
  const teardown = async () => {
    for (const fn of cleanup.reverse()) {
      try { await fn(); } catch { /* already gone */ }
    }
    if (!process.env.E2E_KEEP) fs.rmSync(root, { recursive: true, force: true });
  };

  try {
    const now = Date.now();
    const corpus = writeCorpus(root, PYTHON, now);
    const codexStandIn = writeCodexStandIn(root);
    const env = {
      ...process.env,
      ATLAS_OPENCODE_BIN: "",
      ATLAS_OPENCODE_HOME: path.join(root, "opencode-empty"),
      ATLAS_CODEX_BIN: codexStandIn.bin,
      HOME: corpus.home,
      ATLAS_HOME: corpus.atlasHome,
      ATLAS_PROJECTS_ROOT: corpus.projects,
      ATLAS_CLAUDE_SESSIONS: path.join(corpus.claudeDir, "sessions"),
      CLAUDE_CONFIG_DIR: corpus.claudeDir,
      ATLAS_CODEX_HOME: corpus.codexHome,
      CODEX_HOME: corpus.codexHome,
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONPATH: REPO,
    };
    const app = appTree(root);
    // Live sessions: a Claude Code process with its sessions/<pid>.json, a Codex one holding its rollout.
    const claudeProc = await startAgent("claude");
    cleanup.push(() => process.kill(-claudeProc.shell, "SIGKILL"));
    const codexProcess = path.join(root, "codex");
    const codexProc = await startAgent(codexProcess, corpus.files.codexLive);
    cleanup.push(() => process.kill(-codexProc.shell, "SIGKILL"));
    // Its /goal and a message queued through the app server, in the tables codex-cli 0.167 writes.
    execFileSync(PYTHON, ["-c", CODEX_STATE, corpus.codexHome, IDS.codexLive, PHRASES.codexGoal,
                          PHRASES.codexQueued], { stdio: ["ignore", "ignore", "inherit"] });
    fs.writeFileSync(path.join(corpus.claudeDir, "sessions", `${claudeProc.pid}.json`), JSON.stringify({
      pid: claudeProc.pid, sessionId: IDS.claudeLive, cwd: corpus.cwds.demo,
      startedAt: Date.now() - 30 * 60e3, procStart: procStart(claudeProc.pid),
      kind: "interactive", entrypoint: "cli", status: "idle", name: "login retry" }));

    // Index synchronously first: the specs start on a complete catalog.
    execFileSync(PYTHON, ["-m", "atlas.cli", "index"], { cwd: REPO, env, stdio: ["ignore", "ignore", "inherit"] });

    const port = await freePort();
    const log = fs.openSync(path.join(root, "server.log"), "a");
    const server = spawn(PYTHON, ["-c", FIXTURE_SERVER, codexProcess, [claudeProc.shell, codexProc.shell].join(","),
                                  "serve", "--port", String(port)],
                         { cwd: app, env: { ...env, PYTHONPATH: app }, stdio: ["ignore", log, log], detached: true });
    cleanup.push(() => process.kill(-server.pid, "SIGTERM"));
    const base = `http://127.0.0.1:${port}`;
    await waitFor(async () => (await fetch(base + "/health")).ok, "the server");

    // Isolation: the catalog holds exactly the fixture sessions, nothing from the real home.
    const status = await (await fetch(base + "/api/index-status")).json();
    if (status.sessions !== corpus.sessionCount) {
      throw new Error(`expected ${corpus.sessionCount} fixture sessions, the server sees ${status.sessions}`);
    }
    // Both live sessions are found by process before any spec runs.
    await waitFor(async () => {
      const live = await (await fetch(base + "/api/active")).json();
      const ids = live.sessions.map(s => s.session_id);
      return ids.includes(IDS.claudeLive) && ids.includes(IDS.codexLive) && live.count === 2;
    }, "both live sessions in /api/active", 15000);

    // Codex's own usage read runs in the background: warm it, so specs see the live numbers.
    await waitFor(async () => {
      const live = await (await fetch(base + "/api/active?codex_usage=1")).json();
      return live.codex_limits && live.codex_limits.source === "live";
    }, "Codex limits read from the stand-in app server", 15000);

    const state = { base, port, root, corpus, now, ids: IDS, codexProcess, pids: { claude: claudeProc, codex: codexProc },
                    codexStandInLog: codexStandIn.log };
    fs.writeFileSync(path.join(root, "state.json"), JSON.stringify(state));
    process.env.E2E_STATE = path.join(root, "state.json");
  } catch (e) {
    await teardown();
    throw e;
  }
  return teardown;
}
