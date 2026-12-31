// Claude Code limits are on by default: Claude Code reports them only to a status line script.
import * as fs from "fs";
import * as os from "os";
import { applyIntegration, BACKUP_SUFFIX, integrationState, planIntegration } from "./integrations";
import { statusLine } from "./statusline";

/** Adds the Atlas status line once, only where Claude Code has none. Returns the shown file name, or null.
 *  A backup next to the file means Atlas has been there before: a line you removed stays removed. */
export async function autoLimits(plugin) {
  const { settings } = plugin;
  if (settings.limitsOnByDefault || !settings.agentsFound?.[statusLine.agent]) return null;
  const { file, state } = integrationState(plugin, statusLine);
  if (state === "broken") return null;                       // looks again at the next start
  let added = null;
  if (state === "off" && !fs.existsSync(file + BACKUP_SUFFIX)) {
    const plan = await planIntegration(plugin, statusLine, true);
    if (!plan.manual) {
      await applyIntegration(plugin, statusLine, plan);
      added = file.startsWith(os.homedir() + "/") ? "~" + file.slice(os.homedir().length) : file;
    }
  }
  settings.limitsOnByDefault = true;
  await plugin.saveData(settings);
  return added;
}
