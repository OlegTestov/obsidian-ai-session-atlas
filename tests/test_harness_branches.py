"""Track harness-specific branches and values across the four runtimes."""
from __future__ import annotations

import ast
import io
import re
import tokenize
from collections import Counter
from pathlib import Path

from atlas import agents

ROOT = Path(__file__).resolve().parents[1]
ALLOW = ROOT / "tests" / "fixtures" / "harness-branches.tsv"
KINDS = set(agents.all())
CONSTANTS = {kind.upper().replace("-", "_") for kind in KINDS}
KIND_TOKEN = "|".join(map(re.escape, sorted(KINDS)))
SQL_KIND = re.compile(r"""(['"])(""" + KIND_TOKEN + r""")\1""")


def native_module(module):
    return any(module == name or module.startswith(name + "_") for kind in KINDS
               for name in (kind.replace("-", "_"), "agent_" + kind.replace("-", "_")))


JS_NATIVE = {f"{kind}.js" for kind in KINDS}
ZSH_NATIVE = {f"agent-{kind}.zsh" for kind in KINDS}
JS_TOKENS = re.compile(r"""//[^\n]*|/\*[\s\S]*?\*/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:"""
                       + KIND_TOKEN + r""")`|[A-Za-z_$][\w$]*""")
JS_KIND = re.compile(
    r"(?:^|_)(?i:" + KIND_TOKEN + r")(?=$|[_A-Z0-9])|(?:"
    + "|".join(re.escape(kind[0].upper() + kind[1:]) for kind in sorted(KINDS) if kind != "opencode")
    + r"|Open[Cc]ode)(?=$|[_A-Z0-9])"
)
ZSH_TOKENS = re.compile(r"""#[^\n]*|"(?:\\.|[^"\\])*"|'[^']*'|[\w./-]+""")


def _kind(node):
    if isinstance(node, ast.Constant):
        return isinstance(node.value, str) and node.value in KINDS
    if isinstance(node, ast.Name):
        return node.id in CONSTANTS
    if isinstance(node, ast.Attribute):
        return node.attr in CONSTANTS
    if isinstance(node, (ast.Tuple, ast.List, ast.Set)):
        return any(_kind(child) for child in node.elts)
    return False


def references(source, *, shared=True):
    tree = ast.parse(source)
    counted = set()
    for node in ast.walk(tree):
        if not isinstance(node, ast.Compare) or not any(_kind(item) for item in [node.left, *node.comparators]):
            continue
        counted.update(ast.walk(node))
        segment = ast.get_source_segment(source, node)
        tokens = tokenize.generate_tokens(io.StringIO("(" + segment + ")").readline)
        yield " ".join(tok.string for tok in tokens if tok.type not in {
            tokenize.NL, tokenize.NEWLINE, tokenize.COMMENT, tokenize.ENDMARKER,
        })[2:-2]
    if shared:
        for node in ast.walk(tree):
            if node in counted:
                continue
            if isinstance(node, (ast.ImportFrom, ast.Import)):
                module = (node.module or "") if isinstance(node, ast.ImportFrom) else ""
                names = [module] if module and module != "atlas" else [name.name for name in node.names]
                for name in names:
                    parts = name.split(".")
                    if parts[0] == "atlas":
                        parts = parts[1:]
                    if parts and native_module(parts[0]):
                        yield "import " + parts[0]
            elif isinstance(node, ast.Attribute) and node.attr in CONSTANTS:
                yield ast.get_source_segment(source, node)
            elif isinstance(node, ast.Constant) and isinstance(node.value, str):
                if node.value in KINDS:
                    yield repr(node.value)
                else:
                    for match in SQL_KIND.finditer(node.value):
                        yield "SQL " + repr(match[2])


def token_references(source, *, shell=False):
    tokens = ZSH_TOKENS if shell else JS_TOKENS
    for match in tokens.finditer(source):
        token = match[0]
        identifier = not shell and not token.startswith(("/", '"', "'", "`")) and JS_KIND.search(token)
        if token.strip("\"'`") in KINDS or identifier:
            start = source.rfind("\n", 0, match.start()) + 1
            end = source.find("\n", match.end())
            yield " ".join(source[start:end if end >= 0 else len(source)].split())


def inventory():
    for path in (ROOT / "atlas").rglob("*.py"):
        yield from ((path.relative_to(ROOT).as_posix(), branch) for branch in
                    references(path.read_text(encoding="utf-8"), shared=not native_module(path.stem)))
    for folder, pattern in (("obsidian-plugin/src", "*.js"), ("web/js", "*.js"),
                            ("obsidian-plugin/scripts", "*.zsh")):
        for path in (ROOT / folder).rglob(pattern):
            if ((path.parent.name == "agents" and path.name in JS_NATIVE)
                    or path.name in ZSH_NATIVE or path.name == "agent-kinds.zsh"):
                continue
            yield from ((path.relative_to(ROOT).as_posix(), branch) for branch in
                        token_references(path.read_text(encoding="utf-8"), shell=pattern == "*.zsh"))


def test_harness_references_match_allowlist():
    actual = Counter(inventory())
    allowed = Counter()
    for line in ALLOW.read_text(encoding="utf-8").splitlines():
        if line.startswith("#"):
            continue
        path, branch, reason = line.split("\t")
        assert reason.strip()
        allowed[path, branch] += 1
    assert actual == allowed, (
        f"New: {list((actual - allowed).elements())}\nRemoved: {list((allowed - actual).elements())}"
    )


def test_scan_detects_literal_constant_and_membership_branches():
    source = """
if kind == "claude": pass
result = x if agents.CODEX != row["agent"] else y
accepted = kind in (agents.CLAUDE, agents.CODEX)
"""
    assert len(list(references(source))) == 3


def test_scan_detects_dictionary_keys_source_refs_and_sql():
    source = """
buckets = {"codex": 0}
ref = SourceRef(agents.CODEX, path)
conn.execute("SELECT id FROM sessions WHERE agent = 'claude'")
"""
    assert set(references(source)) == {"'codex'", "agents.CODEX", "SQL 'claude'"}


def test_token_scan_detects_native_branches_and_skips_comments():
    js = """// kind === "claude"
const visible = row.agent === "codex";
if (["claude", "opencode"].includes(agent)) run();
const label = `${agent === "codex" ? longName : shortName}`;
"""
    _, literal, membership, template = js.splitlines()
    assert list(token_references(js)) == [literal, membership, membership, template]
    shell = """# [[ "$APP" == claude ]]
[[ "$APP" == codex ]] && resume
case "$APP" in
  'opencode') run ;;
esac
"""
    assert list(token_references(shell, shell=True)) == ['[[ "$APP" == codex ]] && resume', "'opencode') run ;;"]


def test_token_scan_detects_native_identifiers_and_properties():
    source = """
if (card.opencode_placeholder) render();
const available = data.agents?.opencode;
const opencode_poll_ok = flag;
const example = "card.opencode_placeholder";
// data.agents.opencode
"""
    assert list(token_references(source)) == [
        "if (card.opencode_placeholder) render();",
        "const available = data.agents?.opencode;",
        "const opencode_poll_ok = flag;",
    ]


def test_scan_detects_shared_native_imports_and_case_sensitive_word_boundaries():
    assert sorted(references("""
from . import agent_codex, codex_procs, agents
from .opencode_service import ServiceError
import atlas.claude_live as live
""")) == ["import agent_codex", "import claude_live", "import codex_procs", "import opencode_service"]
    js = "const OpenCodeStatus = CODEX_HOME + watchOpenCodeLayout + codexDirectory;"
    assert list(token_references(js)) == [js] * 4
