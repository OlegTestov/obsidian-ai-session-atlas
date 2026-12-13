import { createHash } from "crypto";
import { launchBinding } from "./term-launch";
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
    const workspace = this.app?.workspace;
    let attempts;
    if (workspace) {
      const byWorkspace = window.__sessionAtlasLaunchAttempts ??= new WeakMap();
      if (!byWorkspace.has(workspace)) byWorkspace.set(workspace, new Map());
      attempts = byWorkspace.get(workspace);
    } else attempts = this.catalogAttempts ??= new Map();
    const result = (ok, instance) => {
      const leaf = this.app?.workspace?.getLeavesOfType?.(AGENT_VIEW_TYPE)
        ?.find(item => item.getViewState?.()?.state?.instance === instance);
      const binding = launchBinding(leaf?.view);
      return { ok: ok === true && binding?.status !== "failed", instance, status: binding?.status || (ok ? "allocated" : "failed"),
        ...(binding?.sessionId ? { sessionId: binding.sessionId } : {}) };
    };
    if (data.type === "check-launch") {
      if (wantsReply && validAttempt) {
        const prior = attempts.get(data.attempt);
        if (prior) void prior.then(({ok, instance}) => report(result(ok, instance))).catch(() => {});
        else report({ok:false, unknown:true});
      }
      return;
    }
    const managed = Object.hasOwn(data, "launch");
    const request = managed ? data.launch : data.command;
    if (!managed && (typeof request !== "string" || !request)) {
      if (wantsReply) report({ ok: false, status: "failed" });
      return;
    }
    const open = onOpened => this.openCommandInTerminal(managed && typeof request === "string" ? null : request, data.cwd, data.title, onOpened, data.attempt, data.waitForReady === true);
    if (!validAttempt) {
      let instance;
      const opened = open(id => { instance = id; });
      if (wantsReply) void Promise.resolve(opened).then(ok => report(result(ok, instance)), () => report({ok:false})).catch(() => {});
      return;
    }
    if (!attempts.has(data.attempt)) {
      const pending = Promise.resolve().then(() => new Promise(resolve => {
        let instance;
        const opened = open(id => {
          instance = id;
          if (!data.waitForReady) resolve({ ok: true, instance });
        });
        Promise.resolve(opened).then(ok => resolve({ ok, instance }), () => resolve({ok:false}));
      })).catch(() => ({ok:false}));
      attempts.set(data.attempt, pending);
    }
    if (wantsReply) void attempts.get(data.attempt).then(({ok, instance}) => report(result(ok, instance))).catch(() => {});
  }
}

export { WorkspaceHostMethods };
