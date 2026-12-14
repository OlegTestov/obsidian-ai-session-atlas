import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import xterm from "@xterm/xterm";
import { loadSrc } from "./helpers/load-src.mjs";

const load = Module._load;
Module._load = (id, ...args) => id === "obsidian" ? { ItemView: class {}, Notice: class {}, addIcon() {} }
  : id === "electron" ? {} : load(id, ...args);
const { spawnPty } = loadSrc("pty");
const { holdForReclaim, registry } = loadSrc("held");
const { launchPlan, startPty } = loadSrc("term-launch");
const { screenForReload, writeOutput } = loadSrc("term-replay");
Module._load = load;

const size = { cols: 98, rows: 32 };
const enter = "\x1b[?1049h\x1b[?1003;1006;1004;2004h";
const full = "line\r\n".repeat(45000);
const limit = 256 * 1024;
const flush = term => new Promise(resolve => term.write("", resolve));

function fixture(t, legacy, args = "") {
  const state = { instance: "codex-replay", kind: "codex" };
  const plugin = { settings: { agentSettings: { codex: { args } } } };
  globalThis.window = { __sessionAtlasPtys: new Map(), setInterval() {}, clearInterval() {}, clearTimeout() {}, setTimeout() {} };
  t.after(() => { delete globalThis.window; });
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdin = child.stderr = new EventEmitter();
  t.mock.method(childProcess, "spawn", () => child);
  const pty = legacy === undefined ? spawnPty({ file: "/fixture", ...size }) : {
    recent: () => legacy.slice(-limit), onData(fn) { this.sink = fn; }, onExit() {},
  };
  pty.agentHome = "/fixture";
  const emit = text => {
    if (legacy === undefined) child.stdout.emit("data", Buffer.from(text));
    else { legacy += text; pty.sink?.(text); }
  };
  function open(reclaim = false) {
    const term = new xterm.Terminal({ ...size, allowProposedApi: true });
    t.after(() => term.dispose());
    const view = { plugin, state, term };
    if (reclaim) {
      const plan = launchPlan(view, state);
      plan.ttySize = size;
      assert.equal(startPty(view, plan, term), pty);
    } else view.pty = pty;
    pty.onData(text => writeOutput(view, term, text));
    return view;
  }
  const hold = view => holdForReclaim(state.instance, pty, state, screenForReload(view));
  if (legacy !== undefined) registry().set(state.instance, { pty, state, held: true });
  async function reclaim() {
    const view = open(true);
    await flush(view.term);
    return view;
  }
  return { pty, emit, open, hold, reclaim, state, plugin };
}

function checkAlt(term, mouse = "any", encoding = "SGR") {
  assert.equal(term.buffer.active.type, "alternate");
  assert.equal(term.buffer.active.baseY, 0);
  assert.equal(term.buffer.normal.baseY, 0, "redraws leaked into normal scrollback");
  assert.equal(term.modes.mouseTrackingMode, mouse);
  assert.equal(term._core.coreMouseService.activeEncoding, encoding);
  assert.equal(term.modes.bracketedPasteMode, true);
  assert.equal(term.modes.sendFocusMode, true);
}

function codexHome(t, config) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-replay-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  if (config != null) fs.writeFileSync(path.join(home, "config.toml"), config);
  return home;
}

for (const path of ["snapshot", "failed snapshot", "overflow while held", "overflow at unload"]) {
  test(path + " preserves alternate screen and input modes after the switches leave recent()", async t => {
    const { pty, emit, open, hold, reclaim } = fixture(t);
    const first = open();
    emit("NORMAL\x1b[?10");
    emit("49h\x1b[?1003;10");
    emit("06;1004;2004h\x1b[?25l");
    emit(full);
    await flush(first.term);
    checkAlt(first.term);
    assert.equal(pty.recent().length, limit);
    assert.ok(!pty.recent().includes("\x1b"));
    if (path === "failed snapshot") t.mock.method(first.term, "loadAddon", () => { throw Error("failed"); });
    const large = " ".repeat(4 * 1024 * 1024 + 1);
    if (path === "overflow at unload") emit(large);
    hold(first);
    if (path === "overflow while held") emit(large);
    emit("\x1b[HAFTER");
    const { term } = await reclaim();
    checkAlt(term);
    assert.equal(term._core.coreService.isCursorHidden, true);
    assert.equal(term.buffer.active.getLine(0).translateToString(true).slice(0, 5), "AFTER");
    if (path === "snapshot") assert.equal(term.buffer.normal.getLine(0).translateToString(true), "NORMAL");
  });
}

