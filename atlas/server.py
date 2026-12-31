"""Local stdlib server. 127.0.0.1 is not a trust boundary, so there are many checks here."""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import signal
import sqlite3
import sys
import threading
import time
import traceback
from collections import OrderedDict
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from . import (
    actions,
    active,
    agent_opencode,
    agents,
    autoclassify,
    card_routes,
    catchup,
    classify,
    codex_exec,
    codex_rollouts,
    codex_zst,
    config,
    convert,
    db,
    enrich,
    folders,
    index,
    launch,
    launch_env,
    messages,
    opencode_live,
    opencode_mail,
    opencode_service,
    runner,
    search,
    search_health,
    session_identity,
    slow_log,
    stats_cache,
    uploads,
    workspaces,
)
from .launch_argv import copy_command, response as launch_response
from .messages import msg

HOST, PORT = "127.0.0.1", 8787
UPLOAD_BODY_LIMIT = 15 * 1024 * 1024   # 10 MB image in base64 plus headroom
STATIC_NAME = re.compile(r"[a-z][a-z0-9-]*\.(js|css)")
STATIC_TYPES = {"js": "text/javascript; charset=utf-8", "css": "text/css; charset=utf-8"}
# Paths that call the model: they answer 403 when AI features are off.
LLM_PATHS = {"/api/job", "/api/classify", "/api/auto-classify"}
AI_PREVIEWS = {"/api/preview", "/api/classify/preview"}
WEB_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "web")

ALLOWED_HOSTS = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}
ALLOWED_ORIGINS = {f"http://127.0.0.1:{PORT}", f"http://localhost:{PORT}"}


_classification_status_error = None
_classification_status_lock = threading.Lock()


def _add_classification_status(conn, status):
    global _classification_status_error
    try:
        status["auto_classify"] = autoclassify.status(conn)
    except Exception as exc:
        error = f"{type(exc).__name__}: {exc}"
    else:
        error = None
    # Settings polls this endpoint. Report a recurring failure once until it changes or clears.
    with _classification_status_lock:
        if error is not None and error != _classification_status_error:
            print(f"atlas index status: automatic classification: {error}", file=sys.stderr)
        _classification_status_error = error


REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


_warmed: set = set()


def _warm_stats(lang: str) -> None:
    """The default Stats view is counted before anyone opens it, in the page's language: the server
    learns it from the plugin's first request, so a restart does not warm the wrong one."""
    if lang not in _warmed:
        _warmed.add(lang)
        stats_cache.SNAPSHOTS.warm(stats_cache.key_for("7d", True, None, lang))   # background runs on by default


def _index_new(path: str, agent: str) -> None:
    """In a thread: the writer lock may wait for a running pass, the response does not."""
    try:
        conn = db.connect()
        try:
            if agents.supports(agent, "index_one"):
                index.index_one(conn, path, agent)
            else:
                index.index_all(conn, agent=agent)
        finally:
            conn.close()
    except Exception as exc:  # the next pass picks the file up anyway
        print(f"atlas index: {path}: {type(exc).__name__}: {exc}", file=sys.stderr)


def runtime_version() -> str | None:
    """Build version the server was unpacked from; a run from the repository has none."""
    try:
        with open(os.path.join(REPO_ROOT, ".version"), encoding="utf-8") as fh:
            return fh.read().strip() or None
    except OSError:
        return None


def csrf_token() -> str:
    """Lives in a 0600 file: the page gets it when served, a foreign origin does not."""
    path = os.path.join(db.atlas_home(), "csrf.token")
    try:
        # Created 0600 in one step: no window where the file is readable by others, and of two
        # concurrent first requests only one writes the token.
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        pass
    else:
        with os.fdopen(fd, "w") as fh:
            fh.write(secrets.token_urlsafe(32))
    with open(path, encoding="utf-8") as fh:
        return fh.read().strip()


def export_destinations(lang: str | None = None) -> dict[str, str]:
    """Allowlist of export targets: an arbitrary path from the page is not accepted."""
    home = os.path.expanduser("~")
    out = {}
    for label, path in ((msg("export.desktop", lang), os.path.join(home, "Desktop")),
                        (msg("export.documents", lang), os.path.join(home, "Documents"))):
        if os.path.isdir(path):
            out[label] = path
    containers = set(config.workspace_containers())
    for root in config.workspace_roots():
        if root in containers or not os.path.isdir(root):
            continue
        short = "~" + root[len(home):] if root.startswith(home + os.sep) else root
        for name in sorted(os.listdir(root))[:200]:
            full = os.path.join(root, name)
            if os.path.isdir(full) and not name.startswith("."):
                out[f"{short}/{name}"] = full
    return out


# The active list is polled by the page (every 2 s) and the plugin (every 10 s). A cold pass
# takes seconds to read transcript tails; parallel copies share the GIL and take 20 s each.
# So one pass serves everyone, and a fresh response is reused for ACTIVE_REUSE_SECONDS.
ACTIVE_REUSE_SECONDS = 1.0
_active_lock = threading.Lock()
_active_cached: dict = {"at": 0.0, "sessions": None}


