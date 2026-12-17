// A separate server keeps Antigravity transfers away from the shared corpus.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { expect, test } from "./fixtures.mjs";
import { antigravity, assertNativeCopy, seed } from "./antigravity-corpus.mjs";

async function withCatalog(page, check) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "atlas-antigravity-e2e-")));
  const python = process.env.E2E_PYTHON || "/usr/bin/python3";
  const cwd = path.join(root, "Workspace with spaces");
  const listener = net.createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const env = { ...process.env, HOME: root, ATLAS_HOME: path.join(root, "atlas"),
    ATLAS_PROJECTS_ROOT: path.join(root, "claude"), ATLAS_CODEX_HOME: path.join(root, "codex"),
    ATLAS_OPENCODE_HOME: path.join(root, "opencode"), ATLAS_OPENCODE_BIN: "", ATLAS_CODEX_BIN: "",
    ATLAS_ANTIGRAVITY_HOME: path.join(root, ".gemini/antigravity-cli") };
  let server;
  try {
    const sources = JSON.parse(execFileSync(python, ["-c", seed + `
from tests import xresume_corpus as x
x.write_claude(str(Path(home) / "claude"), str(work))
x.write_codex(str(Path(home) / "codex"), str(work))
print(json.dumps(dict(claude=x.CLAUDE_ID, codex=x.CODEX_ID)))
`, root, antigravity], { env, encoding: "utf8" }));
    server = spawn(python, ["-m", "atlas.cli", "serve", "--port", String(port)], { stdio: "ignore", env });
    const base = `http://127.0.0.1:${port}`;
    await expect.poll(async () => {
      try { return (await (await fetch(base + "/api/index-status")).json()).sessions; }
      catch { return 0; }
    }, { timeout: 15000 }).toBe(3);
    await check({ base, cwd, sources, root, python });
    // Stop the catalog's background refresh before taking its private server offline.
    await page.close();
  } finally {
    if (server?.exitCode === null) {
      server.kill();
      await once(server, "exit");
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function embedded(page, lang, base, sid) {
  const host = base + "/test-antigravity";
  await page.route(host, route => route.fulfill({ contentType: "text/html", body: `
    <script>
    window.launches = [];
    window.addEventListener("message", e => {
      const d = e.data;
      if (d.source !== "session-atlas") return;
      if (d.type === "resume") window.launches.push(d);
      if (d.type === "list-tabs") e.source.postMessage({ source: "session-atlas-host", type: "tabs",
        agents: { claude: true, codex: true, opencode: true, antigravity: true }, tabs: [], health: { ok: true } }, "*");
      if (d.launchRequest) e.source.postMessage({ source: "session-atlas-host", type: "launch-result",
        request: d.launchRequest, ok: true }, "*");
    });
    </script>
    <iframe style="width:95vw;height:95vh" src="/?lang=${lang}#s=${sid}"></iframe>` }));
  await page.goto(host);
  return page.frameLocator("iframe");
}

test("Antigravity resumes directly and transfers a copy to Claude Code", async ({ page, lang }) => {
  await withCatalog(page, async ({ base, cwd, root }) => {
    const frame = await embedded(page, lang, base, antigravity);
    const launches = () => page.evaluate(() => window.launches.map(msg => msg.launch));
    await expect(frame.locator("#card .sub .agent-badge")).toHaveText("Antigravity");
    await frame.locator("#bar > .primary").click();
    await expect.poll(launches).toMatchObject([{ agent: "antigravity", sessionId: antigravity, mode: "resume", cwd }]);
    await expect(frame.locator("#modal")).toBeHidden();

    await frame.locator("#rw-button").click();
    const items = frame.locator("#rw-menu .rw-item");
    await expect(items).toHaveCount(4);
    const labels = await items.evaluateAll(nodes => Object.fromEntries(
      nodes.map(n => [n.dataset.agent, n.querySelector(".rw-name").textContent.trim()])));
    expect(labels).toEqual({ claude: "Claude Code", codex: "Codex", opencode: "OpenCode", antigravity: "Antigravity" });
    await frame.locator('#rw-menu [data-agent="claude"]').click();
    await expect.poll(launches).toHaveLength(2);
    const copy = (await launches())[1];
    expect(copy).toMatchObject({ agent: "claude", mode: "resume", cwd });
    expect(copy.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(copy.sessionId).not.toBe(antigravity);
    await expect(frame.locator("#modal")).toBeHidden();
    const transcript = path.join(root, "claude", cwd.replace(/[^A-Za-z0-9]/g, "-"), copy.sessionId + ".jsonl");
    expect(fs.readFileSync(transcript, "utf8")).toContain("Antigravity fixture question");
  });
});

for (const source of ["claude", "codex"]) {
  test("embedded Resume with Antigravity opens native history directly from " + source, async ({ page, lang }) => {
    await withCatalog(page, async ({ base, cwd, sources, python, root }) => {
      const sid = sources[source];
      const frame = await embedded(page, lang, base, sid);
      const modal = frame.locator("#modal");
      await modal.evaluate(el => {
        window.modalChanges = 0;
        new MutationObserver(() => window.modalChanges++).observe(el, { attributeFilter: ["open"] });
      });
      await frame.locator("#rw-button").click();
      const response = page.waitForResponse(base + "/api/resume-with");
      await frame.locator('#rw-menu [data-agent="antigravity"]').click();
      const result = await (await response).json();
      expect(result.converted).toBe(true);
      const sessionId = result.session_id;
      await expect.poll(() => page.evaluate(() => window.launches)).toEqual([expect.objectContaining({
        session_id: sessionId, cwd, waitForReady: true, command: `cd '${cwd}' && agy --conversation ${sessionId}`,
        launch: { agent: "antigravity", mode: "resume", cwd, sessionId },
      })]);
      await expect(modal).toBeHidden();
      expect(await modal.evaluate(() => window.modalChanges)).toBe(0);
      const steps = assertNativeCopy(python, root, sessionId, sid);
      expect(steps.some(s => s.type === "USER_INPUT" && s.content.includes("EARLY-PROMPT-MARKER"))).toBe(true);
      expect(steps.some(s => s.type === "PLANNER_RESPONSE" && s.content.includes("REPLY-MARKER"))).toBe(true);
    });
  });
}

test("outside Obsidian Antigravity previews the copy before showing its resume command", async ({ page, lang }) => {
  await withCatalog(page, async ({ base, cwd, sources, python, root }) => {
    await page.goto(`${base}/?lang=${lang}#s=${sources.claude}`);
    const writes = [];
    page.on("request", req => {
      if (req.url() === base + "/api/resume-with") writes.push(req.postDataJSON());
    });
    await page.locator("#rw-button").click();
    await page.locator('#rw-menu [data-agent="antigravity"]').click();
    await expect(page.locator("#m-note")).toContainText("Antigravity");
    await expect(page.locator("#m-ok")).toBeVisible();
    expect(writes).toEqual([]);
    const response = page.waitForResponse(base + "/api/resume-with");
    await page.locator("#m-ok").click();
    const result = await (await response).json();
    expect(result.converted).toBe(true);
    expect(writes).toEqual([{ session_id: sources.claude, agent: "claude", target_agent: "antigravity", confirmed: true }]);
    await expect(page.locator("#m-body")).toHaveText(`cd '${cwd}' && agy --conversation ${result.session_id}`);
    await expect(page.locator("#m-ok")).toBeHidden();
    assertNativeCopy(python, root, result.session_id, sources.claude);
  });
});
