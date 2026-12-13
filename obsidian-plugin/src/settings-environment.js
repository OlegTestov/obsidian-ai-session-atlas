import { Modal, Setting, Notice } from "obsidian";
import { addEnvironment, parseEnvironment } from "./settings-model";
import { textDefinition } from "./settings-fields";

function environmentModal(tab, kind, getRows, save, bulk, hint) {
  const { plugin } = tab;
  const t = key => plugin.t(key);
  const modal = new Modal(tab.app);
  modal.setTitle(t(bulk ? "env.bulk" : "env.add"));
  let name = "", value = "", plain = false;
  if (bulk) {
    new Setting(modal.contentEl).setName(t("env.lines")).setDesc(t(hint ?? "env.bulk.desc")).addTextArea(input =>
      input.setPlaceholder(t("env.example")).onChange(text => { value = text; }));
  } else {
    new Setting(modal.contentEl).setName(t("env.name")).addText(input => input.onChange(text => { name = text; }));
    let field;
    new Setting(modal.contentEl).setName(t("env.value")).addText(input => {
      field = input;
      input.inputEl.type = "password";
      input.onChange(text => { value = text; });
    });
    new Setting(modal.contentEl).setName(t("env.plain")).setDesc(t("env.plain.desc")).addToggle(toggle =>
      toggle.onChange(on => { plain = on; field.inputEl.type = on ? "text" : "password"; }));
  }
  const action = new Setting(modal.contentEl);
  action.addButton(button => button.setButtonText(t("env.add")).setCta().onClick(async () => {
    button.setDisabled(true);
    try {
      const incoming = bulk ? parseEnvironment(value) : [{ name, value, plain }];
      if (!incoming.length) throw new Error("env.format");
      await save(addEnvironment(kind, getRows(), incoming, tab.app.secretStorage));
      modal.close();
      void tab.refresh();
    } catch (error) {
      action.setErrorMessage(error.message.startsWith("env.") ? t(error.message) : t("env.saveFailed"));
      button.setDisabled(false);
    }
  }));
  modal.open();
}

export function environmentDefinitions(tab, kind, getRows, save, hint) {
  const t = key => tab.plugin.t(key);
  const open = bulk => environmentModal(tab, kind, getRows, save, bulk, hint);
  const updateRow = (name, value) => save(getRows().map(row => row.name === name ? { ...row, ...value } : row));
  const rows = getRows();
  return {
    type: "list", heading: t("env.title"), id: kind + "-environment", emptyState: t("env.empty"),
    extraButtons: [button => {
      button.setIcon("clipboard-paste").setTooltip(t("env.bulk")).onClick(() => open(true));
      button.extraSettingsEl.addClass("session-atlas-env-paste");
      button.extraSettingsEl.createSpan({ text: t("env.bulk") });
    }],
    items: rows.map(row => {
      const id = kind + ".env." + row.name;
      const get = () => getRows().find(item => item.name === row.name);
      if (Object.hasOwn(row, "value")) return {
        ...textDefinition(tab, row.name, () => get()?.value, value => updateRow(row.name, { value }), {
          id, desc: "env.plain.desc", validate: value => value.includes("\0") ? t("env.valueInvalid") : undefined,
        }),
        name: row.name, searchable: false,
      };
      return { name: row.name, searchable: false, desc: t("env.secret.desc"),
        control: tab.bind(id, "secret", () => get()?.secretId ?? "",
          secretId => updateRow(row.name, { secretId }),
          { validate: value => typeof value !== "string" || !value ? t("env.valueInvalid") : undefined }) };
    }),
    addItem: { name: t("env.add"), action: () => open(false) },
    onDelete: index => {
      const name = rows[index]?.name;
      if (!name) return;
      void save(getRows().filter(row => row.name !== name)).then(() => tab.refresh(), () => new Notice(t("env.saveFailed")));
    },
  };
}
