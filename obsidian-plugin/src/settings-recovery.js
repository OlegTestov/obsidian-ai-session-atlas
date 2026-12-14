import { ConfirmationModal } from "obsidian";

export function catalogAction(plugin, health) {
  if (plugin.serverProcess) return "owned";
  if (health?.app !== "session-atlas") return "down";
  const payload = plugin.embeddedPayload();
  return payload && health.version && health.version !== payload.version ? "replace" : "reuse";
}

const labels = { reuse: "setup.checkConnection", replace: "setup.replaceCatalog" };

export function recoveryButton(tab, setting, button, status, restart) {
  const { plugin } = tab;
  const t = key => plugin.t(key);
  const cycle = tab.openCycle;
  cycle.restartButton = button.buttonEl;
  let mode, busy = false, checking = false, lastStatus;
  const describe = (health, indexing, info) => {
    mode = catalogAction(plugin, health);
    busy = indexing;
    lastStatus = info;
    button.setButtonText(t(labels[mode] ?? "setup.restartCatalog"));
    button.setDisabled(busy || checking);
    const help = mode === "reuse" ? t("setup.external") : mode !== "down" && t("setup.restartWarning");
    setting.setDesc([plugin.atlasOrigin(), help].filter(Boolean).join(" · "));
  };

  async function attempt(expected, confirmed = false) {
    if (checking || busy || cycle !== tab.openCycle) return;
    checking = true;
    button.setDisabled(true);
    try {
      await plugin.startingServer;
      const health = await plugin.healthInfo().catch(() => null);
      const current = catalogAction(plugin, health);
      if (current !== expected) {
        await tab.refresh(cycle);
        return;
      }
      const info = health?.app === "session-atlas" ? await status(plugin).catch(() => null) : null;
      if (cycle !== tab.openCycle || busy || info?.indexing || current !== catalogAction(plugin, health)) {
        await tab.refresh(cycle);
        return;
      }
      if (!confirmed && (current === "owned" || current === "replace") && (info ?? lastStatus)?.ai_busy) {
        const modal = new ConfirmationModal(tab.app);
        modal.setTitle(t("setup.restartTitle"));
        modal.contentEl.createEl("p", { text: t("setup.restartWarning") });
        modal.addCancelButton(t("settings.cancel"));
        modal.addButton(action => action.setButtonText(t("setup.restartCatalog")).setDestructive()
          .onClick(async () => { await attempt(current, true); return false; }));
        modal.open();
        return;
      }
      await restart();
    } finally {
      checking = false;
      button.setDisabled(busy);
    }
  }
  describe(null, false);
  button.onClick(() => attempt(mode));
  return describe;
}
