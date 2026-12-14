import { basename } from "path";
import { ConfirmationModal, Notice } from "obsidian";
import { getAgent } from "./agent-registry";
import { applyIntegration, integrationLocations, planIntegration } from "./integrations";
import { disclosure } from "./settings-fields";

function failure(plugin, error) {
  const reason = ["broken", "changed", "foreign", "manual", "python"].includes(error.message) ? error.message : "io";
  return new Notice(plugin.t("integration.failed", { reason: plugin.t("integration." + reason) }));
}

function operation(spec, plan) {
  if (plan.unlink) return "forget";
  if (plan.inert) return "disable";
  if (plan.install && !plan.edit) return "enable";
  if (plan.install) return spec.title + ".install";
  if (plan.created && !plan.manual && spec.emptyFile?.(spec.change(JSON.parse(plan.text), plan.entry, false))) return "delete";
  return spec.title + ".remove";
}

function instructions(plugin, spec, install) {
  return install && spec.installed ? plugin.t(spec.installed)
    : plugin.t("integration.restart", { agent: getAgent(spec.agent).label });
}

function retryRecord(tab, spec, plan) {
  const { plugin } = tab;
  const modal = new ConfirmationModal(tab.app);
  const state = plan.unlink ? "unchanged" : plan.inert ? "disabled" : plan.install ? "installedResult" : "removedResult";
  modal.setTitle(plugin.t(spec.title));
  const message = [plugin.t("integration." + state), plugin.t("integration.recordFailed"),
    !plan.unlink && instructions(plugin, spec, plan.install)].filter(Boolean).join(" ");
  modal.contentEl.createEl("p", { text: message });
  modal.addCancelButton(plugin.t("settings.cancel"));
  modal.addButton(button => button.setButtonText(plugin.t("integration.retry")).setCta().onClick(async () => {
    button.setDisabled(true);
    try {
      await plugin.saveData(plugin.settings);
      return false;
    } catch {
      new Notice(plugin.t("integration.recordFailed"));
      button.setDisabled(false);
      return true;
    }
  }));
  modal.open();
}

async function review(tab, spec, file, install, alternate) {
  try {
    const plan = await planIntegration(tab.plugin, spec, install, file);
    confirmIntegration(tab, spec, plan, alternate);
  } catch (error) { failure(tab.plugin, error); }
}

export function confirmIntegration(tab, spec, plan, alternate = false) {
  const { plugin } = tab;
  const t = (key, vars) => plugin.t(key, vars);
  const op = operation(spec, plan);
  const modal = new ConfirmationModal(tab.app);
  modal.modalEl.addClass("session-atlas-settings");
  modal.setTitle(t("integration." + op + ".title"));
  const note = text => modal.contentEl.createEl("p", { text });
  note(plan.file);
  if (!plan.unlink) {
    const details = disclosure(modal.contentEl, t("integration.review"));
    const change = spec.review?.(plan, t);
    if (change) details.createEl("p", { text: change.operation });
    if (!change || change.value) details.createEl("pre", {
      text: (change ? "" : spec.key + "\n") + JSON.stringify(change?.value ?? plan.entry, null, 2),
      cls: "session-atlas-command-preview",
    });
    if (change?.note) details.createEl("p", { text: change.note });
  }
  if (plan.backup) note(t("integration.backup", { filename: basename(plan.backup) }));
  if (plan.manual) note(t("integration.manual"));
  else if (plan.unlink) note(t("integration.forget"));
  else {
    if (plan.inert) note(t("integration.inert"));
    else if (!plan.edit) note(t("integration.enable"));
    else if (op === "delete") note(t("integration.delete"));
    else if (plan.install) note(t("integration.preserve"));
    note(instructions(plugin, spec, plan.install));
  }
  modal.addCancelButton(t("settings.cancel"));
  if (alternate) modal.addButton(button => button.setButtonText(t(plan.install ? "integration.remove" : "integration.readd"))
    .onClick(() => review(tab, spec, plan.location, !plan.install, false)));
  if (!plan.manual) modal.addButton(button => {
    button.setButtonText(t("integration." + op + ".button"));
    if (plan.install) button.setCta();
    else if (plan.edit) button.setDestructive();
    button.onClick(async () => {
      button.setDisabled(true);
      try {
        const { backup, recordFailed } = await applyIntegration(plugin, spec, plan);
        if (tab.openCycle && !plan.unlink) {
          const edits = tab.openCycle.profileEdits ??= new Map();
          edits.set(plan.file, plan.install ? "ours" : plan.inert ? "inert" : "off");
        }
        if (backup) new Notice(t("adv.backup", { backup }));
        if (recordFailed) retryRecord(tab, spec, plan);
        else if (!plan.unlink) new Notice(instructions(plugin, spec, plan.install));
        void tab.refresh();
        return false;
      } catch (error) {
        failure(plugin, error);
        button.setDisabled(false);
        return true;
      }
    });
  });
  modal.open();
  return modal;
}

export function integrationDefinitions(tab, spec, installable = true) {
  const { plugin } = tab;
  const t = (key, vars) => plugin.t(key, vars);
  return integrationLocations(plugin, spec).map(({ file, state, record, entry }, index) => {
    const blocked = state === "broken" || state === "foreign";
    const installed = state === "ours";
    const recover = !!(entry || record) && !installed && !blocked;
    const install = !installed && !index && (!recover || installable);
    const disabled = blocked || install && !installable;
    const label = install ? recover ? "integration.readd" : "integration.install" : "integration.remove";
    const pending = tab.openCycle?.profileEdits?.get(file) === state;
    const badge = state === "inert" ? "integration.disabled"
      : pending ? installed ? "integration.needsRestart" : "integration.removed"
      : installed && spec.installed ? "integration.approve" : "integration." + state;
    const followUp = pending && instructions(plugin, spec, installed);
    const desc = [t(spec.desc), state === "inert" && t("integration.inert"),
      install && !installable && t("integration.gated")].filter(Boolean).join(" ");
    return {
      id: spec.id + ":" + file,
      name: index ? t("integration.previous", { name: t(spec.title), n: index }) : t(spec.title),
      desc, aliases: spec.aliases,
      render(setting) {
        setting.settingEl.addClass("session-atlas-integration");
        const cls = pending ? "session-atlas-badge session-atlas-warning" : "session-atlas-badge";
        setting.descEl.createDiv({ cls, text: t(badge) });
        if (followUp) setting.descEl.createDiv({ cls: "session-atlas-warning", text: followUp });
        if (blocked) setting.descEl.createDiv({ cls: "session-atlas-selectable", text: t("integration.location", { file }) });
        setting.addButton(button => {
          button.setButtonText(t(label)).setDisabled(disabled);
          if (install && !disabled) button.setCta();
          button.onClick(() => review(tab, spec, file, install, recover && install));
        });
      },
    };
  });
}
