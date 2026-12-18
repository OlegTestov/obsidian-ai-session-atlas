"""A manual edit from the card (POST /api/override) is the top tier: the card and the filters show it."""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.request

import pytest

from atlas import db, index, search, server
from tests.conftest import user_text

SID = "77777777-7777-7777-7777-777777777777"


def _post(base, token, body):
    req = urllib.request.Request(f"{base}/api/override", data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "Origin": base,
                                          "X-Atlas-Token": token})
    with urllib.request.urlopen(req, timeout=5) as r:
        return json.loads(r.read())


@pytest.fixture
def classified(atlas_env, write_session):
    write_session("p", [user_text("работа над сборкой")], session_id=SID)
    conn = db.connect(os.path.join(str(atlas_env["home"]), "atlas.sqlite3"))
    index.index_all(conn)
    conn.execute("INSERT INTO classification (session_id, domain, topic, confidence, content_hash, "
                 "classifier_version, model, backend, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
                 (SID, "personal", "разное", 0.5, "h", 1, "m", "b", "t"))
    conn.commit()
    return conn


def _card(conn):
    return search.load_session(conn, SID)


def _facets(conn):
    return server.Handler.__new__(server.Handler)._facets(conn)


def test_a_manual_topic_and_domain_win_over_the_model(classified, live_server):
    base, token = live_server
    assert _post(base, token, {"session_id": SID, "topic": "Мой Проект", "domain": "work"}) == {"ok": True}
    card = _card(classified)
    assert (card["topic"], card["topic_source"]) == ("Мой Проект", "manual")
    assert (card["domains"], card["domain_source"]) == (["work"], "manual")
    facets = _facets(classified)
    assert facets["topics"] == ["Мой Проект"] and facets["topic_domains"] == {"Мой Проект": ["work"]}


def test_an_edit_keeps_the_fields_it_does_not_send(classified, live_server):
    base, token = live_server
    _post(base, token, {"session_id": SID, "topic": "Мой Проект", "domain": "work"})
    _post(base, token, {"session_id": SID, "sensitivity": "private"})
    row = classified.execute("SELECT topic, domain, sensitivity FROM user_overrides WHERE session_id=?",
                             (SID,)).fetchone()
    assert tuple(row) == ("Мой Проект", "work", "private")


def test_an_empty_topic_gives_the_model_topic_back(classified, live_server):
    """null keeps the manual value; an empty string clears it, and the card and the filters agree."""
    base, token = live_server
    _post(base, token, {"session_id": SID, "topic": "Мой Проект"})
    _post(base, token, {"session_id": SID, "topic": None})
    assert _card(classified)["topic"] == "Мой Проект"
    _post(base, token, {"session_id": SID, "topic": ""})
    assert (_card(classified)["topic"], _card(classified)["topic_source"]) == ("разное", "llm")
    assert _facets(classified)["topics"] == ["разное"]


def test_an_edit_needs_the_page_token(classified, live_server):
    base, _ = live_server
    with pytest.raises(urllib.error.HTTPError) as refused:
        _post(base, "wrong-token", {"session_id": SID, "topic": "чужое"})
    assert refused.value.code == 403
    assert classified.execute("SELECT count(*) FROM user_overrides").fetchone()[0] == 0
