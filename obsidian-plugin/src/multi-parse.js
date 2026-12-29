// Several questions at once (Claude Code's question tool with 2+ questions): tabs across the top and
// a Submit tab. The screen shows one question at a time, so the questions and their options come from
// the transcript, where the tool call is written before the answer; the screen says where the dialog is.
// Key protocol, measured on Claude Code 2.1.319:
//   one answer: its digit picks the option and moves to the next tab;
//   several answers: a digit toggles a checkbox, → moves to the next tab;
//   a typed answer (one-answer questions only): the "Type something." digit puts the cursor there,
//     the text is typed into the option line, Enter takes it and moves on;
//   the Submit tab lists the answers ("Review your answers"), its 1 sends them all.
// Claude Code 2.1.353+ draws it differently (measured on 2.1.358) and takes the same keys: tabs "Ask
// Colour ✔   Fruits   Submit", answers listed as "Colour:  Red". One question with checkboxes has no tabs
// and no list: → moves to its Submit row, and Enter there sends what is ticked.
import * as fs from "fs";
import * as path from "path";
import { validId } from "./agent-registry";
import { askHeading, squash, unbar } from "./dialog";

const TAIL_BYTES = 524288;
const TABS = /^\s*←\s+.*✔\s*Submit\s+→\s*$/;
const MARK = /([☐☒])\s+/g;
const OPTION = /^\s*(❯\s*)?(\d{1,2})\.\s+(?:\[([ ✔])\]\s+)?(\S.*?)\s*$/;
const FOOTER = /esc to cancel/i;
const RULE = /^\s*─{8,}\s*$/;
const TYPE_LABEL = /^Type something(\.| else)?$/;
const SUBMIT_ANSWERS = "Submit answers";
const ACTION = /^\s*(❯\s*)?(Next|Submit)$/;     // the row under the checkboxes, without a number
const CHAT = /^Chat about this/;

/** The tab names and which have an answer: "←  ☒ Colour  ☐ Fruits  ✔ Submit  →". */
function parseTabs(line) {
  const body = line.replace(/^\s*←/, "").replace(/✔\s*Submit\s+→\s*$/, "");
  const marks = [...body.matchAll(MARK)];
  return marks.map((m, i) => ({
    name: body.slice(m.index + m[0].length, i + 1 < marks.length ? marks[i + 1].index : body.length).trim(),
    done: m[1] === "☒",
  }));
}

/** Rows between the heading and the footer; a narrow tab wraps the footer, a blank row sets it apart. */
function withoutFooter(rows) {
  let end = rows.findIndex((r) => FOOTER.test(r));
  if (end < 0) return rows;
  while (end > 0 && rows[end - 1].trim()) end--;
  return rows.slice(0, end);
}

/** The answers listed on the 2.1.353+ Submit tab: "Colour:    Red", a long one wrapping below; null elsewhere. */
function listedAnswers(rows, tabs) {
  const review = [];
  for (const row of rows) {
    if (OPTION.test(row)) break;
    const text = row.trim();
    const next = tabs[review.length];
    if (next && text.startsWith(`${next.name}:`)) review.push({ question: next.name, answer: text.slice(next.name.length + 1).trim() });
    else if (text && review.length) review[review.length - 1].answer += " " + text;
    else if (text) return null;
  }
  return review.length ? review : null;
}

/** parseMultiScreen for Claude Code 2.1.353+; submit: the Submit row of one question with checkboxes. */
function parseAskScreen(rows, heading) {
  const body = withoutFooter(rows.slice(heading.end).map((r) => r.replace(/\s+$/, "")));
  const options = [];
  const question = [];
  let last = null;
  let submit = null;
  let column = null;                             // where option numbers stand: a description may start with one too
  for (const row of body) {
    const m = OPTION.exec(row);
    const action = last && last.box ? ACTION.exec(row) : null;
    if (m && Number(m[2]) === options.length + 1 && (column === null || row.search(/\d/) === column)) {
      column = row.search(/\d/);
      last = { n: Number(m[2]), text: m[4], more: [], checked: m[3] === "✔", selected: !!m[1], box: m[3] !== undefined };
      options.push(last);
    } else if (action) {
      submit = { selected: !!action[1] };
    } else if (!options.length && row.trim()) {
      question.push(unbar(row));
    } else if (last && row.trim()) {
      last.more.push(row.trim());
    }
  }
  if (!heading.several && !options.some((o) => o.box)) return null;      // one plain question: dialog.js
  const tabs = heading.several
    ? heading.names.map((name) => ({ name: name.replace(/\s*✔$/, ""), done: /✔$/.test(name) }))
    : [{ name: heading.names[0], done: options.some((o) => o.checked) }];
  const plain = options.map(({ box, ...o }) => o);
  const review = heading.several && options[0]?.text === SUBMIT_ANSWERS ? listedAnswers(body, tabs) : null;
  if (review) return { tabs, review, question: "", options: plain.slice(0, 1) };
  return { tabs, review: null, question: question.join(" "), options: plain, ...(heading.several ? {} : { submit }) };
}

