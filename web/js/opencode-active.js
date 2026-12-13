// OpenCode's dialogs and reply queue are bound to native request and message IDs.
/* exported openCodeDialog, stopOpenCode, openCodeRequest, redrawOpenCode, pruneOpenCodeStops,
   openCodeActions, openCodeStopping, openCodeForms, openCodeReplying, openCodeReplyChecks, openCodeRestoredReplies -- used by Active */
const openCodePermissionDecisions = ["once", "reject"];
const openCodeStopping = new Set();
const openCodeStopTimers = new Map();
const openCodeActions = new Set();
const openCodeForms = new Map();
const openCodeReplying = new Set();
const openCodeReplyChecks = new Set();
const openCodeRestoredReplies = new Map();

function openCodeAnswerValid(fields, answer) {
  if (!Array.isArray(fields) || Object.keys(answer).some(key => !fields.some(f => f.key === key))) return false;
  return fields.every(field => {
    if (!Object.hasOwn(answer, field.key)) return !field.required;
    const value = answer[field.key];
    const allowed = value => field.options.some(option => option.value === value);
    if (field.type === "string") return typeof value === "string" && (!field.required || !!value.trim())
      && (!field.options.length || field.custom || allowed(value));
    return Array.isArray(value) && (!field.required || value.length > 0)
      && (field.minItems == null || value.length >= field.minItems)
      && (field.maxItems == null || value.length <= field.maxItems)
      && value.every(option => typeof option === "string" && !!option.trim() && (field.custom || allowed(option)));
  });
}

function openCodeRequest(s, operation, body = {}, signal) {
  if (!currentLiveControl(s)) return Promise.reject(new Error(i18n("active.staleHint")));
  const generation = AtlasLogic.serviceState(s).generation;
  return api("/api/active/" + operation, { ...body, kind: s.agent, session_id: s.session_id, generation }, signal);
}

function redrawOpenCode() {
  lastSignature = "";
  renderActive(null, true);
}

async function answerOpenCode(s, item, operation, value = {}) {
  const sid = s.session_id;
  if (openCodeActions.has(sid)) return;
  openCodeActions.add(sid);
  dialogNotes.set(sid, { note: i18n("active.sending") });
  redrawOpenCode();
  try {
    await openCodeRequest(s, operation, { item_id: item.id, ...value });
    dialogNotes.set(sid, { note: i18n("active.answerSent"), cls: "ok", settled: item.id });
    openCodeForms.delete(item.id);
  } catch (error) {
    dialogNotes.set(sid, { note: error.message, cls: "bad",
      settled: error.state === "live_stale" && error.reason !== "generation_changed" ? item.id : null });
  } finally {
    openCodeActions.delete(sid);
    redrawOpenCode();
    void loadActive();
  }
}

function openCodeDialogButton(label, cls, disabled, click) {
  const button = el("button", cls, i18n(label));
  button.type = "button";
  button.disabled = disabled;
  button.addEventListener("click", click);
  return button;
}

function openCodeDialog(s, pid, full, box) {
  const sid = s.session_id;
  const item = AtlasLogic.serviceState(s).dialog;
  const note = dialogNotes.get(sid);
  if (!pid || !item) {
    box.append(el("div", "q", i18n(pid ? "active.dialogTabOnly" : "opencode.answerInTab")));
    return box;
  }
  const busy = openCodeActions.has(sid) || openCodeStopping.has(sid) || note?.settled === item.id;
  const controls = el("div", "opts");
  const status = el("div", "note", note?.note);
  status.setAttribute("role", "status");
  if (note?.cls) status.classList.add(note.cls);
  if (item.kind === "permission") {
    box.append(el("div", "t oc-permission-title", i18n("active.permission", { title: item.action })));
    if (item.resources.length) {
      const details = el("pre", "det" + (full ? "" : " short"), item.resources.join("\n"));
      box.appendChild(details);
    }
    openCodePermissionDecisions.forEach(decision => controls.append(openCodeDialogButton(
      "opencode.permission." + decision, decision === "once" ? "primary" : null, busy,
      () => answerOpenCode(s, item, "permission", { decision }))));
    box.append(controls, status);
    return box;
  }

  box.append(el("div", "t", item.title || i18n("opencode.question")));
  if (item.fields) {
    const form = el("div", "oc-form");
    form.dataset.formId = item.id;
    form.dataset.sessionId = sid;
    const draft = openCodeForms.get(item.id)?.fields || new Map();
    openCodeForms.set(item.id, { sid, fields: draft });
    item.fields.forEach(field => form.append(openCodeField(field, draft, busy)));
    box.append(form);
    controls.append(openCodeDialogButton("opencode.submitAnswer", "primary", busy, () => {
      const answer = openCodeFormAnswer(item.fields, draft);
      if (!openCodeAnswerValid(item.fields, answer)) {
        status.textContent = i18n("opencode.invalidAnswer");
        status.classList.add("bad");
        return;
      }
      void answerOpenCode(s, item, "form", { answer });
    }));
  } else box.append(el("div", "q", i18n("active.dialogTabOnly")));
  controls.append(openCodeDialogButton("opencode.dismiss", null, busy, () => answerOpenCode(s, item, "dismiss")));
  box.append(controls, status);
  return box;
}

