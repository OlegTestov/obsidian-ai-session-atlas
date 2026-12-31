import { randomUUID } from "crypto";
import { agentKinds, getAgent, protectedLaunchKey } from "./agent-registry";
import { configuredAgentHome } from "./agent-home";
import { validEnvName } from "./agent-resolver";
import { DEFAULT_FONT_SIZE, DEFAULT_NOTICE_HOLD } from "./constants";

export const DEFAULT_SETTINGS = {
  notify: true, systemNotify: true, explorerClicks: false, language: "auto",
  wakeOnMail: true, agentMailRoot: "", agentMailScript: "",
  agents: {}, agentArgs: Object.fromEntries(agentKinds.map(kind => [kind, ""])),
  terminalFontSize: DEFAULT_FONT_SIZE, noticeHold: DEFAULT_NOTICE_HOLD, loadAgentTabs: true, showWhatsNew: true,
};

export function migrateSettings(saved) {
  const settings = { ...DEFAULT_SETTINGS, ...saved };
  if (!saved.mailOnByDefault) {
    settings.wakeOnMail = true;
    settings.mailOnByDefault = true;
  }
  return settings;
}

export function agentSetting(settings, config, kind, key) {
  if (key === "home") return configuredAgentHome(settings, config, kind);
  const row = settings.agentSettings?.[kind];
  if (Object.hasOwn(row ?? {}, key)) return row[key];
  if (key === "args") return settings.agentArgs?.[kind] ?? "";
  if (key === "bin") return config?.agents?.[kind]?.bin ?? "";
}

export function setAgentSetting(settings, kind, key, value) {
  settings.agentSettings = { ...settings.agentSettings, [kind]: { ...settings.agentSettings?.[kind], [key]: value } };
}

// Revert only this field. Another agent or field may have changed during the write.
export function restoreAgentSetting(settings, kind, key, value, previous) {
  const current = settings.agentSettings;
  if (current?.[kind]?.[key] !== value) return false;
  const restored = { ...current, [kind]: { ...current[kind] } };
  if (Object.hasOwn(previous?.[kind] ?? {}, key)) restored[kind][key] = previous[kind][key];
  else delete restored[kind][key];
  if (!Object.keys(restored[kind]).length) delete restored[kind];
  settings.agentSettings = Object.keys(restored).length ? restored : undefined;
  return true;
}

export function parseEnvironment(text) {
  return text.split(/\r?\n/).flatMap((line, index) => {
    if (!line) return [];
    const equal = line.indexOf("=");
    if (equal < 1) throw Object.assign(new Error("env.format"), { line: index + 1 });
    const row = { name: line.slice(0, equal), value: line.slice(equal + 1) };
    return Object.defineProperty(row, "line", { value: index + 1 });
  });
}

export function validateEnvironment(kind, existing, incoming) {
  const names = new Set(existing.map(row => row.name));
  for (const { name, value, line } of incoming) {
    const fail = key => { throw Object.assign(new Error(key), { line, variable: name }); };
    if (!validEnvName(name) || protectedLaunchKey(kind, name)) fail("env.nameInvalid");
    if (names.has(name)) fail("env.duplicate");
    if (typeof value !== "string" || value.includes("\0")) fail("env.valueInvalid");
    names.add(name);
  }
}

export function addEnvironment(kind, rows, incoming, secretStorage, created = new Map()) {
  validateEnvironment(kind, rows, incoming);
  return [...rows, ...incoming.map(({ name, value, plain }) => {
    if (plain === true) return { name, value };
    for (const [id, variable] of created) {
      if (variable === name && secretStorage.getSecret(id) === value) return { name, secretId: id };
    }
    const secretId = `atlas-${kind}-${randomUUID()}`;
    secretStorage.setSecret(secretId, value);
    created.set(secretId, name);
    return { name, secretId };
  })];
}

export function validProviderModel(value) {
  return typeof value === "string" && /^[A-Za-z0-9_.:@+-]{1,160}\/[A-Za-z0-9_.:@/+-]{1,180}$/.test(value.trim());
}

export function agentAISettings(config, kind) {
  const values = config.agents?.[kind]?.ai;
  return Object.fromEntries((getAgent(kind).aiModels ?? []).flatMap(field => {
    const legacy = field.legacy?.split(".").reduce((row, key) => row?.[key], config);
    const value = Object.hasOwn(values ?? {}, field.key) ? values[field.key] : legacy;
    return value === undefined ? [] : [[field.key, value]];
  }));
}

const provider = agentKinds.find(kind => getAgent(kind).aiModels?.some(field => field.legacyManual));

export function mirrorLegacyAI(config, kind, ai) {
  for (const field of getAgent(kind).aiModels ?? []) {
    if (!Object.hasOwn(ai, field.key)) continue;
    const [key, task] = field.legacy.split(".");
    const value = field.legacyManual && config.manual_ai_agent != null && config.manual_ai_agent !== kind
      ? "" : ai[field.key];
    if (task) config[key] = { ...config[key], [task]: value };
    else config[key] = value;
  }
}

const AI_MODELS = 1;      // raise to give everyone the current default models once more

/** 2.28.10 moves everyone to the new default models once; a model chosen after that stays. */
export function resetAIModels(config) {
  if (config.ai_models_reset === AI_MODELS) return config;
  const next = { ...config, ai_models_reset: AI_MODELS };
  for (const kind of agentKinds) {
    for (const field of getAgent(kind).aiModels ?? []) {
      if (field.toggle || field.providerModel) continue;
      delete next[field.legacy.split(".")[0]];
      const row = next.agents?.[kind];
      if (row?.ai) {
        const { [field.key]: _old, ...ai } = row.ai;
        next.agents = { ...next.agents, [kind]: { ...row, ai } };
      }
    }
  }
  return next;
}

export function manualAgentChoice(config) {
  const field = provider && getAgent(provider).aiModels.find(field => field.legacyManual);
  const legacy = field && agentAISettings(config, provider)[field.key];
  const cleared = !legacy || typeof legacy === "string" && !legacy.trim();
  if (config.manual_ai_agent != null) {
    return config.manual_ai_agent === provider && cleared ? "same" : config.manual_ai_agent;
  }
  if (validProviderModel(legacy)) return provider;
  return cleared ? "same" : { invalid: legacy };
}
