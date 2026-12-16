// Subscription limits shared by Search, Active and Statistics.
/* exported initHeaderLimits, markLimitsRequested, syncHeaderLimits, updateHeaderLimits -- used by other page scripts */
const LIMITS_POLL_MS = 60000;
const LIMITS_SEPARATOR = " · ";
let headerLimitsData = {};
let limitsTimer = null;
let limitsRequest = null;
let limitsRequestedAt = -Infinity;
let limitsSequence = 0;
let appliedLimitsSequence = 0;

function markLimitsRequested() {
  limitsRequestedAt = Date.now();
  return ++limitsSequence;
}

function headerLimitsIdle() {
  return pageVisible() && state.view !== "active";
}

function syncHeaderLimits() {
  window.clearTimeout(limitsTimer);
  if (!headerLimitsIdle()) {
    limitsRequest?.abort();
    return;
  }
  if (!limitsRequest) {
    const delay = Math.max(0, limitsRequestedAt + LIMITS_POLL_MS - Date.now());
    limitsTimer = window.setTimeout(pollHeaderLimits, delay);
  }
}

async function pollHeaderLimits() {
  if (!headerLimitsIdle()) return;
  const request = new AbortController();
  limitsRequest = request;
  const seq = markLimitsRequested();
  try {
    const data = await api("/api/limits", null, request.signal);
    if (!request.signal.aborted) updateHeaderLimits(data, seq);
  } catch {
    // Keep the last numbers while the server is unavailable.
  } finally {
    limitsRequest = null;
    syncHeaderLimits();
  }
}

function updateHeaderLimits(data, seq) {
  if (seq < appliedLimitsSequence) return;
  appliedLimitsSequence = seq;
  headerLimitsData = data;
  renderHeaderLimits(headerLimitsData);
}

function headerLimitsModel(data, claudeInstalled) {
  const shortLabels = { five_hour: i18n("active.limit.fiveHour"), seven_day: i18n("active.limit.week") };
  const windowLabels = { five_hour: i18n("active.limitsFiveHours"), seven_day: i18n("active.limitsWeek") };
  const clock = { hour: "2-digit", minute: "2-digit" };
  const calendar = { day: "2-digit", month: "2-digit" };
  const knownTime = iso => iso && Number.isFinite(Date.parse(iso));
  const when = iso => {
    const d = new Date(iso);
    return d - Date.now() < 864e5 ? d.toLocaleTimeString(I18N.locale(), clock)
      : d.toLocaleDateString(I18N.locale(), calendar);
  };
  const resetText = iso => knownTime(iso) ? i18n("logic.limits.until", { when: when(iso) }) : "";
  const stamp = iso => {
    const d = new Date(iso);
    const time = d.toLocaleTimeString(I18N.locale(), clock);
    return d.toDateString() === new Date().toDateString() ? time
      : d.toLocaleDateString(I18N.locale(), calendar) + " " + time;
  };
  const pct = w => `${Math.round(w.used_percentage)}%`;
  const full = [];
  const compact = [];
  const hints = [];
  let highest = null;
  const byKind = data.limits_by_agent || { claude: data.limits, codex: data.codex_limits };
  for (const kind of AtlasLogic.AGENTS) {
    const row = AtlasLogic.findAgent(kind);
    const name = row.short;
    const statusline = row.capabilities?.limitsStatusline;
    const raw = byKind[kind];
    const limits = AtlasLogic.limitsText(raw, when);
    if (!limits) {
      if (statusline) {
        full.push({ text: i18n("active.limitsNone"), tone: "none" });
        if (claudeInstalled) hints.push(i18n("active.limitsSetup", {
          snippet: '"statusLine"',
        }));
      }
      continue;
    }
    const tone = limits.tone;
    const lines = [i18n("active.limitsHeading", { agent: name })];
    const windows = raw.windows.map(w => {
      const label = shortLabels[w.key] || w.label;
      const until = resetText(w.resets_at);
      const usage = i18n("active.limitsUsed", { percent: pct(w) });
      lines.push(`${windowLabels[w.key] || w.label} · ${usage}${until}`);
      return w.used_percentage >= 100 ? i18n("active.limitReached", { label, until }) : `${label} ${pct(w)}`;
    }).join(LIMITS_SEPARATOR) + (limits.age ? i18n("active.limitsAge", { age: limits.age }) : "");
    full.push({ text: i18n("active.limitsAgent", { agent: name, limits: windows }), tone });
    const peak = raw.windows.reduce((best, w) => w.used_percentage > best.used_percentage ? w : best);
    const summary = { text: `${name} ${pct(peak)}`, tone };
    compact.push(summary);
    if (!highest || peak.used_percentage > highest.used) {
      highest = { ...summary, used: peak.used_percentage };
    }
    const lastRun = !statusline && raw.source !== "live" && raw.live !== true;
    const source = statusline ? i18n("active.limitsStatusLine") : lastRun ? i18n("active.limitsNativeRun") : "/status";
    const time = knownTime(raw.captured_at) ? stamp(raw.captured_at) : limits.age;
    const warning = lastRun ? i18n("active.limitsRefreshUnavailable")
      : raw.live === false || limits.age ? i18n("active.stale") : "";
    lines.push([source, time, warning].filter(Boolean).join(LIMITS_SEPARATOR));
    hints.push(lines.join("\n"));
  }
  const label = full.map(part => part.text).join(LIMITS_SEPARATOR);
  return { variants: highest ? [full, compact, [highest]] : [full], label, title: hints.join("\n\n") || label };
}

function pickHeaderLimits(widths, available) {
  return widths.findIndex(width => width <= available);
}

function fitHeaderLimits() {
  const slot = $("#header-limits-slot");
  const versions = Array.from($("#header-limits").children);
  const selected = pickHeaderLimits(versions.map(v => v.getBoundingClientRect().width),
    slot.getBoundingClientRect().width);
  versions.forEach((v, i) => v.classList.toggle("shown", i === selected));
}

function renderHeaderLimits(data) {
  const header = $("#header-limits");
  const model = headerLimitsModel(data, window.ATLAS_CLAUDE_INSTALLED === true);
  header.setAttribute("aria-label", model.label);
  header.replaceChildren(...model.variants.map(parts => {
    const version = el("span", "header-limits-version");
    version.setAttribute("aria-hidden", "true");
    parts.forEach(({ text, tone }, i) => {
      if (i) version.append(LIMITS_SEPARATOR);
      version.append(el("span", "limits " + tone, text));
    });
    return version;
  }));
  fitHeaderLimits();
  setTipText(header, model.title);
}

function initHeaderLimits() {
  renderHeaderLimits(headerLimitsData);
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(fitHeaderLimits).observe($("#header-limits-slot"));
  if (typeof MutationObserver !== "undefined") {
    new MutationObserver(() => renderHeaderLimits(headerLimitsData))
      .observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
  }
}
