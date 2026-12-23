import { activeDomGolden, activeDomProjection, captureHead, referenceTimezone } from "./active-golden.mjs";
import { api, expect, ids, run, test } from "./fixtures.mjs";
import { PHRASES } from "./corpus.mjs";

test.use({ timezoneId: referenceTimezone(run.now) });

const placeholderPid = 5301;
const pendingPid = 5302;
const pendingId = "pending-codex-5302-Sun-Nov-1-10:00:00-2026";
const question = { kind: "question", title: "Choose an approach", question: "Which queue?",
  options: [{ n: 1, text: "Fast" }, { n: 2, text: "Safe" }, { n: 3, text: "Chat about this" }], answerable: true };
const multi = { kind: "multi", id: "fixture-questions", title: "Several questions", answerable: true,
  questions: ["Color", "Size"].map(header => ({ header, question: "Choose " + header, options: [
    { label: "First", description: "First choice" }, { label: "Second", description: "Second choice" },
  ] })) };
const permission = { agent: "codex", kind: "permission", title: "Run the fixture command?",
  options: [{ n: 1, text: "Yes" }, { n: 2, text: "No" }], answerable: true };

if (!captureHead) test("Active reports failed sources before the first good poll and after stale cards expire",
  async ({ page, open, lang }) => {
    const snapshot = await api("/api/active?codex_usage=1", lang);
    const sessions = snapshot.sessions;
    snapshot.sessions = [];
    snapshot.poll_health = { claude: false, codex: false };
    await page.route(/\/api\/active(\?|$)/, route => route.fulfill({ json: snapshot }));
    await open("active");
    const grid = page.locator("#active-grid");
    const notices = grid.locator(".poll-unavailable");
    const unavailable = agent => lang === "ru" ? `${agent}: не удалось обновить активные сессии.`
      : `${agent}: could not refresh active sessions.`;
    const refresh = () => page.evaluate(() => window.loadActive());
    await expect(notices).toHaveText([unavailable("Claude Code"), unavailable("Codex")]);
    await expect(grid.locator(".empty:not(.poll-unavailable)")).toHaveCount(0);

    snapshot.sessions = sessions;
    snapshot.poll_health = { claude: true, codex: true };
    await refresh();
    await expect(grid.locator(".acard")).toHaveCount(2);
    await expect(notices).toHaveCount(0);

    snapshot.poll_health.claude = false;
    snapshot.sessions = sessions.map(s => s.agent === "claude" ? { ...s, stale: true, eligibility: {} } : s);
    await refresh();
    await expect(notices).toHaveText([unavailable("Claude Code")]);
    await expect(grid.locator(".acard")).toHaveCount(2);
    snapshot.sessions = sessions.filter(s => s.agent === "codex");
    await refresh();
    await expect(notices).toHaveText([unavailable("Claude Code")]);
    await expect(grid.locator(".acard")).toHaveCount(1);

    snapshot.poll_health.claude = true;
    await refresh();
    await expect(notices).toHaveCount(0);
    await expect(grid.locator(".acard")).toHaveCount(1);
  });

