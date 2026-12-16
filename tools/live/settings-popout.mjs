// Part of the isolated settingsLayout scenario. Use real Notices with a synthetic
// tab and a private notice map so background polling cannot retire the fixture.
import assert from "node:assert/strict";
import { until } from "./obsidian-checks.mjs";

export async function checkPopoutNotices(main, settings) {
  assert.notEqual(settings, main, "Settings must be a separate window");
  const probe = await main.evaluateHandle(() => {
    const plugin = app.plugins.plugins["session-atlas"];
    return Object.assign(Object.create(plugin), {
      settings: { ...plugin.settings, systemNotify: false },
      openNotices: new Map(), actions: [],
      tabForSession: async () => ({ pid: 123, leaf: {} }),
      actOnTab(...args) { this.actions.push(args); },
    });
  });
  const title = "Atlas popout fixture";
  const notice = page => page.locator(".session-atlas-notice", { hasText: title });
  const show = async hold => {
    await settings.bringToFront();
    await until("Settings to own the active document", () => main.evaluate(() =>
      window.activeDocument === app.setting.modalEl.ownerDocument && window.activeDocument !== document));
    await probe.evaluate(async (plugin, { title, hold }) => {
      plugin.settings.noticeHold = hold;
      await plugin.notifyWaiting({ session_id: "popout", title, activity: "waiting" });
    }, { title, hold });
    assert.equal(await notice(settings).count(), 0, "agent notice leaked into Settings");
    await notice(main).waitFor({ state: "visible", timeout: 5000 });
  };
  try {
    await show("sticky");
    await notice(main).locator(".session-atlas-notice-close").click();
    await notice(main).waitFor({ state: "detached" });
    assert.deepEqual(await probe.evaluate(plugin => plugin.actions), []);
    await show("sticky");
    await notice(main).click();
    await notice(main).waitFor({ state: "detached" });
    assert.deepEqual(await probe.evaluate(plugin => plugin.actions), [["focus-tab", 123, title]]);
    // A native notice stays visible while hovered after the previous click.
    await main.mouse.move(10, 10);
    await show("10");
    await notice(main).waitFor({ state: "detached", timeout: 15000 });
  } finally {
    await probe.evaluate(plugin => plugin.dropStaleNotices([]));
    await probe.dispose();
  }
}
