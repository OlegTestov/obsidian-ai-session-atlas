// Copies a session's name from its tab: the icon beside the title and an item in the tab's menus.
// Another agent finds the session by this name (mail_send, to_title).
import { Notice, setIcon } from "obsidian";
import { writeClipboard } from "./term-copy";
import { supportsTerminal } from "./agents";

const STATUS_MARK = /^[✳◐◓◑◒\u2800-\u28ff] /;      // the program's state before the name, as in atlas/agent_mail.py
const DONE_MS = 1500;
const menus = new WeakSet();

function sessionName(title) { return String(title || "").trim().replace(STATUS_MARK, "").trim(); }

const isSession = (view) => supportsTerminal(view.state.kind);

/** The icon after the title above the terminal; it turns into a check mark once the name is copied. */
function addCopyNameButton(view) {
  const title = view.titleEl;
  if (!title || !title.insertAdjacentElement) return null;
  const label = view.plugin.t("terminal.copyName");
  const button = title.ownerDocument.createElement("div");
  button.className = "clickable-icon sa-copy-name";
  button.setAttribute("aria-label", label);
  button.setAttribute("role", "button");
  button.tabIndex = 0;
  setIcon(button, "copy");
  let timer = 0;
  const copy = async () => {
    if (!await writeClipboard(sessionName(view.getDisplayText()), title.ownerDocument)) return;
    setIcon(button, "check");
    window.clearTimeout(timer);
    timer = window.setTimeout(() => setIcon(button, "copy"), DONE_MS);
  };
  button.addEventListener("click", copy);
  button.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    void copy();
  });
  title.insertAdjacentElement("afterend", button);
  return button;
}

/** One item per menu: Obsidian fills a shown tab's menu through several calls. */
function addCopyNameItem(menu, view) {
  if (!menu || !menu.addItem || !isSession(view) || menus.has(menu)) return;
  menus.add(menu);
  menu.addItem((item) => item.setSection("action").setTitle(view.plugin.t("terminal.copyName")).setIcon("copy")
    .onClick(async () => {
      const name = sessionName(view.getDisplayText());
      if (await writeClipboard(name, view.contentEl.ownerDocument)) new Notice(view.plugin.t("terminal.nameCopied", { name }));
    }));
}

export { sessionName, isSession, addCopyNameButton, addCopyNameItem };
