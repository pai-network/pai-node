"""The file storage: one state per file, durable, and never overwritten by a stale copy."""
import json
import os
import stat
import tempfile
import unittest

from pai_device import FileStorage, StaleStateError


class Files(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.path = os.path.join(self.dir.name, "users", "u1", "state.json")

    def test_makes_its_folder_and_keeps_the_file_private(self):
        storage = FileStorage(self.path)
        self.assertIsNone(storage.load())
        storage.save({"rev": 1, "name": "é"})
        self.assertEqual(storage.load(), {"rev": 1, "name": "é"})
        self.assertEqual(stat.S_IMODE(os.stat(self.path).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(os.path.dirname(self.path)).st_mode), 0o700)
        self.assertEqual([n for n in os.listdir(os.path.dirname(self.path)) if n.endswith(".tmp")], [])

    def test_a_half_written_copy_of_a_process_that_died_is_removed_and_nobody_elses(self):
        storage = FileStorage(self.path)
        storage.save({"rev": 1})
        left = f"{self.path}.99999.tmp"
        # Another user's state, whose name begins the same way: that one is being written at this moment.
        others = f"{self.path}.smith.99999.tmp"
        for name in (left, others):
            with open(name, "w", encoding="utf-8") as handle:
                handle.write("keys")
        storage.save({"rev": 2})
        self.assertFalse(os.path.exists(left))
        self.assertTrue(os.path.exists(others))

    def test_accepts_only_the_next_revision(self):
        first, second = FileStorage(self.path), FileStorage(self.path)
        first.save({"rev": 1})
        first.save({"rev": 2, "cache": {}})
        for stale in [{"rev": 2, "cache": {"old": 1}}, {"rev": 1}, {"rev": 4}, {}]:
            with self.assertRaises(StaleStateError, msg=stale):
                second.save(stale)
        self.assertEqual(second.load(), {"rev": 2, "cache": {}})
        second.save({"rev": 3})
        self.assertEqual(first.load(), {"rev": 3})

    def test_of_two_writers_at_once_exactly_one_wins_each_revision(self):
        import threading
        FileStorage(self.path).save({"rev": 1, "by": "start"})
        for rev in range(2, 42):
            outcomes = []
            barrier = threading.Barrier(4)

            def write(name, rev=rev, outcomes=outcomes, barrier=barrier):
                barrier.wait()
                try:
                    FileStorage(self.path).save({"rev": rev, "by": name})
                    outcomes.append(name)
                except StaleStateError:
                    pass

            threads = [threading.Thread(target=write, args=(f"w{i}",)) for i in range(4)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            self.assertEqual(len(outcomes), 1, f"revision {rev}")
            self.assertEqual(FileStorage(self.path).load(), {"rev": rev, "by": outcomes[0]})

    def test_a_save_that_fails_while_writing_leaves_the_old_state_whole(self):
        from unittest import mock
        storage = FileStorage(self.path)
        storage.save({"rev": 1, "keep": True})
        for broken in ("os.fsync", "os.replace"):
            with mock.patch(broken, side_effect=OSError("disk full")), self.assertRaises(OSError):
                storage.save({"rev": 2})
            self.assertEqual(storage.load(), {"rev": 1, "keep": True}, broken)
        storage.save({"rev": 2})
        self.assertEqual(storage.load(), {"rev": 2})

    def test_a_refused_or_failed_save_leaves_the_old_state_whole(self):
        storage = FileStorage(self.path)
        storage.save({"rev": 1, "keep": True})
        with self.assertRaises((TypeError, ValueError)):
            storage.save({"rev": 2, "bad": object()})
        with open(self.path, encoding="utf-8") as handle:
            self.assertEqual(json.load(handle), {"rev": 1, "keep": True})


class Sqlite(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.path = os.path.join(self.dir.name, "service.db")

    def test_one_row_per_user_and_only_the_next_revision(self):
        from pai_device.sqlite_storage import SqliteStorage
        a, b = SqliteStorage(self.path, "user-a"), SqliteStorage(self.path, "user-b")
        self.assertIsNone(a.load())
        a.save({"rev": 1, "who": "a"})
        b.save({"rev": 1, "who": "b"})
        a.save({"rev": 2, "who": "a", "name": "é"})
        for stale in [{"rev": 2}, {"rev": 1}, {"rev": 4}, {}]:
            with self.assertRaises(StaleStateError, msg=stale):
                SqliteStorage(self.path, "user-a").save(stale)
        self.assertEqual(a.load(), {"rev": 2, "who": "a", "name": "é"})
        self.assertEqual(b.load(), {"rev": 1, "who": "b"})
        a.delete()
        self.assertIsNone(a.load())
        self.assertEqual(b.load(), {"rev": 1, "who": "b"})

    def test_of_several_writers_at_once_exactly_one_wins_each_revision(self):
        import threading
        from pai_device.sqlite_storage import SqliteStorage
        SqliteStorage(self.path, "u").save({"rev": 1})
        for rev in range(2, 22):
            won = []
            barrier = threading.Barrier(4)

            def write(name, rev=rev, won=won, barrier=barrier):
                barrier.wait()
                try:
                    SqliteStorage(self.path, "u").save({"rev": rev, "by": name})
                    won.append(name)
                except StaleStateError:
                    pass

            threads = [threading.Thread(target=write, args=(f"w{i}",)) for i in range(4)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            self.assertEqual(len(won), 1, f"revision {rev}")
            self.assertEqual(SqliteStorage(self.path, "u").load(), {"rev": rev, "by": won[0]})

    def _bytes_on_disk(self):
        out = b""
        for name in sorted(os.listdir(self.dir.name)):
            with open(os.path.join(self.dir.name, name), "rb") as f:
                out += f.read()
        return out

    def test_what_a_save_replaces_or_a_delete_removes_is_gone_from_the_files(self):
        from pai_device.sqlite_storage import SqliteStorage
        storage = SqliteStorage(self.path, "u")
        other = SqliteStorage(self.path, "other")
        other.save({"rev": 1, "note": "KEPT-TEXT"})
        # Long enough to need overflow pages, which are freed when the row shrinks.
        for rev, word in [(1, "FORGOTTEN-ONE"), (2, "FORGOTTEN-TWO")]:
            storage.save({"rev": rev, "memories": [f"{word} {i} " + "x" * 300 for i in range(60)]})
        self.assertTrue(b"FORGOTTEN-TWO" in self._bytes_on_disk())
        storage.save({"rev": 3, "memories": []})
        found = self._bytes_on_disk()
        self.assertFalse(b"FORGOTTEN-ONE" in found, "replaced text is still in the files")
        self.assertFalse(b"FORGOTTEN-TWO" in found, "replaced text is still in the files")
        storage.save({"rev": 4, "memories": ["FORGOTTEN-THREE " + "y" * 9000]})
        self.assertTrue(storage.delete())
        found = self._bytes_on_disk()
        self.assertFalse(b"FORGOTTEN-THREE" in found, "replaced text is still in the files")
        self.assertTrue(b"KEPT-TEXT" in found)
        self.assertEqual(other.load(), {"rev": 1, "note": "KEPT-TEXT"})

    def test_it_says_so_when_another_reader_keeps_the_log_from_being_emptied(self):
        import sqlite3
        from pai_device.sqlite_storage import SqliteStorage
        storage = SqliteStorage(self.path, "u")
        storage.save({"rev": 1, "memories": ["FORGOTTEN-FOUR " + "z" * 9000]})
        reader = sqlite3.connect(self.path, isolation_level=None)
        self.addCleanup(reader.close)
        reader.execute("BEGIN")
        reader.execute("SELECT count(*) FROM pai_device_state").fetchall()
        storage.save({"rev": 2, "memories": []})
        self.assertFalse(storage.delete())
        self.assertFalse(storage.finish_erasing())
        self.assertIsNone(storage.load())
        reader.execute("COMMIT")
        self.assertTrue(storage.finish_erasing())
        self.assertFalse(b"FORGOTTEN-FOUR" in self._bytes_on_disk(), "replaced text is still in the files")

    def test_a_device_works_on_it(self):
        from pai_device import PaiDevice
        from pai_device.sqlite_storage import SqliteStorage
        device = PaiDevice(SqliteStorage(self.path, "u"), kind="cloud", device_category="ai_desk_device", maker="M", model="m", name="n")
        self.assertEqual(device.status, "unpaired")
        self.assertEqual(device.unpair()["events"], [])
        self.assertEqual(SqliteStorage(self.path, "u").load()["rev"], 1)


if __name__ == "__main__":
    unittest.main()
