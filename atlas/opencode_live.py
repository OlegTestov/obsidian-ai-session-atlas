"""OpenCode Active state from the managed service and the read-only v2 transcript."""
from __future__ import annotations

import threading
import time
from concurrent.futures import Future
from pathlib import Path
from urllib.parse import urlencode

from . import (
    active,
    agent_opencode as source,
    agents,
    opencode_parse as parse,
    opencode_service as service,
    opencode_tabs,
)
from .cards import Poll, make_card
from .opencode_cards import _card, _process_fields, _snapshot

IDENTITY_REFRESH = 30
IDENTITY_TTL = 60
VERIFY_SECONDS = 2
MODEL_TTL = 600


class LiveService:
    def __init__(self):
        self.key = None
        self.checked = 0
        self.client = None
        self.models = {}
        self.pending = {}
        self.available = False
        self.budget = None
        self.cards = {}
        self._card_database = None
        self._verification = None
        self._verification_key = None
        self._closed = False

    def start(self):
        self._closed = False

    def shutdown(self):
        self._closed = True
        self.invalidate()
        verification, self._verification = self._verification, None
        if verification is not None:
            verification.add_done_callback(_close_verification)

    @property
    def verifying(self):
        return self._verification is not None

    def _identity(self, database):
        key = _identity_key(database)
        if self.key != key:
            self.invalidate()
            self.key = key
        if self.client is not None and (
            time.monotonic() - self.checked >= IDENTITY_TTL or not self.client.poll_connected
        ):
            self.close_poll()
        if self._verification is not None:
            if not self._verification.done():
                return
            verification, self._verification = self._verification, None
            try:
                checked, client = verification.result()
            except Exception as exc:
                active.log_poll_error(agents.OPENCODE, exc)
                checked, client = 0, None
            if client is not None:
                if (key is not None and key == self._verification_key and key == _identity_key(database)
                        and time.monotonic() - checked < IDENTITY_TTL):
                    self.close_poll()
                    self.checked, self.client = checked, client
                    return
                client.close_poll()
        if key is not None and (self.client is None or time.monotonic() - self.checked >= IDENTITY_REFRESH):
            self._start_verification(key)

    def _start_verification(self, key):
        if not self._closed and key is not None and self._verification is None:
            database = key[1][0]
            self._verification_key = key
            self._verification = Future()
            threading.Thread(target=_verify, args=(database, self._verification), daemon=True).start()

    def close_poll(self):
        if self.client is not None:
            self.client.close_poll()
            self.client = None

    def invalidate(self):
        self.close_poll()
        self.available = False
        self.models.clear()
        self.pending.clear()

    def read(self, route, expect=dict):
        if self.client:
            if time.monotonic() - self.checked >= IDENTITY_TTL and self.key is not None:
                self.close_poll()
                return None
            if self.key is not None and self.key[1] != _database_key(self.key[1][0]):
                self.invalidate()
                return None
            try:
                return self.client.poll(route, expect, budget=self.budget)
            except service.ServiceError as exc:
                identity_lost = exc.state in {"service_changed", "unauthorized"}
                socket_lost = exc.state == "stopped" or not self.client.poll_connected
                if identity_lost or socket_lost:
                    self.invalidate()
                    if socket_lost and not identity_lost:
                        self._start_verification(self.key)
        return None

    def active(self, database):
        self._identity(database)
        found = self.read("session/active")
        self.available = found is not None
        if found is None:
            return None
        return {sid for sid, entry in found.items() if agents.valid_id(agents.OPENCODE, sid)
                and parse._object(entry).get("type") == "running"}

    def window(self, cwd, model):
        if not cwd or not model or not self.client:
            return None
        now = time.monotonic()
        if cwd not in self.models or now - self.models[cwd][0] >= MODEL_TTL:
            query = urlencode({"location[directory]": cwd})
            records = self.read("model?" + query, list)
            if records is None:
                return None
            limits = {}
            for entry in map(parse._object, records):
                provider, mid = entry.get("providerID"), entry.get("id")
                limit = parse._object(entry.get("limit")).get("context")
                if isinstance(provider, str) and isinstance(mid, str) and type(limit) is int and limit > 0:
                    limits[f"{provider}/{mid}"] = limit
            self.models[cwd] = (now, limits)
        return self.models[cwd][1].get(model)


