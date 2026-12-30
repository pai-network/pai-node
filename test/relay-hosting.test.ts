// What the relay needs before it can face the internet (docs/RELAY.md). R1 to R10 are the numbers of the changes in PAI's hosting plan.
import assert from 'node:assert/strict';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { Agent, request } from 'node:http';
import { type AddressInfo, connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { reconnectDelay } from '../src/link/worker.ts';
import { askRelay, openAdminSocket } from '../src/relay/admin.ts';
import { addressKey, HeldMemory, own, RateTable, UsedRequests } from '../src/relay/limits.ts';
import { DEFAULT_LIMITS, DROP_LIFETIME_MS, MESSAGE_RETENTION_MS, Relay, type RelayLimits, type RelayOptions, SEND_MAX_MS } from '../src/relay/server.ts';
import { hasStore, readInboxList, RelayStore } from '../src/relay/store.ts';
import { LISTEN_MAX_MS, Streams } from '../src/relay/streams.ts';
import { newInboxId } from '../src/wire/base32.ts';
import { ENVELOPE_SIZES } from '../src/wire/envelope.ts';
import { relayAuthHeader } from '../src/wire/relay-auth.ts';
import { RelayClient, RelayError } from '../src/wire/relay-client.ts';
import { type KeyPair, newSigningKeyPair } from '../src/wire/signed.ts';
import { linkBench } from './link-helpers.ts';

const RELAY_URL = 'https://relay.pai.test';
const T0 = Date.parse('2026-12-01T00:00:30Z');
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const CLI = fileURLToPath(new URL('../src/relay/cli.ts', import.meta.url));
const DROP_ID = '0'.repeat(26);
const LARGEST = ENVELOPE_SIZES[ENVELOPE_SIZES.length - 1];

interface Reply { status: number; body: any; headers: Record<string, unknown> }

class Bench {
  relay!: Relay;
  client!: RelayClient;
  port = 0;
  clock = T0;
  readonly dir = mkdtempSync(join(tmpdir(), 'pai-rh-'));
  readonly db = join(this.dir, 'relay.db');
  readonly problems: string[] = [];
  readonly requests: IncomingMessage[] = [];

  static async open(opts: Partial<RelayOptions> & { limits?: Partial<RelayLimits> } = {}): Promise<Bench> {
    const b = new Bench();
    await b.start(opts);
    return b;
  }

  async start(opts: Partial<RelayOptions> = {}): Promise<void> {
    this.relay = new Relay({ dbPath: this.db, now: () => this.clock, onProblem: (text) => this.problems.push(text), ...opts });
    this.port = (await this.relay.listen(0)).port;
    this.relay['server']!.on('request', (req: IncomingMessage) => this.requests.push(req));
    // Behind a proxy every request carries a client address. The bench's own is one nobody else uses.
    const viaProxy: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...init?.headers, 'X-Forwarded-For': '198.51.100.1' } });
    this.client = new RelayClient(RELAY_URL, {
      now: () => this.clock, devMap: new Map([[RELAY_URL, `http://127.0.0.1:${this.port}`]]), fetch: opts.trustProxy ? viaProxy : undefined,
    });
  }

  async inbox(): Promise<{ id: string; key: KeyPair }> {
    const made = { id: newInboxId(), key: newSigningKeyPair() };
    await this.client.createInbox(made.id, made.key);
    return made;
  }

  /** A request as a proxy would pass it on, from the client address given. */
  send(method: string, path: string, opts: { from?: string; key?: KeyPair; body?: Uint8Array; auth?: string; agent?: Agent } = {}): Promise<Reply> {
    const headers: Record<string, string> = {};
    if (opts.from !== undefined) headers['X-Forwarded-For'] = opts.from;
    const auth = opts.auth ?? (opts.key ? relayAuthHeader(method, path, opts.body, opts.key.privateKey, this.clock) : undefined);
    if (auth !== undefined) headers.Authorization = auth;
    if (opts.body) headers['Content-Length'] = String(opts.body.length);
    return new Promise((resolve, reject) => {
      const req = request({ port: this.port, host: '127.0.0.1', method, path, headers, agent: opts.agent }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c)).on('end', () => {
          const text = Buffer.concat(chunks).toString();
          let body: unknown = text;
          try { body = JSON.parse(text); } catch { /* not JSON */ }
          resolve({ status: res.statusCode!, body, headers: res.headers });
        }).on('error', reject);
      });
      req.on('error', reject).end(opts.body);
    });
  }

  /** Opens a stream and returns what it said so far, and whether it is still open. */
  async stream(inbox: { id: string; key: KeyPair }, from?: string, auth?: string): Promise<{ status: number; text: () => string; open: () => boolean; close: () => void }> {
    const path = `/v1/inboxes/${inbox.id}/listen`;
    this.clock += 1000;
    return new Promise((resolve, reject) => {
      const headers: Record<string, string> = { Authorization: auth ?? relayAuthHeader('GET', path, undefined, inbox.key.privateKey, this.clock) };
      if (from !== undefined) headers['X-Forwarded-For'] = from;
      const req = request({ port: this.port, host: '127.0.0.1', path, headers, agent: false }, (res) => {
        let text = '';
        let open = true;
        res.on('data', (c: Buffer) => { text += c.toString(); }).on('close', () => { open = false; }).on('error', () => undefined);
        resolve({ status: res.statusCode!, text: () => text, open: () => open, close: () => req.destroy() });
      });
      req.on('error', reject).end();
    });
  }

  async close(): Promise<void> {
    await this.relay.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

const soon = (ms = 30): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: () => boolean, message: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (what()) return;
    await soon(10);
  }
  assert.fail(message);
}
const envelope = (size = ENVELOPE_SIZES[0]): Uint8Array => new Uint8Array(size).fill(7);

/** What the tables hold, counted by reading them all, with the relay stopped. */
function recount(path: string): { inboxes: number; messages: number; bytes: number; wrong: number } {
  const db = new DatabaseSync(path);
  try {
    const one = (sql: string): number => (db.prepare(sql).get() as { n: number }).n;
    return {
      inboxes: one('SELECT COUNT(*) AS n FROM inboxes'),
      messages: one('SELECT COUNT(*) AS n FROM messages'),
      bytes: one('SELECT COALESCE(SUM(LENGTH(envelope)), 0) AS n FROM messages'),
      wrong: one(`SELECT COUNT(*) AS n FROM inboxes i WHERE i.messages != (SELECT COUNT(*) FROM messages m WHERE m.inbox = i.id)
        OR i.bytes != (SELECT COALESCE(SUM(LENGTH(envelope)), 0) FROM messages m WHERE m.inbox = i.id)`),
    };
  } finally {
    db.close();
  }
}

describe('R1: idle connections and the new event', () => {
  it('keeps an idle connection for as long as it is told', async () => {
    for (const [idleTimeoutMs, reused] of [[300, false], [3000, true]] as const) {
      const b = await Bench.open({ idleTimeoutMs });
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      try {
        const sockets = new Set<unknown>();
        agent.on('free', (socket: unknown) => sockets.add(socket));
        await b.send('GET', '/', { agent });
        // Node adds up to a second of its own to the time.
        await soon(1700);
        await b.send('GET', '/', { agent });
        await soon();
        assert.equal(sockets.size === 1, reused, `${idleTimeoutMs} ms`);
      } finally {
        agent.destroy();
        await b.close();
      }
    }
  });

  it('sends "new" with an empty data line', async () => {
    const b = await Bench.open();
    try {
      const inbox = await b.inbox();
      const s = await b.stream(inbox);
      await b.client.deliver(inbox.id, envelope());
      await until(() => s.text().includes('new'), 'no event');
      assert.equal(s.text(), ': ok\n\nevent: new\ndata:\n\n');
      s.close();
    } finally {
      await b.close();
    }
  });
});

const everyMinute = (relay: Relay): void => (relay as unknown as { everyMinute(): void }).everyMinute();

