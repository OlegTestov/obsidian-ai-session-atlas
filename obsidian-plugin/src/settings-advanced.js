import { agentKinds, getAgent, mailDelivery } from "./agent-registry";
import { validMailRoot } from "./mail-nudge";
import { Notice } from "obsidian";
import { setAgentSetting } from "./settings-model";
import { definition, disclosure, group, searchAliases, shortPath, pluginText } from "./settings-fields";

export function mailDefinitions(tab) {
  const { plugin } = tab;
  const t = (key, vars) => plugin.t(key, vars);
  const defaultPath = shortPath(process.env.AGENT_MAIL_HOME || "~/.agent-mail");
  const agents = agentKinds.filter(kind => mailDelivery(kind) !== "none");
  const updateMail = async () => {
    await plugin.writeMailArgs();
    await tab.refresh();
  };
  return group(tab, "adv.mail", [
    {
      ...tab.toggleDefinition("wakeOnMail", "mail.wake", plugin.settings.wakeOnMail ? "mail.wake.desc" : "mail.off", updateMail),
      aliases: searchAliases("mail"),
    },
    { name: t("mail.choose"), searchable: false, visible: () => plugin.settings.wakeOnMail !== false },
    ...agents.map(kind => ({
      name: getAgent(kind).label, aliases: searchAliases("mail"),
      desc: plugin.settings.agentSettings?.[kind]?.mail === false
        ? t("mail.off." + mailDelivery(kind), { agent: getAgent(kind).label }) : undefined,
      visible: () => plugin.settings.wakeOnMail !== false,
      control: tab.bind(kind + ".mail", "toggle", () => plugin.settings.agentSettings?.[kind]?.mail !== false,
        async value => {
          try { await tab.saveEdit(settings => setAgentSetting(settings, kind, "mail", value)); }
          catch {
            const enabled = plugin.settings.agentSettings?.[kind]?.mail !== false;
            if (enabled !== value) {
              new Notice(t(enabled ? "mail.stillOn" : "mail.stillOff", { agent: getAgent(kind).label }));
              await tab.refresh();
            }
            return;
          }
          await updateMail();
        }),
    })),
    definition(tab, "mail.details", null, setting => {
      const details = disclosure(setting.descEl, t("mail.permissions"));
      details.createDiv({ text: t("mail.scope") });
      details.createDiv({ text: t("mail.access") });
      details.createDiv({ text: t("mail.prefix", { prefixes: agents.map(kind =>
        getAgent(kind).label + " · atlas-" + getAgent(kind).mailPrefix + "-").join(", ") }) });
    }),
    pluginText(tab, "agentMailRoot", "mail.root", {
      placeholder: defaultPath, hint: () => t("mail.root.desc", { defaultPath }),
      normalize: value => value.trim(),
      validate: value => value && !validMailRoot(value) ? t("mail.root.invalid") : null,
    }, () => plugin.writeMailArgs()),
    pluginText(tab, "agentMailScript", "mail.script", {
      decorate: setting => { setting.settingEl.addClass("session-atlas-path"); },
    }),
  ]);
}
