// Catalog server settings (config.json).
import defaultDomains from "../../atlas/default-domains.json";
import runnableBackends from "../../atlas/ai_backends.json";
import { agentAISettings, manualAgentChoice, validProviderModel } from "./settings-model";
import * as F from "./config-form";
import { agentKinds, getAgent } from "./agent-registry";
import { automatic, definition, group, textDefinition } from "./settings-fields";

const hasBackend = kind => runnableBackends.includes(getAgent(kind).ai_backend);
const AI_AGENTS = ["auto", ...agentKinds.filter(hasBackend)];
const MANUAL_AGENTS = agentKinds.filter(kind => hasBackend(kind) || runnableBackends.includes(getAgent(kind).manual_ai_backend));

function settingsPage(tab, key, items) {
  return { type: "page", id: key, name: tab.plugin.t(key), items };
}

function catalogDefinitions(tab) {
  const { plugin } = tab, cfg = () => plugin.readServerConfig() || {};
  const t = key => plugin.t(key);
  const save = changes => plugin.writeServerConfig(changes);
  const [vaults, roots, domains, rules, tickets] = [
    textDefinition(tab, "cfg.vaults", () => F.vaultsToText(cfg().vaults),
      v => save({ vaults: F.textToVaults(v, cfg().vaults) }), { rows: 2, placeholder: t("cfg.vaults.placeholder") }),
    textDefinition(tab, "cfg.roots", () => F.listToText(cfg().workspace_roots || ["~/Code", "~/Projects", "~/Developer", "~/src"]),
      v => save({ workspace_roots: F.textToList(v) }), { rows: 3, placeholder: t("cfg.roots.placeholder") }),
    textDefinition(tab, "cfg.domains", () => {
      const { domains } = cfg();
      return domains === undefined ? defaultDomains.map(({ id }) => `${id} — ${t(`cfg.domains.default.${id}`)}`).join("\n")
        : F.domainsToText(domains);
    },
      v => save({ domains: F.textToDomains(v) }), { rows: 4, placeholder: t("cfg.domains.placeholder") }),
    textDefinition(tab, "cfg.rules", () => F.rulesToText(cfg().vault_domain_rules),
      v => save({ vault_domain_rules: F.textToRules(v) }), { rows: 2, placeholder: t("cfg.rules.placeholder") }),
    textDefinition(tab, "cfg.tickets", () => F.prefixesToText(cfg().ticket_prefixes),
      v => save({ ticket_prefixes: F.textToPrefixes(v) }), { placeholder: t("cfg.tickets.placeholder") }),
  ];
  return group(tab, "cfg.heading", [
    settingsPage(tab, "cfg.locationsPage", [vaults, roots]),
    settingsPage(tab, "cfg.domainsPage", [domains, rules]),
    tickets,
  ]);
}

function aiDefinitions(tab, watchIndex) {
  const { plugin } = tab, cfg = () => plugin.readServerConfig() || {};
  const t = key => plugin.t(key);
  const save = changes => plugin.writeServerConfig(changes);
  const availableManual = () => ["same", ...MANUAL_AGENTS.filter(kind => {
    const model = getAgent(kind).aiModels?.find(field => field.providerModel);
    return hasBackend(kind) || model && validProviderModel(agentAISettings(cfg(), kind)[model.key]);
  })];
  const dropdown = (key, name, choices, get, label) => {
    const current = get();
    const options = Object.fromEntries(choices().map(choice => [choice, label(choice)]));
    if (!choices().includes(current)) {
      options[""] = plugin.t("ai.agent.invalid", { value: JSON.stringify(current?.invalid ?? current) });
    }
    return {
      name: t(name), desc: t(name + ".desc"),
      control: tab.bind(key, "dropdown", () => choices().includes(get()) ? get() : "", value => {
        if (choices().includes(value) && value !== get()) save({ [key]: value });
      }, { options }),
    };
  };
  return group(tab, "ai.heading", [
    serverField(tab, { key: "llm_enabled", label: "ai.enabled", toggle: true, default: true }),
    dropdown("ai_agent", "ai.agent", () => AI_AGENTS, () => {
      const choice = cfg().ai_agent;
      const emptyContainer = choice && typeof choice === "object" && Object.keys(choice).length === 0;
      return !choice || emptyContainer ? "auto" : choice;
    }, choice => choice === "auto" ? t("ai.agent.auto") : getAgent(choice).label),
    dropdown("manual_ai_agent", "ai.manualAgent", availableManual, () => manualAgentChoice(cfg()),
      choice => choice === "same" ? t("ai.manualAgent.same") : getAgent(choice).label),
    settingsPage(tab, "cfg.sensitivePage", [
      textDefinition(tab, "cfg.sensitive",
        () => {
          const { vault_areas: areas, projects } = cfg().sensitive || {};
          return F.listToText((areas || []).map(area => "vault:" + area).concat(projects || []));
        },
        v => {
          const items = F.textToList(v);
          save({ sensitive: { vault_areas: items.filter(x => x.startsWith("vault:")).map(x => x.slice(6)),
                               projects: items.filter(x => !x.startsWith("vault:")) } });
        }, { rows: 3, placeholder: plugin.t("cfg.sensitive.placeholder") }),
    ]),
    definition(tab, "ai.classification", "ai.classification.desc", setting => watchIndex(info => {
      const auto = info?.auto_classify;
      const state = typeof auto?.enabled !== "boolean" ? "desc" : !auto.enabled ? "off"
        : auto.paused || cfg().llm_enabled === false ? "paused" : "on";
      setting.setDesc(plugin.t(`ai.classification.${state}`));
    })),
  ]);
}

export function serverField(tab, spec, kind) {
  const { plugin } = tab;
  const { key } = spec;
  const config = () => plugin.readServerConfig() || {};
  const get = () => kind ? agentAISettings(config(), kind)[key] : config()[key];
  const save = value => {
    const agents = config().agents;
    const row = agents?.[kind];
    plugin.writeServerConfig(kind
      ? { agents: { ...agents, [kind]: { ...row, ai: { ...row?.ai, [key]: value } } } }
      : { [key]: value });
  };
  const label = spec.label;
  const aliases = spec.aliases;
  if (spec.toggle) return {
    name: plugin.t(label), desc: plugin.t(label + ".desc"), aliases,
    control: tab.bind(kind ? kind + ".ai." + key : key, "toggle", () => get() ?? spec.default ?? false, save),
  };
  if (spec.providerModel) return {
    ...textDefinition(tab, label, get, save, {
      placeholder: "provider/model", normalize: value => value.trim(),
      validate: value => value && !validProviderModel(value) ? plugin.t("ai.openCodeModel.invalid") : null,
    }),
    aliases,
  };
  const validate = (_, raw) => {
    const [, effort, extra] = raw.trim().split(/\s+/);
    if (extra || effort && !F.EFFORTS.includes(effort)) {
      return plugin.t("ai.model.invalidEffort", { efforts: F.EFFORTS.join(", ") });
    }
  };
  return {
    ...textDefinition(tab, label, () => F.modelToText(get()), value => save(F.textToModel(value, spec.fallback)), {
      desc: spec.legacy?.includes(".") ? "ai.model.desc" : label + ".desc", validate,
      placeholder: spec.placeholder ? plugin.t(spec.placeholder) : automatic(tab, spec.fallback?.join(" ")),
    }),
    aliases,
  };
}

export { catalogDefinitions, aiDefinitions };
