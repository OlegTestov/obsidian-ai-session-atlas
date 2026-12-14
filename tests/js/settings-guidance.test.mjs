import { it } from "node:test";
import assert from "node:assert/strict";
import { context, controls, definitionFor, settled, translate } from "./helpers/settings.mjs";
import { loadSrc } from "./helpers/load-src.mjs";

const field = (tab, key, kind) => controls(definitionFor(tab, key, kind));

it("Escape cancels even when the host blurs the focused input before delivering keydown", async t => {
  globalThis.window = { setTimeout };
  t.after(() => { delete globalThis.window; });
  const { tab, effects, config } = context();
  const model = field(tab, "ai.openCodeModel", "opencode");
  model.focus();
  await model.type("demo/example");
  const pending = model.blurEvent({ relatedTarget: tab.containerEl.children.at(-1) });
  model.keydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  await pending;
  assert.equal(model.value(), "");
  assert.deepEqual(effects, []);
  model.focus();
  await model.type("demo/other");
  model.blurEvent({ relatedTarget: null });
  await tab.hide();
  assert.equal(config.agents.opencode.ai.model, "demo/other");
});

it("matching Python paths are reachable when clipped and distinct fallback paths stay visible", async () => {
  let resize;
  const { tab, plugin } = context({ view: {
    ResizeObserver: class {
      constructor(fn) { resize = fn; }
      observe() {}
      disconnect() { resize = null; }
    },
  } });
  plugin.t = (key, vars) => translate("en", key, vars);
  const detected = "/bin/python3";
  const mount = async path => {
    plugin.settings.pythonPath = path;
    const python = field(tab, plugin.t("adv.python"));
    Object.assign(python.control.inputEl, { clientWidth: 80, scrollWidth: 160 });
    await settled();
    return python;
  };
  const automatic = await mount("");
  assert.equal(automatic.placeholder, detected);
  assert.match(automatic.desc, /\/bin\/python3/);
  const python = await mount(detected);
  assert.match(python.desc, /Detected Python 3.11/);
  assert.ok(!python.desc.includes(detected));
  const detail = python.details.children.find(el => el.className === "session-atlas-details");
  assert.ok(detail.textContent.includes(detected));
  assert.equal(detail.hidden, false);
  python.control.inputEl.clientWidth = 200;
  resize();
  assert.equal(detail.hidden, true);
  python.cleanup();
  assert.equal(resize, null);
  const fallback = await mount("/missing");
  assert.match(fallback.desc, /\/missing.*\/bin\/python3/);
});

it("the recipient prompt follows the mail switch, while folder and script stay available", () => {
  const { tab, plugin } = context();
  const prompt = definitionFor(tab, "mail.choose");
  for (const enabled of [false, true, false]) {
    plugin.settings.wakeOnMail = enabled;
    assert.equal(prompt.visible(), enabled);
    for (const key of ["mail.root", "mail.script"]) assert.ok(!definitionFor(tab, key).visible);
  }
});

it("the Codex review describes only metadata present in the file", () => {
  const { codexHook } = loadSrc("codex-hook");
  const entry = { type: "command", command: "python /tmp/session-atlas/atlas/codex_hook.py /tmp/session-atlas" };
  const note = () => codexHook.review({ entry, data: {}, install: true, edit: true },
    (key, vars) => translate("en", key, vars)).note;
  assert.equal(note(), "Atlas records the session ID, time and tool name locally.");
  entry.command += " " + "a".repeat(64);
  entry.timeout = 9;
  assert.match(note(), /The long ID at the end identifies this hooks.json file. The Atlas script has a 9-second time limit\./);
});

for (const lang of ["en", "ru"]) it("disabled, disconnected and opaque schedule in " + lang, async () => {
  const { tab, plugin, config } = context();
  plugin.t = (key, vars) => translate(lang, key, vars);
  const auto = { enabled: true, paused: "Opaque reason.", agent: "Codex" };
  plugin.atlasRequest = async () => ({ status: 200, data: { auto_classify: auto } });
  const read = async () => {
    const row = field(tab, plugin.t("ai.classification"));
    await settled();
    row.cleanup();
    return row.desc;
  };
  const paused = await read();
  assert.equal(paused.split(auto.paused).length, 2);
  assert.ok(paused.endsWith(plugin.t("ai.classification.desc")));
  assert.ok(!paused.includes("Codex"));
  config.llm_enabled = false;
  assert.ok((await read()).startsWith(plugin.t("ai.classification.disabled")));
  plugin.healthInfo = async () => null;
  assert.equal(await read(), plugin.t("ai.classification.unavailable"));
});
