import json
import random
from concurrent.futures import ThreadPoolExecutor
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

from atlas import workspaces
from atlas.workspace_model import BUILD, legacy_boards, validate_boards


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("ATLAS_HOME", str(tmp_path))
    monkeypatch.setenv("ATLAS_CODEX_HOME", str(tmp_path / "codex"))


def apply(*ops):
    return workspaces.operate(workspaces.read()["generation"], list(ops))


def create(name="Board", columns=3, rows=1):
    return {"op": "create", "name": name, "columns": columns, "rows": rows}


def change(board, index, expect=None, value=None):
    return {"board": board, "index": index, "expect": expect, "value": value}


def assign(*changes):
    return {"op": "assign", "changes": list(changes)}


def new(session, tab=None, host=None):
    return {"new": {"session": session, "tab": tab, "host": host}}


def rebind(item, before, after, host="host"):
    return {"op": "rebind", "host": host, "item": item, "from": before, "to": after}


def binding(tab, session):
    return {"tab": tab, "session": session}


@pytest.mark.parametrize("action", ["place", "resize", "transfer"])
def test_cas_item_survives_rebind(action):
    a, b = [board["id"] for board in apply(create(), create("Other"))["boards"]]
    item = apply(assign(change(a, 2, value=new("before", "tab", "host"))))["boards"][0]["slots"][2]["item"]
    apply(rebind(item, binding("tab", "before"), binding("tab", "after")))
    ops = {
        "place": assign(change(a, 2, item, new("different"))),
        "resize": {"op": "resize", "board": a, "columns": 2, "rows": 1, "drop": [item]},
        "transfer": assign(change(a, 2, item), change(b, 0, value=item)),
    }
    result = apply(ops[action])
    if action == "transfer":
        assert result["boards"][1]["slots"][0]["session"] == "after"
    elif action == "resize":
        assert len(result["boards"][0]["slots"]) == 2
    else:
        assert result["boards"][0]["slots"][2]["session"] == "different"
    with pytest.raises(workspaces.Conflict):
        apply(assign(change(a, 0, item)))


def test_stale_rebind_is_a_noop():
    board = apply(create())["boards"][0]["id"]
    prior = apply(assign(change(board, 0, value=new("before", "tab", "host"))))
    item = prior["boards"][0]["slots"][0]["item"]
    after = apply(rebind(item, binding("stale", "before"), binding("tab", "after")))
    assert after["revision"] == prior["revision"]
    assert after["boards"] == prior["boards"]


def test_resume_clears_dead_item_before_rebinding():
    board = apply(create())["boards"][0]["id"]
    before = apply(assign(change(board, 0, value=new("old", "live", "host")),
                          change(board, 1, value=new("resume", "dead", "host"))))
    live, dead, _ = before["boards"][0]["slots"]
    after = apply(rebind(dead["item"], binding("dead", "resume"), binding("dead", None)),
                  rebind(live["item"], binding("live", "old"), binding("live", "resume")))
    assert [slot["session"] for slot in after["boards"][0]["slots"][:2]] == ["resume", None]


def test_codex_child_normalizes_on_write_and_migration(tmp_path, monkeypatch):
    from atlas import codex_procs

    monkeypatch.setattr(codex_procs, "restore_thread", lambda sid, home: ("root" if sid == "child" else sid, None))
    seed = {"id": "old", "name": "Old", "columns": 2, "rows": 1, "slots": ["child", None]}
    (tmp_path / "workspaces.json").write_text(json.dumps({"revision": 8, "boards": [seed]}))
    assert workspaces.read()["boards"][0]["slots"][0]["session"] == "root"
    with pytest.raises(workspaces.Conflict):
        apply(assign(change("old", 1, value=new("child"))))
    old = workspaces.read()["boards"][0]["slots"][0]["item"]
    assert apply(assign(change("old", 0, old, new("child"))))["boards"][0]["slots"][0]["session"] == "root"


def test_lease_is_idempotent_by_attempt():
    board = apply(create())["boards"][0]["id"]
    lease = {"op": "lease", "board": board, "index": 0, "expect": None, "attempt": "attempt"}
    first = apply(lease)
    second = apply({**lease, "index": 1})
    assert first == second
    item = first["boards"][0]["slots"][0]["item"]
    bound = apply({"op": "bind-lease", "item": item, "attempt": "attempt", "tab": "tab", "host": "host"})
    assert bound["boards"][0]["slots"][0]["item"] == item
    assert bound["boards"][0]["slots"][0]["lease"] is None


