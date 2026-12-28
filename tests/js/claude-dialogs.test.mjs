// Claude Code 2.1.353+ draws its dialogs differently. Screens recorded on 2.1.358 (tools/live/capture_claude.py →
// tools/fixtures/claude-dialogs-2.1.358.json): what the card shows, and which keys an answer presses.
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { FIXTURES, loadSrc } from "./helpers/load-src.mjs";

const realLoad = Module._load;
Module._load = (request, parent, isMain) =>
  request === "obsidian" ? { Notice: class {}, Modal: class {}, View: class {}, addIcon: () => {} } : realLoad(request, parent, isMain);
globalThis.window = globalThis.window || {};
globalThis.window.setTimeout = globalThis.window.setTimeout || setTimeout;

const { parseDialog, textField } = loadSrc("dialog");
const { parseMultiScreen, multiDialog } = loadSrc("multi-parse");
const { MultiQuestionMethods } = loadSrc("multi-answer");
const { InputMethods } = loadSrc("input");
const S = JSON.parse(fs.readFileSync(path.join(FIXTURES, "claude-dialogs-2.1.358.json"), "utf8"));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-dialogs-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const SID = "11111111-2222-4333-8444-666666666666";
const texts = (d) => d.options.map((o) => o.text);

describe("Claude Code 2.1.353+: one dialog on the screen", () => {
  it("permissions: the title, the question and every option", () => {
    const bash = parseDialog(S.bash);
    assert.deepEqual([bash.kind, bash.title, bash.question, bash.answerable],
      ["permission", "Bash command", "Do you want to proceed?", true]);
    assert.deepEqual(texts(bash), ["Yes", "Yes, and always allow access to /tmp/atlas-live/work from this project",
      "Yes, and switch to auto mode · auto mode handles these prompts for you", "No"]);
    assert.equal(parseDialog(S.write).question, "Do you want to create notes.md?");
    assert.equal(texts(parseDialog(S.fetch)).at(-1), "No, and tell Claude what to do differently");
  });
  it("one question: its header, options and text field", () => {
    const d = parseDialog(S.single);
    assert.deepEqual([d.kind, d.title, d.question, d.answerable], ["question", "Apple Pay", "Should I test Apple Pay too?", true]);
    assert.deepEqual(texts(d), ["Yes", "Not now", "Type something else"]);
    assert.equal(d.options[0].detail, "Run the Apple Pay tests as well");
    assert.deepEqual(textField(d), { n: 3, label: "Type something else", selected: false, typed: "" });
    assert.deepEqual(textField(parseDialog(S.single_selected)), { n: 3, label: "Type something else", selected: true, typed: "" });
    assert.equal(textField(parseDialog(S.single_typed)).typed, "with a real card");
    assert.equal(parseDialog(S.single_answered), null);
  });
  it("a narrow tab: no bar in the question, a numbered description stays one, the wrapped footer is no answer", () => {
    const d = parseDialog(S.numbered);
    assert.equal(d.question, "Should the export keep every column of the old report, or only the ones that are used?");
    assert.deepEqual(texts(d), ["Keep all of the columns that exist today", "Only used", "Type something else"]);
    assert.equal(d.options[0].detail, "(Recommended) 1. nothing is lost");
    assert.equal(textField(parseDialog(S.numbered_typed)).typed, "one two three four five six seven eight nine ten eleven twelve");
  });
  it("a plan in a narrow tab: its path is cut, the buttons and the feedback field are there", () => {
    assert.match(parseDialog(S.plan).planPath, /^~\/\.claude\/plans\/[\w-]+\.md$/);
    const d = parseDialog(S.plan_narrow);
    assert.deepEqual([d.kind, d.planPath, d.answerable], ["plan", null, true]);
    assert.deepEqual(texts(d), ["Yes, and use auto mode", "Yes, manually approve edits"]);
    assert.equal(parseDialog(S.plan_narrow_selected).feedback.selected, true);
    assert.equal(parseDialog(S.plan_narrow_typed).feedback.typed, "make it shorter");
  });
  it("checkboxes and several questions are never answered by one digit", () => {
    for (const name of ["check", "check_ticked", "multi", "multi_ticked", "multi_review", "wrapped", "narrow_tabs"]) {
      const d = parseDialog(S[name]);
      assert.deepEqual([d.answerable, d.reason], [false, "dialog.multi"], name);
    }
  });
});

describe("Claude Code 2.1.353+: several questions on the screen", () => {
  it("the tabs, which are answered, and the ticked options", () => {
    const s = parseMultiScreen(S.multi_ticked);
    assert.deepEqual(s.tabs, [{ name: "Colour", done: true }, { name: "Fruits", done: true }, { name: "Reviewer", done: false }]);
    assert.deepEqual(s.options.filter((o) => o.checked).map((o) => o.text), ["Apple", "Plum"]);
    assert.deepEqual(s.options.at(-1).more, [], "the Next row is not part of the last option");
  });
  it("names that wrap in a narrow tab", () => {
    const s = parseMultiScreen(S.narrow_tabs);
    assert.deepEqual(s.tabs.map((t) => [t.name, t.done]),
      [["Badge colour", true], ["Fruit basket", false], ["The reviewer", false], ["Release name", false]]);
    assert.equal(s.question, "Fruit basket: Which fruits go in the basket?");
  });
  it("a typed answer that wraps, without the footer", () => {
    const o = parseMultiScreen(S.wrapped_typed).options.at(-1);
    assert.equal([o.text, ...o.more].join(" "), "a very long own answer that surely does not fit into one line of seventy columns at all");
  });
  it("the Submit tab lists the answers, a long one too", () => {
    assert.deepEqual(parseMultiScreen(S.multi_review).review.map((r) => r.answer), ["Red", "Apple, Plum", "Carol"]);
    const s = parseMultiScreen(S.wrapped_review);
    assert.deepEqual(s.review.map((r) => r.answer),
      ["a very long own answer that surely does not fit into one line of seventy columns at all", "Pear, Plum"]);
    assert.deepEqual(s.options.map((o) => [o.n, o.text]), [[1, "Submit answers"]]);
  });
  it("one question with checkboxes: its Submit row; a plain question is left to parseDialog", () => {
    assert.deepEqual(parseMultiScreen(S.check).submit, { selected: false });
    assert.deepEqual(parseMultiScreen(S.check).tabs, [{ name: "Fruits", done: false }]);
    assert.deepEqual(parseMultiScreen(S.check_submit).submit, { selected: true });
    assert.equal(parseMultiScreen(S.single), null);
    assert.equal(parseMultiScreen(S.bash), null);
  });
  it("an answered dialog above another one is not read", () => {
    assert.equal(parseMultiScreen([...S.multi, ...S.bash]), null);
  });
});

