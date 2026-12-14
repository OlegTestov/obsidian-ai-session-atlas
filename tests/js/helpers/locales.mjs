import assert from "node:assert/strict";

export const languages = ["en", "ru", "es", "zh-CN", "de", "fr", "ja", "pt-BR"];
const slots = text => (text.match(/\{\w+\}/g) ?? []).sort();

export function checkDictionary(table, lang, en) {
  assert.deepEqual(Object.keys(table).sort(), Object.keys(en).sort(), lang);
  const rules = new Intl.PluralRules(lang);
  const categories = new Set([0, 1, 2, 5, 11, 21].map(n => rules.select(n)));
  for (const [key, source] of Object.entries(en)) {
    const label = lang + " " + key;
    const value = table[key];
    assert.equal(Array.isArray(value), Array.isArray(source), label);
    if (Array.isArray(value)) assert.equal(value.length, categories.size, label);
    const expected = slots(Array.isArray(source) ? source[0] : source);
    for (const text of [value].flat()) {
      assert.equal(typeof text, "string", label);
      if (source) assert.ok(text.trim(), label);
      assert.deepEqual(slots(text), expected, label);
      if (lang !== "ru" && typeof source === "string") {
        const names = /\b(?:Atlas|Obsidian|Claude Code|Claude|Codex|OpenCode|Agent Mail)\b/g;
        for (const name of source.match(names) ?? []) assert.ok(text.includes(name), label + " missing " + name);
        const syntax = /\x60[^\x60]+\x60|~\/[a-zA-Z0-9_./-]*[a-zA-Z0-9/]|--model sonnet|--profile demo|--model provider\/model|provider\/model|atlas ensure|opencode serve|claude -p|codex exec|mail_peers|hooks\.PermissionRequest|[a-z_]+\.(?:json|py|log)|KEY=VALUE|DEMO_MODE=test|vault:Private|Clients -> work|\bOR\b|\/(?:hooks|loop|goal|compact|status)\b/g;
        for (const token of source.match(syntax) ?? []) assert.ok(text.includes(token), label + " missing " + token);
      }
    }
  }
}
