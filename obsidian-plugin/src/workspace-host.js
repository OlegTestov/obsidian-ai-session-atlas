import { createHash } from "crypto";
import { AGENT_VIEW_TYPE, HOST_SOURCE } from "./constants";

const ATTEMPT_ID = /^[A-Za-z0-9_-]{1,80}$/;

class WorkspaceHostMethods {
  workspaceHost() {
    const vault = this.app?.vault?.adapter && this.getVaultPath();
    return vault ? createHash("sha256").update(vault).digest("hex") : this.hostId();
  }

  workspaceInstances() {
    return this.app.workspace.getLeavesOfType(AGENT_VIEW_TYPE).flatMap(leaf => {
      const id = leaf.getViewState?.()?.state?.instance;
      return typeof id === "string" && id ? [id] : [];
    });
  }

  handleCatalogLaunch(event) {
    const { data, source } = event;
    const report = result => source?.postMessage({
      source: HOST_SOURCE, type: "launch-result", request: data.launchRequest, ...result,
    }, this.atlasOrigin());
    const wantsReply = typeof data.launchRequest === "string" && data.launchRequest.length <= 80;
    const validAttempt = typeof data.attempt === "string" && ATTEMPT_ID.test(data.attempt);
    const attempts = this.catalogAttempts ??= new Map();
    if (data.type === "check-launch") {
      if (wantsReply && validAttempt) {
        const prior = attempts.get(data.attempt);
        if (prior) void prior.then(report).catch(() => {});
        else report({ok:false, unknown:true});
      }
      return;
    }
    if (typeof data.command !== "string" || !data.command) return;
    const open = onOpened => this.openCommandInTerminal(data.command, data.cwd, data.title || "Claude", onOpened);
    if (!validAttempt) {
      let instance;
      const opened = open(id => { instance = id; });
      if (wantsReply) void Promise.resolve(opened).then(ok => report({ok:ok === true, instance}), () => report({ok:false})).catch(() => {});
      return;
    }
    if (!attempts.has(data.attempt)) {
      const pending = Promise.resolve().then(() => new Promise(resolve => {
        let instance;
        const opened = open(id => {
          instance = id;
          if (!data.waitForReady) resolve({ok:true, instance});
        });
        Promise.resolve(opened).then(ok => resolve({ok:ok === true, instance}), () => resolve({ok:false}));
      })).catch(() => ({ok:false}));
      attempts.set(data.attempt, pending);
    }
    if (wantsReply) void attempts.get(data.attempt).then(report).catch(() => {});
  }
}

export { WorkspaceHostMethods };
