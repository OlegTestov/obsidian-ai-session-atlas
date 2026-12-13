import assert from "node:assert/strict";
import childProcess from "node:child_process";
import test from "node:test";
import { loadSrc } from "./helpers/load-src.mjs";
import { fixture, size, state, status, Terminal } from "./helpers/held-replay.mjs";

const { holdForReclaim, registry } = loadSrc("held");
const { launchPlan, startPty } = loadSrc("term-launch");
const noop = () => {};

test("reattach parses the screen and held output at the recorded size without resizing the PTY", async t => {
  const { pty, resizes, hold } = fixture(t);
  hold();
  pty.emit("WHILE-HELD");
  const term = new Terminal();
  const view = { plugin: {}, state };
  assert.equal(startPty(view, launchPlan(view, state), term), pty);
  await term.flush();
  assert.deepEqual(term.parsed, [["SNAPSHOTWHILE-HELD", 158, 56]]);
  assert.deepEqual(resizes, []);
  term.dispose();
});

test("CSS and observer callbacks cannot fit a held tab until its replay is parsed", async t => {
  const { hold, pty, box, attach, style, resize, resizes } = fixture(t);
  hold();
  pty.tty = t.mock.fn();
  box.size = { cols: 130, rows: 42 };
  const { term } = await attach();
  assert.equal(pty.tty.mock.callCount(), 0);
  pty.emit(status);
  resize();
  style();
  resize();
  assert.deepEqual(box.fits, []);
  assert.deepEqual(resizes, []);
  await term.flush();
  assert.deepEqual(term.parsed, [["SNAPSHOT", 158, 56], [status, 158, 56]]);
  assert.deepEqual(resizes, [[130, 42]]);
});

test("2.24.0 unload has only a raw tail and a tty, even with a nonzero unstyled box", async t => {
  const { legacy, box, pty, attach, style, resize, resizes } = fixture(t);
  legacy();
  pty.tty = async () => ({ tty: "/dev/ttys012" });
  const stty = t.mock.method(childProcess, "execFile", (file, args, options, done) => {
    pty.emit("-DURING-PROBE");
    done(null, "56 158\n");
  });
  const { term } = await attach();
  await term.flush();
  assert.deepEqual(term.parsed, [[status + "-DURING-PROBE", 158, 56]]);
  assert.deepEqual(stty.mock.calls.map(call => call.arguments.slice(0, 2)), [["/bin/stty", ["-f", "/dev/ttys012", "size"]]]);
  resize();
  assert.deepEqual(box.fits, []);
  style();
  assert.deepEqual(box.fits, [[158, 56]]);
  assert.deepEqual(resizes, []);
});

test("unload carries scrollback, a split escape and queued writes across two rapid reloads exactly once", async t => {
  const { pty, hold, attach, plugin, resizes } = fixture(t);
  hold();
  const first = await attach();
  pty.emit("\r\n" + "history\r\n".repeat(90) + "\x1b[5");
  await first.term.flush();
  const base = first.term.buffer.active.baseY;
  assert.ok(base > 0);
  pty.emit("2;1HQUEUED");
  pty.emit("-TWO");
  plugin._loaded = false;
  await first.onClose();
  pty.emit("-HELD");
  const second = await attach();
  pty.emit("-LIVE");
  plugin._loaded = false;
  await second.onClose(); // first replay still queued
  pty.emit("-HELD-AGAIN");
  const third = await attach();
  pty.emit("-END");
  await third.term.flush();
  const buffer = third.term.buffer.active;
  assert.equal(buffer.baseY, base);
  assert.equal(buffer.getLine(0).translateToString(true), "SNAPSHOT");
  assert.equal(buffer.getLine(base + 51).translateToString(true), "QUEUED-TWO-HELD-LIVE-HELD-AGAIN-END");
  assert.deepEqual(resizes, []);
});

test("a styled background tab replays while hidden, then follows its card and finally its visible box", async t => {
  const { hold, box, attach, resize, resizes } = fixture(t);
  hold();
  box.styled = true;
  box.clientWidth = 0;
  const tab = await attach();
  tab.fitMirror(60, 14);
  resize();
  await tab.term.flush();
  assert.deepEqual(tab.term.parsed, [["SNAPSHOT", 158, 56]]);
  assert.deepEqual(box.fits, []);
  assert.deepEqual(resizes, []);
  tab.fitMirror(60, 14);
  box.clientWidth = 1156;
  resize();
  tab.fitMirror(40, 10);
  assert.deepEqual(resizes, [[60, 14], [158, 56]]);
});

test("a styled front tab skips even a valid fit until replay, and a closed tab cannot fit later", async t => {
  const { hold, box, attach, plugin, resizes } = fixture(t);
  hold();
  box.styled = true;
  box.size = { cols: 120, rows: 35 };
  const tab = await attach();
  assert.deepEqual(box.fits, []);
  const lateResize = box.notify;
  plugin._loaded = false;
  await tab.onClose();
  lateResize();
  tab.term.queue[0].done();
  assert.deepEqual(box.fits, []);
  assert.deepEqual(resizes, []);
});

