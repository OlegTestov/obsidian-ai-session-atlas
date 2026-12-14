import { ConfirmationModal } from "obsidian";
import { agentSettingsStatus, resolverProblem } from "./agent-resolver";
import { absoluteAgentHome, configuredAgentHome } from "./agent-home";
import { getAgent } from "./agent-registry";
import { previewAgentLaunch } from "./settings-preview";
import { definition, disclosure, searchAliases, shortPath, textDefinition } from "./settings-fields";

function confirmFolder(tab, apply, agent, path) {
  const { plugin } = tab;
  const t = key => plugin.t(key);
  const modal = new ConfirmationModal(tab.app);
  modal.modalEl.addClass("session-atlas-settings");
  modal.setTitle(t("agentSettings.applyTitle"));
  modal.contentEl.createEl("p", { cls: "session-atlas-selectable", text: plugin.t("agentSettings.destination",
    { agent, path: path || t("ai.agent.auto") }) });
  modal.contentEl.createEl("p", { text: t("agentSettings.owned") });
  modal.addCancelButton(t("settings.cancel"));
  modal.addButton(button => button.setButtonText(t("settings.apply")).setCta()
    .onClick(async () => { button.setDisabled(true); await apply(); return false; }));
  modal.open();
}

export function homeDefinition(tab, kind, spec, read, save, state, watch) {
  const { plugin } = tab;
  const { label } = getAgent(kind);
  const t = key => plugin.t(key);
  const desc = spec.homeHint ?? "agentSettings.home.desc";
  return {
    ...textDefinition(tab, "agentSettings.home", () => read("home"), value => save("home", value), {
      id: kind + ".home", desc, normalize: value => value.trim(),
      staged(value, apply) {
        const running = configuredAgentHome({}, plugin.readServerConfig(), kind);
        if (absoluteAgentHome(running) === absoluteAgentHome(value)) return false;
        if (!plugin.serverProcess && !plugin.startingServer && !plugin.restartingCatalog && !tab.restartingForHome) return false;
        confirmFolder(tab, apply, label, absoluteAgentHome(value));
        return true;
      },
      decorate(setting, text, feedback) {
        let active = true;
        const stop = watch(() => {
          const auto = state.result?.auto;
          text.setPlaceholder(shortPath(auto?.autoHome ?? auto?.home) || t("settings.automatic"));
        });
        const describe = up => {
          if (!active) return;
          // An owned catalog has a separate confirmation before restart.
          setting.setDesc(plugin.serverProcess ? t(desc) + " " + t("agentSettings.ownedBrief") : [t(desc), t("agentSettings.chooseApply"),
            t(up ? "agentSettings.external" : "agentSettings.deferred")].join(" "));
          setting.descEl.appendChild(feedback);
        };
        if (plugin.serverProcess) describe(true);
        else void plugin.healthInfo().then(health => describe(health?.app === "session-atlas"), () => describe(false));
        return () => { active = false; stop(); };
      },
      validate: async value => {
        if (value === read("home")) return;
        if (value && !/^(?:~\/|\/)[^\r\n\0]*$/u.test(value)) return t("agentSettings.homeInvalid");
        const result = await agentSettingsStatus(plugin, kind, value).catch(() => ({ error: t("agentSettings.resolveFailed") }));
        return resolverProblem(t, result.error);
      },
    }),
    aliases: [label, ...searchAliases("home")],
  };
}

