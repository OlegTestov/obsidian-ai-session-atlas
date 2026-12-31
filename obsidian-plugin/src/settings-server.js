// Catalog server settings (config.json).
import { Notice } from "obsidian";
import defaultDomains from "../../atlas/default-domains.json";
import runnableBackends from "../../atlas/ai_backends.json";
import { agentAISettings, manualAgentChoice, validProviderModel } from "./settings-model";
import * as F from "./config-form";
import { LANGUAGES } from "./i18n";
import { agentKinds, getAgent } from "./agent-registry";
import { pathWarnings, validateLines, validatePrefixes } from "./settings-validation";
import { definition, group, textDefinition, focusLink } from "./settings-fields";

const hasBackend = kind => runnableBackends.includes(getAgent(kind).ai_backend);
const AI_AGENTS = ["auto", ...agentKinds.filter(hasBackend)];
const MANUAL_AGENTS = agentKinds.filter(kind => hasBackend(kind) || runnableBackends.includes(getAgent(kind).manual_ai_backend));

function settingsPage(tab, key, items) {
  return { type: "page", id: key, name: tab.plugin.t(key), desc: tab.plugin.t(key + ".desc"), items };
}

function catalogDefinitions(tab) {
  const { plugin } = tab, cfg = () => plugin.readServerConfig() || {};
  const t = (key, vars) => plugin.t(key, vars);
  const save = changes => plugin.writeServerConfig(changes);
  const folders = (field, rows) => ({
    rows, placeholder: t(field + ".placeholder"),
    hint: value => {
      const vaults = field === "cfg.vaults";
      const names = vaults ? (cfg().vaults ?? []).filter(v => v?.id && v.path && v.id !== v.path.replace(/\/+$/, "").split("/").pop())
        .map(({ path, id }) => path + " · ID " + id) : [];
      return [vaults && t("cfg.paths"), t(field + ".desc"), ...names,
        !vaults && !cfg().workspace_roots && t("cfg.defaults"), pathWarnings(value, t)].filter(Boolean).join("\n");
    },
  });
  const [vaults, roots, domains, rules, tickets] = [
    textDefinition(tab, "cfg.vaults", () => F.vaultsToText(cfg().vaults),
      v => save({ vaults: F.textToVaults(v, cfg().vaults) }), folders("cfg.vaults", 2)),
    textDefinition(tab, "cfg.roots", () => F.listToText(cfg().workspace_roots || ["~/Code", "~/Projects", "~/Developer", "~/src"]),
      v => save({ workspace_roots: F.textToList(v) }), folders("cfg.roots", 3)),
    textDefinition(tab, "cfg.domains", () => {
      const { domains } = cfg();
      return domains === undefined ? defaultDomains.map(({ id }) => `${id} — ${t(`cfg.domains.default.${id}`)}`).join("\n")
        : F.domainsToText(domains);
    },
      v => { save({ domains: F.textToDomains(v) }); tab.openCycle?.checkRules?.(); },
      { rows: 4, check: value => validateLines(value, "domains", t) }),
    textDefinition(tab, "cfg.rules", () => F.rulesToText(cfg().vault_domain_rules),
      v => save({ vault_domain_rules: F.textToRules(v) }), {
        rows: 2, hint: () => t("cfg.rules.desc") + "\n" + t("cfg.overlap"),
        check: (value, saved) => validateLines(value, "rules", t, cfg().domains ?? defaultDomains, saved),
        decorate(setting, text) {
          const cycle = tab.openCycle;
          cycle.checkRules = () => {
            const value = text.getValue();
            setting.setErrorMessage(validateLines(value, "rules", t, cfg().domains ?? defaultDomains,
              value === F.rulesToText(cfg().vault_domain_rules)) || null);
          };
          return () => { delete cycle.checkRules; };
        },
      }),
    textDefinition(tab, "cfg.tickets", () => F.prefixesToText(cfg().ticket_prefixes),
      v => save({ ticket_prefixes: F.textToPrefixes(v) }), { placeholder: "ABC, OPS", check: value => validatePrefixes(value, t) }),
  ];
  return group(tab, "cfg.heading", [
    settingsPage(tab, "cfg.locationsPage", [vaults, roots]),
    settingsPage(tab, "cfg.domainsPage", [domains, rules]),
    tickets,
  ]);
}

