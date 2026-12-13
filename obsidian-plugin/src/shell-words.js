export const AND = Symbol("&&");

/** POSIX quoting, the same as shlex.quote on the server. */
export function shellQuote(text) {
  const s = String(text);
  return /^[A-Za-z0-9@%+=:,./_-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\"'\"'") + "'";
}

/**
 * Command words in shlex.quote format: '…', "'" inside, safe characters and "&&".
 * Anything else (;, |, $, backticks, \) gives null: such a command is not parsed.
 */
export function shellWords(text) {
  const out = [];
  let cur = null;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === " ") {
      if (cur !== null) { out.push(cur); cur = null; }
      i++;
    } else if (c === "'") {
      const j = text.indexOf("'", i + 1);
      if (j < 0) return null;
      cur = (cur || "") + text.slice(i + 1, j);
      i = j + 1;
    } else if (c === '"') {
      const j = text.indexOf('"', i + 1);
      if (j < 0) return null;
      const inner = text.slice(i + 1, j);
      if (/[\\$`]/.test(inner)) return null;
      cur = (cur || "") + inner;
      i = j + 1;
    } else if (c === "&" && cur === null && text.slice(i, i + 3) === "&& ") {
      out.push(AND);
      i += 2;
    } else if (/[A-Za-z0-9@%+=:,./_-]/.test(c)) {
      cur = (cur || "") + c;
      i++;
    } else {
      return null;
    }
  }
  if (cur !== null) out.push(cur);
  return out;
}

