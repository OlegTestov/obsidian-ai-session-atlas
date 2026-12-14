import path from "node:path";
import { expect, run, test } from "./fixtures.mjs";

const search = { es: "Buscar", "zh-CN": "搜索", de: "Suche", fr: "Recherche", ja: "検索", "pt-BR": "Pesquisar" };

for (const [lang, label] of Object.entries(search)) {
  test("catalog language and layout " + lang, async ({ page }, info) => {
    const request = page.waitForRequest(r => r.url().includes("/api/sessions?"));
    await page.goto(run.base + "/?lang=" + lang);
    await expect(page.locator("html")).toHaveAttribute("lang", lang);
    await expect(page.locator("#view-search")).toHaveText(label);
    expect((await request).headers()["x-atlas-lang"]).toBe(lang);
    await expect(page.locator("#list .row").first()).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const file = "catalog-" + lang + "-" + info.project.use.colorScheme + ".png";
    const dir = process.env.LIVE_SHOT_DIR;
    await page.screenshot({ path: dir ? path.join(dir, file) : info.outputPath(file) });
    // Resuming with another agent can put a long handoff path in the first prompt and title.
    await page.locator("#list .row .t").first().evaluate(title => {
      title.prepend("Read /tmp/" + "project".repeat(12) + "/handoff.md ");
    });
    for (const width of [1440, 960, 420]) {
      await page.setViewportSize({ width, height: 900 });
      const overflow = await page.evaluate(() => {
        const nodes = document.querySelectorAll("html, #views, #app, #filter-body, #list, #filters, #app .seg, #app button");
        return Array.from(nodes).filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 2)
          .map(el => [el.id || el.className, el.scrollWidth - el.clientWidth, el.innerText.slice(0, 60)]);
      });
      expect(overflow, lang + " at " + width + "px").toEqual([]);
    }
  });
}
