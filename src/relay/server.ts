// A reference PAI relay (spec chapter 8, Relay profile in 12.1).
//
// It stores and forwards ciphertext and nothing else: no accounts, no user
// identifiers, no record of who talks to which inbox. It speaks plain HTTP and
// is meant to sit behind a TLS terminator; clients refuse a relay that is not
// reached over HTTPS.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fromB64u, randomBytes } from '../crypto.ts';
import { base32Encode } from '../wire/base32.ts';
import { ENVELOPE_SIZES, isEnvelopeSize } from '../wire/envelope.ts';
import { DROP_MAX_BYTES } from '../wire/pairing.ts';
import { checkRelayAuth, RELAY_AUTH_WINDOW_SECONDS } from '../wire/relay-auth.ts';
import { addressKey, HeldMemory, own, RateTable, Recent, type Share, UsedRequests } from './limits.ts';
import { type InboxRow, type InboxSummary, RelayStore, StoreError } from './store.ts';
import { Streams } from './streams.ts';

export { addressKey } from './limits.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface RelayLimits {
  /** Requests of any kind per client address per minute. */
  requestsPerMinute: number;
  /** Deliveries into one inbox per minute, from everybody together. One client address may use a fifth of it, and at least 120. */
  deliveriesPerInboxPerMinute: number;
  /** Drop lookups per client address per minute (spec 7.4: lookups MUST be rate-limited). */
  dropLookupsPerMinute: number;
  /** Drops stored per client address per hour. */
  dropsPerHour: number;
  /** Inboxes created per client address per hour. */
  inboxesPerHour: number;
  /** Messages one inbox may hold. Deliveries beyond it are refused until the owner fetches and acknowledges. */
  messagesPerInbox: number;
  /** Bytes of envelopes one inbox may hold. */
  bytesPerInbox: number;
  /** Bytes of envelopes one client address may deliver per hour. */
  bytesPerAddressPerHour: number;
  /**
   * Bytes of one answer to a fetch. Clients of version 0.1.0 ask for 20
   * messages and take a shorter answer for the end of the inbox, so 20 of the
   * largest have to fit: about 1.75 MB.
   */
  bytesPerFetch: number;
  /**
   * Bytes of messages fetched again, per inbox and per client address per hour.
   * The first time is free: what comes in is limited already, and an owner must
   * be able to empty an inbox that somebody is filling. The answer that crosses
   * the line is still given.
   */
  fetchedBytesPerInboxPerHour: number;
  fetchedBytesPerAddressPerHour: number;
  /** Bytes held in memory for requests that have not arrived in full and answers that have not been taken, per client address and in total. */
  heldBytesPerAddress: number;
  heldBytesTotal: number;
  /** Bytes of envelopes the whole relay may hold. The file on disk is about 1.4 times as large. */
  totalBytes: number;
  /** Inboxes and pairing drops the whole relay may hold. */
  totalInboxes: number;
  totalDrops: number;
  /** Open `listen` streams per inbox, and in total. */
  listenersPerInbox: number;
  listenersTotal: number;
}

export const DEFAULT_LIMITS: RelayLimits = {
  requestsPerMinute: 600,
  deliveriesPerInboxPerMinute: 600,
  dropLookupsPerMinute: 10,
  dropsPerHour: 30,
  inboxesPerHour: 60,
  messagesPerInbox: 5000,
  bytesPerInbox: 32 * 1024 * 1024,
  bytesPerAddressPerHour: 64 * 1024 * 1024,
  bytesPerFetch: 2_000_000,
  fetchedBytesPerInboxPerHour: 128 * 1024 * 1024,
  fetchedBytesPerAddressPerHour: 256 * 1024 * 1024,
  heldBytesPerAddress: 16 * 1024 * 1024,
  heldBytesTotal: 128 * 1024 * 1024,
  totalBytes: 16 * 1024 * 1024 * 1024,
  totalInboxes: 1_000_000,
  totalDrops: 100_000,
  listenersPerInbox: 4,
  listenersTotal: 20_000,
};

/** Retention (spec 8.2): messages 30 days, drops 10 minutes, inboxes nobody fetched from for 90 days. */
export const MESSAGE_RETENTION_MS = 30 * DAY;
export const DROP_LIFETIME_MS = 10 * MINUTE;
export const INBOX_IDLE_MS = 90 * DAY;
/** The time of an inbox's last fetch is written at most this often, so the recorded one can be this much too early. */
export const FETCH_TIME_PRECISION_MS = HOUR;

/** One step of deleting what has expired. Other requests are served between two steps. */
const EXPIRE_ROWS = 500;
const EXPIRE_BYTES = 4 * 1024 * 1024;
const EXPIRE_PAUSE_MS = 20;

/** How long a client may take over one answer to a fetch. The clients themselves give up after 20 seconds. */
export const SEND_MAX_MS = 30_000;

/** Deliveries a minute one client address may always make into one inbox. The protocol asks for as many (spec 8.2). */
const DELIVERIES_PER_SENDER = 120;

