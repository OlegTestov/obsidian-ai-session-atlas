// Shared by the live Obsidian harness and tests using fixture pages.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Hide only the overlay for the duration of a layout or pixel capture.
export const captureStyle = ":root { --atlas-test-banner: none; }";

export async function until(what, fn, { timeout = 30000, every = 300 } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await sleep(every);
  }
  throw new Error(`timed out waiting for ${what}: ${last && last.message ? last.message : JSON.stringify(last)}`);
}

export async function requireAppVersion(page, minimum) {
  // The running update sets Obsidian's apiVersion from this IPC response on desktop.
  const version = await page.evaluate(() => window.require("electron").ipcRenderer.sendSync("version"));
  const actual = version?.split(".").map(Number);
  const required = minimum.split(".").map(Number);
  const firstDifference = required.findIndex((part, i) => part !== actual?.[i]);
  if (!actual?.length || actual.some(part => !Number.isInteger(part)) ||
      firstDifference !== -1 && !(actual[firstDifference] > required[firstDifference])) {
    throw new Error(`Running Obsidian ${version || "(unknown)"} requires an update to ${minimum} or newer for Atlas settings. ` +
      "Set LIVE_OBSIDIAN_ASAR to the fixture copy of a supported Obsidian update archive.");
  }
}
