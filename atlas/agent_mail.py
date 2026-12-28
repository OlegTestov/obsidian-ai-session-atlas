#!/usr/bin/env python3
"""agent-mail: a tiny mailbox shared by local agents (Claude Code, Codex, ...).

Messages are JSON files under $AGENT_MAIL_HOME (default ~/.agent-mail):
  <name>/inbox/<time>-<id>.json   unread
  <name>/read/<time>-<id>.json    read
Run as an MCP stdio server (no arguments) or as a CLI:
  agent_mail.py send <from> <to> <text...>
  agent_mail.py send-title <from> <title> <text...>
  agent_mail.py inbox <name> [--wait SECONDS] [--peek]
  agent_mail.py watch <name> [--timeout SECONDS]   exit 0 and print when mail arrives (for background waiters)
  agent_mail.py peers
  agent_mail.py register <name> <session-id>      bind a mailbox to an agent session (a terminal host can then nudge it)
Standard library only; Python 3.8+.
"""

import contextlib
import datetime
import json
import os
import re
import stat
import subprocess
import sys
import time
import unicodedata
import uuid

HOME = os.path.expanduser(os.environ.get("AGENT_MAIL_HOME", "~/.agent-mail"))
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,39}$")
MAX_TEXT = 100_000
MAX_WAIT = 50  # Codex cancels a tool call after 60 s by default
TAB_DIR = ".atlas-tabs"
TAB_TTL = 30  # Session Atlas refreshes its open-tab snapshots every 5 seconds.
TAB_LIMIT = 2 * 1024 * 1024
UUID_PATTERN = r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
UUID_RE = re.compile(UUID_PATTERN.replace("a-fA-F", "a-f"))
TITLE_STATUS = re.compile(r"^[✳◐◓◑◒\u2800-\u28ff] ")


def mail_registry(rows):
    codecs, prefixes = {}, set()
    for row in rows:
        kind, mode = row["id"], row.get("mailDelivery", "none")
        prefix, codec = row.get("mailPrefix"), row.get("mailCodec")
        if mode == "none" and not {"mailPrefix", "mailCodec", "mailPattern"}.intersection(row):
            continue
        if (mode not in ("terminal", "service") or not isinstance(prefix, str)
                or not re.fullmatch(r"[a-z]", prefix) or codec not in ("uuid", "lower")):
            raise ValueError(f"Malformed mail contract for agent {kind}")
        if prefix in prefixes:
            raise ValueError(f"Duplicate mail prefix: {prefix}")
        pattern = row.get("mailPattern", row["idPattern"])
        if pattern == "uuid":
            pattern = UUID_RE.pattern
        if not isinstance(pattern, str) or not (pattern.startswith("^") and pattern.endswith("$")):
            raise ValueError(f"Unanchored mail id pattern for agent {kind}")
        codecs[kind] = (prefix, codec, re.compile(pattern, re.ASCII))
        prefixes.add(prefix)
    return codecs


try:
    with open(os.path.join(os.path.dirname(__file__), "agents.json"), encoding="utf-8") as registry_file:
        rows = json.load(registry_file)
        if not rows:
            raise ValueError("Empty agent registry")
        MAIL = mail_registry(rows)
except (OSError, ValueError, TypeError, KeyError, re.error):
    # Standalone copies and upgrades can start beside the previous registry, or without one.
    print("Agent Mail: using built-in mail registry", file=sys.stderr)
    MAIL = {"claude": ("c", "uuid", UUID_RE), "codex": ("x", "uuid", UUID_RE),
            "opencode": ("o", "lower", re.compile(r"ses_[A-Za-z0-9]{20,28}"))}


def _name(n):
    n = (n or "").strip().lower()
    if not NAME_RE.match(n):
        raise ValueError(f"bad mailbox name {n!r}: use a-z, 0-9, '.', '_', '-' (max 40)")
    return n


def _dir(name, sub):
    d = os.path.join(HOME, name, sub)
    os.makedirs(d, exist_ok=True)
    return d


def touch(name):
    """Mark a mailbox as present (shown by peers)."""
    _dir(_name(name), "inbox")
    with open(os.path.join(HOME, _name(name), ".seen"), "w") as f:
        f.write(str(time.time()))


