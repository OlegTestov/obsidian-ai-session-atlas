import { Notice } from "obsidian";
import { LANGUAGES, translate } from "./i18n";
export { shortPath } from "./agent-home";

// Keep native search multilingual even when the interface language is pinned.
export function searchAliases(key) {
  return [...new Set(LANGUAGES.flatMap(lang => translate(lang, "settings.search." + key).split(/[,、，]\s*/)))];
}

export function focusLink(parent, text, label, target) {
  const offset = text.indexOf(label);
  if (offset < 0 || !parent.append) return;
  parent.empty();
  parent.append(text.slice(0, offset));
  const link = parent.createEl("a", { text: label, href: "#" });
  link.tabIndex = 0;
  link.addEventListener("click", event => {
    event.preventDefault();
    const button = target();
    button?.scrollIntoView({ block: "center" });
    button?.focus();
  });
  parent.append(text.slice(offset + label.length));
}

function definition(tab, name, desc, render) {
  return { name: tab.plugin.t(name), ...(desc ? { desc: tab.plugin.t(desc) } : {}), render };
}

function group(tab, heading, items) {
  return { type: "group", heading: tab.plugin.t(heading), items };
}

export function disclosure(parent, label, cls = "session-atlas-details") {
  const details = parent.createEl("details", { cls });
  const summary = details.createEl("summary", { text: label, cls: "session-atlas-clickable" });
  summary.tabIndex = 0;
  return details;
}