const INSTALL_PAGES = {
  claude: "https://code.claude.com/docs/en/setup",
  codex: "https://developers.openai.com/codex/cli",
  antigravity: "https://antigravity.google/docs/install/?tab=cli",
};

/** Shown only while no agent can run the AI features: what to install, and a second look. */
function aiSetup(tab, watchIndex) {
  const { plugin } = tab, t = key => plugin.t(key);
  return definition(tab, "ai.setup", "ai.setup.desc", setting => {
    setting.settingEl.addClass("session-atlas-ai-setup", "session-atlas-hidden");
    for (const [kind, url] of Object.entries(INSTALL_PAGES)) {
      setting.addButton(button => button.setButtonText(getAgent(kind).label).onClick(() => window.open(url)));
    }
    setting.addButton(button => button.setButtonText(t("ai.setup.check")).setCta().onClick(async () => {
      button.setDisabled(true);
      plugin.shellInfo = plugin.shellProbePending = null;      // a new program: ask the login shell again
      await plugin.detectAgents();
      plugin.writeServerConfig();
      const { data } = await plugin.atlasRequest("GET", "/api/index-status").catch(() => ({}));
      new Notice(t(data?.ai_ready?.classify ? "ai.setup.found" : "ai.setup.missing"));
      button.setDisabled(false);
      return tab.refresh();
    }));
    return watchIndex(info => {
      const waiting = info?.ai_ready?.classify === false && (plugin.readServerConfig() || {}).llm_enabled !== false;
      setting.settingEl.classList.toggle("session-atlas-hidden", !waiting);
    });
  });
}

function aiDefinitions(tab, watchIndex) {
  const { plugin } = tab, cfg = () => plugin.readServerConfig() || {};
  const t = (key, vars) => plugin.t(key, vars);
  const save = changes => plugin.writeServerConfig(changes);
  const availableManual = () => ["same", ...MANUAL_AGENTS.filter(kind => {
    const model = getAgent(kind).aiModels?.find(field => field.providerModel);
    return hasBackend(kind) || model && validProviderModel(agentAISettings(cfg(), kind)[model.key]);
  })];
  const inherited = (label, kind) => kind && AI_AGENTS.includes(kind) && kind !== "auto"
    ? label + " · " + getAgent(kind).label : label;
  const dropdown = (key, name, choices, get, label) => {
    const current = get();
    const offered = choices();
    const options = Object.fromEntries(offered.map(choice => [choice, label(choice)]));
    if (!offered.includes(current)) {
      options[""] = plugin.t("ai.agent.invalid", { value: JSON.stringify(current?.invalid ?? current) });
    }
    return {
      name: t(name), desc: [t(name + ".desc"),
        key === "manual_ai_agent" && MANUAL_AGENTS.some(kind => !offered.includes(kind)) && t("ai.openCodeHint")].filter(Boolean).join(" "),
      control: tab.bind(key, "dropdown", () => choices().includes(get()) ? get() : "", value => {
        if (choices().includes(value) && value !== get()) {
          save({ [key]: value });
          if (key === "ai_agent") return tab.refresh?.();
        }
      }, { options }),
    };
  };
  return group(tab, "ai.heading", [
    serverField(tab, { key: "llm_enabled", label: "ai.enabled", toggle: true, default: true }),
    aiSetup(tab, watchIndex),
    dropdown("ai_agent", "ai.agent", () => AI_AGENTS, () => {
      const choice = cfg().ai_agent;
      const emptyContainer = choice && typeof choice === "object" && Object.keys(choice).length === 0;
      return !choice || emptyContainer ? "auto" : choice;
    }, choice => choice === "auto" ? t("ai.agent.auto") : getAgent(choice).label),
    dropdown("manual_ai_agent", "ai.manualAgent", availableManual, () => manualAgentChoice(cfg()),
      choice => choice === "same" ? inherited(t("ai.manualAgent.same"), cfg().ai_agent) : getAgent(choice).label),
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
        }, {
          rows: 3,
          hint: value => {
            // resolve.classify_path treats a lone dotted component as a possible file.
            const ids = F.textToList(value).filter(item => !item.startsWith("vault:") && item.includes("."));
            return [t("cfg.sensitive.desc"), t("cfg.sharedId"), t("cfg.overlap"),
              ids.length && t("cfg.dotted", { id: ids.join(", ") })].filter(Boolean).join("\n");
          },
          check: (value, saved) => validateLines(value, "sensitive", t, undefined, saved),
        }),
    ]),
    definition(tab, "ai.classification", "setup.checking", setting => watchIndex(info => {
      const auto = info?.auto_classify;
      if (typeof auto?.enabled !== "boolean") {
        setting.setDesc(t("ai.classification.unavailable"));
        return;
      }
      const enabled = cfg().llm_enabled !== false;
      const change = auto.enabled && enabled && auto.agent_change;
      const paused = !enabled ? t("ai.classification.disabled") : change ? t("ai.changed", change) : auto.paused;
      const state = !auto.enabled ? "off" : paused ? "paused" : "on";
      const next = Date.parse(auto.next_run);
      const count = auto.max_per_run ?? 8, minutes = auto.interval_minutes ?? 60;
      const locale = t("ai.locale");
      const number = new Intl.PluralRules(LANGUAGES.includes(locale) ? locale : "en");
      const units = (noun, n) => t("ai." + noun + "." + number.select(n));
      const text = [
        state === "paused" && paused,
        t("ai.classification." + state, state === "on" ? { agent: auto.agent || "Atlas" } : undefined),
        t("ai.hourly", { count, minutes, sessions: units("sessions", count), period: units("period", minutes) }),
        state === "on" && Number.isFinite(next) && t("ai.next", { time: new Date(next).toLocaleTimeString([], {
          hour: "2-digit", minute: "2-digit",
        }) }),
        !change && t("ai.classification.desc"),
      ].filter(Boolean).join(" ");
      setting.setDesc(text);
      const open = tab.openCycle?.openCatalog;
      if (open && !open.disabled) focusLink(setting.descEl, text, t(change ? "ai.openInline" : "ai.open"), () => open);
    })),
  ]);
}

