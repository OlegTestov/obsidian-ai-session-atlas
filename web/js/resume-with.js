// "Resume with…" on the session card: continue the session in any supported agent.
// The session's own agent is the ordinary resume. The other agent gets a new session of its own that
// the server creates from this conversation (atlas/convert.py).
// Classic script: shares one global scope with the other page files.
/* exported resumeWithButton, refreshResumeWith, closeResumeWith, lineageBlock, convertedBadge -- used by other page scripts */

(function (root) {

  /**
   * Conversion destinations follow the host switches. The session's own resume stays available.
   */
  function choices(own, host, embedded) {
    const { AGENTS, findAgent, newSessionAgents } = root.AtlasLogic;
    const offered = newSessionAgents(host);
    return AGENTS.filter(agent => agent === own || findAgent(agent).capabilities?.convertTo).map((agent) => {
      const on = !embedded || offered.includes(agent);
      return { agent, own: agent === own, enabled: agent === own || on };
    });
  }

  /** Arrow keys move over enabled items only and wrap around; Home/End jump. -1: nothing to focus. */
  function menuStep(enabled, from, key) {
    const idx = enabled.map((on, i) => (on ? i : -1)).filter((i) => i >= 0);
    if (!idx.length) return -1;
    if (key === "Home") return idx[0];
    if (key === "End") return idx[idx.length - 1];
    const pos = idx.indexOf(from);
    if (key === "ArrowDown") return pos < 0 ? idx[0] : idx[(pos + 1) % idx.length];
    if (key === "ArrowUp") return pos < 0 ? idx[idx.length - 1] : idx[(pos - 1 + idx.length) % idx.length];
    return from;
  }

  root.ResumeWith = { choices, menuStep };
})(window);

let rwSession = null;          // the card whose menu is open

function rwMenu() { return document.getElementById("rw-menu"); }

const pendingConversions = new Map();

function showConversion(key, progress, warning = "") {
  if (progress) pendingConversions.set(key, progress);
  else pendingConversions.delete(key);
  const status = $("#rw-status");
  if (status?.dataset.sessionId !== key) return;
  $("#rw-button").disabled = Boolean(progress);
  status.classList.toggle("rw-progress", Boolean(progress));
  status.textContent = progress || warning;
}

function resumeWithButton(s, resume) {
  const btn = el("button", null, i18n("rw.button"));
  btn.id = "rw-button";
  // Both action bars mount the button and menu synchronously. Keep a live region ready for updates.
  if (EMBEDDED) queueMicrotask(() => {
    if (!btn.isConnected) return;
    const status = el("span");
    status.id = "rw-status";
    status.dataset.sessionId = s.session_id;
    status.setAttribute("role", "status");
    btn.parentElement.append(status);
    showConversion(s.session_id, pendingConversions.get(s.session_id));
  });
  btn.type = "button";
  btn.setAttribute("aria-haspopup", "menu");
  btn.setAttribute("aria-expanded", "false");
  btn.setAttribute("aria-controls", "rw-menu");
  const menu = el("div", "hidden");
  menu.id = "rw-menu";
  menu.resume = resume;
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", i18n("rw.menuLabel"));
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (menu.classList.contains("hidden")) openResumeWith(s, "Home", e.detail === 0);
    else closeResumeWith();
  });
  btn.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    openResumeWith(s, e.key === "ArrowUp" ? "End" : "Home", true);
  });
  menu.addEventListener("keydown", menuKeys);
  return [btn, menu];
}

function openResumeWith(s, start, focus) {
  const menu = rwMenu(), btn = document.getElementById("rw-button");
  if (!menu || !btn) return;
  const other = document.getElementById("menu");
  if (other) other.classList.add("hidden");
  rwSession = s;
  fillResumeWith(s, menu);
  menu.classList.remove("hidden");
  positionResumeWith(menu, btn);
  btn.setAttribute("aria-expanded", "true");
  // The plugin has not said yet which agents it has on: ask, the answer refreshes the menu.
  if (EMBEDDED && typeof hostAgents !== "undefined" && hostAgents === null) tellHost("list-tabs", {});
  if (focus) focusItem(start);
}

