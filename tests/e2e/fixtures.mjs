// Shared fixtures: the run's state from the global setup, the page language, and a page that fails
// the test on any console error, uncaught exception or failed request.
import fs from "node:fs";
import { test as base, expect } from "@playwright/test";

export { expect };

/** Written by global-setup.mjs: server address, temp folders, fixture ids and live PIDs. */
export const run = JSON.parse(fs.readFileSync(process.env.E2E_STATE, "utf8"));
export const ids = run.ids;

// Interface text the specs look for, in both languages (web/js/lang-*.js).
export const TEXT = {
  en: { agent: "Agent", agents: "Agents", sessions: n => `${n} session${n === 1 ? "" : "s"}`,
        resume: "Resume", rename: "Rename", save: "Save",
        renameNote: "The name is also saved in Claude Code itself — in the `claude --resume` list.",
        renameNoteCodex: "Codex renames the session itself too — in its session list and `codex resume`.", userPrompts: "User prompts",
        editedFiles: n => `Changed files (${n})`, deleteMenu: "Delete session…",
        deleteConfirm: "Delete permanently", rollout: "Codex conversation history",
        history: n => `${n} prompt${n === 1 ? "" : "s"} from the input history (↑)`,
        catalog: "Catalog data", running: "This session is still running", deleted: "Session deleted.",
        codexNote: "Codex deletes the session with its own command (codex delete)",
        working: "working", idle: "waiting", detailed: "detailed",
        turns: "Conversation", steps: "Steps", files: "Files", terminal: "Terminal", viewMode: "View mode",
        feed: "Session feed", background: "automated runs",
        cost: "API cost", codexLimits: /^Codex 5h 100%, used up, resets [^·]+ · wk 68%$/, codexLive: "/status · \\d{2}:\\d{2}$",
        claudeLimits: "Claude 5h 42% · wk 87% · 3 h ago", claudeAsOf: "Status line · \\d{2}:\\d{2} · stale", tokensTile: "Tokens", sessionsTile: "Sessions", you: "You", exit: "exit 1" },
  ru: { agent: "Агент", agents: "Агенты",
        sessions: n => `${n} ${pluralRu(n, "сессия", "сессии", "сессий")}`,
        resume: "Продолжить", rename: "Переименовать", save: "Сохранить",
        renameNote: "Имя сохранится и в самом Claude Code — в списке `claude --resume`.",
        renameNoteCodex: "Codex тоже переименует сессию у себя — в своём списке и в `codex resume`.", userPrompts: "Запросы пользователя",
        editedFiles: n => `Изменённые файлы (${n})`, deleteMenu: "Удалить сессию…",
        deleteConfirm: "Удалить навсегда", rollout: "История разговора Codex",
        history: n => `${n} ${pluralRu(n, "запрос", "запроса", "запросов")} из истории ввода (↑)`,
        catalog: "Данные каталога", running: "Сессия ещё работает", deleted: "Сессия удалена.",
        codexNote: "Codex удалит сессию своей командой (codex delete)",
        working: "работает", idle: "ждёт", detailed: "подробно",
        turns: "Переписка", steps: "Шаги", files: "Файлы", terminal: "Терминал", viewMode: "Режим отображения",
        feed: "Лента сессии", background: "автоматические запуски",
        cost: "Стоимость по API", codexLimits: /^Codex 5ч 100%, исчерпан, сброс в [^·]+ · нед 68%$/, codexLive: "/status · \\d{2}:\\d{2}$",
        claudeLimits: "Claude 5ч 42% · нед 87% · 3 ч назад", claudeAsOf: "Строка состояния · \\d{2}:\\d{2} · данные устарели", tokensTile: "Токены", sessionsTile: "Сессии", you: "Ты", exit: "exit 1" },
};

function pluralRu(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

/** GET a server API from the test itself, in the page language. */
export async function api(path, lang = "en") {
  const r = await fetch(run.base + path, { headers: { "X-Atlas-Lang": lang } });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
}

export const test = base.extend({
  lang: ["en", { option: true }],
  t: async ({ lang }, use) => { await use(TEXT[lang]); },

  page: async ({ page }, use) => {
    const problems = [];
    const allowed = [];                 // URL patterns a negative test expects to answer 4xx
    const expectedLogs = [];            // console error texts a negative test expects the page to log
    const isAllowed = url => allowed.some(re => re.test(url));
    page.on("console", msg => {
      if (msg.type() !== "error") return;
      if (expectedLogs.some(re => re.test(msg.text()))) return;
      // The browser logs every 4xx response as a console error too: those of allowed URLs are expected.
      if (/Failed to load resource/.test(msg.text()) && isAllowed(msg.location().url || "")) return;
      problems.push(`console: ${msg.text()} (${msg.location().url || "?"})`);
    });
    page.on("pageerror", err => problems.push(`uncaught: ${err.message}`));
    page.on("requestfailed", req => {
      // Aborted on purpose: search cancels a stale request; a reload cancels the poll in flight.
      if (/ERR_ABORTED/.test(req.failure()?.errorText || "")) return;
      problems.push(`request failed: ${req.method()} ${req.url()} ${req.failure()?.errorText}`);
    });
    page.on("response", res => {
      if (res.status() >= 400 && !isAllowed(res.url())) problems.push(`HTTP ${res.status()}: ${res.url()}`);
    });
    page.expectHttpError = re => allowed.push(re);
    page.expectConsoleError = re => expectedLogs.push(re);
    await use(page);
    // A poll still in flight when the test ends is not the test's failure.
    if (!page.isClosed()) await page.unrouteAll({ behavior: "ignoreErrors" });
    expect(problems, "console errors and failed requests").toEqual([]);
  },

  /** Open the page in the project's language: `open("active")`, `open("search", "#s=<id>")`. */
  open: async ({ page, lang }, use) => {
    await use(async (view = "search", hash = "") => {
      const params = new URLSearchParams(hash.replace(/^#/, ""));
      if (view !== "search") params.set("view", view);
      await page.goto(`${run.base}/?lang=${lang}#${params}`);
      await expect(page.locator("html")).toHaveAttribute("lang", lang);
    });
  },
});

/** Read back what the browser stored, to check a pick survives a reload. */
export async function stored(page, key) {
  return page.evaluate(k => JSON.parse(window.localStorage.getItem(k) || "null"), key);
}

export async function pickCardView(card, view) {
  await card.locator(".card-view-picker").click();
  await card.locator(`.card-view-menu button[data-view="${view}"]`).click();
}
