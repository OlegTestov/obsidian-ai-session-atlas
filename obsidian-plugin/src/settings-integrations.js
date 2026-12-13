import { ConfirmationModal, Notice } from "obsidian";
import { applyIntegration, integrationLocations, planIntegration } from "./integrations";

function failure(plugin, error) {
  const reason = ["broken", "changed", "foreign", "manual", "python"].includes(error.message) ? error.message : "io";
  return new Notice(plugin.t("integration.failed", { reason: plugin.t("integration." + reason) }));
}

export function confirmIntegration(tab, spec, plan) {
  const { plugin } = tab;
  const t = (key, vars) => plugin.t(key, vars);
  const modal = new ConfirmationModal(tab.app);
  modal.setTitle(t(plan.install ? "integration.install" : "integration.remove") + " · " + t(spec.title));
  modal.contentEl.createEl("p", { text: plan.file });
  if (!plan.unlink) {
    modal.contentEl.createEl("pre", { text: spec.key + "\n" + JSON.stringify(plan.entry, null, 2),
      cls: "session-atlas-command-preview" });
  }
  if (plan.backup) modal.contentEl.createEl("p", { text: t("integration.backup", { file: plan.backup }) });
  modal.contentEl.createEl("p", { text: t(plan.manual ? "integration.manual" : plan.unlink ? "integration.forget"
    : plan.inert ? "integration.inert" : "integration.restart") });
  modal.addCancelButton(t("integration.cancel"));
  if (!plan.manual) modal.addButton(button => {
    button.setButtonText(t(plan.install ? "integration.install" : "integration.remove"));
    if (!plan.install) button.setDestructive();
    button.onClick(async () => {
      button.setDisabled(true);
      try {
        const { backup } = await applyIntegration(plugin, spec, plan);
        if (backup) new Notice(t("adv.backup", { backup }));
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
  return integrationLocations(plugin, spec).flatMap(({ file, state, record, entry }, index) => {
    if (!installable && !entry && !record) return [];
    const id = spec.id + ":" + file;
    const action = (install, label, disabled = false) => ({
      id: id + ":" + label, name: t(label), disabled, action: async () => {
        try { confirmIntegration(tab, spec, await planIntegration(plugin, spec, install, file)); }
        catch (error) { failure(plugin, error); }
      },
    });
    const details = state === "ours" && spec.installed ? t(spec.installed) : t("integration." + state);
    const rows = [{
      id: id + ":title", name: t(index ? "integration.previous" : spec.title),
      desc: t(spec.desc), aliases: spec.aliases,
    }, { id: id + ":file", name: file, desc: details, searchable: false }];
    if (installable && !index && state !== "ours") rows.push(action(true, state === "changed" ? "integration.readd" : "integration.install",
      state === "broken" || state === "foreign"));
    if ((entry || record) && !["broken", "foreign"].includes(state)) rows.push(action(false, "integration.remove"));
    return rows;
  });
}
