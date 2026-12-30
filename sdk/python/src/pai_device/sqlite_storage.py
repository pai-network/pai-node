"""Device state in a SQLite database: one row per user.

For a service that already keeps a SQLite file, or as a model for the same
table in another database. The state holds private keys and is stored as it
is: encrypt the file system, or wrap this storage and encrypt the text with a
key from your key service.
"""
from __future__ import annotations

import json
import sqlite3
import time
from typing import Any

from .device import StaleStateError


class SqliteStorage:
    """The state of one user in a table `pai_device_state(user_id, rev, state)`.

    A save is one statement that succeeds only for the next revision, so two
    workers that hold the same user's state by mistake cannot both win, in one
    process or in several. `synchronous=FULL` makes the commit durable before
    `save` returns.

    What a save or a delete replaces is overwritten in the database file
    (`secure_delete`), and the write-ahead log, which still holds the pages as
    they were, is emptied afterwards. Without both, a memory the owner forgot
    would stay readable in the files.

    Two limits. The log can be emptied only while no other connection is
    reading the file: if your service keeps a connection or a read transaction
    open on it, the earlier text stays in the log until a later save, delete
    or `finish_erasing()` finds the file free. `delete` and `finish_erasing`
    return whether the log was emptied. And the emptied log's blocks go back
    to the file system as they are, so keep the file on an encrypted disk.
    """

    def __init__(self, path: str, user_id: str) -> None:
        self._path = path
        self._user = user_id
        db = self._open()
        try:
            db.execute("CREATE TABLE IF NOT EXISTS pai_device_state (user_id TEXT PRIMARY KEY, rev INTEGER NOT NULL, state TEXT NOT NULL)")
        finally:
            db.close()

    def _open(self) -> sqlite3.Connection:
        # A connection per call: the SDK may call from any thread.
        db = sqlite3.connect(self._path, timeout=10, isolation_level=None)
        try:
            # The switch to WAL does not always wait for another connection that is doing the same.
            # Tried again for as long as a statement would wait, and no longer.
            deadline = time.monotonic() + 10
            while True:
                try:
                    db.execute("PRAGMA journal_mode=WAL")
                    break
                except sqlite3.OperationalError as err:
                    if "database is locked" not in str(err) or time.monotonic() >= deadline:
                        raise
                    time.sleep(0.02)
            db.execute("PRAGMA synchronous=FULL")
            # Per connection, so it is set on every one.
            db.execute("PRAGMA secure_delete=ON")
        except BaseException:
            db.close()
            raise
        return db

    @staticmethod
    def _empty_log(db: sqlite3.Connection) -> bool:
        """Moves the write-ahead log into the database and truncates it, so that no earlier version of a row stays in it.

        Returns False if it could not, because another connection is reading: a later call has to do it.
        Never raises: the save or delete it follows is already committed.
        """
        try:
            db.execute("PRAGMA busy_timeout=250")
            row = db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
            return row is not None and row[0] == 0
        except sqlite3.Error:
            return False

    def finish_erasing(self) -> bool:
        """Empties the write-ahead log. True if nothing a save or delete replaced is left in it.

        For a service that keeps other connections open on the file: call it again, once they are idle, after a
        `delete` that returned False or after a save that removed something the owner forgot.
        """
        db = self._open()
        try:
            return self._empty_log(db)
        finally:
            db.close()

    def load(self) -> dict[str, Any] | None:
        db = self._open()
        try:
            row = db.execute("SELECT state FROM pai_device_state WHERE user_id = ?", (self._user,)).fetchone()
        finally:
            db.close()
        return None if row is None else json.loads(row[0])

    def save(self, state: dict[str, Any]) -> None:
        rev = state.get("rev", 0)
        text = json.dumps(state, ensure_ascii=False, separators=(",", ":"))
        db = self._open()
        try:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT rev FROM pai_device_state WHERE user_id = ?", (self._user,)).fetchone()
            if row is None:
                db.execute("INSERT INTO pai_device_state (user_id, rev, state) VALUES (?, ?, ?)", (self._user, rev, text))
            elif rev != row[0] + 1:
                db.execute("ROLLBACK")
                raise StaleStateError()
            else:
                db.execute("UPDATE pai_device_state SET rev = ?, state = ? WHERE user_id = ?", (rev, text, self._user))
            db.execute("COMMIT")
            self._empty_log(db)
        finally:
            db.close()

    def delete(self) -> bool:
        """Removes this user's state, for when their account is deleted.

        Returns False if the state is deleted but its text may still be in the write-ahead log (see `finish_erasing`).
        """
        db = self._open()
        try:
            db.execute("DELETE FROM pai_device_state WHERE user_id = ?", (self._user,))
            return self._empty_log(db)
        finally:
            db.close()