test("Active sections, dialogs and screen states match HEAD", async ({ page, lang, t }) => {
  test.setTimeout(60_000);
  await page.clock.install({ time: run.now });
  const snapshot = await api("/api/active?codex_usage=1", lang);
  const codex = snapshot.sessions.find(s => s.session_id === ids.codexLive);
  const claude = snapshot.sessions.find(s => s.session_id === ids.claudeLive);
  const at = new Date(run.now - 3 * 60_000).toISOString();
  Object.assign(claude, { status: "waiting", activity: "waiting", waiting_for: "question" });
  snapshot.sessions.push({ session_id: pendingId, agent: "codex", pending: true, status: "idle",
    pid: 5303, ancestors: [pendingPid], cwd: run.root, eligibility: { reply: true, terminal: true } });
  snapshot.background_jobs = [{ job_id: "abcd1234", session_id: ids.claudeMain, agent: "claude",
    title: "Fixture background job", status: "busy", cwd: run.root, last_message_at: at }];
  snapshot.recent_closed = [{ session_id: ids.claudeMain, agent: "claude", title: "Fixture recently closed",
    human_turns: 2, cwd_last: run.root, last_activity_at: at }];
  const tabs = [{ ptyPid: run.pids.claude.shell, agent: "claude" },
    { ptyPid: run.pids.codex.shell, agent: "codex", screen: "idle" },
    { ptyPid: pendingPid, agent: "codex", screen: "idle" },
    { ptyPid: placeholderPid, agent: "opencode", title: "Fixture OpenCode tab", cwd: run.root,
      launchState: "verified" }];
  await page.route(/\/api\/active(\?|$)/, route => route.fulfill({ json: snapshot }));
  await page.route(/\/api\/active\/(?:feed|plan)(?:\?|\/|$)/, route => route.fulfill({ json: { turns: [] } }));
  const host = run.base + "/active-reference.host";
  await page.route(host, route => route.fulfill({ contentType: "text/html", body: `
    <iframe src="/?lang=${lang}#view=active&am=full" style="width:100%;height:95vh;border:0"></iframe>
    <script>
      window.tabs = ${JSON.stringify(tabs)};
      window.dialogs = ${JSON.stringify({ [ids.claudeLive]: question, [ids.codexLive]: permission })};
      const held = [{ptyPid:${placeholderPid}, title:"Held record for the placeholder"}];
      window.tabsReply = () => document.querySelector("iframe").contentWindow.postMessage({
        source:"session-atlas-host", type:"tabs", tabs:window.tabs, held, health:{ok:true}
      }, location.origin);
      window.addEventListener("message", e => {
        if (e.data.source !== "session-atlas") return;
        const { type, sessionId, ptyPid } = e.data;
        if (type === "list-tabs") window.tabsReply();
        if (type === "read-dialog" && window.dialogs[sessionId]) e.source.postMessage({
          source:"session-atlas-host", type:"dialog", sessionId, ptyPid, dialog:window.dialogs[sessionId]
        }, location.origin);
      });
    </script>` }));
  await page.goto(host);
  const frame = page.frameLocator("iframe");
  const grid = frame.locator("#active-grid");
  const cards = grid.locator(".acard");
  const card = id => cards.and(grid.locator(`[data-id="${id}"]`));
  const placeholder = grid.locator(".open-code .opencode-tab");
  await expect(cards).toHaveCount(4);
  await expect(placeholder).toHaveAttribute("data-id", "opencode-tab-" + placeholderPid);
  await expect(placeholder.locator(".pin")).toHaveCount(0);
  await expect(placeholder.getByRole("button")).toHaveCount(2);
  for (const button of await placeholder.getByRole("button").all()) await expect(button).toBeDisabled();
  await expect(card(ids.claudeLive).locator(".dialog")).toContainText("Choose an approach");
  // Load the conversation in its original section before the host moves the card.
  await card(ids.codexLive).locator(".card-view-body").scrollIntoViewIfNeeded();
  await expect(card(ids.codexLive).locator(".queued")).toContainText(PHRASES.codexQueued);
  await page.evaluate(() => {
    window.tabs.find(tab => tab.agent === "codex").screen = "waiting";
    window.tabsReply();
  });
  await expect(card(ids.codexLive).locator(".dialog")).toContainText("Run the fixture command?");
  await expect(card(ids.codexLive).locator(".queued")).toContainText(PHRASES.codexQueued);
  await expect(card(pendingId)).toHaveClass(/pending/);
  await expect(grid.locator(".background .crow")).toContainText("Fixture background job");
  await expect(grid.locator(".closed .crow")).toContainText("Fixture recently closed");
  const header = frame.locator("#header-limits");
  await expect(header).toHaveAttribute("title", new RegExp(t.codexLive));
  const sections = await grid.locator(":scope > section").evaluateAll(nodes => nodes.map(node => ({
    class: node.className,
    heading: node.querySelector("h3").textContent,
    hint: node.querySelector("h3").title,
    rows: [...node.querySelectorAll(".crow")].map(row => ({
      text: row.textContent, buttons: [...row.querySelectorAll("button")].map(b => ({ text: b.textContent, title: b.title })),
    })),
  })));
  await activeDomGolden("sections-" + lang, cards, header, run.root, { sections });
  if (!captureHead) expect(sections.filter(s => s.class === "asec all").map(s => s.heading.replace(/\D/g, ""))).toEqual(["21"]);

  await page.evaluate(({ id, multi, codexId }) => {
    window.dialogs[id] = multi;
    window.tabs.find(tab => tab.agent === "codex").screen = "idle";
    delete window.dialogs[codexId];
    window.tabsReply();
  }, { id: ids.claudeLive, multi, codexId: ids.codexLive });
  await expect(card(ids.codexLive).locator(".state")).toHaveText(t.working);
  await expect(card(ids.claudeLive).locator(".dialog.multi")).toContainText("Several questions", { timeout: 12_000 });
  await activeDomGolden("multi-and-codex-screen-" + lang, cards, header, run.root);

  // The stale projection keeps the last healthy content and disables its native controls.
  // During capture this is only the healthy reference because HEAD has no stale wire state.
  const baseline = await activeDomGolden("stale-card-baseline-" + lang, card(ids.codexLive), header, run.root);
  if (captureHead) return;
  Object.assign(codex, { stale: true, eligibility: {} });
  snapshot.poll_health.codex = false;
  await frame.locator("body").evaluate(() => window.loadActive());
  const staleCard = card(ids.codexLive);
  await expect(staleCard.locator(".state")).toContainText(/stale|данные устарели/);
  await expect(staleCard.locator(".answer textarea")).toBeDisabled();
  await expect(staleCard.locator(".stop")).toHaveCount(0);
  await expect(staleCard.locator(".card-head-actions .primary")).toBeDisabled();
  const staleLabel = lang === "ru" ? "данные устарели" : "stale";
  const unavailable = lang === "ru" ? "Источник недоступен. Показано последнее известное состояние."
    : "The live source is unavailable. Showing the last known state.";
  const fromHead = baseline.cards[0];
  fromHead.content = fromHead.content.map(text => text === t.working ? text + " · " + staleLabel : text);
  fromHead.controls = fromHead.controls.filter(control => !control.class.startsWith("stop ")).map(control => {
    if (control.tag === "TEXTAREA") return { ...control, disabled: true, placeholder: unavailable };
    if (["primary hico", "hico", "icon clip", "icon send"].includes(control.class)) {
      return { ...control, disabled: true };
    }
    return control;
  });
  expect(await activeDomProjection(staleCard, header, run.root)).toEqual(baseline);
});
