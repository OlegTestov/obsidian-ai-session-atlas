// Status line in ~/.claude/settings.json: ours is added and removed, a foreign one is left alone.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { loadSrc, ROOT } from "./helpers/load-src.mjs";

const { BACKUP_SUFFIX, integrationState, planIntegration, applyIntegration } = loadSrc("integrations");
const S = loadSrc("statusline");
const { autoLimits } = loadSrc("auto-limits");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-statusline-"));
// A space in the path, as in "Application Support": the command must survive it.
const runtime = path.join(tmp, "Application Support", "session-atlas", "runtime");
fs.mkdirSync(path.join(runtime, "atlas"), { recursive: true });
fs.copyFileSync(path.join(ROOT, "atlas", "statusline.py"), path.join(runtime, "atlas", "statusline.py"));
const claudeDir = path.join(tmp, "claude");
const file = path.join(claudeDir, "settings.json");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function makePlugin() {
  const p = { shellInfo: {CLAUDE_CONFIG_DIR: claudeDir}, runtimeDir: () => runtime, embeddedPayload: () => null,
              findPython: async () => ({ path: "/usr/bin/python3", version: "3.9" }) };
  p.settings = {};
  p.statusLineState = () => integrationState(p, S.statusLine);
  p.setStatusLine = async on => {
    try {
      await applyIntegration(p, S.statusLine, await planIntegration(p, S.statusLine, on));
      return {ok:true};
    } catch (error) { return {ok:false,reason:error.message}; }
  };
  return p;
}
const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
const p = makePlugin();
let cfg = null;

describe("status line in Claude Code settings", () => {
  it("no file: off", () => {
    assert.equal(p.statusLineState().state, "off");
  });

  it("turning on: our line, other keys intact", async () => {
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ model: "opus", hooks: { Stop: [] } }));
    const r = await p.setStatusLine(true);
    cfg = read();
    assert.ok(r.ok);
    assert.equal(p.statusLineState().state, "ours");
    assert.equal(cfg.model, "opus");
    assert.ok(cfg.hooks);
    assert.equal(cfg.statusLine.type, "command");
  });

  it("keeps a copy of the original file alongside", () => {
    const backup = JSON.parse(fs.readFileSync(file + BACKUP_SUFFIX, "utf8"));
    assert.equal(backup.model, "opus");
    assert.ok(!("statusLine" in backup));
  });

  it("the command runs through sh and survives a space in the path", () => {
    const home = path.join(tmp, "atlas-home");
    const out = childProcess.spawnSync("/bin/sh", ["-c", cfg.statusLine.command], {
      input: JSON.stringify({ model: { display_name: "Opus" },
                              rate_limits: { seven_day: { used_percentage: 12, resets_at: 1790548575 } } }),
      env: Object.assign({}, process.env, { ATLAS_HOME: home }), encoding: "utf8" });
    assert.equal(out.status, 0, out.stdout + out.stderr);
    assert.ok(out.stdout.startsWith("Opus · week 12%"), out.stdout);
    assert.ok(fs.existsSync(path.join(home, "rate-limits.json")));
  });

  it("turning off: no line, the rest intact", async () => {
    const r = await p.setStatusLine(false);
    assert.ok(r.ok);
    assert.ok(!("statusLine" in read()));
    assert.equal(read().model, "opus");
  });

  it("a foreign line is left alone", async () => {
    fs.writeFileSync(file, JSON.stringify({ statusLine: { type: "command", command: "~/bin/my-line.sh" } }));
    const r = await p.setStatusLine(true);
    assert.equal(r.ok, false);
    assert.equal(r.reason, "foreign");
    assert.equal(read().statusLine.command, "~/bin/my-line.sh");
  });

  it("turning off does not remove a foreign line either", async () => {
    const r = await p.setStatusLine(false);
    assert.equal(r.ok, false);
    assert.equal(read().statusLine.command, "~/bin/my-line.sh");
  });

  it("a broken file is left alone", async () => {
    fs.writeFileSync(file, "{ not json");
    const r = await p.setStatusLine(true);
    assert.equal(r.ok, false);
    assert.equal(r.reason, "broken");
    assert.equal(fs.readFileSync(file, "utf8"), "{ not json");
  });

  it("a line run from the repository is ours too", () => {
    assert.ok(S.isOurStatusLine("python3.11 ~/Code/session-atlas/tools/statusline.py"));
    assert.ok(S.isOurStatusLine("python3 '/fixture/session-atlas-dev/runtime/atlas/statusline.py'"));
    assert.ok(S.isOurStatusLine("python3 '/fixture/session-atlas.worktrees/new-build/tools/statusline.py'"));
    assert.ok(!S.isOurStatusLine("python3 ~/statusline.py"));
  });
});

describe("limits on by default", () => {
  const start = (settings = {}, claude = true) => {
    const plugin = makePlugin();
    plugin.settings = { agentsFound: { claude }, ...settings };
    plugin.saves = 0;
    plugin.saveData = async () => { plugin.saves++; };
    return plugin;
  };
  const reset = text => {
    fs.rmSync(claudeDir, { recursive: true, force: true });
    if (text !== undefined) { fs.mkdirSync(claudeDir, { recursive: true }); fs.writeFileSync(file, text); }
  };

  it("adds our line once where there is none, with a copy of the file", async () => {
    reset('{"model":"opus"}');
    const plugin = start();
    assert.equal(await autoLimits(plugin), fs.realpathSync(file));
    assert.ok(S.isOurStatusLine(read().statusLine.command));
    assert.equal(read().model, "opus");
    assert.equal(fs.readFileSync(file + BACKUP_SUFFIX, "utf8"), '{"model":"opus"}');
    assert.equal(plugin.settings.limitsOnByDefault, true);
    assert.equal(plugin.settings.integrations["claude-status-line"].length, 1);     // Remove in the settings finds it
    assert.equal(await autoLimits(plugin), null);
  });

  it("creates the file for a fresh Claude Code", async () => {
    reset();
    assert.ok(await autoLimits(start()));
    assert.ok(S.isOurStatusLine(read().statusLine.command));
  });

  it("a removed line stays removed, also in another vault", async () => {
    reset();
    const plugin = start();
    await autoLimits(plugin);
    assert.ok((await plugin.setStatusLine(false)).ok);
    for (const next of [plugin, start()]) assert.equal(await autoLimits(next), null);
    assert.ok(!("statusLine" in read()));
  });

  it("someone else's line, and a file we cannot keep exactly, are left alone for good", async () => {
    for (const text of ['{"statusLine":{"type":"command","command":"~/mine.sh"}}', '{"a":1,"a":2}']) {
      reset(text);
      const plugin = start();
      assert.equal(await autoLimits(plugin), null);
      assert.equal(fs.readFileSync(file, "utf8"), text);
      assert.equal(plugin.settings.limitsOnByDefault, true);
    }
  });

  it("without Claude Code or with a broken file it waits for a later start", async () => {
    reset();
    const absent = start({}, false);
    assert.equal(await autoLimits(absent), null);
    assert.equal(fs.existsSync(file), false);
    reset("{ not json");
    const broken = start();
    assert.equal(await autoLimits(broken), null);
    assert.equal(fs.readFileSync(file, "utf8"), "{ not json");
    for (const plugin of [absent, broken]) assert.equal(plugin.settings.limitsOnByDefault, undefined);
  });
});
