// Service command and model pickers.
/* exported openCodePickerMatches, submitOpenCodeComposer -- used by the common composer */
const openCodePickers = new Map();
const openCodePickerTTL = 30_000;
const openCodePickerTimeout = 10_000;

function openCodePickerCatalog(s) {
  const key = JSON.stringify([AtlasLogic.serviceState(s).generation, s.cwd]);
  const now = Date.now();
  for (const [cachedKey, entry] of openCodePickers) {
    if (now - entry.at > openCodePickerTTL) openCodePickers.delete(cachedKey);
  }
  const cached = openCodePickers.get(key);
  if (cached) return cached.promise;
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), openCodePickerTimeout);
  const entry = { at: now, promise: openCodeRequest(s, "pickers", {}, controller.signal).catch(error => {
    if (openCodePickers.get(key) === entry) openCodePickers.delete(key);
    throw error;
  }).finally(() => window.clearTimeout(timeout)) };
  openCodePickers.set(key, entry);
  return entry.promise;
}

async function openCodePickerMatches(s, text) {
  const category = /^\/(model|skill) +(\S*)$/.exec(text);
  if (!category && !/^\/[^\s]*$/.test(text)) return [];
  try {
    const catalog = await openCodePickerCatalog(s);
    if (!category) {
      const shortcuts = [
        { name: "model", description: i18n("cmd.model"), next: true },
        { name: "skill", description: i18n("opencode.skillPicker"), next: true },
      ];
      const reserved = new Set(shortcuts.map(item => item.name));
      return AtlasLogic.commandMatches([...shortcuts, ...catalog.commands.filter(item => !reserved.has(item.name))], text);
    }
    const [, kind, needle] = category;
    const options = kind === "model" ? catalog.models.map(model => ({
      name: model.name, display: model.name, description: model.provider,
      insertText: "/model " + model.provider + "/" + model.id,
    })) : catalog.skills.map(skill => ({
      ...skill, display: skill.name,
      insertText: i18n("opencode.useSkill", { id: skill.id }) + " ",
    }));
    const q = needle.toLowerCase();
    return options.filter(item => [item.name, item.insertText].some(value => value.toLowerCase().includes(q)));
  } catch {
    return [];
  }
}

async function submitOpenCodeComposer(s, text, images) {
  const slash = /^\/([^\s]+)(?:\s+(.*))?$/s.exec(text.trim());
  if (!slash) return sendOpenCodeReply(s, text, images);
  const sid = s.session_id;
  try {
    const [, name, value = ""] = slash;
    const catalog = await openCodePickerCatalog(s);
    if (name === "model" || name === "skill") {
      const entry = name === "model"
        ? catalog.models.find(model => model.provider + "/" + model.id === value)
        : catalog.skills.find(skill => skill.id === value);
      if (!entry) return setSendNote(sid, i18n("opencode.pickListedOption"), "bad");
      if (name === "model") await runOpenCodePicker(s, text, images, "model", { id: entry.id, provider: entry.provider });
      else {
        const prompt = i18n("opencode.useSkill", { id: entry.id });
        const area = document.querySelector(`.answer textarea[data-id="${CSS.escape(sid)}"]`);
        if (area?.value !== text) return;
        area.value = prompt;
        drafts.set(sid, prompt);
        saveDrafts();
        await sendOpenCodeReply(s, prompt, images);
      }
    } else if (catalog.commands.some(command => command.id === name)) {
      await runOpenCodePicker(s, text, images, "command", { id: name, text: value });
    } else {
      await sendOpenCodeReply(s, text, images);
    }
  } catch (error) {
    setSendNote(sid, i18n("active.notSent", { reason: error.message }), "bad");
  }
}

async function runOpenCodePicker(s, text, images, operation, payload) {
  const sid = s.session_id;
  if (images.length) return setSendNote(sid, i18n("opencode.pickerImages"), "bad");
  if (openCodeReplying.has(sid) || openCodeReplyChecks.has(sid)) return;
  const key = "atlas.opencode.picker." + sid;
  const area = document.querySelector(`.answer textarea[data-id="${CSS.escape(sid)}"]`);
  const run = async confirmed => {
    if (!area?.isConnected || area.value !== text || area.disabled || openCodeReplying.has(sid)) return;
    openCodeReplying.add(sid);
    setSendNote(sid, i18n("active.sending"), "");
    try {
      await withOpenCodeReplyLock(sid, async () => {
        if (pendingOpenCodeReply(sid)) {
          setSendNote(sid, i18n("opencode.retryOriginal"), "bad");
          return;
        }
        const pending = window.localStorage.getItem(key);
        if (pending && pending !== confirmed) {
          setSendNote(sid, "", "");
          const retry = i18n("opencode.runPickerAgain");
          modal(retry, i18n("opencode.pickerUncertain"), "", retry, async () => {
            closeAfterHandOff();
            await run(pending);
          });
          return;
        }
        window.localStorage.setItem(key, crypto.randomUUID());
        try {
          await openCodeRequest(s, operation, payload);
          window.localStorage.removeItem(key);
          clearOpenCodeReplyDraft(sid, { text });
          setSendNote(sid, "", "");
        } catch (error) {
          if (error.status >= 400 && error.status < 500 && error.state !== "live_picker_uncertain") {
            window.localStorage.removeItem(key);
          }
          throw error;
        }
      });
    } catch (error) {
      setSendNote(sid, i18n("active.notSent", { reason: error.message }), "bad");
    } finally {
      openCodeReplying.delete(sid);
      void loadActive();
    }
  };
  await run();
}

