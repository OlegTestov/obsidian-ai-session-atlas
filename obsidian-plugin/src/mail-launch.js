// Agent Mail without setup: every agent tab Atlas starts gets the bundled MCP server through launch
// flags, so the user's own Claude Code and Codex config files are never touched.
// Mixed into the plugin class; the tab script reads the line from agent-mail-args/<kind>.
import * as path from "path";
import * as fsSync from "fs";
import { shellQuote } from "./shell-words";
import { agentKinds, mailDelivery, mailMode } from "./agent-registry";
import { writePrivateRuntimeFile } from "./runtime-files";
import { mailRoot } from "./mail-nudge";
import { terminalAgent } from "./launch-request";
import { extractTerminalRuntime } from "./runtime";

const SERVER = "agent-mail";
const TOOLS = ["mail_send", "mail_inbox", "mail_register", "mail_peers"];
/** The flag words that give one agent the mail server; [] for an unknown kind. */
function mailLaunchWords(kind, { python, script, root }, plugin) {
  if (mailDelivery(kind) !== "terminal") return [];
  return terminalAgent(kind).mailLaunch({ server: SERVER, tools: TOOLS, python, script,
    env: { AGENT_MAIL_NAME: kind, AGENT_MAIL_HOME: root } }, plugin);
}

class MailLaunchMethods {
  /** Writes the shell-quoted words per agent; an empty line when mail is off or something is missing. */
  async writeMailArgs() {
    const ticket = this.mailArgsTicket = (this.mailArgsTicket || 0) + 1;
    try {
      let input = null;
      if (this.settings && this.settings.wakeOnMail) {
        const root = mailRoot(this.settings);
        const python = await this.findPython();
        // An instance unloaded meanwhile (an update) must not write over the new one's runtime and flags.
        if (this._loaded === false) return;
        const payload = this.embeddedPayload();
        const script = path.join(payload ? extractTerminalRuntime(this, payload) : this.runtimeDir(), "atlas", "agent_mail.py");
        if (root && python && fsSync.existsSync(script)) input = { python: python.path, script, root };
      }
      if (ticket !== this.mailArgsTicket) return;      // a newer call is already writing
      const dir = path.join(this.dataDir(), "agent-mail-args");
      for (const kind of agentKinds.filter(kind => mailDelivery(kind) === "terminal")) {
        const words = input && mailMode(kind, this.settings) === "terminal" ? mailLaunchWords(kind, input, this) : [];
        writePrivateRuntimeFile(dir, kind, words.map(shellQuote).join(" ") + "\n");
      }
    } catch (error) {
      console.error("AI Session Atlas: could not prepare the Agent Mail launch flags", error);
    }
  }
}

export { MailLaunchMethods, mailLaunchWords };
