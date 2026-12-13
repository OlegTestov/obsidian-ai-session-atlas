// The card gets its own renderer. The tab stays the owner of the PTY and its terminal replies.
import { SerializeAddon } from "@xterm/addon-serialize";
import { HOST_SOURCE, VIEW_TYPE } from "./constants";
import { MirrorSession } from "./mirror-session";
import { getAgentAdapter } from "./agent-registry";

function snapshotOf(term) {
  const serializer = new SerializeAddon();
  term.loadAddon(serializer);
  const scrollback = term.options.scrollback;
  try {
    const text = serializer.serialize({ scrollback });
    return { text, cols: term.cols, rows: term.rows, scrollback,
      fontSize: term.options.fontSize, fontFamily: term.options.fontFamily, theme: term.options.theme };
  } finally { serializer.dispose(); }
}

function terminalTarget(plugin, data) {
  const target = getAgentAdapter(data.agent)?.mirrorTarget;
  return target ? target(plugin, data) : plugin.checkTarget(data, true);
}

function openTerminalMirror(plugin, event, data) {
  const atlasView = plugin.app.workspace.getLeavesOfType(VIEW_TYPE).map(leaf => leaf.view)
    .find(view => view.frame?.contentWindow === event.source);
  if (!atlasView || typeof data.request !== "string" || data.request.length > 80) return;
  const source = event.source;
  const current = () => atlasView.frame?.isConnected && atlasView.frame.contentWindow === source;
  const reply = (port) => {
    const message = { source: HOST_SOURCE, type: "card-terminal", request: data.request };
    if (current()) source.postMessage(message, plugin.atlasOrigin(), port ? [port] : []);
    else port?.close();
  };
  terminalTarget(plugin, data).then(({ tab }) => {
    const view = tab?.leaf.view;
    const pty = view?.pty;
    if (!current() || !pty || pty.exited || !view.term || !view.mirrorSubscribers) return reply(null);

    const channel = new MessageChannel();
    const port = channel.port1;
    const verifyBinding = getAgentAdapter(data.agent)?.mirrorBound;
    const bound = verifyBinding
      ? input => view.pty === pty && !pty.exited && verifyBinding(plugin, view, data.sessionId, input)
      : null;
    let routeTimer;
    const session = new MirrorSession({
      term: view.term, serialize: snapshotOf, subscribers: view.mirrorSubscribers,
      post: message => { if (current()) port.postMessage(message); },
      tail: () => view.escTail || "",
      connected: current,
      alive: () => current() && view.pty === pty && !pty.exited,
      bound,
      front: () => plugin.atlasInFront(source),
      pending: on => { view.pendingMirrorInput = Math.max(0, (view.pendingMirrorInput || 0) + (on ? 1 : -1)); },
      writeInput: text => { plugin.touchInput(tab.leaf); pty.write(text); },
      verify: async () => {
        const again = await terminalTarget(plugin, data);
        return again.tab?.leaf.view === view && view.pty === pty;
      },
      fit: (cols, rows) => view.fitMirror(cols, rows),
      onEnd: () => {
        if (routeTimer != null) window.clearInterval(routeTimer);
        atlasView.terminalMirrors.delete(end);
        port.close();
      },
    });
    const end = () => session.end();
    atlasView.terminalMirrors.add(end);
    // A route can change without producing any PTY bytes.
    if (bound) routeTimer = window.setInterval(() => session.checkBinding(), 500);
    port.onmessage = ({ data: command }) => session.command(command);
    session.start(ok => {
      if (ok) reply(channel.port2);
      else { channel.port2.close(); reply(null); }
    });
  }).catch(() => reply(null));
}

export { openTerminalMirror, snapshotOf };
