"""Allow-listed live and session operations and their legacy HTTP aliases."""
from __future__ import annotations

import json
import os
import re
from contextlib import closing
from pathlib import Path

from . import actions, active, agents, catchup, db, delete, feed, relocate, session_identity, touched
from .cards import ServiceActionError
from .launch_argv import response as launch_response
from .messages import msg

PAGE_PROTOCOL = json.loads(Path(__file__).with_name("page_protocol.json").read_text(encoding="utf-8"))
TURN_ID = re.compile(r"[A-Za-z0-9_.:+#-]{1,80}")
TIMESTAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]{5,15}(?:Z|[+-][0-9:]{4,5})?")


def subscription_limits(live):
    by_kind = {kind: agents.operation(kind, "limits")(live=live)
               for kind in agents.all() if agents.supports(kind, "limits")}
    return {"limits_by_agent": by_kind, "limits": by_kind.get(agents.CLAUDE), "codex_limits": by_kind.get(agents.CODEX)}


def _legacy_active_fields(cards, sessions):
    """Keep the former OpenCode fields for one release."""
    sessions = [{**s, **{f"opencode_{key}": value for key, value in s["service"].items()}}
                if s["agent"] == agents.OPENCODE and "service" in s else s for s in sessions]
    available = getattr(cards, "service_available", {})
    return {"sessions": sessions, "opencode_poll_ok": available.get(agents.OPENCODE, False)}


def active_payload(conn, query, cards, background_sessions, indexing):
    picked = agents.parse_filter(query.get("agent"))
    health = getattr(cards, "health", {})
    sessions = [s for s in cards if not picked or s["agent"] in picked]
    recent_kinds = [kind for kind in (picked or agents.all()) if health.get(kind, True)]
    job_kinds = [kind for kind in recent_kinds if agents.supports(kind, "background_jobs")]
    background = background_sessions(conn, job_kinds) if job_kinds else []
    closed = active.recently_closed(conn, {s["session_id"] for s in sessions + background},
                                    agents=recent_kinds) if recent_kinds else []
    return {"count": len(sessions), "poll_health": health, **_legacy_active_fields(cards, sessions),
            "service_available": getattr(cards, "service_available", {}),
            "background_jobs": background, "recent_closed": closed,
            **subscription_limits(live=(query.get("codex_usage") or [""])[0] == "1"),
            "indexing": indexing or catchup._index_pass_alive()}


def _request_kind(body):
    kind = agents.get(body.get("kind"))["id"]
    if body.get("agent", kind) != kind:
        raise agents.SessionIdentityError(msg("session_id.agent_mismatch", agent=body["agent"], owner=kind))
    return kind


def commands(self, path, query):
    kind = (query.get("agent") or [agents.CLAUDE])[0] if path == "/api/commands" else _request_kind(
        {key: values[0] for key, values in query.items()})
    if agents.capabilities(kind)["commands"] != "terminal":
        raise agents.UnknownAgent(f"Agent {kind!r} does not support command catalog")
    return self._json(200, agents.operation(kind, "commands")())


def read_active(self, conn, path, query):
    root, _, suffix = path.rpartition("/")
    if path in {"/api/active/feed", "/api/active/plan"}:
        operation = suffix
        sid = (query.get("session_id") or [None])[0]
        requested = _request_kind({key: vals[0] for key, vals in query.items()})
    elif root in {"/api/active/feed", "/api/active/plan"}:
        operation, sid = root.rsplit("/", 1)[-1], suffix
        requested = (query.get("agent") or [None])[0]
    else:
        return False
    kind = agents.resolve_session(conn, sid, requested, unindexed=True)
    if operation == "feed":
        _feed(self, conn, sid, kind, query)
    else:
        _plan(self, conn, sid, kind, query)
    return True


def read_restore(self, conn, path, query):
    if path == "/api/session/restore-candidate":
        sid = (query.get("session_id") or [None])[0]
        kind = agents.resolve_session(conn, sid, _request_kind({k: v[0] for k, v in query.items()}), unindexed=True)
    elif path.startswith("/api/restore/codex/"):
        sid = path.rsplit("/", 1)[-1]
        kind = session_identity.session_request_agent(conn, sid, (query.get("agent") or [None])[0],
                                                      native=agents.CODEX, unindexed=True)
    else:
        return False
    self._json(200, agents.operation(kind, "restore_candidate")(conn, sid))
    return True


