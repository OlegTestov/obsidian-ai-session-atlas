"""Typed launch intent and the shared copy/PTY argv boundary."""
from __future__ import annotations

import shlex
import uuid
from typing import NamedTuple

from . import agent_resolver, agents


class Launch(NamedTuple):
    agent: str
    mode: str
    cwd: str
    sessionId: str | None = None
    jobId: str | None = None
    prompt: str = ""

    def request(self):
        return {key: value for key, value in self._asdict().items() if value is not None and value != ""}


def prompt_word(prompt):
    return " " + prompt if prompt.startswith("-") or len(prompt.split()) < 2 else prompt


def argv(intent, *, executable=None, defaults=()):
    command = executable or agents.get(intent.agent)["launch"]["command"][0]
    return agents.operation(intent.agent, "launch_argv")(intent, command, defaults)


def copy_command(intent, *, executable=None):
    if intent is None:
        return None
    if executable is None:
        try:
            executable = agent_resolver.copy_override(intent.agent)
        except ValueError:
            return None
    return "cd " + shlex.quote(intent.cwd) + " && " + shlex.join(argv(intent, executable=executable))


def response(intent):
    return {"launch": intent.request() if intent else None, "command": copy_command(intent)}


def new_id(kind):
    return str(uuid.uuid4()) if agents.preassigned_id(kind) else None
