// Obsidian's directory counts each of these as a warning and lowers the plugin's public review score.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import test from "node:test";

const root = new URL("../../", import.meta.url);
const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "*.css"], { cwd: root, encoding: "utf8" })
  .trim().split("\n").filter(file => !file.startsWith("tests/") && fs.existsSync(new URL(file, root)));

test("no stylesheet uses a selector or property the directory's scan warns about", () => {
  assert.ok(files.length >= 4, files.join());
  const found = files.flatMap(file => fs.readFileSync(new URL(file, root), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n").filter(line => /:has\(|(?<![\w-])(?:column-(?:gap|count|width|rule|fill|span)|columns)\s*:|display\s*:\s*contents/.test(line))
    .map(line => `${file}: ${line.trim()}`));
  assert.deepEqual(found, []);
});