test("snapshot freezes modes at the parser boundary even with an unparsed switch on unload", async t => {
  const { emit, open, hold, reclaim } = fixture(t);
  const first = open();
  emit(enter + "BEFORE\x1b[?10");
  await flush(first.term);
  emit("16h");
  hold(first);
  emit("\x1b[?1002h");
  const { term } = await reclaim();
  checkAlt(term, "drag", "SGR_PIXELS");
  assert.equal(term.buffer.active.getLine(0).translateToString(true), "BEFORE");
});

for (const [alt, mouse, expected] of [[47, 1000, "vt200"], [1047, 1002, "drag"], [1049, 9, "x10"]]) {
  test("raw replay restores DEC " + alt + ", grouped modes and aliases across a cut inside a CSI", async t => {
    const { pty, emit, hold, reclaim } = fixture(t);
    hold({});
    emit("\x1b[?1003;1006h\x1b[?" + alt + ";" + mouse + ";1005;1015;1016;2004;1004h");
    emit("\x1b[?1;6;12;45;66;2026h\x1b[?7;25l\x1b[4;20h");
    emit("\x1b[?10" + "06h" + "a".repeat(limit - 3));
    assert.ok(pty.recent().startsWith("06h"));
    const { term } = await reclaim();
    checkAlt(term, expected);
    assert.equal(term.options.cursorBlink, true);
    assert.equal(term.options.convertEol, true);
    assert.equal(term._core.coreService.isCursorHidden, true);
    for (const key of ["applicationCursorKeys", "applicationKeypad", "origin", "reverseWraparound", "insert", "synchronizedOutput"]) {
      assert.equal(term.modes[key + "Mode"], true, key);
    }
    assert.equal(term.modes.wraparoundMode, false);
  });
}

test("raw playback starts in the modes at the cut, then processes transitions in order", async t => {
  const { emit, hold, reclaim } = fixture(t);
  hold({});
  emit(enter + "\x1b[?25;7l" + full);
  emit("\x1b[?47;1000;1016;1004;2004l\x1b[?7;25h\x1b[HEND");
  const { term } = await reclaim();
  assert.equal(term.buffer.active.type, "normal");
  assert.equal(term.buffer.active.baseY, 0);
  assert.equal(term.buffer.active.getLine(0).translateToString(true), "END");
  assert.equal(term.modes.mouseTrackingMode, "none");
  assert.equal(term._core.coreMouseService.activeEncoding, "DEFAULT");
  assert.equal(term.modes.bracketedPasteMode, false);
  assert.equal(term.modes.sendFocusMode, false);
  assert.equal(term.modes.wraparoundMode, true);
  assert.equal(term._core.coreService.isCursorHidden, false);
});

test("the tracker keeps legacy encodings, ignores unrelated modes and handles grouped resets", () => {
  const { PtyModes } = loadSrc("pty-modes");
  const modes = new PtyModes();
  for (const char of "\x1b[?1006;1005;1015;999;4h\x1b=\x1b[?1047;1003h") modes.update(char);
  assert.equal(modes.restore(true), "\x1b[?1006h\x1b[?1005h\x1b[?1015h");
  assert.equal(modes.restore(), modes.restore(true) + "\x1b[?66h\x1b[?1047h\x1b[?1003h");
  modes.update("\x1b>\x1b[?47;1000;1016;1005;1015l");
  modes.update("\x1b[?" + "0;".repeat(32) + "1049h");
  assert.equal(modes.restore(), "");
});

test("snapshot supplements the serializer at the parsed write, before any pending text", async t => {
  const { emit, open } = fixture(t);
  const first = open();
  const queue = [];
  const write = first.term.write.bind(first.term);
  t.mock.method(first.term, "write", (text, done) => queue.push({ text, done }));
  emit(enter + "\x1b[?12;2026h\x1b[?25l");
  emit("\x1b[?1016h");
  await new Promise(resolve => write(queue[0].text, () => { queue[0].done(); resolve(); }));
  const screen = screenForReload(first);
  assert.ok(screen.text.startsWith("\x1b[?1006h\x1b[?12h\x1b[?2026h\x1b[?25l"));
  assert.equal(screen.unparsed, "\x1b[?1016h");
});

