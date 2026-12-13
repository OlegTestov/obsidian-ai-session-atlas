"""Recognize agent argv without treating a name in ordinary arguments as a process."""
from __future__ import annotations

import os
import re

from . import agent_resolver, agents

INTERPRETER = re.compile(r"(node|bun|python(?:[0-9.]+)?)", re.IGNORECASE)
# ps flattens argv. Keep macOS version-manager paths intact, including fnm's default directory.
WORD = re.compile(r"/[^\s]*?/Library/Application Support/[^\s]+|[^\s]+")


def interpreter_command(command):
    first = WORD.search(command or "")
    return bool(first and INTERPRETER.fullmatch(os.path.basename(first[0])))


def command_args(kind, command, paths=()):
    row = agent_resolver.install(kind)
    names = agents.get(kind).get("launch", {}).get("command", [kind])

    def matches(word, *, script=False):
        name = os.path.basename(word)
        if script:
            name = re.sub(r"\.(m?js|py)$", "", name)
        return (name in names or bool(re.fullmatch(row.get("processName", r"(?!)"), name))
                or bool(row.get("processPath") and re.search(row["processPath"], word)))

    command = (command or "").strip()
    for path in paths:
        if path and os.path.isabs(path) and (command == path or command.startswith(path + " ")):
            return WORD.findall(command[len(path):])
    if not (words := WORD.findall(command)):
        return None
    if matches(words[0]):
        return words[1:]
    if len(words) > 1 and INTERPRETER.fullmatch(os.path.basename(words[0])):
        tail = words[1:]
        if row.get("pythonModule") and tail[:2] == ["-m", row["pythonModule"]]:
            tail = tail[1:]
        if matches(tail[0], script=True) and not (set(tail[1:2]) & set(row.get("helpers", ()))):
            return tail[1:]
    return None


def configured_paths(kind):
    configured, _ = agent_resolver.configured(kind, "bin")
    paths = []
    for value in (configured, agent_resolver.forced_bin(kind)):
        if isinstance(value, str) and value:
            try:
                path = agent_resolver.expand(value, os.environ)
            except ValueError:
                continue
            if os.path.isabs(path):
                paths.extend((path, os.path.realpath(path)))
    return paths