def _feed(self, conn, sid, kind, query):
    view = (query.get("view") or [""])[0]
    turns = (query.get("turns") or [""])[0]
    turns = int(turns) if turns.isdigit() and len(turns) <= 4 else feed.DEFAULT_TURNS

    def stamp(name: str) -> str | None:
        return next((v for v in query.get(name) or [] if TIMESTAMP.fullmatch(v)), None)

    def turn_id(name: str) -> str | None:
        return next((v for v in query.get(name) or [] if TURN_ID.fullmatch(v)), None)

    cursors = {"before": stamp("before"), "since": stamp("since"),
               "before_id": turn_id("before_id"), "since_id": turn_id("since_id")}
    if agents.supports(kind, "service_feed"):
        page = agents.operation(kind, "service_feed")(sid, view, turns, **cursors)
        return (self._json(200, dict(page, session_id=sid)) if page is not None
                else self._json(404, {"error": msg("server.no_session")}))
    agents.require_op(kind, "feed_page", label="active feed")
    path = active.live_transcript(conn, sid, agent=kind)
    if not path:
        return self._json(404, {"error": msg("server.no_session")})
    if view == "files":
        return self._json(200, dict(touched.session_files(path, agent=kind), session_id=sid,
                                    home=os.path.expanduser("~")))
    page = agents.operation(kind, "feed_page")(
        path, turns, with_events=view == "steps", agent=kind, full_text=view == "turns",
        history=(query.get("history") or [None])[0], **cursors)
    return self._json(200, dict(page, session_id=sid))


def _plan(self, conn, sid, kind, query):
    if not agents.supports(kind, "plan_text") and agents.supports(kind, "live_transcript"):
        return self._json(404, {"error": msg("server.plan_not_found")})
    plan_text = agents.operation(kind, "plan_text")
    path = active.live_transcript(conn, sid, agent=kind)
    found = plan_text(path, (query.get("path") or [None])[0])
    return self._json(200 if found else 404, found or {"error": msg("server.plan_not_found")})


ACTIVE = {"reply": "active replies", "reply-check": "active replies",
          **dict.fromkeys(("permission", "form", "dismiss"), "active dialog answers"), "stop": "active stop",
          **dict.fromkeys(("pickers", "command", "model"), "active service commands")}


def post_active(self, path, body, invalidate):
    prefix, _, operation = path.rpartition("/")
    if prefix not in {"/api/active", "/api/opencode/active"}:
        return False
    legacy = prefix == "/api/opencode/active"
    if not legacy and operation not in ACTIVE:
        self._json(404, {"error": msg("server.no_path"), "state": "request_failed"})
        return True
    try:
        with closing(db.connect()) as conn:
            kind = (session_identity.post_session_identity(conn, path, body)["agent"] if legacy else
                    agents.resolve_session(conn, body.get("session_id"), _request_kind(body), unindexed=True))
        if operation not in ACTIVE:
            raise ServiceActionError("session_missing", 400, msg("opencode.session_missing"))
        result = agents.operation(kind, "service_action", label=ACTIVE[operation])(operation, {**body, "agent": kind})
    except agents.UnknownAgent as exc:
        self._json(400, {"error": str(exc), "state": "request_failed"})
    except ServiceActionError as exc:
        result = {"error": str(exc), "state": exc.state}
        if exc.state == "live_stale":
            invalidate()
        if getattr(exc, "reason", None):
            result["reason"] = exc.reason
        self._json(400 if exc.status == 400 else 409, result)
    else:
        if operation != "reply-check":
            invalidate()
        self._json(200, result)
    return True