test("resets and output while detached keep changing the modes beyond the overflow cap", async t => {
  const { emit, hold, reclaim } = fixture(t);
  hold({});
  emit(enter + "\x1b[?25l\x1bc" + full);
  const next = await reclaim();
  assert.equal(next.term.buffer.active.type, "normal");
  assert.equal(next.term.modes.mouseTrackingMode, "none");
  hold(next);
  emit("a".repeat(4 * 1024 * 1024 + 1));
  emit(enter + "\x1b[?1h\x1b[!p" + full);
  const { term } = await reclaim();
  assert.equal(term.buffer.active.type, "alternate");
  assert.equal(term.modes.applicationCursorKeysMode, false);
  assert.equal(term.modes.bracketedPasteMode, false);
  assert.equal(term.modes.mouseTrackingMode, "any");
  assert.equal(term._core.coreMouseService.activeEncoding, "SGR");
});

test("2.24.0 truncated Codex tail uses the pinned profile and tracks later output across reloads", async t => {
  const { emit, hold, reclaim, pty, plugin } = fixture(t, full);
  pty.agentHome = codexHome(t, "[tui] # terminal\nalternate_screen = 'always' # full screen\n");
  plugin.settings.agentSettings.codex.home = codexHome(t, '[tui]\nalternate_screen = "never"');
  const reads = t.mock.method(fs, "readFileSync");
  const first = await reclaim();
  checkAlt(first.term);
  hold(first);
  const second = await reclaim();
  checkAlt(second.term);
  emit("\x1b[?1016h");
  await flush(second.term);
  hold(second);
  const next = await reclaim();
  checkAlt(next.term, "any", "SGR_PIXELS");
  hold(next);
  emit(" ".repeat(4 * 1024 * 1024 + 1));
  emit("\x1b[?1002h" + full);
  checkAlt((await reclaim()).term, "drag", "SGR_PIXELS");
  assert.deepEqual(reads.mock.calls.map(call => call.arguments[0]), [path.join(pty.agentHome, "config.toml")]);
});

test("2.24.0 OpenCode TUI restores the modes observed at startup after the tail fills", async t => {
  const { state, reclaim } = fixture(t, full);
  state.kind = "opencode";
  checkAlt((await reclaim()).term);
});

test("2.24.0 OpenCode keeps a retained switch and its explicit mouse protocol", async t => {
  const { state, reclaim } = fixture(t, full + "\x1b[?1049h\x1b[?1002h");
  state.kind = "opencode";
  const { term } = await reclaim();
  assert.equal(term.buffer.active.type, "alternate");
  assert.ok(term.buffer.normal.baseY > 0);
  assert.equal(term.modes.mouseTrackingMode, "drag");
  assert.equal(term.modes.sendFocusMode, false);
});

test("2.24.0 other agents inherit only modes actually present in their raw tail", async t => {
  const { state, reclaim } = fixture(t, full + "\x1b[?1002h");
  state.kind = "shell";
  const { term } = await reclaim();
  assert.equal(term.buffer.active.type, "normal");
  assert.equal(term.modes.mouseTrackingMode, "drag");
  assert.equal(term._core.coreMouseService.activeEncoding, "DEFAULT");
  assert.equal(term.modes.bracketedPasteMode, false);
});

test("2.24.0 surviving switches win, including a complete exit from alternate mode", async t => {
  const { reclaim } = fixture(t, full + "\x1b[?1049;1003;1006;2004;1004l");
  const { term } = await reclaim();
  assert.equal(term.buffer.active.type, "normal");
  assert.equal(term.buffer.normal.baseY, 0);
  assert.equal(term.modes.mouseTrackingMode, "none");
  assert.equal(term._core.coreMouseService.activeEncoding, "DEFAULT");
  assert.equal(term.modes.bracketedPasteMode, false);
});

