import errno
import json
import os
import time
from pathlib import Path
import urllib.error
import urllib.request

import pytest

from atlas import workspace_store as storage, workspaces
from atlas.workspace_model import BUILD


def board(name="Project", columns=5, rows=5, slots=None, key="project"):
    return {"id": key, "name": name, "columns": columns, "rows": rows,
            "slots": slots if slots is not None else [None] * (columns * rows)}


@pytest.fixture(autouse=True)
def workspace_home(monkeypatch, tmp_path):
    monkeypatch.setenv("ATLAS_HOME", str(tmp_path))


def snapshot(boards, revision=9):
    return {"build": BUILD, "generation": "previous", "revision": revision, "boards": boards}


def apply(*ops, generation=None):
    return workspaces.operate(generation or workspaces.read()["generation"], list(ops))


def create(name, columns=5, rows=5):
    return {"op": "create", "name": name, "columns": columns, "rows": rows}


def rename(name, former=None, *, generation=None):
    state = workspaces.read()
    current = state["boards"][0]
    return apply({"op": "rename", "board": current["id"], "name": name,
                  "from": current["name"] if former is None else former}, generation=generation)


def materialize(*ops):
    return {key: value for key, value in apply(*ops).items() if key != "results"}


@pytest.mark.parametrize("bad", [b'{"revision":', b'{"revision":2,"boards":[{"id":"bad"}]}', b"\xff"])
def test_corrupt_workspace_recovers_the_previous_valid_layout(tmp_path, bad):
    path = tmp_path / "workspaces-v2.json"
    backup = path.with_suffix(".json.bak")
    previous = materialize(create("Previous"))
    latest = rename("Latest")
    path.write_bytes(bad)

    recovered = workspaces.read()
    assert recovered["revision"] == previous["revision"]
    assert recovered["boards"] == previous["boards"]
    assert recovered["generation"] != latest["generation"]
    assert recovered["recovery"] == "restored"
    assert workspaces.read() == recovered
    assert json.loads(backup.read_text()) == previous
    quarantined = list(tmp_path.glob("workspaces-v2.json.corrupt-*"))
    assert len(quarantined) == 1 and quarantined[0].read_bytes() == bad

    with pytest.raises(workspaces.Conflict):
        rename("Stale page", generation=latest["generation"])
    saved = rename("New edit", generation=recovered["generation"])
    assert saved["generation"] == recovered["generation"]
    assert saved["revision"] == recovered["revision"] + 1
    assert "recovery" not in saved


def test_both_corrupt_workspace_files_are_preserved_across_reset_and_save(tmp_path):
    path = tmp_path / "workspaces-v2.json"
    backup = path.with_suffix(".json.bak")
    previous = materialize(create("Project"))
    path.write_bytes(b"broken primary")
    backup.write_bytes(b"broken backup")
    reset = workspaces.read()
    assert reset["recovery"] == "reset"
    assert reset["revision"] == 0
    assert reset["boards"] == []
    assert reset["generation"] != previous["generation"]
    assert not backup.exists()
    assert workspaces.read() == reset
    apply(create("After reset"), generation=reset["generation"])
    preserved = {file.read_bytes() for file in tmp_path.glob("*.corrupt-*")}
    assert preserved == {b"broken primary", b"broken backup"}


def test_failed_workspace_replacement_keeps_primary_and_valid_backup(tmp_path, monkeypatch):
    materialize(create("Earlier"))
    rename("Current")
    current = workspaces.read()
    replace = storage.os.replace

    def interrupted(source, destination):
        if destination.name == "workspaces-v2.json":
            raise OSError("interrupted")
        return replace(source, destination)

    monkeypatch.setattr(storage.os, "replace", interrupted)
    with pytest.raises(OSError, match="interrupted"):
        rename("Interrupted")
    assert workspaces.read() == current
    assert json.loads((tmp_path / "workspaces-v2.json.bak").read_text()) == current
    assert not list(tmp_path.glob(".workspaces-*"))


def get_workspaces(live_server):
    with urllib.request.urlopen(live_server[0] + "/api/workspaces", timeout=5) as response:
        assert response.status == 200
        return json.load(response)


def test_workspace_get_copies_quarantine_when_hard_links_fail(live_server, atlas_env, monkeypatch):
    previous = materialize(create("Previous"))
    rename("Latest")
    home = atlas_env["home"]
    (home / "workspaces-v2.json").write_bytes(b"broken primary")

    def no_links(*_):
        raise OSError("hard links unavailable")

    synced = []
    fsync = storage.os.fsync

    def record_sync(fd):
        synced.append(storage.os.fstat(fd).st_ino)
        fsync(fd)

    monkeypatch.setattr(storage.os, "link", no_links)
    monkeypatch.setattr(storage.os, "fsync", record_sync)
    recovered = get_workspaces(live_server)
    assert recovered["boards"] == previous["boards"]
    assert recovered["recovery"] == "restored"
    copies = list(home.glob("workspaces-v2.json.corrupt-*"))
    assert len(copies) == 1 and copies[0].read_bytes() == b"broken primary"
    assert copies[0].stat().st_ino in synced


