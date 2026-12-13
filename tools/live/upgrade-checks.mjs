import assert from "node:assert/strict";

export function assertPromptDelivery(deliveries, input, pid, prompt) {
  assert.deepEqual(deliveries, [{ pid, prompt }]);
  assert.ok(input.every(row => row.pid === pid));
  assert.deepEqual(Buffer.concat(input.map(row => Buffer.from(row.hex, "hex"))), Buffer.from(prompt + "\r"));
}

export function catalogBuildMatches(health, { payloadVersion }) {
  return health.app === "session-atlas" && health.version === payloadVersion;
}

export async function observeStaleLaunch() {
  const p = window.app.plugins.plugins["session-atlas"];
  await p.openAtlas();
  const view = p.app.workspace.getLeavesOfType("session-atlas")[0].view;
  const retained = document.querySelector("#upgrade-old-catalog");
  const source = retained.contentWindow;
  const handle = p.handleMessage;
  window.__staleLaunch = null;
  p.handleMessage = function (event) {
    if (event.source !== source || event.data?.type !== "new-session") return handle.call(this, event);
    const frame = view.frame;
    const launch = this.handleCatalogLaunch;
    const observer = new MutationObserver(() => {});
    observer.observe(window.activeDocument ?? document, { childList: true, subtree: true });
    let dispatched = 0;
    this.handleCatalogLaunch = () => { dispatched++; };
    // Associate the stale document only during its launch request.
    view.frame = retained;
    try {
      handle.call(this, event);
      const notices = observer.takeRecords().flatMap(record => Array.from(record.addedNodes))
        .filter(node => node.matches?.(".notice-message")).map(node => node.textContent);
      window.__staleLaunch = { notices, dispatched, expected: this.t("server.pageReload") };
    } finally {
      observer.disconnect();
      this.handleCatalogLaunch = launch;
      this.handleMessage = handle;
      view.frame = frame;
    }
  };
}
