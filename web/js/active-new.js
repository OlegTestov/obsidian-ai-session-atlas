// Active: a new session in a chosen folder (folder-pick.js) with a first prompt, in an Obsidian terminal tab.
// Classic script: shares one global scope with the other page files.
/* exported newSessionButton, fillNewSessionAgents, hostAgents, newSessionLaunching -- used by other page scripts */
const LAST_DIR_KEY = "atlas.newSessionDir";   // convenience only: where the last session started
const LAST_AGENT_KEY = "atlas.newSessionAgent";
let newSessionTrigger;
// Agents enabled in the plugin (the "tabs" reply); null until the host has answered.
let hostAgents = null;
let newSessionLaunching = false;
let newSessionAgentsDirty = false;
let newSessionResult = null;

function newSessionButton() {
  const b = newSessionTrigger = el("button", "chip newsess", i18n("newsess.button"));
  b.type = "button";
  b.hidden = !AtlasLogic.newSessionAgents(hostAgents).length;
  b.title = i18n("newsess.button.hint");
  b.addEventListener("click", e => { e.stopPropagation(); openNewSession(); });
  return b;
}

function rememberedDir() {
  try { return window.localStorage.getItem(LAST_DIR_KEY) || ""; } catch { return ""; }
}

function rememberDir(path) {
  try { window.localStorage.setItem(LAST_DIR_KEY, path); } catch { /* private window */ }
}

function fillNewSessionAgents(preferred) {
  const offered = AtlasLogic.newSessionAgents(hostAgents);
  if (newSessionTrigger) newSessionTrigger.hidden = !offered.length;
  if (newSessionLaunching) {
    newSessionAgentsDirty = true;
    return;
  }
  newSessionAgentsDirty = false;
  let remembered = "";
  try { remembered = window.localStorage.getItem(LAST_AGENT_KEY) || ""; } catch { /* private window */ }
  const select = $("#ns-agent");
  select.replaceChildren(...offered.map(a => { const o = el("option", null, agentName(a)); o.value = a; return o; }));
  select.value = AtlasLogic.newSessionAgent(offered, preferred || remembered);
  $("#ns-agent-row").hidden = offered.length < 2;
  const go = $("#ns-go");
  if (go) go.disabled = !offered.length || !EMBEDDED && Boolean($("#ns-cmd")?.textContent);
}

async function openNewSession() {
  const dlg = $("#newsess");
  if (dlg.open) return;
  if (newSessionLaunching) {
    dlg.showModal();
    refreshWorkspaceLaunchControls();
    $("#ns-prompt").focus();
    return;
  }
  if (!AtlasLogic.newSessionAgents(hostAgents).length) return;
  if (newSessionResult === "unread") newSessionResult = "visible";
  else {
    newSessionResult = null;
    $("#ns-note").textContent = "";
  }
  $("#ns-cmd").textContent = "";
  $("#ns-cmd").classList.add("hidden");
  $("#ns-copy").classList.add("hidden");
  workspaceLaunchDraft = null;
  $("#ns-go").textContent = i18n("actions.nsGo");
  $("#ns-go").disabled = false;
  fillNewSessionAgents();
  dlg.showModal();
  refreshWorkspaceLaunchControls();
  $("#ns-prompt").focus();
  try { await folderPickOpen(rememberedDir()); }
  catch (e) {
    if (!newSessionLaunching && !newSessionResult && dlg.open) {
      $("#ns-note").textContent = i18n("newsess.dirsFailed", { msg: e.message });
    }
  }
}

function showNewSessionResult(message) {
  newSessionResult = $("#newsess").open ? "visible" : "unread";
  $("#ns-note").textContent = message;
}

async function launchNewSession() {
  const dlg = $("#newsess");
  const go = $("#ns-go");
  if (newSessionLaunching || go.disabled) return;
  if (EMBEDDED && pendingWorkspaceLaunch()) {
    refreshWorkspaceLaunchControls();
    return;
  }
  const cwd = folderPickValue().trim();
  const input = $("#ns-prompt");
  const select = $("#ns-agent");
  const note = $("#ns-note");
  const prompt = input.value;
  const choice = select.value;
  const agent = AtlasLogic.newSessionAgent(AtlasLogic.newSessionAgents(hostAgents), choice);
  if (!agent) return;
  newSessionResult = null;
  if (!cwd) { note.textContent = i18n("newsess.noFolder"); folderPickFocus(); return; }
  const board = currentWorkspace();
  const attempt = EMBEDDED ? crypto.randomUUID() : null;
  const generation = EMBEDDED ? workspaceState.generation : null;
  let lease = null;
  let sent = false;
  newSessionLaunching = true;
  go.disabled = true;
  note.textContent = i18n("newsess.preparing");
  try {
    if (EMBEDDED) {
      const reservation = await reserveWorkspaceLaunch(board,attempt);
      if (reservation.confirmUnassigned) {
        showNewSessionResult(workspaceText("askUnassigned",{workspace:board.name}));
        go.textContent = workspaceText("launchUnassignedAction");
        return;
      }
      lease = reservation.lease;
    }
    const r = await api("/api/new-session", { cwd, prompt, agent });
    rememberDir(r.cwd);
    try { window.localStorage.setItem(LAST_AGENT_KEY, agent); } catch { /* private window */ }
    const launch = { session_id: r.session_id, command:r.command, ...(r.launch ? {launch:r.launch} : {}), cwd:r.cwd, title:r.title };
    if (EMBEDDED) {
      sent = true;
      if (!board && !workspaceCanCheckLaunch()) tellHost("new-session",{...launch,attempt,lease:null});
      else if (!await runWorkspaceLaunch("new-session",launch,{attempt,lease,generation})) {
        showNewSessionResult(workspaceText("launchUnconfirmed"));
        return;
      }
      workspaceLaunchDraft = null;
      if (input.value === prompt && select.value === choice && folderPickValue().trim() === cwd) {
        note.textContent = "";
        input.value = "";
        if (dlg.open) dlg.close();
      } else showNewSessionResult(i18n("newsess.previousStarted"));
      // The process and its file appear within a couple of seconds; then the session joins the grid.
      window.setTimeout(loadActive, 3000);
      window.setTimeout(loadActive, 8000);
      return;
    }
    // In a browser nobody can open a tab, so show a terminal command.
    note.textContent = i18n("newsess.outside");
    $("#ns-cmd").textContent = r.command;
    $("#ns-cmd").classList.remove("hidden");
    $("#ns-copy").classList.remove("hidden");
  } catch (e) {
    if (!sent && lease) await releaseWorkspaceLease(lease,generation).catch(() => {});
    showNewSessionResult(i18n("newsess.notStarted", {msg:e.status === 409 ? workspaceText("reviewAgain") : e.message}));
  } finally {
    newSessionLaunching = false;
    if (newSessionAgentsDirty) fillNewSessionAgents(select.value);
    go.disabled = !AtlasLogic.newSessionAgents(hostAgents).length || !EMBEDDED && Boolean($("#ns-cmd").textContent);
  }
}

$("#newsess").addEventListener("close", () => {
  refreshWorkspaceLaunchControls();
  if (!$("#newsess").open && newSessionResult === "visible") {
    newSessionResult = null;
    $("#ns-note").textContent = "";
  }
});
$("#ns-go").addEventListener("click", launchNewSession);
$("#ns-close").addEventListener("click", () => $("#newsess").close());
$("#ns-copy").addEventListener("click", () => navigator.clipboard.writeText($("#ns-cmd").textContent));
["#ns-prompt", "#ns-dir"].forEach(sel => $(sel).addEventListener("keydown", e => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); launchNewSession(); }
}));