def test_lease_expires_lazily_on_read(monkeypatch):
    clock = [100]
    monkeypatch.setattr("time.time", lambda: clock[0])
    board = apply(create())["boards"][0]["id"]
    prior = apply({"op": "lease", "board": board, "index": 0, "expect": None, "attempt": "attempt"})
    clock[0] = 160
    assert workspaces.read()["boards"][0]["slots"][0]
    clock[0] = 161
    assert workspaces.read()["boards"][0]["slots"][0] is None
    assert workspaces.read()["revision"] == prior["revision"] + 1


@pytest.mark.parametrize("hosts", [(None, "one"), ("one", "two")])
def test_tab_instance_is_unique_across_hosts(hosts):
    board = apply(create())["boards"][0]["id"]
    prior = apply(assign(change(board, 0, value=new(None, "tab", hosts[0]))))
    with pytest.raises(workspaces.Conflict):
        apply(assign(change(board, 1, value=new(None, "tab", hosts[1]))))
    assert workspaces.read()["boards"] == prior["boards"]


def test_undo_cannot_duplicate_a_migrated_tab(tmp_path):
    seed = {"id": "legacy", "name": "Legacy", "columns": 1, "rows": 1, "slots": ["atlas-tab:tab"]}
    (tmp_path / "workspaces.json").write_text(json.dumps({"revision": 8, "boards": [seed]}))
    prior = apply({"op": "delete", "board": "legacy"}, create("Destination"),
                  assign(change("@1", 0, value=new(None, "tab", "host"))))
    deleted = prior["results"][0]["before"]
    with pytest.raises(workspaces.Conflict):
        apply({**create("Legacy", 1), "restore": {"id": deleted["id"], "slots": deleted["slots"]}})
    assert workspaces.read()["boards"] == prior["boards"]


@pytest.mark.parametrize("owner,reply_host", [(None, "host"), ("host", None)])
def test_bind_lease_refuses_a_tab_held_by_another_item(owner, reply_host):
    lease = {"op": "lease", "board": "@0", "index": 1, "expect": None, "attempt": "attempt"}
    prior = apply(create(), assign(change("@0", 0, value=new(None, "tab", owner))), lease)
    item = prior["results"][2]["item"]
    result = apply({"op": "bind-lease", "item": item, "attempt": "attempt", "tab": "tab", "host": reply_host})
    assert result["results"] == [{"unassigned": True}]
    assert result["boards"][0]["slots"][0] == prior["boards"][0]["slots"][0]
    assert result["boards"][0]["slots"][1] is None


@pytest.mark.parametrize("restore_board", [False, True])
def test_undo_does_not_restore_a_live_launch_lease(restore_board):
    lease = {"op": "lease", "board": "@0", "index": 0, "expect": None, "attempt": "attempt"}
    board = apply(create(columns=1), lease)["boards"][0]
    if restore_board:
        apply({"op": "delete", "board": board["id"]})
        restored = apply({**create(columns=1), "restore": {"id": board["id"], "slots": board["slots"]}})
    else:
        slot = board["slots"][0]
        apply(assign(change(board["id"], 0, slot["item"])))
        restored = apply(assign(change(board["id"], 0, value={"restore": slot})))
    assert restored["boards"][0]["slots"] == [None]


@pytest.mark.parametrize("host", [None, "host"])
def test_bind_lease_retry_acknowledges_the_same_binding(host):
    lease = {"op": "lease", "board": "@0", "index": 0, "expect": None, "attempt": "attempt"}
    item = apply(create(), lease)["results"][1]["item"]
    bind = {"op": "bind-lease", "item": item, "attempt": "attempt", "tab": "tab", "host": host}
    original = apply(bind)
    assert apply(bind) == original
    for mismatch in ({"tab": "other"}, {"host": "other"}):
        result = apply({**bind, **mismatch})
        assert result["results"] == [{"unassigned": True}]
        assert result["boards"] == original["boards"]


def test_lease_retry_finds_the_bound_item_after_a_move_and_adoption():
    lease = {"op": "lease", "board": "@0", "index": 0, "expect": None, "attempt": "attempt"}
    seeded = apply(create(), create("Other"), lease)
    a, b = [board["id"] for board in seeded["boards"]]
    item = seeded["results"][2]["item"]
    apply({"op": "bind-lease", "item": item, "attempt": "attempt", "tab": "tab", "host": None})
    apply(assign(change(a, 0, item), change(b, 0, value=item)),
          rebind(item, binding("tab", None), binding("tab", "session")))
    prior = workspaces.read()
    result = apply({**lease, "board": a, "index": 1})
    assert result["results"] == [{"item": item}]
    assert result["boards"] == prior["boards"]
    assert result["revision"] == prior["revision"]


