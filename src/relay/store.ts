// What the relay keeps: inboxes, waiting envelopes and pairing drops, in one SQLite file.
//
// Nothing here reads a whole table while the relay is serving. Each inbox row
// carries the number and bytes of its messages, the totals are kept in memory,
// and work that covers many rows is cut into short steps by the caller.
import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, openSync, readFileSync, readSync, renameSync, statSync, writeSync } from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { b64u, fromB64u } from '../crypto.ts';

/** The layout this code writes. 0 is the one of version 0.1.0, which did not number it; 1 was never released. */
const SCHEMA = 2;
const INBOX_ID_RE = /^ibx_[0-9A-HJKMNP-TV-Z]{26}$/;
const LIST_HEAD = 'pai-relay-inboxes 1';

export interface InboxRow {
  owner_pk: Uint8Array;
  last_fetch_ms: number;
  messages: number;
  bytes: number;
}

export interface InboxSummary {
  id: string;
  messages: number;
  bytes: number;
  created_ms: number;
  last_fetch_ms: number;
}

export interface Totals {
  inboxes: number;
  messages: number;
  bytes: number;
  drops: number;
}

export interface WaitingMessage {
  cursor: number;
  msg_id: string;
  received_ms: number;
  envelope: Uint8Array;
}

/** The store cannot be used as it is, and the message says what to do. */
export class StoreError extends Error {}

function isLocked(err: unknown): boolean {
  return (((err as { errcode?: number }).errcode ?? 0) & 255) === 5; // SQLITE_BUSY and its variants
}

/** Whether a file holds a relay's data. One that is missing or empty does not; one that holds something else is an error. */
export function hasStore(path: string): boolean {
  if (!existsSync(path) || statSync(path).size === 0) return false;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    if (tables.length > 0 && !tables.includes('inboxes')) throw new StoreError(`${path} is the data file of another program.`);
    return tables.length > 0;
  } catch (err) {
    // A running relay has it open: there is a store, and opening it will say so.
    if (isLocked(err)) return true;
    throw err;
  } finally {
    db.close();
  }
}

