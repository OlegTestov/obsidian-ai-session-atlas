import { it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { context } from "./helpers/settings.mjs";
import { loadSrc } from "./helpers/load-src.mjs";

const { SUPPORT_URL } = loadSrc("support");

it("the plugin and its manifest name the same real support page", () => {
  const manifest = JSON.parse(fs.readFileSync(new URL("../../manifest.json", import.meta.url)));
  assert.equal(manifest.fundingUrl, SUPPORT_URL);
  assert.match(SUPPORT_URL, /^https:\/\/(ko-fi\.com|(www\.)?buymeacoffee\.com|github\.com\/sponsors)\/[\w-]+$/);
});

function node(tag, attrs = {}) {
  return {
    tag, attrs, children: [], classes: new Set(),
    classList: { add(name) { this.owner.classes.add(name); }, remove(name) { this.owner.classes.delete(name); } },
    ownerDocument: { createElementNS: (_, name) => node(name) },
    setAttribute(name, value) { this.attrs[name] = value; },
    appendChild(item) { item.parent = this; this.children.push(item); },
    remove() { this.parent.children = this.parent.children.filter(child => child !== this); },
    createEl(name, { cls, href, attr }) { const el = own(node(name, { class: cls, href, ...attr })); this.appendChild(el); return el; },
    createSpan({ text }) { this.children.push(text); },
  };
}
const own = el => { el.classList.owner = el; return el; };

it("the support badge is the last entry, links to the page and is not doubled when the settings redraw", () => {
  const { tab } = context();
  const definition = tab.getSettingDefinitions().at(-1);
  assert.equal(definition.name, "support.title");
  const group = own(node("div")), settingEl = own(node("div"));
  settingEl.closest = selector => selector === ".setting-group" ? group : null;
  settingEl.querySelector = () => null;
  const cleanup = definition.render({ settingEl });
  const [badge] = settingEl.children;
  assert.deepEqual([badge.tag, badge.attrs.href, badge.attrs["aria-label"]], ["a", SUPPORT_URL, "support.action"]);
  assert.equal(badge.children.at(-1), "Ko-fi");
  assert.ok(group.classes.has("sa-support-corner"));
  cleanup();
  assert.deepEqual([settingEl.children.length, group.classes.size], [0, 0]);
  const late = definition.render({ settingEl });
  definition.render({ settingEl });
  late();                                                      // Obsidian may draw first and clean up after
  assert.equal(settingEl.children.length, 1);
  assert.ok(group.classes.has("sa-support-corner"));
});
