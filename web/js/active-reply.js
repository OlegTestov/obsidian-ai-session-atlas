// The common Active composer, attachments and send status.
/* exported composerBox, answerForm, setSendNote, renderThumbs, attachImages -- used by the Active cards and dialogs */
const SEND_SVG = [["path", { d: "M12 19V5M6 11l6-6 6 6" }]];
const CLIP_SVG = [["path", { d: "M21.4 11 12.2 20.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7"
  + "l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5" }]];

const MAX_ROWS = 6;
function autosize(area) {
  area.rows = 1;
  while (area.scrollHeight > area.clientHeight + 1 && area.rows < MAX_ROWS) area.rows += 1;
}

/** One frame: the text over its full width, and below it the session's state line with the buttons. */
function composerBox(area, info, ...buttons) {
  const box = el("div", "composer");
  const bar = el("div", "bar");
  bar.append(info || el("span", "info"), ...buttons);
  box.append(area, bar);
  box.classList.toggle("off", area.disabled);
  area.addEventListener("focus", () => box.classList.add("editing"));
  area.addEventListener("blur", () => box.classList.remove("editing"));
  box.addEventListener("click", e => { if (e.target === box || e.target === bar) area.focus(); });
  return box;
}

function readAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

// An image goes to the server as a file; the plugin pastes its path into the terminal and Claude Code
// turns it into an [Image #N] attachment.
async function attachImages(sid, files) {
  const list = attachments.get(sid) || [];
  for (const file of files) {
    if (!file.type.startsWith("image/")) continue;
    if (list.length >= MAX_ATTACH) { setSendNote(sid, i18n("active.maxImages", { n: MAX_ATTACH }), "bad"); break; }
    try {
      const thumb = await readAsDataURL(file);
      const saved = await api("/api/upload", { data: thumb });
      list.push({ path: saved.path, thumb, name: file.name });
    } catch (e) {
      setSendNote(sid, i18n("active.imageFailed", { msg: e.message }), "bad");
    }
  }
  attachments.set(sid, list);
  renderThumbs(sid);
}

function renderThumbs(sid) {
  document.querySelectorAll(`.thumbs[data-id="${CSS.escape(sid)}"]`).forEach(box => thumbsInto(box, sid));
}

function thumbsInto(box, sid) {
  box.replaceChildren();
  (attachments.get(sid) || []).forEach((a, i) => {
    const th = el("div", "th");
    const img = a.thumb ? el("img") : el("span", "th-name", a.name);
    if (a.thumb) {
      img.src = a.thumb;
      img.alt = i18n("active.imageAlt", { n: i + 1 });
    }
    const drop = el("button", null, "✕");
    drop.title = i18n("active.removeImage");
    drop.addEventListener("click", () => {
      attachments.get(sid).splice(i, 1);
      renderThumbs(sid);
    });
    th.append(img, drop);
    box.appendChild(th);
  });
}

