import { expect, test } from "@playwright/test";
import esbuild from "esbuild";
import { fileURLToPath } from "node:url";

const plugin = file => fileURLToPath(new URL("../../obsidian-plugin/" + file, import.meta.url));

async function installInteractions(page) {
  await page.addStyleTag({ path: plugin("settings.css") });
  const source = esbuild.buildSync({ entryPoints: [plugin("src/settings-clickable.js")],
    bundle: true, write: false, format: "iife", globalName: "Interactions" }).outputFiles[0].text;
  await page.addScriptTag({ content: source });
}

test("only actionable Atlas rows highlight across their width, including after a redraw", async ({ page }) => {
  await page.setContent(`
    <style>
      :root { --background-modifier-hover: CanvasText; --interactive-accent: Highlight; --radius-s: 4px; --text-normal: rgb(5, 6, 7) }
      .setting-group .setting-item:not(.setting-item-heading) { background-color: transparent; padding: 8px }
      .setting-item.mod-navigable, .setting-item.mod-action, button, .clickable-icon { cursor: default }
    </style>
    <div class="vertical-tab-content" id="atlas">
      <div class="setting-page-back-button clickable-icon">Back</div>
      <div class="setting-group">
        <div class="setting-item mod-navigable" tabindex="-1"><span>Claude Code</span><i class="setting-item-chevron">›</i></div>
        <div class="setting-item mod-action" tabindex="-1">Install</div>
        <div class="setting-item mod-action is-disabled">Disabled</div>
        <div class="setting-item" role="button">Action</div>
        <div class="setting-item" onclick="void 0">Inline</div>
        <div class="setting-item">Status <button>Check again</button></div>
        <div class="setting-item">Path <input></div>
        <div class="setting-item"><details class="session-atlas-command-details"><summary>Show full command</summary>Full</details></div>
      </div>
    </div>
    <div class="vertical-tab-content"><div class="setting-item mod-navigable">Other plugin</div></div>`);
  await installInteractions(page);
  const pane = page.locator("#atlas");
  const check = () => pane.evaluate(async root => {
    const listeners = new Set();
    for (const row of root.querySelectorAll(".mod-navigable, .mod-action:not(.is-disabled)")) {
      row.addEventListener("click", () => { row.dataset.clicked = "true"; });
      listeners.add(row);
    }
    const rows = [...root.querySelectorAll(".setting-item")];
    const expected = rows.filter(row => listeners.has(row) || row.onclick || row.getAttribute("role") === "button");
    window.Interactions.styleSettings(root.querySelector(".setting-item"));
    await Promise.resolve();
    return rows.filter(row => row.classList.contains("session-atlas-clickable") !== expected.includes(row))
      .map(row => row.textContent);
  });
  expect(await check()).toEqual([]);
  const agent = pane.locator(".mod-navigable");
  const plain = pane.locator(".setting-item").filter({ hasText: "Status" });
  const idle = await plain.evaluate(el => getComputedStyle(el).backgroundColor);
  const hover = async target => {
    await target.hover();
    await expect(target).toHaveCSS("cursor", "pointer");
    await expect(target).not.toHaveCSS("background-color", idle);
  };
  await expect(agent.locator("i")).not.toHaveCSS("color", "rgb(5, 6, 7)");
  await hover(agent);
  await expect(agent.locator("i")).toHaveCSS("color", "rgb(5, 6, 7)");
  await expect(agent.locator("i")).toHaveCSS("cursor", "pointer");
  await hover(pane.getByText("Install"));
  await hover(pane.locator("summary"));
  await plain.locator("button").hover();
  await expect(plain.locator("button")).toHaveCSS("cursor", "pointer");
  for (const item of [plain, pane.locator(".is-disabled"), page.getByText("Other plugin")]) {
    await item.hover();
    await expect(item).toHaveCSS("background-color", idle);
    await expect(item).not.toHaveCSS("cursor", "pointer");
  }
  await page.keyboard.press("Tab");
  for (const target of [agent, pane.getByText("Install"), pane.locator("summary")]) {
    await target.focus();
    await expect(target).toHaveCSS("outline-style", "solid");
  }
  await page.keyboard.press("Space");
  await expect(pane.locator("details")).toHaveAttribute("open", "");
  await pane.getByText("Install").evaluate(el => {
    const next = el.cloneNode();
    next.className = "setting-item mod-action";
    next.textContent = "Remove";
    el.replaceWith(next);
  });
  expect(await check()).toEqual([]);
  await hover(pane.getByText("Remove"));
});

