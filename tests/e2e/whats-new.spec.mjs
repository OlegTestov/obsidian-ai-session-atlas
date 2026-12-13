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
    ["A page for each agent", "Open Agents to check the executable and version, choose the data folder and manage integrations."],
    ["Preview the launch command", "Set a command and default arguments, then copy the launch command with the flags Atlas adds."],
    ["Obsidian secrets", "Store environment values as Obsidian secrets and use them in new agent tabs."],
    ["An agent for manual summaries", "Choose the agent for summaries and handoffs independently of classification."],
  ],
  ru: [
    ["У каждого агента своя страница", "В разделе «Агенты» можно проверить путь к программе и её версию, выбрать папку данных и управлять интеграциями."],
    ["Предпросмотр команды", "Задай команду и аргументы по умолчанию и скопируй команду запуска с флагами Atlas."],
    ["Секреты Obsidian", "Храни значения переменных окружения в секретах Obsidian и используй их в новых вкладках."],
    ["Агент для ручных сводок", "Выбери агента для сводок и передачи сессий отдельно от агента классификации."],
  ],
};

test("What's new shows the localized 2.24.0 highlights", async ({ page, lang }) => {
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
  await expect(modal.locator(".sa-updates-version")).toHaveText("AI Session Atlas · 2.24.0");
  await expect(modal.locator(".sa-update-card h3")).toHaveText(cards[lang].map(([title]) => title));
  await expect(modal.locator(".sa-update-card p")).toHaveText(cards[lang].map(([, description]) => description));
  await expect(modal.locator(".sa-update-icon[data-icon='list']")).toHaveCount(1);
  await expect(modal.locator(".sa-update-icon[data-icon='terminal']")).toHaveCount(1);
  await expect(modal.locator(".sa-update-icon[data-icon='bot']")).toHaveCount(1);
  await expect(modal.locator(".sa-update-icon[data-icon='key-round']")).toHaveCount(1);
  await expect(modal.getByRole("link")).toHaveAttribute("href", /\/releases\/tag\/2\.24\.0$/);
});
