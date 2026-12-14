import { checkDictionary, languages } from "./helpers/locales.mjs";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { JS, ROOT, WEB, loadPage, pageOrder } from "./helpers/page.mjs";

const CYR = /[А-Яа-яЁё]/;

/** JS strings and templates without comments: [{line, text}]. Regexes are skipped as /…/. */
function jsStrings(src) {
  const out = [];
  let i = 0, line = 1, prev = "";
  const push = (text, at) => out.push({ line: at, text });
  while (i < src.length) {
    const c = src[i], d = src[i + 1];
    if (c === "\n") { line++; i++; continue; }
    if (c === "/" && d === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && d === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) { if (src[i] === "\n") line++; i++; }
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const at = line; let j = i + 1, text = "";
      while (j < src.length && src[j] !== c) {
        if (src[j] === "\\") { text += src[j] + src[j + 1]; j += 2; continue; }
        if (src[j] === "\n") line++;
        text += src[j]; j++;
      }
      push(text, at); i = j + 1; prev = c; continue;
    }
    // A regex: "/" where it cannot be a division.
    if (c === "/" && /[(,=:[!&|?{};]|^$/.test(prev.trim() || "")) {
      let j = i + 1, inClass = false;
      while (j < src.length && src[j] !== "\n") {
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === "[") inClass = true;
        else if (src[j] === "]") inClass = false;
        else if (src[j] === "/" && !inClass) break;
        j++;
      }
      i = j + 1; prev = "/"; continue;
    }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out;
}

function htmlProblems(src) {
  const out = [];
  src.split("\n").forEach((l, n) => {
    const visible = l.replace(/<script[^>]*>.*?<\/script>/g, "").replace(/<!--.*?-->/g, "");
    const texts = [...visible.matchAll(/>([^<]+)</g)].map((m) => m[1])
      .concat([...visible.matchAll(/(?:title|placeholder|aria-label)="([^"]*)"/g)].map((m) => m[1]));
    for (const t of texts) if (CYR.test(t)) out.push({ line: n + 1, text: t.trim() });
  });
  return out;
}

function keysUsed(src) {
  const keys = [];
  for (const m of src.matchAll(/\bi18nN?\(\s*["'`]([^"'`$]+)["'`]/g)) keys.push(m[1]);
  for (const m of src.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) keys.push(m[1]);
  return keys;
}

// The dictionaries, loaded the browser way: i18n.js first, then every lang-*.js.
const translations = loadPage(pageOrder().filter((f) => f === "i18n.js" || f.startsWith("lang-"))).I18N;
const { dicts } = translations;

const pageFiles = fs.readdirSync(JS).filter((f) => f.endsWith(".js") && f !== "i18n.js" && !f.startsWith("lang-"))
  .map((f) => path.join(JS, f)).concat([path.join(WEB, "index.html")]);

describe("page code", () => {
  for (const file of pageFiles) {
    const rel = path.relative(ROOT, file);
    const src = fs.readFileSync(file, "utf8");
    test(`${rel}: no Cyrillic in strings or markup text`, () => {
      const found = file.endsWith(".html") ? htmlProblems(src) : jsStrings(src).filter((s) => CYR.test(s.text));
      assert.deepEqual(found.map((f) => `${rel}:${f.line} ${JSON.stringify(f.text.slice(0, 80))}`), []);
    });
    test(`${rel}: every i18n key exists in every locale`, () => {
      const missing = [];
      for (const key of keysUsed(src)) {
        for (const lg of languages) if (!Object.hasOwn(dicts[lg] ?? {}, key)) missing.push(`${key} (${lg})`);
      }
      assert.deepEqual(missing, []);
    });
  }
});

describe("dictionaries", () => {
  test("resume and feed counts use singular forms for a single message or prompt", () => {
    translations.setLang("en");
    assert.equal(translations.i18nN("rw.messages", 1), "1 message");
    assert.match(translations.i18nN("feed.noMatchInTurns", 1), /\(1 prompt\)/);
    translations.setLang("fr");
    assert.equal(translations.i18nN("rw.messages", 0), "0 message");
    assert.equal(translations.i18nN("rw.messages", 2), "2 messages");
  });

  for (const lang of languages) test(lang + " keys, substitutions and count forms", () => {
    checkDictionary(dicts[lang], lang, dicts.en);
    assert.equal(translations.setLang(lang), lang);
    const forms = dicts[lang]["search.sessions"];
    for (const n of [0, 1, 2, 5, 11, 21, 22, 1000000]) {
      const category = new Intl.PluralRules(lang).select(n);
      const index = category === "one" ? 0 : category === "few" ? 1 : forms.length - 1;
      assert.equal(translations.i18nN("search.sessions", n), forms[index].replace("{n}", n + ""));
    }
  });

  test("explicit pins, legacy browser defaults and missing plural keys", () => {
    const page = loadPage(pageOrder().filter(f => f === "i18n.js" || f.startsWith("lang-")), {
      setup(ctx) { ctx.navigator.language = "de-DE"; },
    });
    const i = page.I18N;
    assert.equal(i.lang(), "en");
    assert.equal(i.setLang("zh-cn"), "zh-CN");
    delete i.dicts["zh-CN"]["search.sessions"];
    assert.equal(i.i18nN("search.sessions", 2), "2 sessions");
    assert.equal(i.setLang("pt-br"), "pt-BR");
    assert.equal(i.setLang("xx"), "en");
  });
});

test("the card header localizes session kinds and preserves unfamiliar values", async () => {
  const page = loadPage(pageOrder().filter(file => file !== "init.js"));
  page.Option = class {};
  const text = [];
  page.document.createTextNode = value => { text.push(value.trim()); return value; };
  for (const [lang, updated, justNow, interactive, automation] of [
    ["en", "updated", "just now", "interactive", "automated run"],
    ["ru", "обновлена", "только что", "интерактивная", "автоматический запуск"],
  ]) {
    page.I18N.setLang(lang);
    for (const [kind, label] of [["interactive", interactive], ["automation", automation], ["other-run", "other-run"]]) {
      page.api = async () => ({ session_id: "demo", session_kind: kind, last_activity_at: new Date().toISOString() });
      await page.openCard("demo");
      assert.equal(text.pop(), `${label} · ${updated} ${justNow}`);
    }
  }
});

test("the index timestamp reads naturally with relative times", () => {
  const page = loadPage(pageOrder().filter(file => file !== "init.js"));
  const when = mins => page.ago(new Date(Date.now() - mins * 60000).toISOString());
  assert.equal(page.i18n("search.indexedAt", { when: when(0) }), "index updated just now");
  page.I18N.setLang("ru");
  assert.equal(page.i18n("search.indexedAt", { when: when(0) }), "индекс обновлён только что");
  assert.equal(page.i18n("search.indexedAt", { when: when(5) }), "индекс обновлён 5 мин назад");
});
