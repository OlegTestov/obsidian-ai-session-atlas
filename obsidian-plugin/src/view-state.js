// Keep the persisted keys in sync with writeHash in web/js/core.js.
const SAVED_KEYS = new Set(["view", "am", "lc", "lf", "ws", "ag", "ad", "ap", "at", "aw", "agi"]);

export function catalogLayout(hash) {
  const params = new URLSearchParams(typeof hash === "string" ? hash.slice(1) : "");
  for (const key of new Set(params.keys())) {
    if (!SAVED_KEYS.has(key)) params.delete(key);
  }
  return params;
}

export function catalogHash(hash) {
  const params = catalogLayout(hash).toString();
  return params ? "#" + params : "";
}