def active_sessions(conn) -> list[dict]:
    with _active_lock:
        if _active_cached["sessions"] is not None and \
                time.monotonic() - _active_cached["at"] < ACTIVE_REUSE_SECONDS:
            return _active_cached["sessions"]
        sessions = active.list_active(conn, previous=_active_cached["sessions"],
                                      on_catalog_ready=catchup._expedite_catchup)
        _active_cached.update(at=time.monotonic(), sessions=sessions)
        return sessions


def _invalidate_active():
    with _active_lock:
        _active_cached["at"] = float("-inf")
        _background_cached["at"] = float("-inf")


_background_cached = {"at": 0.0, "jobs": None}


def background_sessions(conn, kinds=None) -> list[dict]:
    """Background jobs no tab shows, reused like the cards: each poll would list processes again."""
    with _active_lock:
        if _background_cached.get("kinds") == kinds and _background_cached["jobs"] is not None and \
                time.monotonic() - _background_cached["at"] < ACTIVE_REUSE_SECONDS:
            return _background_cached["jobs"]
        # The cards of this very response were just made from a process table: `ps` runs once, not twice.
        fresh = time.monotonic() - _active_cached["at"] < ACTIVE_REUSE_SECONDS
        table = getattr(_active_cached["sessions"], "processes", None) if fresh else None
        found = active.background_jobs(conn, kinds=kinds, **({} if table is None else {"table": table}))
        _background_cached.update(at=time.monotonic(), jobs=found, kinds=kinds)
        return found


def _run_job(job_id: str, session_id: str, artifact_kind: str, backend: str, model: str,
             lang: str = messages.DEFAULT, allow_fallback: bool = False,
             confirmed_payload: dict | None = None, fallback_effort: str | None = None,
             primary_effort: str | None = None) -> None:
    conn = db.connect()
    try:
        messages.set_lang(lang, remember=False)     # a background thread has no request
        actions.set_job_state(conn, job_id, "running")
        enrich.produce(conn, session_id, artifact_kind, job_id,
                       backend=backend, model=model, allow_fallback=allow_fallback,
                       confirmed_payload=confirmed_payload, fallback_effort=fallback_effort,
                       primary_effort=primary_effort, finish_job=True)
    except Exception as exc:
        conn.rollback()
        actions.set_job_state(conn, job_id, "failed", error=f"{type(exc).__name__}: {exc}")
    finally:
        conn.close()


def _run_classify(job_id: str, session_ids: list[str], lang: str = messages.DEFAULT,
                  backend: str | None = None) -> None:
    conn = db.connect()
    try:
        messages.set_lang(lang, remember=False)
        actions.set_job_state(conn, job_id, "running")
        result = classify.classify_batch(conn, session_ids, job_id=job_id, backend=backend)
        actions.set_job_state(conn, job_id, "done",
                              result=json.dumps(result, ensure_ascii=False))
    except Exception as exc:
        actions.set_job_state(conn, job_id, "failed", error=f"{type(exc).__name__}: {exc}")
    finally:
        conn.close()


