// Search tab: the list, the filters on the left and event handlers.
// Classic script: shares one global scope with the other page files.
// --- list --------------------------------------------------------------------

// Search runs on every key press: answers arrive out of order, and the answer to "13" could land
// over the answer to "1359". Only the answer to the last sent query is drawn.
registerView("search", { tab: "#view-search", panel: "#app", refresh: () => loadList() });

let listSeq = 0;
let listAbort = null;

async function loadList(keepScroll) {
  writeHash();
  const seq = ++listSeq;
  if (listAbort) listAbort.abort();
  listAbort = new AbortController();
  const box = $("#list");
  box.setAttribute("aria-busy", "true");
  // Background refreshes keep the list as is; only a new request for the user dims it.
  if (!keepScroll) box.classList.add("loading");
  $("#order-box").classList.toggle("hidden", !state.q);
  let data;
  try { data = await api("/api/sessions?" + query(), null, listAbort.signal); }
  catch (e) {
    if (seq !== listSeq || e.name === "AbortError") return;
    box.removeAttribute("aria-busy"); box.classList.remove("loading");
    box.replaceChildren(el("p", "empty", i18n("common.error", { msg: e.message })));
    return;
  }
  if (seq !== listSeq) return;
  setCatalogAvailability(data);
  // Snapshot only after the response: the user may have scrolled while it was in flight.
  const scrollTop = keepScroll ? box.scrollTop : 0;
  const top = box.getBoundingClientRect().top;
  const anchor = keepScroll && Array.from(box.querySelectorAll(".row"))
    .find(row => row.getBoundingClientRect().bottom > top);
  const anchorOffset = anchor ? anchor.getBoundingClientRect().top - top : 0;
  box.removeAttribute("aria-busy"); box.classList.remove("loading");
  box.dataset.q = state.q;

  renderPlan(data.plan, data.error);
  const shownNote = data.shown < data.count
    ? i18n("search.shownOf", { shown: data.shown, count: data.count })
    : i18nN("search.sessions", data.count);
  renderChips(shownNote);
  $("#stat").textContent = data.indexing ? i18n("search.indexing")
    : i18n("search.indexedAt", { when: ago(data.indexed_through) });
  // A long pass runs in the background: redraw the list when it ends, unless you are typing.
  if (data.indexing) window.setTimeout(() => { if (seq === listSeq) loadList(true); }, 2500);
  const lead = [];
  if (data.elsewhere) {
    const note = el("div", "elsewhere", i18nN("search.elsewhere", data.elsewhere));
    const wide = el("button", null, i18n("search.searchEverywhere"));
    wide.addEventListener("click", () => {
      state.scope = "all"; $("#scope").checked = true; loadList();
    });
    note.appendChild(wide);
    lead.push(note);
  }
  if (!data.count) {
    if (data.error) { box.replaceChildren(el("p", "empty", data.error)); return; }
    const filtered = state.q || state.domains.size || state.project || state.topic || state.since
      || agentFiltered("search");
    box.replaceChildren(...lead, el("p", "empty", filtered
      ? i18n("search.nothingFiltered")
      : i18n("search.nothing")));
    return;
  }

  const frag = document.createDocumentFragment();
  lead.forEach(n => frag.appendChild(n));
  for (const s of data.results) {
    const row = el("div", "row");
    row.tabIndex = 0;
    row.dataset.id = s.session_id;
    row.setAttribute("aria-selected", String(s.session_id === state.current));
    const head = s.title_segments ? segmented("div", "t", s.title_segments)
      : el("div", "t", s.title || s.session_id);
    head.appendChild(el("span", "when", "  · " + ago(s.last_activity_at)));
    row.appendChild(head);

    if (s.matches && s.matches.length && s.matches[0].segments.length) {
      const m = s.matches[0];
      const f = segmented("div", "frag", m.segments);
      f.prepend(el("span", "field", FIELD_NAMES[m.field] || m.field));
      row.appendChild(f);
      const summary = hitSummary(s.hit_fields);
      if (summary) row.appendChild(el("div", "hits", i18n("search.hits", { list: summary })));
    } else if (s.card_line) {
      row.appendChild(el("div", "frag", s.card_line));
    } else if (s.last_prompt) {
      row.appendChild(el("div", "frag", s.last_prompt));
    }

    const meta = el("div", "meta");
    meta.appendChild(agentBadge(s));
    if (s.converted_from) meta.appendChild(convertedBadge(s));
    const projects = s.projects || [];
    if (projects.length) {
      meta.appendChild(el("span", "pill acc", projects[0]
        + (projects.length > 1 ? ` +${projects.length - 1}` : "")));
    }
    // The misc topic value (in either language) comes from the data, not interface text.
    if (s.topic && !/^(разное|misc)$/.test(s.topic)) meta.appendChild(el("span", "pill acc", s.topic));
    (s.domains || []).forEach(d => meta.appendChild(el("span", "pill", d)));
    if (s.sensitivity === "sensitive")
      meta.appendChild(el("span", "pill warn", i18n("search.sensitive")));
    // A ticket matching the query comes first and highlighted: otherwise "1359" shows ABC-1082 and ABC-13.
    const wanted = (data.plan || []).filter(t => !t.negate).map(t => t.text.toLowerCase());
    const isHit = t => wanted.some(w => t.toLowerCase().includes(w));
    const tickets = [...(s.tickets || [])].sort((a, b) => isHit(b) - isHit(a));
    tickets.slice(0, 3).forEach(t => meta.appendChild(el("span", isHit(t) ? "pill acc" : "pill", t)));
    meta.appendChild(el("span", null, i18nN("search.turns", s.human_turns)));
    if (s.cost_usd != null) meta.appendChild(el("span", null, "$" + s.cost_usd.toFixed(2)));
    row.appendChild(meta);

    row.addEventListener("click", () => openCard(s.session_id));
    row.addEventListener("keydown", e => { if (e.key === "Enter") openCard(s.session_id); });
    frag.appendChild(row);
  }
  box.replaceChildren(frag);
  const restored = anchor && Array.from(box.querySelectorAll(".row"))
    .find(row => row.dataset.id === anchor.dataset.id);
  // A new result or a changed badge can change row heights above the card being read.
  if (restored) box.scrollTop += restored.getBoundingClientRect().top - box.getBoundingClientRect().top - anchorOffset;
  else box.scrollTop = scrollTop;
}