test("2.24.0 keeps normal history before a surviving Codex startup in a full tail", async t => {
  const { reclaim, pty } = fixture(t, full + "\x1b[?1049;1000hHELLO");
  pty.agentHome = codexHome(t, '[tui]\nalternate_screen = "never"');
  const { term } = await reclaim();
  assert.ok(term.buffer.normal.baseY > 0);
  assert.equal(term.buffer.active.type, "alternate");
  assert.equal(term.modes.mouseTrackingMode, "vt200");
  assert.equal(term._core.coreMouseService.activeEncoding, "DEFAULT");
});

test("a retained Codex exit overrides always without leaving guessed input modes on", async t => {
  const { reclaim, pty } = fixture(t, full + "\x1b[?1049l");
  pty.agentHome = codexHome(t, '[tui]\nalternate_screen = "always"');
  const { term } = await reclaim();
  assert.equal(term.buffer.active.type, "normal");
  assert.equal(term.buffer.normal.baseY, 0);
  assert.equal(term.modes.mouseTrackingMode, "none");
  assert.equal(term.modes.sendFocusMode, false);
  assert.equal(term.modes.bracketedPasteMode, false);
});

test("a Codex tab without a pinned home uses CODEX_HOME from the login shell", async t => {
  const { reclaim, pty, plugin } = fixture(t, full);
  delete pty.agentHome;
  plugin.shellInfo = { CODEX_HOME: codexHome(t, 'tui.alternate_screen = "always"'),
    ATLAS_CODEX_HOME: codexHome(t, 'tui.alternate_screen = "never"') };
  checkAlt((await reclaim()).term);
});

test("unrelated config overrides still allow the pinned Codex profile", async t => {
  const { reclaim, pty } = fixture(t, full, "-c tui_theme=light --config model=fixture");
  pty.agentHome = codexHome(t, always);
  checkAlt((await reclaim()).term);
});

const always = '[tui]\nalternate_screen = "always"';
for (const [name, raw, args, config] of [
  ["short output", "hi", "", always], ["explicit inline", full, "--no-alt-screen", always],
  ["inline config override", full, '-c tui.alternate_screen="never"', always],
  ["whole tui table override", full, `-c 'tui={alternate_screen="never"}'`, always],
  ["other tui key override", full, "--config=tui.notifications=false", always],
  ["multiline tui value", full, `--config='tui.status_line=[\n"model-name"]'`, always],
  ["explicit launch always", full, '-c tui.alternate_screen="always"'],
  ["multiple tui overrides", full, "--config 'tui = {}' -c=tui.alternate_screen=always", always],
  ["quoted tui key", full, `-c'"tui" . notifications = false'`, always],
  ["inline profile", full, "", '[tui]\nalternate_screen = "never"'],
  ["opt-out after nested values", full, "", `[tui]
items = [
  ["[", '{'], # [
]
alternate_screen = "never"`],
  ["multiline string in array", full, "", '[tui]\nitems = [\n  """text\nmore"""\n]'],
  ["dotted never", full, "", "tui . alternate_screen = 'never' # inline"],
  ["duplicate setting", full, "", always + "\nalternate_screen = 'auto'"],
  ["unknown value", full, "", "tui.alternate_screen = 'sometimes'"],
  ["unquoted value", full, "", "tui.alternate_screen = auto"],
  ["trailing data", full, "", "tui.alternate_screen = 'auto' bad"],
  ["malformed dotted key", full, "", 'tui.alternate_screen "never"'],
  ["repeated table", full, "", '[tui]\n[tui]'],
  ["inline conflict", full, "", 'tui = {alternate_screen="never"}\n[tui]\nalternate_screen="always"'],
  ["quoted dotted key", full, "", '"tui"."alternate_screen"="never"'],
  ["quoted table", full, "", '["tui"]\nalternate_screen="never"'],
  ["quoted key", full, "", '[tui]\n"alternate_screen"="never"'],
  ["escaped key", full, "", '[tui]\n"alternate\\u005fscreen" = "never"'],
  ["quoted sibling key", full, "", always + "\n'notifications' = true"],
  ["quoted nested key", full, "", '[tui]\nother."mode" = "auto"'],
  ["quoted dotted leaf", full, "", 'tui . "alternate\\u005fscreen" = "never"'],
  ["escaped dotted root", full, "", '"t\\u0075i".alternate_screen = "never"'],
  ["escaped table", full, "", '["t\\u0075i"]\nalternate_screen = "never"'],
  ["array of tui tables", full, "", '[[ tui ]] # ambiguous\nalternate_screen = "never"'],
  ["escaped launch table", full, '-c \'"t\\u0075i".alternate_screen="never"\'', always],
  ["inline table", full, "", 'tui = {alternate_screen="never"}'],
  ["malformed table", full, "", '[tui\nalternate_screen="never"'],
  ["unterminated args", full, "--profile 'broken"],
  ["shell operator", full, "&& other"],
  ["missing override", full, "--config"],
  ["long option", full, "--config tui.theme=demo"],
  ["short attached override", full, "-qctui.theme=demo"],
  ["oversized config", full, "", "#".repeat(1024 * 1024 + 1)],
  ["multiline string", full, "", 'instructions = """\n[tui]\nalternate_screen = "always"\n"""'],
  ["multiline literal at root", full, "", "instructions = '''\ntext\n'''"],
]) {
  test("2.24.0 Codex leaves " + name + " in the normal buffer", async t => {
    const { reclaim, pty } = fixture(t, raw, args);
    pty.agentHome = codexHome(t, config);
    const { term } = await reclaim();
    assert.equal(term.buffer.active.type, "normal");
    if (raw === full) assert.ok(term.buffer.normal.baseY > 0);
    assert.equal(term.modes.mouseTrackingMode, "none");
    assert.equal(term._core.coreMouseService.activeEncoding, "DEFAULT");
  });
}