/**
 * Where a several-questions dialog is on the screen: {tabs, review: null | [{question, answer}],
 * question, options: [{n, text, more: [rows under it], checked, selected}], submit: {selected} for one
 * question with checkboxes on 2.1.353+}, or null when there is none.
 */
function parseMultiScreen(rows) {
  let at = -1;
  for (let i = rows.length - 1; i >= 0; i--) if (TABS.test(rows[i])) { at = i; break; }
  if (at < 0) {
    // 2.1.353+: the heading stands right under the rule over the open dialog, the last rule above its footer.
    let i = rows.findLastIndex((r) => FOOTER.test(r));
    while (i >= 0 && !RULE.test(rows[i])) i--;
    const heading = i < 0 ? null : askHeading(rows, i + 1);
    return heading ? parseAskScreen(rows, heading) : null;
  }
  const tabs = parseTabs(rows[at]);
  const below = rows.slice(at + 1).map((r) => r.replace(/\s+$/, ""));
  if (below.some((r) => r.trim() === "Review your answers")) {
    const review = [];
    let field = null;                            // a long question or answer wraps onto the next rows
    for (const row of below) {
      const q = /^\s*●\s+(.*)$/.exec(row);
      const a = /^\s*→\s+(.*)$/.exec(row);
      if (q) { review.push({ question: q[1].trim(), answer: "" }); field = "question"; }
      else if (a && review.length) { review[review.length - 1].answer = a[1].trim(); field = "answer"; }
      else if (/^\s*Ready to submit/.test(row) || OPTION.test(row)) field = null;
      else if (field && row.trim() && review.length) review[review.length - 1][field] += " " + row.trim();
    }
    const submit = below.map((r) => OPTION.exec(r)).find((m) => m && m[4] === SUBMIT_ANSWERS);
    return { tabs, review, question: "", options: submit ? [{ n: Number(submit[2]), text: submit[4], more: [],
      checked: false, selected: !!submit[1] }] : [] };
  }
  const options = [];
  const question = [];
  let last = null;                               // rows under an option: its description, or a typed text that wraps
  for (const row of below) {
    if (FOOTER.test(row)) continue;
    if (RULE.test(row)) { last = null; continue; }
    const m = OPTION.exec(row);
    if (m && Number(m[2]) === options.length + 1) {
      last = { n: Number(m[2]), text: m[4], more: [], checked: m[3] === "✔", selected: !!m[1] };
      options.push(last);
    } else if (!options.length && row.trim()) {
      question.push(row.trim());
    } else if (last && row.trim()) {
      last.more.push(row.trim());
    }
  }
  return { tabs, review: null, question: question.join(" "), options };
}

/** The transcript of a session: <projects>/<any folder>/<id>.jsonl, or null. */
function transcriptPath(sessionId, root) {
  if (!validId("claude", sessionId || "")) return null;
  let dirs;
  try { dirs = fs.readdirSync(root); } catch { return null; }
  for (const dir of dirs) {
    const file = path.join(root, dir, `${sessionId}.jsonl`);
    try { if (fs.statSync(file).isFile()) return file; } catch { /* not here */ }
  }
  return null;
}

/** The questions of the session's last question tool call that has no answer yet, or null. */
function pendingQuestions(text) {
  let last = null;
  const answered = new Set();
  for (const line of String(text).split("\n")) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }      // a cut first line, or one being written
    const content = row && row.message && Array.isArray(row.message.content) ? row.message.content : [];
    for (const c of content) {
      if (c && c.type === "tool_use" && c.name === "AskUserQuestion" && c.input) last = c;
      if (c && c.type === "tool_result" && c.tool_use_id) answered.add(c.tool_use_id);
    }
  }
  if (!last || answered.has(last.id)) return null;
  const questions = Array.isArray(last.input.questions) ? last.input.questions : [];
  return questions.length ? { id: last.id, questions } : null;
}

