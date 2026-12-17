"""Keep only bounded, display-ready excerpts in memory, never the parsed transcript."""
from __future__ import annotations

import os
from functools import lru_cache

# The request is shown as is: line breaks in it carry meaning (lists, tables).
# But the length is limited: full requests are read in their own card block.
QUOTE_LIMIT = 900


def trim_quote(text: str, limit: int = QUOTE_LIMIT) -> str:
    """Collapses blank lines and cuts at a line boundary, keeping the line breaks."""
    lines = [ln.rstrip() for ln in (text or "").splitlines()]
    kept: list[str] = []
    for line in lines:
        if not line and (not kept or not kept[-1]):
            continue
        kept.append(line)
    out = "\n".join(kept).strip()
    if len(out) <= limit:
        return out
    head = out[:limit]
    edge = head.rfind("\n")
    # Cut at a line boundary only if it is near the end: otherwise one long line
    # cuts the whole excerpt back to the previous paragraph.
    if edge > limit * 0.7:
        head = head[:edge]
    return head.rstrip() + " …"


def read(parser, source, sid, paths):
    # The index may lag behind a live file. Include every selected ancestor, even for a tiny head.
    stamps = []
    for path in paths:
        st = os.stat(path)
        stamps.append((st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns))
    return _cached(parser, source, sid, tuple(stamps))


@lru_cache(maxsize=64)
def _cached(parser, source, sid, stamps):
    return excerpt(parser(source, sid))


def excerpt(facts):
    tail = facts.assistant_text[-1] if facts.assistant_text else ""
    summary = facts.summaries[-1] if facts.summaries else None
    if summary:
        # The preamble is the same in all summaries and is not worth card space.
        marker = "Summary:"
        if marker in summary[:400]:
            summary = summary.split(marker, 1)[1].lstrip()
    return {
        "last_prompt": trim_quote(facts.user_text[-1]) if facts.user_text else None,
        "last_answer": " ".join(tail.split())[:600],
        "compaction_summary": " ".join(summary.split())[:900] if summary else None,
        "compactions": len(facts.summaries),
        "files": len(set(facts.raw_files)),
        "commands": len(facts.commands),
    }