@pytest.mark.parametrize("kind", ["legacy", "restored", "reset"])
def test_workspace_get_returns_layout_when_write_back_fails(live_server, atlas_env, monkeypatch, caplog, kind):
    home = atlas_env["home"]
    path = home / "workspaces-v2.json"
    backup = home / "workspaces-v2.json.bak"
    boards = [] if kind == "reset" else [board("Still readable")]
    notice = None if kind == "legacy" else kind
    layout = json.dumps(snapshot(boards))
    (home / "workspaces.json" if kind == "legacy" else path).write_text(
        json.dumps({"revision": 9, "boards": boards}) if kind == "legacy" else "broken primary")
    if kind != "legacy":
        backup.write_text(layout if kind == "restored" else "broken backup")

    def unavailable(*_, **__):
        raise OSError("write-back unavailable")

    monkeypatch.setattr(storage.os, "link", unavailable)
    monkeypatch.setattr("shutil.copy2", unavailable)
    monkeypatch.setattr(storage.os, "replace", unavailable)
    result = get_workspaces(live_server)
    assert result["boards"] == boards
    assert result["generation"]
    assert result.get("recovery") == notice
    if notice:
        assert type(result["recovered_at"]) is int
    if kind == "reset":
        assert backup.read_text() == "broken backup"
    assert sum(record.name == "atlas.workspaces" for record in caplog.records) == 1


def test_workspace_get_recovers_even_when_it_cannot_open_a_write_lock(live_server, atlas_env, monkeypatch):
    home = atlas_env["home"]
    old = snapshot([board("Backup")], 5)
    (home / "workspaces-v2.json.bak").write_text(json.dumps(old))
    (home / "workspaces-v2.json").write_bytes(b"broken primary")

    def read_only(*_, **__):
        raise PermissionError("read-only workspace directory")

    monkeypatch.setattr(storage, "open", read_only, raising=False)
    recovered = get_workspaces(live_server)
    assert recovered["boards"] == old["boards"]
    assert recovered["recovery"] == "restored"
    assert (home / "workspaces-v2.json").read_bytes() == b"broken primary"
    assert not list(home.glob("*.corrupt-*"))


@pytest.mark.parametrize("kind", ["legacy", "restored", "reset"])
@pytest.mark.parametrize("failure", [
    "read-only", "replace", pytest.param(errno.ENOTSUP, id="ENOTSUP"), pytest.param(errno.ENOLCK, id="ENOLCK"),
])
def test_unpersisted_workspace_generation_survives_polls_and_write_retry(
    live_server, atlas_env, monkeypatch, kind, failure,
):
    home = atlas_env["home"]
    path = home / "workspaces-v2.json"
    backup = home / "workspaces-v2.json.bak"
    layout = snapshot([board("Still readable")])
    if kind == "legacy":
        source = home / "workspaces.json"
        source.write_text(json.dumps({key:layout[key] for key in ("revision", "boards")}))
        sources = [source]
    else:
        path.write_text("broken primary")
        backup.write_text("broken backup" if kind == "reset" else json.dumps(layout))
        sources = [path, backup]
    (home / "workspaces.lock").touch()
    mode = home.stat().st_mode
    now = int(time.time())
    monkeypatch.setattr(time, "time", lambda: now)

    replacements = []
    replace = os.replace

    def record_replace(source, destination):
        replace(source, destination)
        if destination == path:
            replacements.append(destination)

    monkeypatch.setattr(os, "replace", record_replace)
    with monkeypatch.context() as failing:
        def fail_replace(source, destination):
            if destination == path:
                raise OSError(errno.EIO, "write-back unavailable")
            return record_replace(source, destination)

        def fail_flock(*_):
            raise OSError(failure, os.strerror(failure))

        if failure == "read-only":
            home.chmod(0o500)
        elif failure == "replace":
            failing.setattr(os, "replace", fail_replace)
        else:
            failing.setattr(storage.fcntl, "flock", fail_flock)
        try:
            initial = get_workspaces(live_server)
            assert initial.get("recovery") == (None if kind == "legacy" else kind)
            for _ in range(2):
                now += 1
                assert get_workspaces(live_server) == initial

            current = initial
            for source in sources:
                source.write_bytes(source.read_bytes() + b" ")
                changed = get_workspaces(live_server)
                assert changed["generation"] != current["generation"]
                assert get_workspaces(live_server) == changed
                current = changed

            assert not list(home.glob("*.corrupt-*"))
            for generation in (current["generation"], "stale-generation"):
                with pytest.raises(OSError):
                    workspaces.operate(generation, [])
            base, token = live_server
            data = {"generation": current["generation"], "ops": []}
            request = urllib.request.Request(
                base + "/api/workspaces/ops", json.dumps(data).encode(),
                {"Origin": base, "X-Atlas-Token": token, "Content-Type": "application/json", "X-Atlas-Lang": "en"},
            )
            with pytest.raises(urllib.error.HTTPError) as failed:
                urllib.request.urlopen(request, timeout=5)
            with failed.value as response:
                assert response.code == 400
                assert json.load(response) == {"error": "Atlas could not save the workspace layout."}
            expected = current
            if kind != "legacy":
                now = current["recovered_at"] + workspaces.RECOVERY_TTL_SECONDS
                expected = {key: current[key] for key in ("revision", "boards", "generation", "build")}
                assert get_workspaces(live_server) == expected
            assert not list(home.glob("*.corrupt-*"))
        finally:
            if failure == "read-only":
                home.chmod(mode)

    assert not replacements
    assert get_workspaces(live_server) == expected
    assert json.loads(path.read_text()) == current
    assert get_workspaces(live_server) == expected
    assert replacements == [path]
    copies = list(home.glob("*.corrupt-*"))
    assert len(copies) == {"legacy": 0, "restored": 1, "reset": 2}[kind]


