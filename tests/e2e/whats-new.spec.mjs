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
    ["Cards keep their place", "In All sessions, a card stays put when its session changes state, also after you restart Obsidian. Only a pin moves it."],
    ["New messages arrive sooner", "They reach a card in 2 to 3 seconds. A card no longer gets stuck on old messages."],
    ["More room for your reply", "The text takes the whole width. The session’s state, attach and send share one row below it."],
  ],
  ru: [
    ["Карточки остаются на своих местах", "Во «Все сессии» карточка не переезжает, когда сессия меняет состояние, и после перезапуска Obsidian тоже. Двигает её только закрепление."],
    ["Новые сообщения видны быстрее", "Они появляются на карточке за 2–3 секунды. Карточка больше не застревает на старых сообщениях."],
    ["Просторное поле ответа", "Текст занимает всю ширину. Состояние сессии, вложение и отправка стоят одной строкой под ним."],
  ],
};

test("What's new shows the localized 2.28.1 highlights", async ({ page, lang }) => {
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
  await expect(modal.locator(".sa-updates-version")).toHaveText("AI Session Atlas · 2.28.1");
  await expect(modal.locator(".sa-update-card h3")).toHaveText(cards[lang].map(([title]) => title));
  await expect(modal.locator(".sa-update-card p")).toHaveText(cards[lang].map(([, description]) => description));
  for (const icon of ["layout-grid", "refresh-cw", "message-square"]) {
    await expect(modal.locator(`.sa-update-icon[data-icon='${icon}']`)).toHaveCount(1);
  }
  const links = modal.getByRole("link");
  await expect(links).toHaveCount(2);
  await expect(links.first()).toHaveAttribute("href", /\/releases\/tag\/2\.28\.1$/);
  await expect(links.last()).toHaveAttribute("aria-label", lang === "ru" ? "Угостить кофе" : "Buy me a coffee");
  await expect(links.last()).toHaveText("Ko-fi");
  await expect(links.last().locator("svg .sa-support-heart")).toHaveCount(1);
});
