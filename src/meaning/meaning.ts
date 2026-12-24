// Search by meaning and near-duplicates over the node's store. Off until the owner turns it on; while
// it is off, or the model is missing, nothing here runs and search matches words as before.
import { b64u, randomBytes } from '../crypto.ts';
import type { Memory } from '../model.ts';
import { pairKey, type Store } from '../store.ts';
import { cosine, type Embedder, pack, unpack } from './embedder.ts';
import { contentWords, cut, NEAR, score, wordShare } from './rank.ts';

const SETTING = 'search_by_meaning';
/** One process at a time works out missing vectors. The others need not load the model for it. */
const LEASE = 'meaning_lease';
const LEASE_MS = 60_000;
/** The model is let go when nothing has used it for this long. Opening it again takes about 0.2 s. */
const IDLE_MS = 5 * 60_000;

export class Meaning {
  private readonly store: Store;
  /** The id of the model in use, known without opening it. */
  private readonly id: string;
  private readonly open: () => Embedder | undefined;
  private readonly holder = b64u(randomBytes(9));
  private embedder: Embedder | undefined;
  private lastUse = 0;
  private filling = false;

  /** `open` opens the installed model, or returns undefined. It is called at the first use, not at the start of the process. */
  constructor(store: Store, id: string, open: () => Embedder | undefined) {
    this.store = store;
    this.id = id;
    this.open = open;
  }

  /** The owner's switch. It is read from the store each time, so every process follows it at once. */
  enabled(): boolean {
    return this.store.getSetting<boolean>(SETTING) === true;
  }

  turnOn(): void {
    this.store.setSetting(SETTING, true);
  }

  /** Turns it off and deletes every vector. */
  turnOff(): void {
    this.store.tx(() => {
      this.store.setSetting(SETTING, false);
      this.store.clearVectors();
    });
    this.close();
  }

  /** The model, if search by meaning is on and the model can be opened. */
  private model(): Embedder | undefined {
    if (!this.enabled()) {
      this.close();
      return undefined;
    }
    this.lastUse = performance.now();
    return this.embedder ??= this.open();
  }

  close(): void {
    this.embedder?.close();
    this.embedder = undefined;
  }

  /**
   * Ranks memories for a query, or returns undefined if search by meaning is
   * off or the model cannot be used: then the node matches words, as without
   * it. `readable` holds only memories the caller may read and that the search
   * covers. The access rules come first, and nothing in here ever sees another
   * memory.
   */
  rank(query: string, readable: Memory[]): { score: number; m: Memory }[] | undefined {
    if (!this.enabled()) return undefined;
    const vectors = this.vectors(readable);
    // Just turned on or restored: until most have a vector, matching words finds more.
    if (vectors.size < readable.length / 2) return undefined;
    let meant: Float32Array | undefined;
    try {
      meant = this.model()?.embed(query);
    } catch {
      this.close(); // The model's file was taken away or cannot be read.
    }
    if (!meant) return undefined;
    const asked = meant;
    const words = contentWords(query);
    const hits = readable.map((m) => {
      const v = vectors.get(m.id);
      return { score: score(v ? cosine(asked, v) : 0, wordShare(words, contentWords(allText(m)))), m };
    });
    hits.sort((a, b) => b.score - a.score || Date.parse(b.m.updated_at) - Date.parse(a.m.updated_at) || (a.m.id < b.m.id ? -1 : 1));
    return cut(hits);
  }

  /**
   * Works out vectors that are missing: for new memories, after a restore,
   * after the model changed. Every process that keeps the node open calls this
   * once a minute. Between two memories it gives way to whatever else the
   * process has to do. Returns how many vectors it stored.
   */
  async fill(): Promise<number> {
    if (this.embedder && performance.now() - this.lastUse > IDLE_MS) this.close();
    if (this.filling) return 0;
    this.filling = true;
    let stored = 0;
    try {
      while (this.fillOne()) {
        stored++;
        await new Promise((next) => { setImmediate(next); });
      }
    } catch {
      this.close(); // The store is closing, or the model cannot be read. The next minute tries again.
    } finally {
      this.filling = false;
    }
    return stored;
  }