/** A clock that moves ahead by more than this is not believed at once, and nothing is deleted for the time below. */
const CLOCK_JUMP_MS = DAY;
const CLOCK_DOUBT_MS = HOUR;

/** The longest a signature can still be accepted after its first use: from the start of the window around the relay's clock to its end. */
const SIGNATURE_LIFE_MS = (2 * RELAY_AUTH_WINDOW_SECONDS + 1) * 1000;

/** What a message takes in an answer besides its envelope: its two ids, its time and the names around them. */
const ENTRY_BYTES = 160;

export interface Swept {
  messages: number;
  drops: number;
  inboxes: number;
}

export interface RelayOptions {
  /** The SQLite file, or ":memory:". */
  dbPath: string;
  now?: () => number;
  limits?: Partial<RelayLimits>;
  /**
   * Take the client address from the last entry of X-Forwarded-For. Turn this
   * on only when the relay is reachable solely through a proxy that sets it.
   */
  trustProxy?: boolean;
  /**
   * How long a connection may stay open with nothing on it (5 seconds by
   * default). Behind a proxy that keeps connections for reuse this has to be
   * longer than the proxy's own time, or the relay closes a connection just as
   * the proxy sends a request on it.
   */
  idleTimeoutMs?: number;
  /** Write the list of inboxes (ids and owner keys) to this file, at the start and once a day. */
  inboxListPath?: string;
  /** Called once a minute with the relay's counts. */
  onCounts?: (counts: RelayCounts) => void;
  /** Called with one line when something the relay does on its own failed. The line names no inbox and no client. */
  onProblem?: (text: string) => void;
}

/** What happened in one minute. Numbers only: no inbox and no client can be told from them. */
export interface MinuteCounts {
  requests: number;
  deliveries: number;
  delivered_bytes: number;
  fetches: number;
  fetched_bytes: number;
  /** Refused requests by kind, such as `unauthorized`, `inbox_full` or `rate_limited.requests`. */
  refused: Record<string, number>;
  /** Requests and jobs of the relay's own that failed for a reason inside the relay. */
  failed: number;
}

export interface RelayCounts {
  at: string;
  inboxes: number;
  messages: number;
  bytes: number;
  drops: number;
  streams: number;
  /** The last whole minute. */
  minute: MinuteCounts;
  /** When the list of inboxes was last written, or null. */
  inbox_list_at: string | null;
}

const emptyMinute = (): MinuteCounts => ({ requests: 0, deliveries: 0, delivered_bytes: 0, fetches: 0, fetched_bytes: 0, refused: {}, failed: 0 });

const INBOX_PATH = /^\/v1\/inboxes\/(ibx_[0-9A-HJKMNP-TV-Z]{26})(?:\/(messages|acks|listen))?$/;
const DROP_PATH = /^\/v1\/drops\/([0-9A-HJKMNP-TV-Z]{26})$/;
const MSG_ID_RE = /^rm_[0-9A-HJKMNP-TV-Z]{26}$/;

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfter?: number;
  /** What the refusal is counted as. */
  readonly kind: string;
  constructor(status: number, code: string, message: string, retryAfter?: number, kind = code) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.kind = kind;
  }
}

const noAddress = (): HttpError => new HttpError(400, 'bad_request', 'The client address could not be read.', undefined, 'no_address');

/** For a client that holds too much memory. */
const tooMuchHeld = (): HttpError => new HttpError(429, 'rate_limited', 'Too many requests are unfinished. Try again later.', 10, 'rate_limited.held_memory');

