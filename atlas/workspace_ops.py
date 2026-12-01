"""Validate and apply operation batches to a private copy of the layout."""
from copy import deepcopy
from uuid import uuid4

from .workspace_model import (
    dimensions,
    item_id,
    item_keys,
    launch_attempt,
    make_item,
    name_of,
    positions,
    root_session,
    sequence,
    token,
    validate_item,
)


class Conflict(Exception):
    """The operation's preconditions no longer hold."""


def _shape(board):
    return {"name": board["name"], "columns": board["columns"], "rows": board["rows"],
                "slots": [item_id(slot) for slot in board["slots"]]}


class Transaction:
    def __init__(self, boards, now):
        self.boards = boards
        self.now = now
        self.results = []

    def apply(self, ops):
        handlers = {"create": self.create, "rename": self.rename, "resize": self.resize,
                    "delete": self.delete, "reorder": self.reorder, "assign": self.assign,
                    "lease": self.lease, "bind-lease": self.bind, "rebind": self.rebind}
        for op in ops:
            if not isinstance(op, dict) or not isinstance(op.get("op"), str) or op["op"] not in handlers:
                raise ValueError("operation")
            self.results.append(handlers[op["op"]](op))
        return self.results

    def board(self, ident):
        ident = token(ident, "board")
        if ident.startswith("@") and ident[1:].isdigit() and len(ident) < 10:
            index = int(ident[1:])
            if index < len(self.results):
                result = self.results[index]
                if result.get("op") == "create":
                    ident = result["board"]
        for board in self.boards:
            if board["id"] == ident:
                return board
        raise Conflict()

    def position(self, op):
        board = self.board(op.get("board"))
        index = op.get("index")
        if type(index) is not int or index < 0:
            raise ValueError("index")
        if index >= len(board["slots"]):
            raise Conflict()
        return board, index

    def expect(self, slot, op):
        if "expect" not in op:
            raise ValueError("expect")
        if item_id(slot) != op["expect"]:
            raise Conflict()

    def create(self, op):
        cols, rows = op.get("columns"), op.get("rows")
        size = dimensions(cols, rows)
        at = op.get("at", len(self.boards))
        if type(at) is not int or at < 0:
            raise ValueError("at")
        restore = op.get("restore")
        ident, slots = uuid4().hex, [None] * size
        if restore is not None:
            if not isinstance(restore, dict):
                raise ValueError("restore")
            ident = token(restore.get("id"), "board")
            slots = [self.restore_slot(slot) if slot else None for slot in sequence(restore.get("slots"), "slots")]
            if any(b["id"] == ident for b in self.boards) or len(slots) != size:
                raise Conflict()
        board = {"id": ident, "name": name_of(op.get("name")), "columns": cols, "rows": rows, "slots": slots}
        self.boards.insert(at, board)
        return {"op": "create", "board": ident, "after": _shape(board)}

    def rename(self, op):
        board = self.board(op.get("board"))
        before = board["name"]
        if before != op.get("from"):
            raise Conflict()
        board["name"] = name_of(op.get("name"))
        return {"board": board["id"], "before": before, "after": board["name"]}

    def resize(self, op):
        board = self.board(op.get("board"))
        cols, rows = op.get("columns"), op.get("rows")
        size = dimensions(cols, rows)
        before = deepcopy(board)
        if "from" in op and op["from"] != [board["columns"], board["rows"]]:
            raise Conflict()
        drop = sequence(op.get("drop"), "drop")
        if any(slot and item_id(slot) not in drop for slot in board["slots"][size:]):
            raise Conflict()
        board.update(columns=cols, rows=rows, slots=(board["slots"] + [None] * size)[:size])
        return {"board": board["id"], "before": before, "after": _shape(board)}

    def delete(self, op):
        board = self.board(op.get("board"))
        if "from" in op and op["from"] != _shape(board):
            raise Conflict()
        at = self.boards.index(board)
        self.boards.pop(at)
        return {"board": board["id"], "before": board, "at": at}

    def reorder(self, op):
        order = list(dict.fromkeys(token(value, "board") for value in sequence(op.get("order"), "order")))
        rank = {ident: index for index, ident in enumerate(order)}
        self.boards.sort(key=lambda b: rank.get(b["id"], len(rank)))
        return {}

    def restore_slot(self, slot):
        validate_item(slot)
        if slot["lease"] is not None:
            return None
        result = deepcopy(slot)
        result["session"] = root_session(slot["session"])
        return result

    def assign(self, op):
        items = {slot["item"]: slot for _, _, slot in positions(self.boards)}
        edits = []
        seen = set()
        for change in sequence(op.get("changes"), "changes"):
            if not isinstance(change, dict) or "value" not in change:
                raise ValueError("change")
            board, index = self.position(change)
            key = board["id"], index
            if key in seen:
                raise ValueError("duplicate position")
            seen.add(key)
            before = board["slots"][index]
            self.expect(before, change)
            value = change["value"]
            if isinstance(value, str):
                if value not in items:
                    raise Conflict()
                after = items[value]
            elif isinstance(value, dict) and "new" in value:
                after = make_item(value["new"])
            elif isinstance(value, dict) and "restore" in value:
                after = self.restore_slot(value["restore"])
                if item_id(after) in items:
                    raise Conflict()
            elif value is None:
                after = None
            else:
                raise ValueError("value")
            edits.append((board, index, before, after))
        for board, index, _, after in edits:
            board["slots"][index] = after
        return {"changes": [{"board": b["id"], "index": i, "before": deepcopy(old), "after": item_id(new)}
                            for b, i, old, new in edits]}

    def lease(self, op):
        attempt = token(op.get("attempt"), "attempt")
        for _, _, slot in positions(self.boards):
            if launch_attempt(slot) == attempt:
                return {"item": slot["item"]}
        board, index = self.position(op)
        self.expect(board["slots"][index], op)
        slot = make_item({})
        slot["lease"] = {"attempt": attempt, "expires": self.now + 60}
        board["slots"][index] = slot
        return {"item": slot["item"]}

    def bind(self, op):
        ident, attempt = token(op.get("item"), "item"), token(op.get("attempt"), "attempt")
        tab = token(op.get("tab"), "tab")
        host = token(op.get("host"), "host", nullable=True)
        for board, index, slot in positions(self.boards):
            if slot["item"] != ident:
                continue
            if slot["tab"] == tab and slot["host"] == host:
                return {"item": ident}
            if (slot["lease"] or {}).get("attempt") == attempt:
                # Keep retry identity on the binding after the lease ends.
                replacement = dict(slot, tab=tab, host=host, lease=None, attempt=attempt)
                if self.binding_available(replacement):
                    slot.update(replacement)
                    return {"item": ident}
                # The tab already sits elsewhere: free the reservation instead of letting it expire.
                board["slots"][index] = None
        return {"unassigned": True}

    def binding_available(self, item):
        keys = set(item_keys(item))
        return not any(keys.intersection(item_keys(slot)) for _, _, slot in positions(self.boards)
                       if slot["item"] != item["item"])

    def rebind(self, op):
        ident, host = token(op.get("item"), "item"), token(op.get("host"), "host")
        source, target = op.get("from"), op.get("to")
        if not isinstance(target, dict) or not isinstance(source, dict):
            raise ValueError("binding")
        requires = op.get("requires")
        if requires and (not isinstance(requires, dict) or not any(
            slot["item"] == requires.get("item") and slot["host"] in (None, host) and not slot["lease"]
            and requires.get("from") == {"tab": slot["tab"], "session": slot["session"]}
            for _, _, slot in positions(self.boards)
        )):
            return {}
        tab = token(target.get("tab"), "tab", nullable=True)
        for _, _, slot in positions(self.boards):
            if slot["item"] != ident or slot["lease"] or slot["host"] not in (None, host):
                continue
            if source != {"tab": slot["tab"], "session": slot["session"]}:
                return {}
            session = root_session(target.get("session"))
            replacement = dict(slot, tab=tab, host=host if tab else None, session=session)
            retire = tab != slot["tab"]
            if retire:
                replacement.pop("attempt", None)
            if self.binding_available(replacement):
                slot.update(replacement)
                if retire:
                    slot.pop("attempt", None)
                return {"item": ident}
        return {}
