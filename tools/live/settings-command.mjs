import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { until } from "./obsidian-checks.mjs";
import { row } from "./settings-layout.mjs";

const read = file => fs.readFileSync(file, "utf8");

export const VARIABLE = "SETTINGS_FIXTURE_SECRET";

export async function renderedPreview(panel, label, kind, expected = "") {
  const item = row(panel, label);
  const preview = item.locator(".session-atlas-command-preview");
  return until(`a rendered ${kind} preview`, async () => {
    const [display] = await preview.allInnerTexts();
    if (!display?.startsWith("cd ") || !display.includes(expected)) return false;
    const [full] = await item.locator(".session-atlas-command-full").allTextContents();
    return { display, command: full || display.split("\n")[0] };
  });
}

export function commandWords(world, command) {
  const words = JSON.parse(execFileSync(world.python, ["-I", "-c",
    "import json,shlex,sys; print(json.dumps(shlex.split(sys.argv[1])))", command], { encoding: "utf8" }));
  assert.deepEqual(words.slice(0, 3), ["cd", world.vault, "&&"]);
  return words.slice(3);
}

export async function launchAndCompare(o, world, panel, kind) {
  const { display, command } = await renderedPreview(panel, "Launch command preview", kind, "fixture value");
  const expected = commandWords(world, command);
  assert.doesNotMatch(display + command, /fixture-only|initial-fixture/);
  if (kind === "claude") {
    assert.match(display, new RegExp(`Environment variables · ${VARIABLE}`));
    const preview = row(panel, "Launch command preview");
    const expand = preview.getByText("Command details", { exact: true });
    await expand.click();
    const full = preview.locator(".session-atlas-command-full");
    await full.waitFor();
    assert.equal(await full.textContent(), command);
    assert.equal(await preview.locator(".session-atlas-command-preview").isVisible(), false);
    await expand.click();
  }
  const opened = await o.page.evaluate(kind => app.plugins.plugins["session-atlas"].openAgent(kind), kind);
  assert.equal(opened, true);
  const launch = await until(`the ${kind} stub's argv`, () =>
    JSON.parse(read(path.join(world.root, kind + ".launches")).trim().split("\n").at(-1)));
  assert.equal(launch.cwd, world.vault);
  assert.equal(expected.length, launch.argv.length);
  assert.equal(fs.realpathSync(expected[0]), fs.realpathSync(launch.argv[0]));
  if (kind === "claude") {
    const id = expected.indexOf("<session-id>");
    assert.ok(id > 0);
    assert.match(launch.argv[id], /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
    launch.argv[id] = "<session-id>";
    assert.ok(launch.secret);
  }
  assert.deepEqual(launch.argv.slice(1), expected.slice(1));
}
