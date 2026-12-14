import assert from "node:assert/strict";
import fs from "node:fs";

// The settings pane scrolls independently of the page. Expand a snapshot of the actual rendered
// pane, including live form values, so the screenshot shows every row at its normal width.
export async function captureSettings(panel, file, { hover, text } = {}) {
  const { width, height } = await panel.evaluate(async el => {
    await el.ownerDocument.fonts.ready;
    const snapshot = el.cloneNode(true);
    // Keep the command's viewport-relative limit when CDP expands the page for a full-height shot.
    const expanded = el.querySelector("details[open] .session-atlas-command-full");
    if (expanded) snapshot.querySelector("details[open] .session-atlas-command-full").style.maxHeight =
      getComputedStyle(expanded).maxHeight;
    const original = el.querySelectorAll("input, textarea, select");
    snapshot.querySelectorAll("input, textarea, select").forEach((field, i) => {
      field.value = original[i].value;
      if (field.type === "checkbox" || field.type === "radio") field.checked = original[i].checked;
    });
    snapshot.dataset.atlasSettingsShot = "";
    // The native gutters are percentages of the pane's containing block. Preserve that width
    // even as the viewport grows to fit all rows.
    const wrapper = el.ownerDocument.createElement("div");
    if (el.matches(".vertical-tab-content")) wrapper.className = "modal mod-settings";
    const width = Math.ceil(el.getBoundingClientRect().width);
    const size = { width: width + "px", maxWidth: "none", height: "auto", maxHeight: "none", overflow: "visible" };
    Object.assign(wrapper.style, size, {
      position: "absolute", top: "0", left: "0", zIndex: "99999", padding: "0", border: "none", minWidth: "0",
    });
    Object.assign(snapshot.style, size, { transform: "none", animation: "none" });
    wrapper.append(snapshot);
    el.ownerDocument.body.append(wrapper);
    const content = snapshot.querySelector(":scope > .modal-content");
    if (content && content.scrollHeight > content.clientHeight) {
      Object.assign(content.style, { height: "auto", maxHeight: "none", overflow: "visible" });
    }
    return { width, height: Math.max(snapshot.scrollHeight, Math.ceil(snapshot.getBoundingClientRect().height)) };
  });
  const page = panel.page();
  const snapshot = page.locator("[data-atlas-settings-shot]");
  let cdp;
  try {
    cdp = await page.context().newCDPSession(page);
    const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const right = Math.max(viewport.width, width + 2);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: right, height: Math.max(viewport.height, height + 2), deviceScaleFactor: 1, mobile: false,
    });
    await page.mouse.move(right - 1, 0);
    await hover?.(snapshot);
    // Locator screenshots can reset the emulated viewport, leaving a blank tail under Obsidian's
    // paint containment. Use the same CDP session for layout and capture.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const { data } = await cdp.send("Page.captureScreenshot", {
      format: "png", captureBeyondViewport: false, clip: { x: 0, y: 0, width, height, scale: 1 },
    });
    const png = Buffer.from(data, "base64");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [width, height], `settings screenshot clipped: ${file}`);
    fs.writeFileSync(file, png);
    if (text) return await snapshot.evaluate(text);
  } finally {
    try {
      if (cdp) await cdp.send("Emulation.clearDeviceMetricsOverride");
    } finally {
      await cdp?.detach().catch(() => {});
      await snapshot.evaluate(el => el.parentElement.remove()).catch(() => {});
    }
  }
}

// Runs on the disposable screenshot clone, after the PNG. innerText alone omits input values
// and includes every option in a select. Obsidian stores the toggle state on its label.
export function settingsText(root) {
  for (const hidden of root.querySelectorAll(".is-measuring, details:not([open]) > :not(summary)")) hidden.remove();
  for (const el of root.querySelectorAll(".checkbox-container, input, textarea, select, button")) {
    if (!el.getClientRects().length || getComputedStyle(el).visibility === "hidden") continue;
    let value;
    if (el.matches(".checkbox-container")) value = el.classList.contains("is-enabled") ? "☑" : "☐";
    else if (el.matches("select")) value = el.selectedOptions[0]?.label;
    else if (el.matches("button")) value = el.innerText;
    else if (el.type === "checkbox") value = el.checked ? "☑" : "☐";
    else if (el.type === "radio") value = el.checked ? "◉" : "○";
    else if (el.type === "password" && el.value) value = "•".repeat(el.value.length);
    else value = el.value || el.placeholder;
    const label = root.ownerDocument.createElement("div");
    Object.assign(label.style, { whiteSpace: "pre-wrap" });
    label.textContent = value ?? "";
    el.replaceWith(label);
  }
  return root.innerText.trim() + "\n";
}
