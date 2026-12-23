import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { expect } from "@playwright/test";

const directory = "tests/fixtures/active-head-ea807d5";
// Put fixture creation near local noon so the sample from three hours earlier is on the same day.
export function referenceTimezone(now) {
  const offset = new Date(now).getUTCHours() - 12;
  return `Etc/GMT${offset >= 0 ? "+" : ""}${offset}`;
}
export const captureHead = process.env.S4_CAPTURE_HEAD === "ea807d5";
if (captureHead) {
  expect(execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim()).toBe("ea807d5");
  execFileSync("git", ["diff", "--exit-code", "HEAD", "--", "atlas", "obsidian-plugin/src", "web"]);
  expect(execFileSync("git", ["ls-files", "--others", "--exclude-standard", "--",
    "atlas", "obsidian-plugin/src", "web"], { encoding: "utf8" })).toBe("");
}

function golden(name, value, normalize = value => value) {
  const serialized = JSON.stringify(value, null, 2) + "\n";
  const file = path.join(directory, name + ".json");
  if (captureHead) {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(file, serialized);
  } else {
    expect(normalize(value), file).toEqual(normalize(JSON.parse(fs.readFileSync(file, "utf8"))));
  }
}

export function activePayloadGolden(name, data, root, tabPids) {
  // Compare the HEAD wire fields. New fields have their own contract and eligibility assertions.
  const { limits_by_agent: limitsByAgent, poll_health: health, service_available: availability, ...legacy } = data;
  if (limitsByAgent) expect(limitsByAgent).toEqual({ claude: data.limits, codex: data.codex_limits });
  if (availability) expect(availability.opencode).toBe(data.opencode_poll_ok);
  legacy.sessions = data.sessions.map(({ eligibility, catalog_pending, service, waiting_evidence: evidence, ...card }) => {
    if (tabPids[card.agent] && card.pid != null) expect(card.ancestors).toContain(tabPids[card.agent]);
    if (health) {
      expect(health[card.agent]).toBe(true);
      expect(eligibility).toMatchObject({ reply: true, terminal: true });
    }
    return card;
  });
  const scrub = (key, value) => {
    if (key === "pid" && value != null) return "<pid>";
    if (key === "ancestors") return value.map(() => "<pid>");
    if (key === "indexing") return "<background flag>";
    if (key === "age_seconds" && value != null) return Math.round(value / 3600);
    if (typeof value !== "string") return value;
    return value.replaceAll(root, "<fixture>").replaceAll(/\d{4}-\d\d-\d\dT\d\d:\d\d:[\d.]+(?:Z|[+-]\d\d:\d\d)/g, "<timestamp>");
  };
  golden(name + "-api", JSON.parse(JSON.stringify(legacy, scrub)), payload => {
    // The test runner adds ancestors above the fixture tab. The actual tab PID was checked above.
    for (const card of payload.sessions) card.ancestors = card.ancestors.slice(0, 1);
    return payload;
  });
}

export async function activeDomProjection(cards, header, root, extra = {}) {
  const projection = await cards.evaluateAll(nodes => nodes.map(card => ({
    id: card.dataset.id,
    classes: card.className,
    content: [...card.querySelectorAll(".head .t,.opencode-tab > .t,.state,.d,.tags,.dialog,.queued,.last")].map(e => e.textContent.trim()),
    controls: [...card.querySelectorAll("button,textarea,input")].map(e => ({
      tag: e.tagName, class: e.className, text: e.textContent.trim(), disabled: e.disabled,
      label: e.getAttribute("aria-label"), title: e.title, placeholder: e.getAttribute("placeholder"),
    })),
  })));
  const limits = await header.evaluate(el => ({
    title: el.title, entries: [...el.querySelectorAll(".limits")].map(node => ({
      text: node.textContent, title: node.title, classes: node.className,
    })),
  }));
  return JSON.parse(JSON.stringify({ cards: projection, limits, ...extra }, (_, value) =>
    typeof value === "string" ? value.replaceAll(root, "<fixture>")
      .replaceAll(/\d{1,2}:\d\d(?:\s?[AP]M)?/g, "<clock>").replaceAll(/\b\d{1,2}[./]\d{1,2}(?=\s|$)/g, "<date>")
      : value));
}

export async function activeDomGolden(name, cards, header, root, extra = {}) {
  const value = await activeDomProjection(cards, header, root, extra);
  // The historical snapshots predate the grouped tooltip. Check its exact replacement separately.
  if (!captureHead) {
    const ru = name.split("-").includes("ru");
    const setup = ru ? 'В settings.json Claude Code настрой "statusLine" для запуска tools/statusline.py.'
      : 'In Claude Code settings.json, set "statusLine" to run tools/statusline.py.';
    const grouped = ru ? [
      "Лимиты Claude", "5 часов · использовано 42%, сброс в <clock>", "Неделя · использовано 87%, сброс в <date>",
      "Строка состояния · <clock> · данные устарели", "",
      "Лимиты Codex", "5 часов · использовано 100%, сброс в <clock>", "Неделя · использовано 68%, сброс в <date>", "/status · <clock>",
    ] : [
      "Claude limits", "5 hours · 42% used, resets <clock>", "Week · 87% used, resets <date>",
      "Status line · <clock> · stale", "",
      "Codex limits", "5 hours · 100% used, resets <clock>", "Week · 68% used, resets <date>", "/status · <clock>",
    ];
    expect(value.limits.title).toBe(name.startsWith("opencode-") ? setup : grouped.join("\n"));
  }
  // The references had a section per state and ordered the cards by it. Now it is one grid: compare the
  // cards by id; the order and the counters have their own checks in active-places.spec.mjs.
  const byId = cards => cards.toSorted((a, b) => a.id < b.id ? -1 : 1).map(card => ({ ...card,
    // The state line and the attach button now stand below the reply text.
    content: card.content.toSorted(),
    controls: card.controls.toSorted((a, b) => (a.class === "icon clip") - (b.class === "icon clip")).map(c => ({ ...c, text: c.text.replace(/^(h|с)(?=ide$|крыть$)/, x => x.toUpperCase()), title: c.title.replace(/^(Pin to the top) of the section$|^(Закрепить вверху) раздела$/, "$1$2") })) }));
  const oneGrid = sections => sections?.filter(s => !["asec", "asec decide", "asec all"].includes(s.class));
  golden(name + "-dom", value, dom => ({ ...dom, cards: byId(dom.cards), limits: { ...dom.limits, title: undefined },
    ...(dom.sections && { sections: oneGrid(dom.sections) }) }));
  return value;
}