for (const [name, config] of [
  ["missing config"], ["empty config", ""], ["unrelated options", 'model="test"\n[tui]\nnotifications = true'],
  ["auto", '[tui]\nalternate_screen = "auto"'], ["dotted auto", "tui.alternate_screen = 'auto' # default"],
  ["unrelated group", '[projects.demo.tui]\nalternate_screen = "never"'],
  ["unrelated quoted project", '[projects."/demo"]\ntrust_level = "trusted"'],
  ["quoted value and comment", '[tui]\ntheme = "dark" # "quoted"'],
  ["multiline status values", '[tui]\nstatus_line = [\n  "model-name",\n  "context-remaining"\n]'],
  ["grouped status values", `${always}
status_line = [
  "model-name", "context-remaining"
]`],
  ["nested arrays", `[tui]
items = [
  [
    "a", "b"
  ],
  ["c", "d"],
]
alternate_screen = "always"`],
  ["multiline inline table", String.raw`[tui]
options = {
  label = "escaped \" } #", # }
  "alternate_screen" = "never"
}
alternate_screen = "always"`],
  ["commented setting", '[tui]\n# alternate_screen = "never"'],
]) test("2.24.0 restores Codex mouse and alternate screen for " + name, async t => {
  const { pty, reclaim } = fixture(t, full);
  pty.agentHome = codexHome(t, config);
  checkAlt((await reclaim()).term);
});

for (const issue of ["relative home", "directory", "read error"]) test("Codex skips " + issue, async t => {
  const { pty, reclaim } = fixture(t, full);
  pty.agentHome = issue === "relative home" ? "relative" : codexHome(t);
  const file = path.join(pty.agentHome, "config.toml");
  if (issue === "directory") fs.mkdirSync(file);
  if (issue === "read error") {
    fs.writeFileSync(file, "");
    t.mock.method(fs, "readFileSync", () => { throw Object.assign(new Error(), { code: "EACCES" }); });
  }
  assert.equal((await reclaim()).term.buffer.active.type, "normal");
});

test("an unknown Codex home or non-regular file is never probed for content", t => {
  const { legacyModes } = loadSrc("agent-registry").getAgentAdapter("codex");
  const stat = t.mock.method(fs, "statSync", () => ({ isFile: () => false, size: 0 }));
  const read = t.mock.method(fs, "readFileSync", () => "");
  for (const home of [undefined, "", "relative"]) assert.equal(legacyModes({}, home), "");
  assert.equal(stat.mock.callCount(), 0);
  assert.equal(legacyModes({}, "/fixture"), "");
  assert.equal(read.mock.callCount(), 0);
});