describe('what the relay does every minute', () => {
  it('deletes what has expired, empties the log so that nothing deleted lingers, and writes the list once a day', async () => {
    const list = join(tmpdir(), `pai-minute-${process.pid}.txt`);
    const b = await Bench.open({ inboxListPath: list });
    try {
      const marked = new Uint8Array(ENVELOPE_SIZES[0]).fill(1);
      const mark = Buffer.from('READ-AND-GONE-');
      for (let i = 0; i + mark.length < marked.length; i += mark.length) marked.set(mark, i);
      const lingers = (): boolean => [b.db, `${b.db}-wal`].some((f) => existsSync(f) && readFileSync(f).includes(mark));
      const { id, key } = await b.inbox();
      await b.client.deliver(id, marked);
      everyMinute(b.relay);
      await soon();
      assert.ok(lingers(), 'a waiting message is in the file');
      const [{ msg_id }] = (await b.client.fetchMessages(id, key.privateKey)).messages;
      await b.client.ack(id, key.privateKey, [msg_id]);
      everyMinute(b.relay);
      assert.ok(!lingers(), 'an acknowledged one is neither in the file nor in its log');
      assert.equal(statSync(`${b.db}-wal`).size, 0);
      assert.ok(Object.values(b.relay['rates']).some((table) => table.size > 0));
      b.clock += HOUR;
      everyMinute(b.relay);
      assert.ok(Object.values(b.relay['rates']).every((table) => table.size === 0), 'the counts of windows that have ended are forgotten');

      await b.client.putDrop(DROP_ID, new Uint8Array(60));
      b.clock += DROP_LIFETIME_MS;
      everyMinute(b.relay);
      await until(() => b.relay.stats().drops === 0, 'an expired drop is deleted');

      const listed = b.relay.counts().inbox_list_at;
      b.clock += DAY - HOUR - DROP_LIFETIME_MS - 1000;
      everyMinute(b.relay);
      await soon();
      assert.equal(b.relay.counts().inbox_list_at, listed, 'not before a day is over');
      b.clock += 1000;
      everyMinute(b.relay);
      await until(() => b.relay.counts().inbox_list_at === new Date(b.clock).toISOString(), 'the daily list');
      b.clock -= 5 * DAY;
      everyMinute(b.relay);
      await until(() => b.relay.counts().inbox_list_at === new Date(b.clock).toISOString(), 'a list dated in the future does not count');
    } finally {
      rmSync(list, { force: true });
      await b.close();
    }
  });

  it('is set to run every minute', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    let printed = 0;
    const b = await Bench.open({ onCounts: () => { printed++; } });
    try {
      t.mock.timers.tick(59_999);
      assert.equal(printed, 0);
      t.mock.timers.tick(1);
      assert.equal(printed, 1);
    } finally {
      await b.close();
      t.mock.timers.reset();
    }
  });

  it('deletes nothing for an hour when the clock has jumped by more than a day', async () => {
    const b = await Bench.open();
    try {
      const { id, key } = await b.inbox();
      await b.client.deliver(id, envelope());
      await b.relay.close();
      b.clock = T0 + 92 * DAY;
      await b.start();
      everyMinute(b.relay);
      await soon(80);
      assert.deepEqual([b.relay.stats().inboxes, b.relay.stats().messages], [1, 1]);
      assert.match(b.problems[0], /^the clock is 92 days ahead of the last time noted/);
      // The clock is put right: everything is still there and goes on as before.
      b.clock = T0 + 60_000;
      everyMinute(b.relay);
      assert.equal((await b.client.fetchMessages(id, key.privateKey)).messages.length, 1);
      // It was right after all: an hour later, by the time the relay has run, it is believed.
      b.clock = T0 + 92 * DAY;
      const real = performance.now.bind(performance);
      try {
        everyMinute(b.relay);
        performance.now = () => real() + HOUR;
        everyMinute(b.relay);
      } finally {
        performance.now = real;
      }
      await until(() => b.relay.stats().inboxes === 0, 'the inbox nobody has used for 90 days goes');
      assert.equal(b.relay.stats().messages, 0);
    } finally {
      await b.close();
    }
  });
});

describe('R2: the reconnect delay', () => {
  it('has a random part and is never shorter than asked', () => {
    assert.equal(reconnectDelay(2000, () => 0), 2000);
    assert.equal(reconnectDelay(2000, () => 0.5), 3000);
    const many = Array.from({ length: 200 }, () => reconnectDelay(60_000));
    assert.ok(many.every((d) => d >= 60_000 && d <= 120_000));
    assert.ok(new Set(many).size > 150);
  });

  it('is what the node waits, twice as long each time up to a minute', async (t) => {
    const b = await linkBench();
    try {
      b.net.down = true;
      const stop = new AbortController();
      const waits: number[] = [];
      t.mock.method(Math, 'random', () => 0.25);
      t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms: number) => {
        waits.push(ms);
        if (waits.length === 7) stop.abort();
        queueMicrotask(fn);
        return { unref: () => undefined };
      });
      await (b.worker as unknown as { listenLoop(signal: AbortSignal): Promise<void> }).listenLoop(stop.signal);
      t.mock.restoreAll();
      assert.deepEqual(waits, [2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000].map((ms) => ms * 1.25));
    } finally {
      t.mock.restoreAll();
      await b.close();
    }
  });
});