/** The part of an error that can be shown: its code. Its text could describe stored data. */
function codeOf(err: unknown): string {
  const e = err as { code?: unknown; errcode?: unknown };
  return [e?.code, e?.errcode].filter((v) => typeof v === 'string' || typeof v === 'number').join(' ') || 'no code';
}

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export class Relay {
  private readonly store: RelayStore;
  private readonly clock: () => number;
  readonly limits: RelayLimits;
  private readonly opts: RelayOptions;
  private readonly rates = {
    requests: new RateTable(MINUTE),
    deliveries_by_sender: new RateTable(MINUTE),
    deliveries: new RateTable(MINUTE),
    drop_lookups: new RateTable(MINUTE),
    drops: new RateTable(HOUR),
    inboxes: new RateTable(HOUR),
    delivered_bytes: new RateTable(HOUR),
    fetched_by_inbox: new RateTable(HOUR),
    fetched_by_address: new RateTable(HOUR),
  };
  private readonly used = new UsedRequests(SIGNATURE_LIFE_MS);
  /** The newest message each inbox was given, to tell a first fetch from another one. */
  private readonly given = new Recent<number>(RateTable.MAX_KEYS);
  private readonly held: HeldMemory;
  private readonly streams: Streams;
  private server: Server | undefined;
  private timers: NodeJS.Timeout[] = [];
  private closed = false;
  private sweeping: Promise<Swept> | undefined;
  private listing: Promise<number> | undefined;
  private listedMs: number | undefined;
  /** When (by the time the process has run) the clock was found to have jumped ahead. */
  private doubtedSince: number | undefined;
  private minute = emptyMinute();
  private lastMinute = emptyMinute();
  private readonly reported = new Set<string>();

  constructor(opts: RelayOptions) {
    this.opts = opts;
    this.clock = opts.now ?? Date.now;
    this.limits = { ...DEFAULT_LIMITS, ...opts.limits };
    this.store = new RelayStore(opts.dbPath);
    this.streams = new Streams(this.limits);
    this.held = new HeldMemory(this.limits.heldBytesPerAddress, this.limits.heldBytesTotal);
  }

  // ---- lifecycle -------------------------------------------------------------

  async listen(port: number, host = '127.0.0.1'): Promise<{ port: number; host: string }> {
    const server = createServer({
      // Bound how long a client may take to send a request, so idle sockets cannot pile up, and look for such clients often.
      headersTimeout: 10_000,
      requestTimeout: 30_000,
      connectionsCheckingInterval: 5_000,
      keepAliveTimeout: this.opts.idleTimeoutMs ?? 5_000,
      // An open stream keeps its request's head in memory.
      maxHeaderSize: 8 * 1024,
    }, (req, res) => void this.handle(req, res));
    server.maxHeadersCount = 50;
    // Each request waiting on a connection watches for its end.
    server.on('connection', (socket) => socket.setMaxListeners(0));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    // From here on an error (no file handles left, for one) costs a connection and not the process.
    server.on('error', (err) => this.failed('accepting a connection', err));
    this.timers.push(
      setInterval(() => this.everyMinute(), MINUTE),
      setInterval(() => void this.job('the comment line on streams', () => this.streams.beat(this.clock())), 25_000),
    );
    for (const t of this.timers) t.unref();
    // What expired while the relay was down goes first. It is never handed out in the meantime.
    void this.job('deleting what has expired', () => this.expire());
    if (this.opts.inboxListPath !== undefined) void this.job('writing the inbox list', () => this.writeInboxList());
    return { port: (server.address() as AddressInfo).port, host };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.streams.endAll();
    const server = this.server;
    this.server = undefined;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
    await Promise.allSettled([this.sweeping, this.listing]);
    this.store.close();
  }

  private everyMinute(): void {
    const now = this.clock();
    for (const table of Object.values(this.rates)) table.tidy(now);
    this.used.tidy(now);
    this.lastMinute = this.minute;
    this.minute = emptyMinute();
    this.reported.clear();
    void this.job('reporting the counts', async () => this.opts.onCounts?.(this.counts()));
    void this.job('emptying the write-ahead log', async () => this.store.checkpoint());
    void this.job('deleting what has expired', () => this.expire());
    // A list dated in the future was written while the clock was wrong.
    if (this.opts.inboxListPath !== undefined && (this.listedMs === undefined || now - this.listedMs >= DAY || now < this.listedMs)) {
      void this.job('writing the inbox list', () => this.writeInboxList());
    }
  }

  /** Runs something the relay does on its own. A failure is counted and reported; it does not end the process. */
  private async job(what: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.failed(what, err);
    }
  }

  private failed(what: string, err: unknown): void {
    this.report(`${what} failed (${err instanceof StoreError ? err.message : codeOf(err)})`);
  }

  private report(text: string): void {
    this.minute.failed++;
    // Once a minute each: a full disk would otherwise fill the log with one line for every request.
    if (this.reported.has(text)) return;
    this.reported.add(text);
    try { this.opts.onProblem?.(text); } catch { /* reporting must not fail either */ }
  }

  /** Deletes what has expired, at the start and every minute, unless the clock is in doubt. */
  private async expire(): Promise<void> {
    if (this.clockIsPlausible()) await this.sweep();
  }

  /**
   * Compares the clock with the last time the relay noted. A server that
   * starts with its clock months ahead would delete every message and inbox at
   * once, for good. So after a jump of more than a day nothing is deleted for
   * an hour, which is ample for the time service to put a wrong clock right.
   * After a real pause that long the hour does no harm.
   */
  private clockIsPlausible(): boolean {
    const now = this.clock();
    const last = this.store.lastSeen();
    if (last !== undefined && now - last > CLOCK_JUMP_MS) {
      this.doubtedSince ??= performance.now();
      if (performance.now() - this.doubtedSince < CLOCK_DOUBT_MS) {
        this.report(`the clock is ${Math.floor((now - last) / DAY)} days ahead of the last time noted: nothing that expired is deleted for an hour`);
        return false;
      }
    }
    this.doubtedSince = undefined;
    if (last === undefined || Math.abs(now - last) >= HOUR) this.store.see(now);
    return true;
  }

  /**
   * Applies the retention rules (spec 8.2). It works in short steps, so that a
   * month of messages expiring at once neither stops the relay nor needs the
   * space a second time.
   */
  sweep(): Promise<Swept> {
    this.sweeping ??= this.sweepOnce().finally(() => { this.sweeping = undefined; });
    return this.sweeping;
  }

  private async sweepOnce(): Promise<Swept> {
    const now = this.clock();
    const done: Swept = { messages: 0, drops: 0, inboxes: 0 };
    const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, EXPIRE_PAUSE_MS));
    for (let n; !this.closed && (n = this.store.expireMessages(now - MESSAGE_RETENTION_MS, EXPIRE_ROWS, EXPIRE_BYTES)) > 0; await pause()) done.messages += n;
    for (let n; !this.closed && (n = this.store.expireDrops(now, EXPIRE_ROWS)) > 0; await pause()) done.drops += n;
    // An hour is added because the recorded time of the last fetch may be that much too early.
    const unusedSince = now - INBOX_IDLE_MS - FETCH_TIME_PRECISION_MS;
    // One at a time, so that an owner who comes back in this very moment still finds the inbox.
    for (let id; !this.closed && (id = this.store.idleInbox(unusedSince)) !== undefined; await turn()) {
      this.remove(id);
      done.inboxes++;
    }
    return done;
  }

  // ---- for the operator (docs/RELAY.md) ---------------

  /** The relay's counts, kept as it works: asking for them reads no table. */
  counts(): RelayCounts {
    return {
      at: new Date(this.clock()).toISOString(),
      ...this.store.totals,
      streams: this.streams.count,
      minute: this.lastMinute,
      inbox_list_at: this.listedMs === undefined ? null : new Date(this.listedMs).toISOString(),
    };
  }

  /**
   * Inboxes that hold at least `minBytes` and that nobody has fetched from for
   * `idleMs`, the largest first or the longest unused first. It walks the
   * table in steps, so the relay goes on serving.
   */
  async listInboxes(opts: { by?: 'size' | 'last-fetch'; minBytes?: number; idleMs?: number; limit?: number } = {}): Promise<InboxSummary[]> {
    const limit = Math.min(opts.limit ?? 100, 10_000);
    const before = this.clock() - (opts.idleMs ?? 0);
    const order = opts.by === 'last-fetch'
      ? (a: InboxSummary, b: InboxSummary) => a.last_fetch_ms - b.last_fetch_ms || b.bytes - a.bytes
      : (a: InboxSummary, b: InboxSummary) => b.bytes - a.bytes || a.last_fetch_ms - b.last_fetch_ms;
    let best: InboxSummary[] = [];
    for (let last = ''; !this.closed;) {
      const rows = this.store.inboxesAfter(last, 1000);
      if (rows.length === 0) break;
      last = rows[rows.length - 1].id;
      const found = rows.filter((r) => r.bytes >= (opts.minBytes ?? 0) && r.last_fetch_ms <= before);
      best.push(...found);
      // Sorted now and then, not at every step.
      if (best.length > 2 * limit + 1000) best = best.sort(order).slice(0, limit);
      await turn();
    }
    return best.sort(order).slice(0, limit);
  }

  /** The addresses that hold the most streams. This is read from what is open now; the relay keeps no record of it. */
  listStreamHolders(limit = 20): { address: string; streams: number }[] {
    return this.streams.holders(limit);
  }

  /** Removes inboxes with everything in them. An owner that still uses one gets a 404 and registers it again. */
  async removeInboxes(ids: string[]): Promise<{ removed: number; unknown: number }> {
    const done = { removed: 0, unknown: 0 };
    for (const id of ids) {
      if (this.closed) break;
      if (this.remove(id)) done.removed++; else done.unknown++;
      await turn();
    }
    return done;
  }

  /** Writes the list of inboxes now. Returns how many it holds. */
  writeInboxList(): Promise<number> {
    const path = this.opts.inboxListPath;
    if (path === undefined) return Promise.reject(new Error('The relay was started without a file for the inbox list.'));
    this.listing ??= (async () => {
      const now = this.clock();
      const { inboxes, keptAs } = await this.store.writeInboxList(path, now, async () => {
        await turn();
        if (this.closed) throw new Error('The relay is closing.');
      });
      this.listedMs = now;
      if (keptAs !== undefined) this.report(`the last inbox list had more than twice as many inboxes as this relay holds; it was kept as ${keptAs}`);
      return inboxes;
    })().finally(() => { this.listing = undefined; });
    return this.listing;
  }

  private remove(id: string): boolean {
    const removed = this.store.removeInbox(id);
    this.streams.endInbox(id);
    return removed;
  }

  // ---- request handling ---------------------------------------------------------

  /** Handles one HTTP request. Exposed so the relay can be mounted in another server or driven by tests. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.minute.requests++;
    // A connection that breaks while an answer is written is the client's affair. Without a handler it would end the process.
    res.on('error', () => undefined);
    try {
      await this.route(req, res);
    } catch (err) {
      const refusal = err instanceof HttpError ? err : undefined;
      if (refusal) this.minute.refused[refusal.kind] = (this.minute.refused[refusal.kind] ?? 0) + 1;
      // A request that broke off is not a failure of the relay's.
      else if (!req.destroyed || req.complete) this.failed('a request', err);
      // Whoever asks too often is told at once.
      if (refusal?.kind !== 'rate_limited.requests') await this.passOver(req);
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      if (refusal) {
        const headers: Record<string, string> = refusal.retryAfter !== undefined ? { 'Retry-After': String(refusal.retryAfter) } : {};
        return this.json(res, refusal.status, { error: { code: refusal.code, message: refusal.message } }, headers);
      }
      // Nothing about the failure is passed on: it could describe stored data.
      return this.json(res, 500, { error: { code: 'internal', message: 'The relay could not complete this request.' } });
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = req.url ?? '/';
    // Without the header nobody is behind a request but the proxy, which asks whether the relay is up. It uses up nobody's
    // allowance, and it may ask for nothing else: clientAddress refuses the rest.
    if (this.opts.trustProxy && req.headers['x-forwarded-for'] === undefined && target === '/' && req.method === 'GET') return this.hello(res);
    const address = this.clientAddress(req);
    this.limit('requests', address, this.limits.requestsPerMinute);
    const queryAt = target.indexOf('?');
    const path = queryAt < 0 ? target : target.slice(0, queryAt);
    const query = new URLSearchParams(queryAt < 0 ? '' : target.slice(queryAt + 1));
    const method = req.method ?? 'GET';

    const inbox = INBOX_PATH.exec(path);
    if (inbox) {
      const sub = inbox[2] as string | undefined;
      const id = own(inbox[1]);
      if (sub === undefined && method === 'PUT') return await this.createInbox(req, res, id, target, address);
      // These two are remembered by their target (useOnce), which must not be as long as a client likes.
      if (queryAt >= 0 && (sub === 'listen' || method === 'DELETE')) throw new HttpError(400, 'bad_request', 'This request takes no parameters.');
      if (sub === undefined && method === 'DELETE') return await this.deleteInbox(req, res, id, target, address);
      if (sub === 'messages' && method === 'POST') return await this.deliver(req, res, id, address);
      if (sub === 'messages' && method === 'GET') return await this.fetch(req, res, id, target, query, address);
      if (sub === 'acks' && method === 'POST') return await this.ack(req, res, id, target, address);
      if (sub === 'listen' && method === 'GET') return await this.listenStream(req, res, id, target, address);
      throw new HttpError(405, 'method_not_allowed', 'This method is not available here.');
    }
    const drop = DROP_PATH.exec(path);
    if (drop) {
      if (method === 'PUT') return await this.putDrop(req, res, drop[1], address);
      if (method === 'GET') return this.getDrop(res, drop[1], address);
      throw new HttpError(405, 'method_not_allowed', 'This method is not available here.');
    }
    if (path === '/' && method === 'GET') return this.hello(res);
    throw new HttpError(404, 'not_found', 'No such resource.');
  }

  /** Says that the relay is up, which it is only if its data can be read. */
  private hello(res: ServerResponse): void {
    this.store.probe();
    this.json(res, 200, { relay: 'pai', v: '0.1' });
  }

  /**
   * The client's address, as it is counted. Text that is not an address is
   * refused: a proxy that added a port, for one, would make every connection
   * look like a new client.
   */
  private clientAddress(req: IncomingMessage): string {
    let address = req.socket.remoteAddress;
    if (this.opts.trustProxy) {
      const forwarded = req.headers['x-forwarded-for'] ?? '';
      address = (Array.isArray(forwarded) ? forwarded[forwarded.length - 1] : forwarded).split(',').pop()!.trim();
    }
    const key = addressKey(address ?? '');
    if (key === undefined) throw noAddress();
    return key;
  }

  private limit(table: keyof Relay['rates'], key: string, limit: number, amount = 1): void {
    this.refuseFor(table, this.rates[table].hit(key, limit, this.clock(), amount));
  }

  private refuseFor(table: keyof Relay['rates'], seconds: number): void {
    if (seconds > 0) throw new HttpError(429, 'rate_limited', 'Too many requests. Try again later.', seconds, `rate_limited.${table}`);
  }

  private json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    this.text(res, status, JSON.stringify(body), headers);
  }

  private text(res: ServerResponse, status: number, text: string | Buffer, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store', ...headers });
    res.end(text);
  }

  private empty(res: ServerResponse, status: number): void {
    res.writeHead(status, { 'Content-Length': '0', 'Cache-Control': 'no-store' });
    res.end();
  }

  /**
   * Reads the request body, refusing anything longer than `max` bytes. What has
   * arrived is held in one buffer that grows with it, and counts against the
   * client's address until the rest is there.
   */
  private async body(req: IncomingMessage, address: string, max: number, tooLarge: 400 | 413 = 413): Promise<Uint8Array> {
    const declared = req.headers['content-length'];
    if (declared !== undefined && (!/^[0-9]+$/.test(declared) || Number(declared) > max)) {
      throw new HttpError(tooLarge, tooLarge === 413 ? 'too_large' : 'bad_request', 'The request body is too large.');
    }
    let buffer = Buffer.alloc(0);
    let size = 0;
    let share: Share | undefined;
    try {
      // A refusal in the middle must still reach the client, so the request is not destroyed on the way out.
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        if (size + chunk.length > max) throw new HttpError(tooLarge, tooLarge === 413 ? 'too_large' : 'bad_request', 'The request body is too large.');
        if (size + chunk.length > buffer.length) {
          const larger = Math.min(max, Math.max(size + chunk.length, 2 * buffer.length, 1024));
          if (!share) share = this.held.take(address, larger, () => req.destroy());
          else if (!share.grow(larger - buffer.length)) throw tooMuchHeld();
          if (!share) throw tooMuchHeld();
          const next = Buffer.allocUnsafeSlow(larger);
          buffer.copy(next, 0, 0, size);
          buffer = next;
        }
        chunk.copy(buffer, size);
        size += chunk.length;
      }
    } finally {
      share?.release();
    }
    return new Uint8Array(buffer.buffer, buffer.byteOffset, size);
  }

  /**
   * Lets the rest of a refused request arrive and keeps nothing of it. A client
   * that is still sending when the connection closes may never see the answer,
   * and would take "no such inbox" for a broken connection.
   */
  private async passOver(req: IncomingMessage): Promise<void> {
    const max = ENVELOPE_SIZES[ENVELOPE_SIZES.length - 1];
    if (req.complete || req.destroyed || Number(req.headers['content-length'] ?? 0) > max) return;
    let size = 0;
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) if ((size += chunk.length) > max) break;
    } catch { /* the client is gone, or took too long */ }
    // Too much: the answer goes out now. What still arrives has to be read all the same, or it would stay in memory.
    req.resume();
  }

  private jsonBody(bytes: Uint8Array): Record<string, unknown> {
    try {
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch { /* fall through */ }
    throw new HttpError(400, 'bad_request', 'The request body is not a JSON object.');
  }

  private inbox(id: string): InboxRow {
    const row = this.store.inbox(id);
    if (!row) throw new HttpError(404, 'not_found', 'No such inbox.');
    return row;
  }

  /** Checks the PAI-Sig header against a key. The signed path is the request target exactly as it was sent. */
  private authenticate(req: IncomingMessage, target: string, body: Uint8Array | undefined, ownerPk: Uint8Array): void {
    const header = req.headers.authorization;
    const failure = checkRelayAuth(typeof header === 'string' ? header : undefined, req.method ?? 'GET', target, body, ownerPk, this.clock());
    if (failure) throw new HttpError(401, 'unauthorized', failure === 'stale' ? 'The request time is too far from the relay clock.' : 'The request is not signed by the inbox owner.');
  }

  /**
   * For the two requests that would do harm if somebody who saw one sent it a
   * second time: opening a stream (it pushes the owner's own out) and deleting
   * an inbox (it may have been created again since). Each is taken once.
   *
   * The others are left out on purpose. Repeating them does the owner no harm
   * (a repeated registration can at most bring back a deleted inbox, empty),
   * and the time in a signature is in whole seconds: two honest fetches within
   * one second are the same bytes, and the second must work.
   *
   * Returns what marks the request as used, for when it has taken effect.
   */
  private useOnce(req: IncomingMessage, target: string): () => void {
    // The signature covers the method, the target and the time, so together they name the request.
    // The text of the signature is not used: another spelling of it could pass for a new one.
    const key = `${req.method} ${target} ${/^PAI-Sig ts=0*([0-9]+),/.exec(req.headers.authorization ?? '')?.[1]}`;
    if (this.used.has(key)) throw new HttpError(401, 'unauthorized', 'This signed request was used before. Sign a new one.', undefined, 'repeated');
    return () => this.used.add(key, this.clock());
  }

  // ---- inboxes ----------------------------------------------------------------------

  private async createInbox(req: IncomingMessage, res: ServerResponse, id: string, target: string, address: string): Promise<void> {
    const bytes = await this.body(req, address, 256);
    const body = this.jsonBody(bytes);
    const text = body.owner_pk;
    let ownerPk: Uint8Array | undefined;
    if (typeof text === 'string' && /^[A-Za-z0-9_-]{43}$/.test(text) && Object.keys(body).length === 1) {
      try { ownerPk = fromB64u(text); } catch { /* not base64url */ }
    }
    if (!ownerPk || ownerPk.length !== 32) throw new HttpError(400, 'bad_request', 'The body must be {"owner_pk": "<32-byte key, base64url>"}.');
    // Signed by the key being registered: nobody can register an inbox under a key they do not hold.
    this.authenticate(req, target, bytes, ownerPk);
    const existing = this.store.inbox(id);
    if (existing) {
      if (Buffer.compare(existing.owner_pk, ownerPk) !== 0) throw new HttpError(409, 'conflict', 'This inbox id belongs to another key.');
      return this.empty(res, 204);
    }
    if (this.store.totals.inboxes >= this.limits.totalInboxes) throw new HttpError(507, 'relay_full', 'The relay holds as many inboxes as it can.');
    this.limit('inboxes', address, this.limits.inboxesPerHour);
    this.store.createInbox(id, ownerPk, this.clock());
    this.empty(res, 201);
  }

  private async deleteInbox(req: IncomingMessage, res: ServerResponse, id: string, target: string, address: string): Promise<void> {
    const bytes = await this.body(req, address, 0);
    this.authenticate(req, target, bytes, this.inbox(id).owner_pk);
    const used = this.useOnce(req, target);
    this.remove(id);
    used();
    this.empty(res, 204);
  }

  private async deliver(req: IncomingMessage, res: ServerResponse, id: string, address: string): Promise<void> {
    // Unauthenticated by design: the sender is hidden from the relay (spec 8.3).
    // An envelope of any length but the four is a bad request (spec 8.2), too long included.
    // Nothing is read for an inbox that does not exist.
    this.inbox(id);
    const envelope = await this.body(req, address, ENVELOPE_SIZES[ENVELOPE_SIZES.length - 1], 400);
    if (!isEnvelopeSize(envelope.length)) throw new HttpError(400, 'bad_request', 'An envelope must have one of the four allowed lengths.');
    const inbox = this.inbox(id);
    // Counted only for inboxes that exist, so made-up ids cannot fill the counter tables. The sender's own share comes
    // first: what one sender has too many of does not count against the others.
    this.limit('deliveries_by_sender', `${address} ${id}`, Math.max(DELIVERIES_PER_SENDER, Math.floor(this.limits.deliveriesPerInboxPerMinute / 5)));
    this.limit('deliveries', id, this.limits.deliveriesPerInboxPerMinute);
    if (inbox.messages >= this.limits.messagesPerInbox || inbox.bytes + envelope.length > this.limits.bytesPerInbox) throw new HttpError(507, 'inbox_full', 'This inbox is full.');
    if (this.store.totals.bytes + envelope.length > this.limits.totalBytes) throw new HttpError(507, 'relay_full', 'The relay is full.');
    // One client cannot fill the relay: what it may deliver in an hour is bounded in bytes as well as in requests.
    this.limit('delivered_bytes', address, this.limits.bytesPerAddressPerHour, envelope.length);
    const msgId = `rm_${base32Encode(randomBytes(16))}`;
    this.store.addMessage(id, msgId, envelope, this.clock());
    this.minute.deliveries++;
    this.minute.delivered_bytes += envelope.length;
    this.json(res, 201, { msg_id: msgId });
    this.streams.notify(id);
  }

  private async fetch(req: IncomingMessage, res: ServerResponse, id: string, target: string, query: URLSearchParams, address: string): Promise<void> {
    const bytes = await this.body(req, address, 0);
    const inbox = this.inbox(id);
    this.authenticate(req, target, bytes, inbox.owner_pk);
    const afterText = query.get('after') ?? '0';
    const limitText = query.get('limit') ?? '50';
    if (!/^[0-9]{1,15}$/.test(afterText) || !/^[0-9]{1,3}$/.test(limitText)) throw new HttpError(400, 'bad_request', 'Bad cursor or limit.');
    const limit = Math.min(Math.max(Number(limitText), 1), 100);
    const now = this.clock();
    this.noteUse(id, inbox, now);
    // What has expired is not handed out, also when it has not been deleted yet.
    const since = now - MESSAGE_RETENTION_MS;
    const waiting = this.store.waiting(id, Number(afterText), since, limit);
    if (waiting.length === 0) return this.json(res, 200, { messages: [], next: null });
    if (req.socket.destroyed) return; // the client left while its request was read

    // As many as fit, and at least one, so that nothing can get stuck.
    const sizeOf = (page: { size: number }[]): number => page.reduce((sum, m) => sum + Math.ceil((m.size * 4) / 3) + ENTRY_BYTES, 0);
    let page = waiting;
    while (page.length > 1 && sizeOf(page) > this.limits.bytesPerFetch) page = page.slice(0, -1);
    const given = this.given.get(id) ?? 0;
    if (page.some((m) => m.cursor <= given)) {
      this.refuseFor('fetched_by_inbox', this.rates.fetched_by_inbox.spent(id, this.limits.fetchedBytesPerInboxPerHour, now));
      this.refuseFor('fetched_by_address', this.rates.fetched_by_address.spent(address, this.limits.fetchedBytesPerAddressPerHour, now));
    }
    // Fewer when slow clients take up the memory: the owner of a full inbox then gets through it in smaller steps.
    while (!this.hold(req, res, address, sizeOf(page))) {
      if (page.length === 1) throw tooMuchHeld();
      page = page.slice(0, page.length >> 1);
    }
    const last = page[page.length - 1].cursor;
    const again = sizeOf(page.filter((m) => m.cursor <= given));
    const text = JSON.stringify({
      messages: this.store.read(id, Number(afterText), last, since).map((r) => ({
        msg_id: r.msg_id,
        cursor: String(r.cursor),
        // Minute precision (spec 8.2): the relay does not hand out finer timing than it must.
        received_at: new Date(Math.floor(r.received_ms / MINUTE) * MINUTE).toISOString().replace('.000Z', 'Z'),
        envelope: Buffer.from(r.envelope.buffer, r.envelope.byteOffset, r.envelope.byteLength).toString('base64url'),
      })),
      next: page.length < waiting.length || waiting.length === limit ? String(last) : null,
    });
    if (again > 0) {
      this.rates.fetched_by_inbox.add(id, now, again);
      this.rates.fetched_by_address.add(address, now, again);
    }
    if (last > given) this.given.set(id, last);
    this.minute.fetches++;
    this.minute.fetched_bytes += text.length;
    // As bytes at once: what waits for a slow client is then held a single time.
    this.text(res, 200, Buffer.from(text, 'latin1'));
  }

  /**
   * Counts an answer as held until the client has taken it or is gone, and cuts
   * off a client that takes too long. False if there is no room for it.
   */
  private hold(req: IncomingMessage, res: ServerResponse, address: string, bytes: number): boolean {
    const { socket } = req;
    const share = this.held.take(address, bytes, () => socket.destroy());
    if (!share) return false;
    const timeout = setTimeout(() => socket.destroy(), SEND_MAX_MS);
    timeout.unref();
    // The end of the connection is watched as well: an answer behind another one on the same connection never has an end of its own.
    const done = (): void => {
      clearTimeout(timeout);
      share.release();
      res.off('close', done);
      socket.off('close', done);
    };
    res.on('close', done);
    socket.on('close', done);
    return true;
  }

  /** Notes that the owner is still there, at most once an hour: a write for every fetch would cost more than the fetch. */
  private noteUse(id: string, inbox: InboxRow, now: number): void {
    if (Math.abs(now - inbox.last_fetch_ms) < FETCH_TIME_PRECISION_MS) return;
    // The owner gets the messages also when this cannot be written, as on a full disk.
    try { this.store.touch(id, now); } catch (err) { this.failed('noting the time of a fetch', err); }
  }

  private async ack(req: IncomingMessage, res: ServerResponse, id: string, target: string, address: string): Promise<void> {
    const bytes = await this.body(req, address, 64 * 1024);
    this.authenticate(req, target, bytes, this.inbox(id).owner_pk);
    const ids = this.jsonBody(bytes).msg_ids;
    if (!Array.isArray(ids) || ids.length > 1000 || !ids.every((m) => typeof m === 'string' && MSG_ID_RE.test(m))) {
      throw new HttpError(400, 'bad_request', 'The body must be {"msg_ids": [...]} with at most 1000 ids.');
    }
    this.store.acknowledge(id, ids as string[]);
    this.empty(res, 204);
  }

  // ---- listen (spec 8.2): a stream that carries only "new", with no content ------------

  private async listenStream(req: IncomingMessage, res: ServerResponse, id: string, target: string, address: string): Promise<void> {
    const bytes = await this.body(req, address, 0);
    const inbox = this.inbox(id);
    this.authenticate(req, target, bytes, inbox.owner_pk);
    const used = this.useOnce(req, target);
    if (req.socket.destroyed) return; // the client left while its request was read
    if (!this.streams.makeRoom(id, address)) throw new HttpError(503, 'busy', 'Too many open streams. Poll instead.', 60);
    used();
    const now = this.clock();
    // A client that only listens is told when to fetch, so its inbox is in use although nothing is fetched.
    this.noteUse(id, inbox, now);
    // The connection ends with its stream, and does not stay behind as an idle one.
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'close', 'X-Accel-Buffering': 'no' });
    // Anything already waiting is announced at once, so a client that listens first and fetches on "new" misses nothing.
    this.streams.add(id, address, res, now, inbox.messages > 0);
  }

  // ---- pairing drops (spec 7.4, 8.2) --------------------------------------------------------

  private async putDrop(req: IncomingMessage, res: ServerResponse, lookupId: string, address: string): Promise<void> {
    const body = await this.body(req, address, DROP_MAX_BYTES);
    // A nonce (24), an authentication tag (16) and at least one byte of content.
    if (body.length <= 40) throw new HttpError(400, 'bad_request', 'The drop is too short.');
    this.limit('drops', address, this.limits.dropsPerHour);
    if (this.store.totals.drops >= this.limits.totalDrops) throw new HttpError(507, 'relay_full', 'The relay holds as many drops as it can.');
    const now = this.clock();
    if (!this.store.putDrop(lookupId, body, now, now + DROP_LIFETIME_MS)) throw new HttpError(409, 'conflict', 'A drop is already stored under this id.');
    this.empty(res, 201);
  }

  private getDrop(res: ServerResponse, lookupId: string, address: string): void {
    this.limit('drop_lookups', address, this.limits.dropLookupsPerMinute);
    const body = this.store.takeDrop(lookupId, this.clock());
    if (!body) throw new HttpError(404, 'not_found', 'No such drop.');
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
    res.end(Buffer.from(body));
  }

  // ---- for tests -----------------------------------------------------------------------------

  stats(): { inboxes: number; messages: number; drops: number; bytes: number; listeners: number; held: number } {
    return { ...this.store.totals, listeners: this.streams.count, held: this.held.held };
  }
}
