import * as os from "os";
import * as path from "path";
import { agentKinds, getAgent } from "./agent-registry";

export function withLegacyHomes(settings, config) {
  const next = { ...config };
  for (const kind of agentKinds) {
    const { legacyHome, legacyPluginHome = legacyHome } = getAgent(kind).install ?? {};
    const home = legacyHome && settings?.[legacyPluginHome];
    if (home && (legacyHome === legacyPluginHome || !Object.hasOwn(next, legacyHome))) next[legacyHome] = home;
  }
  return next;
}

export function shortPath(value) {
  const home = os.homedir();
  return value === home || value?.startsWith(home + "/") ? "~" + value.slice(home.length) : value;
}

export function absoluteAgentHome(value) {
  const dir = String(value || "").trim();
  if (dir.startsWith("~/")) return path.join(os.homedir(), dir.slice(2));
  return path.isAbsolute(dir) ? path.normalize(dir) : null;
}

function homeOverride(settings, config, kind) {
  return [settings?.agentSettings?.[kind], config?.agents?.[kind]].find(row => Object.hasOwn(row ?? {}, "home"));
}

export function configuredAgentHome(settings, config, kind) {
  const row = homeOverride(settings, config, kind);
  return row ? row.home ?? "" : withLegacyHomes(settings, config)[getAgent(kind).install?.legacyHome] ?? "";
}

export function agentHomeDir(plugin, kind, home, env = { ...process.env, ...plugin.shellInfo }, alternate = home === undefined) {
  const { homeEnv, homeDefault = "~", legacyHome, alternateHomeEnv } = getAgent(kind).install ?? {};
  // Integrations also look for entries in the profile used before per-agent settings.
  const config = home == null ? plugin.readServerConfig?.() : null;
  const row = home === undefined && homeOverride(plugin.settings, config, kind);
  const override = home != null || Boolean(row);
  const value = override ? home ?? row.home : withLegacyHomes(plugin.settings, config)[legacyHome];
  const expand = dir => dir === "~" || dir.startsWith("~/") ? path.join(env.HOME || os.homedir(), dir.slice(2)) : dir;
  const defaults = homeDefault.replace(/\{([A-Z_][A-Z0-9_]*):-([^}]+)\}/g, (_, key, fallback) => env[key] || fallback);
  const configured = typeof value === "string" ? expand(value.trim()) : "";
  return (override && path.isAbsolute(configured || "") && path.normalize(configured))
    || (alternate && env[alternateHomeEnv] && path.resolve(expand(env[alternateHomeEnv])))
    || (!override && configured && path.resolve(configured))
    || expand(env[homeEnv] || defaults);
}

export function agentProfileEnv(plugin, kind, inherited, home) {
  const { homeEnv } = getAgent(kind).install ?? {};
  const configured = home ?? absoluteAgentHome(configuredAgentHome(plugin.settings, plugin.readServerConfig?.(), kind));
  return homeEnv && (configured || inherited[homeEnv]) ? { [homeEnv]: configured || inherited[homeEnv] } : {};
}