def _ancestor_pids(pid=None, depth=8):
    """Parent pids of this process, nearest first; empty when ps is unavailable."""
    pid, found = pid or os.getpid(), []
    for _ in range(depth):
        try:
            done = subprocess.run(
                ["ps", "-o", "ppid=", "-p", str(pid)], capture_output=True, text=True, timeout=2
            )
            pid = int(done.stdout.strip())
        except (OSError, ValueError, subprocess.SubprocessError):
            return []
        if pid <= 1:
            break
        found.append(pid)
    return found


def _own_route(sender, routes=None):
    """The open Session Atlas tab this process runs in, so a reply can reach that very session."""
    kind = sender if sender in MAIL else None
    tabs = [
        tab
        for tab in (open_tabs() if routes is None else routes)
        if isinstance(tab.get("pid"), int) and tab["pid"] > 1
        and (kind is None or tab["agent"] == kind)
    ]
    if not tabs:
        return None
    ancestors = set(_ancestor_pids())
    return next((tab for tab in tabs if tab["pid"] in ancestors), None)


def send(sender, to, text, thread=None):
    sender, to = _name(sender), _name(to)
    if not text or not text.strip():
        raise ValueError("empty message")
    if len(text) > MAX_TEXT:
        raise ValueError(f"message longer than {MAX_TEXT} characters")
    if isinstance(thread, (int, float)) and not isinstance(thread, bool):
        thread = str(thread)  # models sometimes send a numeric label; the reader accepts text only
    if thread is not None and not isinstance(thread, str):
        raise ValueError("thread must be text")
    routes = open_tabs(refuse=(sender, to))
    now = time.time()
    msg = {
        "id": uuid.uuid4().hex[:12],
        "from": sender,
        "to": to,
        "at": round(now, 3),
        "at_text": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(now)),
        "thread": thread,
        "text": text,
    }
    route = _own_route(sender, routes)
    if route:
        msg["reply_to"], msg["from_title"] = route["mailbox"], " ".join(route["title"].split())[:100]
    inbox = _dir(to, "inbox")
    fn = f"{int(now * 1000):013d}-{msg['id']}.json"
    tmp = os.path.join(inbox, "." + fn + ".tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(msg, f, ensure_ascii=False)
    os.replace(tmp, os.path.join(inbox, fn))  # atomic: a reader never sees half a file
    touch(sender)
    return msg


def register(name, session_id):
    """Bind a mailbox to a session so a terminal host can prompt the agent to read it."""
    name, sid = _name(name), (session_id or "").strip()
    if not re.match(r"^[A-Za-z0-9_-]{8,80}$", sid):
        raise ValueError(f"bad session id {sid!r}")
    touch(name)
    tmp = os.path.join(HOME, name, ".session.tmp")
    with open(tmp, "w") as f:
        f.write(sid + "\n")
    os.replace(tmp, os.path.join(HOME, name, "session"))
    return sid


def _unread(name):
    inbox = _dir(name, "inbox")
    return sorted(f for f in os.listdir(inbox) if f.endswith(".json") and not f.startswith("."))


def inbox(name, wait=0, peek=False, *, before_read=None):
    name = _name(name)
    touch(name)
    end = time.time() + max(0, min(float(wait or 0), MAX_WAIT))
    files = _unread(name)
    while not files and time.time() < end:
        time.sleep(0.5)
        files = _unread(name)
    if before_read is not None:
        before_read()
    if name.startswith("atlas-"):
        open_tabs(refuse=(name,))
    out, src, dst = [], _dir(name, "inbox"), _dir(name, "read")
    for f in files:
        claimed = None
        try:
            if peek:
                path = os.path.join(src, f)
            else:
                path = os.path.join(dst, f)
                os.replace(os.path.join(src, f), path)  # the claim: only one reader wins the rename
                claimed = path
            with open(path, encoding="utf-8") as fh:
                letter = json.load(fh)
        except OSError:
            if claimed:
                with contextlib.suppress(OSError):
                    os.replace(claimed, os.path.join(src, f))  # not read: let the next call try again
            continue
        except ValueError:
            continue
        if _valid(letter):  # `_fmt` needs these fields; any other letter stays in read/
            out.append(letter)
    return out


def _text(value):
    """A string the MCP output can encode: a lone surrogate from a hand-made file would break the batch."""
    if not isinstance(value, str):
        return False
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def _valid(letter):
    """The fields `_fmt` and `_sender` read, with the types they assume."""
    return (isinstance(letter, dict)
            and all(_text(letter.get(k)) for k in ("id", "from", "text", "at_text"))
            and all(letter.get(k) is None or _text(letter[k]) for k in ("thread", "reply_to", "from_title")))


def _title_key(title):
    return unicodedata.normalize("NFC", " ".join(title.split())).casefold()


def _tab_mailbox(agent, sid):
    row = MAIL.get(agent) if isinstance(agent, str) else None
    if not row or not isinstance(sid, str) or not row[2].fullmatch(sid):
        return None
    prefix, codec, _ = row
    suffix = sid.replace("-", "") if codec == "uuid" else sid.lower()
    mailbox = f"atlas-{prefix}-{suffix}"
    return mailbox if NAME_RE.fullmatch(mailbox) else None


def _read_snapshot(file):
    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as fh:
        info = os.fstat(fh.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > TAB_LIMIT:
            return None
        if not 0 <= time.time() - info.st_mtime <= TAB_TTL:
            return None
        raw = fh.read(TAB_LIMIT + 1)
    if len(raw) > TAB_LIMIT:
        return None
    return info.st_mtime, json.loads(raw)


def open_tabs(root=None, owner=None, *, refuse=()):
    """Read the freshest unambiguous binding, optionally requiring its publisher."""
    by_mailbox, ambiguous, owned = {}, set(), set()
    directory = os.path.join(HOME if root is None else root, TAB_DIR)
    owner_file = None if owner is None else owner + ".json"
    try:
        if not stat.S_ISDIR(os.lstat(directory).st_mode):
            return []
        with os.scandir(directory) as files:
            for file in files:
                if not file.name.endswith(".json") or not UUID_RE.fullmatch(file.name[:-5]):
                    continue
                try:
                    snapshot = _read_snapshot(file)
                except (OSError, ValueError):
                    continue
                if not snapshot or not isinstance(snapshot[1], list):
                    continue
                seen, tabs = snapshot
                for tab in tabs:
                    if not isinstance(tab, dict):
                        continue
                    agent, sid, title = tab.get("agent"), tab.get("id"), tab.get("title")
                    if not isinstance(title, str) or not 0 < len(title) <= 1000 or not _title_key(title):
                        continue
                    mailbox = _tab_mailbox(agent, sid)
                    if mailbox is None or tab.get("mailbox") != mailbox:
                        continue
                    if mailbox in by_mailbox and by_mailbox[mailbox][1]["id"] != sid:
                        ambiguous.add(mailbox)
                    if file.name == owner_file:
                        owned.add(mailbox)
                    if mailbox not in by_mailbox or by_mailbox[mailbox][0] <= seen:
                        by_mailbox[mailbox] = (seen, tab)
    except OSError:
        pass
    if ambiguous.intersection(refuse):
        raise ValueError("Multiple active sessions share this mailbox. It is disabled until only one remains.")
    return [by_mailbox[name][1] for name in sorted(by_mailbox.keys() - ambiguous)
            if owner is None or name in owned]


def _matches_title(tab, key):
    visible = _title_key(tab["title"])
    if visible == key:
        return True
    # Both TUIs can prefix the OSC title with an activity symbol.
    return TITLE_STATUS.sub("", visible) == TITLE_STATUS.sub("", key)


def mailbox_for_title(title, agent=None):
    if not isinstance(title, str) or not 0 < len(title) <= 1000 or not _title_key(title):
        raise ValueError("provide the terminal tab title in to_title")
    if agent is not None and not (isinstance(agent, str) and agent in MAIL):
        raise ValueError("to_agent must be " + " or ".join(", ".join(MAIL).rsplit(", ", 1)))
    key = _title_key(title)
    matches = [tab for tab in open_tabs() if _matches_title(tab, key) and (agent is None or tab["agent"] == agent)]
    if not matches:
        raise ValueError(
            "no open Session Atlas tab with that title; check the title, tab and Wake agents on new mail setting"
        )
    if len(matches) > 1:
        choices = [{"to": tab["mailbox"], "agent": tab["agent"], "session": tab["id"]} for tab in matches]
        raise ValueError(
            "multiple open tabs have that title; ask which session to use. Candidates: "
            + json.dumps(choices, ensure_ascii=False)
        )
    return matches[0]["mailbox"]


def _limit_time(value):
    if not isinstance(value, str) or not re.fullmatch(r"20\d{2}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", value):
        return None
    try:
        return datetime.datetime.fromisoformat(value[:-1] + "+00:00").timestamp()
    except ValueError:
        return None


def _visible_limit(tab):
    raw = tab.get("usage_limit")
    if not isinstance(raw, dict):
        return None
    expiry = _limit_time(raw.get("expires_at"))
    if expiry is None or not 0 < expiry - time.time() <= 8 * 86400:
        return None
    reset = _limit_time(raw.get("reset_at"))
    label = raw.get("reset_text")
    if not isinstance(label, str) or not re.fullmatch(r"[A-Za-z0-9 _+:()/\-]{1,80}", label):
        label = None
    return {"kind": "usage_limit", "reset_at": raw["reset_at"] if reset == expiry else None, "reset_text": label}


def recipient_limit(mailbox):
    tabs = open_tabs()
    target = next((tab for tab in tabs if tab["mailbox"] == mailbox), None)
    if target is None:
        try:
            with open(os.path.join(HOME, _name(mailbox), "session"), encoding="utf-8") as binding:
                sid = binding.read(128).strip()
        except (OSError, UnicodeError):
            return None
        matches = [tab for tab in tabs if tab["id"] == sid]
        if len(matches) == 1:
            target = matches[0]
    return _visible_limit(target) if target else None


def _shared_sender_notice(msg, args):
    # A reply to the shared default name reaches no session, and nobody notices until someone waits for it.
    if args.get("as") or msg.get("reply_to"):
        return ""
    return (
        f" Sent from the shared mailbox {msg['from']}: a reply goes there and no session is prompted to read it."
        " If you have your own mailbox (named in your mail prompts, e.g. atlas-c-…), send again with as set to it."
    )


def _has_reader(mailbox):
    if any(tab["mailbox"] == mailbox for tab in open_tabs()):
        return True
    try:
        return os.path.isfile(os.path.join(HOME, _name(mailbox), "session"))
    except ValueError:
        return False


def _unread_box_notice(mailbox):
    if _has_reader(mailbox):
        return ""
    return (
        f" Delivered, but no open session reads {mailbox}: nobody will be prompted."
        " Check the address with mail_peers."
    )


def _limit_notice(limit):
    if not limit:
        return ""
    when = limit["reset_text"] or limit["reset_at"]
    reset = f" Reported reset: {when}." if when else " No reset time was shown."
    return f" Recipient has reached a usage limit.{reset} The letter is queued; wait rather than resending."


def peers():
    rows = []
    if os.path.isdir(HOME):
        for n in sorted(os.listdir(HOME)):
            if not NAME_RE.match(n):
                continue
            try:
                with open(os.path.join(HOME, n, ".seen"), encoding="utf-8") as file:
                    seen = float(file.read())
            except (OSError, ValueError):
                seen = None
            try:
                with open(os.path.join(HOME, n, "session"), encoding="utf-8") as file:
                    sess = file.read().strip()
            except OSError:
                sess = None
            rows.append(
                {
                    "name": n,
                    "unread": len(_unread(n)),
                    "session": sess,
                    "last_seen": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(seen)) if seen else None,
                }
            )
    by_name = {row["name"]: row for row in rows}
    tabs = open_tabs()
    limits_by_session = {tab["id"]: limit for tab in tabs if (limit := _visible_limit(tab))}
    for row in rows:
        limit = limits_by_session.get(row.get("session"))
        if limit:
            row["status"] = limit
    for tab in tabs:
        name = tab["mailbox"]
        row = by_name.get(name)
        if row is None:
            row = {"name": name, "unread": 0, "last_seen": None}
            rows.append(row)
        row.update(session=tab["id"], title=tab["title"], agent=tab["agent"])
        if limit := _visible_limit(tab):
            row["status"] = limit
    return sorted(rows, key=lambda row: row["name"])


NO_REPLY = "(no reply needed)"
REPLY_HINT = ("The sender can't see your screen: answer via mail_send (to: {addr}{thread}). "
              f"End your answer with {NO_REPLY!r} unless you need a reply to it.")
INSTRUCTIONS = (
    "Use mail_peers and mail_send to message any local agent session — Claude Code, Codex or OpenCode — "
    "including sessions Claude Code's own session list does not show, "
    "and find a session by its tab title in mail_peers. "
    "After reading a letter, answer its sender with mail_send at the address the letter names, "
    f"unless the letter ends with {NO_REPLY!r}. End a letter, an answer included, with {NO_REPLY!r} "
    "when you need no answer to it; otherwise two agents keep thanking each other."
)


def _reply_addr(m):
    reply = m.get("reply_to")
    return reply if isinstance(reply, str) and NAME_RE.match(reply) else m["from"]


def _sender(m):
    title = m.get("from_title")
    if _reply_addr(m) == m["from"] or not isinstance(title, str):
        return m["from"]
    shown = " ".join(title.split())[:100]
    return f"{m['from']} (tab {shown!r})" if shown else m["from"]


def _hint(m):
    if m["text"].rstrip().lower().endswith(NO_REPLY):
        return ""
    thread = f", thread: {m['thread']}" if m.get("thread") else ""
    return "\n" + REPLY_HINT.format(addr=_reply_addr(m), thread=thread)


def _fmt(msgs):
    if not msgs:
        return "No new messages."
    return "\n\n".join(
        f"[{m['at_text']}] from {_sender(m)}"
        + (f" (thread {m['thread']})" if m.get("thread") else "")
        + f" id={m['id']}:\n{m['text']}"
        + _hint(m)
        for m in msgs
    )


# ---------------- MCP stdio server ----------------
TOOLS = [
    {
        "name": "mail_send",
        "description": "Send mail to a local Claude Code, Codex or OpenCode session. "
        "If the user gives a tab title, copy it exactly into to_title, including non-English text, "
        'as in to_title="Review | Local". '
        "Use to only for a known mailbox name. "
        "For multiple matching tabs, ask the user which session to use; never guess. "
        "To answer a letter, send to the address its reply line names (to), not to the sender name. "
        f"End a letter with {NO_REPLY!r} when you need no answer. "
        "If a reply is delayed, call mail_peers to check the recipient's usage limit before resending.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "to": {"type": "string", "description": "Known mailbox name; omit when using to_title"},
                "to_title": {
                    "type": "string",
                    "description": "Title shown on the recipient's open Session Atlas terminal tab",
                },
                "to_agent": {
                    "type": "string",
                    "enum": list(MAIL),
                    "description": "Optional agent filter when the user names the recipient's agent type",
                },
                "text": {"type": "string", "description": "Message text"},
                "thread": {"type": "string", "description": "Optional thread label, e.g. 'ux5'"},
                "as": {"type": "string", "description": "Sender name; defaults to AGENT_MAIL_NAME"},
            },
            "required": ["text"],
        },
    },
    {
        "name": "mail_inbox",
        "description": "Read and mark as read new messages for this agent. "
        f"The sender can't see your screen: answer each letter with mail_send unless it ends with {NO_REPLY!r}, "
        f"and end your answer with {NO_REPLY!r} unless you need a reply to it. "
        "Set wait (seconds, max 50) to wait for a message if none is there yet.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "wait": {"type": "number", "description": "Seconds to wait for the first message (0-50)"},
                "peek": {"type": "boolean", "description": "Do not mark as read"},
                "as": {"type": "string", "description": "Mailbox name; defaults to AGENT_MAIL_NAME"},
            },
        },
    },
    {
        "name": "mail_register",
        "description": "Bind this mailbox to your agent session id, so a terminal host "
        "(the Session Atlas plugin) can type a 'you have mail' nudge into your terminal when you are idle.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "session_id": {"type": "string", "description": "Your Claude Code, Codex or opencode session id"},
                "as": {"type": "string", "description": "Mailbox name; defaults to AGENT_MAIL_NAME"},
            },
            "required": ["session_id"],
        },
    },
    {
        "name": "mail_peers",
        "description": "List mailboxes and open tab titles for Claude Code, Codex and OpenCode sessions. "
        'Use the title with mail_send, for example to_title="Review | Local". '
        "Check a recipient here if a reply is delayed. "
        "A status of usage_limit means to wait for the reported reset before expecting a reply.",
        "inputSchema": {"type": "object", "properties": {}},
    },
]


