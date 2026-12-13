"""Source inventory, reads and indexing policy for catalog adapters."""
from __future__ import annotations

import os
from typing import TYPE_CHECKING, Callable, Iterable, Literal, Mapping, NamedTuple, Protocol

if TYPE_CHECKING:
    import sqlite3

    from .catalog import CatalogRun
    from .parse import SessionFacts


class SourceRef(NamedTuple):
    agent: str
    locator: str


class SourceContext(NamedTuple):
    """Root being scanned, last complete root, and persisted snapshot information."""

    root: str
    previous_root: str | None = None
    full: bool = False
    previous: frozenset[str] = frozenset()
    signatures: Mapping[str, str | None] | None = None
    state: str | None = None
    peers_complete: bool = True
    parser_changed: bool = False


class Discovery(NamedTuple):
    """Only complete inventories authorize removal. Partial refs may be usable.

    An unavailable root has no usable refs. Only this adapter's index consumes payload.
    State, when supplied, is saved for the next discovery.
    """

    status: Literal["complete", "partial", "unavailable"]
    refs: list[SourceRef]
    payload: object = None
    state: str | None = None


def missing_root_is_empty(context: SourceContext) -> bool:
    root = os.path.abspath(context.root)
    if context.previous_root is not None and os.path.realpath(root) != context.previous_root:
        return False
    parent, name = os.path.split(root)
    # A directory entry can outlive its target. Confirm absence in the parent directory.
    try:
        with os.scandir(parent) as entries:
            return bool(name) and not any(entry.name == name for entry in entries)
    except OSError:
        return False


class SourceFacts(NamedTuple):
    facts: SessionFacts
    subagents: Iterable[SessionFacts] = ()


class CatalogAdapter(Protocol):
    """Inventory has no database handle. Sequential index writes use the locked connection.

    Full file reads receive read(ref, *, conn, subagents). Native indexers may
    supply additional arguments and manage checkpoints in their transaction.
    """

    def source_root(self) -> os.PathLike | str: ...
    def discover(self, ctx: SourceContext) -> Discovery: ...
    def index(self, conn: sqlite3.Connection, discovery: Discovery, ctx: SourceContext,
              run: CatalogRun) -> None: ...
    read: Callable[..., SourceFacts]


class CatalogPolicy(NamedTuple):
    """Pass timing and recovery policy.

    Late discovery reads a snapshot after file passes and keeps its failures local.
    An indexable partial inventory can refresh readable files. A grouped inventory can
    skip partial reads and keep a full pass due. An unavailable file inventory with
    existing rows invalidates unseen sources so they are read when access returns.
    """

    discover_last: bool = False
    index_partial: bool = True
    retry_unavailable: bool = True
    hold_partial_recovery: bool = False
    parser_revision: int | None = None
    legacy_revision_key: str | None = None
    legacy_state: Callable[[sqlite3.Connection], str | None] | None = None
    before_pass: Callable[[sqlite3.Connection, SourceContext], None] | None = None
    after_pass: Callable[[sqlite3.Connection, SourceContext, CatalogRun], None] | None = None
    counters: tuple[str, ...] = ()