export function commandDefinition(tab, kind, read, state, watch) {
  const { plugin } = tab;
  const t = (key, vars) => plugin.t(key, vars);
  return definition(tab, "agentSettings.preview", null, setting => {
    const cwd = plugin.getVaultPath?.() || t("agentSettings.cwd");
    const code = setting.descEl.createEl("code", { cls: "session-atlas-command-preview" });
    const details = disclosure(setting.descEl, t("agentSettings.previewFull"), "session-atlas-command-details");
    details.hidden = true;
    const help = details.createDiv();
    const full = details.createEl("code", { cls: "session-atlas-command-full" });
    full.tabIndex = 0;
    const cue = details.createDiv({ cls: "session-atlas-scroll", text: t("agentSettings.scroll") });
    const checkOverflow = () => { cue.hidden = !full.clientHeight || full.scrollHeight <= full.clientHeight; };
    const Observer = full.ownerDocument.defaultView.ResizeObserver;
    const observer = Observer && new Observer(checkOverflow);
    observer?.observe(full);
    cue.hidden = true;
    const hint = setting.descEl.createDiv();
    const feedback = setting.descEl.createSpan({ attr: { role: "status" } });
    let text = "", generation = 0, copy;
    setting.addButton(button => {
      copy = button.setButtonText(t("agentSettings.copy")).setDisabled(true).onClick(async () => {
        if (!text) return;
        const current = generation;
        try {
          await code.ownerDocument.defaultView.navigator.clipboard.writeText(text);
          if (current !== generation) return;
          setting.setErrorMessage(null);
          feedback.setText(t("agentSettings.copied"));
        } catch {
          if (current !== generation) return;
          feedback.setText("");
          setting.setErrorMessage(t("agentSettings.copyFailed"));
        }
      });
    });
    const stop = watch(async () => {
      const current = ++generation;
      const detected = state.result;
      text = "";
      copy.setDisabled(true);
      const edits = tab.openCycle?.launchEdits;
      const fields = [kind + ".bin", kind + ".args"];
      if (fields.some(id => edits?.has(id))) {
        feedback.setText(!details.hidden && fields.some(id => edits.get(id)) ? t("agentSettings.lastSaved") : "");
        return;
      }
      hint.setText("");
      details.hidden = true;
      code.empty();
      full.empty();
      feedback.setText("");
      if (!detected || state.checking) return;
      const result = detected.error ? { error: resolverProblem(t, detected.error) }
        : await previewAgentLaunch(plugin, kind, read("args") ?? "", detected, cwd).catch(() => ({}));
      if (current !== generation) return;
      if (result.error || !result.parts?.length) {
        setting.setErrorMessage(result.error || t("agentSettings.previewFailed"));
        return;
      }
      setting.setErrorMessage(null);
      const template = result.parts.some(part => part.atlas && part.text.includes("<session-id>"));
      const hooks = result.parts.some(part => part.label === "agentSettings.sessionHooks");
      const generated = new Set(result.parts.filter(part => part.atlas).map(part =>
        part.projectFolder ? t("agentSettings.projectFolder") : part.mail ? t("adv.mail") : part.text.trim().match(/^--?[\w-]+/)?.[0]).filter(Boolean));
      const exportHome = getAgent(kind).install?.homeEnv && detected.launch?.launchHome;
      hint.setText([template && t("agentSettings.template"), exportHome && t("agentSettings.copyHome")].filter(Boolean).join(" "));
      help.setText([t("agentSettings.preview.desc"),
        hooks && t("agentSettings.tracking")].filter(Boolean).join(" "));
      if (generated.size) help.createDiv({ text: t("agentSettings.added") + " · " + [...generated].join(", ") });
      let mail = false;
      for (const part of result.parts) {
        const cls = part.atlas ? "session-atlas-command-owned" : "";
        full.createSpan({ text: part.text, cls });
        text += part.text;
        if (part.mail && mail) continue;
        mail ||= part.mail;
        code.createSpan({ text: part.mail ? " <" + t("adv.mail") + ">" : part.display ?? part.text, cls });
      }
      const names = (read("env") ?? []).map(row => row.name);
      if (names.length) code.createDiv({ text: t("agentSettings.previewEnv", { names: names.join(", ") }) });
      details.hidden = false;
      checkOverflow();
      copy.setDisabled(false);
    });
    return () => { generation++; observer?.disconnect(); stop(); };
  });
}
