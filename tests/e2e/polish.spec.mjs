// Small things that make Search, Statistics and the compact cards look finished.
import { expect, test } from "./fixtures.mjs";

const middle = r => r.y + r.height / 2;

test("Search: labels of a row share one line, and a filter chip does not shift the list", async ({ page, open }) => {
  await open("search");
  const row = page.locator("#list .row").first();
  await expect(row).toBeVisible();
  const mids = await row.locator(".meta > *").evaluateAll(all => all.map(e => e.getBoundingClientRect()).map(r => r.y + r.height / 2));
  expect(mids.length).toBeGreaterThan(1);
  expect(Math.max(...mids) - Math.min(...mids)).toBeLessThanOrEqual(1);

  const top = (await page.locator("#list").boundingBox()).y;
  await page.locator("#q").fill("login");
  await expect(page.locator("#chips .chip").first()).toBeVisible();
  expect((await page.locator("#list").boundingBox()).y).toBe(top);
});

test("Search: the heading of an empty category block is hidden, a two-line checkbox label starts at its box", async ({ page, open }) => {
  const heading = page.locator("#filter-body h2:has(+ #domains)");
  let domains = [];
  await page.route("**/api/facets*", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), domains } });
  });
  await open("search");
  await expect(page.locator("#list .row").first()).toBeVisible();
  await expect(heading).toBeHidden();
  domains = ["work"];
  await page.reload();
  await expect(page.locator("#domains label")).toHaveCount(1);
  await expect(heading).toBeVisible();
  const label = page.locator("#filter-body label:has(input[type=checkbox])").first();
  const [text, input] = [await label.boundingBox(), await label.locator("input").boundingBox()];
  expect(middle(input) - text.y).toBeLessThan(16);
});

test("the keyboard focus and checkboxes use the page's colour", async ({ page, open }) => {
  await open("search");
  const colours = await page.locator("#q").evaluate(q => {
    q.focus();
    const probe = document.body.appendChild(document.createElement("i"));
    probe.className = "pill acc";                       // drawn in the page's colour
    const accent = getComputedStyle(probe).color;
    probe.remove();
    return [accent, getComputedStyle(q).outlineColor, getComputedStyle(document.documentElement).accentColor];
  });
  expect(new Set(colours).size).toBe(1);
});

test("switches and filter chips answer the pointer", async ({ page, open }) => {
  await open("search");
  await page.locator("#q").fill("login");
  const chip = page.locator("#chips .chip").first();
  await expect(chip).toBeVisible();
  const paint = node => node.evaluate(e => getComputedStyle(e).backgroundColor);
  for (const [view, node] of [["search", chip], ["stats", page.locator("#stats-bar .seg button:not(.on)").first()]]) {
    await page.locator(`#view-${view}`).click();
    await expect(node).toBeVisible();
    await page.mouse.move(0, 0);
    const calm = await paint(node);
    await node.hover();
    await expect.poll(() => paint(node), view).not.toBe(calm);
  }
});

test("a card line that does not fit fades out, and its end is readable when scrolled", async ({ page, open }) => {
  await open("active");
  const line = page.locator("#active-grid .acard .hscroll").first();
  await expect(line).toBeVisible();
  const style = await line.evaluate(e => [getComputedStyle(e).maskImage, parseFloat(getComputedStyle(e).paddingRight)]);
  expect(style[0]).toContain("linear-gradient");
  expect(style[1]).toBeGreaterThanOrEqual(14);           // the faded strip is empty at the end of the line
});
