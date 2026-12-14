"""Resume from a synthetic OpenCode profile, without a service or agent process."""
import json
import shutil
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from atlas import agent_opencode as oc, agents, convert_read, convert_write

FIXTURES = Path(__file__).parent / "fixtures" / "opencode"


class OpenCodeReader(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        home = Path(temp.name).resolve() / "data # 100%"
        home.mkdir()
        self.path = home / "opencode.db"
        shutil.copyfile(FIXTURES / "opencode.db", self.path)
        profile = patch.object(oc, "data_home", return_value=home)
        profile.start()
        self.addCleanup(profile.stop)
        with closing(sqlite3.connect(self.path)) as db:
            self.ids = dict(db.execute("SELECT title, id FROM session_v2"))
        self.sid = self.ids["OpenCode fixture empty"]

    def locator(self, sid):
        return f"{self.path.as_uri()}#{sid}"

    def read(self, sid):
        return convert_read.read(self.locator(sid), sid, "opencode")

    def add(self, rows):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.executemany("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)", [
                (f"msg_test_{seq}", self.sid, kind, seq, 1000 + seq, 2000, json.dumps(data))
                for seq, kind, data in rows
            ])

    def test_native_locator_cwd_and_read_only_snapshot(self):
        sid = self.ids["OpenCode fixture plain"]
        with closing(sqlite3.connect(self.path)) as writer:
            writer.execute("PRAGMA journal_mode=WAL")
        before = self.path.read_bytes()
        with patch.object(oc, "open_readonly", wraps=oc.open_readonly) as opened:
            conv = self.read(sid)
        opened.assert_called_once_with(self.path)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(list(self.path.parent.iterdir()), [self.path])
        self.assertEqual((conv.agent, conv.session_id, conv.cwd), ("opencode", sid, "/projects/atlas-fixture"))
        self.assertEqual([(i["role"], i["text"]) for i in conv.items],
                         [("user", "Fixture plain request"), ("assistant", "Synthetic assistant reply")])
        self.assertIsNone(conv.summary)

    def test_rejects_wrong_profile_or_fragment_before_opening(self):
        other = self.ids["OpenCode fixture plain"]
        foreign = self.path.parent.parent / "opencode.db"
        shutil.copyfile(self.path, foreign)
        with patch.object(oc, "open_readonly", side_effect=AssertionError("unexpected database access")):
            for locator, sid in [
                (self.locator(other), self.sid), (self.locator(self.sid), other),
                (f"{foreign.as_uri()}#{self.sid}", self.sid), (str(self.path), self.sid),
                (self.locator("invalid"), "invalid"),
            ]:
                with self.subTest(locator=locator, sid=sid), self.assertRaises(FileNotFoundError):
                    convert_read.read(locator, sid, agents.OPENCODE)

    def test_missing_session_legacy_only_and_unavailable_sources(self):
        self.assertEqual(self.read(self.sid).items, [])
        with self.assertRaises(FileNotFoundError):
            self.read("ses_" + "0" * 26)  # Exists only in the frozen v1 tables.
        for fixture in ("v1.db", "unsupported.db"):
            shutil.copyfile(FIXTURES / fixture, self.path)
            with self.subTest(fixture=fixture), self.assertRaises(FileNotFoundError):
                self.read(self.sid)
        self.path.unlink()
        with self.assertRaises(FileNotFoundError):
            self.read(self.sid)
        self.assertFalse(self.path.exists())

    def test_parent_omits_child_and_synthetic_messages(self):
        conv = self.read(self.ids["OpenCode fixture parent"])
        self.assertEqual([i["text"] for i in conv.items if i["role"] == "user"], ["Fixture parent request"])
        self.assertEqual([i["role"] for i in conv.items], ["user", "tool", "assistant", "assistant"])
        serialized = json.dumps(conv.items)
        for hidden in ("childonlymarker", self.ids["Run synthetic child"], "<subagent", "Run synthetic child"):
            self.assertNotIn(hidden, serialized)

    def test_latest_successful_compaction_and_order_in_wal(self):
        sid = self.ids["OpenCode fixture compaction"]
        compact = self.read(sid)
        self.assertIn("Synthetic compacted transcript", compact.summary)
        self.assertEqual(compact.items, [])
        with closing(sqlite3.connect(self.path)) as writer:
            writer.execute("PRAGMA journal_mode=WAL")
            for seq, kind, data in [
                (60, "assistant", {"content": [{"type": "text", "text": "answer"}]}),
                (40, "compaction", {"status": "completed", "summary": "new context"}),
                (30, "user", {"text": "before"}),
                (45, "user", {"text": "after"}),
                (50, "compaction", {"status": "failed", "summary": "discard"}),
                (70, "compaction", {"status": "pending", "summary": "draft"}),
            ]:
                writer.execute("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)",
                               (str(seq), sid, kind, seq, 1000 + seq, 2000, json.dumps(data)))
            writer.commit()
            conv = self.read(sid)
        self.assertEqual(conv.summary, "new context")
        self.assertEqual(conv.items, [
            {"role": "user", "text": "after", "ts": "1970-01-01T00:00:01.045Z"},
            {"role": "assistant", "text": "answer", "ts": "1970-01-01T00:00:01.060Z"},
        ])

    def test_tool_variants_and_repeated_call_ids(self):
        conv = self.read(self.ids["OpenCode fixture tools"])
        self.assertEqual([(i["name"], i["text"], i["output"]) for i in conv.items if i["role"] == "tool"], [
            ("write", "atlas-fixture.txt", None),
            ("shell", "printf hiddencommandoutput", "hiddencommandoutput"),
        ])
        self.assertNotIn("hiddenfilecontents", json.dumps(conv.items))

    def test_only_public_blocks_and_bounded_shell_output(self):
        self.add([
            (1, "user", {"text": "request", "files": [{"uri": "PRIVATE"}]}),
            (2, "assistant", {"content": [
                {"type": "reasoning", "text": "PRIVATE"},
                {"type": "text", "text": "first", "signature": "PRIVATE"},
                {"type": "tool", "name": "read", "state": {
                    "input": {"path": "source.py", "extra": "PRIVATE"},
                    "content": [{"type": "text", "text": "PRIVATE"}]}},
                {"type": "tool", "name": "bash", "state": {
                    "status": "completed", "input": {"command": "x" * 1200, "env": "PRIVATE"},
                    "metadata": {"output": "PRIVATE"}, "error": "PRIVATE",
                    "content": [{"type": "image", "data": "PRIVATE"}, {"type": "reasoning", "text": "PRIVATE"},
                                {"type": "text", "text": "y" * 1500}]}},
                {"type": "tool", "name": "custom", "state": {"input": {"key": "PRIVATE"}, "output": "PRIVATE"}},
                {"type": "text", "text": {"raw": "PRIVATE"}},
                {"type": "text", "text": "last"},
            ]}),
            (3, "synthetic", {"text": "PRIVATE"}),
            (4, "user", {"text": "z" * 41000}),
        ])
        conv = self.read(self.sid)
        self.assertNotIn("PRIVATE", json.dumps(conv.items))
        self.assertEqual([i["text"] for i in conv.items], [
            "request", "first", "source.py", "x" * convert_read.CALL_LIMIT + " …[truncated]",
            "", "last", "z" * convert_read.TEXT_LIMIT + " …[truncated]",
        ])
        self.assertEqual(conv.items[3]["output"], "y" * convert_read.OUTPUT_LIMIT + " …[truncated]")

    def test_budget_keeps_summary_and_latest_prompt(self):
        self.add([
            (1, "compaction", {"status": "completed", "summary": "context"}),
            (2, "user", {"text": "old" * 100}),
            (3, "user", {"text": "latest"}),
        ])
        summary, items, omitted = convert_write.trim(self.read(self.sid), budget=100)
        self.assertTrue(omitted)
        self.assertEqual(summary, "context")
        self.assertEqual([i["text"] for i in items], ["latest"])

    def test_exact_id_even_when_columns_ignore_case(self):
        self.sid = "ses_" + "A" * 26
        self.path.unlink()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("CREATE TABLE session_v2 (id TEXT COLLATE NOCASE, title, directory, version, parent_id, "
                       "fork_session_id, fork_boundary, time_created, time_updated, time_archived)")
            db.execute("CREATE TABLE session_message (id, session_id TEXT COLLATE NOCASE, type, seq, "
                       "time_created, time_updated, data)")
            for sid, value in [(self.sid.lower(), "other"), (self.sid, "exact")]:
                db.execute("INSERT INTO session_v2 (id, directory) VALUES (?, ?)", (sid, "/" + value))
                db.execute("INSERT INTO session_message VALUES (?, ?, 'user', 1, 1000, 1000, ?)",
                           (value, sid, json.dumps({"text": value})))
            db.execute("INSERT INTO session_message VALUES ('c', ?, 'compaction', 2, 2000, 2000, ?)",
                       (self.sid.lower(), json.dumps({"status": "completed", "summary": "other"})))
        conv = self.read(self.sid)
        self.assertEqual(conv.cwd, "/exact")
        self.assertIsNone(conv.summary)
        self.assertEqual([i["text"] for i in conv.items], ["exact"])

    def test_summary_without_status_cannot_expose_the_earlier_conversation(self):
        self.add([
            (1, "user", {"text": "old request"}),
            (2, "compaction", {"summary": "saved summary"}),
            (3, "user", {"text": "new request"}),
        ])
        conv = self.read(self.sid)
        self.assertEqual(conv.summary, "saved summary")
        self.assertEqual([i["text"] for i in conv.items], ["new request"])