def test_workspace_quarantine_keeps_only_one_copy_of_recurring_damage(tmp_path):
    path = tmp_path / "workspaces-v2.json"
    backup = tmp_path / "workspaces-v2.json.bak"
    for _ in range(2):
        path.write_bytes(b"same damage")
        backup.write_bytes(b"same damage")
        assert workspaces.read()["recovery"] == "reset"
        assert not backup.exists()

    copies = list(tmp_path.glob("*.corrupt-*"))
    assert len(copies) == 1 and copies[0].read_bytes() == b"same damage"


def recover_workspace(home):
    apply(create("Backup"))
    rename("Latest")
    (home / "workspaces-v2.json").unlink()


def test_workspace_noop_save_clears_recovery_without_changing_layout(tmp_path):
    recover_workspace(tmp_path)
    recovered = workspaces.read()
    assert recovered["recovery"] == "restored"
    backup = tmp_path / "workspaces-v2.json.bak"
    before = backup.read_bytes()
    saved = materialize()
    assert saved == {key: recovered[key] for key in ("revision", "generation", "boards", "build")}
    assert workspaces.read() == saved
    assert backup.read_bytes() == before
    assert json.loads((tmp_path / "workspaces-v2.json").read_text()) == saved


def test_workspace_get_expires_recovery_for_the_current_generation(live_server, atlas_env, monkeypatch):
    now = 1800000000
    monkeypatch.setattr(time, "time", lambda: now)
    home = atlas_env["home"]
    recover_workspace(home)
    recovered = get_workspaces(live_server)
    assert recovered["recovery"] == "restored"
    assert recovered["recovered_at"] == now
    now += 599
    assert get_workspaces(live_server) == recovered
    now += 1
    assert get_workspaces(live_server) == {key: recovered[key] for key in ("revision", "generation", "boards", "build")}

    (home / "workspaces-v2.json").unlink()
    next_recovery = get_workspaces(live_server)
    assert next_recovery["recovery"] == "restored"
    assert next_recovery["generation"] != recovered["generation"]
    assert next_recovery["recovered_at"] == now


def test_workspace_get_omits_old_recovery_marker_without_a_timestamp(live_server, atlas_env):
    layout = snapshot([board("Legacy")], 2)
    (atlas_env["home"] / "workspaces-v2.json").write_text(json.dumps({**layout, "recovery": "restored"}))
    assert get_workspaces(live_server) == layout


def test_workspace_write_back_failure_warns_once_per_layout(live_server, atlas_env, monkeypatch, caplog):
    home = atlas_env["home"]
    path = home / "workspaces-v2.json"
    (home / "workspaces.json").write_text(json.dumps({"revision": 3, "boards": [board("Quiet")]}))
    replace = os.replace

    def fail_replace(source, destination):
        if destination == path:
            raise OSError(errno.EIO, "write-back unavailable")
        return replace(source, destination)

    monkeypatch.setattr(os, "replace", fail_replace)
    for _ in range(3):
        get_workspaces(live_server)
    warnings = [r for r in caplog.records if r.name == "atlas.workspaces" and "persist" in r.getMessage()]
    assert len(warnings) == 1


def test_interrupted_quarantine_copy_is_redone_on_the_next_recovery(tmp_path, monkeypatch):
    monkeypatch.setenv("ATLAS_HOME", str(tmp_path))
    path = tmp_path / "workspaces-v2.json"
    damaged = b"broken primary " * 100
    path.write_bytes(damaged)
    (tmp_path / "workspaces-v2.json.bak").write_text(json.dumps(snapshot([board("Backup")], 4)))
    copy2 = storage.shutil.copy2

    def crash(source, destination):
        Path(destination).write_bytes(Path(source).read_bytes()[:7])
        raise OSError(errno.EIO, "power lost")

    monkeypatch.setattr(storage.shutil, "copy2", crash)
    with pytest.raises(OSError):
        storage._load(path, tmp_path / "workspaces-v2.json.bak")
    assert path.read_bytes() == damaged
    assert not list(tmp_path.glob("workspaces-v2.json.corrupt-*"))
    monkeypatch.setattr(storage.shutil, "copy2", copy2)
    workspaces.read()
    copies = [p for p in tmp_path.glob("workspaces-v2.json.corrupt-*") if p.suffix != ".tmp"]
    assert [p.read_bytes() for p in copies] == [damaged]
