import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import { expect, test } from "./fixtures.mjs";

const source = esbuild.buildSync({
  stdin: {
    contents: 'export { WhatsNewMethods } from "./whats-new"; export { translate } from "./i18n";',
    resolveDir: fileURLToPath(new URL("../../obsidian-plugin/src/", import.meta.url)),
  },
  bundle: true, write: false, format: "iife", globalName: "Updates", external: ["obsidian"],
}).outputFiles[0].text;

const cards = {
  en: [
    ["Slots follow terminal tabs", "Switching conversations in a terminal tab keeps its place in the workspace. You can release a slot held for a session awaiting restore."],
    ["Preview transfers from tab groups", "When you create a workspace from a group, Atlas shows where each assigned session will move from."],
    ["Long autonomous runs", "Cards for Codex goal mode and long Claude Code runs show the current work, and Previous messages goes straight to your prompt."],
    ["A free number in the title", "When the name is taken, Resume with… names the new session \"Title (2)\". The session, its tab and the list show the same name."],
  ],
  ru: [
    ["Место следует за вкладкой", "Если во вкладке сменить сессию, новая сессия займёт то же место. Место сессии, ожидающей восстановления, можно освободить."],
    ["Перенос из группы с подтверждением", "При создании воркспейса из группы Atlas покажет, откуда перенесёт уже размещённые сессии."],
    ["Длинные автономные сессии", "Карточка Codex в режиме цели или долгой сессии Claude Code показывает текущую работу, а «Предыдущие сообщения» сразу доходят до твоего запроса."],
    ["Свободный номер в названии", "Если название занято, «Открыть с помощью…» даст новой сессии «Название (2)». Сессия, вкладка и список показывают одно имя."],
  ],
};

test("What's new shows the localized 2.23.0 highlights", async ({ page, lang }) => {
  await page.evaluate(() => {
    // Supply the Obsidian APIs that the real modal uses to render into the browser DOM.
    const element = HTMLElement.prototype;
    element.createEl = function (tag, { cls, text, href, attr } = {}) {
      const child = document.createElement(tag);
      if (cls) child.className = cls;
      if (text) child.textContent = text;
      if (href) child.href = href;
      for (const [name, value] of Object.entries(attr || {})) child.setAttribute(name, value);
      this.appendChild(child);
      return child;
    };
    element.createDiv = function (opts) { return this.createEl("div", opts); };
    element.createSpan = function (opts) { return this.createEl("span", opts); };
    element.addClass = function (cls) { this.classList.add(cls); };
    element.empty = function () { this.replaceChildren(); };
    window.require = () => ({
      Modal: class {
        modalEl = document.body.createDiv({ cls: "modal" });
        titleEl = this.modalEl.createEl("h2");
        contentEl = this.modalEl.createDiv({ cls: "modal-content" });
        setTitle(text) { this.titleEl.textContent = text; }
        open() { this.onOpen(); }
        close() { this.onClose(); this.modalEl.remove(); }
      },
      setIcon(node, icon) { node.dataset.icon = icon; },
    });
  });
  await page.addScriptTag({ content: source });
  await page.evaluate((language) => {
    const { WhatsNewMethods, translate } = window.Updates;
    const plugin = Object.assign(new WhatsNewMethods(), { t: key => translate(language, key) });
    plugin.showWhatsNew();
  }, lang);

  const modal = page.locator(".sa-updates");
  await expect(modal.locator(".sa-updates-version")).toHaveText("AI Session Atlas · 2.23.0");
  await expect(modal.locator(".sa-update-card h3")).toHaveText(cards[lang].map(([title]) => title));
  await expect(modal.locator(".sa-update-card p")).toHaveText(cards[lang].map(([, description]) => description));
  await expect(modal.locator(".sa-update-icon[data-icon='layout-grid']")).toHaveCount(1);
  await expect(modal.locator(".sa-update-icon[data-icon='arrow-right-left']")).toHaveCount(1);
  await expect(modal.locator(".sa-update-icon[data-icon='bot']")).toHaveCount(1);
  await expect(modal.locator(".sa-update-icon[data-icon='copy-plus']")).toHaveCount(1);
  await expect(modal.getByRole("link")).toHaveAttribute("href", /\/releases\/tag\/2\.23\.0$/);
});