export function serverField(tab, spec, kind) {
  const { plugin } = tab;
  const { key } = spec;
  const config = () => plugin.readServerConfig() || {};
  const get = () => kind ? agentAISettings(config(), kind)[key] : config()[key];
  const changes = value => {
    const agents = config().agents;
    const row = agents?.[kind];
    return kind
      ? { agents: { ...agents, [kind]: { ...row, ai: { ...row?.ai, [key]: value } } } }
      : { [key]: value };
  };
  const save = value => {
    plugin.writeServerConfig(changes(value));
    if (key === "llm_enabled" && tab.openCycle) return tab.refresh();
  };
  const t = (key, vars) => plugin.t(key, vars);
  const label = spec.label;
  const aliases = spec.aliases;
  if (spec.toggle) return {
    name: plugin.t(label), desc: plugin.t(label + ".desc"), aliases,
    control: tab.bind(kind ? kind + ".ai." + key : key, "toggle", () => get() ?? spec.default ?? false, save),
  };
  if (spec.providerModel) return {
    ...textDefinition(tab, label, get, save, {
      placeholder: t("ai.openCodeModel.placeholder"), normalize: value => value.trim(),
      decorate: setting => { setting.settingEl.addClass("session-atlas-path"); },
      hint(raw) {
        const value = raw.trim();
        const hint = t(label + ".desc");
        if (value && !validProviderModel(value)) return hint;
        const before = manualAgentChoice(config());
        const after = manualAgentChoice({ ...config(), ...changes(value) });
        if (after === before) return hint;
        const effect = after === "same" ? t("ai.switchBack") : t("ai.switch", { agent: getAgent(after).label });
        return { desc: t("ai.skip"), warning: effect + " " + t("settings.editHint") };
      },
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
      desc: spec.legacy?.includes(".") ? key === "classification" ? "ai.model.desc" : null : label + ".desc", validate,
      hint: label !== "ai.codexModel" ? undefined : raw => {
        const [model, effort] = raw.trim().split(/\s+/);
        // Keep this display in sync with codex_exec.argv, including its model exception.
        const mapped = model !== "gpt-6.2-sol" && ["max", "xhigh"].includes(effort);
        return [t(label + ".desc"), mapped && t("ai.effortHigh")].filter(Boolean).join(" ");
      },
      placeholder: spec.fallback?.join(" "),
    }),
    aliases,
  };
}

export { catalogDefinitions, aiDefinitions };
