// Rate limits of the relay. Everything here is kept in memory only; nothing is written to disk.
import { isIP } from 'node:net';

/**
 * Counts per key within fixed windows, all of one length.
 *
 * Entries are kept in the order their windows began, so tidying looks only at
 * windows that have ended, and a full table makes room by dropping its oldest
 * entry. It never refuses a client for want of room: a flood from many
 * addresses costs somebody the count of an old window, and locks nobody out.
 * Each kind of limit has a table of its own, so that a flood of requests does
 * not push out the hourly counts.
 */
export class RateTable {
  static readonly MAX_KEYS = 100_000;
  private readonly windows = new Map<string, { start: number; count: number }>();
  private readonly windowMs: number;
  private readonly maxKeys: number;

  constructor(windowMs: number, maxKeys = RateTable.MAX_KEYS) {
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
  }

  get size(): number {
    return this.windows.size;
  }

  /** The window `key` is in now, or undefined when its last one has ended. A clock that was set back ends a window too. */
  private current(key: string, nowMs: number): { start: number; count: number } | undefined {
    const w = this.windows.get(key);
    return w && nowMs >= w.start && nowMs - w.start < this.windowMs ? w : undefined;
  }

  private secondsLeft(start: number, nowMs: number): number {
    return Math.max(1, Math.ceil((start + this.windowMs - nowMs) / 1000));
  }

  /** Adds to the key's count, starting a new window if its last one has ended. */
  add(key: string, nowMs: number, amount = 1): void {
    const w = this.current(key, nowMs);
    if (w) {
      w.count += amount;
      return;
    }
    // Deleted first, so that the new window goes to the end of the order.
    this.windows.delete(key);
    if (this.windows.size >= this.maxKeys) this.windows.delete(this.windows.keys().next().value as string);
    this.windows.set(key, { start: nowMs, count: amount });
  }

  /** Counts `amount` if that stays within the limit, and returns 0. Otherwise counts nothing and returns the seconds until the window ends. */
  hit(key: string, limit: number, nowMs: number, amount = 1): number {
    const w = this.current(key, nowMs);
    if ((w?.count ?? 0) + amount > limit) return this.secondsLeft(w?.start ?? nowMs, nowMs);
    this.add(key, nowMs, amount);
    return 0;
  }

  /** The seconds until the window ends if the key has used up its limit, else 0. For amounts that are known only afterwards. */
  spent(key: string, limit: number, nowMs: number): number {
    const w = this.current(key, nowMs);
    return w && w.count >= limit ? this.secondsLeft(w.start, nowMs) : 0;
  }

  /** Forgets the windows that have ended. Stops at the first that has not: the ones behind it began later. */
  tidy(nowMs: number): void {
    for (const key of this.windows.keys()) {
      if (this.current(key, nowMs)) return;
      this.windows.delete(key);
    }
  }
}

/**
 * Signed requests that may take effect only once. The time in a signature is
 * in whole seconds and a relay accepts it for 300 of them, so within that time
 * whoever saw a request could send it again (spec 8.2).
 */
export class UsedRequests {
  static readonly MAX_KEYS = 200_000;
  private readonly seen = new Map<string, number>();
  private readonly keepMs: number;

  /**
   * `keepMs` must cover the longest time a signature can still be accepted after it was first used.
   * Keys must be short and of a bounded length: the table is limited by their number.
   */
  constructor(keepMs: number) {
    this.keepMs = keepMs;
  }

  has(key: string): boolean {
    return this.seen.has(key);
  }

  add(key: string, nowMs: number): void {
    if (this.seen.size >= UsedRequests.MAX_KEYS) this.seen.delete(this.seen.keys().next().value as string);
    this.seen.set(key, nowMs);
  }

  tidy(nowMs: number): void {
    for (const [key, at] of this.seen) {
      if (nowMs - at < this.keepMs) return;
      this.seen.delete(key);
    }
  }
}

interface Holding {
  bytes: number;
  /** In the order they were taken, the oldest first. */
  readonly shares: Set<Share & { bytes: number; cut: () => void }>;
}

/** Memory taken for one request. */
export interface Share {
  /** Asks for more. False if there is no room; then nothing changed. */
  grow(bytes: number): boolean;
  release(): void;
}

