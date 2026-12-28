import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { Notice } from "obsidian";
import { DIRECTORY, MailRoutes, entries, readSmall, tabRoutes } from "./mail-routes";
import { MailLimits } from "./mail-limits";
import { shellQuote } from "./shell-words";
import { agentKinds, getAgentAdapter, isTabMailbox, MAIL_NAME, mailDelivery, mailMode } from "./agent-registry";
import { NUDGEABLE } from "./constants";

const FILE = /^\d{13}-[0-9a-f]{12}\.json$/;
const SESSION = /^[A-Za-z0-9-]{8,80}$/;
const POLL_MS = 5000;
const COOLDOWN_MS = 60000;
const ROUTES_GRACE_MS = 120000;   // agent_mail drops a snapshot after 30 s, so a dead plugin still expires
const NOTICE_MS = 4000;
// Agent Mail accepts 100,000 characters. JSON can use six bytes per escaped control character.
const MESSAGE_BYTES = 640 * 1024;

function scanMail(root, routes = new Map()) {
  const batches = [];
  for (const box of entries(root)) {
    if (!box.isDirectory() || !MAIL_NAME.test(box.name)) continue;
    const dir = path.join(root, box.name);
    const route = routes.get(box.name);
    if (isTabMailbox(box.name) && !route) continue;
    const id = route?.id || readSmall(path.join(dir, "session"), 128).trim();
    if (!route && !SESSION.test(id)) continue;
    const inbox = path.join(dir, "inbox");
    const files = entries(inbox).filter(file => file.isFile() && FILE.test(file.name))
      .map(file => file.name).sort();
    if (files.length) batches.push({ name: box.name, id, inbox, files, ...(route && { agent: route.agent }) });
  }
  return batches;
}

function absolutePath(value) {
  // eslint-disable-next-line no-control-regex -- control characters cannot go into a terminal prompt
  if (!value || /[\x00-\x1f\x7f]/.test(value)) return null;
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return path.isAbsolute(value) ? path.normalize(value) : null;
}

// A folder the user may type: absolute, and neither the home folder nor the filesystem root.
function validMailRoot(value) {
  const dir = absolutePath(value);
  return !!dir && dir !== path.parse(dir).root && dir !== path.normalize(os.homedir());
}

function mailRoot(settings) {
  return absolutePath((settings.agentMailRoot || "").trim() || process.env.AGENT_MAIL_HOME || "~/.agent-mail");
}

class MailNudger {
  constructor(plugin, now = Date.now) {
    this.plugin = plugin;
    this.now = now;
    this.sent = new Map();
    this.routes = new MailRoutes();
    this.limits = new MailLimits();
    // The initial poll also lets a restarted Atlas server retire a previous runtime's tools.
    this.mailServices = new Map(agentKinds.filter(kind => mailDelivery(kind) === "service").map(kind => [kind,
      { path: getAgentAdapter(kind)?.mailService, registered: typeof plugin.atlasRequest === "function" }]));
  }

  start() {
    this.plugin.registerInterval(window.setInterval(() => this.poll(), POLL_MS));
    this.plugin.register(() => {
      this.closed = true;
      this.watcher?.close();
      this.routes.clear();
      if (!this.running) void this.syncMailServices(null);
    });
    void this.poll();
  }

  currentRoot() {
    return this.plugin.settings.wakeOnMail ? mailRoot(this.plugin.settings) : null;
  }

  watch(root) {
    if (root === this.watched && this.watcher) return;
    this.watcher?.close();
    this.watcher = null;
    this.watched = root;
    try {
      if (!root || !fs.lstatSync(root).isDirectory()) return;
      const watcher = fs.watch(root, { recursive: true }, (_event, file) => {
        if (file === DIRECTORY || file?.startsWith(DIRECTORY + path.sep)) return;
        void this.poll();
      });
      this.watcher = watcher;
      watcher.on("error", () => {
        watcher.close();
        if (this.watcher === watcher) this.watcher = null;
      });
    } catch {
      // The root may not exist yet. The next poll will try again.
    }
  }

  async syncMailServices(root, routes = new Map()) {
    for (const [kind, service] of this.mailServices) {
      const managed = [...routes].filter(([, route]) => route.agent === kind);
      const wanted = managed.length && mailMode(kind, this.plugin.settings) === "service" ? root : null;
      if (!wanted && !service.registered) continue;
      service.registered = true;
      const result = await this.plugin.atlasRequest("POST", `${service.path}/registration`,
        { owner: this.routes.instance, root: wanted });
      if (result.status === 200) service.registered = !!wanted;
      const ready = result.status === 200 && Array.isArray(result.data?.ready) ? new Set(result.data.ready) : new Set();
      for (const [key, route] of managed) if (!ready.has(route.id)) routes.delete(key);
    }
  }

  async nudgeTerminal(batch, session, tab, root, guard) {
    const senders = new Set();
    for (const file of batch.files) {
      try {
        const msg = JSON.parse(readSmall(path.join(batch.inbox, file), MESSAGE_BYTES));
        if (typeof msg.from === "string" && MAIL_NAME.test(msg.from)) senders.add(msg.from);
      } catch {
        // A reader can move the message while this scan is in progress.
      }
    }
    const from = [...senders].slice(0, 12).join(", ");
    const script = absolutePath((this.plugin.settings.agentMailScript || "").trim());
    const fallback = script ? ` or run: AGENT_MAIL_HOME=${shellQuote(root)} python3 -- ${shellQuote(script)} inbox ${batch.name}` : "";
    const count = batch.files.length;
    const text = `You have ${count} new ${count === 1 ? "message" : "messages"}${from ? " from " + from : ""}. Read with mail_inbox (as: ${batch.name})${fallback}, then reply to the sender unless the letter ends with "(no reply needed)".`;
    return this.plugin.typeNudge({ text, ptyPid: tab.pid, claudePid: session.pid, sessionId: batch.id }, guard);
  }

