"""Write a new session through the same local import route as OpenCode 2's session import."""
from __future__ import annotations

import secrets
import sqlite3

from . import agent_opencode, opencode_service as service, opencode_tabs
from .convert_write import ConvertError, Destination, Draft


def _tokens():
    return {"input": 0, "output": 0, "reasoning": 0, "cache": {"read": 0, "write": 0}}


def _records(messages, sid, now):
    # Stable prefix lets the catalog skip this copied history even after an index rebuild.
    for seq, (role, text, _) in enumerate(messages):
        fields = {"id": f"msg_atlas{sid[4:]}_{seq:08d}", "type": role, "time": {"created": now}}
        if role == "user":
            yield dict(fields, text=text)
        else:
            fields["time"]["completed"] = now
            yield dict(fields, agent="build", model={"providerID": "session-atlas", "id": "import"},
                       content=[{"type": "text", "text": text}], finish="stop", cost=0, tokens=_tokens())
    yield {"id": f"msg_atlas{sid[4:]}_{len(messages):08d}", "type": "idle",
           "time": {"created": now}, "outcome": "succeeded"}


def _saved(database, sid, cwd, messages):
    # A transport failure can follow a successful commit. Never repeat the import.
    try:
        with agent_opencode.open_readonly(database) as db:
            rows = db.execute("SELECT m.id FROM session_message m JOIN session_v2 s ON s.id=m.session_id "
                              "WHERE s.id=? AND s.directory=? ORDER BY m.seq LIMIT ?", (sid, cwd, len(messages)))
            return [row["id"] for row in rows] == [m["id"] for m in messages]
    except (OSError, sqlite3.Error):
        return False


def destination(cwd):
    home = agent_opencode.data_home()

    def prepare(messages, at):
        # Resolve the selected profile before taking the catalog writer lock. Only the local
        # service writes its database. Never submit the copied text as an executable prompt.
        try:
            client = service.Client(service.ensure())
            if client.version != service.TESTED_VERSION:
                raise service.ServiceError("version_warning")
            opencode_tabs.verify_profile(client)
        except service.ServiceError as exc:
            raise ConvertError(str(exc)) from exc
        sid = "ses_" + secrets.token_hex(13)
        now = int(at.timestamp() * 1000)
        location = {"directory": cwd}
        payload = {"location": location, "messages": list(_records(messages, sid, now))}
        database = (home / agent_opencode.DATABASE).resolve()
        path = agent_opencode._session_ref(database, sid).locator

        def publish(title):
            payload["info"] = {"id": sid, "title": title or sid, "time": {"created": now, "updated": now},
                               "projectID": "global", "location": location, "cost": 0, "tokens": _tokens()}
            try:
                result = client.call("POST", "experimental/session/import", payload, timeout=15)
                row = result.get("data") if isinstance(result, dict) else None
                place = row.get("location") if isinstance(row, dict) else None
                if not isinstance(place, dict) or row.get("id") != sid or place.get("directory") != cwd:
                    raise service.ServiceError("request_failed", dispatched=True)
            except service.ServiceError as exc:
                if exc.dispatched and _saved(database, sid, cwd, payload["messages"]):
                    return
                raise ConvertError(str(exc)) from exc

        return Draft(sid, path, publish)

    return Destination(str(home), prepare)