function textDefinition(tab, name, getValue, save, {
  placeholder, rows, normalize = value => value, validate, check, decorate, desc = name + ".desc", id = name,
  staged, hint, reset, onDraft,
} = {}) {
  const t = key => tab.plugin.t(key);
  const row = definition(tab, name, desc, setting => {
    const cycle = tab.openCycle;
    const { failedText } = cycle;
    const draft = failedText.get(id);
    let previous = getValue() ?? "", cleanup, field;
    const mount = text => {
      if (placeholder) text.setPlaceholder(placeholder);
      text.setValue(draft?.raw ?? previous);
      const input = text.inputEl;
      if (rows) {
        input.rows = Math.max(rows, text.getValue().split("\n").length + 1);
        input.spellcheck = false;
      }
      const feedback = setting.descEl.createSpan({ cls: "session-atlas-save", attr: { role: "status" } });
      let apply, cancel, saving, resetButton, timer, warning;
      const savedError = () => check?.(previous, true) || null;
      const focus = !rows && !staged &&
        setting.descEl.createSpan({ cls: "session-atlas-focus-hint", text: " " + t("settings.editHint") });
      const destination = staged && setting.controlEl.createDiv({ cls: "session-atlas-destination" });
      const view = input.ownerDocument.defaultView;
      // The hint shows while the field is being edited, unless a warning takes its place.
      let editing = false;
      const showHint = () => {
        if (focus) focus.hidden = !editing || !!(warning && !warning.hidden) || feedback.className.includes("session-atlas-warning");
      };
      const update = () => {
        const raw = text.getValue();
        const unchanged = raw === previous;
        onDraft?.(cycle, id, !unchanged || !!saving, !!failedText.get(id)?.problem);
        apply?.setDisabled(unchanged || !!saving);
        cancel?.setDisabled(unchanged || !!saving);
        if (staged) {
          destination.setText(raw);
          destination.hidden = !raw;
        }
        if (resetButton) resetButton.buttonEl.hidden = !raw;
        if (hint) {
          const detail = hint(raw);
          setting.setDesc(detail.desc ?? detail);
          if (detail.warning || warning) {
            warning ??= setting.controlEl.createDiv({ cls: "session-atlas-switch session-atlas-warning", attr: { role: "status" } });
            warning.setText(detail.warning || "");
            warning.hidden = !detail.warning;
          }
          if (focus) setting.descEl.appendChild(focus);
          setting.descEl.appendChild(feedback);
        }
        showHint();
      };
      const signal = key => {
        view.clearTimeout?.(timer);
        feedback.setText(key ? " " + t(key) : "");
        feedback.className = key === "settings.notSaved" ? "session-atlas-save session-atlas-warning" : "session-atlas-save";
        showHint();
        if (key === "settings.saved") timer = view.setTimeout?.(() => { feedback.setText(""); }, 2400);
      };
      const restore = () => {
        if (saving) return;
        failedText.delete(id);
        text.setValue(previous);
        setting.setErrorMessage(savedError());
        signal();
        update();
      };
      const showFailure = problem => {
        signal(rows ? null : "settings.notSaved");
        setting.setErrorMessage(rows ? t("settings.unsaved") + " " + problem : problem);
      };
      const fail = (raw, problem) => {
        if (text.getValue() === raw) {
          failedText.set(id, { raw, problem });
          showFailure(problem);
        }
        return false;
      };
      const flush = (confirmed = false) => {
        const raw = text.getValue();
        if (saving?.raw === raw) return saving.done;
        const done = Promise.resolve(saving?.done).then(async () => {
          if (raw === previous) {
            setting.setErrorMessage(savedError());
            failedText.delete(id);
            signal();
            return;
          }
          const next = normalize(raw);
          const problem = check?.(raw) || await validate?.(next, raw);
          if (onDraft && text.getValue() !== raw) return;
          if (problem) return fail(raw, problem);
          setting.setErrorMessage(null);
          if (next !== previous) {
            if (staged && !confirmed && staged(next, () => text.getValue() === raw && flush(true))) return;
            await save(next);
            previous = getValue() ?? "";
          }
          if (text.getValue() === raw) {
            if (raw !== previous) text.setValue(previous);
            failedText.delete(id);
            signal("settings.saved");
          }
        }).catch(error => {
          const message = tab.plugin.t("settings.saveFailed", { error: error?.message ?? String(error) });
          new Notice(message);
          return fail(raw, message);
        });
        saving = { raw, done };
        if (staged) { text.setDisabled(true); update(); }
        tab.textSaves.add(done);
        void done.then(() => {
          if (saving?.done === done) {
            saving = null;
            if (staged) text.setDisabled(false);
            update();
          }
          tab.textSaves.delete(done);
        });
        return done;
      };
      if (staged) {
        setting.settingEl.addClass("session-atlas-staged");
        setting.addButton(b => { cancel = b.setButtonText(t("settings.cancel")).onClick(restore); });
        setting.addButton(b => { apply = b.setButtonText(t("settings.apply")).setCta().onClick(() => flush()); });
      }
      if (reset) setting.addButton(b => {
        resetButton = b.setButtonText(t(reset)).onClick(() => { text.setValue(""); return flush(); });
      });
      field = { value: () => text.getValue(), flush: () => staged ? undefined : flush() };
      input.addEventListener("input", () => {
        const raw = text.getValue();
        const rejected = failedText.get(id)?.problem;
        if (raw === previous) {
          failedText.delete(id);
          setting.setErrorMessage(savedError());
          signal();
        } else if (rejected) {
          failedText.set(id, { raw, problem: rejected });
          showFailure(rejected);
        } else {
          if (staged) failedText.set(id, { raw });
          setting.setErrorMessage(null);
          signal();
        }
        update();
      });
      input.addEventListener("focus", () => { tab.focusedText = field; editing = true; showHint(); });
      input.addEventListener("blur", event => {
        editing = false;
        showHint();
        if (tab.focusedText === field) tab.focusedText = null;
        // Obsidian can blur the field before it receives Escape. Let the key finish
        // first, but still include ordinary blurs in the saves awaited by hide().
        const raw = text.getValue();
        const leavingInput = event?.relatedTarget === setting.settingEl || event?.relatedTarget === null;
        if (!staged && leavingInput && raw !== previous) {
          // Use the plugin window so closing a settings pop-out cannot cancel this save.
          const pending = new Promise(resolve => window.setTimeout(resolve, 0)).then(() => {
            if (text.getValue() === raw) return field.flush();
          });
          tab.textSaves.add(pending);
          void pending.then(() => { tab.textSaves.delete(pending); });
          return pending;
        }
        return field.flush();
      });
      input.addEventListener("keydown", event => {
        if (event.isComposing) return;
        if (event.key === "Escape" && text.getValue() !== previous) {
          event.preventDefault();
          event.stopPropagation();
          return restore();
        }
        if (event.key !== "Enter" || rows && !event.metaKey && !event.ctrlKey) return;
        event.preventDefault();
        return field.flush();
      });
      setting.setErrorMessage(draft?.problem || savedError());
      if (draft?.problem && draft.raw !== previous) showFailure(draft.problem);
      update();
      const stop = decorate?.(setting, text, feedback);
      cleanup = () => { view.clearTimeout?.(timer); stop?.(); };
    };
    if (rows) {
      setting.settingEl.addClass("session-atlas-area");
      setting.addTextArea(mount);
    } else setting.addText(mount);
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

export { definition, group, pluginText, textDefinition };
