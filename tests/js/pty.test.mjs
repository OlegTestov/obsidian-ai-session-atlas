// Pseudo-terminal on system tools: a real tty, size, Ctrl-C, UTF-8, exit, close.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn as spawnChild } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { setGlobal } from "./helpers/globals.mjs";
import { loadSrc } from "./helpers/load-src.mjs";

// pty.js uses the window timers of Obsidian's renderer.
setGlobal("window", { setTimeout, clearTimeout, setInterval, clearInterval });
const { spawnPty, readPtySize } = loadSrc("pty");

async function outputReady(check, label, timeout = 30000) {
  const until = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= until) assert.fail(`timed out waiting for ${label}`);
    await delay(25);
  }
}
function gone(pid) {
  try { process.kill(pid, 0); } catch (error) { return error.code === "ESRCH"; }
  return false;
}
// eslint-disable-next-line no-control-regex -- terminal output is cleaned of escape sequences
const clean = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");
const env = Object.assign({}, process.env, { TERM: "xterm-256color", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", PS1: "$ " });
const spawned = [];
const spawn = (opts) => {
  const pty = spawnPty(opts);
  spawned.push(pty);
  return pty;
};
after(() => { for (const pty of spawned) pty.kill(); });

describe("pseudo-terminal: one shell session", () => {
  let pty;
  let out = "";
  let exitCode;
  let tty;

  it("is a real tty", async () => {
    const before = Date.now();
    pty = spawn({ file: "/bin/sh", args: [], cwd: "/tmp", env, cols: 132, rows: 40 });
    assert.ok(pty.startedAt >= before && pty.startedAt <= Date.now());
    pty.onData((d) => { out += d; });
    pty.onExit((c) => { exitCode = c; });
    await outputReady(() => /[$#] /.test(out), "the shell prompt");
    tty = await pty.tty();
    pty.write("tty; stty size; echo 'Привет, мир'\r");
    await outputReady(() => clean(out).includes(tty.tty) && clean(out).includes("40 132") && clean(out).includes("Привет, мир"),
                      "tty, initial size and UTF-8 output");
    assert.ok(tty && /^\/dev\/ttys\d+$/.test(tty.tty), JSON.stringify(tty));
    assert.ok(clean(out).includes(tty.tty));
  });

  it("sets the initial size before the program starts", () => {
    assert.ok(clean(out).includes("40 132"), clean(out).slice(-200));
  });

  it("passes UTF-8 both ways", () => {
    assert.ok(clean(out).includes("Привет, мир"));
  });

  it("joins a UTF-8 character split across chunks without broken characters", async () => {
    // A letter and a box-drawing line arrive in halves in separate output chunks.
    // Keep input out of the byte stream and release each half only after the previous chunk arrived.
    pty.write("stty -echo; printf 'SPLIT%s\\320' -READY; read -r a; printf '\\277\\342\\224'; read -r b; printf '\\200\\n'; stty echo\r");
    await outputReady(() => out.includes("SPLIT-READY"), "first partial character");
    pty.write("\r");
    await outputReady(() => out.includes("SPLIT-READYп"), "second partial character");
    pty.write("\r");
    await outputReady(() => clean(out).includes("п─"), "split UTF-8 output");
    assert.ok(clean(out).includes("п─"), clean(out).slice(-80));
    assert.ok(!out.includes("�"));
  });

  it("changes size from outside", async () => {
    await pty.resize(100, 30);
    assert.deepEqual(await readPtySize({ tty: pty.tty }), { cols: 100, rows: 30 });
    pty.write("stty size\r");
    await outputReady(() => clean(out).includes("30 100"), "resized terminal output");
    assert.ok(clean(out).includes("30 100"), clean(out).slice(-100));
  });

  it("interrupts the program on Ctrl-C", async () => {
    pty.write("sh -c 'echo INTERRUPT-\"READY\"; exec sleep 60' && echo NOT-INTERRUPTED\r");
    await outputReady(() => out.includes("INTERRUPT-READY"), "foreground child");
    pty.write("\x03");
    await outputReady(() => /[$#] /.test(clean(out).split("INTERRUPT-READY").at(-1)), "prompt after Ctrl-C");
    pty.write("echo AFTER\r");
    await outputReady(() => clean(out).includes("\nAFTER\n"), "output after Ctrl-C");
    // NOT-INTERRUPTED appears once, in the echo of the typed command; a second one would be its output.
    assert.equal(clean(out).split("NOT-INTERRUPTED").length, 2, clean(out).slice(-300));
  });

  it("reports the program's exit to the tab", async () => {
    pty.write("exit\r");
    await outputReady(() => exitCode !== undefined, "exit callback");
    assert.notEqual(exitCode, undefined);
  });
});

describe("pseudo-terminal: pick-up by a new tab", () => {
  // A new tab gets the output tail and further output; the old one gets nothing more.
  let long;
  let first = "";
  let second = "";

  it("gives the output tail to a new tab", async () => {
    long = spawn({ file: "/bin/sh", args: [], cwd: "/tmp", env, cols: 80, rows: 24 });
    long.onData((d) => { first += d; });
    await outputReady(() => /[$#] /.test(first), "first tab prompt");
    long.write("echo BEFORE-RELOAD\r");
    await outputReady(() => clean(first).includes("\nBEFORE-RELOAD\n"), "first tab output");
    long.onData((d) => { second += d; });
    assert.ok(clean(long.recent()).includes("BEFORE-RELOAD"));
  });

  it("sends further output to the new tab, not the old one", async () => {
    long.write("echo AFTER-RELOAD\r");
    await outputReady(() => clean(second).includes("\nAFTER-RELOAD\n"), "second tab output");
    long.kill();
    assert.ok(clean(second).includes("AFTER-RELOAD"));
    assert.ok(!clean(first).includes("AFTER-RELOAD"));
  });
});

describe("pseudo-terminal: closing", () => {
  it("reports a launch child killed before the first process-table lookup", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-pty-early-exit-"));
    const marker = path.join(root, "started");
    const pty = spawn({ file: "/bin/sh", args: ["-c", ': > "$1"; kill -KILL $$', "launcher", marker], cwd: root, env });
    try {
      await outputReady(() => fs.existsSync(marker), "the launcher to start");
      await outputReady(() => pty.exited, "the early launch exit");
    } finally {
      pty.kill();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("ends the program inside, even a busy one", async t => {
    const busy = spawn({ file: "/bin/sh", args: ["-c", "echo BUSY; exec sleep 60"], cwd: "/tmp", env, cols: 80, rows: 24 });
    await outputReady(() => busy.recent().includes("BUSY"), "the busy child to start");
    const inner = await busy.tty();
    assert.ok(inner, "no tty child found");
    const kill = t.mock.method(process, "kill");
    busy.kill();
    // The input pipe can close after the wrapper exits. Close must signal the group directly.
    assert.deepEqual(kill.mock.calls[0].arguments, [-busy.pid, "SIGHUP"]);
    await outputReady(() => gone(inner.pid), "the busy child to exit");
  });
});

describe("pseudo-terminal: Obsidian gone without closing the tab", () => {
  // A crash or a forced quit skips the unload: the pipe from Obsidian closes, nothing is killed.
  // A program in raw mode never sees an end of input, so it must be ended for it.
  it("ends the program inside once its owner is gone", async t => {
    const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "atlas-owner-")), "pid");
    const helper = path.join(path.dirname(new URL(import.meta.url).pathname), "helpers", "pty-owner.mjs");
    const owner = spawnChild(process.execPath, [helper, pidFile], { stdio: "ignore" });
    let pid = 0;
    t.after(() => {
      owner.kill("SIGKILL");
      if (pid && !gone(pid)) process.kill(pid, "SIGKILL");
      fs.rmSync(path.dirname(pidFile), { recursive: true, force: true });
    });
    await outputReady(() => {
      if (fs.existsSync(pidFile)) pid = Number(fs.readFileSync(pidFile, "utf8"));
      return pid > 1;
    }, "the raw terminal program to start");
    owner.kill("SIGKILL");
    await outputReady(() => gone(pid), "the raw terminal program to exit");
    pid = 0;
  });
});