def test_unbinding_the_tab_retires_the_launch_attempt():
    lease = {"op": "lease", "board": "@0", "index": 0, "expect": None, "attempt": "attempt"}
    original = apply(create(), lease)
    board = original["boards"][0]["id"]
    item = original["results"][1]["item"]
    apply({"op": "bind-lease", "item": item, "attempt": "attempt", "tab": "tab", "host": "host"})
    detached = apply(rebind(item, binding("tab", None), binding(None, "session")))
    assert detached["boards"][0]["slots"][0] == {"item": item, "host": None, "tab": None, "session": "session",
                                                 "lease": None}
    assert apply({**lease, "board": board, "index": 1})["results"][0]["item"] != item


def test_moving_the_binding_to_another_tab_retires_the_launch_attempt():
    lease = {"op": "lease", "board": "@0", "index": 0, "expect": None, "attempt": "attempt"}
    original = apply(create(), lease)
    board = original["boards"][0]["id"]
    item = original["results"][1]["item"]
    apply({"op": "bind-lease", "item": item, "attempt": "attempt", "tab": "tab", "host": "host"})
    moved = apply(rebind(item, binding("tab", None), binding("other", "session")))
    assert "attempt" not in moved["boards"][0]["slots"][0]
    assert apply({**lease, "board": board, "index": 1})["results"][0]["item"] != item


def test_v2_migrates_once_without_touching_old_reader(tmp_path):
    old = tmp_path / "workspaces.json"
    original = json.dumps({"revision": 3, "boards": [
        {"id": "old", "name": "Old", "columns": 2, "rows": 1, "slots": ["atlas-tab:deferred", "session"]},
    ]}).encode()
    old.write_bytes(original)
    migrated = workspaces.read()
    assert (tmp_path / "workspaces-v2.json").is_file()
    assert [slot["tab"] for slot in migrated["boards"][0]["slots"]] == ["deferred", None]
    assert migrated["boards"][0]["slots"][0]["host"] is None
    apply({"op": "delete", "board": "old"})
    assert old.read_bytes() == original
    assert legacy_boards(json.loads(old.read_bytes())["boards"])[0]["slots"] == ["atlas-tab:deferred", "session"]


def test_random_workspace_sequences_preserve_invariants():
    rng = random.Random(223)
    hosts = (None, "one", "two")
    boards = apply(create(), create("Other"), assign(
        change("@0", 0, value=new(None, "tab-0")),
        change("@0", 1, value=new("session-1", "tab-1", "one")),
        change("@1", 0, value=new("session-2", "tab-2", "two")),
    ))["boards"]
    removed = []
    for step in range(250):
        positions = [(b["id"], i, slot) for b in boards for i, slot in enumerate(b["slots"])]
        a, b = rng.sample(positions, 2)
        aid, bid = (x[2]["item"] if x[2] else None for x in (a, b))
        chosen = rng.choice(boards)
        rows = rng.randrange(1, 4)
        drop = [slot["item"] for slot in chosen["slots"][rows:] if slot]
        occupied = [slot for _, _, slot in positions if slot and not slot["lease"]]
        lease = next((slot for _, _, slot in positions if slot and slot["lease"]), None)
        session = rng.choice([None, f"session-{rng.randrange(8)}"])
        placement = new(session, f"tab-{rng.randrange(8)}", rng.choice(hosts))
        options = [
            [assign(change(*a[:2], aid, placement))],
            [assign(change(*a[:2], aid, bid), change(*b[:2], bid, aid))],
            [{"op": "reorder", "order": [board["id"] for board in reversed(boards)]}],
            [{"op": "resize", "board": chosen["id"], "columns": 1, "rows": rows, "drop": drop}],
            [dict(op="rename", board=chosen["id"], name=f"Renamed {step}", **{"from": chosen["name"]})],
        ]
        if len(boards) > 2:
            options.append([{"op": "delete", "board": chosen["id"]}])
        else:
            options.append([{"op": "reorder", "order": []}, create(f"Board {step}"),
                            assign(change("@1", 0, value=placement))])
        if not aid:
            options.append([{"op": "lease", "board": a[0], "index": a[1], "expect": None,
                             "attempt": f"attempt-{step}"}])
        if lease:
            options.append([{"op": "bind-lease", "item": lease["item"], "attempt": lease["lease"]["attempt"],
                                 "host": rng.choice(hosts), "tab": f"tab-{rng.randrange(8)}"}])
        if occupied:
            slot = rng.choice(occupied)
            options.append([rebind(slot["item"], binding(slot["tab"], slot["session"]),
                                   binding(slot["tab"], f"session-{rng.randrange(8)}"),
                                   host=slot["host"] or rng.choice(hosts[1:]))])
        if removed:
            options.append([assign(change(*a[:2], aid, {"restore": rng.choice(removed)}))])
        try:
            updated = apply(*rng.choice(options))["boards"]
        except workspaces.Conflict:
            assert workspaces.read()["boards"] == boards
            continue
        remaining = {slot["item"] for board in updated for slot in board["slots"] if slot}
        removed.extend(slot for _, _, slot in positions if slot and slot["item"] not in remaining)
        boards = updated
        slots = [slot for board in boards for slot in board["slots"] if slot]
        keys = [
            [s["item"] for s in slots],
            [s["tab"] for s in slots if s["tab"]],
            [s["session"] for s in slots if s["session"]],
            [s["lease"]["attempt"] for s in slots if s["lease"]] + [s["attempt"] for s in slots if "attempt" in s],
        ]
        assert all(len(values) == len(set(values)) for values in keys)


