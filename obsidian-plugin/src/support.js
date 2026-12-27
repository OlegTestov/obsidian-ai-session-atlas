// A quiet badge to support the project: in the corner of the settings and in the update summary.

// The same address as fundingUrl in manifest.json: after an in-place reload the manifest is the startup one.
const SUPPORT_URL = "https://ko-fi.com/olegtestov";
const SVG = "http://www.w3.org/2000/svg";
// Drawn here, so opening the settings loads nothing from the network.
const CUP = [
  ["sa-support-cup", "M4 3h19v11a6 6 0 0 1-6 6h-7a6 6 0 0 1-6-6zM23 6h2a4 4 0 0 1 0 8h-2"],
  ["sa-support-heart", "M13.5 16.2c-4.4-3-5-5-5-6.5a2.6 2.6 0 0 1 5-1 2.6 2.6 0 0 1 5 1c0 1.5-.6 3.5-5 6.5z"],
];

function supportBadge(parent, label) {
  const link = parent.createEl("a", {
    cls: "sa-support-badge", href: SUPPORT_URL,
    attr: { "aria-label": label, target: "_blank", rel: "noopener noreferrer" },
  });
  const svg = link.ownerDocument.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 32 23");
  svg.setAttribute("aria-hidden", "true");
  for (const [name, d] of CUP) {
    const shape = link.ownerDocument.createElementNS(SVG, "path");
    shape.setAttribute("class", name);
    shape.setAttribute("d", d);
    svg.appendChild(shape);
  }
  link.appendChild(svg);
  link.createSpan({ text: "Ko-fi" });
  return link;
}

const shown = new WeakMap();   // a corner and the badge drawn in it last

// The last group holds the badge: it stays in view while the page scrolls and covers no control at its end.
function supportDefinition({ plugin }) {
  return {
    name: plugin.t("support.title"), desc: plugin.t("support.desc"),
    render: ({ settingEl }) => {
      const corner = settingEl.closest(".setting-group") ?? settingEl;
      corner.classList.add("sa-support-corner");
      const badge = supportBadge(settingEl, plugin.t("support.action"));
      // Obsidian renders the same row again on every update of the page, sometimes before this cleanup.
      shown.set(corner, badge);
      return () => { badge.remove(); if (shown.get(corner) === badge) corner.classList.remove("sa-support-corner"); };
    },
  };
}

export { SUPPORT_URL, supportBadge, supportDefinition };