test("a blank snapshot still has a size and must not replay old raw output", async t => {
  const { pty, attach } = fixture(t);
  holdForReclaim(state.instance, pty, state, { ...size, text: "" });
  pty.emit("NEW");
  const { term } = await attach();
  await term.flush();
  assert.deepEqual(term.parsed, [["NEW", 158, 56]]);
});

for (const cause of ["serializer error", "overflow while held", "overflow at unload"]) {
  test(cause + " falls back to the bounded raw tail at the last screen size", async t => {
    const { pty, hold, attach, plugin } = fixture(t);
    hold();
    const first = await attach();
    await first.term.flush();
    const large = "x".repeat(4 * 1024 * 1024);
    if (cause === "serializer error") t.mock.method(first.term, "loadAddon", () => { throw new Error("failed"); });
    if (cause === "overflow at unload") pty.emit(large + "x");
    plugin._loaded = false;
    await first.onClose();
    if (cause === "overflow while held") { pty.emit(large); pty.emit("x"); }
    pty.raw = status;
    assert.equal(pty.sink, null);
    pty.emit("-NEXT");
    const { term } = await attach();
    await term.flush();
    assert.deepEqual(term.parsed, [[status + "-NEXT", 158, 56]]);
  });
}

for (const answer of ["0 158", "56 1", "bogus", null]) {
  test(`2.24.0 with unavailable size (${answer}) waits for a styled, visible tab before reading recent()`, async t => {
    const { legacy, box, pty, attach, style, resize, resizes } = fixture(t);
    legacy();
    pty.tty = async () => ({ tty: "/dev/ttys012" });
    t.mock.method(childProcess, "execFile", (file, args, options, done) => done(answer ? null : new Error(), answer));
    const { term } = await attach();
    pty.emit("-DURING-CSS");
    resize();
    box.clientHeight = 0;
    style();
    resize();
    await term.flush();
    assert.deepEqual(term.parsed, []);
    assert.deepEqual(resizes, []);
    box.clientHeight = 798;
    resize();
    pty.emit("-LIVE");
    assert.deepEqual(resizes, [], "the PTY must wait for the replay to finish");
    await term.flush();
    assert.deepEqual(term.parsed, [[status + "-DURING-CSS", 158, 56], ["-LIVE", 158, 56]]);
    assert.deepEqual(resizes, [[158, 56]]);
  });
}

test("a second unload during a failed size lookup never saves the provisional 80x24 screen", async t => {
  const { legacy, box, pty, attach, plugin, resize, resizes } = fixture(t);
  legacy();
  pty.tty = async () => null;
  const first = await attach();
  plugin._loaded = false;
  await first.onClose();
  box.styled = true;
  box.size = undefined;
  const second = await attach();
  box.size = { cols: NaN, rows: 24 };
  resize();
  pty.exited = true;
  pty.exit();
  await second.term.flush();
  assert.deepEqual(second.term.parsed, []);
  box.size = size;
  resize();
  await second.term.flush();
  assert.deepEqual(second.term.parsed, [[status + "\r\n\x1b[2m[terminal.exited]\x1b[0m\r\n", 158, 56]]);
  assert.deepEqual(resizes, []);
});

test("a missing stylesheet releases the size wait after two seconds and warns once", async t => {
  const { legacy, box, attach, advance, resize, resizes } = fixture(t);
  const warn = t.mock.method(console, "warn", noop);
  legacy();
  const tab = await attach();
  advance(1999);
  assert.equal(tab.waitingForSize, true);
  assert.equal(warn.mock.callCount(), 0);
  advance(1);
  assert.deepEqual(resizes, []);
  await tab.term.flush();
  assert.deepEqual(tab.term.parsed, [[status, 154, 24]]);
  assert.deepEqual(resizes, [[154, 24]]);
  resize();
  box.clientWidth = 0;
  tab.fitMirror(60, 14);
  assert.deepEqual(resizes, [[154, 24], [60, 14]]);
  assert.equal(warn.mock.callCount(), 1);
});

test("the stylesheet deadline also fits a new terminal once visible and stops on close", t => {
  const { watchFit, fitVisible } = loadSrc("term-replay");
  const { box, advance, resize } = fixture(t);
  t.mock.method(console, "warn", noop);
  const fit = { fit: t.mock.fn(), proposeDimensions: () => box.size };
  fitVisible(box, fit);
  const stop = watchFit({ box }, fit);
  assert.equal(fit.fit.mock.callCount(), 0);
  box.clientHeight = 0;
  advance(2000);
  assert.equal(fit.fit.mock.callCount(), 0);
  box.clientHeight = 510;
  resize();
  assert.equal(fit.fit.mock.callCount(), 1);
  stop();
  watchFit({ box }, fit)();
  advance(2000);
  assert.equal(fit.fit.mock.callCount(), 1);
});

