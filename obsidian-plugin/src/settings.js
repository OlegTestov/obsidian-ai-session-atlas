import { LANGUAGE_NAMES } from "./settings-languages";
import { Notice, PluginSettingTab } from "obsidian";
import { catalogDefinitions, aiDefinitions } from "./settings-server";
import { mailDefinitions } from "./settings-advanced";
import { statusDefinitions } from "./settings-status";
import { pathWarnings } from "./settings-validation";
import { group, pluginText, shortPath } from "./settings-fields";
import { NOTICE_HOLDS } from "./notify";
import { DEFAULT_FONT_SIZE, DEFAULT_NOTICE_HOLD } from "./constants";
import { styleSettings } from "./settings-clickable";
import { agentDefinitions } from "./settings-agents";
import { supportDefinition } from "./support";

class AtlasSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.textSaves = new Set();
    this.bindings = new Map();
    this.agentStates = new Map();
    this.openCycle = null;
  }

  save() { return this.plugin.saveData(this.plugin.settings); }

  // Publish only after persistence. Launchers and unrelated saves share plugin.settings.
  async saveEdit(apply) {
    const candidate = { ...this.plugin.settings };
    apply(candidate);
    await this.plugin.saveData(candidate, apply);
    apply(this.plugin.settings);
  }

  saveSetting(key, value) {
    return this.saveEdit(settings => { settings[key] = value; });
  }

  hide() {
    this.focusedText?.flush();
    this.focusedText = null;
    this.openCycle = null;
    this.agentPageOpen = null;
    return Promise.all(this.textSaves);
  }

  async flushText(cycle) {
    let field, value;
    do {
      field = this.focusedText;
      value = field?.value();
      const [saved] = await Promise.all([field?.flush(), ...this.textSaves]);
      if (cycle !== this.openCycle || saved === false && field === this.focusedText && value === field?.value()) return;
    } while (field !== this.focusedText || value !== field?.value());
  }

  async refresh(cycle = this.openCycle) {
    if (!cycle) return;
    await this.flushText(cycle);
    if (cycle === this.openCycle) this.update();
  }

  field(key, name, type, options, { desc = name + ".desc", get, after } = {}) {
    return {
      name: this.plugin.t(name), ...(desc && { desc: this.plugin.t(desc) }),
      control: this.bind(key, type, get ?? (() => this.plugin.settings[key]), async value => {
        await this.saveSetting(key, value);
        await after?.();
      }, options),
    };
  }

  toggleDefinition(key, name, desc, after) {
    return this.field(key, name, "toggle", {}, { desc, after, get: () => !!this.plugin.settings[key] });
  }

  generalDefinitions() {
    const { plugin } = this;
    const shell = process.env.SHELL || "/bin/zsh";
    const language = this.field("language", "settings.language", "dropdown", {
        options: { auto: plugin.t("settings.language.auto"), ...LANGUAGE_NAMES }, defaultValue: "auto",
      }, { after: () => { plugin.writeServerConfig(); return this.refresh(); } });
    if (plugin.settings.language === "auto") language.desc += " " + plugin.t("settings.language.follow");
    return [
      group(this, "settings.general", [
        language,
        this.toggleDefinition("showWhatsNew", "updates.setting", null),
        this.toggleDefinition("explorerClicks", "settings.explorer", "settings.explorer.desc"),
        this.toggleDefinition("loadAgentTabs", "settings.loadAgentTabs", "settings.loadAgentTabs.desc"),
      ]),
      group(this, "settings.terminal", [
        pluginText(this, "shellPath", "adv.shell", {
          decorate: setting => { setting.settingEl.addClass("session-atlas-path"); },
          placeholder: shortPath(shell), normalize: value => value.trim(),
          hint: value => [plugin.t("adv.shell.desc", { shell }), pathWarnings(value, key => plugin.t(key, { path: value }), true)]
            .filter(Boolean).join(" "),
        }),
        this.field("terminalFontSize", "settings.fontSize", "slider", { min: 9, max: 22, step: 1 }, {
          desc: null, get: () => Number(plugin.settings.terminalFontSize) || DEFAULT_FONT_SIZE,
        }),
      ]),
    ];
  }

  bind(key, type, get, set, options) {
    this.bindings.set(key, { get, set });
    return { type, key, ...options };
  }

  getControlValue(key) { return this.bindings.get(key)?.get(); }

  async setControlValue(key, value) {
    const cycle = this.openCycle;
    try {
      await this.bindings.get(key)?.set(value);
    } catch (error) {
      new Notice(this.plugin.t("settings.saveFailed", { error: error?.message ?? String(error) }));
      if (cycle && cycle === this.openCycle) await this.refresh();
    }
  }

  notificationDefinitions() {
    const { plugin } = this;
    const disabled = () => !plugin.settings.notify;
    return group(this, "settings.notificationsHeading", [
      this.toggleDefinition("notify", "settings.notify", "settings.notify.desc", () => this.refreshDomState()),
      this.field("noticeHold", "settings.noticeHold", "dropdown", {
        disabled, options: Object.fromEntries(NOTICE_HOLDS.map(hold => [hold, plugin.t(`settings.noticeHold.${hold}`)])),
      }, { desc: null, get: () => NOTICE_HOLDS.includes(plugin.settings.noticeHold) ? plugin.settings.noticeHold : DEFAULT_NOTICE_HOLD }),
      this.field("systemNotify", "settings.systemNotify", "toggle", { disabled }),
    ]);
  }

  getSettingDefinitions() {
    this.bindings.clear();
    const { status, diagnostics, watchIndex } = statusDefinitions(this);
    const catalog = catalogDefinitions(this);
    catalog.items.unshift(status);
    const definitions = [
      catalog, ...this.generalDefinitions(), agentDefinitions(this), aiDefinitions(this, watchIndex),
      this.notificationDefinitions(), mailDefinitions(this), diagnostics,
      supportDefinition(this),
    ];
    // Fluent Setting methods return the row itself; Obsidian expects a teardown callback.
    const safe = def => {
      if (def.items) return { ...def, items: def.items.map(safe) };
      if (!def.render) return def;
      return { ...def, render: setting => {
        this.openCycle ??= { failedText: new Map() };
        styleSettings(setting.settingEl, this.plugin);
        const cleanup = def.render(setting);
        if (typeof cleanup === "function") return cleanup;
      } };
    };
    return definitions.map(safe);
  }
}

export { AtlasSettingTab };
