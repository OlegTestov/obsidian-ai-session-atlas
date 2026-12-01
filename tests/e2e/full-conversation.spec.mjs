import fs from "node:fs";

import { expect, ids, run, test } from "./fixtures.mjs";
import { claude, line } from "./records.mjs";

async function expectConversation(body, t) {
  const turn = body.locator(".fturn").filter({ hasText: "Start the conversation" });
  await expect(turn.locator(".ftxt, .fsteps")).toHaveText([
    "Start the conversation", "Checking first.", t.you === "You" ? "2 commands" : "2 команды",
    "Please check this too", "Second note.", "Final answer.",
  ]);
  const labels = await turn.locator(".fwho").allTextContents();
  expect(labels.filter(label => label.startsWith(t.you + " · "))).toHaveLength(2);
  const alignment = await turn.evaluate(node => {
    const texts = [...node.querySelectorAll(".ftxt p")].map(p => {
      const range = document.createRange();
      range.selectNodeContents(p);
      return range.getBoundingClientRect().left;
    });
    const pane = node.parentElement;
    const bodyLeft = pane.getBoundingClientRect().left + parseFloat(getComputedStyle(pane).paddingLeft);
    return {
      spread: Math.max(...texts, bodyLeft) - Math.min(...texts, bodyLeft),
      overflow: pane.scrollWidth - pane.clientWidth,
    };
  });
  expect(alignment.spread).toBeLessThan(0.5);
  expect(alignment.overflow).toBe(0);
}

test("Conversation shows live notes and steering in order with aligned bubbles", async ({ page, open, t }) => {
  const file = run.corpus.files.claudeLive;
  const original = fs.readFileSync(file, "utf8");
  const ctx = { cwd: run.corpus.cwds.demo, sid: ids.claudeLive };
  const at = new Date().toISOString();
  try {
    fs.appendFileSync(file, claude.user(ctx, at, "Start the conversation")
      + claude.reply(ctx, at, "Checking first."));
    await open("active");
    await page.locator("#active-filters .mode button[data-mode=full]").click();
    const card = page.locator(`#active-grid .acard[data-id="${ids.claudeLive}"]`);
    const body = card.locator(".card-view-body");
    await expect(body).toContainText("Checking first.");
    const newer = new Date().toISOString();
    fs.appendFileSync(file, claude.tool(ctx, newer, "Bash", { command: "pwd" })
      + claude.tool(ctx, newer, "Bash", { command: "ls" })
      + line({ type: "attachment", attachment: {
        type: "queued_command", commandMode: "prompt", origin: { kind: "human" }, humanTurn: true,
        prompt: "Please check this too", timestamp: newer,
      } })
      + claude.reply(ctx, newer, "Second note.") + claude.reply(ctx, newer, "Final answer."));
    await expectConversation(body, t);
    const stepsInset = await body.evaluate(node => {
      const step = document.createElement("section");
      step.className = "fturn";
      node.appendChild(step);
      const padding = getComputedStyle(step).paddingInlineStart;
      step.remove();
      return padding;
    });
    expect(stepsInset).toBe("0px");
    await page.locator("#view-search").click();
    await page.locator(`#list .row[data-id="${ids.claudeLive}"]`).click();
    await page.locator("#card summary", { hasText: t.feed }).click();
    await expectConversation(page.locator(".catalog-feed-body"), t);
  } finally {
    fs.writeFileSync(file, original);
  }
});
