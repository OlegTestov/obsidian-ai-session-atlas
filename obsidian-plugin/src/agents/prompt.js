/**
 * A first prompt the agent reads as a prompt only: the catalog puts a space before a "-x" and
 * before a single word (a Codex or Claude subcommand such as "resume" or "update").
 */
export function plainPrompt(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  return text.startsWith(" ") || (!text.startsWith("-") && text.trim().split(/\s+/).length >= 2);
}