export class RelayStore {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private held: Totals;
  private written = true;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    try {
      if (path !== ':memory:') {
        chmodSync(path, 0o600);
        // Held for as long as the relay runs. A second program on the file would make the relay wait and leave its counts wrong.
        this.db.exec('PRAGMA locking_mode = EXCLUSIVE');
      }
      // NORMAL: a change is on disk within a minute (checkpoint, below) and not before its request is answered, which would
      // make everybody wait for the disk. A crash of the relay loses nothing. A power cut can lose the last minute: senders
      // send again what was not acknowledged end to end, and owners register a lost inbox again. The file is sound either way.
      this.db.exec('PRAGMA busy_timeout = 2000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA secure_delete = ON');
      this.migrate();
      this.held = this.count();
    } catch (err) {
      this.db.close();
      if (isLocked(err)) throw new StoreError('Another program has the relay\'s data file open.');
      throw err;
    }
  }

  private migrate(): void {
    const version = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (version !== 0 && version !== SCHEMA) throw new StoreError('The relay\'s data file was written by another version of the relay, which this one does not know.');
    this.tx(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS inboxes (id TEXT PRIMARY KEY, owner_pk BLOB NOT NULL, created_ms INTEGER NOT NULL, last_fetch_ms INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS messages (cursor INTEGER PRIMARY KEY AUTOINCREMENT, inbox TEXT NOT NULL, msg_id TEXT NOT NULL UNIQUE, received_ms INTEGER NOT NULL, envelope BLOB NOT NULL);
        CREATE INDEX IF NOT EXISTS messages_inbox ON messages (inbox, cursor);
        CREATE INDEX IF NOT EXISTS messages_received ON messages (received_ms);
        CREATE TABLE IF NOT EXISTS drops (lookup_id TEXT PRIMARY KEY, body BLOB NOT NULL, expires_ms INTEGER NOT NULL);
      `);
      if (version === 0) {
        // The number and bytes of an inbox's messages move into its row. This reads every message once, the first time only.
        this.db.exec(`
          ALTER TABLE inboxes ADD COLUMN messages INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE inboxes ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0;
          UPDATE inboxes SET messages = held.n, bytes = held.bytes
            FROM (SELECT inbox, COUNT(*) AS n, SUM(LENGTH(envelope)) AS bytes FROM messages GROUP BY inbox) AS held WHERE held.inbox = inboxes.id;
          CREATE INDEX inboxes_last_fetch ON inboxes (last_fetch_ms);
          CREATE INDEX drops_expires ON drops (expires_ms);
          CREATE TABLE state (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
          INSERT INTO state (name, value) SELECT 'last_seen_ms', MAX(ms)
            FROM (SELECT MAX(last_fetch_ms) AS ms FROM inboxes UNION ALL SELECT MAX(received_ms) FROM messages) HAVING MAX(ms) IS NOT NULL;
          -- Kept by the file itself, so the counts stay right whatever writes to it, a relay of version 0.1.0 included.
          CREATE TRIGGER messages_added AFTER INSERT ON messages BEGIN
            UPDATE inboxes SET messages = messages + 1, bytes = bytes + LENGTH(NEW.envelope) WHERE id = NEW.inbox;
          END;
          CREATE TRIGGER messages_removed AFTER DELETE ON messages BEGIN
            UPDATE inboxes SET messages = messages - 1, bytes = bytes - LENGTH(OLD.envelope) WHERE id = OLD.inbox;
          END;
        `);
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA}`);
    });
  }

  /** Reads the totals from the tables. Done once, at the start; after that they are kept as things change. */
  private count(): Totals {
    const inboxes = this.db.prepare('SELECT COUNT(*) AS inboxes, COALESCE(SUM(messages), 0) AS messages, COALESCE(SUM(bytes), 0) AS bytes FROM inboxes').get() as unknown as Omit<Totals, 'drops'>;
    const { drops } = this.db.prepare('SELECT COUNT(*) AS drops FROM drops').get() as { drops: number };
    return { inboxes: inboxes.inboxes, messages: inboxes.messages, bytes: inboxes.bytes, drops };
  }

  get totals(): Readonly<Totals> {
    return this.held;
  }

  close(): void {
    this.statements.clear();
    this.db.close();
  }

  private q(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private tx<T>(fn: () => T): T {
    this.written = true;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      // SQLite ends the transaction itself after some errors (a full disk, for one). The first error is the one to report.
      try { this.db.exec('ROLLBACK'); } catch { /* already ended */ }
      throw err;
    }
  }

  /** Runs `fn` as one transaction and applies the change it returns to the totals once it is on disk. */
  private change(fn: () => Partial<Totals>): Partial<Totals> {
    const by = this.tx(fn);
    for (const key of Object.keys(by) as (keyof Totals)[]) this.held[key] += by[key]!;
    return by;
  }

  // ---- inboxes ---------------------------------------------------------------------

  inbox(id: string): InboxRow | undefined {
    return this.q('SELECT owner_pk, last_fetch_ms, messages, bytes FROM inboxes WHERE id = ?').get(id) as InboxRow | undefined;
  }

  createInbox(id: string, ownerPk: Uint8Array, now: number): void {
    this.change(() => {
      this.q('INSERT INTO inboxes (id, owner_pk, created_ms, last_fetch_ms) VALUES (?, ?, ?, ?)').run(id, ownerPk, now, now);
      return { inboxes: 1 };
    });
  }

  touch(id: string, now: number): void {
    this.q('UPDATE inboxes SET last_fetch_ms = ? WHERE id = ?').run(now, id);
  }

  /** Removes an inbox and its messages. Returns whether there was one. */
  removeInbox(id: string): boolean {
    const row = this.inbox(id);
    if (!row) return false;
    this.change(() => {
      // The inbox first: its count need not follow every message on the way out.
      this.q('DELETE FROM inboxes WHERE id = ?').run(id);
      this.q('DELETE FROM messages WHERE inbox = ?').run(id);
      return { inboxes: -1, messages: -row.messages, bytes: -row.bytes };
    });
    return true;
  }

  /** The inbox whose last fetch is the longest ago, if that was before `before`. */
  idleInbox(before: number): string | undefined {
    return (this.q('SELECT id FROM inboxes WHERE last_fetch_ms < ? ORDER BY last_fetch_ms LIMIT 1').get(before) as { id: string } | undefined)?.id;
  }

  /** The next `limit` inboxes in the order of their ids. Walking the table this way lets others in between two steps. */
  inboxesAfter(id: string, limit: number): InboxSummary[] {
    return this.q('SELECT id, messages, bytes, created_ms, last_fetch_ms FROM inboxes WHERE id > ? ORDER BY id LIMIT ?').all(id, limit) as unknown as InboxSummary[];
  }

  // ---- messages -----------------------------------------------------------------------

  addMessage(inbox: string, msgId: string, envelope: Uint8Array, now: number): void {
    this.change(() => {
      this.q('INSERT INTO messages (inbox, msg_id, received_ms, envelope) VALUES (?, ?, ?, ?)').run(inbox, msgId, now, envelope);
      return { messages: 1, bytes: envelope.length };
    });
  }

  /** The cursors and sizes of the next messages, without reading the messages themselves. Those received before `since` are left out. */
  waiting(inbox: string, after: number, since: number, limit: number): { cursor: number; size: number }[] {
    return this.q('SELECT cursor, LENGTH(envelope) AS size FROM messages WHERE inbox = ? AND cursor > ? AND received_ms >= ? ORDER BY cursor LIMIT ?')
      .all(inbox, after, since, limit) as { cursor: number; size: number }[];
  }

  read(inbox: string, after: number, upTo: number, since: number): WaitingMessage[] {
    return this.q('SELECT cursor, msg_id, received_ms, envelope FROM messages WHERE inbox = ? AND cursor > ? AND cursor <= ? AND received_ms >= ? ORDER BY cursor')
      .all(inbox, after, upTo, since) as unknown as WaitingMessage[];
  }

  /** Deletes the messages of this inbox among `msgIds`. Ids that are gone or belong to another inbox are passed over. */
  acknowledge(inbox: string, msgIds: string[]): void {
    const found = new Map<number, number>();
    for (const msgId of msgIds) {
      const row = this.q('SELECT cursor, LENGTH(envelope) AS size FROM messages WHERE msg_id = ? AND inbox = ?').get(msgId, inbox) as { cursor: number; size: number } | undefined;
      if (row) found.set(row.cursor, row.size);
    }
    if (found.size > 0) this.deleteMessages([...found].map(([cursor, size]) => ({ cursor, size })));
  }

  /**
   * Deletes some of the messages received before `before`: at most `rows` of
   * them and about `bytes`. Returns how many. Called until it returns 0.
   */
  expireMessages(before: number, rows: number, bytes: number): number {
    const old = this.q('SELECT cursor, LENGTH(envelope) AS size FROM messages WHERE received_ms < ? ORDER BY received_ms LIMIT ?')
      .all(before, rows) as { cursor: number; size: number }[];
    let total = 0;
    const batch = old.filter((m, i) => (total += m.size) <= bytes || i === 0);
    if (batch.length > 0) this.deleteMessages(batch);
    return batch.length;
  }

  private deleteMessages(batch: { cursor: number; size: number }[]): void {
    this.change(() => {
      let bytes = 0;
      for (const m of batch) {
        this.q('DELETE FROM messages WHERE cursor = ?').run(m.cursor);
        bytes += m.size;
      }
      return { messages: -batch.length, bytes: -bytes };
    });
  }

  // ---- drops -----------------------------------------------------------------------------

  /** Stores a drop. Returns false if one that has not expired is already there. */
  putDrop(lookupId: string, body: Uint8Array, now: number, expires: number): boolean {
    const existing = this.q('SELECT expires_ms FROM drops WHERE lookup_id = ?').get(lookupId) as { expires_ms: number } | undefined;
    if (existing && existing.expires_ms > now) return false;
    this.change(() => {
      this.q('INSERT INTO drops (lookup_id, body, expires_ms) VALUES (?, ?, ?) ON CONFLICT (lookup_id) DO UPDATE SET body = excluded.body, expires_ms = excluded.expires_ms')
        .run(lookupId, body, expires);
      return existing ? {} : { drops: 1 };
    });
    return true;
  }

  /** Reads and deletes a drop in one step: it is handed out once. */
  takeDrop(lookupId: string, now: number): Uint8Array | undefined {
    const row = this.q('SELECT body, expires_ms FROM drops WHERE lookup_id = ?').get(lookupId) as { body: Uint8Array; expires_ms: number } | undefined;
    if (!row) return undefined;
    this.change(() => {
      this.q('DELETE FROM drops WHERE lookup_id = ?').run(lookupId);
      return { drops: -1 };
    });
    return row.expires_ms > now ? row.body : undefined;
  }

  expireDrops(now: number, limit: number): number {
    const ids = this.q('SELECT lookup_id FROM drops WHERE expires_ms <= ? LIMIT ?').all(now, limit) as { lookup_id: string }[];
    if (ids.length === 0) return 0;
    this.change(() => {
      for (const { lookup_id } of ids) this.q('DELETE FROM drops WHERE lookup_id = ?').run(lookup_id);
      return { drops: -ids.length };
    });
    return ids.length;
  }

  /** The last time the relay noted that it was running, or undefined. */
  lastSeen(): number | undefined {
    return (this.q("SELECT value FROM state WHERE name = 'last_seen_ms'").get() as { value: number } | undefined)?.value;
  }

  see(now: number): void {
    this.tx(() => this.q("INSERT INTO state (name, value) VALUES ('last_seen_ms', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value").run(now));
  }

  /** One small read, to know that the file can be read at all. */
  probe(): void {
    this.q('SELECT id FROM inboxes LIMIT 1').get();
  }

  /** Empties the write-ahead log, if anything was written. What was deleted can still be in the log until then. */
  checkpoint(): void {
    if (!this.written) return;
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    this.written = false;
  }

  // ---- the list of inboxes -------------------------------------------------------------------

  /**
   * Writes the id and owner key of every inbox to a file, and nothing else.
   * The file is complete or not there at all: it is written beside its place
   * and moved there at the end. `pause` runs between two steps.
   *
   * A list with more than twice as many inboxes is kept under another name
   * (`keptAs`): the relay has probably lost its data, and that list is what it
   * takes to restore them.
   */
  async writeInboxList(path: string, now: number, pause: () => Promise<void>): Promise<{ inboxes: number; keptAs?: string }> {
    const partial = `${path}.partial`;
    const fd = openSync(partial, 'w', 0o600);
    let n = 0;
    try {
      writeSync(fd, `${LIST_HEAD} ${new Date(now).toISOString()}\n`);
      for (let last = ''; ;) {
        const rows = this.q('SELECT id, owner_pk FROM inboxes WHERE id > ? ORDER BY id LIMIT 1000').all(last) as { id: string; owner_pk: Uint8Array }[];
        if (rows.length === 0) break;
        writeSync(fd, rows.map((r) => `${r.id} ${b64u(r.owner_pk)}\n`).join(''));
        n += rows.length;
        last = rows[rows.length - 1].id;
        await pause();
      }
      writeSync(fd, `end ${n}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const keptAs = (listLength(path) ?? 0) > 2 * n ? `${path}.kept-${new Date(now).toISOString().replace(/[-:]|\.[0-9]+/g, '')}` : undefined;
    if (keptAs !== undefined) renameSync(path, keptAs);
    renameSync(partial, path);
    return { inboxes: n, keptAs };
  }

  /** Registers every inbox of a list. The key in the list wins over one that was registered since. */
  restoreInboxes(list: ListedInbox[], now: number): { created: number; corrected: number; unchanged: number } {
    const done = { created: 0, corrected: 0, unchanged: 0 };
    this.change(() => {
      for (const { id, ownerPk } of list) {
        const existing = this.inbox(id);
        if (!existing) {
          this.q('INSERT INTO inboxes (id, owner_pk, created_ms, last_fetch_ms) VALUES (?, ?, ?, ?)').run(id, ownerPk, now, now);
          done.created++;
        } else if (Buffer.compare(existing.owner_pk, ownerPk) !== 0) {
          this.q('UPDATE inboxes SET owner_pk = ?, last_fetch_ms = ? WHERE id = ?').run(ownerPk, now, id);
          done.corrected++;
        } else {
          done.unchanged++;
        }
      }
      return { inboxes: done.created };
    });
    return done;
  }
}

export interface ListedInbox {
  id: string;
  ownerPk: Uint8Array;
}

/** How many inboxes a list says it holds, from its last line, or undefined if there is no complete list. */
function listLength(path: string): number | undefined {
  if (!existsSync(path)) return undefined;
  const fd = openSync(path, 'r');
  try {
    const end = Buffer.alloc(32);
    const size = readSync(fd, end, 0, end.length, Math.max(0, fstatSync(fd).size - end.length));
    const found = /\nend ([0-9]+)\n$/.exec(end.toString('latin1', 0, size));
    return found ? Number(found[1]) : undefined;
  } finally {
    closeSync(fd);
  }
}

/** Reads a list of inboxes and checks it as a whole: one that is cut short or damaged is refused. */
export function readInboxList(path: string): ListedInbox[] {
  const lines = readFileSync(path, 'utf8').split('\n');
  const bad = (why: string): never => { throw new StoreError(`This is not a complete list of inboxes: ${why}. Nothing was changed.`); };
  if (!lines[0].startsWith(`${LIST_HEAD} `)) bad('its first line is not that of a list');
  if (lines[lines.length - 1] !== '' || lines[lines.length - 2] !== `end ${lines.length - 3}`) bad('its last line is missing or does not match the number of inboxes');
  return lines.slice(1, -2).map((line, i) => {
    const [id, key, ...more] = line.split(' ');
    let ownerPk: Uint8Array | undefined;
    if (INBOX_ID_RE.test(id) && /^[A-Za-z0-9_-]{43}$/.test(key ?? '') && more.length === 0) {
      try { ownerPk = fromB64u(key); } catch { /* not base64url */ }
    }
    if (ownerPk?.length !== 32) bad(`line ${i + 2} is not an inbox`);
    return { id, ownerPk: ownerPk! };
  });
}