// A short split clips descendants of the card. Anchor to the viewport above the actual button.
function positionResumeWith(menu, btn) {
  const box = btn.getBoundingClientRect();
  const room = document.documentElement.clientWidth - menu.offsetWidth - 8;
  menu.style.left = Math.max(8, Math.min(box.left, room)) + "px";
  menu.style.bottom = Math.max(8, window.innerHeight - box.top + 4) + "px";
  menu.style.maxHeight = Math.max(0, box.top - 44) + "px";
}

function closeResumeWith(refocus) {
  const menu = rwMenu(), btn = document.getElementById("rw-button");
  if (menu) menu.classList.add("hidden");
  if (btn) btn.setAttribute("aria-expanded", "false");
  if (refocus && btn) btn.focus();
}

/** The plugin's agent switches arrived: an open menu shows them at once. */
function refreshResumeWith() {
  const menu = rwMenu();
  if (!menu || menu.classList.contains("hidden") || !rwSession) return;
  const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.agent : null;
  fillResumeWith(rwSession, menu);
  positionResumeWith(menu, document.getElementById("rw-button"));
  const again = focused && menu.querySelector(`[data-agent="${focused}"]`);
  if (again && !again.disabled) again.focus();
}

function fillResumeWith(s, menu) {
  const host = typeof hostAgents === "undefined" ? null : hostAgents;
  menu.replaceChildren(...ResumeWith.choices(AtlasLogic.agentOf(s), host, EMBEDDED).map((c) => {
    const name = agentName(c.agent);
    const unavailable = c.own && menu.resume.disabled;
    const hint = unavailable ? menu.resume.title : c.own ? i18n("rw.own")
      : c.enabled ? i18n("rw.other") : i18n("rw.off", { agent: name });
    const item = el("button", "rw-item");
    item.type = "button";
    item.setAttribute("role", "menuitem");
    item.dataset.agent = c.agent;
    item.append(el("span", "rw-name", name), el("span", "rw-hint", hint));
    if (unavailable || !c.enabled) {
      item.disabled = true;
      item.setAttribute("aria-disabled", "true");
      item.title = hint;
    }
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      closeResumeWith();
      if (c.own) menu.resume.click();
      else if (EMBEDDED) openConverted(s, c.agent);
      else confirmResumeWith(s, c.agent);
    });
    return item;
  }));
}

function menuItems() {
  const menu = rwMenu();
  return menu ? [...menu.querySelectorAll(".rw-item")] : [];
}

function focusItem(key) {
  const items = menuItems();
  const at = ResumeWith.menuStep(items.map((i) => !i.disabled), items.indexOf(document.activeElement), key);
  if (at >= 0) items[at].focus();
}

function menuKeys(e) {
  if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
    e.preventDefault();
    focusItem(e.key);
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    closeResumeWith(true);
  } else if (e.key === "Tab") {
    closeResumeWith();
  }
}

function conversionRequest(s, agent) {
  return { session_id: s.session_id, agent: s.agent, target_agent: agent };
}

function createConversion(s, agent) {
  return api("/api/resume-with", { ...conversionRequest(s, agent), confirmed: true }).then(r => {
    window.setTimeout(() => loadList(true), 1500);
    return r;
  });
}

// In Obsidian the explicit menu choice creates one copy. A failed launch retries that copy.
async function openConverted(s, agent, copy) {
  const key = s.session_id;
  if (pendingConversions.has(key)) return;
  const name = agentName(agent);
  let warning = "";
  try {
    if (!copy) showConversion(key, i18n("rw.creating", { agent: name }));
    const r = copy || await createConversion(s, agent);
    if (r.title_warning) warning = i18n("rw.titleWarning", { msg: r.title_warning });
    showConversion(key, i18n("rw.opening", { agent: name }));
    const result = await requestHostLaunch("resume", {
      session_id:r.session_id, cwd:r.cwd, command:r.command, ...(r.launch ? {launch:r.launch} : {}),
      title:r.title || s.title || r.session_id, waitForReady:true,
    }, crypto.randomUUID());
    if (!result?.ok && !$("#modal").open) {
      modal(i18n("rw.created"), [i18n("active.restoreTabFailed"), warning].filter(Boolean).join(" "),
        r.command, i18n("actions.openInObsidian"), () => { closeAfterHandOff(); void openConverted(s, agent, r); });
    }
  } catch (e) {
    if (!$("#modal").open) modal(i18n("common.errorTitle"), e.message, "");
  } finally {
    showConversion(key, "", warning);
  }
}

