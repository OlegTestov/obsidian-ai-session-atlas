import { Notice } from "obsidian";

function definition(tab, name, desc, render) {
  return { name: tab.plugin.t(name), ...(desc ? { desc: tab.plugin.t(desc) } : {}), render };
}

function group(tab, heading, items) {
  return { type: "group", heading: tab.plugin.t(heading), items };
}

function automatic(tab, value) {
  return value ? tab.plugin.t("settings.automaticValue", { value }) : tab.plugin.t("settings.automatic");
}

function textDefinition(tab, name, getValue, save, {
  placeholder, rows, normalize = value => value, validate, decorate, desc = `${name}.desc`, id = name,
} = {}) {
  const row = definition(tab, name, desc, setting => {
    const { failedText } = tab.openCycle;
    const draft = failedText.get(id);
    let previous = getValue() ?? "", cleanup, field;
    const mount = text => {
      if (placeholder) text.setPlaceholder(placeholder);
      text.setValue(draft ?? previous);
      const input = text.inputEl;
      if (rows) {
        input.rows = Math.max(rows, text.getValue().split("\n").length + 1);
        input.spellcheck = false;
      }
      let saving;
      const flush = () => {
        const raw = text.getValue();
        if (saving?.raw === raw) return saving.done;
        const done = Promise.resolve(saving?.done).then(async () => {
          if (raw === previous) {
            setting.setErrorMessage(null);
            failedText.delete(id);
            return;
          }
          const next = normalize(raw);
          const problem = await validate?.(next, raw);
          setting.setErrorMessage(problem || null);
          if (!problem && next !== previous) {
            await save(next);
            previous = getValue() ?? "";
          }
          if (text.getValue() === raw && raw !== previous) text.setValue(previous);
          failedText.delete(id);
        }).catch(error => {
          failedText.set(id, text.getValue());
          new Notice(tab.plugin.t("settings.saveFailed", { error: error?.message ?? String(error) }));
          return false;
        });
        saving = { raw, done };
        tab.textSaves.add(done);
        void done.then(() => {
          if (saving?.done === done) saving = null;
          tab.textSaves.delete(done);
        });
        return done;
      };
      field = { value: () => text.getValue(), flush };
      input.addEventListener("focus", () => { tab.focusedText = field; });
      input.addEventListener("blur", () => {
        if (tab.focusedText === field) tab.focusedText = null;
        return flush();
      });
      input.addEventListener("keydown", event => {
        if (event.key !== "Enter" || event.isComposing || rows && !event.metaKey && !event.ctrlKey) return;
        event.preventDefault();
        return flush();
      });
      cleanup = decorate?.(setting, text);
    };
    if (rows) {
      setting.settingEl.addClass("session-atlas-area");
      setting.addTextArea(mount);
    }
    else setting.addText(mount);
    return () => {
      if (tab.focusedText === field) {
        tab.focusedText = null;
        void field.flush();
      }
      cleanup?.();
    };
  });
  return { id, ...row };
}

function pluginText(tab, key, name, options, after) {
  return textDefinition(tab, name, () => tab.plugin.settings[key], async value => {
    await tab.saveSetting(key, value);
    await after?.();
  }, options);
}

export { automatic, definition, group, pluginText, textDefinition };