// --- filters -----------------------------------------------------------------

function fitsDomains(owned) {
  if (!state.domains.size) return true;
  return (owned || []).some(d => state.domains.has(d));
}

function refillSelect(sel, values, map, stateKey, label) {
  const keep = state[stateKey];
  const allowed = values.filter(v => fitsDomains(map[v]));
  sel.replaceChildren(new Option(i18n("search.all"), ""));
  allowed.forEach(v => sel.appendChild(new Option(v, v)));
  if (keep && allowed.includes(keep)) {
    sel.value = keep;
  } else if (keep) {
    // The selection must not change silently: say what was cleared and why.
    lastResetNote = i18n("search.filterReset", { label, value: keep });
    state[stateKey] = "";
    sel.value = "";
  }
}

function refillDependentFilters() {
  lastResetNote = "";
  refillSelect($("#project"), facets.projects, facets.project_domains, "project", i18n("search.project"));
  refillSelect($("#topic"), facets.topics, facets.topic_domains, "topic", i18n("search.topic"));
}

function bindFilters(data) {
  facets = data;
  setCatalogAvailability(data);
  const box = $("#domains");
  box.replaceChildren();
  data.domains.forEach(d => {
    const l = el("label");
    const c = document.createElement("input");
    c.type = "checkbox"; c.value = d; c.checked = state.domains.has(d);
    c.addEventListener("change", () => {
      c.checked ? state.domains.add(d) : state.domains.delete(d);
      refillDependentFilters();
      loadList();
    });
    l.append(c, document.createTextNode(d));
    box.appendChild(l);
  });
  box.previousElementSibling.classList.toggle("hidden", !data.domains.length);
  refillDependentFilters();
  bindAutoClassify(data.auto_classify);
  // AI features off: hide the model buttons, the server rejects them anyway.
  const llm = data.llm_enabled === true;
  const ready = llm && data.ai_ready?.classify === true;
  $("#classify").hidden = !ready;
  $("#auto-classify-label").hidden = !ready;
  $("#ai-setup").hidden = !llm || ready;
  const btn = $("#classify");
  if (data.classify_job) {
    setClassifyRunning(data.unclassified);
    watchClassify(data.classify_job);
  } else if (!classifyJobId) {
    btn.textContent = data.unclassified
      ? i18n("search.classifyN", { n: data.unclassified })
      : i18n("search.classifyUpToDate");
    btn.disabled = !data.unclassified;
  }
}

