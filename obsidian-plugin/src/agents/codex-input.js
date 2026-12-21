// Codex sessions in the plugin's terminal tabs: dialogs, feedback and command output read from the
// screen. The Codex adapter owns this terminal grammar.
import { ENTER_DELAY_MS } from "../constants";
import { cleanInput } from "../terminal";
import { sameOption, squash } from "../dialog";
import { parseCodexDialog, codexScreenState, composerText, extractCodexCommandOutput } from "../dialog-codex";

// Codex prints these on screen; the transcript has nothing to show.
const CODEX_SCREEN_COMMANDS = new Set(["status", "mcp"]);
const SCREEN_POLL_MS = 100;
const SCREEN_WAIT_MS = 1500;
const MAX_FEEDBACK_CHARS = 4000;
const pause = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

function codexDialog(plugin, tab) {
  return parseCodexDialog(plugin.screenLines(tab.leaf));
}

/** The Codex approval, question or choice on screen, in the card's shape. */
export function readDialog(plugin, tab, reply) {
  const dialog = codexDialog(plugin, tab);
  if (!dialog) return reply(null, plugin.t("input.unparsed"));
  return reply({ ...dialog, reason: dialog.reason && plugin.t(dialog.reason) });
}

/**
 * A digit picks the option at once, no Enter (checked on codex-cli 0.167.0: approvals, the plan
 * question, questions and the rate-limit choice, live scenarios codexApproval and codexScreens).
 * The option under the digit is compared with what the person saw first.
 */
export async function answerDialog(plugin, tab, data, reply) {
  const dialog = codexDialog(plugin, tab);
  if (data.feedback !== undefined) return codexFeedback(plugin, tab, dialog, data, reply);
  if (!sameOption(dialog, data.option, data.text)) return reply(false, plugin.t("input.dialogChanged"));
  const stdin = await plugin.ptyInput(tab.leaf);
  if (!stdin) return reply(false, plugin.t("input.noInput"));
  stdin.write(String(data.option));
  reply(true);
}

/**
 * "No, and tell Codex what to do differently": the digit declines and ends the turn, the composer
 * comes back, the text is typed there and sent. Each step waits for the screen; on a mismatch
 * Enter is not pressed and the person finishes in the tab.
 */
async function codexFeedback(plugin, tab, dialog, data, reply) {
  const text = cleanInput(String(data.feedback || "")).replace(/\s+/g, " ").trim();
  if (!text || text.length > MAX_FEEDBACK_CHARS) return reply(false, plugin.t("input.feedbackBad"));
  const field = dialog && dialog.feedback;
  if (!field || field.n !== data.option || data.text !== field.label) {
    return reply(false, plugin.t("input.dialogChanged"));
  }
  const stdin = await plugin.ptyInput(tab.leaf);
  if (!stdin) return reply(false, plugin.t("input.noInput"));
  const seen = async (test) => {
    for (let waited = 0; waited <= SCREEN_WAIT_MS; waited += SCREEN_POLL_MS) {
      await pause(SCREEN_POLL_MS);
      if (test(plugin.screenLines(tab.leaf))) return true;
    }
    return false;
  };
  stdin.write(String(field.n));
  if (!(await seen((lines) => codexScreenState(lines) === "idle"))) {
    return reply(false, plugin.t("input.feedbackField"));
  }
  stdin.write(text);
  if (!(await seen((lines) => squash(composerText(lines)) === squash(text)))) {
    return reply(false, plugin.t("input.textMismatch"));
  }
  await pause(ENTER_DELAY_MS);         // a fast Enter right after typing counts as part of a paste
  stdin.write("\r");
  reply(true);
}

/** Whether this command answers on Codex's screen; the reply is read after it ran. */
export function screenCommand(name) {
  return CODEX_SCREEN_COMMANDS.has(name);
}

/** The card shows the text, so a window the command opened is closed: it covers the composer. */
export function commandOutput(plugin, tab, command) {
  const out = extractCodexCommandOutput(plugin.screenLines(tab.leaf), command);
  if (!out?.panel) return out;
  plugin.ptyInput(tab.leaf).then((stdin) => stdin?.write("\x1b"));
  return { ...out, panel: false };
}