// Outside Obsidian there is no tab host. Preview the local write and offer the command to copy.
async function confirmResumeWith(s, agent) {
  const request = conversionRequest(s, agent);
  let plan;
  try { plan = await api("/api/resume-with/plan", request); }
  catch (e) { modal(i18n("common.errorTitle"), e.message, ""); return; }
  const name = agentName(agent);
  const note = i18n("rw.note", { agent: name, from: agentName(AtlasLogic.agentOf(s)),
                                 messages: i18nN("rw.messages", plan.messages),
                                 k: Math.max(1, Math.round(plan.chars / 2100)) })
    + (plan.omitted ? i18n("rw.omitted") : "");
  const status = el("span", null, note);
  status.setAttribute("role", "status");
  modal(i18n("rw.title", { agent: name }), "", i18n("rw.folder", { folder: plan.folder }),
    i18n("rw.create"), async () => {
      $("#m-ok").disabled = true;
      status.classList.add("rw-progress");
      status.textContent = i18n("rw.creating", { agent: name });
      let r;
      try { r = await createConversion(s, agent); }
      catch (e) {
        if (!status.isConnected) return;
        status.textContent = i18n("rw.failed", { msg: e.message });
        $("#m-ok").disabled = false;
        return;
      } finally {
        status.classList.remove("rw-progress");
      }
      if (!status.isConnected) return;
      $("#m-body").textContent = r.command;
      const warning = r.title_warning ? " " + i18n("rw.titleWarning", { msg: r.title_warning }) : "";
      status.textContent = i18n("rw.createdOutside", { agent: name }) + warning + " " + i18n("actions.copySettings");
      $("#m-ok").classList.add("hidden");
    });
  $("#m-note").append(status);
}

// --- lineage: where a copy came from, where this session went on ---

function lineageBlock(s) {
  const from = s.converted_from, to = s.converted_to || [];
  const source = s.forked_from, copies = s.forks || [];
  if (!from && !to.length && !source && !copies.length) return null;
  const box = el("p", "lineage");
  const line = () => { if (box.childNodes.length) box.appendChild(el("br")); };
  const link = (id, text) => {
    const b = el("button", "ghost linkish", text);
    b.type = "button";
    b.addEventListener("click", () => openCard(id));
    return b;
  };
  if (from) {
    box.append(el("span", null, i18n("rw.from", { agent: agentName(from.agent) }) + " "),
               link(from.session_id, from.title || from.session_id.slice(0, 8)));
  }
  if (to.length) {
    line();
    box.appendChild(el("span", null, i18n("rw.to") + " "));
    to.forEach((c, i) => {
      if (i) box.appendChild(document.createTextNode(", "));
      box.appendChild(link(c.session_id, `${agentName(c.agent)} · ${fmtDateTime(c.at)}`));
    });
  }
  // A Claude Code copy (--fork-session, /branch): where it was copied from, and its own copies.
  if (source) {
    line();
    box.append(el("span", null, i18n("fork.from") + " "),
               link(source.session_id, source.title || source.session_id.slice(0, 8)));
  }
  if (copies.length) {
    line();
    box.appendChild(el("span", null, i18n("fork.copies") + " "));
    copies.forEach((c, i) => {
      if (i) box.appendChild(document.createTextNode(", "));
      box.appendChild(link(c.session_id, c.title || c.session_id.slice(0, 8)));
    });
  }
  return box;
}

function convertedBadge(s) {
  const from = s.converted_from;
  const b = el("span", "pill conv", i18n("rw.badge", { agent: agentName(from.agent) }));
  b.title = i18n("rw.badgeHint", { agent: agentName(from.agent), title: from.title || from.session_id });
  return b;
}
