import { Modal, Setting, Notice } from "obsidian";
import { getAgent } from "./agent-registry";
import { addEnvironment, parseEnvironment } from "./settings-model";
import { textDefinition } from "./settings-fields";

function environmentModal(tab, kind, getRows, save, bulk, hint) {
  const { plugin } = tab;
  const agent = getAgent(kind).label;
  const t = (key, vars) => plugin.t(key, vars);
  const modal = new Modal(tab.app);
  let closed = false;
  modal.onClose = () => { closed = true; };
  modal.modalEl.addClass("session-atlas-settings");
  modal.setTitle(t(bulk ? "env.bulkTitle" : "env.addTitle", { agent }));
  // Keep only identifiers for this dialog. A retry can reuse a matching secret
  // even when the previous batch stopped partway through storage.
  const created = new Map();
  const remaining = () => t("env.remaining", { ids: [...created.keys()].join(", ") });
  let name = "", value = "", plain = false, submit, saving = false;
  const update = () => submit.setDisabled(saving || !(bulk ? value : name).trim());
  const scope = key => [t(key), hint && t(hint)].filter(Boolean).join("\n");
  if (bulk) {
    const area = new Setting(modal.contentEl).setName(t("env.lines")).setDesc(scope("env.bulk.desc"));
    area.settingEl.addClass("session-atlas-area");
    area.addTextArea(input => {
      input.inputEl.rows = 6;
      input.inputEl.spellcheck = false;
      input.setPlaceholder(t("env.example")).onChange(text => { value = text; update(); });
    });
  } else {
    new Setting(modal.contentEl).setName(t("env.name"))
      .addText(input => input.onChange(text => { name = text; update(); }));
    let field;
    new Setting(modal.contentEl).setName(t("env.value")).setDesc(scope("env.storage")).addText(input => {
      field = input;
      input.inputEl.type = "password";
      input.onChange(text => { value = text; });
    });
    new Setting(modal.contentEl).setName(t("env.plain")).setDesc(t("env.plain.desc")).addToggle(toggle =>
      toggle.onChange(on => { plain = on; field.inputEl.type = on ? "text" : "password"; }));
  }
  const action = new Setting(modal.contentEl);
  action.addButton(button => button.setButtonText(t("settings.cancel")).onClick(() => modal.close()));
  action.addButton(button => {
    submit = button.setButtonText(t(bulk ? "env.addMany" : "env.add")).setCta().setDisabled(true);
    button.onClick(async () => {
      if (saving) return;
      saving = true;
      button.setDisabled(true);
      try {
        const incoming = bulk ? parseEnvironment(value) : [{ name, value, plain }];
        if (!incoming.length) throw new Error("env.format");
        const next = addEnvironment(kind, getRows(), incoming, tab.app.secretStorage, created);
        await save(next);
        for (const row of next) created.delete(row.secretId);
        if (created.size) new Notice(remaining());
        modal.close();
        void tab.refresh();
      } catch (error) {
        const key = error.message.startsWith("env.") ? error.message : "env.saveFailed";
        const detail = t(key, { name: error.variable, agent });
        const problem = bulk && error.line ? t("env.line", { n: error.line, detail }) : detail;
        const message = created.size ? problem + " " + remaining() : problem;
        if (closed) {
          new Notice(message);
          return;
        }
        action.setErrorMessage(message);
        saving = false;
        update();
      }
    });
  });
  modal.open();
}

export function environmentDefinitions(tab, kind, getRows, save, hint) {
  const t = (key, vars) => tab.plugin.t(key, vars);
  const open = bulk => environmentModal(tab, kind, getRows, save, bulk, hint);
  const updateRow = (name, value) => save(getRows().map(row => row.name === name ? { ...row, ...value } : row));
  const rows = getRows();
  const removed = tab.openCycle?.removed?.get(kind);
  const undo = removed && !rows.some(row => row.name === removed.row.name) ? removed : null;
  const restore = async () => {
    const current = [...getRows()];
    if (current.some(item => item.name === undo.row.name)) return;
    current.splice(undo.index, 0, undo.row);
    try {
      await save(current);
      tab.openCycle?.removed?.delete(kind);
      await tab.refresh();
    } catch { new Notice(t("env.saveFailed")); }
  };
  return {
    type: "list", heading: t("env.title"), cls: "session-atlas-environment",
    // Obsidian only builds header buttons when the list is mounted. Remount when the Undo target changes.
    id: kind + "-environment" + (undo ? "-undo-" + undo.row.name : ""),
    emptyState: t("env.empty"),
    extraButtons: [button => {
      button.setIcon("clipboard-paste").setTooltip(t("env.bulk")).onClick(() => open(true));
      button.extraSettingsEl.addClass("session-atlas-env-paste");
      button.extraSettingsEl.createSpan({ text: t("env.paste") });
    }, ...(!undo ? [] : [button => {
      button.setIcon("undo").setTooltip(t("env.undo", { name: undo.row.name })).onClick(restore);
      button.extraSettingsEl.addClass("session-atlas-section-action");
      button.extraSettingsEl.createSpan({ text: t("env.undoShort", { name: undo.row.name }) });
    }])],
    items: rows.map(row => {
      const id = kind + ".env." + row.name;
      const get = () => getRows().find(item => item.name === row.name);
      if (Object.hasOwn(row, "value")) return {
        ...textDefinition(tab, "env.value", () => get()?.value, value => updateRow(row.name, { value }), {
          id, desc: null, validate: value => value.includes("\0") ? t("env.valueInvalid") : undefined,
        }),
        name: row.name, desc: t("env.plain.desc"), searchable: false,
      };
      return { name: row.name, searchable: false, desc: t("env.secret.desc", { id: row.secretId }),
        control: tab.bind(id, "secret", () => get()?.secretId ?? "",
          async secretId => { await updateRow(row.name, { secretId }); await tab.refresh(); },
          { validate: value => typeof value !== "string" || !value ? t("env.valueInvalid") : undefined }) };
    }),
    addItem: { name: t("env.add"), action: () => open(false) },
    onDelete: async index => {
      const name = rows[index]?.name;
      const row = getRows().find(item => item.name === name);
      if (!row) return;
      const cycle = tab.openCycle;
      try {
        await save(getRows().filter(item => item.name !== name));
        if (cycle) {
          (cycle.removed ??= new Map()).set(kind, { index, row });
          cycle.failedText.delete(kind + ".env." + name);
        }
        await tab.refresh(cycle);
      } catch { new Notice(t("env.saveFailed")); }
    },
  };
}