const QUESTIONS = [
  { question: "Which colour should the badge be?", header: "Colour", multiSelect: false, options: [
    { label: "Red", description: "Warm and loud" }, { label: "Green", description: "Calm" }, { label: "Blue", description: "Neutral" }] },
  { question: "Which fruits go in the basket?", header: "Fruits", multiSelect: true, options: [
    { label: "Apple", description: "Crunchy" }, { label: "Pear", description: "Soft" }, { label: "Plum", description: "Sour" }] },
  { question: "Who reviews it?", header: "Reviewer", multiSelect: false, options: [
    { label: "Alice", description: "Owns the module" }, { label: "Bob", description: "Knows the UI" }] }];

/** A tab that shows the next screen when the expected key comes; steps: [key, screen name]. */
function tab(first, steps, questions = QUESTIONS) {
  const dir = path.join(TMP, "projects", "-p");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SID}.jsonl`), JSON.stringify({ type: "assistant", message: { content: [
    { type: "tool_use", id: "toolu_n", name: "AskUserQuestion", input: { questions } }] } }) + "\n");
  const p = Object.create(InputMethods.prototype);
  for (const name of Object.getOwnPropertyNames(MultiQuestionMethods.prototype)) {
    if (name !== "constructor") p[name] = MultiQuestionMethods.prototype[name];
  }
  const keys = [];
  const sent = [];
  let screen = S[first];
  Object.assign(p, {
    settings: { agentSettings: { claude: { home: TMP } } }, t: (k) => k, answerPage: (_, m) => sent.push(m),
    checkTarget: async () => ({ tab: { leaf: {} }, state: { status: "waiting", agent: "claude" } }),
    screenLines: () => screen,
    ptyInput: async () => ({ write: (key) => { keys.push(key); if (steps[0]?.[0] === key) screen = S[steps.shift()[1]]; } }),
  });
  return { p, keys, sent };
}
const RIGHT = "\x1b[C";

describe("Claude Code 2.1.353+: answers from the card", () => {
  it("a permission and an option: one digit", async () => {
    for (const [screen, option, text] of [["bash", 1, "Yes"], ["bash", 4, "No"], ["single", 2, "Not now"]]) {
      const { p, keys, sent } = tab(screen, []);
      await p.answerDialog({}, { sessionId: SID, option, text });
      assert.deepEqual([sent[0].ok, keys], [true, [String(option)]], `${screen} ${text}`);
    }
  });
  it("an own answer: digit, text checked on the screen, Enter", async () => {
    const { p, keys, sent } = tab("single", [["3", "single_selected"], ["with a real card", "single_typed"]]);
    await p.answerDialog({}, { sessionId: SID, option: 3, text: "Type something else", feedback: "with a real card" });
    assert.deepEqual([sent[0].ok, keys], [true, ["3", "with a real card", "\r"]]);
  });
  it("plan feedback in a narrow tab", async () => {
    const { p, keys, sent } = tab("plan_narrow", [["3", "plan_narrow_selected"], ["make it shorter", "plan_narrow_typed"]]);
    await p.answerDialog({}, { sessionId: SID, option: 3, text: "Tell Claude what to change", feedback: "make it shorter" });
    assert.deepEqual([sent[0].ok, keys], [true, ["3", "make it shorter", "\r"]]);
  });
  it("several questions: the card gets them from the transcript, answerable from the start only", () => {
    const pending = { id: "toolu_n", questions: QUESTIONS };
    assert.equal(multiDialog(pending, parseMultiScreen(S.multi)).answerable, true);
    assert.equal(multiDialog(pending, parseMultiScreen(S.multi_ticked)).reason, "dialog.multiStarted");
  });
  const fruits = [QUESTIONS[1]];
  it("one question with checkboxes: ticks, → to Submit, Enter", async () => {
    const { p, keys, sent } = tab("check", [["1", "check_ticked"], [RIGHT, "check_submit"]], fruits);
    await p.answerMulti({}, { sessionId: SID, id: "toolu_n", answers: [{ options: [1, 3] }] });
    assert.deepEqual([sent[0].ok, keys], [true, ["1", "3", RIGHT, "\r"]]);
  });
  it("other boxes ticked than asked for, or no Submit row reached: Enter is not pressed", async () => {
    for (const [options, last] of [[[1], "check_submit"], [[1, 3], "check_ticked"]]) {
      const { p, keys, sent } = tab("check", [["1", "check_ticked"], [RIGHT, last]], fruits);
      await p.answerMulti({}, { sessionId: SID, id: "toolu_n", answers: [{ options }] });
      assert.equal(sent[0].reason, "input.multiStopped");
      assert.ok(!keys.includes("\r"));
    }
  });
});