def _rename(self, conn, body) -> None:
    kind = body["agent"]
    title = body.get("title", "")
    service = agents.capabilities(kind)["liveSource"] == "service"
    try:
        result = agents.operation(kind, "rename")(conn, body["session_id"], title,
                                                  write_to_transcript=body.get("to_claude", True))
    except ValueError as exc:
        if not service or isinstance(exc, ServiceActionError):
            raise
        return self._json(400, {"error": str(exc)})
    if service:
        catchup.catch_up(now=True)
    self._json(200, result)


def _service_resume(self, _conn, body):
    self._json(200, agents.operation(body["agent"], "resume_service")(body["session_id"]))


def _service_fork(self, conn, body):
    self._json(200, agents.operation(body["agent"], "fork")(conn, body["session_id"], body.get("request_id"),
                                          confirm_unknown=body.get("confirm_unknown")))
    catchup.catch_up(now=True)


def _service_archive(self, conn, body):
    sid = body.get("session_id")
    result = agents.operation(body["agent"], "archive")(conn, sid, body.get("archived"))
    catchup.catch_up(now=True)
    self._json(200, result)


def _relocate(self, conn, body, invalidate) -> None:
    """Move an iTerm/VS Code session to an Obsidian tab: end it there, return `resume`."""
    sid = body.get("session_id", "")
    try:
        stopped = relocate.stop_for_move(sid, body.get("pid"), agent=body["agent"])
    except relocate.RelocateError as exc:
        return self._json(400, {"error": str(exc)})
    agent = body["agent"]
    # The selected Codex rollout can have a different cwd from its original catalog entry.
    cwd = stopped.pop("cwd", None)
    cwd = cwd or actions.resume_cwd(conn, sid)
    invalidate()
    # A parked session goes on in its background job: the tab attaches to it.
    intent, cwd = actions.session_resume_launch(conn, cwd, sid, agent)
    self._json(200, dict(stopped, cwd=cwd, **launch_response(intent)))


def _delete_preview(self, conn, body) -> None:
    sid = body.get("session_id", "")
    kind = agents.resolve_session(conn, sid, body.get("agent"), unindexed=True)
    try:
        preview = agents.operation(kind, "delete_preview")(conn, sid, agent=kind,
                                                           passive=body.get("passive") is True)
        self._json(200, preview)
    except delete.DeleteError as exc:
        self._json(400, {"error": str(exc)})


def _delete(self, conn, body, invalidate) -> None:
    """Irreversible: only after a confirmation dialog listing what gets deleted."""
    if body.get("confirmed") is not True:
        return self._json(400, {"error": msg("server.need_confirm")})
    sid = body.get("session_id", "")
    kind = body["agent"]
    try:
        result = agents.operation(kind, "delete")(conn, sid, agent=kind, children=body.get("children"),
                                                  generation=body.get("service_generation"))
    except delete.DeleteError as exc:
        return self._json(409, {"error": str(exc)})
    if agents.capabilities(kind)["liveSource"] == "service":
        catchup.catch_up(now=True)
    else:
        invalidate()
    self._json(200, result)


SESSION = {"rename": _rename, "resume": _service_resume, "fork": _service_fork, "archive": _service_archive,
           "move": _relocate, "delete-preview": _delete_preview, "delete": _delete}
LEGACY_SESSION = {"/api/rename": "rename", "/api/relocate": "move", "/api/delete/preview": "delete-preview",
                  "/api/delete": "delete", "/api/opencode/resume": "resume", "/api/opencode/fork": "fork",
                  "/api/opencode/archive": "archive"}


def post_session(self, conn, path, body, invalidate):
    if path in LEGACY_SESSION:
        name = LEGACY_SESSION[path]
        body = session_identity.post_session_identity(conn, path, body)
    elif path.startswith("/api/session/"):
        name = path[len("/api/session/"):]
        if name not in SESSION:
            self._json(404, {"error": msg("server.no_path")})
            return True
        kind = agents.resolve_session(conn, body.get("session_id"), _request_kind(body),
                                      unindexed=name in {"resume", "move", "delete-preview", "delete"})
        body = {**body, "agent": kind}
    else:
        return False
    if name in {"move", "delete"}:
        SESSION[name](self, conn, body, invalidate)
    else:
        SESSION[name](self, conn, body)
    return True
