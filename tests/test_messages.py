"""Server texts: the page language arrives in the X-Atlas-Lang header."""
from __future__ import annotations

import json
import re
import threading
import urllib.error
import urllib.request

import pytest

from atlas import codex_commands, commands, messages, server, statusline
from atlas.messages import msg
from tests.test_actions_security import _post


def _fields(text):
    return sorted(re.findall(r"\{(\w+)\}", text))


def test_every_key_has_all_languages_with_the_same_fields():
    assert set(messages.LANGS) == {"en", "ru", "es", "zh-CN", "de", "fr", "ja", "pt-BR"}
    assert set(statusline.LABELS) == set(statusline.CONTEXT_LABELS) == set(messages.LANGS)
    for key, table in messages.MESSAGES.items():
        assert set(table) == set(messages.LANGS), key
        source = table["en"]
        for lang, value in table.items():
            assert isinstance(value, list) == isinstance(source, list), (lang, key)
            if isinstance(source, list):
                assert len(value) == {"ru": 3, "ja": 1, "zh-CN": 1}.get(lang, 2), (lang, key)
                assert all(t.strip() and _fields(t) == _fields(source[0]) for t in value), (lang, key)
            else:
                assert value.strip() and _fields(value) == _fields(source), (lang, key)


@pytest.mark.parametrize("lang", messages.LANGS)
def test_builtin_descriptions_and_labels(lang, tmp_path):
    with messages.use_lang(lang.lower()):
        assert messages.request_lang() == lang
        for module in (commands, codex_commands):
            expected = {item[0] for item in module.BUILTIN}
            suggestions = module.all_commands(str(tmp_path))
            assert {item["name"] for item in suggestions if item["description"]} == expected
            if lang not in ("en", "ru"):
                table = messages.TRANSLATIONS[lang][module.__name__.split(".")[-1]]
                assert {item["name"]: item["description"] for item in suggestions} == table
        assert msg("server.no_job") != msg("server.no_job", "en") or lang == "en"
        assert msg("server.no_job") == messages.MESSAGES["server.no_job"][lang]
        assert len(statusline.CONTEXT_LABELS[lang]) == 4


def test_plural_fallback_uses_english_rules(monkeypatch):
    monkeypatch.delitem(messages.MESSAGES["feed.read"], "ja")
    assert messages.plural("feed.read", 3, "ja") == "read 3 files"
    for lang in ("fr", "pt-BR"):
        assert messages.plural_index(0, lang) == 0
    assert messages.plural_index(0, "es") == 1
    assert messages.plural_index(3, "zh-CN") == 0


def test_default_is_english_and_unknown_language_falls_back():
    t = threading.Thread(target=lambda: out.append(messages.request_lang()))
    out: list = []
    t.start()
    t.join()
    assert out == ["en"]                                  # a new thread has no language of its own
    assert messages.normalize(None) == "en" and messages.normalize("xx") == "en"
    assert messages.normalize("RU") == "ru"
    assert msg("stats.no_topic", "xx") == "no topic"


def test_use_lang_switches_and_restores():
    before = messages.request_lang()
    with messages.use_lang("ru"):
        assert msg("server.no_job") == "фоновое задание не найдено"
        assert msg("upload.too_big", mb=10) == "картинка больше 10 МБ"
    assert messages.request_lang() == before
    assert msg("server.no_job", "en") == "background task not found"


@pytest.mark.parametrize("n, ru, en", [
    (1, "прочитал 1 файл", "read 1 file"),
    (3, "прочитал 3 файла", "read 3 files"),
    (11, "прочитал 11 файлов", "read 11 files"),
    (22, "прочитал 22 файла", "read 22 files"),
])
def test_plural_forms(n, ru, en):
    assert messages.plural("feed.read", n, "ru") == ru
    assert messages.plural("feed.read", n, "en") == en


def test_server_answers_in_the_page_language(live_server):
    base, token = live_server
    with pytest.raises(urllib.error.HTTPError) as en:
        urllib.request.urlopen(f"{base}/api/job/nope", timeout=5)
    assert json.loads(en.value.read())["error"] == "background task not found"

    req = urllib.request.Request(f"{base}/api/job/nope", headers={"X-Atlas-Lang": "ru"})
    with pytest.raises(urllib.error.HTTPError) as ru:
        urllib.request.urlopen(req, timeout=5)
    assert json.loads(ru.value.read())["error"] == "фоновое задание не найдено"
    assert messages.last_lang() == "ru"                   # the background scheduler picks it up

    with pytest.raises(urllib.error.HTTPError) as bad:
        _post(f"{base}/api/auto-classify", {"enabled": "yes"},
              {"Origin": base, "X-Atlas-Token": token, "X-Atlas-Lang": "ru"})
    assert json.loads(bad.value.read())["error"] == "нужно enabled: true или false"


def test_export_labels_follow_the_language(monkeypatch, tmp_path):
    monkeypatch.setattr(server.os.path, "expanduser", lambda p: str(tmp_path))
    (tmp_path / "Desktop").mkdir()
    monkeypatch.setattr(server.config, "workspace_roots", lambda: [])
    monkeypatch.setattr(server.config, "workspace_containers", lambda: [])
    assert list(server.export_destinations("en")) == ["Desktop"]
    assert list(server.export_destinations("ru")) == ["Рабочий стол"]


@pytest.mark.parametrize("lang", messages.OUTPUT_LANGUAGES)
def test_http_error_in_pinned_language(live_server, lang):
    base, _ = live_server
    req = urllib.request.Request(f"{base}/api/job/nope", headers={"X-Atlas-Lang": lang})
    with pytest.raises(urllib.error.HTTPError) as response:
        urllib.request.urlopen(req, timeout=5)
    assert json.loads(response.value.read())["error"] == msg("server.no_job", lang)


def test_enabled_error_preserves_json_literals():
    for lang in messages.LANGS:
        error = msg("server.enabled_bool", lang)
        for literal in ("enabled", "true", "false"):
            assert literal in error, (lang, literal, error)