def _identity_key(database):
    if not service.path_binary():
        return None
    file = service.registration_path()
    try:
        st = file.lstat()
    except OSError:
        return None
    registration = (file, st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_mode, st.st_size)
    db = _database_key(database)
    return (registration, db) if db else None


def _database_key(database):
    try:
        st = database.stat()
    except OSError:
        return None
    return database, st.st_dev, st.st_ino


def _close_verification(verification):
    try:
        _, client = verification.result()
    except Exception:
        return
    if client is not None:
        client.close_poll()


def _verify(database, result):
    budget = service.PollBudget(VERIFY_SECONDS, VERIFY_SECONDS)
    client = None
    try:
        client = service.verified_client(database, budget=budget)
        budget.remaining()
        if client.version == service.TESTED_VERSION:
            result.set_result((time.monotonic(), client))
            return
    except (service.ServiceError, service.PollBudgetExpired):
        pass
    except Exception as exc:
        if client is not None:
            client.close_poll()
        result.set_exception(exc)
        return
    if client is not None:
        client.close_poll()
    result.set_result((0, None))


_live = LiveService()


def list_live(conn, table, live=None, *, root=None):
    live = live or _live
    live.budget = service.PollBudget()
    tabs = {}
    collisions = set()
    try:
        database = Path(root or source.data_home()) / source.DATABASE
        database_key = _database_key(database)
        if live._card_database != database_key:
            live.cards.clear()
            live._card_database = database_key
        tabs = opencode_tabs.active_tabs(table)
        collisions = {sid for sid in tabs if agents.collision(conn, sid, agents.OPENCODE)}
        tabs = {sid: pid for sid, pid in tabs.items() if sid not in collisions}
        running = live.active(database)
        if running is not None:
            collisions.update(sid for sid in running - tabs.keys() - collisions
                              if agents.collision(conn, sid, agents.OPENCODE))
            running = running - collisions
        client = live.client
        pending = live.pending.copy()
        try:
            cards = _cards(conn, table, live, database, tabs, running)
            if _database_key(database) != database_key:
                live.cards.clear()
                live.invalidate()
                return _fallback(live, table, tabs)
            if live.client is not client or (client is not None and live.key != _identity_key(database)):
                live.invalidate()
                return _fallback(live, table, tabs)
            live.budget.remaining()
        except service.PollBudgetExpired:
            if live.client is client:
                live.pending = pending
            raise
        live.cards = {card["session_id"]: card for card in cards}
        return cards
    except service.PollBudgetExpired:
        live.close_poll()
        live.available = False
        live._start_verification(live.key)
        return _fallback(live, table, tabs)
    finally:
        live.budget = None


def _fallback(live, table, tabs):
    live.cards = {sid: live.cards[sid] for sid in tabs.keys() & live.cards.keys()}
    verifying = live.verifying
    return [{**(live.cards.get(sid) or make_card(agents.OPENCODE, sid)),
             **_process_fields(table, pid), "status": "idle", "activity": "idle",
             "service": {"running": None, "generation": None, "verifying": verifying,
                         "dialog": None, "provider_limit": None, "pending_known": False},
             "waiting_for": None, "waiting_evidence": False, "queued": [], "catalog_pending": False,
             "eligibility": {"reply": False, "answer": False, "stop": False, "move": False}}
            for sid, pid in sorted(tabs.items())]


def _cards(conn, table, live, database, tabs, running):
    visible = set(tabs) | (running or set())
    for sid in live.pending.keys() - visible:
        del live.pending[sid]
    out = []
    client = live.client
    for sid in sorted(visible):
        live.budget.remaining()
        row, messages = _snapshot(database, sid, live.budget)
        is_running = sid in running if running is not None else None
        card = _card(conn, row, messages, table, sid, tabs.get(sid), is_running, live)
        if live.client is not client:
            break
        out.append(card)
    return out


def poll_live(conn, context):
    try:
        cards = list_live(conn, context.processes, root=context.root(agents.OPENCODE))
    except Exception as exc:
        _live.invalidate()
        active.log_poll_error(agents.OPENCODE, exc)
        try:
            tabs = opencode_tabs.active_tabs(context.processes)
            tabs = {sid: pid for sid, pid in tabs.items() if not agents.collision(conn, sid, agents.OPENCODE)}
        except Exception:
            tabs = {}
        return Poll([], healthy=False, tabs=tabs, service_available=False)
    return Poll(cards, service_available=_live.available)
