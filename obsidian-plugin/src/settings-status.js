import { Notice, Setting } from "obsidian";
import * as childProcess from "child_process";
import { agentKinds, getAgent } from "./agent-registry";
import * as path from "path";
import { recoveryButton } from "./settings-recovery";
import { shortPath, definition, disclosure, focusLink, group, pluginText } from "./settings-fields";

const MIN_MACOS = 12;

function installClt() {
  childProcess.spawn("/usr/bin/xcode-select", ["--install"], { detached: true, stdio: "ignore" }).unref();
}

function restartCatalog(plugin) {
  return plugin.restartingCatalog ??= (async () => {
    try {
      await plugin.startingServer;
      if (plugin.serverProcess) {
        const error = await plugin.stopServer();
        if (error) throw error;
      }
      return await plugin.ensureServer();
    } catch (error) {
      new Notice(plugin.t("setup.restartFailed", { error: error?.message ?? String(error) }));
      return false;
    } finally {
      plugin.restartingCatalog = null;
    }
  })();
}

async function rescanCatalog(plugin, kind) {
  new Notice(plugin.t("setup.reindexStarted"));
  const res = await plugin.atlasRequest("POST", "/api/reindex", kind ? { agent: kind } : {}, 30 * 60 * 1000);
  new Notice(plugin.t(res.status === 200 ? "setup.reindexDone" : "setup.reindexFailed"));
}

async function catalogHealth(plugin) {
  // A previous build can still answer /health when startup replaces it mid-probe.
  const starting = plugin.startingServer;
  await starting?.catch(() => {});
  const health = await plugin.healthInfo().catch(() => null);
  if (plugin.startingServer && plugin.startingServer !== starting) return catalogHealth(plugin);
  return health;
}

async function indexStatus(plugin, timeout) {
  const result = await plugin.atlasRequest("GET", "/api/index-status", null, timeout);
  return result.status === 200 ? result.data : null;
}

const hasCount = info => Number.isSafeInteger(info?.sessions) && info.sessions >= 0;

// The server words this note in the page language, e.g. source files it has no decoder for.
const sourcesNote = info => (typeof info?.sources_note?.message === "string" ? info.sources_note.message : "");

function catalogDetail(tab, info) {
  const detail = indexDetail(tab, info);
  const note = sourcesNote(info);
  return note ? detail + " " + note : detail;
}

function indexDetail(tab, info) {
  const { plugin } = tab;
  if (info?.indexing) return plugin.t("setup.indexing");
  if (!hasCount(info)) return plugin.t("setup.indexUnknown");
  if (info.sessions !== 0) return plugin.t("setup.indexed");
  const agent = agentKinds.find(kind => tab.agentStates.get(kind)?.result?.path && plugin.agentEnabled(kind));
  const command = agent && (plugin.agentCommandNames?.[agent] ?? plugin.t("agent.newSession", { agent: getAgent(agent).label }));
  return [plugin.t("setup.indexEmpty"), command && plugin.t("setup.newSession", { command })].filter(Boolean).join(" ");
}

function reportEnvironmentError(error) {
  console.error("AI Session Atlas: environment checks failed", error);
}