function openCodeFormAnswer(fields, draft) {
  const answer = Object.create(null);
  for (const field of fields) {
    const state = draft.get(field.key);
    if (!state) continue;
    const custom = state.custom.trim();
    const chosen = [...state.selected];
    if (field.type === "multiselect") {
      for (const entry of state.customValues) {
        const value = entry.value.trim();
        if (value && !chosen.includes(value)) chosen.push(value);
      }
      if (chosen.length) answer[field.key] = chosen;
    } else if (custom || chosen.length) answer[field.key] = custom || chosen[0];
  }
  return answer;
}

function openCodeField(field, draft, busy) {
  const multiple = field.type === "multiselect";
  const state = draft.get(field.key) || { selected: new Set(), custom: "", customValues: [{ value: "" }] };
  draft.set(field.key, state);
  const box = el("fieldset");
  box.disabled = busy;
  box.append(el("legend", null, field.title + (field.required ? " *" : "")));
  if (field.description) box.append(el("div", "q", field.description));
  const name = crypto.randomUUID();
  const custom = el("input", "oc-custom");
  custom.type = "text";
  custom.placeholder = i18n("opencode.customAnswer");
  custom.setAttribute("aria-label", field.title + " · " + custom.placeholder);
  custom.value = state.custom;
  custom.addEventListener("input", () => {
    state.custom = custom.value;
    if (!multiple && custom.value) {
      state.selected.clear();
      for (const input of box.querySelectorAll("input[type=radio]")) input.checked = false;
    }
  });
  for (const option of field.options) {
    const label = el("label", "oc-choice");
    label.title = option.description || option.label;
    const input = el("input");
    input.type = multiple ? "checkbox" : "radio";
    input.name = name;
    input.checked = state.selected.has(option.value);
    input.addEventListener("change", () => {
      if (!multiple) {
        state.selected.clear();
        state.custom = custom.value = "";
      }
      if (input.checked) state.selected.add(option.value);
      else state.selected.delete(option.value);
    });
    label.append(input, option.label);
    box.append(label);
  }
  if (multiple && field.custom) box.append(openCodeCustomValues(field, state.customValues, busy));
  else if (!multiple && (field.custom || !field.options.length)) box.append(custom);
  return box;
}

function openCodeCustomValues(field, entries, busy) {
  const box = el("div");
  const add = openCodeDialogButton("opencode.addAnswer", null, busy, () => {
    const entry = { value: "" };
    entries.push(entry);
    addRow(entry).focus();
  });
  function addRow(entry) {
    const row = el("div", "oc-custom-row");
    const input = el("input", "oc-custom");
    input.type = "text";
    input.placeholder = i18n("opencode.customAnswer");
    input.setAttribute("aria-label", field.title + " · " + input.placeholder);
    input.value = entry.value;
    input.addEventListener("input", () => { entry.value = input.value; });
    const remove = openCodeDialogButton("opencode.removeAnswer", null, busy, () => {
      entries.splice(entries.indexOf(entry), 1);
      row.remove();
      add.focus();
    });
    row.append(input, remove);
    box.insertBefore(row, add);
    return input;
  }
  box.append(add);
  entries.forEach(addRow);
  return box;
}

function pruneOpenCodeStops(running) {
  if (!Array.isArray(running)) return;
  for (const sid of openCodeStopping) {
    if (running.includes(sid)) continue;
    openCodeStopping.delete(sid);
    stopNotes.delete(sid);
  }
}

async function stopOpenCode(s) {
  const sid = s.session_id;
  if (openCodeStopping.has(sid)) return;
  window.clearTimeout(openCodeStopTimers.get(sid));
  openCodeStopTimers.delete(sid);
  openCodeStopping.add(sid);
  stopNotes.set(sid, i18n("opencode.stopping"));
  redrawOpenCode();
  try {
    await openCodeRequest(s, "stop");
  } catch (error) {
    openCodeStopping.delete(sid);
    const note = i18n("active.notStopped", { reason: error.message });
    stopNotes.set(sid, note);
    openCodeStopTimers.set(sid, window.setTimeout(() => {
      openCodeStopTimers.delete(sid);
      stopNotes.delete(sid);
      redrawOpenCode();
    }, 5000));
    redrawOpenCode();
  }
  void loadActive();
}
