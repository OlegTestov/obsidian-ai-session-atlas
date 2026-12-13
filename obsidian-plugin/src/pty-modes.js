// The three screen selectors share a buffer. xterm also has a single mouse protocol and
// encoding. 1005 and 1015 are accepted on the wire but ignored by xterm 6, even on reset.
const SCREEN = [47, 1047, 1049];
const MOUSE = [9, 1000, 1002, 1003];
const ENCODING = [1006, 1016];
const FLAGS = [1, 6, 7, 12, 25, 45, 66, 1004, 1005, 1015, 2004, 2026];
const ANSI = [4, 20]; // insert mode and automatic carriage return
const DEFAULT_ON = [7, 25];
// SerializeAddon draws the normal history *before* selecting the alternate screen and
// restores layout modes after drawing. Supply just the missing modes ahead of that stream.
const OMITTED = [12, 20, 25, 1005, 1006, 1015, 1016, 2026];

// Codex and OpenCode 2.3.2 with xterm's focus-reporting capability reply.
export const LEGACY_TUI_MODES = "\x1b[?1049;1003;1006;1004;2004h";

// Only recognize mode controls. Keep a bounded incomplete CSI across reads and tail cuts.
// eslint-disable-next-line no-control-regex -- VT control sequences
const CONTROL = /(?:\x1b\[|\x9b)(?:([?]?)([\d;]+)([hl])|!p)|\x1b([c=>])/g;
// eslint-disable-next-line no-control-regex -- incomplete ESC or CSI
const PARTIAL = /(?:\x1b|(?:\x1b\[|\x9b)(?:\??[\d;]*|!))$/;

// A retained enter sequence puts the preceding text on the normal screen. An exit
// as the first switch instead means we should start replay in the alternate buffer.
export function firstScreenSwitch(text) {
  for (const [, dec, params, final] of text.matchAll(CONTROL)) {
    if (dec && params.split(";", 32).some(id => SCREEN.includes(Number(id)))) return final;
  }
}

export class PtyModes {
  active = new Set();
  partial = "";

  set(mode, on) {
    const group = [SCREEN, MOUSE, ENCODING].find(group => group.includes(mode));
    if (group) {
      for (const other of group) this.active.delete(other);
    } else if (!FLAGS.includes(mode) && !ANSI.includes(mode)) return;
    if (on !== DEFAULT_ON.includes(mode)) this.active.add(mode);
    else this.active.delete(mode);
  }

  update(chunk) {
    const text = this.partial + chunk;
    this.partial = text.slice(-512).match(PARTIAL)?.[0] || "";
    for (const [, dec, params, final, esc] of text.matchAll(CONTROL)) {
      if (params) {
        for (const value of params.split(";", 32)) { // xterm caps CSI at 32 parameters
          const mode = Number(value);
          if (dec ? !ANSI.includes(mode) : ANSI.includes(mode)) this.set(mode, final === "h");
        }
      } else if (esc === "c") this.active.clear();
      else if (esc) this.set(66, esc === "=");
      else {
        // DECSTR resets core modes but leaves the buffer, mouse and cursor blink alone.
        for (const mode of [1, 4, 6, 7, 25, 45, 66, 1004, 2004, 2026]) this.active.delete(mode);
      }
    }
  }

  restore(snapshot = false) {
    let text = "";
    for (const mode of this.active) {
      if (snapshot && !OMITTED.includes(mode)) continue;
      text += ANSI.includes(mode) ? "\x1b[" + mode + "h" : "\x1b[?" + mode + (DEFAULT_ON.includes(mode) ? "l" : "h");
    }
    return text;
  }
}
