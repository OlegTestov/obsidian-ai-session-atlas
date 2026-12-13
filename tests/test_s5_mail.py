"""Mail contracts captured from c1902db on isolated synthetic bindings."""
import json
import os
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from atlas import agent_mail, agents

FIXTURES = Path(__file__).parent / "fixtures"
OWNER = "00000000-0000-4000-8000-000000000001"
IDS = {"claude": "01234567-89ab-cdef-0123-456789abcdef", "codex": "01234567-89ab-cdef-0123-456789abcdee",
       "opencode": "ses_" + "aB" * 13}
CONTRACT = json.loads((FIXTURES / "mail-contract-vectors.json").read_text(encoding="utf-8"))


def mail_golden(name, result):
    file = FIXTURES / f"mail-head-{name}.json"
    serialized = json.dumps(result, indent=2, ensure_ascii=False) + "\n"
    if os.environ.get("S5_CAPTURE_HEAD") == "c1902db":
        assert subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], text=True).strip() == "c1902db"
        subprocess.run(["git", "diff", "--exit-code", "HEAD", "--", "atlas/agent_mail.py", "atlas/agents.py",
                        "atlas/agents.json", "atlas/opencode_mail.py", "atlas/opencode_tabs.py"], check=True)
        file.write_text(serialized, encoding="utf-8")
    else:
        assert serialized == file.read_text(encoding="utf-8")


def test_head_mail_vectors():
    vectors = list(IDS.items())
    vectors.extend(("opencode", "ses_" + "A" * length) for length in (19, 20, 27, 28, 29))
    vectors.extend([("opencode", "ses_" + "a" * 25 + "-"), ("opencode", IDS["opencode"] + "\n"),
                    ("claude", IDS["codex"].replace("-", "")), ("codex", IDS["claude"] + "\n"),
                    ("claude", IDS["claude"].upper()), ("codex", IDS["codex"].replace("89ab", "89AB"))])
    mail_golden("vectors", [{"agent": kind, "id": sid, "native": agents.valid_id(kind, sid),
                             "mailbox": agent_mail._tab_mailbox(kind, sid)} for kind, sid in vectors])


def test_head_mail_routing_and_warnings(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_mail, "HOME", str(tmp_path))
    monkeypatch.setattr(agent_mail.time, "time", lambda: 1780000000.0)
    monkeypatch.setattr(agent_mail.time, "localtime", time.gmtime)
    monkeypatch.setattr(agent_mail.uuid, "uuid4", lambda: SimpleNamespace(hex="0123456789ab"))
    routes = [{"agent": kind, "id": sid, "mailbox": agent_mail._tab_mailbox(kind, sid),
               "title": f"Fixture {kind}", "pid": 101 + i} for i, (kind, sid) in enumerate(IDS.items())]
    routes[0]["title"] = "✳ Проверка Ёлки"
    routes[1]["title"] = "⠋ Fixture Codex"
    lookup_titles = {"claude": "  ПРОВЕРКА  Е\u0308ЛКИ ", "codex": "fixture codex"}
    routes[1]["usage_limit"] = {"reset_text": "22:00 (UTC)", "expires_at": "2026-05-28T22:00:00.000Z"}
    publisher = tmp_path / agent_mail.TAB_DIR / (OWNER + ".json")
    publisher.parent.mkdir()
    publisher.write_text(json.dumps(routes), encoding="utf-8")
    os.utime(publisher, (time.time(), time.time()))
    result = {"peers": agent_mail.peers(), "messages": []}
    for i, route in enumerate(routes):
        target = routes[(i + 1) % len(routes)]
        monkeypatch.setenv("AGENT_MAIL_NAME", route["agent"])
        monkeypatch.setattr(agent_mail, "_ancestor_pids", lambda pid=route["pid"]: [pid])
        notice = agent_mail._call("mail_send", {"to_title": lookup_titles.get(target["agent"], target["title"]),
                                               "to_agent": target["agent"],
                                               "thread": "fixture", "text": "Check the fixture."})
        result["messages"].append([notice, agent_mail.inbox(target["mailbox"], peek=True),
                                   agent_mail._call("mail_inbox", {"as": target["mailbox"]})])
    monkeypatch.setattr(agent_mail, "_ancestor_pids", lambda: [])
    result["shared_unread"] = agent_mail._call("mail_send", {"to": "offline", "text": "Check again."})
    with pytest.raises(ValueError) as error:
        agent_mail._call("mail_send", {"to_title": lookup_titles["claude"], "to_agent": "unknown", "text": "Check."})
    result["to_agent_error"] = str(error.value)
    mail_golden("routing", result)


@pytest.mark.parametrize("case", CONTRACT["valid"], ids=lambda case: case["row"]["id"])
def test_mail_contract_vectors(case, monkeypatch):
    row = case["row"]
    monkeypatch.setattr(agent_mail, "MAIL", agent_mail.mail_registry([row]))
    for vector in case["vectors"]:
        assert agent_mail._tab_mailbox(row["id"], vector["id"]) == vector["mailbox"]


@pytest.mark.parametrize("case", CONTRACT["invalid"])
def test_registry_refuses_invalid_mail_contract(tmp_path, case):
    rows = json.loads(FIXTURES.parent.parent.joinpath("atlas/agents.json").read_text(encoding="utf-8"))
    rows.append({**CONTRACT["invalidRow"], **case["fields"]})
    file = tmp_path / "agents.json"
    file.write_text(json.dumps(rows))
    with pytest.raises(ValueError, match=case["error"]):
        agents._load(file)


def test_mail_refuses_collisions_across_fresh_publishers_and_keeps_same_id(tmp_path, monkeypatch):
    monkeypatch.setattr(agent_mail, "HOME", str(tmp_path))
    monkeypatch.setattr(agent_mail, "_ancestor_pids", lambda: [])
    directory = tmp_path / agent_mail.TAB_DIR
    directory.mkdir()
    sid = IDS["opencode"]
    mailbox = agent_mail._tab_mailbox("opencode", sid)
    row = {"agent": "opencode", "id": sid, "mailbox": mailbox, "title": "First"}
    publisher = directory / (OWNER + ".json")
    other_owner = OWNER[:-1] + "2"
    other_publisher = directory / (other_owner + ".json")
    publisher.write_text(json.dumps([row]))
    second = {**row, "title": "Second"}
    other_publisher.write_text(json.dumps([second]))
    older = time.time() - 3
    os.utime(publisher, (older, older))
    assert agent_mail.open_tabs() == [second]
    assert agent_mail.open_tabs(tmp_path, OWNER) == [second]
    assert agent_mail.mailbox_for_title("Second") == mailbox
    agent_mail.send("fixture", mailbox, "Existing letter")
    other_publisher.write_text(json.dumps([dict(second, id=sid.swapcase().replace("SES_", "ses_"))]))
    assert agent_mail.open_tabs() == []
    with pytest.raises(ValueError, match="no open Session Atlas tab"):
        agent_mail.mailbox_for_title("First")
    for src, dst in [("fixture", mailbox), (mailbox, "fixture")]:
        with pytest.raises(ValueError, match="Multiple active sessions"):
            agent_mail.send(src, dst, "Ambiguous")
    for peek in [True, False]:
        with pytest.raises(ValueError, match="Multiple active sessions"):
            agent_mail.inbox(mailbox, peek=peek)
    stale = time.time() - agent_mail.TAB_TTL - 1
    os.utime(other_publisher, (stale, stale))
    assert agent_mail.open_tabs() == [row]
    assert [letter["text"] for letter in agent_mail.inbox(mailbox)] == ["Existing letter"]
