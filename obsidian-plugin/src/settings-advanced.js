import { agentKinds, getAgent, mailDelivery } from "./agent-registry";
import { validMailRoot } from "./mail-nudge";
import { setAgentSetting } from "./settings-model";
import { automatic, group, pluginText } from "./settings-fields";

export function mailDefinitions(tab) {
  const { plugin } = tab;
  const t = (key, vars) => plugin.t(key, vars);
  return group(tab, "adv.mail", [
    {
      ...tab.toggleDefinition("wakeOnMail", "mail.wake", "mail.wake.desc", async () => { tab.refreshDomState(); await plugin.writeMailArgs(); }),
      aliases: ["почта", "почта между агентами", "Agent Mail", "mail"],
    },
    pluginText(tab, "agentMailRoot", "mail.root", {
      placeholder: automatic(tab, process.env.AGENT_MAIL_HOME || "~/.agent-mail"),
      normalize: value => value.trim(),
      validate: value => value && !validMailRoot(value) ? t("mail.root.invalid") : null,
    }, () => plugin.writeMailArgs()),
    pluginText(tab, "agentMailScript", "mail.script", { placeholder: t("mail.script.placeholder") }),
    ...agentKinds.filter(kind => mailDelivery(kind) !== "none").map(kind => ({
      name: t("mail.agent", { agent: getAgent(kind).label }),
      desc: t("mail.prefix", { prefix: "atlas-" + getAgent(kind).mailPrefix + "-" }),
      visible: () => plugin.settings.wakeOnMail !== false,
      control: tab.bind(kind + ".mail", "toggle", () => plugin.settings.agentSettings?.[kind]?.mail !== false,
        async value => {
          setAgentSetting(plugin.settings, kind, "mail", value);
          await tab.save();
          await plugin.writeMailArgs();
        }),
    })),
  ]);
}
