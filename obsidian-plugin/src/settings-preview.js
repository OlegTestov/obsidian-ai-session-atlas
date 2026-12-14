import { shortPath } from "./agent-home";
import { execFile } from "child_process";
import * as path from "path";
import { agentTabEnv, terminalAgent } from "./launch-request";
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
          return resolve({ invalid: true, error: plugin.t("agentSettings.previewReserved", { option }) });
        }
        if (error?.code === 66) return resolve({ invalid: true, error: plugin.t("agentSettings.previewQuoting") });
        if (error || cwd && !stdout) return resolve({ error: plugin.t("agentSettings.previewFailed") });
        if (!cwd) return resolve({});
        const [start, count, ...entries] = stdout.split("\0").slice(0, -1);
        const userStart = Number(start);
        const userEnd = userStart + Number(count);
        if (!entries.length || entries.length % 2 || !/^\d+$/.test(start) || !/^\d+$/.test(count)
            || userEnd > entries.length / 2) {
          return resolve({ error: plugin.t("agentSettings.previewFailed") });
        }
        const parts = [{ text: `cd ${shellQuote(cwd)} && `, display: `cd ${shellQuote(shortPath(cwd))} && `, atlas: false }];
        const positionalCwd = terminalAgent(kind).settings?.positionalCwd;
        const firstArgument = 1 + Number(!!detected?.launch?.execInterpreter);
        for (let i = 0; i < entries.length; i += 2) {
          const label = entries[i];
          const word = entries[i + 1];
          const space = i ? " " : "";
          const position = i / 2;
          const atlas = position >= firstArgument && (position < userStart || position >= userEnd);
          const mail = atlas && (/^--(?:mcp-config|allowedTools)=|^mcp_servers\.agent-mail\./.test(word)
            || word === "-c" && entries[i + 3]?.startsWith("mcp_servers.agent-mail."));
          const part = { text: space + shellQuote(word), atlas, mail, label };
          if (positionalCwd && position === firstArgument) part.projectFolder = true;
          if (position < firstArgument || part.projectFolder) part.display = space + shellQuote(shortPath(word));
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