let classifyJobId = null;

// Auto-classification: the server labels new sessions once an hour. Off by default.
function bindAutoClassify(auto) {
  const box = $("#auto-classify");
  if (!auto) return;
  box.checked = !!auto.enabled;
  const when = iso => (iso ? fmtDateTime(iso) : i18n("search.autoNever"));
  $("#auto-classify-label").title = auto.enabled
    ? i18n("search.autoOnTitle", { max: auto.max_per_run, last: when(auto.last_run),
                                   next: when(auto.next_run), agent: auto.agent })
    : i18n("search.autoOffTitle", { interval: auto.interval_minutes, max: auto.max_per_run, agent: auto.agent });
  const paused = $("#auto-classify-paused");      // the agent changed since it was turned on: says why
  paused.textContent = auto.paused || "";
  paused.hidden = !auto.paused;
}

// No agent to run the AI features: the plugin's settings say what to install and check again.
function openAiSetup() {
  if (!tellHost("open-ai-settings", {})) modal(i18n("ai.setupButton"), i18n("ai.setupHint") + " " + i18n("ai.setupOutside"), "");
}
$("#ai-setup-open").addEventListener("click", openAiSetup);
// Back from the settings or a terminal: an agent may have been installed meanwhile.
window.addEventListener("focus", () => {
  if (!$("#ai-setup").hidden) api("/api/facets").then(bindFilters).catch(() => {});
});

$("#auto-classify").addEventListener("change", async e => {
  const want = e.target.checked;
  try {
    bindAutoClassify(await api("/api/auto-classify", { enabled: want }));
  } catch (err) {
    e.target.checked = !want;
    modal(i18n("search.autoClassify"), i18n("common.saveFailed", { msg: err.message }), "");
  }
});

function setClassifyRunning(left) {
  const btn = $("#classify");
  btn.disabled = true;
  btn.textContent = left ? i18n("search.classifyingLeft", { n: left }) : i18n("search.classifying");
}

// The job runs on the server, so the dialog closes at once and the job is tracked in the background.
async function watchClassify(jobId) {
  if (classifyJobId === jobId) return;
  classifyJobId = jobId;
  for (let i = 0; i < 400; i++) {
    let job;
    try { job = await api("/api/job/" + jobId); }
    catch { break; }
    if (job.state === "done" || job.state === "failed" || job.state === "cancelled") {
      classifyJobId = null;
      const facets = await api("/api/facets");
      bindFilters(facets);
      await loadList();
      const btn = $("#classify");
      if (job.state === "failed") {
        btn.textContent = i18n("search.classifyFailedBtn");
        modal(i18n("search.classifyFailed"), job.error || "", "");
      }
      return;
    }
    // The remaining count comes from the facets: pending honestly drops after each batch.
    try { setClassifyRunning((await api("/api/facets")).unclassified); } catch { /* keep the last count */ }
    await new Promise(r => window.setTimeout(r, 5000));
  }
  classifyJobId = null;
}

// --- events ------------------------------------------------------------------