class Handler(BaseHTTPRequestHandler):
    server_version = "SessionAtlas"

    def log_message(self, fmt, *args):  # quieter than the standard logger
        pass

    def log_request(self, code="-", size="-"):
        self.answered = int(code) if isinstance(code, int) else None

    # --- response infrastructure ---

    def _send(self, code: int, body: bytes, content_type: str, nonce: str | None = None) -> None:
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        # The page is served from disk: without no-store the browser keeps the old markup
        # after a UI update and shows it again after a reload.
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        if nonce:
            self.send_header(
                "Content-Security-Policy",
                f"default-src 'none'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; "
                "img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; "
                # Embedding only in itself and in Obsidian, which lives on the app:// scheme.
                "frame-ancestors 'self' app:",
            )
        self.end_headers()
        self.wfile.write(body)

    def _json(self, code: int, data) -> None:
        self._send(code, json.dumps(data, ensure_ascii=False).encode(), "application/json")

    def _guard(self, mutating: bool) -> bool:
        if (self.headers.get("Host") or "") not in ALLOWED_HOSTS:
            self._json(403, {"error": msg("server.bad_host")})
            return False
        origin = self.headers.get("Origin")
        if origin and origin not in ALLOWED_ORIGINS:
            self._json(403, {"error": msg("server.foreign_origin")})
            return False
        if mutating:
            if origin is None:
                self._json(403, {"error": msg("server.no_origin")})
                return False
            if self.headers.get("X-Atlas-Token") != csrf_token():
                self._json(403, {"error": msg("server.bad_csrf")})
                return False
        return True

    def _body(self, limit: int = 1_000_000) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > limit:
            return {}
        try:
            return json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            return {}

    # --- routes ---

    def _lang(self) -> None:
        """Response language is the page language: a header on every request, English without it."""
        lang = self.headers.get("X-Atlas-Lang")
        messages.set_lang(lang)
        if lang:
            _warm_stats(messages.request_lang())

    def do_GET(self) -> None:
        with slow_log.watch(self):
            self._get()

    def _get(self) -> None:
        self._lang()
        if not self._guard(mutating=False):
            return
        url = urlparse(self.path)
        query = parse_qs(url.query)
        try:
            if url.path in ("/", "/index.html"):
                catchup.catch_up()
                return self._page()
            if url.path.startswith("/static/"):
                return self._static(url.path[len("/static/"):])
            if url.path == "/api/agents":
                return self._json(200, agents.page_registry())
            if url.path in {"/api/commands", "/api/active/commands"}:
                return card_routes.commands(self, url.path, query)
            if url.path == "/health":
                from . import APP
                return self._json(200, {"ok": True, "app": APP, "port": PORT,
                                        "python": "{}.{}".format(*sys.version_info[:2]),
                                        "version": runtime_version()})
            if url.path == "/api/limits":
                return self._json(200, card_routes.subscription_limits(live=True))
            if url.path == "/api/workspaces":
                return self._json(200, workspaces.read())
            if url.path == "/api/stats":
                # A count over a large index takes seconds: the last snapshot comes at once. Before
                # any database access here: the index pass itself runs a due full pass.
                catchup.catch_up(wait=False)
                return self._json(200, stats_cache.SNAPSHOTS.get(stats_cache.key_for(
                    (query.get("period") or ["7d"])[0], (query.get("auto") or ["0"])[0] == "1",
                    agents.parse_filter(query.get("agent")), messages.request_lang())))
            conn = db.connect()
            try:
                # A full pass after a schema upgrade or a settings change takes minutes on a large
                # corpus: it runs in the background, and pages show "indexing" meanwhile.
                if index.reindex_due(conn, read_only=True):
                    catchup.catch_up(now=True, wait=False)
                if url.path == "/api/index-status":           # the checks screen in settings
                    count = conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
                    status = {"sessions": count, "indexing": catchup.catch_up()}
                    if conn.execute("SELECT 1 FROM jobs WHERE state IN ('queued','running') LIMIT 1").fetchone():
                        status["ai_busy"] = True
                    status["search_index"] = search_health.status(conn)
                    status["opencode"] = agent_opencode.status(conn)
                    unread = codex_zst.unreadable(codex_rollouts.codex_home())
                    if unread:
                        status["sources_note"] = {"unreadable": unread,
                                                  "message": msg("codex.zst_unreadable", n=unread)}
                    found = opencode_service.discover()
                    status["opencode_service"] = {"state": found.state, "version": found.version,
                                                  "message": msg("opencode." + found.state)}
                    _add_classification_status(conn, status)
                    status["ai_ready"] = runner.readiness()
                    try:
                        runner.configured_agent()
                    except runner.InvalidAIAgent as exc:
                        status.update(ai_agent=exc.choice, ai_agent_error=str(exc))
                    return self._json(200, status)
                if url.path == "/api/sessions":
                    indexing = catchup.catch_up()
                    return self._json(200, dict(self._list(conn, query), indexing=indexing))
                if url.path == "/api/active":
                    indexing = catchup.catch_up()
                    return self._json(200, card_routes.active_payload(
                        conn, query, active_sessions(conn), background_sessions, indexing))
                if card_routes.read_active(self, conn, url.path, query):
                    return
                if url.path == "/api/workdirs":
                    return self._json(200, {"workdirs": [dict(w, text=folders.field_text(w["path"]))
                                                         for w in launch.workdirs(conn)],
                                            "roots": folders.roots()})
                if url.path == "/api/facets":
                    return self._json(200, self._facets(conn))
                if url.path.startswith("/api/prompts/"):
                    sid = url.path.rsplit("/", 1)[-1]
                    if "agent" in query:
                        agents.resolve_session(conn, sid, query["agent"][0])
                    return self._json(200, self._prompts(conn, sid))
                if card_routes.read_restore(self, conn, url.path, query):
                    return
                if url.path.startswith("/api/session/"):
                    sid = url.path.rsplit("/", 1)[-1]
                    if "agent" in query:
                        agents.resolve_session(conn, sid, query["agent"][0])
                    card_view = query.get("view", [None])[0]
                    if card_view == "state":
                        return self._json(200, {"state": self._card_state(conn, sid)})
                    return self._json(200, self._card(conn, sid, defer=card_view == "card"))
                if url.path.startswith("/api/job/"):
                    job = actions.get_job(conn, url.path.rsplit("/", 1)[-1])
                    return self._json(200 if job else 404, job or {"error": msg("server.no_job")})
            finally:
                conn.close()
            self._json(404, {"error": msg("server.no_path")})
        except agents.UnknownAgent as exc:
            self._json(400, {"error": str(exc)})
        except Exception as exc:
            # The traceback goes to the server log, the page gets only the error itself.
            traceback.print_exc(file=sys.stderr)
            self._json(500, {"error": f"{type(exc).__name__}: {exc}"})

    def do_POST(self) -> None:
        self._lang()
        if not self._guard(mutating=True):
            return
        version = self.headers.get("X-Atlas-Page")
        if (version is not None or self.headers.get("Sec-Fetch-Mode")) and version != card_routes.PAGE_PROTOCOL:
            return self._json(410, {"error": msg("workspace.reload"), "state": "reload"})
        url = urlparse(self.path)
        if url.path == "/api/workspaces":
            return self._json(410, {"error": msg("workspace.reload")})
        # A base64 image is larger than a normal request: the limit is raised only for uploads.
        body = self._body(UPLOAD_BODY_LIMIT if url.path == "/api/upload" else 1_000_000)
        if not isinstance(body, dict):
            return self._json(400, {"error": msg("server.no_path")})
        if url.path == "/api/workspaces/ops":
            try:
                value = workspaces.operate(body.get("generation"), body.get("ops"),
                                           build=body.get("build", workspaces.BUILD))
            except workspaces.GenerationChanged as error:
                return self._json(410, {**error.snapshot, "error": msg("workspace.reload")})
            except workspaces.Conflict as error:
                return self._json(409, {**error.snapshot, "error": msg("workspace.conflict"), "state": "conflict"})
            except (OSError, ValueError):
                return self._json(400, {"error": msg("workspace.save_failed")})
            return self._json(200, value)
        if card_routes.post_active(self, url.path, body, _invalidate_active):
            return
        conn = db.connect()
        try:
            check_ai = not (url.path == "/api/auto-classify" and body.get("enabled") is False)
            if check_ai and url.path in LLM_PATHS:
                session_identity.check_llm_session(conn, url.path, body.get("session_id"))
                runner.require_llm()
            if card_routes.post_session(self, conn, url.path, body, _invalidate_active):
                return
            if url.path in session_identity.SESSION_POST_PATHS:
                body = session_identity.post_session_identity(conn, url.path, body)
            if url.path in session_identity.MANUAL_ARTIFACT_PATHS:
                kind = body["agent"]
                if kind not in runner.BACKENDS and not runner.artifact_source_enabled(kind):
                    raise agents.UnknownAgent(f"Agent {kind!r} does not support AI features")
            if check_ai and url.path in LLM_PATHS | AI_PREVIEWS:
                runner.configured_agent()
            handler = {
                "/api/preview": self._preview, "/api/job": self._start_job,
                "/api/cancel": self._cancel, "/api/terminal": self._terminal,
                "/api/launch": self._launch, "/api/override": self._override,
                "/api/export": self._export, "/api/reindex": self._reindex,
                "/api/opencode/mail/registration": self._opencode_mail_registration,
                "/api/opencode/mail/nudge": self._opencode_mail_nudge,
                "/api/classify/preview": self._classify_preview,
                "/api/classify": self._classify,
                "/api/upload": self._upload,
                "/api/auto-classify": self._auto_classify,
                "/api/new-session": self._new_session,
                "/api/folders": self._folders,
                "/api/resume-with/plan": self._resume_with_plan,
                "/api/resume-with": self._resume_with,
                "/api/shutdown": self._shutdown,
            }.get(url.path)
            if handler is None:
                return self._json(404, {"error": msg("server.no_path")})
            return handler(conn, body)
        except agents.UnknownAgent as exc:
            self._json(400, {"error": str(exc)})
        except opencode_service.ServiceError as exc:
            self._json(409, {"error": str(exc), "state": exc.state})
        except runner.EgressDenied as exc:
            self._json(403, {"error": str(exc)})
        except Exception as exc:
            self._json(500, {"error": f"{type(exc).__name__}: {exc}"})
        finally:
            conn.close()

    # --- implementation ---

    def _page(self) -> None:
        nonce = secrets.token_urlsafe(16)
        with open(os.path.join(WEB_DIR, "index.html"), encoding="utf-8") as fh:
            html = fh.read()
        terminal_assets = ""
        if os.path.isfile(os.path.join(WEB_DIR, "js", "card-terminal-renderer.js")):
            terminal_assets = (
                '<link rel="stylesheet" nonce="__NONCE__" href="/static/card-terminal-renderer.css">'
                '<script nonce="__NONCE__" src="/static/card-terminal-renderer.js"></script>'
            )
        html = html.replace("__TERMINAL_ASSETS__", terminal_assets)
        registry = json.dumps(agents.page_registry()).replace("<", "\\u003c")
        with closing(db.connect()) as conn:
            availability = json.dumps(agents.catalog_availability(conn)).replace("<", "\\u003c")
        html = (html.replace("__CATALOG_AVAILABILITY__", availability).replace("__NONCE__", nonce)
                .replace("__TOKEN__", csrf_token()).replace("__AGENTS__", registry)
                .replace("__PAGE_PROTOCOL__", card_routes.PAGE_PROTOCOL)
                .replace("__ATLAS_BUILD__", json.dumps(workspaces.BUILD).replace("<", "\\u003c"))
                .replace("__CLAUDE_INSTALLED__", json.dumps(runner.has_claude())))
        self._send(200, html.encode(), "text/html; charset=utf-8", nonce=nonce)

    def _static(self, name: str) -> None:
        """Page scripts and styles: only web/js files with a simple name, no directories or `..`."""
        if not STATIC_NAME.fullmatch(name):
            return self._json(404, {"error": msg("server.no_file")})
        path = os.path.join(WEB_DIR, "js", name)
        if not os.path.isfile(path):
            return self._json(404, {"error": msg("server.no_file")})
        # The token is not put into scripts: a foreign page can load them with a <script> tag
        # and read the globals. The token goes only into the page's inline script.
        with open(path, "rb") as fh:
            self._send(200, fh.read(), STATIC_TYPES[name.rsplit(".", 1)[1]])

    def _list(self, conn, query) -> dict:
        q = (query.get("q") or [""])[0].strip()
        limit = max(1, min(int((query.get("limit") or ["60"])[0]), 200))
        projects = query.get("project") or None
        domains = query.get("domain") or None
        include_automation = (query.get("automation") or ["0"])[0] == "1"
        since = (query.get("since") or [None])[0]
        topics = query.get("topic") or None
        scope = (query.get("scope") or ["prompts"])[0]
        order = (query.get("order") or ["date"])[0]
        agent_filter = agents.parse_filter(query.get("agent"))
        found = {"plan": [], "elsewhere": None, "error": None}
        if q:
            found = search.run(conn, q, limit=limit, projects=projects, domains=domains,
                               since=since, include_automation=include_automation,
                               topics=topics, scope=scope, order=order, agents=agent_filter)
            rows, total = found["results"], found["total"]
        else:
            rows = search.recent(conn, limit=limit, projects=projects, domains=domains,
                                 since=since, include_automation=include_automation,
                                 topics=topics, agents=agent_filter)
            total = len(rows)
        for row in rows:
            art = enrich.cached(conn, row["session_id"], "catalog_summary")
            row["summary"] = _summary_view(art)
        return {"count": total, "shown": len(rows), "results": rows,
                **agents.catalog_availability(conn),
                "plan": found["plan"], "elsewhere": found["elsewhere"],
                "error": found["error"],
                "indexed_through": db.get_meta(conn, "indexed_through")}

    def _facets(self, conn) -> dict:
        """Also returns the project→domains map: the project filter narrows to selected domains."""
        # The same order as a card (search._load_session): manual, then the model, then path rules,
        # which may give a session several domains.
        rules: dict[str, list] = {}
        for row in conn.execute("SELECT session_id, domain FROM session_domains"):
            rules.setdefault(row["session_id"], []).append(row["domain"])
        effective = {}
        for row in conn.execute("""
            SELECT s.session_id, u.domain AS manual_domain, u.topic AS manual_topic,
                   c.domain AS model_domain, c.topic AS model_topic
            FROM sessions s
            LEFT JOIN user_overrides u ON u.session_id = s.session_id
            LEFT JOIN classification c ON c.session_id = s.session_id
            WHERE s.session_kind='interactive'"""):
            domains = ([row["manual_domain"]] if row["manual_domain"]
                       else [row["model_domain"]] if row["model_domain"]
                       else rules.get(row["session_id"], []))
            effective[row["session_id"]] = (domains, row["manual_topic"] or row["model_topic"])

        project_domains: dict[str, set] = {}
        project_count: dict[str, int] = {}
        for row in conn.execute("SELECT session_id, project_id FROM session_projects"):
            if row["session_id"] not in effective:
                continue
            project_domains.setdefault(row["project_id"], set()).update(effective[row["session_id"]][0])
            project_count[row["project_id"]] = project_count.get(row["project_id"], 0) + 1

        topics: dict[str, set] = {}
        for domains, topic in effective.values():
            if topic:
                topics.setdefault(topic, set()).update(domains)

        return {
            **agents.catalog_availability(conn),
            "projects": sorted(project_domains, key=lambda p: -project_count.get(p, 0)),
            "project_domains": {k: sorted(v) for k, v in project_domains.items()},
            "domains": sorted({d for domains, _ in effective.values() for d in domains}),
            "domain_options": list(config.domain_ids()),
            "topics": sorted(topics),
            "topic_domains": {k: sorted(v) for k, v in topics.items()},
            "unclassified": len(classify.pending(conn)),
            # The job lives on the server: the page can be closed and the progress reopened later.
            "classify_job": (lambda r: r["job_id"] if r else None)(conn.execute(
                "SELECT job_id FROM jobs WHERE action_kind='classification' "
                "AND state IN ('queued','running') ORDER BY created_at DESC LIMIT 1").fetchone()),
            "destinations": sorted(export_destinations()),
            "auto_classify": autoclassify.status(conn),
            "llm_enabled": runner.llm_enabled(),
            "ai_ready": runner.readiness(),
            "opencode_artifacts_enabled": runner.artifact_source_enabled(agents.OPENCODE),
        }

    def _prompts(self, conn, session_id: str) -> dict:
        try:
            return {"prompts": search.load_prompts(conn, session_id)}
        except (FileNotFoundError, PermissionError):
            return {"prompts": []}

    @staticmethod
    def _card_state(conn, session_id):
        # A transcript can disappear between index passes. Keep the indexed card readable.
        try:
            return search.local_state(conn, session_id)
        except (FileNotFoundError, PermissionError):
            return None

    def _card(self, conn, session_id: str, *, defer=False) -> dict:
        data = search.load_session(conn, session_id)
        if data is None:
            return {"error": msg("server.no_such_session")}
        data["actions"] = actions.actions_for(conn, session_id)
        if defer and not agents.supports(data["agent"], "local_state"):
            data["state_pending"] = True
            data["state"] = search.indexed_state(data)
        else:
            data["state"] = self._card_state(conn, session_id)
        data["summary"] = _summary_view(enrich.cached(conn, session_id, "catalog_summary"))
        data["handoff"] = _summary_view(enrich.cached(conn, session_id, "handoff"))
        return data

    def _preview(self, conn, body) -> None:
        sid = body["session_id"]
        kind = body.get("artifact_kind", "handoff")
        backend = runner.artifact_backend()
        payload = runner.build_payload(conn, sid, kind, backend_name=backend,
                                       prepare_retry=backend == runner.CLAUDE_BACKEND)
        preview = enrich.preview(conn, sid, kind, backend=backend, payload=payload)
        key = (sid, kind, preview["excerpt_hash"], preview["content_hash"], backend,
               preview["model_id"], preview["effort"])
        with self.server.artifact_preview_lock:
            entries, now = self.server.prune_artifact_previews()
            entries[key] = (now, payload, preview["sensitivity"], preview["fallback_model"])
            entries.move_to_end(key)
            if len(entries) > 8:
                entries.popitem(last=False)
        self._json(200, preview)

    def _start_job(self, conn, body) -> None:
        session_id = body["session_id"]
        kind = body.get("artifact_kind", "handoff")
        if kind not in actions.JOB_KINDS:
            return self._json(400, {"error": msg("server.unknown_artifact")})
        backend = runner.artifact_backend()         # the agent comes from settings, never from the page
        model, effort = runner.model_for(kind, backend)  # from server settings
        if body.get("confirmed") is not True:
            return self._json(400, {"error": msg("server.need_confirm")})
        excerpt = body.get("excerpt_hash")
        digest = body.get("content_hash")
        with self.server.artifact_preview_lock:
            entries, _ = self.server.prune_artifact_previews()
            key = (session_id, kind, excerpt, digest, backend, model, effort)
            saved = entries.get(key) if isinstance(excerpt, str) and isinstance(digest, str) else None
        if "excerpt_hash" not in body:
            return self._json(409, {"error": msg("server.page_outdated")})
        if body.get("backend") != backend:
            return self._agent_refused(body, backend)
        if body.get("model_id") != model or body.get("effort") != effort:
            return self._json(409, {"error": msg("server.artifact_changed")})
        fallback = body.get("fallback_model")
        fallback_effort = body.get("fallback_effort")
        sensitivity = runner.sensitivity_of(conn, session_id)
        if saved is None:
            return self._json(409, {"error": msg("server.artifact_changed")})
        payload = saved[1]
        if (saved[2] != sensitivity
                or (fallback and (fallback != saved[3]
                                 or fallback != runner.artifact_fallback(backend, sensitivity)
                                 or fallback_effort != codex_exec.fallback_effort(effort)))):
            return self._json(409, {"error": msg("server.artifact_changed")})
        runner.grant_egress(conn, session_id, payload["content_hash"], kind, backend, model)
        if fallback:
            runner.grant_egress(conn, session_id, payload["content_hash"], kind, runner.CODEX_BACKEND, fallback)
        claim = hashlib.sha256(json.dumps((*key[2:], fallback, fallback_effort)).encode()).hexdigest()
        job_id, created = actions.claim_job(conn, session_id, kind, claim)
        if created:
            threading.Thread(target=_run_job, daemon=True,
                             args=(job_id, session_id, kind, backend, model,
                                   messages.request_lang(), bool(fallback), payload, fallback_effort, effort)).start()
        self._json(200, {"job_id": job_id, "created": created})

    def _agent_refused(self, body, backend: str) -> None:
        # No agent at all: a page loaded before the update, whose preview never named one.
        key = "server.page_outdated" if not body.get("backend") else "server.agent_changed"
        return self._json(409, {"error": msg(key, agent=runner.agent_name(backend))})

    def _cancel(self, conn, body) -> None:
        self._json(200, {"cancelled": actions.cancel_job(conn, body["job_id"])})

    def _terminal(self, conn, body) -> None:
        sid, agent = body["session_id"], body["agent"]
        cwd = actions.resume_cwd(conn, sid)
        resume, cwd = actions.session_resume_launch(conn, cwd, sid, agent)
        explicit_fork = body.get("fork") is True
        fork = actions.session_fork_launch(cwd, sid, agent, requested=explicit_fork)
        requested = body.get("command")
        resume_command, fork_command = copy_command(resume), copy_command(fork)
        wants_fork = explicit_fork or (requested and requested == fork_command)
        command = fork_command if wants_fork else resume_command
        if cwd and launch.CONTROL_PATH.search(cwd):
            return self._json(400, {"error": msg("launch.cwd_control")})
        if requested is not None and requested not in (resume_command, fork_command):
            return self._json(409, {"error": msg("server.bad_launch_command"), "command": command})
        if not cwd or not command:
            return self._json(400, {"error": msg("server.no_workdir")})
        ok, message = agents.operation(agent, "terminal_launch")(cwd, command)
        self._json(200 if ok else 500, {"ok": ok, "message": message})

    def _launch(self, conn, body) -> None:
        session_id = body["session_id"]
        art = enrich.cached(conn, session_id, "handoff")
        if not art or not art["payload"]:
            return self._json(400, {"error": msg("server.handoff_first")})
        # The new session runs in the source's agent: a Codex thread continues in Codex.
        agent = body["agent"]
        path = os.path.join(enrich.handoff_dir(), actions.handoff_name(session_id, agent))
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(art["payload"])
        new_id = actions.register_pending_launch(conn, session_id, path)
        cwd = actions.resume_cwd(conn, session_id)
        # A Codex thread id is unknown until it starts: new_id is only the launch's placeholder.
        intent = actions.handoff_launch(cwd, new_id, path, agent)
        session_id = new_id if agents.preassigned_id(agent) else None
        self._json(200, {"new_session_id": session_id,
                         "handoff_path": path, "cwd": cwd, "agent": agent,
                         **launch_response(intent._replace(sessionId=session_id) if intent else None)})

    def _override(self, conn, body) -> None:
        sid = session_identity.override_sid(conn, body)
        fields = {k: body.get(k)
                  for k in ("domain", "sensitivity", "work_outcome", "project_id", "topic")}
        conn.execute(
            "INSERT INTO user_overrides (session_id, domain, sensitivity, work_outcome, "
            "project_id, topic, updated_at) VALUES (?,?,?,?,?,?,datetime('now')) "
            "ON CONFLICT(session_id) DO UPDATE SET domain=COALESCE(excluded.domain, domain), "
            "sensitivity=COALESCE(excluded.sensitivity, sensitivity), "
            "work_outcome=COALESCE(excluded.work_outcome, work_outcome), "
            "project_id=COALESCE(excluded.project_id, project_id), "
            "topic=COALESCE(excluded.topic, topic), updated_at=datetime('now')",
            (sid, fields["domain"], fields["sensitivity"],
             fields["work_outcome"], fields["project_id"], fields["topic"]),
        )
        conn.commit()
        self._json(200, {"ok": True})

    def _opencode_mail_registration(self, _conn, body):
        owner, root = body.get("owner"), body.get("root")
        if (not isinstance(owner, str) or not opencode_mail.agent_mail.UUID_RE.fullmatch(owner)
                or (root is not None and (not isinstance(root, str) or len(root) > 4096
                    or "\0" in root or not os.path.isabs(root)))):
            return self._json(400, {"error": msg("server.no_path")})
        self._json(200, {"ready": self.server.opencode_mail.sync(owner, root)})

    def _opencode_mail_nudge(self, _conn, body):
        try:
            result = self.server.opencode_mail.nudge(body.get("owner"), body.get("session_id"), body.get("letter"))
        except ValueError as exc:
            return self._json(400, {"error": str(exc)})
        self._json(200, result)

    def _export(self, conn, body) -> None:
        # The label may carry the language of a previous render: accept labels in every language.
        destinations = {}
        for lang in messages.LANGS:
            destinations.update(export_destinations(lang))
        label = body.get("destination")
        if label not in destinations:
            return self._json(400, {"error": msg("server.bad_destination")})
        path = enrich.export_handoff(conn, body["session_id"], destinations[label])
        self._json(200, {"path": path})

    def _classify_preview(self, conn, body) -> None:
        self._json(200, classify.preview_batch(conn))

    def _classify(self, conn, body) -> None:
        if body.get("confirmed") is not True:
            return self._json(400, {"error": msg("server.need_confirm")})
        backend = runner.backend()
        if body.get("backend") != backend:
            return self._agent_refused(body, backend)
        ids = classify.pending(conn)
        if not ids:
            return self._json(200, {"job_id": None, "pending": 0})
        job_id, created = actions.claim_job(conn, "batch", "classification",
                                            f"pending-{len(ids)}")
        if created:
            threading.Thread(target=_run_classify, daemon=True,
                             args=(job_id, ids, messages.request_lang(), backend)).start()
        self._json(200, {"job_id": job_id, "created": created, "pending": len(ids)})

    def _new_session(self, conn, body) -> None:
        try:
            self._json(200, launch.new_session(conn, body.get("cwd"), body.get("prompt", ""),
                                               body.get("agent")))
        except launch.LaunchError as exc:
            self._json(400, {"error": str(exc)})

    def _folders(self, conn, body) -> None:
        """Folder field suggestions; a POST so that only the page (with its token) lists folders."""
        self._json(200, folders.suggest(body.get("text", "")))

    def _resume_with_plan(self, conn, body) -> None:
        try:
            self._json(200, convert.plan(conn, body["session_id"], body["target_agent"]))
        except convert.ConvertError as exc:
            self._json(400, {"error": str(exc)})

    def _resume_with(self, conn, body) -> None:
        """Writes a new session of the other agent: only after explicit selection of a destination."""
        if body.get("confirmed") is not True:
            return self._json(400, {"error": msg("server.need_confirm")})
        try:
            result = convert.resume_with(conn, body["session_id"], body["target_agent"])
        except convert.ConvertError as exc:
            return self._json(400, {"error": str(exc)})
        except sqlite3.OperationalError as exc:
            if "locked" not in str(exc).lower() and "busy" not in str(exc).lower():
                raise
            conn.rollback()
            return self._json(503, {"error": msg("convert.busy")})
        if result.get("converted"):
            threading.Thread(target=_index_new, daemon=True, args=(result["path"], result["agent"])).start()
        self._json(200, result)

    def _auto_classify(self, conn, body) -> None:
        if not isinstance(body.get("enabled"), bool):
            return self._json(400, {"error": msg("server.enabled_bool")})
        self._json(200, autoclassify.set_enabled(conn, body["enabled"]))

    def _upload(self, conn, body) -> None:
        try:
            self._json(200, uploads.save_image(body.get("data", "")))
        except uploads.UploadError as exc:
            self._json(400, {"error": str(exc)})

    def _shutdown(self, conn, body) -> None:
        """A newer plugin stops an older server it did not start."""
        self._json(200, {"ok": True})
        threading.Thread(target=self.server.shutdown, daemon=True).start()

    def _reindex(self, conn, body) -> None:
        config.reset()
        kind = body.get("agent")
        if kind is not None and (not isinstance(kind, str) or kind not in agents.all()):
            return self._json(400, {"error": msg("server.invalid_agent", agent=kind)})
        stats = index.index_all(conn, agent=kind)
        actions.confirm_launches(conn)
        self._json(200, {"stats": stats})


