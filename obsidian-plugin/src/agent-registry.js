import entries from "../../atlas/agents.json";

import { expandIdPattern } from "./agent-id-pattern.mjs";

const registry = new Map();
const adapters = new Map();
const patterns = new Map();
const matchers = new Map();
const jobs = new Map();
const mailIds = new Map();
const mailboxes = new Map();
const MAIL_UUID = expandIdPattern("uuid").replaceAll("a-fA-F", "a-f");
export const MAIL_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/u;

for (const row of entries) {
  const { id, label, short, idPattern, launch, mailPrefix, mailCodec, mailDelivery = "none", mailPattern } = row;
  if (!/^[a-z][a-z0-9-]*$/.test(id)
      || ![id, label, short, idPattern].every(value => typeof value === "string" && value.trim())
      || (idPattern !== "uuid" && !(idPattern.startsWith("^") && idPattern.endsWith("$")))) {
    throw new Error(`Malformed agent registry entry: ${JSON.stringify(row)}`);
  }
  if (registry.has(id)) throw new Error(`Duplicate agent id: ${id}`);
  if (launch && (!launch.modes?.length || !launch.command?.length
      || launch.command.some(command => !/^[A-Za-z0-9_-]+$/.test(command))
      || !["argv", "composer"].includes(launch.prompt) || typeof launch.preassignedId !== "boolean")) {
    throw new Error(`Malformed launch contract for agent ${id}`);
  }
  if (launch?.jobIdPattern) jobs.set(id, new RegExp(launch.jobIdPattern, "u"));
  registry.set(id, Object.freeze(row));
  const pattern = expandIdPattern(idPattern);
  patterns.set(id, pattern);
  matchers.set(id, new RegExp(`^(?:${pattern})$`, "u"));
  if (mailDelivery === "none" && [mailPrefix, mailCodec, mailPattern].every(value => value === undefined)) continue;
  if (!["terminal", "service"].includes(mailDelivery) || typeof mailPrefix !== "string" || !/^[a-z]$/u.test(mailPrefix)
      || !["uuid", "lower"].includes(mailCodec)) throw new Error(`Malformed mail contract for agent ${id}`);
  if (mailboxes.has(mailPrefix)) throw new Error(`Duplicate mail prefix: ${mailPrefix}`);
  const mailIdPattern = mailPattern === undefined ? idPattern : mailPattern;
  const native = mailIdPattern === "uuid" ? MAIL_UUID : mailIdPattern;
  if (typeof native !== "string" || !native.startsWith("^") || !native.endsWith("$")) {
    throw new Error(`Unanchored mail id pattern for agent ${id}`);
  }
  mailIds.set(id, new RegExp(native, "u"));
  mailboxes.set(mailPrefix, mailCodec === "uuid" ? /^[0-9a-f]{32}$/u
    : new RegExp(native, "iu"));
}

export const agentKinds = Object.freeze([...registry.keys()]);

export function mailDelivery(kind) {
  return registry.get(kind)?.mailDelivery ?? "none";
}

export function mailMode(kind, settings) {
  return settings?.wakeOnMail === false || settings?.agentSettings?.[kind]?.mail === false
    ? "none" : mailDelivery(kind);
}

export function protectedLaunchKey(kind, key) {
  const pattern = getAgent(kind).launch?.reserved?.keyed?.protectedKey;
  return !!pattern && new RegExp(pattern, "u").test(key);
}

export function mailboxFor(kind, id) {
  if (typeof id !== "string" || mailIds.get(kind)?.exec(id)?.[0] !== id) return null;
  const { mailPrefix, mailCodec } = registry.get(kind);
  const suffix = mailCodec === "uuid" ? id.replaceAll("-", "") : id.toLowerCase();
  const mailbox = `atlas-${mailPrefix}-${suffix}`;
  return MAIL_NAME.test(mailbox) ? mailbox : null;
}

export function isTabMailbox(name) {
  return MAIL_NAME.test(name) && name.startsWith("atlas-") && name[7] === "-"
    && mailboxes.get(name[6])?.test(name.slice(8)) === true;
}