let timer;
// Narrow pane: the filters other than search fold behind a button (atlas.css, max-width 900px).
$("#filters-toggle").addEventListener("click", () => {
  const open = $("#filters").classList.toggle("open");
  $("#filters-toggle").setAttribute("aria-expanded", String(open));
});

// Live search: typing waits for a short pause, an emptied box or Enter applies at once.
const TYPE_PAUSE_MS = 250;
function applyQuery(value, now) {
  const q = value.trim();
  window.clearTimeout(timer);
  if (q === state.q && !now) return;
  state.q = q;
  // The chips and the query hint describe the request being made, not the last answer.
  renderChips("…");
  renderPlan(null);
  $("#order-box").classList.toggle("hidden", !state.q);
  if (now || !q) loadList();
  else timer = window.setTimeout(loadList, TYPE_PAUSE_MS);
}
$("#q").addEventListener("input", e => applyQuery(e.target.value, false));
$("#q").addEventListener("keydown", e => {
  if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); applyQuery(e.target.value, true); }
});
$("#project").addEventListener("change", e => { state.project = e.target.value; loadList(); });
$("#topic").addEventListener("change", e => { state.topic = e.target.value; loadList(); });
$("#since").addEventListener("change", e => { state.since = e.target.value; loadList(); });
$("#automation").addEventListener("change", e => {
  state.automation = e.target.checked; loadList();
});
$("#order").addEventListener("change", e => { state.order = e.target.value; loadList(); });
$("#scope").addEventListener("change", e => {
  state.scope = e.target.checked ? "all" : "prompts"; loadList();
});
$("#m-close").addEventListener("click", () => $("#modal").close());
$("#help-btn").addEventListener("click", () => {
  buildHelp();
  $("#help").showModal();
  // Otherwise focus moves to the scrolling body and it gets an outline.
  $("#help-close").focus();
});
$("#help-close").addEventListener("click", () => $("#help").close());
$("#rename-cancel").addEventListener("click", () => $("#rename").close());

window.addEventListener("resize", () => closeResumeWith());

// A click outside closes the menu. One listener for the whole app: the card redraws
// often, and adding a listener on every open leaks.
document.addEventListener("click", e => {
  const menu = document.getElementById("menu");
  if (menu) menu.classList.add("hidden");
  closeResumeWith();
  closeFilters();                 // the Active dropdown filters close on the same outside click
  selectCardByClick(e);           // a click on an Active card selects it for the keyboard
});

document.addEventListener("keydown", e => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault(); $("#q").focus(); $("#q").select();
  } else if (e.key === "Escape" && document.activeElement === $("#q") && $("#q").value) {
    e.preventDefault();
    $("#q").value = ""; applyQuery("", true);
  }
});

$("#reindex").addEventListener("click", async e => {
  e.target.disabled = true; e.target.textContent = i18n("search.reindexing");
  try {
    await api("/api/reindex", {});
    bindFilters(await api("/api/facets"));
    await loadList();
  } finally { e.target.disabled = false; e.target.textContent = i18n("search.reindex"); }
});

$("#classify").addEventListener("click", async () => {
  let prev;
  try { prev = await api("/api/classify/preview", {}); }
  catch (e) { modal(i18n("common.errorTitle"), e.message, ""); return; }
  if (!prev.pending) { modal(i18n("search.classifyTitle"), i18n("search.nothingToClassify"), ""); return; }
  modal(i18n("search.classifySessions"),
    i18nN("search.classifyNote", prev.pending,
          { chars: prev.estimated_chars, note: prev.note,
            model: egressTarget(prev) }),
    prev.samples.join("\n\n— — —\n\n"),
    i18n("search.confirmRun"), async () => {
      $("#m-ok").disabled = true;
      try {
        const job = await api("/api/classify", { confirmed:true, backend:prev.backend });
        $("#modal").close();                  // the work runs on the server, no need to wait for it
        setClassifyRunning(prev.pending);
        watchClassify(job.job_id);
      } catch (e) {
        $("#m-note").textContent = i18n("common.error", { msg: e.message }); $("#m-ok").disabled = false;
      }
    });
});
