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
    ["Idle Codex sessions are back in view", "A Codex session that has finished is listed under Waiting for you and sends a notification."],
    ["Next session in one command", "Open the tab with a pending question or an unread answer. Assign a key in Obsidian’s hotkey settings."],
    ["/status on a Codex card", "Atlas shows the answer on the card and closes the window that Codex opens in the terminal."],
  ],
  ru: [
    ["Свободные сессии Codex снова видны", "Сессия Codex, которая закончила работу, стоит в «Ждут тебя» и присылает уведомление."],
    ["Следующая сессия одной командой", "Команда открывает вкладку, где тебя ждёт вопрос или непрочитанный ответ. Клавишу назначь в настройках Obsidian."],
    ["Команда /status на карточке Codex", "Atlas показывает ответ на карточке и закрывает окно, которое Codex открывает в терминале."],
  ],
};

test("What's new shows the localized 2.28.0 highlights", async ({ page, lang }) => {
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
  await expect(modal.locator(".sa-updates-version")).toHaveText("AI Session Atlas · 2.28.0");
  await expect(modal.locator(".sa-update-card h3")).toHaveText(cards[lang].map(([title]) => title));
  await expect(modal.locator(".sa-update-card p")).toHaveText(cards[lang].map(([, description]) => description));
  for (const icon of ["bell", "skip-forward", "gauge"]) {
    await expect(modal.locator(`.sa-update-icon[data-icon='${icon}']`)).toHaveCount(1);
  }
  await expect(modal.getByRole("link")).toHaveAttribute("href", /\/releases\/tag\/2\.28\.0$/);
});
