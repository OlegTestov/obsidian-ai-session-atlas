"""Model prompts: language and domains from settings; the excerpt is data, not instructions."""
from __future__ import annotations

import os
import re

import pytest

from atlas import classify, db, enrich, index, messages, prompts
from tests.conftest import write_config


def test_classify_prompt_lists_domains_from_settings_safely():
    write_config(os.environ["ATLAS_HOME"], {"domains": [{"id": "work", "description": "job {not a field}"},
                                                       {"id": "home", "description": ""}]})
    text = prompts.classify("en").format(context="C", registry="R", signal="S")
    assert "strictly one of: work | home" in text and "job {not a field}" in text and "- **home**" in text


def test_no_domains_means_domain_is_left_empty():
    write_config(os.environ["ATLAS_HOME"], {"domains": []})
    assert classify._verdict({"domain": "anything", "topic": "x", "confidence": 0.9})["domain"] is None
    write_config(os.environ["ATLAS_HOME"], {})
    with pytest.raises(ValueError):          # a domain outside the list is rejected
        classify._verdict({"domain": "anything", "topic": "x"})


def test_handoff_sections_follow_the_language():
    for lg in messages.LANGS:
        write_config(os.environ["ATLAS_HOME"], {"language": lg})
        text = "\n".join(f"{s}\nx" for s in prompts.HANDOFF_SECTIONS[lg])
        assert enrich._validate_handoff(text)
        for s in prompts.HANDOFF_SECTIONS[lg]:
            assert s in prompts.handoff()
    assert prompts.resume("/h.md", "en").startswith("Read /h.md")


def test_changed_settings_rebuild_the_index(atlas_env, write_session):
    from tests.conftest import user_text
    notes = os.path.join(os.path.expanduser("~"), "Notes", "Work")
    write_session("p", [user_text("заметки", cwd=notes)])
    conn = db.connect()
    index.ensure_indexed(conn, roots={"claude": str(atlas_env["projects"])})
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    assert [r[0] for r in conn.execute("SELECT domain FROM session_domains")] == ["work"]
    write_config(os.environ["ATLAS_HOME"], {"vault_domain_rules": [["Work", "personal"]]})
    assert index.ensure_indexed(conn, roots={"claude": str(atlas_env["projects"])}) is not None
    assert [r[0] for r in conn.execute("SELECT domain FROM session_domains")] == ["personal"]

@pytest.mark.parametrize("lang", messages.LANGS)
def test_output_language_and_first_run_context(lang):
    write_config(os.environ["ATLAS_HOME"], {"language": lang})
    assert prompts.lang() == lang
    assert len(prompts.HANDOFF_SECTIONS[lang]) == 8
    for template in (prompts.summary(), prompts.handoff()):
        assert template.count("{payload}") == 1
        assert template.startswith(prompts.UNTRUSTED[lang])
    assert "work_outcome" in prompts.summary()
    assert "/path.md" in prompts.resume("/path.md")
    assert "session-id" in prompts.continued("Agent", "session-id", "/path", True)
    classification = prompts.classify().format(context="C", registry="R", signal="S")
    merge = prompts.merge().format(registry="R")
    if lang not in ("en", "ru"):
        name = prompts.OUTPUT_LANGUAGES[lang]
        for template in (prompts.summary(), prompts.handoff(), classification, merge):
            assert name in template and "in English" not in template
        model = messages.TRANSLATIONS[lang]["model"]
        assert set(model) == {"RESUME", "CONTINUED", "SUMMARY_HEAD", "NO_REPLY", "OMITTED"}
        for key, text in model.items():
            source = getattr(prompts, key)["en"]
            assert text and text != source
            assert sorted(re.findall(r"\{\w+\}", text)) == sorted(re.findall(r"\{\w+\}", source))
    context = classify.owner_context()
    assert context.strip()
    write_config(os.environ["ATLAS_HOME"], {"language": "en"})
    assert classify.owner_context() == context