def _summary_view(art: dict | None) -> dict | None:
    if art is None:
        return None
    return {"payload": art["payload"], "error": art["error"], "fresh": art["fresh"],
            "model": art["model"], "created_at": art["created_at"]}


class Server(ThreadingHTTPServer):
    # The page loads ~35 scripts at once, each on its own connection (HTTP/1.0): with the standard
    # backlog of 5, macOS refuses some of them and the page comes up without a script.
    request_queue_size = 128

    def __init__(self, *args, **kwargs):
        self.artifact_previews = OrderedDict()
        self.artifact_preview_lock = threading.Lock()
        self.opencode_mail = opencode_mail.Runtime()
        super().__init__(*args, **kwargs)

    def prune_artifact_previews(self):
        now = time.monotonic()
        entries = self.artifact_previews
        while entries and now - next(iter(entries.values()))[0] >= runner.PREVIEW_TTL_SECONDS:
            entries.popitem(last=False)
        return entries, now


def serve(port: int = PORT) -> None:
    global PORT, ALLOWED_HOSTS, ALLOWED_ORIGINS
    PORT = port
    ALLOWED_HOSTS = {f"127.0.0.1:{port}", f"localhost:{port}"}
    ALLOWED_ORIGINS = {f"http://127.0.0.1:{port}", f"http://localhost:{port}"}
    httpd = Server((HOST, port), Handler)
    stop = threading.Event()
    main_thread = threading.current_thread() is threading.main_thread()

    def terminate(_signum, _frame):
        raise SystemExit(0)                # run cleanup also when the plugin sends SIGTERM

    previous_term = signal.signal(signal.SIGTERM, terminate) if main_thread else None
    try:
        search_health.cleanup()
        launch_env.sweep_launch_environments(db.atlas_home())
        conn = db.connect()
        try:
            actions.interrupt_jobs(conn)
        finally:
            conn.close()
        with _active_lock:
            opencode_live._live.start()
        autoclassify.start_scheduler(stop)  # does nothing while auto-classification is off
        print(f"session-atlas listening on http://{HOST}:{port}", flush=True)
        httpd.serve_forever()
    finally:
        stop.set()
        catchup.stop()
        httpd.server_close()         # after /api/shutdown the port is free at once
        httpd.opencode_mail.shutdown()
        with _active_lock:
            opencode_live._live.shutdown()
        if main_thread:
            signal.signal(signal.SIGTERM, previous_term)
