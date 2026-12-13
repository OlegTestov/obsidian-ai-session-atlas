import * as path from "path";
import { sameEntry, taggedScript } from "./integrations";
import { shellQuote, shellWords } from "./shell-words";
function isOurStatusLine(command) {
  const words = typeof command === "string" && shellWords(command.replace(/(^| )~\//g, "$1/"));
  return words?.length === 2 && taggedScript(words, "statusline.py");
}

function statusLineCommand(python, runtime) {
  return [python, path.join(runtime, "atlas", "statusline.py")].map(shellQuote).join(" ");
}

export const statusLine = {
  id: "claude-status-line", title: "setup.limits", desc: "setup.limits.desc", key: "statusLine",
  agent: "claude", file: "settings.json", aliases: ["Claude Code", "status line", "строка статуса"],
  read(data, known) {
    const entry = data.statusLine;
    if (entry === undefined) return null;
    if (!isOurStatusLine(entry?.command) || entry.type !== "command") throw new Error("foreign");
    return !known || sameEntry(known, entry) ? entry : null;
  },
  create(_plugin, python, runtime) {
    return { type: "command", command: statusLineCommand(python, runtime) };
  },
  removable: () => true,
  change(data, entry, install) {
    if (install && !("statusLine" in data)) data.statusLine = entry;
    else if (!install && sameEntry(data.statusLine, entry)) delete data.statusLine;
    else throw new Error("changed");
    return data;
  },
};

export { isOurStatusLine, statusLineCommand };
