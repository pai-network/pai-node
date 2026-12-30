// The open `listen` streams (spec 8.2). A stream carries only "new", with no content.
import type { ServerResponse } from 'node:http';

const DAY = 24 * 60 * 60_000;
/** The relay closes a stream after 24 hours; the client reconnects with a fresh signature (spec 8.2). */
export const LISTEN_MAX_MS = DAY;
/** How long a stream that was ended may take to deliver its last bytes before its connection is cut. */
const LINGER_MS = 10_000;
/** Streams written to in one go when the comment line is sent. Other requests are served in between. */
const BEAT_SLICE = 1000;

interface Stream {
  readonly inbox: string;
  readonly address: string;
  readonly openedMs: number;
  readonly res: ServerResponse;
  /** A "new" was written and has not left yet. */
  announcing: boolean;
}

export class Streams {
  // Sets keep the order of insertion, so the first entry is the oldest.
  private readonly byInbox = new Map<string, Set<Stream>>();
  // Which address holds which stream is known only here, in memory, and only while the stream is open.
  private readonly byAddress = new Map<string, Set<Stream>>();
  private open = 0;
  private readonly perInbox: number;
  private readonly total: number;

  constructor(limits: { listenersPerInbox: number; listenersTotal: number }) {
    this.perInbox = limits.listenersPerInbox;
    this.total = limits.listenersTotal;
  }

  get count(): number {
    return this.open;
  }

  /**
   * Whether another stream for this inbox can be opened, making room if
   * needed. An inbox at its limit gives up its oldest stream, so that a client
   * that reconnects is never locked out by its own stale connections. A relay
   * at its total takes one from the address that holds the most, but only
   * from an address that still holds as many as the newcomer afterwards:
   * otherwise clients would keep displacing each other for nothing.
   */
  makeRoom(inbox: string, address: string): boolean {
    const own = this.byInbox.get(inbox);
    if (own && own.size >= this.perInbox) this.end(first(own));
    if (this.open < this.total) return true;
    let most: Set<Stream> | undefined;
    for (const set of this.byAddress.values()) if (!most || set.size > most.size) most = set;
    const mine = this.byAddress.get(address)?.size ?? 0;
    if (!most || most.size - 1 < mine + 1) return false;
    this.end(first(most));
    return true;
  }

  /** Adds a response whose headers were sent. With `waiting`, it is told at once that something is there to fetch. */
  add(inbox: string, address: string, res: ServerResponse, nowMs: number, waiting: boolean): void {
    const stream: Stream = { inbox, address, openedMs: nowMs, res, announcing: false };
    put(this.byInbox, inbox, stream);
    put(this.byAddress, address, stream);
    this.open++;
    res.on('close', () => this.forget(stream));
    // A failed write ends this stream. Without a handler it would end the process.
    res.on('error', () => this.cut(stream));
    res.write(': ok\n\n');
    if (waiting) this.announce(stream);
  }

  /** Tells an inbox's streams that something arrived. */
  notify(inbox: string): void {
    for (const s of this.byInbox.get(inbox) ?? []) this.announce(s);
  }

  private announce(s: Stream): void {
    // One that has not left yet says it already. This also bounds what piles up for a client that does not read.
    if (s.announcing) return;
    s.announcing = true;
    s.res.write('event: new\ndata:\n\n', () => { s.announcing = false; });
  }

  /** Sends every stream a comment line, and closes the ones that are 24 hours old or that nobody reads. */
  async beat(nowMs: number): Promise<void> {
    const all = [...this.byInbox.values()].flatMap((set) => [...set]);
    for (let i = 0; i < all.length; i++) {
      if (i > 0 && i % BEAT_SLICE === 0) await new Promise((resolve) => setImmediate(resolve));
      const s = all[i];
      if (!this.byInbox.get(s.inbox)?.has(s)) continue; // ended meanwhile
      if (nowMs - s.openedMs >= LISTEN_MAX_MS) this.end(s);
      // What was written at the last beat has still not left: the other side has long stopped reading.
      else if (s.res.writableLength > 0) this.cut(s);
      else s.res.write(': hb\n\n');
    }
  }

  /** How many streams each address holds, the most first. For the operator; it does not say which inboxes they are for. */
  holders(limit: number): { address: string; streams: number }[] {
    return [...this.byAddress].map(([address, set]) => ({ address, streams: set.size })).sort((a, b) => b.streams - a.streams).slice(0, limit);
  }

  endInbox(inbox: string): void {
    for (const s of [...this.byInbox.get(inbox) ?? []]) this.end(s);
  }

  endAll(): void {
    for (const inbox of [...this.byInbox.keys()]) this.endInbox(inbox);
  }

  /** Ends a stream in good order. It is forgotten at once, so nothing is written to it after its end. */
  private end(s: Stream): void {
    this.forget(s);
    s.res.end();
    const linger = setTimeout(() => s.res.destroy(), LINGER_MS);
    linger.unref();
    s.res.on('close', () => clearTimeout(linger));
  }

  private cut(s: Stream): void {
    this.forget(s);
    s.res.destroy();
  }

  private forget(s: Stream): void {
    if (!take(this.byInbox, s.inbox, s)) return;
    take(this.byAddress, s.address, s);
    this.open--;
  }
}

function first<T>(set: Set<T>): T {
  return set.values().next().value as T;
}

function put<T>(map: Map<string, Set<T>>, key: string, value: T): void {
  const set = map.get(key);
  if (set) set.add(value);
  else map.set(key, new Set([value]));
}

function take<T>(map: Map<string, Set<T>>, key: string, value: T): boolean {
  const set = map.get(key);
  if (!set?.delete(value)) return false;
  if (set.size === 0) map.delete(key);
  return true;
}
