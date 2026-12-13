"""Where the agents keep their data: `~/.claude` (or `CLAUDE_CONFIG_DIR`) and `~/.codex` (or `CODEX_HOME`)."""
from __future__ import annotations

from . import agent_resolver, agents


def claude_dir() -> str:
    return agent_resolver.data_home(agents.CLAUDE)


def codex_dir() -> str:
    return agent_resolver.data_home(agents.CODEX)