  private fillOne(): boolean {
    if (!this.enabled()) return false;
    // Asked before the model is opened, so a process with nothing to do never loads it.
    const [next] = this.store.withoutVector(this.id, 1);
    if (!next || !this.holdLease()) return false;
    const model = this.model();
    if (!model) return false;
    const vector = pack(model.embed(next.memory.content));
    // Meanwhile another process may have turned this off, and deleted every vector.
    return this.store.tx(() => {
      if (!this.enabled()) return false;
      this.store.putVector(next.memory.id, next.seen, this.id, vector);
      return true;
    });
  }

  private holdLease(): boolean {
    const now = Date.now();
    return this.store.tx(() => {
      const lease = this.store.getSecret<{ holder: string; until_ms: number }>(LEASE);
      // A lease further ahead than its own lifetime was written before the clock moved back: it is not honoured.
      if (lease && lease.holder !== this.holder && lease.until_ms > now && lease.until_ms <= now + LEASE_MS) return false;
      this.store.setSecret(LEASE, { holder: this.holder, until_ms: now + LEASE_MS });
      return true;
    });
  }

  /** How many accepted memories can be found by meaning, and whether the model is there. */
  status(): { on: boolean; model: boolean; accepted: number; vectors: number } {
    const on = this.enabled();
    return { on, model: on && this.usable(), accepted: this.store.listByStatus('accepted').length, vectors: this.store.countVectors(this.id) };
  }

  private usable(): boolean {
    try { return this.model() !== undefined; } catch { return false; }
  }

  private vectors(memories: Memory[]): Map<string, Float32Array> {
    const packed = this.store.vectorsOf(new Set(memories.map((m) => m.id)), this.id);
    return new Map([...packed].map(([id, v]) => [id, unpack(v)]));
  }

  /**
   * Pairs of memories that are about the same thing, closest first. For the
   * owner only, and worked out when asked: no pair is stored. A pair can be
   * the same fact twice, or a fact and its opposite or its older version:
   * closeness does not tell these apart, so nothing is ever decided by it.
   */
  nearPairs(memories: Memory[]): { a: Memory; b: Memory; score: number }[] {
    if (!this.enabled()) return [];
    const apart = this.store.keptApart();
    const vectors = this.vectors(memories);
    const all = memories.filter((m) => vectors.has(m.id));
    const out: { a: Memory; b: Memory; score: number }[] = [];
    for (let i = 0; i < all.length; i++) {
      const v = vectors.get(all[i].id)!;
      for (let j = 0; j < i; j++) {
        // Two memories in slots are two different things by definition (spec 3.4).
        if (all[i].key !== undefined && all[j].key !== undefined) continue;
        const near = cosine(v, vectors.get(all[j].id)!);
        if (near >= NEAR && !apart.has(pairKey(all[i].id, all[j].id))) out.push({ a: all[j], b: all[i], score: near });
      }
    }
    return out.sort((p, q) => q.score - p.score);
  }

  /** The memories a waiting proposal is close to, for the owner who decides on it. The proposal's own vector is not stored. */
  nearTo(proposal: Memory, memories: Memory[], limit = 3): Memory[] {
    if (!this.enabled()) return [];
    try {
      const own = this.model()?.embed(proposal.content);
      if (!own) return [];
      const vectors = this.vectors(memories);
      return memories.map((m) => ({ m, near: vectors.has(m.id) ? cosine(own, vectors.get(m.id)!) : 0 }))
        .filter((h) => h.near >= NEAR).sort((x, y) => y.near - x.near).slice(0, limit).map((h) => h.m);
    } catch {
      return [];
    }
  }
}

/** What the words of a query are looked for in: everything a caller who may read the memory sees of its fact. */
function allText(m: Memory): string {
  return [m.content, m.category.replace(/[._]/g, ' '), m.key?.replace(/_/g, ' ') ?? '', m.value ? JSON.stringify(m.value) : ''].join(' ');
}
