import { Notice } from "obsidian";
import { agentKinds, getAgent, getAgentAdapter } from "./agent-registry";
import { agentSettingsStatus, resolverProblem } from "./agent-resolver";
import { absoluteAgentHome, configuredAgentHome } from "./agent-home";
import { agentSetting, restoreAgentSetting, setAgentSetting } from "./settings-model";
import { validateCommand } from "./settings-validation";
import { previewAgentLaunch } from "./settings-preview";
import { adoptIntegrations, integrationLocations } from "./integrations";
import { environmentDefinitions } from "./settings-environment";
import { integrationDefinitions } from "./settings-integrations";
import { serverField } from "./settings-server";
import { restartCatalog, rescanCatalog } from "./settings-status";
import { commandDefinition, homeDefinition } from "./settings-launch";
import { definition, disclosure, group, searchAliases, shortPath, textDefinition } from "./settings-fields";

function refreshOverview(tab, cycle) {
  if (!cycle || cycle !== tab.openCycle || tab.agentPageOpen) return;
  const active = tab.containerEl?.ownerDocument.activeElement;
  // Discovery can finish while the user is following the outage link to Restart.
  if (active?.matches("input, textarea, .session-atlas-status a, .session-atlas-recovery button") && tab.containerEl.contains(active)) {
    active.addEventListener("blur", () => queueMicrotask(() => refreshOverview(tab, cycle)), { once: true });
    return;
  }
  void tab.refresh(cycle);
}

export function agentDefinitions(tab) {
  const { plugin } = tab;
  const t = (key, vars) => plugin.t(key, vars);
  const pages = agentKinds.map(kind => agentPage(tab, kind));
  const refresh = async force => {
    const cycle = tab.openCycle;
    if (!cycle || cycle.checkedAgents && !force) return;
    cycle.checkedAgents = true;
    await Promise.all(pages.map(page => page.check()));
    refreshOverview(tab, cycle);
  };
  return {
    ...group(tab, "settings.agentsHeading", pages.map(({ check: _check, ...page }) => page)),
    extraButtons: [button => {
      button.setIcon("refresh-cw").setTooltip(t("agentSettings.recheckAll")).onClick(() => refresh(true));
      button.extraSettingsEl?.addClass("session-atlas-section-action");
      button.extraSettingsEl?.createSpan({ text: t("agentSettings.recheckAll") });
      // Obsidian invokes this callback when the Agents heading is mounted in the main tab.
      queueMicrotask(() => { void refresh(false); });
    }],
  };
}

function restartForHome(tab, kind) {
  const { plugin } = tab;
  const pending = tab.homesToReindex ??= new Set();
  pending.add(kind);
  return tab.restartingForHome ??= (async () => {
    try {
      while (pending.size) {
        const agents = [...pending];
        pending.clear();
        await plugin.restartingCatalog;
        await plugin.startingServer;
        if (plugin.serverProcess) {
          if (!await restartCatalog(plugin)) continue;
        } else if ((await plugin.healthInfo())?.app !== "session-atlas") {
          new Notice(plugin.t("setup.reindexNextStart"));
          continue;
        }
        for (const agent of agents) await rescanCatalog(plugin, agent);
      }
    } finally {
      tab.restartingForHome = null;
    }
  })();
}

function statusProblem(result) {
  return result?.error || result?.problem || result?.service?.error || result?.service?.problem || result?.integration;
}

function detection(t, setting, result) {
  const method = result.method === "bundled" ? t("agentSettings.bundled")
    : result.method && t("agentSettings.method." + result.method);
  const version = result.version || (result.path && t(result.override ? "agentSettings.customUnknown" : "agentSettings.versionUnknown"));
  setting.setDesc([result.path ? t("setup.found") : t("agentSettings.notFound"), version, method].filter(Boolean).join(" · "));
  const details = disclosure(setting.descEl, t("agentSettings.details"));
  for (const text of [
    result.method === "login shell" && result.path ? t("agentSettings.pathSource", { path: result.path }) : result.path,
    result.service && result.version && t("agentSettings.programVersion", { version: result.version }),
    result.service?.version && t("agentSettings.serviceVersion", { version: result.service.version }),
    result.interpreter && t("agentSettings.interpreter", { path: result.interpreter }),
    result.home && t("agentSettings.homePath", { path: result.home }),
    result.alternatives?.length && t("agentSettings.alternatives", { paths: result.alternatives.join(", ") }),
    t("agentSettings.checked", { time: result.checked }),
  ].filter(Boolean)) details.createDiv({ text });
}

