"""Hourly: topic and "What was done" for new and changed sessions. Off by default."""
from __future__ import annotations

import calendar
import time

import pytest

from atlas import autoclassify, config, db, index, prompt_queue
from tests.conftest import assistant_text, cx_agent, cx_meta, cx_user, rec, user_text, write_config
from tests.test_full_conversation import queued

OLD = "11111111-1111-1111-1111-111111111111"
FRESH = "22222222-2222-2222-2222-222222222222"
DONE = "33333333-3333-3333-3333-333333333333"
NOW = calendar.timegm(time.strptime("2026-09-27T12:00:00", "%Y-%m-%dT%H:%M:%S"))


def _setup(atlas_env, write_session):
    write_session("p", [user_text("старая сессия про отчёт", ts="2026-09-27T10:00:00.000Z")],
                  session_id=OLD)
    write_session("p", [user_text("только что начатая", ts="2026-09-27T11:50:00.000Z")],
                  session_id=FRESH)
    write_session("p", [user_text("уже размечена", ts="2026-09-27T09:00:00.000Z")],
                  session_id=DONE)
    conn = db.connect()
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    conn.execute("INSERT INTO classification (session_id, domain, topic, summary, confidence, "
                 "content_hash, classifier_version, model, backend, created_at) "
                 "VALUES (?,?,?,?,?,?,?,?,?,?)",
                 (DONE, "personal", "x", None, 0.9, "старый", 0, "m", "b", "t"))
    conn.commit()
    return conn


class Recorder:
    def __init__(self):
        self.calls = []

    def __call__(self, conn, ids, job_id=None, backend=None):
        self.calls.append(list(ids))
        self.backends = [*getattr(self, "backends", []), backend]
        for sid in ids:                          # like the real one: writes the classification
            conn.execute("INSERT OR REPLACE INTO classification (session_id, domain, topic, summary, "
                         "confidence, content_hash, classifier_version, model, backend, created_at) "
                         "VALUES (?,?,?,?,?,?,?,?,?,?)", (sid, "personal", "t", "s", 0.9, "h", 1, "m", "b", "t"))
        conn.commit()
        return {"classified": len(ids), "failed": 0, "errors": []}


class Summaries:
    def __init__(self, fail=()):
        self.calls, self.fail = [], set(fail)

    def __call__(self, conn, sid, job_id, backend):
        self.calls.append(sid)
        if sid in self.fail:
            raise RuntimeError("квота")


def _tick(conn, now, run, summary):
    return autoclassify.tick(conn, now=now, run=run, summary=summary)


def test_off_by_default_and_never_runs(atlas_env, write_session):
    conn = _setup(atlas_env, write_session)
    run, summ = Recorder(), Summaries()
    assert autoclassify.enabled(conn) is False and autoclassify.status(conn)["enabled"] is False
    assert _tick(conn, NOW, run, summ) is None
    assert run.calls == [] and summ.calls == []


def test_first_pass_takes_new_and_only_remembers_already_classified(atlas_env, write_session):
    conn = _setup(atlas_env, write_session)
    assert [sid for sid, _ in autoclassify.candidates(conn, now=NOW)] == [OLD]
    seen = conn.execute("SELECT turns_sig FROM auto_marks WHERE session_id=?", (DONE,)).fetchone()
    assert seen is not None, "a labelled session without a mark is remembered but not recomputed"


def test_new_messages_bring_a_session_back(atlas_env, write_session):
    conn = _setup(atlas_env, write_session)
    autoclassify.candidates(conn, now=NOW)                  # mark for DONE
    write_session("p", [user_text("уже размечена", ts="2026-09-27T09:00:00.000Z"),
                        assistant_text("ответ", ts="2026-09-27T09:10:00.000Z"),
                        user_text("а теперь ещё вот что", ts="2026-09-27T11:00:00.000Z")],
                  session_id=DONE)
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    assert DONE in [sid for sid, _ in autoclassify.candidates(conn, now=NOW)]


