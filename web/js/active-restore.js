// Active: after an Obsidian restart, bring back the sessions that were open in tabs; after the plugin
// was turned off and on, bring back tabs onto the agents that kept running (hostHeld).
// Classic script: shares one global scope with the other page files.
/* exported requestRestorable, handleRestoreMessage, canMove, moveButton -- used by other page scripts */
// The plugin keeps the list: the page asks it and opens each one through `claude --resume`.
let restorable = [];
let restoring = false;
let restoreNote = "";
const RESTORE_GAP_MS = 800;           // tabs open one by one: Terminal does not like bursts

function requestRestorable() {
  if (hostReady) tellTabHost("list-restorable", {});
}

function handleRestoreMessage(d) {
  if (d.type !== "restorable" || !Array.isArray(d.sessions)) return false;
  // Not ready: the plugin has not yet seen which sessions came back by themselves. Showing the list
  // then hid it a second later, with sessions still alive in it.
  restorable = d.ready ? d.sessions.filter(x => x && typeof x.session_id === "string") : [];
  renderRestoreBanner();
  return true;
}

/** Tabs closed with the plugin while their agents run: open them on the same processes, or end them. */
function heldRow() {
  const held = [...hostHeld.entries()];
  if (!held.length) return null;
  const n = held.length;
  const pids = held.map(([pid]) => pid);
  const names = held.slice(0, 4).map(([, title]) => i18n("active.quoted", { text: title || "Terminal" }))
    .join(", ") + (n > 4 ? i18n("active.restoreMore", { n: n - 4 }) : "");
  const back = el("button", "primary", i18n(n === 1 ? "active.heldBack" : "active.heldBackAll"));
  back.type = "button";
  back.title = i18n("active.heldBackHint");
  const end = el("button", "ghost", i18n("active.heldEnd"));
  end.type = "button";
  end.title = i18n("active.heldEndHint");
  back.addEventListener("click", () => {
    back.disabled = end.disabled = true;
    tellTabHost("reattach-held", { ptyPids: pids });
    window.setTimeout(loadActive, 1500);
  });
  end.addEventListener("click", () => {
    modal(i18n("active.heldEndTitle"), i18nN("active.heldEndBody", n, { names }), "", i18n("active.heldEnd"), () => {
      tellTabHost("release-held", { ptyPids: pids });
      $("#modal").close();
      window.setTimeout(loadActive, 1500);
    });
    $("#m-copy").classList.add("hidden");
    $("#m-close").focus();
  });
  const row = el("div", "held-row");
  row.append(el("span", null, i18nN("active.heldMany", n, { names })), back, end);
  return row;
}

function renderRestoreBanner() {
  const box = $("#restore-banner");
  const held = heldRow();
  const note = restoreNote ? el("span", "note", restoreNote) : null;
  if (!restorable.length && !note && !held) { box.classList.add("hidden"); box.replaceChildren(); return; }
  box.classList.remove("hidden");
  if (!restorable.length) { box.replaceChildren(...[held, note].filter(Boolean)); return; }
  const n = restorable.length;
  const names = restorable.slice(0, 4).map(x => i18n("active.quoted", { text: x.title || x.session_id.slice(0, 8) }))
    .join(", ") + (n > 4 ? i18n("active.restoreMore", { n: n - 4 }) : "");
  const text = el("span", null, n === 1
    ? i18n("active.restoreOne", { names })
    : i18nN("active.restoreMany", n, { names }));
  const go = el("button", "primary", n === 1 ? i18n("active.restore") : i18n("active.restoreAll"));
  go.type = "button";
  go.disabled = restoring;
  go.title = i18n("active.restoreHint");
  go.addEventListener("click", restoreAll);
  const skip = el("button", "ghost", i18n("active.restoreSkip"));
  skip.type = "button";
  skip.disabled = restoring;
  skip.addEventListener("click", () => {
    tellTabHost("forget-restorable", {});
    forgetWorkspaceRestore(restorable.map(row => row.session_id));
    restorable = [];
    restoreNote = "";
    renderRestoreBanner();
  });
  box.replaceChildren(...[held, text, go, skip, note].filter(Boolean));
}