function agentPage(tab, kind) {
  const { plugin } = tab;
  const { label, aiModels } = getAgent(kind);
  const spec = getAgentAdapter(kind)?.settings ?? {};
  const supports = key => spec.fields?.includes(key);
  const t = (key, vars) => plugin.t(key, vars);
  const read = key => agentSetting(plugin.settings, plugin.readServerConfig(), kind, key);
  const state = tab.agentStates.get(kind) ?? { listeners: new Set(), generation: 0 };
  tab.agentStates.set(kind, state);
  const watch = fn => {
    state.listeners.add(fn);
    fn();
    return () => state.listeners.delete(fn);
  };
  const publish = () => { for (const fn of state.listeners) fn(); };
  const check = async (updateOverview = false) => {
    if (!supports("bin") && !supports("home")) return;
    const cycle = tab.openCycle;
    const generation = ++state.generation;
    state.checking = true;
    publish();
    let result;
    try { result = await agentSettingsStatus(plugin, kind); }
    catch { result = { error: t("agentSettings.resolveFailed") }; }
    if (generation !== state.generation) return;
    const drift = spec.integrations?.flatMap(item => integrationLocations(plugin, item))
      .find(location => location.record && !["ours", "inert"].includes(location.state));
    if (drift) result.integration = t("integration.changed");
    state.result = { ...result, checked: new Date().toLocaleTimeString([], {
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }) };
    state.checking = false;
    publish();
    if (updateOverview) refreshOverview(tab, cycle);
  };
  async function save(key, value) {
    const cycle = tab.openCycle;
    if (key === "home" && spec.integrations?.length) await adoptIntegrations(plugin);
    const runningHome = key === "home" && configuredAgentHome({}, plugin.readServerConfig(), kind);
    const previous = plugin.settings.agentSettings;
    await tab.saveEdit(settings => setAgentSetting(settings, kind, key, value));
    try {
      if (key === "bin" || key === "home") plugin.writeServerConfig();
      if (key === "args") plugin.writeAgentArgs();
    } catch (error) {
      if (restoreAgentSetting(plugin.settings, kind, key, value, previous)) await tab.save();
      throw error;
    }
    // A profile row closes over its file. Replace it as soon as the new home is saved.
    if (key === "home" && spec.integrations?.length && tab.agentPageOpen === kind) void tab.refresh(cycle);
    if (key === "home" && absoluteAgentHome(runningHome) !== absoluteAgentHome(value)) {
      const refresh = () => check(true);
      void restartForHome(tab, kind).then(refresh, refresh);
    } else if (key === "home" || key === "bin") {
      tab.refreshDomState();
      void check(true);
    } else {
      publish();
    }
  }
  const onDraft = (cycle, id, pending, rejected) => {
    const edits = cycle.launchEdits ??= new Map();
    if (pending) edits.set(id, rejected);
    else if (!edits.delete(id)) return;
    if (tab.openCycle === cycle) publish();
  };
  const enabled = () => plugin.agentEnabled(kind);
  const rows = [
    { name: t("agentSettings.enabled"), desc: t("settings.agent.desc"), control: tab.bind(
      kind + ".enabled", "toggle", enabled, async value => {
        await tab.saveEdit(settings => { settings.agents = { ...settings.agents, [kind]: value }; });
        plugin.refreshAgentButtons();
        if (spec.hideIntegrationInstallWhenOff) await tab.refresh();
      }) },
    definition(tab, "agentSettings.status", null, setting => {
      tab.agentPageOpen = kind;
      const { openCycle } = tab;
      const clean = watch(() => {
        if (state.checking || !state.result) setting.setDesc(t("setup.checking"));
        else detection(t, setting, state.result);
        setting.setErrorMessage?.(state.checking ? null : resolverProblem(t, statusProblem(state.result)));
      });
      if (supports("bin") || supports("home")) setting.addButton(button =>
        button.setButtonText(t("agentSettings.recheck")).onClick(() => check(true)));
      void check(true);
      return () => {
        clean();
        if (tab.agentPageOpen === kind) tab.agentPageOpen = null;
        queueMicrotask(() => refreshOverview(tab, openCycle));
      };
    }),
  ];
  if (supports("bin")) rows.push({
    ...textDefinition(tab, "agentSettings.command", () => read("bin"), value => save("bin", value), {
      id: kind + ".bin", desc: "agentSettings.command.desc", normalize: value => value.trim(),
      decorate: (setting, text) => watch(() => {
        setting.settingEl.addClass("session-atlas-path");
        text.setPlaceholder(shortPath(state.result?.auto?.path) || t("settings.automatic"));
      }),
      onDraft, validate: value => validateCommand(value, t),
    }),
    aliases: [label, ...searchAliases("command")],
  }, {
    name: t("agentSettings.reset"), visible: () => !!read("bin"), searchable: false,
    action: async () => {
      await tab.flushText(tab.openCycle);
      try {
        await save("bin", "");
        tab.openCycle?.failedText.delete(kind + ".bin");
        tab.openCycle?.launchEdits?.delete(kind + ".bin");
      }
      catch (error) { new Notice(t("settings.saveFailed", { error: error?.message ?? String(error) })); }
      await tab.refresh();
    },
  });
  if (supports("args")) rows.push({
    ...textDefinition(tab, "agentSettings.args", () => read("args"), value => save("args", value), {
      onDraft, placeholder: spec.argsExample,
      decorate: setting => { setting.settingEl.addClass("session-atlas-path"); },
      id: kind + ".args", desc: "agentSettings.args." + kind, normalize: value => value.replace(/[\r\n]+/g, " ").trim(),
      validate: async value => {
        if (value === (read("args") ?? "")) return;
        try {
          const result = await previewAgentLaunch(plugin, kind, value);
          if (result.invalid && result.error) return result.error;
          if (!result.error && !result.invalid) return;
        } catch { /* A missing helper cannot validate a draft. */ }
        return t("agentSettings.checkFailed");
      },
    }),
    aliases: [label, ...searchAliases("args")],
  });
  if (supports("env")) rows.push(environmentDefinitions(tab, kind, () => read("env") ?? [],
    value => save("env", value), spec.envHint));
  const launchDetails = [];
  if (supports("preview")) launchDetails.push(commandDefinition(tab, kind, read, state, watch));
  if (supports("home")) launchDetails.push(homeDefinition(tab, kind, spec, read, save, state, watch));
  if (launchDetails.length) rows.push(group(tab, "agentSettings.launchDetails", launchDetails));
  const agentField = field => serverField(tab, { ...field, aliases: [label, ...(field.aliases ?? [])] });
  const installable = !spec.hideIntegrationInstallWhenOff || enabled();
  const integrations = (spec.integrations ?? []).flatMap(item => integrationDefinitions(tab, item, installable));
  if (integrations.length) rows.push(group(tab, "agentSettings.integrations", integrations));
  if (spec.limits) rows.push(group(tab, "agentSettings.subscription", [agentField(spec.limits)]));
  if (aiModels?.length) rows.push(group(tab, "agentSettings.models", aiModels.map(field =>
    serverField(tab, { ...field, aliases: [label] }, kind))));
  return {
    type: "page", id: "agent-" + kind, name: label, items: rows, check,
    desc: resolverProblem(t, statusProblem(state.result)) ?? undefined,
    displayValue: () => {
      const version = state.result?.service?.version ?? state.result?.version;
      if (plugin.settings.agents?.[kind] === false || state.result?.path && !enabled()) {
        return version ? t("agentSettings.hiddenVersion", { version }) : t("agentSettings.off");
      }
      if (state.result && !state.result.path) return t("agentSettings.notFound");
      if (!supports("bin") && !supports("home")) return t(enabled() ? "agentSettings.on" : "agentSettings.off");
      if (state.checking || !state.result) return t("setup.checking");
      return version ? t("agentSettings.onVersion", { version }) : t("agentSettings.on");
    },
    status: () => enabled() && state.result && (!state.result.path || statusProblem(state.result)) ? "warning" : null,
  };
}