@pytest.mark.parametrize("rename", [False, True])
def test_claude_parser_upgrade_preserves_classification_signatures(
        atlas_env, write_session, write_rollout, monkeypatch, rename):
    root = str(atlas_env["projects"])
    paths = {}
    for sid in (OLD, DONE, FRESH):
        paths[sid] = write_session("p", [user_text("Root", ts="2026-09-27T09:00:00.000Z"),
                                         assistant_text("Working"), queued("Follow up")], session_id=sid)
    tid = "019e0000-cccc-7000-8000-000000000003"
    write_rollout([cx_meta(tid), cx_user("Codex root"), cx_agent("Reply")], thread_id=tid)
    conn = db.connect()
    with monkeypatch.context() as old:
        old.setattr(prompt_queue, "delivered_prompt", lambda rec: None)
        index.index_all(conn, roots={"claude": root})
    db.set_meta(conn, "config_fingerprint", config.index_fingerprint())
    conn.execute("DELETE FROM meta WHERE key='parser_revision:claude'")
    conn.execute("UPDATE parse_state SET version=4")
    conn.commit()
    Recorder()(conn, [OLD, DONE, FRESH, tid])
    assert autoclassify.candidates(conn, now=NOW) == []
    if rename:
        with open(paths[OLD], "a") as fh:
            fh.write(rec(type="custom-title", customTitle="Renamed", sessionId=OLD))
    with open(paths[DONE], "a") as fh:
        fh.write(queued("New mid-turn message"))
    with open(paths[FRESH], "a") as fh:
        fh.write(user_text("New turn", ts="2026-09-27T11:00:00.000Z"))
    with monkeypatch.context() as scoped:
        for kind in ("codex", "opencode"):
            scoped.setattr(index.agents.adapter(kind), "discover",
                           lambda *args: (_ for _ in ()).throw(AssertionError("unrelated parser")))
        stats = index.ensure_indexed(conn, roots={"claude": root})
    assert stats and stats["errors"] == 0 and stats["full"] == 3
    assert dict(autoclassify.candidates(conn, now=NOW)) == {FRESH: "2:1"}
    assert conn.execute("SELECT human_turns FROM sessions WHERE session_id=?", (DONE,)).fetchone()[0] == 3
    if rename:
        assert conn.execute("SELECT title FROM sessions WHERE session_id=?", (OLD,)).fetchone()[0] == "Renamed"
    assert index.ensure_indexed(conn, roots={"claude": root}) is None


def test_appended_mid_turn_message_keeps_classification_signature(atlas_env, write_session):
    root = str(atlas_env["projects"])
    path = write_session("p", [user_text("Root"), assistant_text("Working"), queued("Follow up")],
                         session_id=OLD)
    conn = db.connect()
    index.index_all(conn, roots={"claude": root})
    Recorder()(conn, [OLD])
    assert autoclassify.candidates(conn, now=NOW) == []
    with open(path, "a") as fh:
        fh.write(queued("Another steer"))
    assert index.index_all(conn, roots={"claude": root})["tail"] == 1
    assert conn.execute("SELECT human_turns FROM sessions WHERE session_id=?", (OLD,)).fetchone()[0] == 3
    assert autoclassify.candidates(conn, now=NOW) == []
    with open(path, "a") as fh:
        fh.write(user_text("New turn", ts="2026-09-27T11:00:00.000Z"))
    assert index.index_all(conn, roots={"claude": root})["tail"] == 1
    assert autoclassify.candidates(conn, now=NOW) == [(OLD, "2:1")]


def test_hourly_run_classifies_summarizes_and_marks(atlas_env, write_session):
    conn = _setup(atlas_env, write_session)
    run, summ = Recorder(), Summaries()
    autoclassify.set_enabled(conn, True)
    out = _tick(conn, NOW, run, summ)
    assert run.calls == [[OLD]] and summ.calls == [OLD]
    assert out["classified"] == 1 and out["summaries"] == 1
    job = conn.execute("SELECT state FROM jobs WHERE action_kind='classification'").fetchone()
    assert job["state"] == "done"
    assert _tick(conn, NOW + 600, run, summ) is None, "silent before an hour passes"
    # An hour later: OLD and DONE are unchanged, FRESH just turned half an hour old — only it is taken.
    later = _tick(conn, NOW + 3601, run, summ)
    assert later["candidates"] == 1 and run.calls[-1] == [FRESH]
    autoclassify.set_enabled(conn, False)
    assert _tick(conn, NOW + 99999, run, summ) is None