export class UnknownAgent extends Error {}

export function getAgent(kind) {
  if (!registry.has(kind)) throw new UnknownAgent(`Unknown agent: ${String(kind)}`);
  return registry.get(kind);
}

/**
 * Terminal hooks are optional. Launch can wrap view.start(plan). readBinding returns
 * {sessionId, verified, ended} from native evidence, or the last session without a PTY.
 * nativeEvidence can amend an attempt-tagged registry record. spawnEnv returns {env, prefix}.
 * attachTerminal can return a disposable. Composer launch requires deliverPrompt.
 */
const hooks = ["parse", "readBinding", "nativeEvidence", "launch", "spawnEnv",
  "attachTerminal", "legacyModes", "recoverBindings", "deliverPrompt", "saveImage",
  "liveState", "pendingState", "screenState", "tabInfo", "mirrorBound",
  "mirrorTarget", "readDialog", "answerDialog", "screenCommand", "commandOutput", "imageArgument", "emptyPrompt", "revealResume", "awaitResume", "mailLaunch", "mailLimit"];

export const terminalSettings = Object.freeze(["bin", "args", "env", "preview", "home"]);

export function registerAgentAdapter(kind, adapter) {
  const { launch } = getAgent(kind);
  const mode = mailDelivery(kind);
  if (!launch?.modes.length || !adapter || hooks.some(name => name in adapter && typeof adapter[name] !== "function")
      || ["verifyBeforeInput", "provisionalResume", "requireKnownScreen", "previewDialog", "multiDialog", "restoreCandidate", "awaitLaunch"].some(name => name in adapter && typeof adapter[name] !== "boolean")
      || ["promptMarker", "closeMessage"].some(name => name in adapter && (typeof adapter[name] !== "string" || !adapter[name]))
      || !!adapter.promptMarker !== !!adapter.emptyPrompt
      || !!adapter.screenCommand !== !!adapter.commandOutput
      || !!adapter.revealResume !== !!adapter.awaitResume
      || mode === "terminal" && typeof adapter.mailLaunch !== "function"
      || mode === "service" && (typeof adapter.mailService !== "string" || !adapter.mailService.trim())
      || mode === "none" && ["mailLaunch", "mailLimit", "mailService"].some(name => name in adapter)
      || launch.prompt === "composer" && typeof adapter.deliverPrompt !== "function") {
    throw new Error(`Invalid terminal adapter for agent ${kind}`);
  }
  const settings = adapter.settings;
  if (settings !== undefined && (!settings || typeof settings !== "object" || Array.isArray(settings)
      || (Object.hasOwn(settings, "fields") && (!Array.isArray(settings.fields)
        || settings.fields.some(field => !terminalSettings.includes(field))))
      || (Object.hasOwn(settings, "integrations") && (!Array.isArray(settings.integrations)
        || settings.integrations.some(item => item?.agent !== kind || !item.id || !item.file
          || ["read", "create", "change", "removable"].some(key => typeof item[key] !== "function")))))) {
    throw new Error(`Invalid settings adapter for agent ${kind}`);
  }
  if (adapters.has(kind)) throw new Error(`Duplicate adapter for agent ${kind}`);
  adapters.set(kind, Object.freeze({ ...adapter, icon: adapter.icon || "terminal",
    paletteId: adapter.paletteId || `new-${kind}-session` }));
}

export function supportsTerminal(kind) {
  return Boolean(registry.get(kind)?.launch?.modes.length);
}

export function canRestoreTerminal(kind) {
  if (supportsTerminal(kind)) return true;
  console.error("AI Session Atlas: could not restore an agent tab", kind);
  return false;
}

export function validJobId(kind, jobId) {
  return typeof jobId === "string" && jobs.get(kind)?.exec(jobId)?.[0] === jobId;
}

export function getAgentAdapter(kind) {
  return adapters.get(kind);
}

export function idPattern(kind) {
  getAgent(kind);
  return patterns.get(kind);
}

export function validId(kind, sid) {
  getAgent(kind);
  return typeof sid === "string" && matchers.get(kind).exec(sid)?.[0] === sid;
}