  async nudge(batch, { root, sessions, routes }) {
    const matches = sessions.filter(s => {
      if (s?.session_id !== batch.id || !(NUDGEABLE.has(s.status) || s.status === "busy" && getAgentAdapter(s.agent)?.promptFree)
          || batch.agent && s.agent !== batch.agent) return false;
      const mode = s.agent == null ? "terminal" : mailMode(s.agent, this.plugin.settings);
      return mode === "terminal" || mode === "service" && s.status === "idle"
        && s.service?.running === false && !s.service.provider_limit;
    });
    if (matches.length !== 1) return false;
    const session = matches[0];
    const tab = await this.plugin.tabForSession(session);
    if (!tab) return false;
    // A parked session's work goes on in the transcript its card reads.
    if (session.status === "busy" && !getAgentAdapter(session.agent)
      .promptFree(this.plugin, session.transcript_session_id || session.session_id, tab.leaf)) return false;
    const guard = () => !this.closed && root === this.currentRoot()
      && entries(root).some(box => box.name === batch.name && box.isDirectory())
      && (batch.agent || readSmall(path.join(root, batch.name, "session"), 128).trim() === batch.id)
      && entries(batch.inbox).some(file => file.isFile() && file.name === batch.files.at(-1));
    if (!guard()) return false;
    const service = this.mailServices.get(session.agent);
    if (service) {
      const result = await this.plugin.atlasRequest("POST", `${service.path}/nudge`, {
        owner: this.routes.instance, session_id: batch.id, letter: batch.files.at(-1),
      });
      if (result.status !== 200 || !result.data?.delivery) return false;
    } else if (!await this.nudgeTerminal(batch, session, tab, root, guard)) {
      return false;
    }
    this.sent.set(batch.inbox, { file: batch.files.at(-1), at: this.now() });
    new Notice(this.plugin.t("mail.sent", { name: routes.get(batch.name)?.title || batch.name }), NOTICE_MS);
    return true;
  }

  async poll() {
    if (this.closed || this.running) return;
    this.running = true;
    try {
      const root = this.currentRoot();
      this.watch(root);
      if (!root) {
        this.routes.clear();
        await this.syncMailServices(null);
        return;
      }
      const active = await this.plugin.fetchActive();
      if (this.closed || root !== this.currentRoot()) return;
      const now = this.now();
      // A slow or failed poll is not "no tabs": dropping the routes would strip reply addresses from mail.
      const fresh = Array.isArray(active?.sessions);
      const healthy = session => fresh && active.poll_health?.[session.agent] !== false;
      const current = fresh ? active.sessions.filter(s => s && healthy(s)) : [];
      this.lastActive = [...current.map(session => ({ session, at: now })),
        ...(this.lastActive || []).filter(({ session, at }) => !healthy(session) && now - at < ROUTES_GRACE_MS)];
      const sessions = this.lastActive.map(({ session }) => session);
      const tabs = sessions.length ? await this.plugin.terminalTabs() : [];
      if (this.closed || root !== this.currentRoot()) return;
      const claims = tabRoutes(sessions, tabs, (id, agent, tab) =>
        this.limits.forTab(id, agent, this.plugin.screenLines(tab.leaf), now), this.plugin.settings);
      await this.syncMailServices(root, claims);
      if (this.closed || root !== this.currentRoot()) return;
      try {
        this.routes.publish(root, claims, root === mailRoot({}));
      } catch (error) {
        console.error("AI Session Atlas: could not advertise the open mail tabs", error);
      }
      this.limits.retain(new Set([...claims.values()].map(route => route.id)));
      if (!current.length) return;
      // Publish every claim for Agent Mail, but skip local nudges for shared mailboxes.
      const routes = new Map(), collisions = new Set();
      for (const route of claims.values()) {
        if (routes.has(route.mailbox)) collisions.add(route.mailbox);
        routes.set(route.mailbox, route);
      }
      for (const mailbox of collisions) routes.delete(mailbox);
      const limited = new Set([...routes.values()].filter(route => route.usage_limit).map(route => route.id));
      const pending = scanMail(root, routes).filter(batch => {
        const prior = this.sent.get(batch.inbox);
        return !prior || (batch.files.at(-1) > prior.file && this.now() - prior.at >= COOLDOWN_MS);
      });
      const nudged = new Set();
      for (const batch of pending) {
        if (this.closed || root !== this.currentRoot()) break;
        if (limited.has(batch.id) || nudged.has(batch.id)) continue;
        if (await this.nudge(batch, { root, sessions: current, routes })) nudged.add(batch.id);
      }
    } catch (error) {
      console.error("AI Session Atlas: mail poll failed", error);
    } finally {
      this.running = false;
      if (this.closed) await this.syncMailServices(null);
    }
  }
}

export { MailNudger, mailRoot, scanMail, validMailRoot };