function renderStatus(tab, container, inspect, readIndex, disconnect, availability, registerRestart) {
  const { plugin } = tab;
  const t = (key, vars) => plugin.t(key, vars);
  const view = container.ownerDocument.defaultView;
  const box = container.createDiv({ cls: "session-atlas-status" });
  const catalog = new Setting(box).setName(t("setup.index") + " ").setDesc(t("setup.checking"));
  const count = catalog.nameEl.createSpan({ cls: "session-atlas-count" });
  let open, rescan;
  catalog.addButton(button => {
    open = button.setButtonText(t("setup.open")).setDisabled(true).onClick(async () => {
      await plugin.openAtlas();
      tab.app.setting?.close();
    });
  });
  catalog.addButton(button => {
    rescan = button.setButtonText(t("setup.reindex")).setDisabled(true);
  });
  const checks = box.createDiv();
  const cycle = tab.openCycle;
  cycle.openCatalog = open.buttonEl;
  let connected;
  let timer;
  let index;
  let renderId = 0;
  let misses = 0;
  const retrying = () => misses > 0 && misses < 3;
  const updateIndex = info => {
    index = info;
    const known = hasCount(info);
    misses = known || info?.indexing ? 0 : misses + 1;
    catalog.setDesc(retrying() ? t("setup.checking") : catalogDetail(tab, info));
    if (!retrying()) count.setText(known ? info.sessions.toLocaleString(plugin.lang()) : "");
    rescan.setDisabled(!known || !!info.indexing || !!plugin.restartingCatalog);
    availability(connected, !!info?.indexing, info);
  };
  const pollIndex = id => {
    const delay = misses ? (retrying() ? 2500 : 15000) : (index?.indexing ? 1500 : 30000);
    timer = view.setTimeout(async () => {
      if (id !== renderId || !box.isConnected) return;
      const info = await readIndex();
      if (id !== renderId || !box.isConnected) return;
      if (!info) {
        rescan.setDisabled(true);
        const current = await catalogHealth(plugin);
        if (id !== renderId || !box.isConnected) return;
        if (current?.app !== "session-atlas") {
          offline(id);
          return;
        }
        connected = current;
      }
      updateIndex(info);
      pollIndex(id);
    }, delay);
  };
  let problem, log;
  const showProblem = () => {
    const reason = (plugin.serverProblemShort || plugin.serverProblem || "").trim().split("\n", 1)[0];
    count.setText("");
    disconnect();
    // Only the reason changes between polls. Keep the keyboard target mounted.
    if (!problem?.isConnected) {
      const message = t("setup.serverDown");
      catalog.setDesc(message);
      focusLink(catalog.descEl, message, t("setup.goDiagnostics"), () => cycle.restartButton);
      problem = catalog.descEl.createSpan();
      log = catalog.descEl.createDiv({ cls: "session-atlas-selectable" });
    }
    problem.setText(reason ? " · " + reason : "");
    log.setText(reason ? path.join(plugin.dataDir(), "server.log") : "");
  };
  const pollHealth = id => {
    timer = view.setTimeout(async () => {
      if (id !== renderId || !box.isConnected) return;
      const health = await catalogHealth(plugin);
      if (id !== renderId || !box.isConnected) return;
      if (health?.app === "session-atlas") await refresh(health).catch(reportEnvironmentError);
      else { showProblem(); pollHealth(id); }
    }, 2500);
  };
  function offline(id) {
    misses = 0;
    open.setDisabled(true);
    rescan.setDisabled(true);
    showProblem();
    availability(null, false);
    pollHealth(id);
  }
  registerRestart(() => {
    ++renderId;
    count.setText("");
    view.clearTimeout(timer);
    open.setDisabled(true);
    rescan.setDisabled(true);
    catalog.setDesc(t("setup.checking"));
  });
  rescan.onClick(async () => {
    view.clearTimeout(timer);
    const id = ++renderId;
    if (index) updateIndex({ ...index, indexing: true });
    rescan.setDisabled(true);
    await rescanCatalog(plugin);
    if (id === renderId && box.isConnected) await refresh();
  });

  async function refresh(health) {
    const id = ++renderId;
    await plugin.restartingCatalog;
    if (id !== renderId || !box.isConnected) return;
    const { macos, python, clt, up, current } = await inspect(health);
    if (id !== renderId || !box.isConnected) return;
    connected = current;
    open.setDisabled(!up);
    const info = up ? await readIndex() : null;
    if (id !== renderId || !box.isConnected) return;
    checks.empty();
    const row = (name, detail) => new Setting(checks).setName(name).setDesc(detail);
    if (agentKinds.every(kind => {
      const result = tab.agentStates.get(kind)?.result;
      return result && !result.path && !result.error;
    })) row(t("agentSettings.noAgents", { agents: agentKinds.map(kind => getAgent(kind).label).join(", ") }));
    if (up) {
      updateIndex(info);
      pollIndex(id);
    } else offline(id);
    if (macos && Number(macos.split(".")[0]) < MIN_MACOS) {
      row(t("setup.macos"), t("setup.macosOld", { version: macos, min: MIN_MACOS }));
    }
    if (!python) {
      const missing = row(t("setup.python"), t(clt ? "setup.pythonUnfit" : "setup.pythonMissing"));
      if (!clt) missing.addButton(button => button.setButtonText(t("setup.installClt")).onClick(installClt));
    }
  }

  refresh().catch(reportEnvironmentError);
  return () => { registerRestart(null); renderId += 1; view.clearTimeout(timer); };
}