def _me(args):
    me = (args or {}).get("as") or os.environ.get("AGENT_MAIL_NAME")
    if not me:
        raise ValueError("no mailbox name: set AGENT_MAIL_NAME in the MCP config or pass 'as'")
    return _name(me)


def _call(name, args, *, before_read=None):
    if name == "mail_send":
        to, title = args.get("to"), args.get("to_title")
        if (to is None) == (title is None) or (to is not None and "to_agent" in args):
            raise ValueError("use either to for a mailbox or to_title with optional to_agent")
        recipient = to if to is not None else mailbox_for_title(title, args.get("to_agent"))
        m = send(_me(args), recipient, args.get("text"), args.get("thread"))
        status = _limit_notice(recipient_limit(m["to"]))
        return (
            f"Sent to {m['to']} at {m['at_text']} (id {m['id']})."
            + (status or " If the recipient is slow to reply, check their status with mail_peers.")
            + _shared_sender_notice(m, args)
            + _unread_box_notice(m["to"])
        )
    if name == "mail_inbox":
        me, wait, peek, own = _me(args), args.get("wait", 0), bool(args.get("peek")), None
        if not args.get("as"):
            # AGENT_MAIL_NAME is shared by all tabs of an agent; letters to this tab lie in its own box.
            own = _own_route(me)
        if own is None or own["mailbox"] == me:
            return _fmt(inbox(me, wait, peek, before_read=before_read))
        shared = inbox(me, 0, peek, before_read=before_read)
        return _fmt(shared + inbox(own["mailbox"], 0 if shared else wait, peek, before_read=before_read))
    if name == "mail_register":
        return f"Mailbox {_me(args)} is bound to session {register(_me(args), args.get('session_id'))}."
    if name == "mail_peers":
        return json.dumps(peers(), ensure_ascii=False, indent=1)
    raise ValueError(f"unknown tool {name}")