async function restoreAll() {
  if (restoring || !EMBEDDED) return;
  restoring = true;
  restoreNote = i18n("active.opening");
  renderRestoreBanner();
  const candidates = restorable.slice();
  const done = [];
  const failed = [];
  // A session whose process outlived Obsidian (an old tab's PTY left running) is alive somewhere:
  // a resume next to it would put two processes on one transcript. Its card offers Move instead.
  let alive = new Set();
  try {
    const now = await api("/api/active");
    alive = new Set((now.sessions || []).map(s => s.session_id));
  } catch { /* the server did not answer: each resume below fails on its own */ }
  const elsewhere = [];
  for (const x of candidates) {
    if (alive.has(x.session_id)) { elsewhere.push(x); continue; }
    try {
      const card = await api("/api/session/" + encodeURIComponent(x.session_id));
      if (card.error) throw new Error(card.error);
      const a = card.actions || {};
      if (!a.resume_command || (!AtlasLogic.capabilities(card).serviceResume && !a.can_open_terminal)) {
        throw new Error(a.resume_error || i18n("active.restoreNoCommand"));
      }
      const attempt = pendingWorkspaceLaunch()?.resume === x.session_id
        ? pendingWorkspaceLaunch().attempt : crypto.randomUUID();
      const opened = await runWorkspaceLaunch("resume",{session_id:x.session_id,cwd:a.resume_cwd,
        command:a.resume_command,...(a.resume_launch ? {launch:a.resume_launch} : {}),title:x.title || card.title || agentShort(card)},
      {attempt,resume:x.session_id,generation:workspaceState.generation});
      if (opened === null) {
        failed.push(`${x.title || x.session_id} (${i18n("active.restoreNoReply")})`);
        break;
      }
      if (!opened) throw new Error(i18n("active.restoreTabFailed"));
      done.push(x.session_id);
      if (x !== candidates.at(-1)) await new Promise(r => window.setTimeout(r, RESTORE_GAP_MS));
    } catch (error) {
      failed.push(`${x.title || x.session_id} (${error.message})`);
      if (pendingWorkspaceLaunch()) break;
    }
  }
  restoring = false;
  const settled = done.concat(elsewhere.map(x => x.session_id));
  if (settled.length) tellTabHost("forget-restorable", { sessionIds: settled });
  restorable = restorable.filter(x => !settled.includes(x.session_id));
  forgetWorkspaceRestore(settled);
  const notes = done.length ? [i18n("active.restoreDone", { n: done.length })] : [];
  if (elsewhere.length) {
    notes.push(i18n("active.restoreElsewhere", { names: elsewhere.map(x => i18n("active.quoted",
      { text: x.title || x.session_id.slice(0, 8) })).join(", ") }));
  }
  if (failed.length) notes.push(i18n("active.restoreFailed", { names: failed.join(", ") }));
  const note = restoreNote = notes.join(" · ");
  renderRestoreBanner();
  window.setTimeout(loadActive, 4000);
  if (!failed.length) window.setTimeout(() => {
    if (restoreNote !== note) return;
    restoreNote = "";
    renderRestoreBanner();
  }, 8000);
}

// --- moving a session from iTerm/VS Code into an Obsidian tab ---
// Resume next to a live process would give two processes on one transcript: the server first
// ends the session where it runs, and only then it opens here.

function canMove(s, pid) {
  if (!EMBEDDED || !hostReady || pid || !AtlasLogic.liveEligible(s, "move")) return false;
  return AtlasLogic.capabilities(s).serviceResume || (!!s.host_app && s.host_app !== "Obsidian");
}

function moveButton(s, mini) {
  const b = el("button", "primary" + (mini ? " mini" : ""), i18n("active.move"));
  b.type = "button";
  b.title = AtlasLogic.capabilities(s).serviceResume ? i18n("opencode.moveHint") : i18n("active.moveHint", { app: s.host_app || i18n("active.otherTerminal") });
  b.addEventListener("click", e => { e.stopPropagation(); confirmMove(s); });
  return b;
}

function confirmMove(s) {
  if (AtlasLogic.capabilities(s).serviceResume) {
    modal(i18n("active.moveTitle"), i18n("opencode.moveBody", { title: s.title }), "",
      i18n("active.move"), async () => {
        const button = $("#m-ok");
        const dialog = $("#modal");
        const callback = button.onclick;
        const isCurrent = () => dialog.open && button.onclick === callback;
        button.disabled = true;
        try {
          if (!currentLiveControl(s)) throw new Error(i18n("active.staleHint"));
          const data = await sessionOperation("resume", s);
          if (!await openCodeInTab(data, s.title, crypto.randomUUID())) throw new Error(i18n("opencode.openFailed"));
          if (isCurrent()) dialog.close();
          window.setTimeout(loadActive, 2000);
        } catch (error) {
          if (!isCurrent()) return;
          $("#m-note").textContent = error.message;
          button.disabled = false;
        }
      });
    $("#m-copy").classList.add("hidden");
    return;
  }
  const busy = ["busy", "background"].includes(s.activity || s.status);
  modal(i18n("active.moveTitle"),
    i18n(busy ? "active.moveBodyBusy" : "active.moveBody",
         { title: s.title || s.session_id, app: s.host_app || i18n("active.otherTerminal") }),
    "", i18n("active.move"), async () => {
      $("#m-ok").disabled = true;
      $("#m-note").textContent = i18n("active.moveEnding");
      let r;
      try {
        if (!currentLiveControl(s)) throw new Error(i18n("active.staleHint"));
        r = await sessionOperation("move", s, { pid: s.pid });
      }
      catch (e) {
        $("#m-note").textContent = i18n("active.moveFailed", { msg: e.message });
        $("#m-ok").disabled = false;
        return;
      }
      if (!r.command) {
        $("#m-note").textContent = i18n("active.moveNoFolder");
        return;
      }
      tellHost("resume", { session_id: s.session_id, cwd: r.cwd, command: r.command,
                           ...(r.launch ? {launch:r.launch} : {}),
                           title: s.title || agentShort(s) });
      $("#modal").close();
      window.setTimeout(loadActive, 3000);
      window.setTimeout(loadActive, 8000);
    });
  $("#m-copy").classList.add("hidden");
  $("#m-close").focus();
}