def test_old_workspace_post_returns_reload_message(live_server):
    base, token = live_server
    request = Request(base + "/api/workspaces", data=b'{"revision":0,"boards":[]}', headers={
        "Origin": base, "X-Atlas-Token": token, "Content-Type": "application/json",
    })
    with pytest.raises(HTTPError) as response:
        urlopen(request, timeout=5)
    assert response.value.code == 410
    assert json.load(response.value)["error"] == "Atlas was updated — reload"


def test_workspace_layout_survives_reload():
    initial = workspaces.read()
    assert initial == {"revision": 0, "boards": [], "generation": initial["generation"], "build": BUILD}
    saved = apply(create("  Мой проект  ", 5, 5), create("One", 1, 1),
                  assign(change("@0", 24, value=new("ses_ArbitrarySession"))))
    assert saved["revision"] == 1
    assert saved["boards"][0]["name"] == "Мой проект"
    assert saved["boards"][0]["slots"][24]["session"] == "ses_ArbitrarySession"
    assert workspaces.read() == {key: value for key, value in saved.items() if key != "results"}


def test_legacy_workspace_layout_keeps_its_generation_until_recovery(tmp_path):
    legacy_path = tmp_path / "workspaces.json"
    board = {"id": "legacy", "name": "Legacy", "columns": 1, "rows": 1, "slots": [None]}
    legacy_path.write_text(json.dumps({"revision": 8, "boards": [board]}))
    legacy = workspaces.read()
    assert legacy["generation"]
    assert workspaces.read() == legacy
    apply({"op": "rename", "board": "legacy", "name": "Current", "from": "Legacy"})
    (tmp_path / "workspaces-v2.json").unlink()
    recovered = workspaces.read()
    assert recovered["revision"] == 8
    assert recovered["boards"] == legacy["boards"]
    assert recovered["generation"] != legacy["generation"]
    assert recovered["recovery"] == "restored"


DUPLICATE = {"item": "duplicate", "session": "session", "host": None, "tab": None, "lease": None}
BOARD = {"id": "board", "name": "Board", "columns": 1, "rows": 1, "slots": [None]}


@pytest.mark.parametrize("boards", [
    [{**BOARD, "columns": 6, "slots": [None] * 6}], [{**BOARD, "rows": 0}], [{**BOARD, "columns": True}],
    [{**BOARD, "slots": []}], [{**BOARD, "name": "  "}], [BOARD, BOARD],
    [{**BOARD, "slots": [DUPLICATE]},
     {**BOARD, "id": "other", "slots": [{**DUPLICATE, "item": "other"}]}],
])
def test_invalid_workspace_data_leaves_the_previous_snapshot(boards):
    apply(create())
    prior = workspaces.read()
    with pytest.raises(ValueError):
        validate_boards(boards)
    assert workspaces.read() == prior


def test_simultaneous_workspace_edits_cannot_overwrite_one_another():
    board = apply(create("Original"))["boards"][0]["id"]

    def edit(name):
        try:
            return apply({"op": "rename", "board": board, "name": name, "from": "Original"})
        except workspaces.Conflict:
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        successful = [result for result in pool.map(edit, ["First", "Second"]) if result]
    assert len(successful) == 1
    assert workspaces.read()["boards"] == successful[0]["boards"]
