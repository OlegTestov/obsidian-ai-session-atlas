import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import vm from "node:vm";
import { build } from "../../esbuild.config.mjs";
import { assertPromptDelivery, catalogBuildMatches, observeStaleLaunch } from "../../tools/live/upgrade-checks.mjs";
import { observeFocusedSettingsClose, openCatalogFromSettings } from "../../tools/live/settings-layout.mjs";
import { ROOT } from "./helpers/load-src.mjs";
import { freePort, loadBundledPlugin } from "./helpers/runtime-suite.mjs";

test("the upgrade drill rejects a second submission or a second paste without Enter", () => {
  const pid = 123, prompt = "Upgrade fixture first prompt";
  const submission = { pid, prompt };
  const full = { pid, hex: Buffer.from(prompt + "\r").toString("hex") };
  const paste = { pid, hex: Buffer.from(prompt).toString("hex") };
  assert.doesNotThrow(() => assertPromptDelivery([submission], [full], pid, prompt));
  assert.throws(() => assertPromptDelivery([submission, submission], [full, full], pid, prompt));
  assert.throws(() => assertPromptDelivery([submission], [full, paste], pid, prompt));
});

let builds;
let fixtureRoot;
after(() => {
  if (fixtureRoot) fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

function buildUpgradeFixture() {
  return builds ??= loadUpgradeFixture();
}

async function loadUpgradeFixture() {
  const tmp = fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-release-upgrade-"));
  const release = path.join(tmp, "release");
  fs.mkdirSync(release);
  for (const archive of ["catalog-2.23.3.zip", "plugin-2.23.3.zip"]) {
    execFileSync("unzip", ["-q", path.join(ROOT, "tests", "fixtures", "legacy-writers", archive), "-d", release]);
  }
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(release, "node_modules"), "dir");
  const oldOut = path.join(tmp, "old");
  execFileSync(process.execPath, ["esbuild.config.mjs", "--outdir", oldOut], { cwd: release });
  const newOut = await build(path.join(tmp, "new"));
  const Old = loadBundledPlugin(path.join(oldOut, "main.js"));
  const New = loadBundledPlugin(path.join(newOut, "main.js"));
  const manifestVersion = dir => JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"))).version;
  assert.equal(manifestVersion(oldOut), "2.23.3");
  return { tmp, release, Old, New, candidateVersion: manifestVersion(newOut) };
}

test("the upgrade drill recognizes the candidate catalog by its real payload build", async () => {
  const { tmp, Old, New, candidateVersion } = await buildUpgradeFixture();
  const readHealth = (Plugin, name) => {
    const plugin = Object.assign(new Plugin(), { dataDirOverride: path.join(tmp, name) });
    const payload = plugin.embeddedPayload();
    const runtime = plugin.extractRuntime(payload);
    const health = execFileSync("/usr/bin/python3", ["-B", "-c", [
      "import json",
      "from atlas.server import Handler",
      "handler = Handler.__new__(Handler)",
      "handler.path = '/health'",
      "handler.headers = {'Host': '127.0.0.1:8787'}",
      "handler._json = lambda status, body: print(json.dumps(body))",
      "handler.do_GET()",
    ].join("\n")], { cwd: runtime, env: { HOME: tmp, PATH: "/usr/bin:/bin", ATLAS_HOME: runtime }, encoding: "utf8" });
    return { health: JSON.parse(health), payloadVersion: payload.version };
  };
  const old = readHealth(Old, "old-health");
  const candidate = readHealth(New, "new-health");
  assert.equal(old.health.version, old.payloadVersion);
  const expected = { manifestVersion: candidateVersion, payloadVersion: candidate.payloadVersion };
  assert.equal(catalogBuildMatches(old.health, expected), false);
  assert.equal(catalogBuildMatches(candidate.health, expected), true);
});

test("Enter may close the settings pop-out before Playwright acknowledges it", async () => {
  const closed = new Error("locator.press: Target page, context or browser has been closed");
  let pressed = false, checked = false;
  const page = {
    frames: () => pressed ? [{ url: () => "http://127.0.0.1:1234/" }] : [],
    evaluate: async () => { checked = true; return true; },
    isClosed: () => false,
  };
  const button = {
    page: () => ({ isClosed: () => pressed }),
    press: async key => { assert.equal(key, "Enter"); pressed = true; throw closed; },
  };
  await openCatalogFromSettings({ page }, button, 1234);
  assert.ok(checked);
  pressed = false;
  await assert.rejects(openCatalogFromSettings({ page }, { ...button, page: () => page }, 1234), closed);
  pressed = false;
  await assert.rejects(openCatalogFromSettings({ page }, {
    ...button, press: async () => { pressed = true; throw new Error("timeout"); },
  }, 1234), /timeout/);
});

test("the settings drill checks focus in the Settings document at native close", () => {
  const field = { tagName: "INPUT", value: "--verbose" };
  const outside = { ...field };
  const doc = { activeElement: field };
  const button = new EventTarget();
  const settings = { doc, modalEl: { querySelector: () => button },
    getCurrentPageEl: () => ({ contains: node => node === field }) };
  const window = { app: { setting: settings }, document: { activeElement: { tagName: "BODY" } } };
  for (const [active, expected, focused] of [
    [field, "--verbose", true],
    [field, "--different", false],
    [outside, "--verbose", false],
  ]) {
    doc.activeElement = active;
    const probe = vm.runInNewContext(`(${observeFocusedSettingsClose})({ expected })`, { window, expected });
    const mouseDown = () => new Event("mousedown", { cancelable: true });
    assert.equal(button.dispatchEvent(mouseDown()), false);
    button.dispatchEvent(new Event("click"));
    assert.equal(probe.focusedEdit, focused);
    probe.restore();
    assert.equal(button.dispatchEvent(mouseDown()), true);
  }
});

test("the upgrade drill keeps the reload Notice from the stale dispatch even after it disappears", async () => {
  const retained = { contentWindow: {} };
  const frame = {}, view = { frame };
  const message = "Atlas was updated — reload";
  const records = [];
  let visible = false;
  let shouldDispatch = false;
  const handle = function (event) {
    if (event.source !== view.frame.contentWindow) return;
    if (shouldDispatch) {
      this.handleCatalogLaunch();
      return;
    }
    visible = true;
    records.push({ addedNodes: [{ matches: cls => cls === ".notice-message", textContent: message }] });
    visible = false;
  };
  const launch = () => assert.fail("stale launch reached the dispatcher");
  const p = { openAtlas() {}, app: { workspace: { getLeavesOfType: () => [{ view }] } },
    t: () => message, handleMessage: handle, handleCatalogLaunch: launch };
  const window = { app: { plugins: { plugins: { "session-atlas": p } } } };
  const document = { querySelector: () => retained };
  const MutationObserver = class { observe() {} disconnect() {} takeRecords() { return records.splice(0); } };
  await vm.runInNewContext(`(${observeStaleLaunch})()`, { window, document, MutationObserver });
  p.handleMessage({ source: retained.contentWindow, data: { type: "list-tabs" } });
  assert.equal(window.__staleLaunch, null);
  p.handleMessage({ source: retained.contentWindow, data: { type: "new-session" } });
  assert.equal(visible, false);
  assert.deepEqual([...window.__staleLaunch.notices], [message]);
  assert.equal(window.__staleLaunch.dispatched, 0);
  assert.equal(view.frame, frame);
  assert.equal(p.handleMessage, handle);
  assert.equal(p.handleCatalogLaunch, launch);

  shouldDispatch = true;
  await vm.runInNewContext(`(${observeStaleLaunch})()`, { window, document, MutationObserver });
  p.handleMessage({ source: retained.contentWindow, data: { type: "new-session" } });
  assert.equal(window.__staleLaunch.dispatched, 1);
});

test("default Claude and Codex launcher and stop child profiles match 2.23.3", async t => {
  const { tmp, release, Old, New } = await buildUpgradeFixture();
  const home = path.join(tmp, "stub-home");
  fs.mkdirSync(home);
  const profileKeys = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME"];
  const projectEnv = env => Object.fromEntries(profileKeys.filter(key => Object.hasOwn(env, key)).map(key => [key, env[key]]));
  const env = { HOME: home, PATH: home + ":/usr/bin:/bin:/usr/sbin:/sbin", OBS_AGENT_TERMINAL_NO_SHELL: "1",
    ATLAS_CODEX_BIN: path.join(home, "codex"), ATLAS_CLAUDE_BIN: path.join(home, "claude") };
  const log = path.join(home, "native-env");
  for (const kind of ["claude", "codex"]) fs.writeFileSync(path.join(home, kind), `#!/bin/sh\n/usr/bin/env > "${log}"\n`, { mode: 0o700 });
  for (const kind of ["claude", "codex"]) {
    const snapshots = [release, ROOT].map((dir, index) => {
      execFileSync("/bin/zsh", ["-f", path.join(dir, "obsidian-plugin/scripts/agent-resume-terminal.zsh"),
        kind, kind + "-fixture", "new", ""], { cwd: home, env: {
        ...env, OBS_AGENT_TERMINAL_STATE_DIR: path.join(home, "state-" + index),
      }, timeout: 5000 });
      return projectEnv(Object.fromEntries(fs.readFileSync(log, "utf8").trimEnd().split("\n")
        .map(row => [row.slice(0, row.indexOf("=")), row.slice(row.indexOf("=") + 1)])));
    });
    assert.deepEqual(snapshots, [{}, {}], kind);
  }
  const stopped = [];
  t.mock.method(childProcess, "execFile", (_file, _args, options, callback) => {
    stopped.push(projectEnv(options.env));
    callback(null);
  });
  for (const Plugin of [Old, New]) {
    const plugin = Object.assign(new Plugin(), { settings: {}, dataDirOverride: home,
      shellProbe: async () => ({ claude: path.join(home, "claude"), PATH: env.PATH }) });
    assert.deepEqual(await plugin.stopBackgroundJob("ab12cd34"), { ok: true });
  }
  assert.deepEqual(stopped, [projectEnv(process.env), projectEnv(process.env)]);
});

test("the released 2.23.3 catalog is replaced by the candidate on the same port", async t => {
  let port;
  try { port = await freePort(); }
  catch (error) {
    if (error.code === "EPERM") return t.skip("loopback bind is unavailable under the sandbox");
    throw error;
  }
  const { tmp, Old, New, candidateVersion } = await buildUpgradeFixture();

  for (const unload of [true, false]) {
    const dataDirOverride = path.join(tmp, String(unload));
    const app = { vault: { adapter: { getBasePath: () => tmp }, getName: () => "Upgrade fixture" } };
    const options = { settings: { language: "en" }, atlasPort: () => port, dataDirOverride, app,
      shellProbe: async () => ({}), findPython: async () => ({ path: "/usr/bin/python3" }),
      serverEnvExtra: { HOME: tmp, ATLAS_CODEX_BIN: "", ATLAS_OPENCODE_BIN: "" } };
    const old = Object.assign(new Old(), options);
    const candidate = Object.assign(new New(), options);
    try {
      assert.equal(await old.ensureServer(), true, old.serverProblem);
      const previous = old.serverProcess;
      const oldHealth = await old.healthInfo();
      assert.equal(oldHealth.version, old.embeddedPayload().version);
      assert.notEqual(oldHealth.version, "2.23.3");
      assert.equal(fs.existsSync(path.join(dataDirOverride, "csrf.token")), false);
      candidate.settings = { ...candidate.settings, wakeOnMail: true, agentMailRoot: path.join(tmp, "mail") };
      await candidate.writeMailArgs();
      if (unload) old.onunload();
      assert.equal(await candidate.ensureServer(), true, `${unload ? "owned during unload" : "stale server"}: ${candidate.serverProblem}`);
      assert.ok(candidate.serverProcess?.pid);
      assert.notEqual(candidate.serverProcess.pid, previous.pid);
      const info = await candidate.healthInfo();
      assert.notEqual(info.version, oldHealth.version);
      assert.equal(catalogBuildMatches(info, { manifestVersion: candidateVersion,
        payloadVersion: candidate.embeddedPayload().version }), true);
    } finally {
      await candidate.stopServer();
      old.stopServer();
    }
    if (unload) port = await freePort();
  }
});
