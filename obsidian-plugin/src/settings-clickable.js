const pending = new WeakSet(), watched = new WeakSet();
const clickable = "session-atlas-clickable";

/** What a row holds, as classes: Obsidian's review counts every :has() in a stylesheet as a warning. */
function markFields(row) {
  const control = row.querySelector(":scope > .setting-item-control");
  const holds = (name, found) => row.classList.toggle("session-atlas-has-" + name, !!found);
  holds("select", control?.querySelector("select"));
  holds("text", control?.querySelector("input:is([type=text], [type=password])"));
  holds("preview", row.querySelector(".session-atlas-command-preview"));
  if (!row.matches(".session-atlas-area")) return;
  for (const child of control?.children || []) {
    child.classList.toggle("session-atlas-area-field", !!child.querySelector("textarea"));
  }
}

function markPane(pane) {
  for (const row of pane.querySelectorAll(".setting-item")) markFields(row);
  // The full command, opened, takes the place of the short one above it.
  for (const details of pane.querySelectorAll(".session-atlas-command-preview + details")) {
    details.previousElementSibling.classList.toggle("is-open-below", details.open);
  }
}

/** Obsidian adds and rebuilds rows on its own: the marks follow before the next paint. */
function watchPane(pane) {
  if (watched.has(pane)) return;
  watched.add(pane);
  new MutationObserver(() => markPane(pane)).observe(pane, { childList: true, subtree: true, attributeFilter: ["open"] });
}

// Both native renderers build page links and actions outside the plugin's render callbacks.
// Every Atlas pane has custom fields. Wait for their siblings and disabled states to finish.
export function styleSettings(field, plugin) {
  const pane = field.closest?.(".vertical-tab-content");
  if (!pane || pending.has(pane)) return;
  pending.add(pane);
  queueMicrotask(() => {
    pending.delete(pane);
    pane.classList.add("session-atlas-settings");
    // A pinned language may need different glyphs and line breaks than the host.
    if (plugin?.lang) pane.lang = plugin.lang();
    for (const row of pane.querySelectorAll(".setting-item")) {
      const action = row.matches(".mod-navigable, .mod-action, [role=button]") || !!row.onclick;
      const enabled = action && !row.matches(".is-disabled, [aria-disabled=true], :disabled");
      row.classList.toggle(clickable, enabled);
      if (enabled && !row.hasAttribute("tabindex")) row.tabIndex = 0;
    }
    markPane(pane);
    watchPane(pane);
    // Obsidian builds its own Tab sequence from explicit tabindex attributes.
    for (const summary of pane.querySelectorAll("details summary")) {
      summary.tabIndex = 0;
      summary.classList.add(clickable);
    }
    for (const list of pane.querySelectorAll(".session-atlas-environment")) {
      const header = list.querySelector(".setting-item-heading");
      const add = header?.querySelector(".extra-setting-button:not(.session-atlas-env-paste, .session-atlas-section-action)");
      if (add) {
        add.classList.add("session-atlas-section-action");
        add.createSpan({ text: plugin.t("env.add") });
      }
      const populated = list.querySelector(".setting-item:not(.setting-item-heading) .extra-setting-button");
      const hint = header?.querySelector(".session-atlas-inherit");
      if (hint && !populated) hint.remove();
      if (header && populated && !hint) {
        const help = header.ownerDocument.createElement("div");
        help.className = "setting-item-description session-atlas-inherit";
        help.textContent = plugin.t("env.inherit");
        header.append(help);
      }
    }
    for (const remove of pane.querySelectorAll(".session-atlas-environment .setting-item:not(.setting-item-heading) .extra-setting-button")) {
      if (remove.classList.contains("session-atlas-remove")) continue;
      const label = plugin.t("env.remove");
      remove.classList.add("session-atlas-remove");
      remove.setAttribute("aria-label", label);
      // Keep Obsidian’s own remove icon and the native delete handler.
      const icon = remove.querySelector("svg");
      remove.replaceChildren(...(icon ? [icon, label] : [label]));
    }
    const buttons = ".session-atlas-remove, .setting-page-back-button, .setting-password, .setting-hotkey-icon, .setting-item-control .clickable-icon.mod-warning";
    for (const item of pane.querySelectorAll(buttons)) {
      if (item.classList.contains(clickable)) continue;
      item.classList.add(clickable);
      item.tabIndex = 0;
      item.setAttribute("role", "button");
      item.addEventListener("keydown", event => {
        if (event.defaultPrevented || !["Enter", " "].includes(event.key)) return;
        event.preventDefault();
        item.click();
      });
    }
  });
}
