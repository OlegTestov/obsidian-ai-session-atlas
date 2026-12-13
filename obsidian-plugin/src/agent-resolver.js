import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import settingsEn from "./settings-lang-en";
import settingsRu from "./settings-lang-ru";
import { withLegacyHomes } from "./agent-home";
import envRule from "../../atlas/launch_env.json";
import { agentKinds, getAgent } from "./agent-registry";

const NAME = new RegExp("^" + envRule.name + "$(?![\\s\\S])", "u");

const XDG_KEYS = ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"];
export const SHELL_ROOTS = [...new Set(agentKinds.flatMap(kind => {
  const install = getAgent(kind).install || {};
  const variables = [...(install.locations || []), install.homeDefault || ""]
    .flatMap(template => Array.from(template.matchAll(/\{([A-Z_][A-Z0-9_]*)(?=[:}])/gu), match => match[1]));
  return [install.homeEnv, install.alternateHomeEnv, ...variables].filter(Boolean);
}).concat(XDG_KEYS))];

export function validEnvName(name) {
  return typeof name === "string" && NAME.test(name)
    && !envRule.prefixes.some(prefix => name.startsWith(prefix)) && !envRule.reserved.includes(name);
}

// Transport the raw user fields. Python resolves them against the server config.
export function serverAgentSettings(settings, current = {}) {
  const result = { ...current };
  for (const kind of agentKinds) {
    const saved = settings?.agentSettings?.[kind];
    const fields = Object.fromEntries(["bin", "home"].filter(key => typeof saved?.[key] === "string")
      .map(key => [key, saved[key]]));
    if (Object.keys(fields).length) result[kind] = { ...result[kind], ...fields };
  }
  return result;
}

const PROBLEMS = {
  "Executable not found": "agentSettings.missing",
  "Agent command is missing or is not executable": "agentSettings.badExecutable",
  "Agent data folder is missing or is unreadable": "agentSettings.badFolder",
  "Installation incomplete (postinstall)": "agentSettings.postinstall",
  "Node is missing": "agentSettings.missingNode",
  "Unsupported Node version": "agentSettings.nodeVersion",
  "Missing interpreter": "agentSettings.missingInterpreter",
  "Interpreter is missing": "agentSettings.missingInterpreter",
  "Shim is unavailable in this folder": "agentSettings.badShim",
  "Enter one executable. Put options in Default arguments.": "agentSettings.commandInvalid",
  "Agent data folder must be an absolute path": "agentSettings.homeInvalid",
  "Invalid agent path": "agentSettings.invalidPath",
  "Executable lookup disabled": "agentSettings.lookupDisabled",
  "Agent resolver requires an absolute HOME": "agentSettings.invalidHomeEnv",
  "Agent resolver could not complete.": "agentSettings.resolveFailed",
};

export function resolverProblem(t, problem) {
  if (!problem) return null;
  if (Object.hasOwn(PROBLEMS, problem)) return t(PROBLEMS[problem]);
  const version = /^Requires (.+) (\d+) or later$/.exec(problem);
  return version ? t("agentSettings.requiresVersion", { agent: version[1], version: version[2] }) : problem;
}

export function interactiveEnv(rows = [], getSecret = () => null, lang = "en") {
  const values = Object.create(null);
  const strings = lang === "ru" ? settingsRu : settingsEn;
  const fail = (key, name = "") => { throw new Error(strings[key].replace("{name}", name)); };
  for (const { name, secretId, value } of rows) {
    if (!validEnvName(name)) fail("env.nameInvalid");
    if (Object.hasOwn(values, name)) fail("env.duplicateNamed", name);
    if (secretId !== undefined && (typeof secretId !== "string" || !secretId || value !== undefined)) {
      fail("env.sourceInvalid", name);
    }
    let resolved = value;
    if (secretId !== undefined) {
      try { resolved = getSecret(secretId); } catch { resolved = null; }
    }
    if (typeof secretId === "string" && resolved == null) fail("env.missingSecret", name);
    if (typeof resolved !== "string" || resolved.includes("\0")) {
      fail("env.valueInvalidNamed", name);
    }
    values[name] = resolved;
  }
  return values;
}

export function resolvedLaunchEnv(kind, resolved, env) {
  for (const key of Object.keys(env)) {
    if (key.startsWith("OBS_AGENT_ENV_") || key.startsWith("OBS_AGENT_RESOLVED_")) delete env[key];
  }
  const install = getAgent(kind).install;
  if (resolved?.command) env.OBS_AGENT_RESOLVED_BIN = resolved.command;
  if (resolved?.execInterpreter) env.OBS_AGENT_RESOLVED_INTERPRETER = resolved.execInterpreter;
  if (install?.homeEnv && resolved?.launchHome) {
    env.OBS_AGENT_RESOLVED_HOME_NAME = install.homeEnv;
    env.OBS_AGENT_RESOLVED_HOME = resolved.launchHome;
  }
}

function queryResolver(python, runtime, request, timeout, env) {
  return new Promise(resolve => {
    const child = execFile(python, ["-I", "-B", "-c",
      "import os, runpy, sys; sys.path.insert(0, os.getcwd()); runpy.run_module('atlas.agent_resolver', run_name='__main__')"],
    { cwd: runtime, timeout, env, encoding: "utf8" }, (error, stdout) => {
      if (!error) {
        try { return resolve(JSON.parse(stdout)); } catch { /* malformed response */ }
      }
      resolve({ error: "Agent resolver could not complete." });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

function resolverRequest(plugin, kind) {
  const legacy = withLegacyHomes(plugin.settings, plugin.readServerConfig?.());
  const saved = serverAgentSettings(plugin.settings)[kind];
  return { kind, saved, legacy };
}

export async function launchAgentSettings(plugin, kind, runtime) {
  const request = resolverRequest(plugin, kind);
  const { saved, legacy } = request;
  const legacyHome = getAgent(kind).install?.legacyHome;
  if (!saved && !legacy.agents?.[kind] && !legacy[legacyHome]) return {};
  if (!fs.existsSync(path.join(runtime, "atlas", "agent_resolver.py"))) return {};
  const python = plugin.serverPython || (await plugin.findPython(runtime))?.path;
  return python ? queryResolver(python, runtime, { ...request, launch: true, lang: plugin.lang?.() }, 8_000) : {};
}

export async function agentSettingsStatus(plugin, kind, verifyHome) {
  const script = plugin.agentScriptPath();
  const runtime = path.dirname(path.dirname(script));
  const python = plugin.serverPython || (await plugin.findPython(runtime))?.path;
  if (!python || !fs.existsSync(path.join(runtime, "atlas", "agent_resolver.py"))) {
    return { error: plugin.t("setup.pythonMissing") };
  }
  // Profile validation must see the same service registration as the Atlas server.
  const shell = await plugin.shellProbe?.() ?? {};
  const env = { ...process.env };
  for (const key of SHELL_ROOTS) if (shell[key]) env[key] = shell[key];
  Object.assign(env, plugin.serverEnvExtra);
  const request = resolverRequest(plugin, kind);
  if (verifyHome !== undefined) request.saved = { ...request.saved, home: verifyHome };
  return queryResolver(python, runtime, { ...request, status: true, verify_home: verifyHome !== undefined,
    shell: plugin.settings?.shellPath || undefined, lang: plugin.lang() }, 55_000, env);
}