function answerForm(s, pid, info) {
  const sid = s.session_id;
  const openCode = AtlasLogic.capabilities(s).serviceControls;
  const form = el("div", "answer");
  const thumbs = el("div", "thumbs");
  thumbs.dataset.id = sid;
  const area = el("textarea");
  area.rows = 1;
  area.dataset.id = sid;
  area.value = openCode ? openCodeComposerText(sid) : drafts.get(sid) || "";
  area.setAttribute("aria-label", i18n("active.replyAria"));
  const send = el("button", "icon send");
  send.appendChild(svgIcon(SEND_SVG));
  send.title = i18n("active.sendHint");
  send.setAttribute("aria-label", i18n("active.send"));
  const clip = el("button", "icon clip");
  clip.appendChild(svgIcon(CLIP_SVG));
  clip.title = i18n("active.attachHint");
  clip.setAttribute("aria-label", i18n("active.attach"));
  const picker = el("input");
  picker.type = "file";
  picker.accept = "image/png,image/jpeg,image/gif,image/webp";
  picker.multiple = true;
  picker.className = "hidden";
  const note = el("div", "note");
  const service = AtlasLogic.serviceState(s);
  const blocked = s.stale ? i18n("active.staleHint")
    : openCode && service.running === null
      ? i18n(service.verifying ? "opencode.serviceVerifying" : "opencode.serviceStopped")
    : !AtlasLogic.liveEligible(s, "reply") ? i18n("active.staleHint")
    : openCode && openCodeStopping.has(sid) ? i18n("opencode.stopping")
    : !hostReady ? i18n("active.blockedNoHost")
    : !pid ? i18n("active.blockedNoTab")
    : s.status === "waiting" ? i18n("active.blockedDialog")
    : null;
  area.disabled = send.disabled = clip.disabled = !!blocked;
  area.placeholder = blocked || (s.activity === "busy" || s.status === "busy"
    ? i18n("active.placeholderBusy")
    : s.activity === "background" ? i18n("active.placeholderBackground")
    : i18n("active.placeholder"));
  const st = sendState.get(sid);
  if (st) { note.textContent = st.note; if (st.cls) note.classList.add(st.cls); }

  area.addEventListener("input", () => {
    drafts.set(sid, area.value);
    autosize(area);
  });
  area.addEventListener("paste", e => {
    const files = [...(e.clipboardData ? e.clipboardData.files : [])]
      .filter(f => f.type.startsWith("image/"));
    if (files.length) { e.preventDefault(); attachImages(sid, files); }
  });
  area.addEventListener("dragover", e => { e.preventDefault(); form.classList.add("drop"); });
  area.addEventListener("dragleave", () => form.classList.remove("drop"));
  area.addEventListener("drop", e => {
    e.preventDefault();
    form.classList.remove("drop");
    attachImages(sid, [...(e.dataTransfer ? e.dataTransfer.files : [])]);
  });
  clip.addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => { attachImages(sid, [...picker.files]); picker.value = ""; });

  const caps = AtlasLogic.capabilities(s);
  const commands = AtlasLogic.liveEligible(s, "commands");
  const controls = { agent: s.agent, commands: commands && caps.commands === "terminal" };
  if (commands && caps.commands === "service") controls.commandSource = text => openCodePickerMatches(s, text);
  if (controls.commands && AtlasLogic.agentPresentation(s).commandArguments === "models") ensureCommands(s.agent);
  const submit = () => {
    if (!currentLiveControl(s)) return;
    const text = area.value;
    if (openCode) {
      if (!send.disabled) void submitOpenCodeComposer(s, text, attachments.get(sid) || []);
      return;
    }
    // "/effort" and "/model" without an argument would open a picker in the tab, so buttons pick here.
    const pick = controls.commands && argChoices(text, controls.agent);
    if (pick && !pick.optional) { chooser.show(text); return; }
    const images = (attachments.get(sid) || []).map(a => a.path);
    if ((!text.trim() && !images.length) || send.disabled) return;
    const nonce = Math.random().toString(36).slice(2);
    const draft = { sid, text, paths: images, at: new Date().toISOString(), acknowledged: false };
    drafts.set(sid, text);
    pendingSends.set(nonce, draft);
    setSendNote(sid, i18n("active.sending"), "");
    if (!s.pending) showConversationSend(sid, nonce, draft);
    commandOutputs.delete(sid);                 // a new reply replaces the previous one
    tellTabHost("send-text", { ptyPid: pid, claudePid: s.pid, sessionId: sid, text, images, nonce });
    window.setTimeout(() => {
      if (!pendingSends.has(nonce)) return;
      pendingSends.delete(nonce);
      removeConversationSend(sid, nonce);
      setSendNote(sid, i18n("active.noHostReply"), "bad");
    }, SEND_TIMEOUT_MS);
  };
  send.addEventListener("click", submit);
  // Enter sends, Shift+Enter adds a line break; "/" shows command hints, ↑ walks the history.
  const suggest = enhanceComposer(area, sid, submit, controls);
  const chooser = argChooser(area, submit, controls.agent);
  if (controls.commands) {
    area.addEventListener("input", () => chooser.show(area.value));
    chooser.show(area.value);
  }
  const row = composerBox(area, info, clip, send, picker);
  if (openCode) {
    const discard = el("button", "discard-reply", i18n("opencode.discardReply"));
    discard.hidden = !pendingOpenCodeReply(sid);
    discard.addEventListener("click", () => discardOpenCodeReply(sid));
    form.append(suggest, thumbs, row, note, discard);
  } else form.append(suggest, chooser.row, thumbs, row, note);
  window.setTimeout(() => { renderThumbs(sid); if (area.value) autosize(area); }, 0);
  return form;
}

// While the field has focus the global redraw is skipped, so the send state updates in place.
function setSendNote(sid, note, cls, clear) {
  sendState.set(sid, { note, cls });
  const area = document.querySelector(`.answer textarea[data-id="${CSS.escape(sid)}"]`);
  if (!area) return;
  if (clear) { area.value = ""; autosize(area); }
  const form = area.closest(".answer");
  const box = form.querySelector(".note");
  box.className = "note" + (cls ? " " + cls : "");
  box.textContent = note;
  const discard = form.querySelector(".discard-reply");
  if (discard) discard.hidden = !pendingOpenCodeReply(sid);
}

// What wakes the session without you, in words, for the label and the tooltip.
