"""Session identity policies for legacy and managed API routes."""
from __future__ import annotations

import re

from . import agents, runner
from .messages import msg

CONVERSION_PATHS = {"/api/resume-with/plan", "/api/resume-with"}
MANUAL_ARTIFACT_PATHS = {"/api/preview", "/api/job", "/api/export"}
UNINDEXED_PATHS = {"/api/relocate", "/api/delete/preview", "/api/delete",
                   "/api/opencode/resume", "/api/opencode/mail/nudge"}
SESSION_POST_PATHS = CONVERSION_PATHS | MANUAL_ARTIFACT_PATHS | UNINDEXED_PATHS | {
    "/api/terminal", "/api/launch", "/api/rename",
    "/api/opencode/fork", "/api/opencode/archive",
}


def session_request_agent(conn, sid, requested, *, native=None, unindexed=False):
    # A legacy harness-specific route already names its native kind.
    kind = agents.resolve_session(conn, sid, native if requested is None else requested, unindexed=unindexed)
    if native is not None and kind != native:
        raise agents.UnknownAgent(msg("session_id.agent_mismatch", agent=native, owner=kind))
    return kind


def post_session_identity(conn, path, body):
    if path in CONVERSION_PATHS and "target_agent" not in body:
        body = {**body, "target_agent": body.get("agent"), "agent": None}
    kind = session_request_agent(
        conn, body.get("session_id"), body.get("agent"),
        native=agents.OPENCODE if path.startswith("/api/opencode/") else None,
        unindexed=path in UNINDEXED_PATHS or path.startswith("/api/opencode/active/"),
    )
    if path in {"/api/terminal", "/api/launch"}:
        agents.require_op(kind, "terminal_launch")
    if path in MANUAL_ARTIFACT_PATHS:
        require_artifact_source(kind, path)
    return {**body, "agent": kind}


def require_artifact_source(kind, path):
    if not (path in MANUAL_ARTIFACT_PATHS and runner.artifact_source_enabled(kind)):
        agents.require_op(kind, "parse_session", label="AI features")


def check_llm_session(conn, path, sid):
    if not sid:
        return
    kind = agents.session_agent(conn, sid) if isinstance(sid, str) else None
    # Keep the 2.23.2 check order for model routes even before a UUID is indexed.
    valid = agents.valid_id(kind, sid) if kind else isinstance(sid, str) and re.fullmatch(agents.UUID_PATTERN, sid)
    if not valid:
        raise agents.SessionIdentityError(msg("session_id.invalid"))
    if kind is not None:
        require_artifact_source(kind, path)


def override_sid(conn, body):
    sid = body.get("session_id")
    if not isinstance(sid, str) or not sid:
        raise agents.SessionIdentityError(msg("session_id.invalid"))
    requested = body.get("agent")
    if requested is not None:
        agents.get(requested)
        agents.resolve_session(conn, sid, requested, unindexed=True, validate_id=False)
    return sid
