import { Notice } from "obsidian";
import { agentKinds, getAgent, getAgentAdapter } from "./agent-registry";
import { agentSettingsStatus, resolverProblem } from "./agent-resolver";
import { absoluteAgentHome, configuredAgentHome } from "./agent-home";
import { agentSetting, setAgentSetting } from "./settings-model";
import { previewAgentLaunch } from "./settings-preview";
import { adoptIntegrations, integrationLocations } from "./integrations";
import { environmentDefinitions } from "./settings-environment";
import { integrationDefinitions } from "./settings-integrations";
import { serverField } from "./settings-server";
import { restartCatalog, rescanCatalog } from "./settings-status";
import { definition, group, textDefinition } from "./settings-fields";

function refreshOverview(tab, cycle) {
  if (!cycle || cycle !== tab.openCycle || tab.agentPageOpen) return;
  const input = tab.containerEl?.ownerDocument.activeElement;
  if (input?.matches("input, textarea") && tab.containerEl.contains(input)) {
    input.addEventListener("blur", () => queueMicrotask(() => refreshOverview(tab, cycle)), { once: true });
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

function statusDetails(t, result) {
  if (!result) return t("setup.checking");
  const installation = result.method === "bundled" ? t("agentSettings.bundled")
    : t("agentSettings.method." + result.method);
  return [
    result.path ? t("setup.found") : t("agentSettings.notFound"),
    result.version || (result.path && t(result.override ? "agentSettings.customUnknown" : "agentSettings.versionUnknown")),
    result.path, result.method && installation,
    result.service?.version && t("agentSettings.serviceVersion", { version: result.service.version }),
    result.interpreter && t("agentSettings.interpreter", { path: result.interpreter }),
    result.home && t("agentSettings.homePath", { path: result.home }),
    result.alternatives?.length && t("agentSettings.alternatives", { paths: result.alternatives.join(", ") }),
    t("agentSettings.checked", { time: result.checked }),
  ].filter(Boolean).join(" · ");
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
    catch { result = { error: "Agent resolver could not complete." }; }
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
    if (key === "home" && spec.integrations?.length) await adoptIntegrations(plugin);
    const runningHome = key === "home" && configuredAgentHome({}, plugin.readServerConfig(), kind);
    const previous = plugin.settings.agentSettings;
    setAgentSetting(plugin.settings, kind, key, value);
    let persisted = false;
    try {
      await tab.save();
      persisted = true;
      if (key === "bin" || key === "home") plugin.writeServerConfig();
      if (key === "args") plugin.writeAgentArgs();
    } catch (error) {
      const current = plugin.settings.agentSettings;
      if (current[kind]?.[key] === value) {
        const restored = { ...current, [kind]: { ...current[kind] } };
        if (Object.hasOwn(previous?.[kind] ?? {}, key)) restored[kind][key] = previous[kind][key];
        else delete restored[kind][key];
        if (!Object.keys(restored[kind]).length) delete restored[kind];
        plugin.settings.agentSettings = Object.keys(restored).length ? restored : previous;
        if (persisted) await tab.save();
      }
      throw error;
    }
    if (key === "home" && absoluteAgentHome(runningHome) !== absoluteAgentHome(value)) {
      const refresh = () => check(true);
      void restartForHome(tab, kind).then(refresh, refresh);
    } else if (key === "home" || key === "bin") {
      void check(true);
    } else {
      publish();
    }
  }
  const decoratePath = (key, hint) => (setting, text) => watch(() => {
    const auto = state.result?.auto;
    const value = key === "bin" ? auto?.path : auto?.autoHome ?? auto?.home;
    text.setPlaceholder(t(value ? "agentSettings.autoDetected" : "settings.automatic"));
    setting.setDesc(t(value && !read(key) ? hint + ".detected" : hint));
  });
  const enabled = () => plugin.agentEnabled(kind);
  const rows = [
    definition(tab, "agentSettings.status", null, setting => {
      tab.agentPageOpen = kind;
      const { openCycle } = tab;
      const clean = watch(() => {
        setting.setDesc(state.checking ? t("setup.checking") : statusDetails(t, state.result));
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
    { name: t("agentSettings.enabled"), desc: t("settings.agent.desc"), control: tab.bind(
      kind + ".enabled", "toggle", enabled, async value => {
        await tab.saveSetting("agents", { ...plugin.settings.agents, [kind]: value });
        plugin.refreshAgentButtons();
        if (spec.hideIntegrationInstallWhenOff) await tab.refresh();
      }) },
  ];
  if (supports("bin")) rows.push({
    ...textDefinition(tab, "agentSettings.command", () => read("bin"), value => save("bin", value), {
      id: kind + ".bin", desc: "agentSettings.command.desc", normalize: value => value.trim(),
      decorate: decoratePath("bin", "agentSettings.command.desc"),
      validate: value => value && !/^(?:[A-Za-z0-9_][A-Za-z0-9_.+-]*|(?:~\/|\/)[^\r\n\0]*)$/u.test(value)
        ? t("agentSettings.commandInvalid") : undefined,
    }),
    aliases: [label, "command", "path", "binary", "executable", "CLI", "команда", "путь"],
  }, {
    name: t("agentSettings.reset"), visible: () => !!read("bin"), searchable: false,
    action: async () => {
      await tab.flushText(tab.openCycle);
      try { await save("bin", ""); }
      catch (error) { new Notice(t("settings.saveFailed", { error: error?.message ?? String(error) })); }
      await tab.refresh();
    },
  });
  if (supports("args")) rows.push({
    ...textDefinition(tab, "agentSettings.args", () => read("args"), value => save("args", value), {
      id: kind + ".args", desc: "agentSettings.nextLaunch", normalize: value => value.replace(/[\r\n]+/g, " ").trim(),
      validate: async value => {
        if (value === (read("args") ?? "")) return;
        const result = await previewAgentLaunch(plugin, kind, value).catch(() => ({}));
        if (result.reserved) return result.error;
      },
    }),
    aliases: [label, "arguments", "flags", "args", "options", "аргументы", "флаги"],
  });
  if (supports("env")) rows.push(environmentDefinitions(tab, kind, () => read("env") ?? [],
    value => save("env", value), spec.envHint));
  const launchDetails = [];
  if (supports("preview")) launchDetails.push(definition(tab, "agentSettings.preview", "agentSettings.preview.desc", setting => {
    const cwd = plugin.getVaultPath?.() || "<project folder>";
    const code = setting.descEl.createEl("code", { cls: "session-atlas-command-preview" });
    const details = setting.descEl.createEl("details", { cls: "session-atlas-command-details" });
    details.createEl("summary", { text: t("agentSettings.previewFull") });
    const full = details.createEl("code", { cls: "session-atlas-command-full" });
    details.hidden = true;
    let text = "", generation = 0;
    setting.addButton(button => button.setButtonText(t("agentSettings.copy")).onClick(() => {
      if (text) void code.ownerDocument.defaultView.navigator.clipboard.writeText(text);
    }));
    const stop = watch(async () => {
      const current = ++generation;
      const detected = state.result;
      if (!detected || state.checking) return;
      const result = detected.error ? { error: resolverProblem(t, detected.error) }
        : await previewAgentLaunch(plugin, kind, read("args") ?? "", detected, cwd).catch(() => ({ error: t("agentSettings.previewFailed") }));
      if (current !== generation) return;
      code.empty();
      text = "";
      details.hidden = true;
      full.setText("");
      if (result.error) {
        code.setText(result.error);
        setting.setErrorMessage?.(result.error);
        return;
      }
      if (!result.parts?.length) {
        setting.setErrorMessage?.(t("agentSettings.previewFailed"));
        return;
      }
      setting.setErrorMessage?.(null);
      for (const { text: part, display, atlas } of result.parts) {
        code.createSpan({ text: display ?? part, cls: atlas ? "session-atlas-command-owned" : "" });
        text += part;
      }
      if (result.parts.some(part => part.display)) {
        full.setText(text);
        details.hidden = false;
      }
      const names = (read("env") ?? []).map(row => row.name);
      if (names.length) code.createDiv({ text: t("agentSettings.previewEnv", { names: names.join(", ") }) });
    });
    return () => { generation++; stop(); };
  }));
  const homeHint = spec.homeHint ?? "agentSettings.home.desc";
  if (supports("home")) launchDetails.push({
    ...textDefinition(tab, "agentSettings.home", () => read("home"), value => save("home", value), {
      id: kind + ".home", desc: homeHint, normalize: value => value.trim(),
      decorate: decoratePath("home", homeHint),
      validate: async value => {
        if (value === read("home")) return;
        if (value && !/^(?:~\/|\/)[^\r\n\0]*$/u.test(value)) return t("agentSettings.homeInvalid");
        const result = await agentSettingsStatus(plugin, kind, value).catch(() => ({ error: "Agent resolver could not complete." }));
        return resolverProblem(t, result.error);
      },
    }),
    aliases: [label, "data folder", "sessions", "history", "сессии", "история"],
  });
  if (launchDetails.length) rows.push(group(tab, "agentSettings.launchDetails", launchDetails));
  const agentField = field => serverField(tab, { ...field, aliases: [label, ...(field.aliases ?? [])] });
  const installable = !spec.hideIntegrationInstallWhenOff || enabled();
  const integrations = [...(spec.integrations ?? []).flatMap(item => integrationDefinitions(tab, item, installable)),
    ...(spec.limits ? [agentField(spec.limits)] : [])];
  if (integrations.length) rows.push(group(tab, "agentSettings.integrations", integrations));
  if (aiModels?.length) rows.push(group(tab, "agentSettings.models", aiModels.map(field =>
    serverField(tab, { ...field, aliases: [label] }, kind))));
  return {
    type: "page", id: "agent-" + kind, name: label, items: rows, check,
    desc: resolverProblem(t, statusProblem(state.result)) ?? undefined,
    displayValue: () => {
      if (plugin.settings.agents?.[kind] === false || state.result?.path && !enabled()) return t("agentSettings.off");
      if (state.result && !state.result.path) return t("agentSettings.notFound");
      if (!supports("bin") && !supports("home")) return t(enabled() ? "agentSettings.on" : "agentSettings.off");
      if (state.checking || !state.result) return t("setup.checking");
      const version = state.result.service?.version ?? state.result.version;
      return version ? t("agentSettings.onVersion", { version }) : t("agentSettings.on");
    },
    status: () => enabled() && state.result && (!state.result.path || statusProblem(state.result)) ? "warning" : null,
  };
}
