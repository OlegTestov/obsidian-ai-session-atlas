// Agent terminal tab: xterm.js and a native PTY (pty.js). Obsidian saves the tab's kind, id,
// folder and title. The launcher finds the session to restore in the registry.
import { ItemView, Menu, Notice } from "obsidian";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { themeFromCss, applyTheme, followTextContrast } from "./term-theme";
import { AGENT_VIEW_TYPE, DEFAULT_FONT_SIZE } from "./constants";
import { registry, keepHeldTabs, holdForReclaim } from "./held";
import { selectWithModifier, isCopyKey, copySelection, pasteClipboard, menuItems, copyTarget, writeClipboard } from "./term-copy";
import { pathLinkProvider, pathClicks, localTarget, replyLinks, externalTarget } from "./term-links";
import { resolvePath } from "./open-path";
import { isSession, addCopyNameButton, addCopyNameItem } from "./copy-name";
import { terminalAgent, supportsTerminal } from "./agents";
import { canRestoreTerminal, getAgent, getAgentAdapter } from "./agent-registry";
import { launchBinding, launchPlan, layoutState, preparePty, startPty, warnHeldPrompt } from "./term-launch";

import * as path from "path";
import { interactiveEnv, launchAgentSettings, resolverProblem } from "./agent-resolver";
import { readPtySize } from "./pty";
import { canFit, fitVisible, watchFit, fitMirror, writeOutput, screenForReload } from "./term-replay";

const CLOSE_OSC = 7770;                 // scripts/agent-resume-terminal.zsh: "close;<tab id>"
const CLOSE_WINDOW_MS = 60000;
const BACKGROUND_ICON = "server";      // a Claude Code background job: it runs apart from the tab

/** Keys the terminal sends indistinguishably by default. Shift+Enter works as after
 *  `/terminal-setup` in iTerm2 and VS Code: ESC+Enter, which Claude Code reads as a new line. */
function specialKey(e) {
  if (e.key === "Enter" && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) return "\x1b\r";
  return null;
}
/** "close;<tab id>" from the tab script, for this very tab, while it is starting. */
function isCloseRequest(data, instance, elapsedMs) {
  const [what, id, extra] = String(data).split(";");
  return what === "close" && !!instance && id === instance && extra === undefined
    && elapsedMs >= 0 && elapsedMs < CLOSE_WINDOW_MS;
}

