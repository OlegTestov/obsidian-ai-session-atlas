// Service reply admission and reconciliation across catalog pages.
/* exported sendOpenCodeReply, discardOpenCodeReply, reconcileOpenCode, openCodeComposerText, pendingOpenCodeReply -- used by Active */
const openCodeReplyPrefix = "atlas.opencode.reply.";

function openCodeReplyKey(sid) {
  return openCodeReplyPrefix + sid;
}

function withOpenCodeReplyLock(sid, run) {
  const locks = window.navigator?.locks;
  return locks ? locks.request(openCodeReplyKey(sid), run) : run();
}

function openCodeReplyBlank(text) {
  // Python str.strip() includes the four information separators and excludes the BOM.
  // eslint-disable-next-line no-control-regex -- match those separators without altering reply text
  return /^[\p{White_Space}\u001c-\u001f]*$/u.test(text);
}

function openCodeReplyTooLong(text) {
  // Atlas validates the reply length in Unicode code points.
  const limit = 100_000;
  if (text.length <= limit) return false;
  let length = 0;
  for (let offset = 0; offset < text.length;) {
    offset += text.codePointAt(offset) > 0xFFFF ? 2 : 1;
    if (++length > limit) return true;
  }
  return false;
}

function sameOpenCodeReply(item, text, images) {
  return item?.text === text && JSON.stringify(item.images || []) === JSON.stringify(images);
}

function pendingOpenCodeReply(sid) {
  const saved = loadStored(openCodeReplyKey(sid), null);
  // Older pages could persist text rejected by Atlas before admission.
  if (!saved || !/^msg_[A-Za-z0-9]{26}$/.test(saved.id) || typeof saved.text !== "string"
      || openCodeReplyTooLong(saved.text)) return null;
  if (saved.images !== undefined && (!Array.isArray(saved.images) || saved.images.length > MAX_ATTACH
      || saved.images.some(image => typeof image?.path !== "string" || typeof image.name !== "string"))) return null;
  return !openCodeReplyBlank(saved.text) || saved.images?.length ? saved : null;
}

function openCodeComposerText(sid) {
  const saved = pendingOpenCodeReply(sid);
  const text = drafts.get(sid) || saved?.text || "";
  if (saved?.text === text) {
    if (saved.images?.length && !attachments.has(sid)) attachments.set(sid, saved.images.map(image => ({ ...image })));
    openCodeRestoredReplies.set(sid, saved);
  }
  return text;
}

window.addEventListener("storage", event => {
  if (event.storageArea !== window.localStorage || event.newValue !== null
      || !event.key?.startsWith(openCodeReplyPrefix)) return;
  const sid = event.key.slice(openCodeReplyPrefix.length);
  const restored = openCodeRestoredReplies.get(sid);
  if (!restored) return;
  // A delayed removal event must not clear a composer restored from a different reply.
  let removed;
  try { removed = JSON.parse(event.oldValue); } catch { return; }
  if (removed?.id !== restored.id) return;
  forgetRestoredReply(sid, restored);
  if (pendingOpenCodeReply(sid)) return;
  clearOpenCodeReplyDraft(sid, restored);
  setSendNote(sid, "", "");
  sendState.delete(sid);
});

function forgetRestoredReply(sid, item) {
  if (openCodeRestoredReplies.get(sid)?.id === item.id) openCodeRestoredReplies.delete(sid);
}

function forgetOpenCodeReply(sid, item) {
  if (pendingOpenCodeReply(sid)?.id !== item.id) return false;
  window.localStorage.removeItem(openCodeReplyKey(sid));
  return true;
}

function clearOpenCodeReplyDraft(sid, item) {
  if (drafts.get(sid) === item.text) {
    drafts.delete(sid);
    saveDrafts();
  }
  const area = document.querySelector(`.answer textarea[data-id="${CSS.escape(sid)}"]`);
  if (area?.value === item.text) { area.value = ""; autosize(area); }
  if (item.images?.length) {
    const sent = new Set(item.images.map(image => image.path));
    const remaining = (attachments.get(sid) || []).filter(image => !sent.has(image.path));
    attachments.set(sid, remaining);
    renderThumbs(sid);
  }
}

function finishOpenCodeReply(sid, item) {
  const saved = pendingOpenCodeReply(sid);
  if (saved ? !forgetOpenCodeReply(sid, item) : openCodeRestoredReplies.get(sid)?.id !== item.id) return;
  clearOpenCodeReplyDraft(sid, item);
  openCodeRestoredReplies.delete(sid);
  if (!openCodeReplyBlank(item.text)) rememberSent(item.text);
  setSendNote(sid, "", "");
  sendState.delete(sid);
}

function discardOpenCodeReply(sid) {
  const item = pendingOpenCodeReply(sid);
  if (!item || openCodeReplying.has(sid)) return;
  const label = i18n("opencode.discardReply");
  modal(label, i18n("opencode.discardReplyWarning"), "", label, async () => {
    await withOpenCodeReplyLock(sid, () => {
      if (!openCodeReplying.has(sid) && forgetOpenCodeReply(sid, item)) {
        forgetRestoredReply(sid, item);
        clearOpenCodeReplyDraft(sid, item);
        setSendNote(sid, "", "");
        sendState.delete(sid);
      }
    });
    closeAfterHandOff();
  });
}