/** The end of a session's transcript as text, or null. */
function transcriptTail(sessionId, root) {
  const file = transcriptPath(sessionId, root);
  if (!file) return null;
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(size, TAIL_BYTES));
    fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    return tail.toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** root: Claude Code's projects folder (tests point it elsewhere; undefined = the real one). */
function readPending(sessionId, root) {
  const tail = transcriptTail(sessionId, root);
  return tail === null ? null : pendingQuestions(tail);
}

/**
 * How the last turn ended, for a session whose status stays "busy" (measured on Claude Code 2.1.355-2.1.358):
 * "agents": its end is recorded, with background agents still at work. "reply": the final reply is the last record.
 * With teammates at work no end is recorded, but a Stop hook or /compact looks the same here: check the screen too.
 * Reports of finished background tasks then wait in the queue; without teammates such a report starts a turn.
 */
function turnEnd(sessionId, root) {
  const lines = (transcriptTail(sessionId, root) || "").split("\n");
  let reports = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]) continue;
    let row;
    try { row = JSON.parse(lines[i]); } catch { return null; }      // being written: decide on the next check
    if (!row || row.isSidechain) continue;
    if (row.type === "system" && row.subtype === "turn_duration") return row.pendingBackgroundAgentCount > 0 && !reports ? "agents" : null;
    if (row.type === "assistant" && row.message?.stop_reason === "end_turn") return "reply";
    if (row.type === "queue-operation" && row.operation !== "dequeue" && /^<task-notification>/.test(row.content)) reports = true;
    else if (["user", "assistant", "queue-operation"].includes(row.type)) return null;
  }
  return null;
}

const RUNNING = /esc to interrupt|^[·✢✳✶✻✽●*] \S.*…(?: \(|$)/;      // the footer, or "✻ Working… (5s"

/** Claude Code's screen with teammates listed, the main agent open, no key focus in that list ("❯ ◯ name") and no turn running. */
function onlyTeammatesWork(lines) {
  const main = lines.findIndex((line) => /^\s*⏺ main\b/.test(line));
  return main >= 0 && lines.slice(main + 1).some((line) => /^\s*◯ \S/.test(line))
    && !lines.some((line) => RUNNING.test(line) || /^❯ [⏺◯] /.test(line));
}

/**
 * The dialog for the card: the transcript's questions, checked against the screen (the same tab names
 * in the same order). Options with previews are not handled here: they stay "answer in the tab".
 * {kind: "multi", title, questions: [{header, question, multi, options: [{n, label, description}],
 * typed: n | null}], fresh, answerable, reason} or null when they do not match.
 */
function multiDialog(pending, screen) {
  if (!pending || !screen) return null;
  const qs = pending.questions;
  if (screen.tabs.length !== qs.length) return null;
  if (qs.some((q, i) => squash(String(q.header || "")) !== squash(screen.tabs[i].name))) return null;
  const previews = qs.some((q) => (q.options || []).some((o) => o && o.preview));
  const questions = qs.map((q) => {
    const options = (q.options || []).map((o, i) => ({ n: i + 1, label: String(o.label || ""),
                                                        description: String(o.description || "") }));
    return { header: String(q.header || ""), question: String(q.question || ""), multi: q.multiSelect === true,
             options, typed: q.multiSelect === true ? null : options.length + 1 };
  });
  // Answered from the start only: a dialog half answered in the tab is finished there.
  const fresh = !screen.review && screen.tabs.every((t) => !t.done) && squash(screen.question) === squash(questions[0].question);
  return {
    kind: "multi",
    id: pending.id,
    title: questions.map((q) => q.header).join(" · "),
    questions,
    answerable: fresh && !previews,
    reason: previews ? "dialog.multiPreview" : fresh ? null : "dialog.multiStarted",
  };
}

/** What the Submit tab should list for an answer: the label, the typed text, or the labels toggled. */
function expectedAnswer(question, answer) {
  if (typeof answer.typed === "string") return answer.typed;
  const labels = (answer.options || []).map((n) => question.options[n - 1].label);
  return labels.join(", ");
}

export { parseMultiScreen, parseTabs, pendingQuestions, readPending, transcriptPath, turnEnd, onlyTeammatesWork, multiDialog, expectedAnswer,
         TYPE_LABEL, CHAT };
