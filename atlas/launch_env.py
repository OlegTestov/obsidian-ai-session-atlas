"""Validate the NUL-delimited values passed to a final interactive exec."""
import json
import os
import re
import stat
import time
from contextlib import suppress
from pathlib import Path

_RULE = json.loads(Path(__file__).with_name("launch_env.json").read_text(encoding="utf-8"))
_NAME = re.compile(_RULE["name"], re.ASCII)
_PREFIXES = tuple(_RULE["prefixes"])
_RESERVED = frozenset(_RULE["reserved"])
_LAUNCH_ENTRY = re.compile(r"agent-launch-[A-Za-z0-9]{6}")


def valid_name(name):
    return isinstance(name, str) and bool(_NAME.fullmatch(name)) and not (
        name.startswith(_PREFIXES) or name in _RESERVED)


def read_environment(fd):
    with os.fdopen(fd, "rb") as stream:
        fields = stream.read().split(b"\0")
    result = {}
    if fields[-1] or len(fields) % 2 == 0:
        raise OSError("Invalid agent environment file")
    for raw, value in zip(fields[::2], fields[1::2]):
        name = os.fsdecode(raw)
        if not valid_name(name) or name in result:
            raise OSError("Invalid or reserved agent environment variable: " + name)
        result[name] = os.fsdecode(value)
    return result


def sweep_launch_environments(root):
    cutoff = time.time() - 60 * 60
    owner = os.getuid()

    def stale(info):
        return info.st_uid == owner and info.st_mtime < cutoff

    with suppress(OSError):
        for entry in Path(root).iterdir():
            if not _LAUNCH_ENTRY.fullmatch(entry.name):
                continue
            with suppress(OSError):
                info = entry.lstat()
                if not stale(info):
                    continue
                if stat.S_ISREG(info.st_mode):
                    entry.unlink()
                elif stat.S_ISDIR(info.st_mode):
                    file = entry / "env"
                    with suppress(FileNotFoundError):
                        payload = file.lstat()
                        if not stat.S_ISREG(payload.st_mode) or not stale(payload):
                            continue
                        file.unlink()
                    entry.rmdir()
