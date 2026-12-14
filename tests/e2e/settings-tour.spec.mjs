import fs from "node:fs";
import { expect, test } from "@playwright/test";
import { captureTourPage } from "../../tools/live/settings-layout.mjs";

test("the full pane and its text agree on field values, toggles, visible commands and hover", async ({ page }, info) => {
  await page.setContent(`
    <style>
      html, body { height: 100%; margin: 0 }
      body { overflow: clip; contain: strict }
      .vertical-tab-content { width: 480px; height: 240px; overflow: auto; background-color: Canvas }
      .modal.mod-settings .setting-item { padding: 18px }
      .setting-item.mod-navigable:hover { background-color: Highlight; cursor: pointer }
      .is-measuring { position: absolute; opacity: 0 }
    </style>
    <div class="modal mod-settings"><div class="vertical-tab-content">
      <div>Agents</div>
      <div class="setting-item mod-navigable"><div class="setting-item-name">Claude Code</div></div>
      <div>Language</div><select><option>Auto</option><option value="ru">Русский</option></select>
      <select class="is-measuring"><option>Too wide</option></select>
      <div>Notify</div><label class="checkbox-container is-enabled"><input type="checkbox"></label>
      <div>Font</div><input type="range" min="9" max="22" value="12">
      <input placeholder="Automatic"><textarea>Default</textarea><input type="password" value="hidden">
      <button hidden>Restart</button><button>Rescan</button><button>Open</button>
      <div style="height:1300px"></div>
      <details><summary>Show full command</summary><code>cd /fixture &amp;&amp; claude</code></details>
      <div style="border-bottom: 4px solid CanvasText">End</div>
    </div></div>`);
  const pane = page.locator(".vertical-tab-content:not([data-atlas-settings-shot])");
  await pane.locator("select:not(.is-measuring)").selectOption("ru");
  await pane.locator("textarea").fill("line one\nline two");
  const capture = async (name, hover) => {
    const base = info.outputPath(name);
    await captureTourPage(pane, base, hover);
    const png = fs.readFileSync(base + ".png");
    expect(png.readUInt32BE(20)).toBeGreaterThan(1300);
    await expect(page.locator("[data-atlas-settings-shot]")).toHaveCount(0);
    return { png, text: fs.readFileSync(base + ".txt", "utf8") };
  };
  const idle = await capture("01-main-en");
  // An image can have the correct dimensions but be blank below Obsidian's original viewport.
  const paintedToBottom = await page.evaluate(async data => {
    const image = new Image();
    image.src = "data:image/png;base64," + data;
    await image.decode();
    const ctx = document.createElement("canvas").getContext("2d");
    ctx.drawImage(image, 200, image.height - 8, 24, 8, 0, 0, 24, 8);
    const pixel = y => ctx.getImageData(22, y, 1, 1).data.join();
    return pixel(0) !== pixel(7);
  }, idle.png.toString("base64"));
  expect(paintedToBottom).toBe(true);
  expect(idle.text.trim().split(/\n+/)).toEqual([
    "Agents", "Claude Code", "Language", "Русский", "Notify", "☑", "Font", "12", "Automatic",
    "line one", "line two", "••••••", "Rescan", "Open", "Show full command", "End",
  ]);
  const hover = await capture("02-agent-hover-en", true);
  expect(hover.text).toBe(idle.text);
  expect(hover.png.equals(idle.png)).toBe(false);
  await pane.locator("summary").click();
  const expanded = await capture("03-expanded-en");
  expect(expanded.text).toContain("cd /fixture && claude");
  await expect(pane.locator("textarea")).toHaveValue("line one\nline two");
  await expect(page.locator(".modal")).toHaveCount(1);
});

test("modal captures include the scrollable body and buttons, excluding the settings behind them", async ({ page }, info) => {
  await page.setContent(`
    <div class="modal mod-settings">Underlying settings</div>
    <div class="modal mod-secret" style="max-height:200px;overflow:auto;width:450px">
      <div class="modal-header">Select a secret</div>
      <div class="modal-content" style="height:120px;overflow:auto">
        <div style="height:1100px">atlas-example</div>
        <div>Last item</div>
      </div>
      <div><button>Cancel</button><button>Save</button></div>
    </div>`);
  const base = info.outputPath("04-secret-picker-en");
  await captureTourPage(page.locator(".modal.mod-secret"), base);
  expect(fs.readFileSync(base + ".png").readUInt32BE(20)).toBeGreaterThan(1100);
  expect(fs.readFileSync(base + ".txt", "utf8").trim().split(/\n+/))
    .toEqual(["Select a secret", "atlas-example", "Last item", "Cancel", "Save"]);
});