/**
 * Memory the relay holds for clients that are slow: bodies that have not
 * arrived in full, and answers that have not been taken. Each address may hold
 * so much, and all together so much. When that total is reached, the address
 * holding the most loses its oldest request, so that a few clients that stall
 * on purpose cannot shut out the others. An address that would itself hold the
 * most is refused.
 */
export class HeldMemory {
  private readonly byAddress = new Map<string, Holding>();
  private readonly perAddress: number;
  private readonly total: number;
  private bytes = 0;

  constructor(perAddress: number, total: number) {
    this.perAddress = perAddress;
    this.total = total;
  }

  get held(): number {
    return this.bytes;
  }

  /** `cut` ends the request; it is called when the room is needed for somebody else. */
  take(address: string, bytes: number, cut: () => void): Share | undefined {
    if (!this.makeRoom(address, bytes)) return undefined;
    const holding: Holding = this.byAddress.get(address) ?? { bytes: 0, shares: new Set() };
    this.byAddress.set(address, holding);
    const add = (n: number): void => {
      share.bytes += n;
      holding.bytes += n;
      this.bytes += n;
    };
    const share = {
      bytes: 0,
      cut,
      grow: (more: number): boolean => {
        if (!holding.shares.has(share) || !this.makeRoom(address, more)) return false;
        add(more);
        return true;
      },
      release: (): void => {
        if (!holding.shares.delete(share)) return;
        add(-share.bytes);
        if (holding.shares.size === 0) this.byAddress.delete(address);
      },
    };
    holding.shares.add(share);
    add(bytes);
    return share;
  }

  private makeRoom(address: string, bytes: number): boolean {
    const after = (this.byAddress.get(address)?.bytes ?? 0) + bytes;
    if (after > this.perAddress) return false;
    let missing = this.bytes + bytes - this.total;
    // Chosen first and cut afterwards, so that nobody loses anything for a request that is refused after all.
    const chosen: { release: () => void; cut: () => void }[] = [];
    const seen = new Set<Holding>();
    while (missing > 0) {
      let most: Holding | undefined;
      for (const h of this.byAddress.values()) if (h.bytes > (most?.bytes ?? after) && !seen.has(h)) most = h;
      if (!most) return false;
      seen.add(most);
      let left = most.bytes;
      for (const share of most.shares) {
        if (missing <= 0 || left <= after) break;
        chosen.push(share);
        left -= share.bytes;
        missing -= share.bytes;
      }
    }
    for (const share of chosen) {
      share.release();
      share.cut();
    }
    return true;
  }
}

/**
 * A copy of a piece of a request that stands on its own. A piece cut out of a
 * long text keeps the whole text in memory for as long as the piece is kept.
 */
export function own(text: string): string {
  return Buffer.from(text).toString();
}

/** The last value for each of the keys used most recently. */
export class Recent<T> {
  private readonly values = new Map<string, T>();
  private readonly maxKeys: number;

  constructor(maxKeys: number) {
    this.maxKeys = maxKeys;
  }

  get(key: string): T | undefined {
    return this.values.get(key);
  }

  set(key: string, value: T): void {
    this.values.delete(key);
    if (this.values.size >= this.maxKeys) this.values.delete(this.values.keys().next().value as string);
    this.values.set(key, value);
  }
}

/**
 * The key a client is rate-limited under, or undefined for text that is not an
 * IP address. An IPv6 client usually controls a whole /64, so those addresses
 * count as one; otherwise a single machine could present itself as millions of
 * clients. (One customer often holds 65,536 of those ranges. Counting wider
 * ranges as well is needed before a relay is offered over IPv6.)
 */
export function addressKey(address: string): string | undefined {
  const version = isIP(address);
  if (version === 4) return own(address);
  if (version !== 6) return undefined;
  const plain = address.toLowerCase().replace(/%.*$/, '');
  const groupsOf = (text: string): number[] => text.split(':').filter(Boolean).flatMap((g) => {
    if (!g.includes('.')) return [parseInt(g, 16)];
    const [a, b, c, d] = g.split('.').map(Number);
    return [a * 256 + b, c * 256 + d];
  });
  const [head, tail] = plain.split('::');
  const before = groupsOf(head);
  const after = tail === undefined ? [] : groupsOf(tail);
  const groups = [...before, ...new Array<number>(8 - before.length - after.length).fill(0), ...after];
  // An IPv4 address written as an IPv6 one, as a socket that takes both reports it.
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.');
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
}
