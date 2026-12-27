import { it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { applyHome, context, controls, definitionFor, flat, settled, notices, Element, Row, translate } from "./helpers/settings.mjs";

const observers = [];
globalThis.MutationObserver = class {
  constructor(callback) { this.callback = callback; }
  observe(target, options) { observers.push({ target, options, callback: this.callback }); }
};

const field = (tab, key, kind) => controls(definitionFor(tab, key, kind));
const edit = async (control, value) => {
  control.focus?.();
  await control.type(value);
};

it("the main tab and every declared sub-page mark only whole-row actions when rendered", async () => {
  const { tab } = context();
  const visit = async definitions => {
    const items = definitions.flatMap(def => def.type === "page" ? [def] : def.items ?? def);
    const rows = items.map(def => {
      const classes = new Set();
      return {
        classes, onclick: def.type === "page" ? () => {} : def.action,
        matches: () => false, hasAttribute: () => true, querySelector: () => null,
        classList: { toggle(name, on) { if (on) classes.add(name); } },
      };
    });
    const pane = { classList: new Set(), querySelectorAll: selector => selector === ".setting-item" ? rows : [] };
    const field = new Row(tab.containerEl);
    field.settingEl.closest = selector => selector === ".vertical-tab-content" && pane;
    const cleanup = items.find(def => def.render).render(field);
    await settled();
    cleanup?.();
    assert.ok(pane.classList.has("session-atlas-settings"));
    rows.forEach((row, i) => assert.equal(row.classes.has("session-atlas-clickable"), !!row.onclick, items[i].name));
    for (const page of items.filter(def => def.type === "page")) await visit(page.items);
  };
  await visit(tab.getSettingDefinitions());
});

it("rows Obsidian adds after the first drawing and a command opened later get their marks", async () => {
  const { tab } = context();
  const marks = (extra = {}) => { const s = new Set(); return { s, classList: { toggle(c, on) { if (on) s.add(c); else s.delete(c); } }, ...extra }; };
  const row = found => marks({ matches: () => false, hasAttribute: () => true, querySelector: sel => found.includes(sel) ? {} : null });
  const short = marks(), details = { open: false, previousElementSibling: short }, rows = [];
  const pane = { classList: new Set(), querySelectorAll: sel => ({ ".setting-item": rows,
    ".session-atlas-command-preview + details": [details] })[sel] ?? [] };
  const custom = new Row(tab.containerEl);
  custom.settingEl.closest = () => pane;
  const def = flat(tab.getSettingDefinitions()).find(item => item.render);
  for (let i = 0; i < 2; i++) { def.render(custom)?.(); await settled(); }
  const watching = observers.filter(o => o.target === pane);
  assert.equal(watching.length, 1, "one observer per pane");
  assert.deepEqual(watching[0].options, { childList: true, subtree: true, attributeFilter: ["open"] });
  rows.push(row([".session-atlas-command-preview"]));
  details.open = true;
  watching[0].callback();
  assert.ok(rows[0].s.has("session-atlas-has-preview") && short.s.has("is-open-below"));
  details.open = false;
  watching[0].callback();
  assert.ok(!short.s.has("is-open-below"));
});

it("C1 closes with the focused edit saved exactly once", async () => {
  const { tab, plugin, saved, effects } = context();
  const args = field(tab, "agentSettings.args", "claude");
  await edit(args, "--chrome");
  assert.deepEqual(saved, []);
  await tab.hide?.();
  assert.equal(plugin.settings.agentSettings.claude.args, "--chrome");
  await args.blur();
  assert.equal(saved.length, 1);
  assert.deepEqual(effects, ["args"]);
});

it("C2 flushes the focused edit before rendering new settings", async () => {
  const { tab, plugin, saved } = context();
  const args = field(tab, "agentSettings.args", "claude");
  await edit(args, "--chrome");
  const rendered = [];
  tab.update = () => rendered.push([plugin.settings.agentSettings.claude.args, saved.length]);
  await tab.refresh();
  assert.deepEqual(rendered, [["--chrome", 1]]);
});

it("C2 waits for Apply already saving and the Codex folder can refresh after saving", async () => {
  const { tab, plugin, effects } = context();
  let release;
  plugin.saveData = () => new Promise(resolve => { release = resolve; });
  const folder = field(tab, "agentSettings.home", "codex");
  await edit(folder, "/tmp/codex");
  const blur = applyHome(folder);
  const refresh = tab.refresh();
  await settled();
  assert.deepEqual(effects, []);
  release();
  await Promise.all([blur, refresh]);
  assert.ok(effects.includes("refresh"));
  assert.equal(plugin.settings.agentSettings.codex.home, "/tmp/codex");
});

it("C3 preserves failed input, reports the error and retries on the next blur", async () => {
  const { tab, plugin, saved } = context();
  const save = plugin.saveData;
  let attempts = 0;
  plugin.t = (key, vars) => translate("en", key, vars);
  plugin.saveData = data => {
    attempts++;
    if (attempts === 1) return Promise.reject(new Error("disk unavailable"));
    return save(data);
  };
  const args = field(tab, "Default arguments", "claude");
  await args.type("--chrome");
  await args.blur();
  assert.equal(notices.at(-1), "Could not save: disk unavailable");
  assert.equal(args.value(), "--chrome");
  assert.deepEqual(saved, []);
  await args.blur();
  await args.blur();
  assert.equal(attempts, 2);
  assert.equal(saved[0].agentSettings.claude.args, "--chrome");
});

async function renderStatus(tab, view) {
  const el = new Element(view);
  const cleanup = definitionFor(tab, "setup.index").render({ settingEl: el });
  await settled();
  return { rows: el.children[0].children, cleanup };
}

it("C4 and R5 keep the short failure reason and reserve Restart for Diagnostics", async () => {
  const { tab, plugin } = context();
  plugin.serverProblem = "port busy\nfull diagnostics";
  plugin.healthInfo = async () => null;
  plugin.stopServer = () => {};
  plugin.ensureServer = async () => { plugin.healthInfo = async () => ({ app: "session-atlas" }); };
  plugin.t = (key, vars) => translate("en", key, vars);
  const el = new Element();
  const cleanup = definitionFor(tab, "Sessions").render({ settingEl: el });
  try {
    await settled();
    const [catalog, checks] = el.children[0].children;
    assert.equal(catalog.desc, plugin.t("setup.serverDown"));
    assert.match(catalog.children[1].textContent, / · port busy/);
    assert.equal(checks.children.some(row => row.name === "Catalog server"), false);
    for (const name of ["Open catalog", "Rescan sessions"]) {
      assert.equal(catalog.buttons.find(button => button.text === name).disabled, true);
    }
    assert.equal(catalog.buttons.length, 2);
    const address = field(tab, "Local catalog address");
    assert.deepEqual(address.buttons.map(b => b.text), ["Restart catalog"]);
    assert.equal(address.buttons[0].disabled, false);
    await address.buttons[0].click();
    assert.equal((await plugin.healthInfo()).app, "session-atlas");
  } finally { cleanup(); }
});

it("C4 says when a different Claude Code status line is installed", () => {
  const { tab, plugin, claude } = context();
  fs.writeFileSync(path.join(claude,"settings.json"),JSON.stringify({statusLine:{type:"command",command:"/bin/foreign"}}));
  plugin.t = (key, vars) => translate("en", key, vars);
  const limits = field(tab, "Claude Code status line", "claude");
  assert.match(limits.details.textContent, /managed outside Atlas\./);
  assert.equal(limits.buttons[0].disabled, true);
});

it("C5 polls at 30 seconds when idle and 1.5 seconds while indexing", async () => {
  const { tab, plugin } = context();
  const ticks = [];
  const view = { setTimeout(fn, ms) { ticks.push({ fn, ms }); }, clearTimeout() {} };
  const { cleanup } = await renderStatus(tab, view);
  try {
    assert.equal(ticks[0].ms, 30000);
    plugin.atlasRequest = async () => ({ status: 200, data: { sessions: 3, indexing: true } });
    await ticks[0].fn();
    assert.equal(ticks[1].ms, 1500);
    plugin.atlasRequest = async () => ({ status: 200, data: { sessions: 3, indexing: false } });
    await ticks[1].fn();
    assert.equal(ticks[2].ms, 30000);
  } finally { cleanup(); }
});

it("C6 displays server auto values without writing them or saving the same selection", async () => {
  const { tab, config, effects } = context();
  for (const choice of [undefined, null, "", false, 0, [], {}]) {
    if (choice === undefined) delete config.ai_agent;
    else config.ai_agent = choice;
    const picker = field(tab, "ai.agent");
    assert.equal(picker.value(), "auto", JSON.stringify(choice));
    await picker[0]("auto");
    assert.deepEqual(effects, []);
  }
  const picker = field(tab, "ai.agent");
  await picker[0]("codex");
  await picker[0]("codex");
  assert.deepEqual(effects, [{ ai_agent: "codex" }, "refresh"]);
});

it("R3 shows canonical saved text, and keeps invalid model efforts and paths with inline errors", async () => {
  const { tab, plugin, saved, config, effects } = context();
  plugin.t = (key, vars) => translate("en", key, vars);
  const model = field(tab, "Classification", "claude");
  await model.type("  opus   HIGH  ");
  await model.blur();
  assert.equal(model.value(), "  opus   HIGH  ");
  assert.equal(model.error, "Reasoning effort: low, medium, high, xhigh, max.");
  assert.deepEqual(effects, []);
  await model.type("  opus   high  ");
  await model.blur();
  assert.deepEqual(config.agents.claude.ai.classification, ["opus", "high"]);
  assert.equal(model.value(), "opus high");
  await model.type("sonnet");
  await model.blur();
  assert.deepEqual(config.agents.claude.ai.classification, ["sonnet", "low"]);
  assert.equal(model.value(), "sonnet low");
  await model.type("sonnet turbo");
  await model.blur();
  assert.equal(model.value(), "sonnet turbo");
  assert.equal(effects.length, 2);

  const folder = field(tab, "Data folder", "codex");
  await folder.type("  /tmp/codex  ");
  await applyHome(folder);
  assert.equal(folder.value(), "/tmp/codex");
  assert.equal(saved[0].agentSettings.codex.home, "/tmp/codex");
  await folder.type("relative");
  await applyHome(folder);
  assert.equal(folder.value(), "relative");
  assert.equal(folder.error, "Enter an absolute path or a path starting with ~/.");
  assert.equal(saved.length, 1);
});

it("R1 shows the current automatic-classification state, with a fallback when unknown", async () => {
  const { tab, plugin, config } = context();
  for (const [auto, ai, expected] of [
    [null, true, "ai.classification.unavailable"],
    [{ enabled: false }, true, "ai.classification.off"],
    [{ enabled: true }, true, "ai.classification.on.Atlas"],
    [{ enabled: true, paused: "provider changed" }, true, "provider"],
    [{ enabled: true }, false, "ai.classification.disabled"],
  ]) {
    config.llm_enabled = ai;
    plugin.atlasRequest = async () => ({ status: 200, data: { auto_classify: auto } });
    const note = field(tab, "ai.classification");
    await settled();
    assert.equal(note.desc.split(" ")[0], expected);
    if (auto?.paused) assert.match(note.desc, /provider changed/);
    note.cleanup?.();
  }
});

it("a later status poll clears the classification note when that state is absent", async () => {
  const {tab,plugin}=context();
  const ticks=[];
  const view={setTimeout(fn){ticks.push(fn);},clearTimeout(){}};
  let info={sessions:3,indexing:false,auto_classify:{enabled:true}};
  plugin.atlasRequest=async()=>({status:200,data:info});
  const defs=flat(tab.getSettingDefinitions());
  const cleanup=defs.find(def=>def.name==="setup.index").render({settingEl:new Element(view)});
  const note=controls(defs.find(def=>def.name==="ai.classification"));
  try {
    await settled();
    assert.equal(note.desc,"ai.classification.on.Atlas ai.hourly ai.classification.desc");
    info={sessions:3,indexing:false};
    await ticks[0]();
    assert.equal(note.desc,"ai.classification.unavailable");
  } finally {
    note.cleanup();
    cleanup();
  }
});

it("R4 keeps the Codex approval instruction visible while enabled", () => {
  const { tab, codex } = context();
  const file=path.join(codex,"hooks.json");
  fs.writeFileSync(file,JSON.stringify({hooks:{PermissionRequest:[{hooks:[
    {type:"command",command:"python /tmp/session-atlas/atlas/codex_hook.py /tmp/session-atlas"},
  ]}]}}));
  const hook = field(tab, "codexHook", "codex");
  assert.equal(hook.desc, "codexHook.desc");
  assert.equal(hook.details.textContent, "integration.approve");
});

it("R5 distinguishes a ready and empty catalog from indexing", async () => {
  const { tab, plugin } = context();
  plugin.atlasRequest = async () => ({ status: 200, data: { sessions: 0, indexing: false } });
  const { rows, cleanup } = await renderStatus(tab);
  try {
    assert.equal(rows[0].desc, "setup.indexEmpty");
  } finally { cleanup(); }
});

it("R6 exposes Agent Mail and Codex search aliases", () => {
  const { tab } = context();
  const aliases = definitionFor(tab, "mail.wake").aliases;
  assert.deepEqual(aliases, ["почта", "почта между агентами", "Agent Mail", "mail", "correo",
    "邮件", "Nachrichten", "courrier", "メール", "correio"]);
  assert.ok(definitionFor(tab, "agentSettings.home", "codex").aliases.includes("Codex"));
  assert.ok(definitionFor(tab, "codexHook").aliases.includes("hooks"));
});

it("R10 localizes only absent categories and preserves all untouched values", async () => {
  const { tab, plugin, config, effects } = context();
  plugin.t = (key, vars) => translate("ru", key, vars);
  const categories = field(tab, "Направления");
  assert.equal(categories.value(), "work — работа по найму и с клиентами\nprojects — свои проекты, инструменты и эксперименты\npersonal — личные дела: здоровье, семья, финансы, документы");
  await categories.blur();
  assert.equal(Object.hasOwn(config, "domains"), false);
  config.domains = [{ id: "work", description: "User description" }];
  assert.equal(field(tab, "Направления").value(), "work — User description");
  assert.deepEqual(effects, []);
});

it("R10 writes edited Russian category descriptions using the built-in IDs", async () => {
  const { tab, plugin, config, effects } = context();
  plugin.t = (key, vars) => translate("ru", key, vars);
  const categories = field(tab, "Направления");
  const edited = categories.value().replace("работа по найму и с клиентами", "клиентские проекты");
  await categories.type(edited);
  await categories.blur();
  assert.deepEqual(config.domains, [
    { id: "work", description: "клиентские проекты" },
    { id: "projects", description: "свои проекты, инструменты и эксперименты" },
    { id: "personal", description: "личные дела: здоровье, семья, финансы, документы" },
  ]);
  assert.deepEqual(effects, [{ domains: config.domains }]);
  assert.equal(field(tab, "Направления").value(), edited);
});
