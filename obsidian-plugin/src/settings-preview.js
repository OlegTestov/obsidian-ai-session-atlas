import { execFile } from "child_process";
import * as path from "path";
import { agentTabEnv } from "./launch-request";
import { shellQuote } from "./shell-words";
import { resolvedLaunchEnv } from "./agent-resolver";

function compactArgument(plugin, word, label) {
  const prefix = word.match(/^[\w.-]+=/)?.[0] || "";
  if (!label) {
    const value = word.slice(prefix.length).trimStart();
    if (!value.startsWith("{") && !value.startsWith("[")) return null;
    try { JSON.parse(value); } catch { return null; }
  }
  return `${prefix}<${plugin.t(label || "agentSettings.atlasJson")}>`;
}

export async function previewAgentLaunch(plugin, kind, args, detected, cwd = "") {
  const script = plugin.agentScriptPath();
  const runtime = path.dirname(path.dirname(script));
  const env = { ...process.env, ...agentTabEnv(plugin.dataDir()), OBS_AGENT_ATLAS_RUNTIME: runtime };
  delete env.OBS_AGENT_ENV_FILE;
  delete env.OBS_AGENT_ATLAS_PYTHON;
  if (cwd) {
    const python = plugin.serverPython || (await plugin.findPython(runtime))?.path;
    if (python) env.OBS_AGENT_ATLAS_PYTHON = python;
  }
  if (detected?.childPath) env.PATH = detected.childPath;
  resolvedLaunchEnv(kind, detected?.launch, env);
  return new Promise(resolve => {
    const child = execFile("/bin/zsh", ["-f", script, kind, "settings-preview", "settings-preview", cwd],
      { env, timeout: 5000, encoding: "utf8" }, (error, stdout, stderr) => {
        if (error?.code === 65 || error?.code === 67) {
          const option = stderr.trim().replace(/^Reserved or invalid extra launch option: /, "");
          return resolve({ ...(error.code === 65 && { reserved: true }), error: plugin.t("agentSettings.previewReserved", { option }) });
        }
        if (error?.code === 66) return resolve({ error: plugin.t("agentSettings.previewQuoting") });
        if (error || cwd && !stdout) return resolve({ error: plugin.t("agentSettings.previewFailed") });
        if (!cwd) return resolve({});
        const [start, count, ...entries] = stdout.split("\0").slice(0, -1);
        const userStart = Number(start);
        const userEnd = userStart + Number(count);
        if (!entries.length || entries.length % 2 || !/^\d+$/.test(start) || !/^\d+$/.test(count)
            || userEnd > entries.length / 2) {
          return resolve({ error: plugin.t("agentSettings.previewFailed") });
        }
        const parts = [{ text: `cd ${shellQuote(cwd)} && `, atlas: true }];
        for (let i = 0; i < entries.length; i += 2) {
          const label = entries[i];
          const word = entries[i + 1];
          const space = i ? " " : "";
          const atlas = i / 2 < userStart || i / 2 >= userEnd;
          const part = { text: space + shellQuote(word), atlas };
          const compact = atlas ? compactArgument(plugin, word, label) : null;
          if (compact) part.display = space + compact;
          parts.push(part);
        }
        return resolve({ parts });
      });
    child.stdin.on("error", () => {});
    child.stdin.end(args + "\n");
  });
}
