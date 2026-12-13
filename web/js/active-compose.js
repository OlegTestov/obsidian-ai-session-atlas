// Active: the reply field with slash-command hints, sent history and drafts.
// Classic script: shares one global scope with the other page files.
/* exported rememberSent, enhanceComposer, ensureCommands, codexModels -- used by other page scripts */
// localStorage here is a single-browser convenience: losing it is harmless, so everything is in try.
const DRAFTS_KEY = "atlas.drafts";
const HISTORY_KEY = "atlas.sentHistory";
const HISTORY_MAX = 50;
const commandLists = {};              // agent → {commands, models}

// Drafts survive a reload of the page and of the Obsidian tab.
(function restoreDrafts() {
  const saved = loadStored(DRAFTS_KEY, {});
  if (saved && typeof saved === "object") {
    Object.entries(saved).forEach(([sid, text]) => {
      if (typeof text === "string" && text) drafts.set(sid, text);
    });
  }
})();

function saveDrafts() {
  store(DRAFTS_KEY, Object.fromEntries([...drafts].filter(([, text]) => text)));
}

function rememberSent(text) {
  if (!text || !text.trim()) return;
  const history = loadStored(HISTORY_KEY, []).filter(t => t !== text);
  history.push(text);
  store(HISTORY_KEY, history.slice(-HISTORY_MAX));
}

async function ensureCommands(key) {
  if (AtlasLogic.getAgent(key).capabilities?.commands !== "terminal") throw new Error(`Agent ${key} does not support command catalog`);
  const url = "/api/active/commands?kind=" + encodeURIComponent(key);
  if (!commandLists[key]) {
    try {
      const r = await api(url);
      commandLists[key] = { commands: r.commands || [], models: r.models || [] };
    } catch { commandLists[key] = { commands: [], models: [] }; }
  }
  return commandLists[key].commands;
}

// Codex models for the /model picker, once the agent's list has loaded.
function codexModels(agent) {
  return commandLists[agent]?.models || [];
}

// The arrow walks the history only when the caret is at the text edge: otherwise it is for editing.
function onEdge(area, dir) {
  const before = area.value.slice(0, area.selectionStart);
  const after = area.value.slice(area.selectionEnd);
  return dir === "up" ? !before.includes("\n") : !after.includes("\n");
}

/**
 * Reply field behaviour. Returns the hint dropdown, which the caller places next to the field.
 * opts.commands === false: no slash-command hints; opts.agent picks whose commands are listed.
 */
function enhanceComposer(area, sid, submit, opts) {
  const hints = !opts || opts.commands !== false || !!opts.commandSource;
  const agent = opts && opts.agent;
  const pop = el("div", "suggest hidden");
  pop.setAttribute("role", "listbox");
  let items = [];
  let active = 0;
  let histIndex = -1;
  let own = "";
  let lookup = 0;

  const close = () => {
    lookup++;
    items = [];
    pop.classList.add("hidden");
    delete pop.dataset.loading;
  };
  const render = () => {
    pop.replaceChildren(...items.map((c, i) => {
      const row = el("div", "sug" + (i === active ? " on" : ""));
      row.setAttribute("role", "option");
      row.append(el("b", null, c.display || (c.sigil || "/") + c.name), el("span", null, c.description || ""));
      // mousedown, not click: otherwise the field loses focus before the choice.
      row.addEventListener("mousedown", e => { e.preventDefault(); pick(i); });
      return row;
    }));
    pop.classList.toggle("hidden", !items.length);
    const on = pop.querySelector(".sug.on");
    if (on) on.scrollIntoView({ block: "nearest" });   // with the arrows, follow the selected row
  };
  const pick = i => {
    const nextStep = items[i].next === true;
    area.value = items[i].insertText || (items[i].sigil || "/") + items[i].name + " ";
    drafts.set(sid, area.value);
    saveDrafts();
    close();
    autosize(area);
    area.focus();
    area.setSelectionRange(area.value.length, area.value.length);
    if (nextStep) void suggest();
  };
  const suggest = async () => {
    if (!hints) return;
    const text = area.value;
    const request = ++lookup;
    pop.dataset.loading = "";
    try {
      const matched = opts?.commandSource ? await opts.commandSource(text)
        : AtlasLogic.commandMatches(await ensureCommands(agent), text);
      if (request !== lookup || area.value !== text || area.isConnected === false) return;
      items = matched;
      active = Math.min(active, Math.max(0, items.length - 1));
      render();
    } finally {
      if (request === lookup) delete pop.dataset.loading;
    }
  };

  area.addEventListener("input", () => { histIndex = -1; saveDrafts(); suggest(); });
  area.addEventListener("blur", () => window.setTimeout(() => {
    if (document.activeElement !== area) close();       // a click on the list keeps the focus
  }, 150));
  area.addEventListener("keydown", e => {
    if (e.isComposing) return;
    if (items.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        active = (active + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        render();
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        pick(active);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();                   // Esc closes the hints instead of leaving the field
        close();
        return;
      }
    }
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey) {
      const dir = e.key === "ArrowUp" ? "up" : "down";
      const browsing = histIndex >= 0 || (dir === "up" && !area.value);
      if (browsing && onEdge(area, dir)) {
        const history = loadStored(HISTORY_KEY, []);
        if (histIndex === -1) own = area.value;
        const st = AtlasLogic.historyStep(history, histIndex, dir);
        if (st.index !== histIndex) {
          e.preventDefault();
          histIndex = st.index;
          area.value = st.text === null ? own : st.text;
          drafts.set(sid, area.value);
          autosize(area);
          area.setSelectionRange(area.value.length, area.value.length);
        }
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  });
  return pop;
}