test("the stylesheet deadline catches a silent style change without warning", async t => {
  const { hold, box, attach, advance, resizes } = fixture(t);
  const warn = t.mock.method(console, "warn", noop);
  hold();
  const tab = await attach();
  await tab.term.flush();
  box.styled = true;
  box.size = { cols: 120, rows: 34 };
  assert.deepEqual(box.fits, []);
  advance(2000);
  assert.deepEqual(resizes, [[120, 34]]);
  assert.equal(warn.mock.callCount(), 0);
});

for (const [mode, nextSize] of [["unchanged", size], ["changed", { cols: 120, rows: 35 }],
  ["late CSS", { cols: 120, rows: 35 }], ["hidden with a card", size]]) {
  test(`reclaim before the parser callback sends only the fitted PTY size (${mode})`, async t => {
    const { legacy, box, attach, plugin, resizes, style } = fixture(t);
    legacy();
    box.styled = true;
    const tab = await attach();
    const done = tab.term.queue[0].done;
    plugin._loaded = false;
    await tab.onClose();
    box.size = nextSize;
    if (mode === "late CSS") box.styled = false;
    if (mode === "hidden with a card") box.clientWidth = 0;
    const second = await attach();
    done();
    assert.deepEqual(resizes, []);
    await second.term.flush();
    if (!box.styled || !box.clientWidth) {
      assert.deepEqual(resizes, []);
      if (!box.styled) style();
      else second.fitMirror(nextSize.cols, nextSize.rows);
    }
    const expected = [[nextSize.cols, nextSize.rows]];
    assert.deepEqual(resizes, expected);
    plugin._loaded = false;
    await second.onClose();
    box.clientWidth = 1132;
    const third = await attach();
    await third.term.flush();
    assert.deepEqual(resizes, expected);
  });
}

test("reclaim with unmeasured cells keeps the pending PTY size until a real fit", async t => {
  const { legacy, box, attach, plugin, resizes, resize } = fixture(t);
  legacy();
  box.styled = true;
  const tab = await attach();
  const done = tab.term.queue[0].done;
  plugin._loaded = false;
  await tab.onClose();
  box.size = { cols: 120, rows: 35 };
  box.cellless = true;
  const second = await attach();
  done();
  await second.term.flush();
  assert.deepEqual(resizes, []);
  box.cellless = false;
  resize();
  assert.deepEqual(resizes, [[120, 35]]);
});

test("a card cannot resize a hidden unstyled tab or a tab still waiting for its size", async t => {
  const { hold, legacy, box, attach, plugin, resizes } = fixture(t);
  box.clientWidth = 0;
  hold();
  const first = await attach();
  await first.term.flush();
  first.fitMirror(60, 14);
  plugin._loaded = false;
  await first.onClose();
  legacy();
  box.styled = true;
  const second = await attach();
  second.fitMirror(60, 14);
  assert.deepEqual(resizes, []);
});

test("a corrupt tty size cannot cause an enormous xterm allocation", async t => {
  const { readPtySize } = loadSrc("pty");
  t.mock.method(childProcess, "execFile", (file, args, options, done) => done(null, "65535 65535"));
  assert.equal(await readPtySize({ tty: async () => ({ tty: "/dev/ttys012" }) }), null);
});

test("a 2.24.0 Codex tab replays while hidden and fits only when shown", async t => {
  const { pty, view, box, resize, resizes } = fixture(t);
  const saved = { kind: "codex", instance: "codex-legacy", focus: false };
  pty.tty = async () => ({ tty: "/dev/ttys012" });
  t.mock.method(childProcess, "execFile", (file, args, options, done) => done(null, "56 158"));
  registry().set(saved.instance, { pty, state: saved, held: true });
  const tab = view();
  box.styled = true;
  box.clientHeight = 0;
  box.size = { cols: 120, rows: 35 };
  await tab.setState(saved);
  await tab.term.flush();
  assert.deepEqual(tab.term.parsed, [[status, 158, 56]]);
  assert.deepEqual(resizes, []);
  box.clientHeight = 600;
  resize();
  assert.deepEqual(resizes, [[120, 35]]);
});

for (const reason of ["closed", "claimed elsewhere"]) {
  test(`2.24.0 tty lookup leaves a tab alone if ${reason}`, async t => {
    const { legacy, pty, view } = fixture(t);
    legacy();
    const tab = view();
    let resolve;
    pty.tty = () => new Promise(done => { resolve = done; });
    const restore = tab.setState(state);
    if (reason === "closed") await tab.onClose();
    else registry().set(state.instance, { pty, state, held: false });
    resolve(null);
    await restore;
    assert.equal(tab.pty, null);
    assert.equal(tab.term, undefined);
  });
}