def test_failed_summary_is_reported_and_retried_only_after_new_messages(atlas_env, write_session):
    conn = _setup(atlas_env, write_session)
    autoclassify.set_enabled(conn, True)
    out = _tick(conn, NOW, Recorder(), Summaries(fail={OLD}))
    assert out["summaries"] == 0 and any("квота" in e for e in out["errors"])
    assert OLD not in [sid for sid, _ in autoclassify.candidates(conn, now=NOW + 3601)]


def test_waits_for_a_running_classification(atlas_env, write_session):
    conn = _setup(atlas_env, write_session)
    autoclassify.set_enabled(conn, True)
    conn.execute("INSERT INTO jobs (job_id, session_id, action_kind, content_hash, state, "
                 "created_at, updated_at) VALUES ('j','batch','classification','h','running','t','t')")
    conn.commit()
    run = Recorder()
    assert _tick(conn, NOW, run, Summaries()) is None and run.calls == []


def test_sensitive_sessions_never_leave(atlas_env, write_session):
    conn = _setup(atlas_env, write_session)
    conn.execute("INSERT INTO user_overrides(session_id, sensitivity, updated_at) VALUES (?,?,?)",
                 (OLD, "sensitive", "t"))
    conn.commit()
    assert OLD not in [sid for sid, _ in autoclassify.candidates(conn, now=NOW)]


def test_caps_sessions_per_run(atlas_env, write_session):
    conn = _setup(atlas_env, write_session)
    many = [f"{i:08d}-0000-0000-0000-000000000000" for i in range(40)]
    conn.executemany("INSERT INTO sessions (session_id, source_path, started_at, session_kind, "
                     "last_activity_at) VALUES (?, ?, ?, 'interactive', ?)",
                     [(sid, "/x/" + sid, "2026-09-27T09:00:00.000Z", "2026-09-27T09:00:00.000Z")
                      for sid in many])
    assert len(autoclassify.candidates(conn, now=NOW)) == autoclassify.MAX_PER_RUN


def test_setting_and_marks_survive_rebuild(atlas_env, write_session):
    conn = _setup(atlas_env, write_session)
    autoclassify.set_enabled(conn, True)
    autoclassify.candidates(conn, now=NOW)
    db.drop_derived(conn)                      # what `atlas rebuild` does
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])}, full=True)
    assert autoclassify.enabled(conn)
    assert conn.execute("SELECT count(*) FROM auto_marks").fetchone()[0] >= 1


def test_summary_goes_the_same_way_as_the_button(atlas_env, write_session, monkeypatch):
    """Send permission covers this session state and this model, then a normal produce."""
    conn = _setup(atlas_env, write_session)
    from atlas import enrich, runner
    produced = []
    monkeypatch.setattr(runner, "build_payload", lambda c, sid, kind, **kwargs: {"content_hash": "h-" + sid[:4]})
    monkeypatch.setattr(enrich, "produce", lambda c, sid, kind, job, **kw: produced.append((sid, kind, job, kw)))
    autoclassify.summarize(conn, OLD, "job-1", runner.EXTERNAL_BACKEND)
    model, _ = runner.model_for("catalog_summary")
    grant = conn.execute("SELECT content_hash, backend, model FROM egress_grants WHERE session_id=? "
                         "AND artifact_kind='catalog_summary'", (OLD,)).fetchone()
    assert tuple(grant) == ("h-1111", runner.EXTERNAL_BACKEND, model)
    assert produced == [(OLD, "catalog_summary", "job-1", {"backend": runner.EXTERNAL_BACKEND, "model": model})]