class AgentTerminalView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.state = {};
    this.pty = null;
    this.closed = false;
    this.emulator = null;
    this.mirrorSubscribers = new Set();
    this.escTail = "";
  }

  getViewType() { return AGENT_VIEW_TYPE; }
  getDisplayText() {
    const { title, kind } = this.state;
    return title || (supportsTerminal(kind) ? getAgent(kind).label : "Terminal");
  }

  /** Obsidian updates the tab label. The title above the content is ours to update. */
  refreshTitle() {
    if (this.leaf.updateHeader) this.leaf.updateHeader();
    if (this.titleEl && this.titleEl.setText) this.titleEl.setText(this.getDisplayText());
    if (!this.copyName && isSession(this)) this.copyName = addCopyNameButton(this);
  }

  /** A title from the program (Claude Code sends the session name) becomes the tab name. */
  setLiveTitle(title) {
    const clean = String(title || "").trim();
    if (!clean || clean === this.state.title) return;
    this.state.title = clean;                     // in the view state: the same name after a restart
    this.refreshTitle();
    const workspace = this.app && this.app.workspace;
    if (workspace && workspace.requestSaveLayout) workspace.requestSaveLayout();
  }
  getIcon() {
    if (this.backgroundJob) return BACKGROUND_ICON;
    const { kind } = this.state;
    if (!kind || kind === "shell") return terminalAgent("claude").icon;
    return supportsTerminal(kind) ? terminalAgent(kind).icon : "terminal";
  }

  /** The background job this tab shows (bg-session.js), or null: the tab's icon and hint follow it. */
  setBackgroundJob(job) {
    const next = job || null;
    if (next === (this.backgroundJob || null)) return;
    this.backgroundJob = next;
    if (this.leaf.updateHeader) this.leaf.updateHeader();
    const header = this.leaf.tabHeaderEl;
    if (header && header.classList) header.classList.toggle("sa-background-session", !!next);
    const icon = this.leaf.tabHeaderInnerIconEl;
    if (icon && icon.setAttribute) {
      if (next) icon.setAttribute("aria-label", this.plugin.t("terminal.backgroundSession", { job: next }));
      else icon.removeAttribute("aria-label");
    }
  }

  /** Obsidian builds this menu for background tabs too. */
  onTabMenu(menu) {
    if (super.onTabMenu) super.onTabMenu(menu);
    addCopyNameItem(menu, this);
    this.plugin.addGroupItems(menu, this.leaf);
    this.plugin.addBackgroundItems(menu, this.leaf);
  }
  /** The "…" menu above the content. */
  onPaneMenu(menu, source) {
    if (super.onPaneMenu) super.onPaneMenu(menu, source);
    addCopyNameItem(menu, this);
  }
  getState() { return layoutState(this.state, this.promptTitle); }

  async setState(state, result) {
    this.state = layoutState(state || {});
    if (super.setState) await super.setState(this.state, result);
    this.refreshTitle();
    if (this.pty || (this.state.kind !== "shell" && !canRestoreTerminal(this.state.kind))) return;
    const plan = launchPlan(this, state || {});
    if (!plan) return;
    const legacyPrompt = typeof state?.firstPrompt === "string" && state.firstPrompt;
    if (plan.seed?.prompt && plan.label) this.state.title = plan.label;
    if (plan.seed?.prompt || legacyPrompt) {
      this.promptTitle = this.state.title;
      this.refreshTitle();
    }
    const kind = this.state.kind;
    try {
      if (plan.held && !plan.held.screen && plan.held.pty.tty) {
        plan.ttySize = await readPtySize(plan.held.pty);
      }
      if (kind !== "shell") {
        if (!plan.held?.pty.agentHome) await this.plugin.shellProbe?.();
        if (!plan.held) {
          plan.resolved = await launchAgentSettings(this.plugin, kind, path.dirname(path.dirname(plan.script)));
          if (plan.resolved.error) throw new Error(resolverProblem((key, vars) => this.plugin.t(key, vars), plan.resolved.error));
        }
      }
      if (this.closed || this.pty || this.state.kind !== kind || this.state.instance !== state.instance) return;
      if (plan.held && registry().get(state.instance) !== plan.held) return;
      const adapter = getAgentAdapter(kind);
      if (adapter?.launch) await adapter.launch(this, plan);
      else this.start(plan);
    } catch (error) {
      this.contentEl.createDiv({ text: error.message });
    }
  }

  async onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass("session-atlas-terminal");
    this.box = this.contentEl.createDiv({ cls: "session-atlas-terminal-box" });
  }

  start(plan) {
    const values = !plan.held && this.state.kind !== "shell"
      ? interactiveEnv(this.plugin.settings?.agentSettings?.[this.state.kind]?.env,
        id => this.plugin.agentSecretLookup?.(id) ?? null, this.plugin.lang?.()) : {};
    if (!this.box) this.box = this.contentEl.createDiv({ cls: "session-atlas-terminal-box" });
    const settings = this.plugin.settings || {};
    const term = new Terminal({
      fontFamily: getComputedStyle(document.body).getPropertyValue("--font-monospace") || "Menlo, monospace",
      fontSize: Number(settings.terminalFontSize) || DEFAULT_FONT_SIZE,
      theme: themeFromCss(document.body),
      scrollback: 10000,
      macOptionIsMeta: true,
      // Claude Code takes the mouse (modes 1000–1006): select with ⌥ held, as in iTerm2.
      // Inside Obsidian xterm misses that it runs on macOS, so selectWithModifier sets it up.
      macOptionClickForcesSelection: true,
      rightClickSelectsWord: true,
      allowProposedApi: true,
      // Links the program marks itself (OSC 8): a file one opens here; xterm's default asks in a dialog.
      // The target shows on hover: the text the link sits on may name something else.
      linkHandler: { allowNonHttpProtocols: true, activate: (event, uri) => this.openLink(event, uri),
                     hover: (event, uri) => { if (this.term) this.term.element.title = uri; },
                     leave: () => { if (this.term) this.term.element.removeAttribute("title"); } },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon((event, uri) => this.openLink(event, uri)));
    term.open(this.box);
    // Paths Claude Code and Codex print as plain text: a click opens, ⌘-click shows in Finder.
    const paths = { check: resolvePath, cwd: () => this.plugin.tabCwd(this),
      labels: () => this.linkLabels(), follow: (event, uri) => this.openLink(event, uri) };
    term.registerLinkProvider(pathLinkProvider(term, Object.assign({
      hover: (full, event, uri) => {
        this.hoveredPath = full;
        term.element.title = uri || full + "\n" + this.plugin.t("terminal.pathHint");
      },
      leave: () => { this.hoveredPath = null; term.element.removeAttribute("title"); },
    }, paths)));
    this.stopPathClicks = pathClicks(term, Object.assign({ open: (full, event) => this.openPath(full, event),
                                                           taken: (event) => event === this.linkEvent }, paths));
    selectWithModifier(term);
    const adapter = getAgentAdapter(this.state.kind);
    this.nativeTerminal = adapter?.attachTerminal?.(this, term);
    this.textContrast = followTextContrast(term);
    if (!plan.held) fitVisible(this.box, fit);
    // ⌘C with a selection copies; otherwise the key goes to the terminal as is.
    term.attachCustomKeyEventHandler((e) => {
      if (isCopyKey(e) && copySelection(term)) return false;
      const special = specialKey(e);
      if (special) {
        if (e.type === "keydown" && this.pty) this.pty.write(special);
        return false;                    // both keydown and keypress: a plain Enter must not follow
      }
      return true;
    });

    const key = this.state.instance || null;
    const pty = startPty(this, plan, term, values);
    // Quitting Obsidian must also end processes for tabs without an instance id.
    this.ptyKey = key || `pty-${pty.pid}`;
    registry().set(this.ptyKey, { pty, state: this.state, timer: null, held: false });
    this.term = term;
    if (plan.held) warnHeldPrompt(this, pty, plan);
    else preparePty(this, pty, plan);
    this.onPtyChange?.();
    const output = (text) => {
      if (this.waitingForSize) return;
      writeOutput(this, term, text);
      this.mirrorSubscribers.forEach(send => send({ type: "data", text }));
    };
    pty.onData(output);
    pty.onExit(() => {
      this.onPtyChange?.();
      const line = `\r\n\x1b[2m[${this.plugin.t("terminal.exited")}]\x1b[0m\r\n`;
      if (this.waitingForSize) this.exitLine = line; // the PTY's recent() omits this local message
      else output(line);
      this.mirrorSubscribers.forEach(send => send({ type: "exit" }));
    });
    term.onData((data) => {
      this.lastInputAt = Date.now();
      pty.write(data);
    });
    term.onTitleChange((title) => this.setLiveTitle(title));
    // The tab script asks to close a tab that would show what another tab already shows. Only for
    // this tab's own id and only while it starts: printed text must not close tabs later.
    const opened = Date.now();
    term.parser.registerOscHandler(CLOSE_OSC, (data) => {
      if (isCloseRequest(data, this.state.instance, Date.now() - opened)) {
        window.setTimeout(() => this.plugin.closeDuplicateTab(this.leaf, this.getDisplayText()), 0);
      }
      return true;
    });
    term.onResize(({ cols, rows }) => {
      if (this.replaying || this.closed) return;
      this.mirrorSubscribers.forEach(send => send({ type: "size", cols, rows }));
      if (pty.exited) return;
      pty.resizePending = false;
      pty.resize(cols, rows);
    });
    this.stopFit = watchFit(this, fit);
    this.registerDomEvent(this.box, "contextmenu", (event) => this.showMenu(event, term));
    // A drag with ⌥ selects without giving the terminal the keyboard: the next ⌘C went to the page.
    // xterm ends a forced selection on the document, so the check runs there, after its own handlers.
    const doc = this.containerEl.ownerDocument || document;
    this.registerDomEvent(doc, "mouseup", () => window.setTimeout(() => {
      if (this.app.workspace.activeLeaf === this.leaf && term.hasSelection()) term.focus();
    }, 0), { capture: true });
    // ⌘C or Edit → Copy while the keyboard is elsewhere: this tab's selection is what is copied.
    this.registerDomEvent(doc, "copy", (event) => {
      if (!copyTarget(event, this.leaf, this.app.workspace.activeLeaf, term)) return;
      event.clipboardData.setData("text/plain", term.getSelection());
      event.preventDefault();
    });
    // Match the Terminal plugin tab shape so Active can read the screen and type through it.
    const shellInfo = { pid: pty.pid, stdin: { write: (data) => pty.write(data) } };
    this.emulator = { terminal: term, pseudoterminal: Promise.resolve({ shell: Promise.resolve(shellInfo) }) };
    this.registerEvent(this.app.workspace.on("active-leaf-change", (leaf) => {
      if (leaf === this.leaf) term.focus();
    }));
    // Obsidian marks the theme on body and fires css-change.
    const followTheme = () => {
      if (applyTheme(term, document.body)) this.mirrorSubscribers.forEach(send => send({ type: "theme", theme: term.options.theme }));
    };
    this.registerEvent(this.app.workspace.on("css-change", followTheme));
    this.themeObserver = new MutationObserver(followTheme);
    this.themeObserver.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    // Loading a background tab at startup leaves the keyboard where it is.
    if (this.state.focus !== false && !this.plugin.loadingInBackground) term.focus();
  }

  /** Open a path on the screen. Holding ⌘ shows it in Finder. */
  openPath(full, event) {
    this.plugin.openLocalPath(full, { origin: this.leaf, reveal: !!(event && event.metaKey) })
      .catch(() => new Notice(this.plugin.t("terminal.openFailed", { path: full })));
  }

  // Look up recent Markdown links on demand, only for this verified terminal.
  // Cache only the destinations, never the text of the conversation.
  async linkLabels() {
    const binding = launchBinding(this);
    if (binding?.status !== "verified") return null;
    const id = binding.sessionId;
    const cached = this.linkCache;
    if (cached?.id !== id || Date.now() >= cached.expires) {
      const query = new URLSearchParams({ kind: this.state.kind, session_id: id, turns: "12", view: "turns" });
      const links = this.plugin.fetchAtlasJson("/api/active/feed?" + query, 2500)
        .then(page => page?.session_id === id ? replyLinks(page.turns || []) : null);
      this.linkCache = { id, expires: Date.now() + 10000, links };
    }
    const result = await this.linkCache.links;
    const current = launchBinding(this);
    return current?.status === "verified" && current.sessionId === id ? result : null;
  }

  /** A link the program marked: a file opens like a path on the screen, a web page in the browser. */
  openLink(event, uri) {
    this.linkEvent = event;                         // this click is taken: not opened again as a path
    if (event && (event.button || event.altKey || event.shiftKey)) return;              // the left button only, as for paths
    const raw = localTarget(uri);
    if (raw === null && externalTarget(uri)) { window.open(uri); return; }
    if (raw === null) return;
    const full = resolvePath(raw, this.state.cwd);
    if (full) this.openPath(full, event);
    else new Notice(this.plugin.t("terminal.openFailed", { path: raw }));
  }

  /** xterm has already selected the word under the pointer. */
  showMenu(event, term) {
    event.preventDefault();
    const menu = new Menu();
    const target = this.hoveredPath;
    if (target) {
      // Over a path, offer to open it, show it in Finder, or copy it.
      menu.addItem((entry) => entry.setTitle(this.plugin.t("terminal.openPath")).setIcon("file-symlink")
        .onClick(() => this.openPath(target, null)));
      menu.addItem((entry) => entry.setTitle(this.plugin.t("terminal.revealPath")).setIcon("folder-open")
        .onClick(() => this.openPath(target, { metaKey: true })));
      menu.addItem((entry) => entry.setTitle(this.plugin.t("terminal.copyPath")).setIcon("clipboard-copy")
        .onClick(() => writeClipboard(target)));
      menu.addSeparator();
    }
    const saveImage = getAgentAdapter(this.state.kind)?.saveImage;
    for (const item of menuItems(term)) {
      menu.addItem((entry) => entry.setTitle(this.plugin.t(`terminal.${item.id}`)).setIcon(item.icon)
        .setDisabled(item.disabled)
        .onClick(() => (item.id === "copy" ? copySelection(term) : pasteClipboard(term,
          saveImage && (image => saveImage(this, image)))
          .catch(() => new Notice(this.plugin.t("terminal.imagePasteFailed"))))));
    }
    menu.showAtMouseEvent(event);
    return menu;
  }

  /** A hidden terminal follows the card's size. */
  fitMirror(cols, rows) {
    fitMirror(this, cols, rows);
  }

  /**
   * The tab was closed: the process ends. When the plugin itself unloads (Obsidian has already
   * cleared its _loaded), the process is held for the next plugin copy (held.js).
   */
  async onClose() {
    this.closed = true;
    // The header outlives the view (a plugin reload keeps the tab): the mark must not stay on it.
    this.mirrorSubscribers.forEach(send => send({ type: "exit" }));
    this.setBackgroundJob(null);
    this.stopFit?.();
    if (this.themeObserver) this.themeObserver.disconnect();
    const key = this.state.instance;
    if (this.pty) {
      const unloading = this.plugin && this.plugin._loaded === false;
      if (unloading && key && !this.pty.exited) {
        holdForReclaim(key, this.pty, this.getState(), screenForReload(this));
      } else {
        this.pty.kill();
        registry().delete(this.ptyKey);
      }
    }
    if (this.stopPathClicks) this.stopPathClicks();
    this.nativeTerminal?.dispose();
    if (this.textContrast) this.textContrast.dispose();
    if (this.term) this.term.dispose();
    this.pty = null;
    this.onPtyChange?.();
  }
}

export { AgentTerminalView, specialKey, canFit, applyTheme, keepHeldTabs, isCloseRequest };
