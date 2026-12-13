// The PTY keeps drawing for the previous view's dimensions until the new one has caught up.
import { nextTail } from "./esc-tail";
import { snapshotOf } from "./term-mirror";

const MIN_BOX_PX = 40;
const RESIZE_SETTLE_MS = 80;
const STYLE_WAIT_MS = 2000;
let warnedMissingStyles = false;

function canFit(box) {
  return !!box && box.isConnected !== false && box.clientWidth >= MIN_BOX_PX && box.clientHeight >= MIN_BOX_PX;
}

// Obsidian recreates views before inserting the plugin stylesheet, including xterm's CSS.
// Until then even a visible box can measure exactly 24 rows high.
function styled(box) {
  return box.ownerDocument.defaultView.getComputedStyle(box).getPropertyValue("--sa-terminal-styles").trim() === "1";
}

function writeOutput(view, term, text) {
  const undrawn = view.undrawn ??= [];
  undrawn.push(text);
  const tail = view.escTail = nextTail(view.escTail || "", text);
  const modes = view.pty?.history?.current.restore(true) || "";
  term.write(text, () => {
    undrawn.shift();
    view.parsedTail = tail;
    view.parsedModes = modes;
    // Chunks queued behind the replay were also drawn for the old dimensions.
    if (view.replaying && !undrawn.length) {
      view.replaying = false;
      view.afterReplay?.();
    }
  });
}

function screenForReload(view) {
  if (!view.term || view.waitingForSize) return null;
  try {
    const { cols, rows, text } = snapshotOf(view.term);
    // A snapshot omits a half-parsed escape. Use the tail at the parser boundary, before queued writes.
    const unparsed = (view.parsedTail || "") + (view.undrawn || []).join("");
    return { cols, rows, text: (view.parsedModes || "") + text, unparsed };
  } catch {
    return { cols: view.term.cols, rows: view.term.rows };
  }
}

function replayHeld(view, term, held, ttySize) {
  const { screen, pty } = held;
  const size = screen || ttySize;
  if (!size) {
    // With no tty size, recent() remains the single buffer until we can measure a styled tab.
    view.waitingForSize = true;
    return;
  }
  view.waitingForSize = false;
  view.replaying = true;
  term.resize(size.cols, size.rows);
  const text = screen?.text != null ? screen.text + held.pending
    : (pty.history?.replay() ?? pty.recent?.() ?? "") + (view.exitLine || "");
  writeOutput(view, term, text);
}

// FitAddon returns silently while cells are unmeasured, so only a proposed size counts as a fit.
function tryFit(fit) {
  try {
    const size = fit.proposeDimensions();
    if (!(size?.cols >= 2 && size.rows >= 1)) return false;
    fit.fit();
    return true;
  } catch { return false; } // the tab lost its layout during the fit
}

function fitVisible(box, fit) {
  if (canFit(box) && styled(box)) tryFit(fit);
}

// A changed fit has already sent the current dimensions through onResize.
// Only an unchanged fit needs to forward the size suppressed during replay.
function sendPendingSize({ pty, term }) {
  if (pty?.resizePending && !pty.exited) {
    pty.resizePending = false;
    pty.resize(term.cols, term.rows);
  }
}

function watchFit(view, fit) {
  const { box, term, pty } = view;
  let settle, styles, deadline;
  const update = () => {
    if (view.closed || view.replaying || !(view.stylesTimedOut || styled(box))) return;
    window.clearTimeout(deadline);
    styles?.disconnect();
    if (!canFit(box)) return;
    if (view.waitingForSize) {
      const size = fit.proposeDimensions();
      if (size?.cols >= 2 && size.rows >= 1) {
        // The measured screen can be reclaimed again before the parser catches up.
        pty.resizePending = true;
        replayHeld(view, term, { pty }, size);
      }
      return;
    }
    if (tryFit(fit)) sendPendingSize(view);
  };
  view.afterReplay = update;
  // A stylesheet insertion need not change the box's dimensions or fire css-change.
  if (!styled(box)) {
    styles = new MutationObserver(update);
    styles.observe(box.ownerDocument.head, { childList: true });
    deadline = window.setTimeout(() => {
      if (view.closed) return;
      if (!styled(box)) {
        view.stylesTimedOut = true;
        if (!warnedMissingStyles) {
          warnedMissingStyles = true;
          console.warn("AI Session Atlas: terminal styles missing after 2 seconds, fitting without them");
        }
      }
      update();
    }, STYLE_WAIT_MS);
  }
  // Consecutive changes during a drag make one fit: each fit makes the program redraw.
  const resize = new ResizeObserver(() => {
    window.clearTimeout(settle);
    settle = window.setTimeout(update, RESIZE_SETTLE_MS);
  });
  resize.observe(box);
  if (view.waitingForSize) update();
  return () => {
    window.clearTimeout(settle);
    window.clearTimeout(deadline);
    styles?.disconnect();
    resize.disconnect();
  };
}

function fitMirror(view, cols, rows) {
  if (view.term && !view.closed && !view.replaying && !view.waitingForSize && !canFit(view.box)
      && (view.stylesTimedOut || styled(view.box))) {
    view.term.resize(cols, rows);
    sendPendingSize(view);
  }
}

export { canFit, fitVisible, watchFit, fitMirror, replayHeld, writeOutput, screenForReload };
