// Node tests load the plugin's ES-module sources through this helper: esbuild converts
// obsidian-plugin/src/ to CommonJS once per process, file by file, so modules share state the way
// they do in the bundle and stubs installed via Module._load still apply to "obsidian".
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const require = createRequire(import.meta.url);

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const SRC = path.join(ROOT, "obsidian-plugin", "src");
export const FIXTURES = path.join(ROOT, "tools", "fixtures");

const builds = new Map();
process.on("exit", () => {
  for (const dir of builds.values()) fs.rmSync(dir, { recursive: true, force: true });
});

function buildOnce(extraAgents, extraAdapters) {
  const key = JSON.stringify([extraAgents, extraAdapters]);
  if (builds.has(key)) return builds.get(key);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-src-"));
  // Bare imports such as @xterm/xterm resolve from the repository's node_modules.
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"), "dir");
  fs.mkdirSync(path.join(dir, "atlas"));
  fs.copyFileSync(path.join(ROOT, "atlas", "default-domains.json"), path.join(dir, "atlas", "default-domains.json"));
  fs.copyFileSync(path.join(ROOT, "atlas", "page_protocol.json"), path.join(dir, "atlas", "page_protocol.json"));
  for (const name of ["launch_env.json", "ai_backends.json"]) {
    fs.copyFileSync(path.join(ROOT, "atlas", name), path.join(dir, "atlas", name));
  }
  const agents = JSON.parse(fs.readFileSync(path.join(ROOT, "atlas", "agents.json")));
  fs.writeFileSync(path.join(dir, "atlas", "agents.json"), JSON.stringify([...agents, ...extraAgents]));
  fs.mkdirSync(path.join(dir, "web", "js"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "web", "js", "agent-marks.js"), path.join(dir, "web", "js", "agent-marks.js"));
  esbuild.buildSync({
    entryPoints: ["", "agents"].flatMap(folder => fs.readdirSync(path.join(SRC, folder))
      .filter(f => f.endsWith(".js")).map(f => path.join(SRC, folder, f))),
    outdir: path.join(dir, "obsidian-plugin", "src"),
    format: "cjs",
    platform: "node",
    target: "es2020",
    logLevel: "error",
  });
  for (const name of fs.readdirSync(SRC).filter(f => f.endsWith(".mjs"))) {
    fs.copyFileSync(path.join(SRC, name), path.join(dir, "obsidian-plugin", "src", name));
  }
  for (const id of Object.keys(extraAdapters)) {
    fs.appendFileSync(path.join(dir, "obsidian-plugin", "src", "agents", "index.js"), `require("./${id}");\n`);
  }
  for (const [id, source] of Object.entries(extraAdapters)) {
    fs.writeFileSync(path.join(dir, "obsidian-plugin", "src", "agents", id + ".js"),
      esbuild.transformSync(source, { format: "cjs" }).code);
  }
  builds.set(key, dir);
  return dir;
}

/** require() for a module of obsidian-plugin/src, e.g. loadSrc("statusline"). */
export function loadSrc(name, extraAgents = [], extraAdapters = {}) {
  return require(path.join(buildOnce(extraAgents, extraAdapters), "obsidian-plugin", "src", name.replace(/\.js$/, "") + ".js"));
}

/** The plugin class from a module object: CommonJS export or ES default export. */
export function pluginClass(mod) {
  return mod && mod.default ? mod.default : mod;
}