describe('R3: counts, last fetch, expiry in steps', () => {
  it('keeps the count and bytes of every inbox and the totals right through everything that changes them', async () => {
    const b = await Bench.open();
    try {
      const inboxes = [await b.inbox(), await b.inbox(), await b.inbox()];
      const ids: string[][] = [[], [], []];
      for (let round = 0; round < 12; round++) {
        for (const [i, inbox] of inboxes.entries()) ids[i].push(await b.client.deliver(inbox.id, envelope(ENVELOPE_SIZES[(round + i) % ENVELOPE_SIZES.length])));
        b.clock += DAY;
      }
      // Some of another inbox's, some twice, some that never were.
      await b.client.ack(inboxes[0].id, inboxes[0].key.privateKey, [...ids[0].slice(0, 5), ids[0][0], ids[1][0], `rm_${'0'.repeat(26)}`]);
      await b.client.deleteInbox(inboxes[2].id, inboxes[2].key.privateKey);
      b.clock = T0 + MESSAGE_RETENTION_MS + 7.5 * DAY;
      const swept = await b.relay.sweep();
      assert.equal(swept.messages, 3 + 8);
      const held = b.relay.stats();
      assert.equal(held.messages, 4 + 4);
      await b.relay.close();
      const { wrong, ...counted } = recount(b.db);
      assert.equal(wrong, 0);
      assert.deepEqual(counted, { inboxes: 2, messages: held.messages, bytes: held.bytes });
      // The same numbers are there after a restart.
      await b.start();
      assert.deepEqual(b.relay.stats(), held);
    } finally {
      await b.close();
    }
  });

  it('takes over a data file of version 0.1.0', async () => {
    const b = new Bench();
    const old = new DatabaseSync(b.db);
    old.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE inboxes (id TEXT PRIMARY KEY, owner_pk BLOB NOT NULL, created_ms INTEGER NOT NULL, last_fetch_ms INTEGER NOT NULL);
      CREATE TABLE messages (cursor INTEGER PRIMARY KEY AUTOINCREMENT, inbox TEXT NOT NULL, msg_id TEXT NOT NULL UNIQUE, received_ms INTEGER NOT NULL, envelope BLOB NOT NULL);
      CREATE INDEX messages_inbox ON messages (inbox, cursor);
      CREATE INDEX messages_received ON messages (received_ms);
      CREATE TABLE drops (lookup_id TEXT PRIMARY KEY, body BLOB NOT NULL, expires_ms INTEGER NOT NULL);
    `);
    const key = newSigningKeyPair();
    const [used, unused] = [newInboxId(), newInboxId()];
    for (const id of [used, unused]) old.prepare('INSERT INTO inboxes VALUES (?, ?, ?, ?)').run(id, key.publicKey, T0, T0);
    for (const [i, size] of [1072, 4144].entries()) old.prepare('INSERT INTO messages (inbox, msg_id, received_ms, envelope) VALUES (?, ?, ?, ?)').run(used, `rm_${String(i).repeat(26)}`, T0, envelope(size));
    old.close();
    await b.start();
    try {
      assert.deepEqual(b.relay.stats(), { inboxes: 2, messages: 2, bytes: 1072 + 4144, drops: 0, listeners: 0, held: 0 });
      assert.equal((await b.client.fetchMessages(used, key.privateKey)).messages.length, 2);
      await b.client.ack(used, key.privateKey, [`rm_${'0'.repeat(26)}`]);
      await b.relay.close();
      assert.equal(recount(b.db).wrong, 0);
      await b.start(); // and once more, now with the new layout
      assert.equal(b.relay.stats().bytes, 4144);
    } finally {
      await b.close();
    }
  });

  it('keeps its counts right when version 0.1.0 runs on the file for a while', async () => {
    const b = await Bench.open();
    try {
      const { id, key } = await b.inbox();
      await b.client.deliver(id, envelope());
      await b.relay.close();
      // What version 0.1.0 does to the file: it knows nothing of the counts.
      const old = new DatabaseSync(b.db);
      for (let i = 0; i < 3; i++) old.prepare('INSERT INTO messages (inbox, msg_id, received_ms, envelope) VALUES (?, ?, ?, ?)').run(id, `rm_${String(i).repeat(26)}`, T0, envelope(ENVELOPE_SIZES[1]));
      old.prepare('DELETE FROM messages WHERE inbox = ? AND msg_id = ?').run(id, `rm_${'0'.repeat(26)}`);
      old.close();
      assert.equal(recount(b.db).wrong, 0);
      await b.start();
      assert.deepEqual([b.relay.stats().messages, b.relay.stats().bytes], [3, ENVELOPE_SIZES[0] + 2 * ENVELOPE_SIZES[1]]);
      assert.equal((await b.client.fetchMessages(id, key.privateKey)).messages.length, 3);
    } finally {
      await b.close();
    }
  });

  it('writes the time of the last fetch at most once an hour', async () => {
    const b = await Bench.open();
    try {
      const { id, key } = await b.inbox();
      const last = async (): Promise<number> => (await b.relay.listInboxes())[0].last_fetch_ms;
      b.clock += HOUR - 1;
      await b.client.fetchMessages(id, key.privateKey);
      assert.equal(await last(), T0);
      b.clock += 1;
      await b.client.fetchMessages(id, key.privateKey);
      assert.equal(await last(), T0 + HOUR);
      // A client that only listens uses its inbox too.
      b.clock += 5 * HOUR;
      (await b.stream({ id, key })).close();
      assert.equal(await last(), b.clock);
    } finally {
      await b.close();
    }
  });

  it('deletes a pile of expired messages in steps, serves in between, and never hands one out', async () => {
    const b = await Bench.open({ limits: { deliveriesPerInboxPerMinute: 1e9, requestsPerMinute: 1e9 } });
    try {
      const { id, key } = await b.inbox();
      await b.relay.close();
      const store = new RelayStore(b.db);
      for (let i = 0; i < 1800; i++) store.addMessage(id, `rm_OLD${String(i).padStart(23, '0')}`, envelope(), T0);
      store.addMessage(id, `rm_NEW${'0'.repeat(23)}`, envelope(), T0 + MESSAGE_RETENTION_MS);
      store.close();
      b.clock = T0 + MESSAGE_RETENTION_MS + 1;
      const again = new RelayStore(b.db);
      again.see(b.clock - HOUR);
      again.close();
      await b.start({ limits: { requestsPerMinute: 1e9 } });
      // The first step was taken before the first request; the rest go on beside it.
      const first = b.relay.stats().messages;
      assert.ok(first > 1 && first <= 1801 - 500, String(first));
      const got = await b.client.fetchMessages(id, key.privateKey);
      assert.deepEqual(got.messages.map((m) => m.msg_id), [`rm_NEW${'0'.repeat(23)}`]);
      assert.ok(b.relay.stats().messages > 1, 'the fetch was answered while the deleting went on');
      await b.relay.sweep();
      assert.equal(b.relay.stats().messages, 1);
    } finally {
      await b.close();
    }
  });

  it('counts and reports a job that fails, and goes on', async () => {
    const b = await Bench.open({ inboxListPath: '/nonexistent/folder/list.txt' });
    try {
      await until(() => b.problems.length > 0, 'nothing was reported');
      assert.deepEqual(b.problems, ['writing the inbox list failed (ENOENT)']);
      const again = (): void => (b.relay as unknown as { everyMinute(): void }).everyMinute();
      again();
      await assert.rejects(b.relay.writeInboxList());
      await soon();
      assert.equal(b.problems.length, 2, 'once a minute');
      const store = b.relay['store'];
      const probe = store.probe;
      store.probe = () => { throw new Error('for this test'); };
      for (let i = 0; i < 3; i++) assert.equal((await b.send('GET', '/')).status, 500);
      store.probe = probe;
      assert.deepEqual(b.problems.slice(2), ['a request failed (no code)'], 'each kind of failure is reported once a minute');
      again();
      assert.equal(b.relay.counts().minute.failed, 4, 'and every one is counted');
      assert.equal((await b.send('GET', '/')).status, 200);
      assert.equal(b.relay.counts().inbox_list_at, null);
    } finally {
      await b.close();
    }
  });
});

describe('R4: how much a fetch gives out', () => {
  it('fits a page of 20 of the largest messages, and cuts a larger one without losing its place', async () => {
    const b = await Bench.open();
    try {
      const { id, key } = await b.inbox();
      const ids: string[] = [];
      for (let i = 0; i < 45; i++) ids.push(await b.client.deliver(id, envelope(LARGEST)));
      const path = (after: string, limit: number): string => `/v1/inboxes/${id}/messages?after=${after}&limit=${limit}`;
      // Version 0.1.0 of the node and the SDKs asks for 20 and takes fewer for the end of the inbox.
      const page = await b.send('GET', path('0', 20), { key });
      assert.equal(page.body.messages.length, 20);
      const seen: string[] = [];
      for (let after: string | null = '0'; after !== null;) {
        const { body } = await b.send('GET', path(after, 100), { key });
        assert.ok(JSON.stringify(body).length <= DEFAULT_LIMITS.bytesPerFetch);
        seen.push(...body.messages.map((m: { msg_id: string }) => m.msg_id));
        after = body.next;
      }
      assert.deepEqual(seen, ids);
    } finally {
      await b.close();
    }
  });

  it('gives at least one message, however small the limit', async () => {
    const b = await Bench.open({ limits: { bytesPerFetch: 10 } });
    try {
      const { id, key } = await b.inbox();
      for (let i = 0; i < 3; i++) await b.client.deliver(id, envelope());
      const first = await b.client.fetchMessages(id, key.privateKey);
      assert.equal(first.messages.length, 1);
      assert.equal(first.next, first.messages[0].cursor);
    } finally {
      await b.close();
    }
  });

  it('has a budget per inbox and per address for what is fetched again, which neither a first fetch nor an empty inbox uses', async () => {
    const b = await Bench.open({ trustProxy: true, limits: { fetchedBytesPerInboxPerHour: 3000, fetchedBytesPerAddressPerHour: 6000 } });
    try {
      const [one, two, three, empty] = [await b.inbox(), await b.inbox(), await b.inbox(), await b.inbox()];
      for (const { id } of [one, two, three]) await b.client.deliver(id, envelope());
      const get = (inbox: { id: string; key: KeyPair }, from: string): Promise<Reply> => b.send('GET', `/v1/inboxes/${inbox.id}/messages?limit=20`, { key: inbox.key, from });
      // About 1,590 bytes an answer. The first time is free; the second repetition crosses the inbox's line and is still given, the third is not.
      for (let i = 0; i < 3; i++) assert.equal((await get(one, '192.0.2.1')).status, 200);
      const refused = await get(one, '192.0.2.1');
      assert.equal(refused.status, 429);
      assert.equal(refused.headers['retry-after'], '3600');
      assert.equal((await get(one, '192.0.2.2')).status, 429, 'the inbox is limited from any address');
      for (let i = 0; i < 3; i++) assert.equal((await get(two, '192.0.2.1')).status, 200);
      assert.equal((await get(three, '192.0.2.1')).status, 200, 'the first time is free');
      assert.equal((await get(three, '192.0.2.1')).status, 429, 'the address has used up its own');
      await b.client.deliver(one.id, envelope());
      assert.equal((await get(one, '192.0.2.2')).status, 429, 'what was fetched before still counts when it is asked for along with something new');
      assert.equal((await get(empty, '192.0.2.1')).status, 200);
      assert.equal((await get(three, '192.0.2.2')).status, 200);
      b.clock += HOUR;
      assert.equal((await get(one, '192.0.2.1')).status, 200);
    } finally {
      await b.close();
    }
  });

  it('holds only so much for clients that do not take their answers, and still answers everybody else', async () => {
    // An answer of 8.7 MB: the system's own buffers must not be able to swallow it whole.
    const b = await Bench.open({ trustProxy: true, limits: { bytesPerFetch: 2e7, heldBytesPerAddress: 1e7, heldBytesTotal: 1.8e7 } });
    const stuck: { ended: () => Promise<'whole' | 'cut'>; end: () => void }[] = [];
    try {
      const [{ id, key }, small] = [await b.inbox(), await b.inbox()];
      for (let i = 0; i < 100; i++) await b.client.deliver(id, envelope(LARGEST));
      await b.client.deliver(small.id, envelope());
      const path = `/v1/inboxes/${id}/messages?limit=100`;
      // Takes the head of the answer and then stops reading.
      const stall = (from: string): Promise<number> => new Promise((resolve, reject) => {
        const headers = { Authorization: relayAuthHeader('GET', path, undefined, key.privateKey, b.clock), 'X-Forwarded-For': from };
        const req = request({ port: b.port, host: '127.0.0.1', path, headers, agent: false }, (res) => {
          // Whether it was cut off shows when it reads on.
          const ended = (): Promise<'whole' | 'cut'> => new Promise((done) => { res.on('end', () => done('whole')).on('error', () => done('cut')).resume(); });
          stuck.push({ ended, end: () => req.destroy() });
          resolve(res.statusCode!);
        });
        req.on('error', reject).end();
      });
      assert.equal(await stall('192.0.2.1'), 200);
      // There is room for a shorter answer, within the address's own share as well as beside those of others.
      const second = await b.send('GET', path, { key, from: '192.0.2.1' });
      assert.deepEqual([second.status, second.body.messages.length], [200, 12]);
      assert.equal(second.body.next, second.body.messages[11].cursor);
      assert.equal(await stall('192.0.2.2'), 200);
      const third = await b.send('GET', path, { key, from: '192.0.2.3' });
      assert.deepEqual([third.status, third.body.messages.length], [200, 50], 'half as much as the two that stall hold each');
      assert.equal(await stuck[0].ended(), 'cut', 'one of them made room for it');
      await until(() => b.relay.stats().held === 100 * (Math.ceil((LARGEST * 4) / 3) + 160), 'and only the other one still holds something');
      assert.equal(await stuck[1].ended(), 'whole');
      assert.equal((await b.send('GET', `/v1/inboxes/${small.id}/messages`, { key: small.key, from: '192.0.2.5' })).status, 200);
      for (const s of stuck) s.end();
      await until(() => b.relay.stats().held === 0, 'everything is given back');
    } finally {
      for (const s of stuck) s.end();
      await b.close();
    }
  });

  it('gives back what it held for answers that stand behind another one on a connection that is lost', async () => {
    const b = await Bench.open();
    try {
      const { id, key } = await b.inbox();
      for (let i = 0; i < 5; i++) await b.client.deliver(id, envelope(LARGEST));
      const line = (path: string): string => `GET ${path} HTTP/1.1\r\nHost: r\r\nAuthorization: ${relayAuthHeader('GET', path, undefined, key.privateKey, b.clock)}\r\n\r\n`;
      const socket = connect(b.port, '127.0.0.1');
      socket.on('error', () => undefined);
      socket.write(line(`/v1/inboxes/${id}/listen`) + line(`/v1/inboxes/${id}/messages`).repeat(4));
      await until(() => b.relay.stats().held > 1_500_000, 'the answers wait behind the stream');
      socket.destroy();
      await until(() => b.relay.stats().held === 0, 'nothing is held for a connection that is gone');
      // The same with a request Node drops the connection for, sent along or a little later: then the answers that wait never end.
      const drop = 'CONNECT x:1 HTTP/1.1\r\nHost: x\r\n\r\n';
      for (const later of [false, true]) {
        b.clock += 1000;
        const gone = connect(b.port, '127.0.0.1');
        gone.on('error', () => undefined).resume();
        const closed = once(gone, 'close');
        const fetches = line(`/v1/inboxes/${id}/messages`).repeat(3);
        gone.write(line(`/v1/inboxes/${id}/listen`) + fetches + (later ? '' : drop));
        if (later) {
          await until(() => b.relay.stats().held > 1_000_000, 'the answers wait behind the stream');
          gone.write(drop);
        }
        await closed;
        await until(() => b.relay.stats().held === 0, 'nothing is held for a connection the relay dropped itself');
      }
    } finally {
      await b.close();
    }
  });

  it('cuts off a client that takes longer than 30 seconds over an answer', async (t) => {
    const b = await Bench.open({ limits: { bytesPerFetch: 2e7 } });
    try {
      const { id, key } = await b.inbox();
      for (let i = 0; i < 100; i++) await b.client.deliver(id, envelope(LARGEST));
      const path = `/v1/inboxes/${id}/messages?limit=100`;
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        request({ port: b.port, host: '127.0.0.1', path, agent: false, headers: { Authorization: relayAuthHeader('GET', path, undefined, key.privateKey, b.clock) } }, resolve).on('error', reject).end();
      });
      t.mock.timers.tick(SEND_MAX_MS - 1);
      assert.ok(b.relay.stats().held > 8e6);
      t.mock.timers.tick(1);
      t.mock.timers.reset();
      await until(() => b.relay.stats().held === 0, 'its memory is given back');
      assert.equal(await new Promise((done) => { res.on('end', () => done('whole')).on('error', () => done('cut')).resume(); }), 'cut');
    } finally {
      t.mock.timers.reset();
      await b.close();
    }
  });
});

describe('requests that arrive slowly or not at all', () => {
  /** Sends the head of a delivery and part of its body, and waits. */
  const unfinished = (b: Bench, id: string, from: string, part = LARGEST - 1): { socket: Socket; answer: () => string } => {
    const socket = connect(b.port, '127.0.0.1');
    let text = '';
    socket.on('error', () => undefined).on('data', (c: Buffer) => { text += c.toString(); });
    socket.write(`POST /v1/inboxes/${id}/messages HTTP/1.1\r\nHost: r\r\nX-Forwarded-For: ${from}\r\nContent-Length: ${LARGEST}\r\n\r\n`);
    socket.write(envelope(part));
    return { socket, answer: () => text };
  };

  it('holds only so much of them, and lets the others deliver', async () => {
    const b = await Bench.open({ trustProxy: true, limits: { heldBytesPerAddress: 200_000, heldBytesTotal: 400_000 } });
    const open: Socket[] = [];
    try {
      const { id } = await b.inbox();
      const start = (from: string): ReturnType<typeof unfinished> => {
        const it = unfinished(b, id, from);
        open.push(it.socket);
        return it;
      };
      for (let i = 0; i < 3; i++) start('192.0.2.1');
      await until(() => b.relay.stats().held === 3 * LARGEST, 'three bodies are held');
      const fourth = start('192.0.2.1');
      await soon(50);
      assert.equal(b.relay.stats().held, 3 * LARGEST, 'no more than its share');
      for (let i = 0; i < 3; i++) start('192.0.2.2');
      await until(() => b.relay.stats().held === 6 * LARGEST, 'and three of another address');
      // Room for one more large body is made at the cost of the address that holds the most.
      assert.equal((await b.send('POST', `/v1/inboxes/${id}/messages`, { from: '192.0.2.3', body: envelope(LARGEST) })).status, 201);
      await until(() => open[0].destroyed, 'the oldest one is cut off');
      fourth.socket.write(envelope(1));
      await until(() => fourth.answer().startsWith('HTTP/1.1 429'), 'the one over the share is told so when it is complete');
      for (const s of open) s.destroy();
      await until(() => b.relay.stats().held === 0, 'everything is given back');
    } finally {
      for (const s of open) s.destroy();
      await b.close();
    }
  });

  it('keeps nothing of a delivery to an inbox that does not exist, and still answers a slow sender', async () => {
    const b = await Bench.open({ trustProxy: true });
    try {
      const { socket, answer } = unfinished(b, newInboxId(), '192.0.2.1');
      await soon(50);
      assert.equal(b.relay.stats().held, 0);
      assert.equal(answer(), '', 'an answer now could be lost: the client is still sending');
      socket.write(envelope(1));
      await until(() => answer().startsWith('HTTP/1.1 404'), 'the answer comes when the request is complete');
      socket.destroy();
    } finally {
      await b.close();
    }
  });

  it('answers a body that is too long, with or without its length given', async () => {
    const b = await Bench.open();
    try {
      const { id } = await b.inbox();
      assert.equal((await b.send('POST', `/v1/inboxes/${id}/messages`, { body: envelope(LARGEST + 1) })).status, 400);
      const status = await new Promise<number>((resolve, reject) => {
        const req = request({ port: b.port, host: '127.0.0.1', method: 'POST', path: `/v1/inboxes/${id}/messages`, agent: false }, (res) => resolve(res.resume().statusCode!));
        req.on('error', reject);
        req.write(envelope(LARGEST));
        req.end(envelope(1000));
      });
      assert.equal(status, 400);
      assert.equal(b.relay.stats().held, 0);
    } finally {
      await b.close();
    }
  });

  it('keeps nothing of a body that never ends, also after it was refused', async () => {
    const b = await Bench.open({ trustProxy: true, limits: { requestsPerMinute: 1 } });
    const open: Socket[] = [];
    try {
      const chunk = `10000\r\n${'x'.repeat(0x10000)}\r\n`;
      const answers: string[] = [];
      for (let i = 0; i < 40; i++) {
        const socket = connect(b.port, '127.0.0.1');
        open.push(socket);
        socket.on('error', () => undefined).once('data', (c: Buffer) => answers.push(c.toString().slice(9, 12)));
        // The first of each pair is refused for its length, the second for coming too often.
        socket.write(`PUT /v1/drops/${DROP_ID} HTTP/1.1\r\nHost: r\r\nX-Forwarded-For: 192.0.2.${i >> 1}\r\nTransfer-Encoding: chunked\r\n\r\n${chunk.repeat(4)}`);
      }
      await until(() => answers.length === 40, 'every one is answered, although its body has no end');
      await soon(100);
      assert.deepEqual([answers.filter((a) => a === '413').length, answers.filter((a) => a === '429').length], [20, 20]);
      // One that comes too often is told so at once, and need not send its body first.
      const silent = connect(b.port, '127.0.0.1');
      open.push(silent);
      silent.write(`PUT /v1/drops/${DROP_ID} HTTP/1.1\r\nHost: r\r\nX-Forwarded-For: 192.0.2.0\r\nContent-Length: 100\r\n\r\n`);
      assert.match(String((await once(silent, 'data'))[0]), /^HTTP\/1\.1 429/);
      const sockets = await new Promise<number>((done) => { (b.relay['server'] as Server).getConnections((_, n) => done(n)); });
      assert.equal(sockets, 41);
      const waiting = b.requests.reduce((sum, req) => sum + req.readableLength, 0);
      assert.equal(waiting, 0, 'what arrives after the answer is thrown away');
    } finally {
      for (const s of open) s.destroy();
      await b.close();
    }
  });

  it('keeps an inbox id and an address, and not the requests they came in', async () => {
    const long = `${'x'.repeat(5000)}203.0.113.100`;
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const heap = (): number => { gc(); return process.memoryUsage().heapUsed; };
    const kept = (piece: (text: string) => string): number => {
      const before = heap();
      const pieces = Array.from({ length: 2000 }, (_, i) => piece(`${i}${long}`));
      const grown = heap() - before;
      assert.equal(pieces.length, 2000);
      return grown;
    };
    assert.ok(kept((text) => text.slice(-13)) > 8e6, 'a plain piece keeps the whole text');
    assert.ok(kept((text) => own(text.slice(-13))) < 1e6);
    assert.ok(kept((text) => addressKey(text.slice(-13))!) < 1e6);
  });

  it('gives a request 30 seconds and its head 10, and looks every 5', async () => {
    const b = await Bench.open();
    try {
      const server = b.relay['server'] as Server & { connectionsCheckingInterval?: number };
      assert.deepEqual([server.requestTimeout, server.headersTimeout], [30_000, 10_000]);
    } finally {
      await b.close();
    }
  });
});

describe('HeldMemory', () => {
  it('takes from the address that holds the most, and refuses one that would hold the most itself', () => {
    const cut: string[] = [];
    const m = new HeldMemory(100, 150);
    const take = (address: string, bytes: number, name: string): ReturnType<HeldMemory['take']> => m.take(address, bytes, () => cut.push(name));
    assert.ok(take('a', 60, 'a1') && take('a', 30, 'a2'));
    assert.equal(take('a', 11, 'a3'), undefined, 'the share of one address');
    assert.ok(take('b', 60, 'b1'));
    assert.equal(m.held, 150);
    assert.equal(take('c', 90, 'c1'), undefined);
    assert.deepEqual(cut, []);
    const c = take('c', 40, 'c2');
    assert.ok(c);
    assert.deepEqual([cut, m.held], [['a1'], 130]);
    assert.equal(c.grow(20), true);
    assert.equal(c.grow(20), false, 'it would hold more than anybody else');
    assert.equal(m.held, 150);
    c.release();
    c.release();
    assert.equal(c.grow(1), false);
    assert.equal(m.held, 90);

    // Nobody is cut off for a request that is refused after all.
    const n = new HeldMemory(100, 150);
    const lost: string[] = [];
    for (const [address, bytes] of [['a', 5], ['a', 56], ['b', 60], ['c', 29]] as const) assert.ok(n.take(address, bytes, () => lost.push(address)));
    assert.equal(n.take('d', 60, () => undefined), undefined, 'only the 5 of the first could be taken, and that is not enough');
    assert.deepEqual([lost, n.held], [[], 150]);
    assert.ok(n.take('d', 5, () => undefined));
    assert.deepEqual([lost, n.held], [['a'], 150]);
  });
});

describe('R5: totals', () => {
  it('limits the number of inboxes and of drops, and makes room again', async () => {
    const b = await Bench.open({ limits: { totalInboxes: 2, totalDrops: 2 } });
    try {
      const first = await b.inbox();
      await b.inbox();
      const full = (err: unknown): boolean => err instanceof RelayError && err.status === 507;
      await assert.rejects(b.inbox(), full);
      await b.client.createInbox(first.id, first.key); // one that is there is not a new one
      await b.client.deleteInbox(first.id, first.key.privateKey);
      await b.inbox();

      const lookup = (): string => newInboxId().slice(4);
      const taken = lookup();
      await b.client.putDrop(taken, envelope(100));
      await b.client.putDrop(lookup(), envelope(100));
      await assert.rejects(b.client.putDrop(lookup(), envelope(100)), full);
      await b.client.getDrop(taken);
      await b.client.putDrop(lookup(), envelope(100));
      b.clock += DROP_LIFETIME_MS;
      assert.equal((await b.relay.sweep()).drops, 2);
      await b.client.putDrop(lookup(), envelope(100));
    } finally {
      await b.close();
    }
  });
});

describe('R6: the counters and the client address', () => {
  it('drops the oldest entry of a full table and refuses nobody', () => {
    const table = new RateTable(1000, 3);
    for (const key of ['a', 'b', 'c']) assert.equal(table.hit(key, 1, 0), 0);
    assert.equal(table.hit('a', 1, 10), 1);
    assert.equal(table.hit('d', 1, 10), 0, 'a new client is let in');
    assert.equal(table.size, 3);
    assert.equal(table.hit('b', 1, 10), 1, 'only the oldest was dropped');
    assert.equal(table.hit('a', 1, 10), 0);
  });

  it('forgets windows that have ended, whatever order they were used in', () => {
    const table = new RateTable(1000);
    table.add('a', 0);
    table.add('b', 500);
    table.add('a', 1000); // a new window for a, now behind b
    table.tidy(1400);
    assert.equal(table.size, 2);
    table.tidy(1500);
    assert.equal(table.size, 1);
    assert.equal(table.hit('a', 1, 1500), 1);
    // A clock that is set back does not lock anyone out.
    assert.equal(table.hit('a', 1, 10), 0);
  });

  it('answers a crowd of new clients as fast as the first', () => {
    const table = new RateTable(HOUR);
    for (let i = 0; i < RateTable.MAX_KEYS; i++) table.add(`x${i}`, i);
    const started = performance.now();
    for (let i = 0; i < 10_000; i++) assert.equal(table.hit(`y${i}`, 1, RateTable.MAX_KEYS), 0);
    assert.ok(performance.now() - started < 1000);
    assert.equal(table.size, RateTable.MAX_KEYS);
  });

  it('reads addresses in every spelling, and nothing else', () => {
    assert.equal(addressKey('203.0.113.7'), '203.0.113.7');
    for (const same of ['::ffff:203.0.113.7', '::FFFF:cb00:7107', '0:0:0:0:0:ffff:cb00:7107']) assert.equal(addressKey(same), '203.0.113.7', same);
    assert.equal(addressKey('2001:DB8:0:1::5'), addressKey('2001:db8:0:1:ffff::'));
    assert.equal(addressKey('2001:db8::1'), '2001:db8:0:0::/64');
    assert.equal(addressKey('64:ff9b::192.0.2.1'), '64:ff9b:0:0::/64');
    assert.equal(addressKey('fe80::1%en0'), 'fe80:0:0:0::/64');
    for (const not of ['', 'unknown', '203.0.113.7:51000', '[2001:db8::1]', '[2001:db8::1]:443', '203.0.113', '1.2.3.4, 5.6.7.8', 'relay.example', '-']) assert.equal(addressKey(not), undefined, not);
  });

  it('takes the last forwarded address, refuses one that is none, and lets the proxy itself ask', async () => {
    const b = await Bench.open({ trustProxy: true, limits: { requestsPerMinute: 2 } });
    try {
      const code = async (from?: string): Promise<number> => (await b.send('GET', '/', { from })).status;
      assert.deepEqual([await code('192.0.2.1'), await code('198.51.100.9, 192.0.2.1'), await code('192.0.2.1')], [200, 200, 429]);
      assert.equal(await code('192.0.2.1, 192.0.2.2'), 200);
      assert.equal(await code('192.0.2.3:51000'), 400);
      assert.equal(await code('192.0.2.3, nonsense'), 400);
      assert.equal(await code(''), 400);
      // Without the header it is the proxy that asks whether the relay is up, as often as it likes, and nothing else.
      for (let i = 0; i < 5; i++) assert.equal(await code(), 200);
      for (const [method, path] of [['PUT', `/v1/drops/${DROP_ID}`], ['GET', `/v1/drops/${DROP_ID}`], ['GET', '/?x']]) assert.equal((await b.send(method, path)).status, 400);
      assert.equal(b.relay.stats().drops, 0);
    } finally {
      await b.close();
    }
  });
});

/** A response that takes what it is given, or keeps it when nobody reads. */
class FakeResponse extends EventEmitter {
  written = '';
  writableLength = 0;
  ended = false;
  destroyed = false;
  reading = true;
  write(text: string, done?: () => void): boolean {
    assert.ok(!this.ended && !this.destroyed, 'nothing is written after the end');
    this.written += text;
    if (this.reading) done?.();
    else this.writableLength += text.length;
    return this.reading;
  }
  end(): void { this.ended = true; }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }
}

describe('one sender and the others', () => {
  it('lets one address make 120 deliveries a minute into an inbox, and others beside it', async () => {
    const b = await Bench.open({ trustProxy: true });
    const agent = new Agent({ keepAlive: true, maxSockets: 20 });
    try {
      const { id } = await b.inbox();
      const deliver = async (from: string): Promise<number> => (await b.send('POST', `/v1/inboxes/${id}/messages`, { from, body: envelope(), agent })).status;
      const codes = await Promise.all(Array.from({ length: 125 }, () => deliver('192.0.2.1')));
      assert.deepEqual([codes.filter((c) => c === 201).length, codes.filter((c) => c === 429).length], [120, 5]);
      assert.equal(await deliver('192.0.2.2'), 201);
      const more = await Promise.all(['2', '3', '4', '5', '6'].flatMap((n) => Array.from({ length: 100 }, () => deliver(`192.0.2.${n}`))));
      assert.equal(more.filter((c) => c === 201).length, 600 - 121, 'all together 600');
    } finally {
      agent.destroy();
      await b.close();
    }
  });

  it('limits what one address may deliver in an hour in bytes', async () => {
    const b = await Bench.open({ trustProxy: true, limits: { bytesPerAddressPerHour: 3 * LARGEST } });
    try {
      const { id } = await b.inbox();
      const deliver = async (from: string): Promise<Reply> => b.send('POST', `/v1/inboxes/${id}/messages`, { from, body: envelope(LARGEST) });
      for (let i = 0; i < 3; i++) assert.equal((await deliver('192.0.2.1')).status, 201);
      const refused = await deliver('192.0.2.1');
      assert.deepEqual([refused.status, refused.headers['retry-after']], [429, '3600']);
      assert.equal((await deliver('192.0.2.2')).status, 201);
      b.clock += HOUR;
      assert.equal((await deliver('192.0.2.1')).status, 201);
    } finally {
      await b.close();
    }
  });
});

describe('a disk that is full or damaged', () => {
  it('still hands out messages when nothing can be written, and says that it is ill when nothing can be read', async () => {
    const b = await Bench.open();
    try {
      const { id, key } = await b.inbox();
      await b.client.deliver(id, envelope());
      b.clock += 2 * HOUR; // the time of the last fetch is due to be written
      const store = b.relay['store'];
      const full = (): never => { throw Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 }); };
      store.touch = full;
      assert.equal((await b.client.fetchMessages(id, key.privateKey)).messages.length, 1);
      const stream = await b.stream({ id, key });
      assert.equal(stream.status, 200);
      stream.close();
      assert.deepEqual(b.problems, ['noting the time of a fetch failed (ERR_SQLITE_ERROR 13)']);
      assert.equal((await b.send('GET', '/')).status, 200);
      store.probe = full;
      assert.equal((await b.send('GET', '/')).status, 500);
    } finally {
      await b.close();
    }
  });
});

describe('R7: streams', () => {
  const make = (perInbox = 4, total = 100) => {
    const streams = new Streams({ listenersPerInbox: perInbox, listenersTotal: total });
    const open = (inbox: string, address: string, now = 0): FakeResponse | undefined => {
      if (!streams.makeRoom(inbox, address)) return undefined;
      const res = new FakeResponse();
      streams.add(inbox, address, res as unknown as ServerResponse, now, false);
      return res;
    };
    return { streams, open };
  };

  it('ends a stream after 24 hours, forgets it at once, and writes nothing to it again', async () => {
    const { streams, open } = make();
    const res = open('a', '192.0.2.1')!;
    await streams.beat(LISTEN_MAX_MS - 1);
    assert.equal(res.written, ': ok\n\n: hb\n\n');
    await streams.beat(LISTEN_MAX_MS);
    assert.ok(res.ended);
    assert.equal(streams.count, 0);
    // The client has not read the end yet, so the connection is still there.
    streams.notify('a');
    await streams.beat(LISTEN_MAX_MS + 25_000);
    res.destroy();
    assert.equal(streams.count, 0);
  });

  it('cuts off a stream that nobody reads or that fails, and no other', async () => {
    const { streams, open } = make();
    const [good, stuck, broken] = [open('a', '192.0.2.1')!, open('a', '192.0.2.2')!, open('b', '192.0.2.3')!];
    stuck.reading = false;
    for (let i = 0; i < 1000; i++) streams.notify('a');
    assert.equal(stuck.written, ': ok\n\nevent: new\ndata:\n\n', 'one unsent "new" is enough');
    broken.emit('error', new Error('write after end'));
    assert.ok(broken.destroyed);
    await streams.beat(25_000);
    assert.ok(stuck.destroyed);
    assert.equal(streams.count, 1);
    assert.equal(good.written.split('event: new').length - 1, 1000);
    assert.ok(good.written.endsWith(': hb\n\n'));
  });

  it('at the total, takes from the address that holds the most and from nobody who holds less than the newcomer would', () => {
    const { streams, open } = make(4, 6);
    const greedy = [0, 1, 2, 3].map((i) => open(`g${i}`, '192.0.2.66')!);
    const honest = [open('h0', '192.0.2.1')!, open('h1', '192.0.2.2')!];
    const next = open('h2', '192.0.2.3')!;
    assert.deepEqual(greedy.map((r) => r.ended), [true, false, false, false], 'the oldest of the greedy address');
    assert.equal(open('g5', '192.0.2.66'), undefined, 'the greedy address itself gets no more');
    assert.ok(open('h3', '192.0.2.4'));
    assert.ok(open('h4', '192.0.2.5'));
    assert.deepEqual(greedy.map((r) => r.ended), [true, true, true, false]);
    assert.equal(open('h5', '192.0.2.6'), undefined, 'everybody holds one: nobody is pushed out');
    assert.ok([...honest, next].every((r) => !r.ended));
    assert.equal(streams.count, 6);
  });

  it('closes the connection with its stream, for a client that would keep it', async () => {
    const b = await Bench.open({ idleTimeoutMs: 60_000 });
    try {
      const { id, key } = await b.inbox();
      const path = `/v1/inboxes/${id}/listen`;
      const socket = connect({ port: b.port, host: '127.0.0.1' });
      let text = '';
      let ended = false;
      socket.on('data', (c: Buffer) => { text += c.toString(); }).on('end', () => { ended = true; });
      socket.write(`GET ${path} HTTP/1.1\r\nHost: relay\r\nAuthorization: ${relayAuthHeader('GET', path, undefined, key.privateKey, b.clock)}\r\n\r\n`);
      await until(() => text.includes(': ok'), 'the stream opens');
      await b.client.deleteInbox(id, key.privateKey);
      await until(() => ended, 'the connection ends');
      socket.destroy();
    } finally {
      await b.close();
    }
  });

  it('tells the operator which addresses hold the most, and not for which inboxes', async () => {
    const b = await Bench.open({ trustProxy: true });
    const open: { close: () => void }[] = [];
    try {
      for (const from of ['192.0.2.1', '192.0.2.2', '192.0.2.2']) open.push(await b.stream(await b.inbox(), from));
      assert.deepEqual(b.relay.listStreamHolders(), [{ address: '192.0.2.2', streams: 2 }, { address: '192.0.2.1', streams: 1 }]);
      assert.equal(b.relay.listStreamHolders(1).length, 1);
    } finally {
      for (const s of open) s.close();
      await b.close();
    }
  });

  it('goes on after a client vanished in the middle of everything', async () => {
    const b = await Bench.open();
    try {
      const inbox = await b.inbox();
      const streams = [await b.stream(inbox), await b.stream(inbox)];
      streams[0].close();
      await b.client.deliver(inbox.id, envelope());
      await until(() => streams[1].text().includes('new'), 'the other stream still works');
      assert.equal(b.relay.stats().listeners, 1);
      await b.client.deleteInbox(inbox.id, inbox.key.privateKey);
      await until(() => !streams[1].open(), 'deleting an inbox ends its streams');
      assert.deepEqual(b.problems, []);
    } finally {
      await b.close();
    }
  });
});

describe('R9: a signed request that does harm when repeated is taken once', () => {
  let b: Bench;
  before(async () => { b = await Bench.open(); });
  after(() => b.close());

  it('opens one stream per signature, so a copy cannot push the owner out', async () => {
    const inbox = await b.inbox();
    const path = `/v1/inboxes/${inbox.id}/listen`;
    const auth = relayAuthHeader('GET', path, undefined, inbox.key.privateKey, b.clock + 1000);
    const own = await b.stream(inbox, undefined, auth);
    assert.equal(own.status, 200);
    // The same signature with its time or its text spelled another way is the same request.
    const spellings = [auth, auth.replace('ts=', 'ts=00'), auth.replace(/.$/, (c) => String.fromCharCode(c.charCodeAt(0) + 1))];
    for (const copy of spellings) {
      for (let i = 0; i < 3; i++) assert.equal((await b.send('GET', path, { auth: copy })).status, 401, copy);
      b.clock += 250_000 / spellings.length;
    }
    assert.ok(own.open());
    assert.equal(b.relay.stats().listeners, 1);
    b.clock += 60_000;
    const again = await b.stream(inbox);
    assert.equal(again.status, 200, 'a fresh signature opens one');
    own.close();
    again.close();
  });

  it('remembers only short requests: a stream and a deletion take no parameters', async () => {
    const b = await Bench.open();
    try {
      const { id, key } = await b.inbox();
      for (const [method, path] of [['GET', `/v1/inboxes/${id}/listen?x=${'y'.repeat(4000)}`], ['GET', `/v1/inboxes/${id}/listen?`], ['DELETE', `/v1/inboxes/${id}?x`]]) {
        assert.equal((await b.send(method, path, { key })).status, 400, path.slice(0, 60));
      }
      assert.equal(b.relay.stats().inboxes, 1);
      assert.equal((await b.send('GET', '/', { auth: 'x'.repeat(9000) })).status, 431, 'a head of more than 8 KB');
    } finally {
      await b.close();
    }
  });

  it('refuses a copy for as long as the relay accepts its time, and takes a request that was refused for want of room again', async () => {
    const b = await Bench.open({ limits: { listenersTotal: 0 } });
    try {
      const inbox = await b.inbox();
      const path = `/v1/inboxes/${inbox.id}/listen`;
      // A client whose clock is five minutes fast: its request can be used for ten.
      const auth = relayAuthHeader('GET', path, undefined, inbox.key.privateKey, b.clock + 1000 + 300_000);
      assert.equal((await b.stream(inbox, undefined, auth)).status, 503);
      b.relay.limits.listenersTotal = 10;
      (b.relay['streams'] as unknown as { total: number }).total = 10;
      b.clock -= 1000;
      assert.equal((await b.stream(inbox, undefined, auth)).status, 200, 'it had no effect before');
      b.clock += 600_000 - 1000;
      everyMinute(b.relay);
      assert.equal((await b.stream(inbox, undefined, auth)).status, 401);
      everyMinute(b.relay);
      assert.deepEqual(b.relay.counts().minute.refused, { repeated: 1 });
    } finally {
      await b.close();
    }
  });

  it('does not repeat a deletion after the inbox was created again', async () => {
    const inbox = await b.inbox();
    const path = `/v1/inboxes/${inbox.id}`;
    const del = relayAuthHeader('DELETE', path, undefined, inbox.key.privateKey, b.clock);
    assert.equal((await b.send('DELETE', path, { auth: del })).status, 204);
    assert.equal((await b.send('DELETE', path, { auth: del })).status, 404);
    // Within the same second: a client that lost its inbox may be that quick.
    await b.client.createInbox(inbox.id, inbox.key);
    assert.equal((await b.send('DELETE', path, { auth: del })).status, 401);
    await b.client.deliver(inbox.id, envelope());
  });

  it('lets a client fetch and acknowledge twice in one second', async () => {
    const { id, key } = await b.inbox();
    const msg = await b.client.deliver(id, envelope());
    for (let i = 0; i < 3; i++) assert.equal((await b.client.fetchMessages(id, key.privateKey)).messages.length, 1);
    for (let i = 0; i < 3; i++) await b.client.ack(id, key.privateKey, [msg]);
  });

  it('remembers a request for as long as its signature can be used', () => {
    const used = new UsedRequests(601_000);
    used.add('a', 0);
    used.tidy(600_999);
    assert.ok(used.has('a'));
    used.tidy(601_000);
    assert.ok(!used.has('a'));
  });
});

describe('R8: counts and the operator', () => {
  it('counts without an id or an address, kind by kind', async () => {
    const b = await Bench.open({ trustProxy: true, limits: { deliveriesPerInboxPerMinute: 2 } });
    try {
      const inbox = await b.inbox();
      for (let i = 0; i < 2; i++) await b.client.deliver(inbox.id, envelope());
      await assert.rejects(b.client.deliver(inbox.id, envelope()));
      await b.client.fetchMessages(inbox.id, inbox.key.privateKey);
      await b.send('GET', `/v1/inboxes/${inbox.id}/messages`, { from: '192.0.2.1' });
      await b.send('GET', '/nothing', { from: '192.0.2.1' });
      await b.send('GET', '/', { from: 'x' });
      const before = b.relay.counts();
      assert.equal(before.minute.requests, 0, 'the minute is not over');
      (b.relay as unknown as { everyMinute(): void }).everyMinute();
      const counts = b.relay.counts();
      assert.deepEqual({ ...counts, minute: { ...counts.minute, fetched_bytes: 0 } }, {
        at: new Date(b.clock).toISOString(), inboxes: 1, messages: 2, bytes: 2144, drops: 0, streams: 0, inbox_list_at: null,
        minute: {
          requests: 8, deliveries: 2, delivered_bytes: 2144, fetches: 1, fetched_bytes: 0, failed: 0,
          refused: { 'rate_limited.deliveries': 1, unauthorized: 1, not_found: 1, no_address: 1 },
        },
      });
      assert.ok(counts.minute.fetched_bytes > 2 * 1430 && counts.minute.fetched_bytes < 2 * 1600);
      const text = JSON.stringify(counts);
      assert.ok(!text.includes('ibx_') && !text.includes('192.0.2.1'));
    } finally {
      await b.close();
    }
  });

  it('lists inboxes by what they hold and by their last fetch, and removes chosen ones', async () => {
    const b = await Bench.open();
    const socket = join(b.dir, 'admin.sock');
    const admin = await openAdminSocket(b.relay, socket);
    try {
      assert.equal(statSync(socket).mode & 0o777, 0o600);
      const old = await b.inbox();
      await b.client.deliver(old.id, envelope(LARGEST));
      b.clock += 3 * DAY;
      const [busy, small] = [await b.inbox(), await b.inbox()];
      for (let i = 0; i < 2; i++) await b.client.deliver(busy.id, envelope(LARGEST));
      const list = async (args: Record<string, unknown>): Promise<string[]> => (await askRelay(socket, 'inboxes', args) as { inboxes: { id: string }[] }).inboxes.map((i) => i.id);
      assert.deepEqual(await list({}), [busy.id, old.id, small.id]);
      assert.deepEqual(await list({ limit: 1 }), [busy.id]);
      assert.equal((await list({ by: 'last-fetch' }))[0], old.id);
      assert.deepEqual(await list({ minBytes: 1, idleMs: DAY }), [old.id]);

      const stream = await b.stream(old);
      assert.deepEqual(await askRelay(socket, 'remove', { ids: [old.id, newInboxId()] }), { removed: 1, unknown: 1 });
      await until(() => !stream.open(), 'its stream ends');
      assert.equal((await askRelay(socket, 'counts') as { inboxes: number }).inboxes, 2);
      assert.equal(b.relay.stats().bytes, 2 * LARGEST);
      await assert.rejects(askRelay(socket, 'write-list'), /without a file/);
      await assert.rejects(askRelay(socket, 'nonsense'), /no command/);
      await assert.rejects(askRelay(socket, 'remove', { ids: 'all' }), /list of inbox ids/);
      // A second relay does not take over the socket of a running one, nor anything that is not a socket.
      await assert.rejects(openAdminSocket(b.relay, socket), /Another program/);
      writeFileSync(join(b.dir, 'file'), 'mine');
      await assert.rejects(openAdminSocket(b.relay, join(b.dir, 'file')), /not a socket/);
    } finally {
      await admin.close();
      await b.close();
    }
  });
});

describe('R10: the inbox list and an empty data file', () => {
  it('writes the list, registers its inboxes again after a loss, and gives an id back to its key', async () => {
    const b = await Bench.open({ inboxListPath: join(tmpdir(), `pai-list-${process.pid}.txt`) });
    const list = join(tmpdir(), `pai-list-${process.pid}.txt`);
    try {
      const inboxes = [await b.inbox(), await b.inbox(), await b.inbox()];
      await b.client.deliver(inboxes[0].id, envelope());
      assert.equal(await b.relay.writeInboxList(), 3);
      assert.equal(b.relay.counts().inbox_list_at, new Date(b.clock).toISOString());
      assert.equal(statSync(list).mode & 0o777, 0o600);
      const text = readFileSync(list, 'utf8');
      assert.equal(text.split('\n').length, 6);
      assert.ok(!existsSync(`${list}.partial`));
      await b.relay.close();

      // The data is lost, and somebody who knew an id was there first.
      for (const end of ['', '-wal', '-shm']) rmSync(b.db + end, { force: true });
      await b.start();
      const thief = newSigningKeyPair();
      await b.client.createInbox(inboxes[1].id, thief);
      await b.client.deliver(inboxes[1].id, envelope());
      const later = await b.inbox();
      await b.relay.close();

      const store = new RelayStore(b.db);
      const damaged = join(b.dir, 'damaged.txt');
      for (const broken of [text.split('\n').slice(0, -2).join('\n'), text.slice(0, -10), text.replace(/\nibx_[^\n]*/, ''), text.replace('ibx_', 'ibx-'), '', 'hello\n']) {
        writeFileSync(damaged, broken);
        assert.throws(() => readInboxList(damaged), /not a complete list/);
      }
      assert.equal(store.totals.inboxes, 2);
      assert.deepEqual(store.restoreInboxes(readInboxList(list), b.clock), { created: 2, corrected: 1, unchanged: 0 });
      assert.deepEqual(store.restoreInboxes(readInboxList(list), b.clock), { created: 0, corrected: 0, unchanged: 3 });
      store.close();

      await b.start();
      assert.equal(b.relay.stats().inboxes, 4);
      assert.equal((await b.client.fetchMessages(inboxes[1].id, inboxes[1].key.privateKey)).messages.length, 1, 'what was sent to the inbox meanwhile is its owner\'s');
      await assert.rejects(b.client.fetchMessages(inboxes[1].id, thief.privateKey));
      await b.client.createInbox(inboxes[0].id, inboxes[0].key);
      await b.client.fetchMessages(later.id, later.key.privateKey);
    } finally {
      rmSync(list, { force: true });
      await b.close();
    }
  });

  it('keeps a list with many more inboxes than the relay has: it is needed to restore them', async () => {
    const b = await Bench.open();
    const list = join(b.dir, 'list.txt');
    const kept = (): string[] => readdirSync(b.dir).filter((name) => name.startsWith('list.txt.kept-')).sort();
    try {
      const key = 'A'.repeat(43);
      const full = `pai-relay-inboxes 1 2026-11-30T00:00:00.000Z\n${Array.from({ length: 5 }, () => `${newInboxId()} ${key}\n`).join('')}end 5\n`;
      writeFileSync(list, full);
      // The relay lost its data and was started again on an empty file. One owner has come back already.
      await b.inbox();
      await b.relay.close();
      await b.start({ inboxListPath: list });
      await until(() => b.relay.counts().inbox_list_at !== null, 'the list is written');
      assert.deepEqual(kept(), ['list.txt.kept-20261201T000030Z']);
      assert.equal(readFileSync(join(b.dir, kept()[0]), 'utf8'), full);
      assert.equal(readInboxList(list).length, 1);
      assert.match(b.problems[0], /more than twice as many inboxes as this relay holds; it was kept as/);
      await b.inbox();
      await b.relay.writeInboxList();
      assert.equal(kept().length, 1);
      assert.equal(readInboxList(list).length, 2);
    } finally {
      await b.close();
    }
  });

  it('keeps other programs off its data file, and does not wait for the disk at every write', async () => {
    const b = await Bench.open();
    try {
      assert.deepEqual({ ...b.relay['store']['db'].prepare('PRAGMA synchronous').get() }, { synchronous: 1 });
      assert.ok(hasStore(b.db));
      assert.throws(() => new RelayStore(b.db), /Another program/);
      const other = join(b.dir, 'later.db');
      const later = new DatabaseSync(other);
      later.exec('PRAGMA user_version = 3');
      later.close();
      assert.throws(() => new RelayStore(other), /another version of the relay/);
    } finally {
      await b.close();
    }
  });
});

describe('pai-relay, the program', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pai-rc-'));
  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20_000 });
  const running: ChildProcess[] = [];
  after(() => {
    for (const p of running) p.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });
  async function start(...args: string[]): Promise<{ port: number; stop: (signal?: NodeJS.Signals) => Promise<number | null> }> {
    const child = spawn(process.execPath, [CLI, '--port', '0', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    running.push(child);
    let text = '';
    child.stderr!.on('data', (c: Buffer) => { text += c.toString(); });
    for (let i = 0; i < 500 && !/listening on \S+:([0-9]+)/.test(text); i++) await soon(20);
    const port = Number(/listening on \S+:([0-9]+)/.exec(text)?.[1]);
    assert.ok(port > 0, text);
    return { port, stop: (signal = 'SIGTERM') => new Promise((resolve) => { child.once('exit', resolve); child.kill(signal); }) };
  }

  it('leaves nothing behind when a restore fails, and nothing of others is overwritten', async () => {
    const [data, list] = [join(dir, 'lost.db'), join(dir, 'cut.txt')];
    writeFileSync(list, `pai-relay-inboxes 1 2026-12-01T00:00:00.000Z\n${newInboxId()} ${'A'.repeat(43)}\n`);
    for (const args of [['--inbox-list', list], ['--inbox-list', join(dir, 'none.txt')], []]) {
      const failed = run('restore', '--data', data, ...args);
      assert.notEqual(failed.status, 0);
      assert.ok(!existsSync(data) && !existsSync(`${data}.restoring`));
      assert.match(run('--data', data, '--port', '0', '--trust-proxy').stderr, /holds no relay data/);
    }
    writeFileSync(list, 'pai-relay-inboxes 1 2026-12-01T00:00:00.000Z\nend 0\n');
    writeFileSync(`${data}-wal`, 'of a file that is gone');
    assert.match(run('restore', '--data', data, '--inbox-list', list).stderr, /lost\.db-wal is still there/);
    rmSync(`${data}-wal`);

    const other = join(dir, 'other.db');
    const db = new DatabaseSync(other);
    db.exec("CREATE TABLE theirs (x); INSERT INTO theirs VALUES ('kept')");
    db.close();
    const before = readFileSync(other);
    for (const args of [['init'], ['restore', '--inbox-list', list], ['--trust-proxy', '--port', '0']]) assert.match(run(...args, '--data', other).stderr, /data file of another program/);
    assert.deepEqual(readFileSync(other), before);

    assert.equal(run('restore', '--data', data, '--inbox-list', list).status, 0);
    assert.equal(statSync(data).mode & 0o777, 0o600);
    assert.ok(!existsSync(`${data}.restoring`));
  });

  it('goes on when nobody reads what it prints any more', async () => {
    const free = createServer();
    await new Promise<void>((resolve) => { free.listen(0, '127.0.0.1', resolve); });
    const { port } = free.address() as AddressInfo;
    await new Promise((resolve) => { free.close(resolve); });
    const child = spawn(process.execPath, [CLI, '--port', String(port), '--data', join(dir, 'pipe.db')], { stdio: ['ignore', 'pipe', 'pipe'] });
    running.push(child);
    child.stderr!.destroy(); // it says there that it is listening
    child.stdout!.destroy();
    let status = 0;
    for (let i = 0; i < 200 && status === 0; i++) {
      await soon(20);
      status = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.status, () => 0);
    }
    await soon(100);
    assert.deepEqual([status, child.exitCode, child.signalCode], [200, null, null]);
    child.kill('SIGTERM');
  });

  it('does not start empty when others can reach it, and starts as before on this computer alone', async () => {
    const data = join(dir, 'a.db');
    for (const args of [['--trust-proxy'], ['--host', '0.0.0.0'], ['--host', '::']]) {
      const refused = run('--data', data, '--port', '0', ...args);
      assert.equal(refused.status, 1, refused.stderr);
      assert.match(refused.stderr, /holds no relay data.*pai-relay init/s);
      assert.ok(!existsSync(data), 'and it leaves nothing behind that the next start would take for data');
    }
    assert.equal(run('init', '--data', data).status, 0);
    const again = run('init', '--data', data);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /already holds/);
    const relay = await start('--data', data, '--trust-proxy');
    assert.equal(await relay.stop(), 0);

    const local = await start('--data', join(dir, 'local.db'));
    assert.equal((await fetch(`http://127.0.0.1:${local.port}/`)).status, 200);
    assert.equal(await local.stop(), 0);
  });

  it('takes operator commands while it runs, and restores what it wrote', async () => {
    const [data, list, socket] = [join(dir, 'b.db'), join(dir, 'list.txt'), join(dir, 's')];
    const relay = await start('--data', data, '--inbox-list', list, '--admin', socket, '--max-gb', '1', '--idle-timeout', '75');
    const client = new RelayClient(RELAY_URL, { devMap: new Map([[RELAY_URL, `http://127.0.0.1:${relay.port}`]]) });
    const ids = [newInboxId(), newInboxId()];
    for (const id of ids) await client.createInbox(id, newSigningKeyPair());
    await client.deliver(ids[0], envelope());
    const admin = (...args: string[]) => run('admin', '--socket', socket, ...args);
    assert.equal(JSON.parse(admin('counts').stdout).inboxes, 2);
    const rows = admin('inboxes', '--by', 'size', '--min-bytes', '1').stdout.trim().split('\n');
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].split('\t').slice(0, 3), [ids[0], '1', '1072']);
    assert.equal(admin('write-list').stdout, '{"inboxes":2}\n');
    assert.equal(admin('streams').stdout, '');
    for (const file of [data, `${data}-wal`, list]) assert.equal(statSync(file).mode & 0o777, 0o600, file);
    writeFileSync(join(dir, 'ids'), `${rows[0]}\n`);
    assert.equal(admin('remove', '--from', join(dir, 'ids')).stdout, '{"removed":1,"unknown":0}\n');
    assert.equal(admin('remove').status, 2);
    assert.equal(admin('nonsense').status, 2);
    // With the relay running, nothing else opens its file.
    assert.match(run('restore', '--data', data, '--inbox-list', list).stderr, /Another program/);
    assert.equal(await relay.stop(), 0);
    assert.match(admin('counts').stderr, /No relay answers/);

    const restored = run('restore', '--data', join(dir, 'c.db'), '--inbox-list', list);
    assert.match(restored.stderr, /2 inboxes registered/);
    assert.equal(recount(join(dir, 'c.db')).inboxes, 2);
  });

  it('comes back after it was killed: with its data, and on the socket file that was left behind', async () => {
    const [data, socket] = [join(dir, 'k.db'), join(dir, 'k')];
    const args = ['--data', data, '--admin', socket];
    const first = await start(...args);
    const at = (port: number): RelayClient => new RelayClient(RELAY_URL, { devMap: new Map([[RELAY_URL, `http://127.0.0.1:${port}`]]) });
    const [id, key] = [newInboxId(), newSigningKeyPair()];
    await at(first.port).createInbox(id, key);
    await at(first.port).deliver(id, envelope());
    await first.stop('SIGKILL');
    assert.ok(existsSync(socket));
    const second = await start(...args);
    const { inboxes, messages, bytes } = await askRelay(socket, 'counts') as { inboxes: number; messages: number; bytes: number };
    assert.deepEqual([inboxes, messages, bytes], [1, 1, 1072]);
    assert.equal((await at(second.port).fetchMessages(id, key.privateKey)).messages.length, 1);
    assert.equal(await second.stop(), 0);
    assert.ok(!existsSync(socket));
  });

  it('says how it is used', () => {
    assert.match(run('--help').stdout, /pai-relay init/);
    for (const args of [[], ['--data', 'x', '--port', '99999'], ['--data', 'x', '--nonsense'], ['--data', 'x', '--idle-timeout', '0']]) assert.equal(run(...args).status, 2, args.join(' '));
  });
});