def serve(*, dispatch=None, tools=None):
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError:
            continue
        rid, method, params = req.get("id"), req.get("method"), req.get("params") or {}
        if rid is None:  # notification
            continue
        if method == "initialize":
            res = {
                "protocolVersion": params.get("protocolVersion", "2025-06-18"),
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "agent-mail", "version": "0.1.0"},
                "instructions": INSTRUCTIONS,
            }
        elif method == "tools/list":
            res = {"tools": TOOLS if tools is None else tools}
        elif method == "tools/call":
            try:
                name = params.get("name")
                arguments = params.get("arguments") or {}
                answer = _call(name, arguments) if dispatch is None else dispatch(name, arguments, params.get("_meta"))
                res = {"content": [{"type": "text", "text": answer}]}
            except Exception as e:  # report to the agent, keep the server alive
                res = {"content": [{"type": "text", "text": f"Error: {e}"}], "isError": True}
        elif method == "ping":
            res = {}
        else:
            print(
                json.dumps({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": f"no method {method}"}}),
                flush=True,
            )
            continue
        print(json.dumps({"jsonrpc": "2.0", "id": rid, "result": res}, ensure_ascii=False), flush=True)


def main(argv):
    if not argv:
        return serve()
    cmd, rest = argv[0], argv[1:]
    if cmd == "send" and len(rest) >= 3:
        message = send(rest[0], rest[1], " ".join(rest[2:]))
        print(message["id"])
        if notice := _limit_notice(recipient_limit(message["to"])):
            print(notice.strip(), file=sys.stderr)
    elif cmd == "send-title" and len(rest) >= 3:
        try:
            recipient = mailbox_for_title(rest[1])
            print(send(rest[0], recipient, " ".join(rest[2:]))["id"])
            if notice := _limit_notice(recipient_limit(recipient)):
                print(notice.strip(), file=sys.stderr)
        except ValueError as error:
            print(f"Error: {error}", file=sys.stderr)
            return 2
    elif cmd == "inbox" and rest:
        wait = float(rest[rest.index("--wait") + 1]) if "--wait" in rest else 0
        print(_fmt(inbox(rest[0], wait, "--peek" in rest)))
    elif cmd == "watch" and rest:
        name, timeout = _name(rest[0]), float(rest[rest.index("--timeout") + 1]) if "--timeout" in rest else 3600
        end = time.time() + timeout
        while time.time() < end:
            if _unread(name):
                print(_fmt(inbox(name, 0, peek=True)))
                return 0
            time.sleep(1)
        print("no mail")
        return 1
    elif cmd == "register" and len(rest) == 2:
        print(register(rest[0], rest[1]))
    elif cmd == "peers":
        print(json.dumps(peers(), ensure_ascii=False, indent=1))
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]) or 0)