function statusDefinitions(tab) {
  const { plugin } = tab;
  const t = (key, vars) => plugin.t(key, vars);
  let onAvailability, onRestart;
  const disconnect = () => { for (const update of indexListeners) update(null); };
  let pending;
  const inspect = health => {
    pending ||= Promise.all([
      plugin.macosVersion(), plugin.findPython(), plugin.commandLineToolsInstalled(), health ?? catalogHealth(plugin),
    ]).then(([macos, python, clt, current]) => ({
      macos, python, clt, current, up: current?.app === "session-atlas",
    })).finally(() => { pending = null; });
    return pending;
  };
  const indexListeners = new Set();
  let pendingIndex;
  const readIndex = () => {
    // Unlike /health this read can wait for SQLite's 30 s writer lock during startup.
    pendingIndex ||= indexStatus(plugin, 35000).catch(() => null).then(info => {
      for (const update of indexListeners) update(info);
      return info;
    }).finally(() => { pendingIndex = null; });
    return pendingIndex;
  };
  const watchIndex = update => {
    indexListeners.add(update);
    void inspect().then(({ up }) => {
      if (!indexListeners.has(update)) return;
      if (up) return readIndex();
      update(null);
    }).catch(error => console.error("AI Session Atlas: index status check failed", error));
    return () => indexListeners.delete(update);
  };

  const status = {
    ...definition(tab, "setup.index", null, setting => {
      setting.settingEl.empty();
      setting.settingEl.addClass("session-atlas-status-section");
      return renderStatus(tab, setting.settingEl, inspect, readIndex, disconnect,
        (...args) => onAvailability?.(...args), action => { onRestart = action; });
    }),
    aliases: [...agentKinds.map(kind => getAgent(kind).label), ...["setup.open", "setup.reindex"].map(key => t(key))],
  };

  const diagnostics = group(tab, "adv.diagnostics", [
    definition(tab, "setup.macos", null, setting => {
      let active = true;
      setting.setDesc(t("setup.checking"));
      // Setting.then calls its callback with itself. Returning setDesc() would trap Promise resolution.
      void inspect().then(({ macos }) => {
        if (active) setting.setDesc(macos || t("setup.unknown"));
      }).catch(reportEnvironmentError);
      return () => { active = false; };
    }),
    pluginText(tab, "pythonPath", "adv.python", {
      normalize: value => value.trim(), reset: "settings.reset",
      decorate(setting, text, feedback) {
        setting.settingEl.addClass("session-atlas-path");
        let active = true, observer;
        void inspect().then(({ python, clt }) => {
          if (!active) return;
          const configured = plugin.settings.pythonPath;
          text.setPlaceholder(shortPath(python?.path) || t("settings.automatic"));
          const matching = configured && configured === python?.path;
          const detail = matching ? t("adv.python.detected", { version: python.version })
            : python ? python.path + " · " + python.version
            : clt ? t("setup.pythonRejected", { tried: (plugin.pythonRejected || []).join("; ") || "—" }) : t("setup.pythonMissing");
          setting.setDesc([t("adv.python.desc"), configured && python && !matching &&
            t("adv.python.fallback", { path: configured, fallback: python.path }), detail].filter(Boolean).join(" "));
          if (matching) {
            const details = disclosure(setting.descEl, t("agentSettings.details"));
            details.createDiv({ text: configured });
            const input = text.inputEl;
            const update = () => { details.hidden = text.getValue() === configured && input.clientWidth > 0 &&
              input.scrollWidth <= input.clientWidth; };
            update();
            input.addEventListener("input", update);
            const Observer = input.ownerDocument.defaultView.ResizeObserver;
            if (Observer) {
              observer = new Observer(update);
              observer.observe(input);
            }
          }
          setting.descEl.appendChild(feedback);
          if (!python && !clt) setting.addButton(b => b.setButtonText(t("setup.installClt")).onClick(installClt));
        }).catch(reportEnvironmentError);
        return () => { active = false; observer?.disconnect(); };
      },
    }, async () => { await plugin.writeMailArgs?.(); void tab.refresh(); }),
    definition(tab, "setup.address", null, setting => {
      setting.settingEl.addClass("session-atlas-recovery");
      setting.addButton(button => {
        onAvailability = recoveryButton(tab, setting, button, indexStatus, async () => {
          onRestart?.();
          await restartCatalog(plugin);
          await tab.refresh();
        });
      });
      return () => { onAvailability = null; };
    }),
  ]);
  return { status, diagnostics, watchIndex };
}

export { restartCatalog, rescanCatalog, statusDefinitions };
