// Dictionaries register by area before the rest of the classic scripts run.
(function (root) {
  const dicts = { en: {}, ru: {} };
  const rules = new Map();
  let lang = "en", separator = ".";

  /** Add a part of the dictionary: {en: {key: text}, ru: {key: text}}. Area keys do not overlap. */
  function add(part) {
    for (const [lg, entries] of Object.entries(part || {})) {
      dicts[lg] = dicts[lg] || {};
      if (wanted && lg.toLowerCase() === wanted.toLowerCase()) setLang(lg);
      for (const [key, value] of Object.entries(entries)) {
        if (key in dicts[lg] && dicts[lg][key] !== value) throw new Error(`i18n: key ${key} already exists (${lg})`);
        dicts[lg][key] = value;
      }
    }
  }

  function setLang(value) {
    const tag = String(value || "").toLowerCase();
    lang = Object.keys(dicts).find(key => key.toLowerCase() === tag) || (tag.startsWith("ru") ? "ru" : "en");
    separator = (1.1).toLocaleString(locale())[1];
    if (root.document && root.document.documentElement) root.document.documentElement.lang = lang;
    return lang;
  }

  function lookup(key) {
    if (key in dicts[lang]) return dicts[lang][key];
    if (key in dicts.en) return dicts.en[key];
    return key;                                   // missing translation: the key shows at once, and the test catches it
  }

  function fill(text, vars) {
    return vars ? String(text).replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m)) : text;
  }

  /** String by key; {name} is replaced from vars. */
  function i18n(key, vars) {
    return fill(lookup(key), vars);
  }

  /** Integer forms: [one, few, many] in Russian, [other] in Japanese/Chinese, [one, other] elsewhere. */
  function i18nN(key, n, vars) {
    const forms = lookup(key);
    if (!Array.isArray(forms)) return fill(forms, Object.assign({ n }, vars));
    const source = key in dicts[lang] ? lang : "en";
    return fill(forms[pluralIndex(source, n)], Object.assign({ n }, vars));
  }

  function pluralIndex(lg, n) {
    if (!rules.has(lg)) rules.set(lg, new Intl.PluralRules(lg));
    const category = rules.get(lg).select(n);
    if (category === "one" || lg === "zh-CN" || lg === "ja") return 0;
    // In es, fr and pt-BR, even multiples of a million use the ordinary plural here.
    return lg === "ru" && category !== "few" ? 2 : 1;
  }

  /** A data value (status, sensitivity, source) in words; a value with no words shows as is. */
  function i18nValue(group, value) {
    const key = `value.${group}.${value}`;
    return value != null && (key in dicts[lang] || key in dicts.en) ? lookup(key) : value;
  }

  /** Locale for dates and numbers. */
  function locale() {
    return lang === "ru" ? "ru-RU" : lang === "en" ? "en-GB" : lang;
  }

  function decimal(text) {
    return String(text).replace(".", separator);
  }

  /** Markup: data-i18n is the text, data-i18n-title / -placeholder / -aria-label are attributes. */
  function applyDom(doc) {
    doc.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = i18n(el.dataset.i18n); });
    for (const attr of ["title", "placeholder", "aria-label"]) {
      doc.querySelectorAll(`[data-i18n-${attr}]`).forEach((el) => {
        el.setAttribute(attr, i18n(el.getAttribute(`data-i18n-${attr}`)));
      });
    }
  }

  const api = { add, setLang, lang: () => lang, i18n, i18nN, i18nValue, locale, decimal, dicts, pluralIndex, applyDom };
  root.I18N = api;
  root.i18n = i18n;
  root.i18nN = i18nN;
  root.i18nValue = i18nValue;
  let wanted = null;
  try { wanted = new URLSearchParams(root.location.search).get("lang"); } catch { /* no address */ }
  // Browser defaults stay unchanged. Only a query parameter opts into another language.
  const browser = String(root.navigator?.language || "").toLowerCase();
  setLang(wanted || (browser.startsWith("ru") ? "ru" : "en"));
  // Page scripts sit at the end of body: the markup exists and the dictionaries load before this call.
  root.addEventListener("DOMContentLoaded", () => applyDom(root.document));
})(window);
