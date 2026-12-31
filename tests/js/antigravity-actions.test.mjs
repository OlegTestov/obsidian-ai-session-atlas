import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { loadPage, pageOrder } from "./helpers/page.mjs";

async function render(agent, llm, fork = null, configure, ready = true) {
  const page = loadPage(pageOrder().filter(file => file !== "init.js"));
  configure?.(page.AtlasLogic.findAgent(agent));
  vm.runInContext(`facets.llm_enabled = ${llm}; facets.ai_ready = ${JSON.stringify({ classify: ready, artifacts: ready })}`, page);
  const elements = [];
  page.document.createElement = tag => {
    const node = {
      tag, children: [], events: {}, classList: { add() {} },
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.append(child); return child; },
      replaceChildren(...children) { this.children = children; },
      setAttribute(key, value) { this[key] = value; },
      addEventListener(type, fn) { this.events[type] = fn; },
    };
    elements.push(node);
    return node;
  };
  page.Option = class {};
  page.api = async () => ({ agent, session_id: "example", actions: { fork_command: fork } });
  await page.openCard("example");
  const bar = elements.find(node => node.id === "bar");
  const title = elements.find(node => node.tag === "h3");
  const labels = tag => elements.filter(node => node.tag === tag).map(node => node.textContent);
  return { page, bar, title, labels, elements };
}

const agent = "antigravity";
for (const llm of [true, false]) {
  test(`${agent} keeps resume, conversion and feed; the menu holds only AI actions (LLM ${llm})`, async () => {
    // A stale command cannot grant a capability the registry does not advertise.
    const { page, bar, labels } = await render(agent, llm, llm ? "stale fork" : null);
    assert.deepEqual(bar.children.map(node => node.id || node.textContent),
      [page.i18n("card.resume"), "rw-button", "rw-menu", ...(llm ? ["…", "menu"] : [])]);
    assert.ok(!labels("button").includes(page.i18n("card.newFromThis")));
    assert.equal(labels("button").includes(page.i18n("card.detailedSummary")), llm);
    assert.ok(labels("summary").includes(page.i18n("feed.button.label")));
    assert.ok(labels("h4").includes(page.i18n("card.done")));
    const choices = page.ResumeWith.choices(agent, null, false);
    assert.ok(choices.some(item => item.own && item.agent === agent));
    assert.ok(choices.every(item => item.own || page.AtlasLogic.findAgent(item.agent).capabilities.convertTo));
    let resumed;
    page.showResume = session => { resumed = session.agent; };
    bar.children[0].events.click();
    assert.equal(resumed, agent);
  });
}

test(`${agent} supports local rename from the button and title`, async () => {
  const { page, title, labels } = await render(agent, true);
  assert.ok(labels("button").includes(page.i18n("card.rename")));
  assert.equal(typeof title.events.dblclick, "function");
  assert.equal(page.AtlasLogic.findAgent(agent).page.renameNotice, "rw.catalogTitle");
});

test("a launch-only agent cannot offer resume, conversion or AI without their prerequisites", async () => {
  const { bar, labels, page } = await render("codex", true, null, row => {
    row.launch.modes = ["new"];
    row.capabilities.convertFrom = false;
    row.capabilities.delete = false;
    delete row.ai_backend;
  });
  assert.deepEqual(bar.children, []);
  assert.ok(!labels("h4").includes(page.i18n("card.done")));
});

for (const agent of ["claude", "codex"]) {
  test(`${agent} retains supported card actions`, async () => {
    const { page, labels, title } = await render(agent, true, "fork");
    for (const key of ["card.rename", "card.newFromThis", "card.handoffOnly", "card.detailedSummary",
      "card.exactFork", "delete.menu"]) {
      assert.ok(labels("button").includes(page.i18n(key)), key);
    }
    assert.equal(typeof title.events.dblclick, "function");
    assert.ok(labels("h4").includes(page.i18n("card.done")));
  });
}

test("without an agent for AI the menu offers one way out: the setup", async () => {
  const { page, elements, labels } = await render("claude", true, null, undefined, false);
  for (const key of ["card.newFromThis", "card.handoffOnly", "card.detailedSummary"]) {
    assert.ok(!labels("button").includes(page.i18n(key)), key);
  }
  const sent = [];
  page.tellHost = type => { sent.push(type); return true; };
  elements.find(node => node.textContent === page.i18n("ai.setupMenu")).events.click();
  assert.deepEqual(sent, ["open-ai-settings"]);
});