test("native secret controls stay distinct from row removal and all details are keyboard accessible", async ({ page }) => {
  await page.setContent(`
    <style>
      :root { --background-modifier-hover: rgb(10, 20, 30); --interactive-accent: blue }
      .vertical-tab-content { width: 320px }
      .extra-setting-button svg { width: 16px; height: 16px }
      .setting-item, .setting-item-control { display: flex }
      .setting-item-control { flex-wrap: nowrap; gap: 6px }
      .setting-item-control input { box-sizing: border-box }
    </style>
    <div class="vertical-tab-content">
      <div class="session-atlas-environment">
        <div class="setting-item setting-item-heading"><span class="extra-setting-button clickable-icon">+</span></div>
        <div class="setting-item"><span class="setting-hotkey-icon">×</span>
          <span class="extra-setting-button clickable-icon" onclick="this.dataset.removed = 'yes'"><svg></svg></span></div>
        <div class="setting-item"><span class="extra-setting-button clickable-icon"><svg></svg></span></div>
      </div>
      <details class="session-atlas-details"><summary>Подробности</summary>Путь</details>
      <code class="session-atlas-command-preview">cd ~ &amp;&amp; claude <span class="session-atlas-command-owned">--settings</span></code>
      <details class="session-atlas-command-details"><summary>Подробности команды</summary>
        <code class="session-atlas-command-full">cd /home &amp;&amp; claude --settings '{}'</code></details>
      <div class="setting-item session-atlas-staged"><div class="setting-item-control">
        <input type="text" placeholder="~/.config/opencode"><button>Отмена</button><button>Применить</button>
      </div></div>
      <button disabled>Установить…</button>
    </div>`);
  await installInteractions(page);
  const pane = page.locator(".vertical-tab-content");
  await pane.evaluate(root => {
    const add = root.querySelector(".setting-item-heading .extra-setting-button");
    // Obsidian extends the native control with createSpan.
    add.createSpan = ({ text }) => {
      const label = document.createElement("span");
      label.textContent = text;
      add.append(label);
      return label;
    };
    const labels = { "env.add": "Добавить переменную", "env.remove": "Удалить переменную" };
    window.Interactions.styleSettings(root.querySelector(".setting-item"), { t: key => labels[key] ?? key });
  });
  const actions = pane.getByRole("button", { name: "Удалить переменную" });
  await expect(actions).toHaveCount(2);
  await expect(actions.locator("svg")).toHaveCount(2);
  await expect(pane.locator(".setting-item-heading .session-atlas-inherit")).toHaveText("env.inherit");
  const remove = actions.first();
  await expect(remove).toHaveText("Удалить переменную");
  await expect(pane.locator(".setting-hotkey-icon")).toHaveText("×");
  await expect(pane.locator(".setting-item-heading .extra-setting-button")).toHaveText("+Добавить переменную");
  await remove.press("Enter");
  await expect(remove).toHaveAttribute("data-removed", "yes");
  for (const control of [remove, ...await pane.locator("summary, button:enabled").all()]) {
    await control.hover();
    await expect(control).toHaveCSS("cursor", "pointer");
    await control.focus();
    await expect(control).toHaveCSS("outline-style", "solid");
  }
  await expect(pane.locator("button:disabled")).not.toHaveCSS("cursor", "pointer");
  await expect(pane.locator(".session-atlas-command-owned")).not.toHaveCSS("background-color", "rgb(10, 20, 30)");
  await pane.locator("summary").last().press("Space");
  await expect(pane.locator(".session-atlas-command-preview")).toBeHidden();
  await expect(pane.locator(".session-atlas-command-full")).toBeVisible();
  const command = pane.locator(".session-atlas-command-full");
  expect(await command.evaluate(el => el.clientHeight === el.scrollHeight)).toBe(true);
  expect(await command.evaluate(el => {
    el.textContent = "long-argument ".repeat(600);
    el.scrollTop = el.scrollHeight;
    return el.scrollTop > 0 && el.clientHeight <= innerHeight * 0.35 + 1 && getComputedStyle(el).userSelect === "text";
  })).toBe(true);
  expect(await pane.evaluate(root => root.scrollWidth <= root.clientWidth)).toBe(true);
  expect(await pane.locator("input").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});