@pytest.mark.parametrize("scheduled", [False, True])
def test_summary_uses_classification_backend_when_manual_opencode_model_is_cleared(
        atlas_env, write_session, monkeypatch, scheduled):
    from atlas import actions, enrich, runner

    write_config(atlas_env["home"], {"ai_agent": "codex", "manual_ai_agent": "opencode", "opencode_ai_model": ""})
    conn = _setup(atlas_env, write_session)
    sent = []
    actual_payload = runner.build_payload

    def payload(*args, **kwargs):
        result = actual_payload(*args, **kwargs)
        sent.append(kwargs.get("backend_name"))
        return result

    monkeypatch.setattr(runner, "build_payload", payload)
    monkeypatch.setattr(runner, "run_isolated", lambda *args, **kwargs: '{"did": "fixture"}')
    if scheduled:
        autoclassify.set_enabled(conn, True)
        run = Recorder()
        out = autoclassify.tick(conn, now=NOW, run=run)
        assert out["errors"] == []
        assert out["classified"] == out["summaries"] == 1
        assert run.backends == [runner.CODEX_BACKEND]
    else:
        job, _ = actions.claim_job(conn, OLD, "catalog_summary", "fixture")
        autoclassify.summarize(conn, OLD, job, runner.CODEX_BACKEND)
    assert sent == [runner.CODEX_BACKEND, runner.CODEX_BACKEND]
    stored = enrich.cached(conn, OLD, "catalog_summary")
    assert stored["backend"] == runner.CODEX_BACKEND
    assert runner.artifact_backend() == runner.CODEX_BACKEND


def test_budget_uses_the_model_of_the_job_backend(atlas_env):
    from atlas import runner

    write_config(atlas_env["home"], {
        "ai_agent": "codex", "manual_ai_agent": "opencode", "opencode_ai_model": "fixture/model",
        "models": {"catalog_summary": ["claude-opus-5-5", "medium"]},
    })
    standard = runner.budget_chars("catalog_summary", backend_name=runner.CODEX_BACKEND)
    large = runner.budget_chars("catalog_summary", backend_name=runner.CLAUDE_BACKEND)
    assert standard == 21_000
    assert large == standard * 5


def test_changes_after_a_run_are_picked_up_next_hour(atlas_env, write_session):
    conn = _setup(atlas_env, write_session)
    autoclassify.set_enabled(conn, True)
    run, summ = Recorder(), Summaries()
    _tick(conn, NOW, run, summ)
    write_session("p", [user_text("старая сессия про отчёт", ts="2026-09-27T10:00:00.000Z"),
                        assistant_text("сделал", ts="2026-09-27T12:10:00.000Z")], session_id=OLD)
    index.index_all(conn, roots={"claude": str(atlas_env["projects"])})
    _tick(conn, NOW + 3601, run, summ)
    assert OLD in run.calls[-1], "session changes after a pass go to the next pass"


def test_a_changed_agent_pauses_instead_of_sending_elsewhere(atlas_env, write_session, monkeypatch):
    """Turned on for Claude Code, it never starts sending sessions to Codex by itself (Claude Code no
    longer found, another choice in settings): it pauses and says why."""
    from atlas import runner
    conn = _setup(atlas_env, write_session)
    agent = {"now": runner.CLAUDE_BACKEND}
    monkeypatch.setattr(runner, "backend", lambda: agent["now"])
    autoclassify.set_enabled(conn, True)
    agent["now"] = runner.CODEX_BACKEND
    run, summ = Recorder(), Summaries()
    assert _tick(conn, NOW, run, summ) is None and run.calls == [] and summ.calls == []
    status = autoclassify.status(conn)
    assert status["agent"] == "Claude Code" and "Claude Code" in status["paused"] and "Codex" in status["paused"]
    agent["now"] = runner.CLAUDE_BACKEND                    # back as it was: runs with the agent it was set for
    assert _tick(conn, NOW, run, summ)["classified"] == 1 and run.backends == [runner.CLAUDE_BACKEND]
    assert autoclassify.status(conn)["paused"] is None
    agent["now"] = runner.CODEX_BACKEND                     # off and on again: the user chose Codex
    autoclassify.set_enabled(conn, False)
    assert autoclassify.set_enabled(conn, True)["agent"] == "Codex"


def test_an_entry_from_before_records_the_agent_it_first_runs_with(atlas_env, write_session, monkeypatch):
    from atlas import runner
    conn = _setup(atlas_env, write_session)
    monkeypatch.setattr(runner, "backend", lambda: runner.CODEX_BACKEND)
    autoclassify._set_meta(conn, autoclassify.KEY_ENABLED, "1")   # turned on by an older version
    assert autoclassify.status(conn)["paused"] is None
    assert autoclassify._meta(conn, autoclassify.KEY_BACKEND) == runner.CODEX_BACKEND
