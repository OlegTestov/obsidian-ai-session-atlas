"""The checked-in adapter lists must match the registry used by source builds."""
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_checked_in_registry_artifacts_are_current(tmp_path):
    subprocess.run(["node", str(ROOT / "tools/agent_registry.mjs"), str(ROOT / "atlas/agents.json"), str(tmp_path)],
                   check=True)
    for artifact in ("obsidian-plugin/scripts/agent-kinds.zsh", "obsidian-plugin/src/agents/index.js"):
        assert (ROOT / artifact).read_bytes() == (tmp_path / artifact).read_bytes(), "Run npm run gen"
