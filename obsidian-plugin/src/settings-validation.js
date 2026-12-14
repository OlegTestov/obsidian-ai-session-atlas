import * as fs from "fs";
import { absoluteAgentHome } from "./agent-home";
import { textToDomains, textToRules, textToPrefixes } from "./config-form";

const invalidFolder = name => !name || name !== name.trim() || name === "." || name === ".." ||
  /[/\\]/.test(name) || name.includes("\0");

export function validateLines(text, field, t, domains, saved = false) {
  const seen = new Set();
  const problems = [];
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (!line) continue;
    const error = (key, vars) => problems.push(t("cfg.error." + key, { n: index + 1, line, ...vars }));
    if (field === "sensitive") {
      const area = line.startsWith("vault:");
      const name = area ? line.slice(6) : line;
      const parent = name.split("/")[0];
      if (seen.has(line)) error("duplicate");
      else if (!area && /^vault:/i.test(line)) error("lowercase", { name: line.slice(6) });
      else if (area && name.includes("/")) {
        if (invalidFolder(parent) || /^vault\s*:|->|→/i.test(parent)) error("folder");
        else error("nestedExclusion", { folder: parent });
        if (saved) error("savedExclusion");
      } else if (invalidFolder(name) || /^vault\s*:/i.test(name) || /->|→/.test(name)) error("folder");
      seen.add(line);
    } else if (field === "domains") {
      const id = textToDomains(line)[0]?.id;
      if (!id || seen.has(id)) error("id");
      seen.add(id);
    } else {
      const [name, id] = textToRules(line)[0] ?? [];
      if (/->\S/.test(line)) error("space");
      else if (!name || !id || /->|→/.test(name + id)) error("rule");
      else if (name.includes("/") && !invalidFolder(name.split("/")[0])) {
        error("nested", { folder: name.split("/")[0] });
        if (saved) error("savedRule", { folder: name.split("/")[0] });
      } else if (invalidFolder(name)) error("folder");
      else if (seen.has(name)) error("conflict", { folder: name });
      else if (!domains.some(domain => domain.id === id)) error("unknown", { id });
      seen.add(name);
    }
  }
  return problems.join("\n");
}

export function validatePrefixes(text, t) {
  for (const token of text.split(/[\s,;]+/).filter(Boolean)) {
    if (textToPrefixes(token).length) continue;
    const prefix = /^([a-z][a-z0-9]*)-\d+$/i.exec(token)?.[1];
    if (!prefix) return t("cfg.error.ticket", { token });
    return [t("cfg.error.prefix", { prefix, token }), /-\d$/.test(token) && t("cfg.error.digits")].filter(Boolean).join(" ");
  }
}

export function pathWarnings(text, t, shell = false) {
  const warnings = text.split("\n").map(line => line.trim()).filter(Boolean).flatMap(path => {
    const target = shell ? path : absoluteAgentHome(path);
    try {
      if (target && (shell ? fs.statSync(target).isFile() : fs.statSync(target).isDirectory())) {
        fs.accessSync(target, shell ? fs.constants.X_OK : fs.constants.R_OK);
        return [];
      }
    } catch { /* Offline paths remain valid configuration. */ }
    return [shell ? t("adv.shell.warning", { path }) : path];
  });
  if (!shell && warnings.length) return t("cfg.folderWarning", { paths: warnings.join(", ") });
  return warnings.join("\n");
}

function executable(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

export function validateCommand(value, t) {
  if (!value || /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/u.test(value)) return;
  if (!/^(?:~\/|\/)[^\r\n\0]*$/u.test(value)) return t("agentSettings.commandInvalid");
  const file = absoluteAgentHome(value);
  if (executable(file)) return;
  for (const match of value.matchAll(/\s+/gu)) {
    if (executable(absoluteAgentHome(value.slice(0, match.index)))) return t("agentSettings.options");
  }
  return t("agentSettings.checkPath");
}