async function sendOpenCodeReply(s, text, files = []) {
  const sid = s.session_id;
  const images = files.map(({ path, name }) => ({ path, name }));
  if (openCodeReplying.has(sid) || openCodeReplyChecks.has(sid) || (openCodeReplyBlank(text) && !images.length)) return;
  if (openCodeReplyTooLong(text)) {
    setSendNote(sid, i18n("opencode.replyTooLong"), "bad");
    return;
  }
  openCodeReplying.add(sid);
  setSendNote(sid, i18n("active.sending"), "");
  try {
    // Pages share one pending ID. Hold the lock through dispatch so another page
    // cannot overwrite it, or start a concurrent retry of the same message.
    await withOpenCodeReplyLock(sid, () => submitOpenCodeReply(s, text, images));
  } catch (error) {
    setSendNote(sid, i18n("active.notSent", { reason: error.message }), "bad");
  } finally {
    openCodeReplying.delete(sid);
    void loadActive();
  }
}

async function submitOpenCodeReply(s, text, images) {
  const sid = s.session_id;
  let item;
  let retry;
  try {
    const saved = pendingOpenCodeReply(sid);
    const restored = openCodeRestoredReplies.get(sid);
    retry = sameOpenCodeReply(restored, text, images) ? restored : null;
    if (sameOpenCodeReply(saved, text, images) && (!retry || retry.id === saved.id)) retry = saved;
    if (saved && saved.id !== retry?.id) {
      const checked = await openCodeRequest(s, "reply-check", { message_id: saved.id }).catch(() => null);
      if (checked?.delivery) finishOpenCodeReply(sid, saved);
      if (!checked?.delivery || pendingOpenCodeReply(sid)) {
        setSendNote(sid, i18n("opencode.retryOriginal"), "bad");
        return;
      }
    }
    item = retry || { id: "msg_" + crypto.randomUUID().replaceAll("-", "").slice(0, 26), text,
      ...(images.length && { images }) };
    if (retry && retry.generation !== AtlasLogic.serviceState(s).generation) {
      const checked = await openCodeRequest(s, "reply-check", { message_id: item.id });
      if (checked.delivery) {
        finishOpenCodeReply(sid, item);
        return;
      }
      const current = pendingOpenCodeReply(sid);
      if (current && current.id !== item.id) {
        setSendNote(sid, i18n("opencode.retryOriginal"), "bad");
        return;
      }
    }
    // A reload can lose the outcome of any request in flight. Legacy saved IDs carry the same risk.
    window.localStorage.setItem(openCodeReplyKey(sid), JSON.stringify({
      ...item, generation: AtlasLogic.serviceState(s).generation, ambiguous: true,
    }));
    const result = await openCodeRequest(s, "reply", { message_id: item.id, text: item.text,
      ...(item.images?.length && { images: item.images }), ambiguous: !!retry });
    if (result.delivery) finishOpenCodeReply(sid, item);
    else setSendNote(sid, i18n("opencode.retryReply"), "bad");
  } catch (error) {
    if (item && !retry && error.status >= 400 && error.status < 500 &&
        forgetOpenCodeReply(sid, item)) {
      forgetRestoredReply(sid, item);
      if (!drafts.has(sid)) {
        drafts.set(sid, item.text);
        saveDrafts();
      }
    }
    setSendNote(sid, pendingOpenCodeReply(sid) ? i18n("opencode.retryReply")
      : i18n("active.notSent", { reason: error.message }), "bad");
  }
}

function reconcileOpenCode(sessions, health) {
  const known = typeof health === "boolean" ? health : Object.values(health).every(Boolean);
  if (known) pruneOpenCodeStops(sessions.filter(s => AtlasLogic.serviceState(s).running).map(s => s.session_id));
  if (known) {
    const observed = new Map(sessions.filter(s => AtlasLogic.serviceState(s).pending_known === true)
      .map(s => [s.session_id, AtlasLogic.serviceState(s).dialog]));
    for (const [id, form] of openCodeForms) {
      const dialog = observed.get(form.sid);
      // A permission can take precedence over a form on the same card.
      if (observed.has(form.sid) && dialog?.kind !== "permission" && dialog?.id !== id) openCodeForms.delete(id);
    }
  }
  for (const s of sessions) {
    const sid = s.session_id;
    if (!known || openCodeReplying.has(sid) || openCodeReplyChecks.has(sid)) continue;
    const item = pendingOpenCodeReply(sid);
    if (!item) continue;
    openCodeReplyChecks.add(sid);
    const delivered = s.queued?.some(entry => entry.id === item.id)
      ? Promise.resolve(true)
      : openCodeRequest(s, "reply-check", { message_id: item.id }).then(result => result.delivery);
    void delivered.then(knownDelivery => {
      if (knownDelivery) return withOpenCodeReplyLock(sid, () => finishOpenCodeReply(sid, item));
    }).catch(() => {}).finally(() => openCodeReplyChecks.delete(sid));
  }
}
