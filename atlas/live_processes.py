"""Process inventory and identity for live session adapters."""
from __future__ import annotations

import os
import subprocess
from datetime import datetime, timezone

MAX_ANCESTORS = 32
AGENT_FRESH_SECONDS = 90


def process_table() -> dict[int, tuple]:
    """pid → (ppid, start time, command, terminal). `TZ=UTC`: Claude Code writes `procStart` in UTC."""
    out = subprocess.run(["ps", "-axo", "pid=,ppid=,lstart=,tty=,command="], capture_output=True,
                         text=True, env=dict(os.environ, TZ="UTC", LC_ALL="C"), timeout=10, check=True).stdout
    table = {}
    for line in out.splitlines():
        parts = line.split(None, 8)          # pid, ppid, 5 lstart fields, terminal, command
        if len(parts) >= 8 and parts[0].isdigit() and parts[1].isdigit():
            table[int(parts[0])] = (int(parts[1]), " ".join(parts[2:7]),
                                    parts[8] if len(parts) > 8 else "", parts[7])
    return table


def process_start_iso(lstart: str | None) -> str | None:
    """Convert the UTC start time returned by the process table."""
    try:
        when = datetime.strptime(" ".join((lstart or "").split()), "%a %b %d %H:%M:%S %Y")
    except ValueError:
        return None
    return when.replace(tzinfo=timezone.utc).isoformat()


def _alive(pid: int, proc_start: str | None, table: dict) -> bool:
    """PIDs get reused: the start time must match too, otherwise it is another process."""
    if pid not in table:
        return False
    return proc_start is None or table[pid][1] == " ".join(proc_start.split())


def ancestors(pid: int, table: dict) -> list[int]:
    """Parent chain: the page uses it to find the terminal tab the session lives in."""
    chain, seen = [], {pid}
    current = table.get(pid, (0, ""))[0]
    while current > 1 and current not in seen and len(chain) < MAX_ANCESTORS:
        chain.append(current)
        seen.add(current)
        current = table.get(current, (0, ""))[0]
    return chain
