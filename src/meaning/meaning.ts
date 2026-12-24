// Search by meaning and near-duplicates over the node's store. Off until the owner turns it on; while
// it is off, or the model is missing, nothing here runs and search matches words as before.
import { b64u, randomBytes } from '../crypto.ts';
import type { Memory } from '../model.ts';
import { pairKey, type Store } from '../store.ts';
import { cosine, type Embedder, embedOrThrow, pack, unpack } from './embedder.ts';
import { contentWords, cut, NEAR, score, wordShare } from './rank.ts';

const SETTING = 'search_by_meaning';
/** One process at a time works out missing vectors. The others need not load the model for it. */
const LEASE = 'meaning_lease';
const LEASE_MS = 60_000;
/** The model is let go when nothing has used it for this long. Opening it again takes about 0.2 s. */
const IDLE_MS = 5 * 60_000;
/** A search works out up to this much of the missing vectors itself: about half a second for ordinary memories. */
const CATCH_UP = { chars: 600, memories: 30 };

export class Meaning {
  private readonly store: Store;
  /** The id of the model in use, known without opening it. */
  private readonly id: string;
  private readonly open: () => Embedder | undefined;
  private readonly holder = b64u(randomBytes(9));
  private embedder: Embedder | undefined;
  private lastUse = 0;
  private filling = false;
  private readonly startWorker: ((done: () => void) => void) | undefined;

  /**
   * `open` opens the installed model, or returns undefined. It is called at the
   * first use, not at the start of the process. `startWorker` runs `fill` on
   * another thread and calls `done` when it has ended (see `keepUp`).
   */
  constructor(store: Store, id: string, open: () => Embedder | undefined, startWorker?: (done: () => void) => void) {
    this.store = store;
    this.id = id;
    this.open = open;
    this.startWorker = startWorker;
  }

  /** The owner's switch. It is read from the store each time, so every process follows it at once. */
  enabled(): boolean {
    return this.store.getSetting<boolean>(SETTING) === true;
  }

  turnOn(): void {
    this.store.setSetting(SETTING, true);
  }

  /** After the model was replaced: what the damaged one made is not to be trusted. */
  startOver(): void {
    this.store.clearVectors();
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
    if (this.embedder?.current?.() === false) this.close(); // It was replaced, because it was damaged for example.
    return this.embedder ??= this.open();
  }

  close(): void {
    const model = this.embedder;
    this.embedder = undefined;
    try { model?.close(); } catch { /* its file is already closed */ }
  }

  /**
   * Ranks memories for a query, or returns undefined if search by meaning is
   * off or the model cannot be used: then the node matches words, as without
   * it. `read` gives only memories the caller may read and that the search
   * covers. The access rules come first, and nothing in here ever sees another
   * memory. The model runs before `read`, not after it: that takes a moment,
   * in which another process may forget a memory.
   *
   * Either every one of them is ranked by meaning or none is. Each search works
   * out a few missing vectors on the spot; while more are missing (search by
   * meaning was just turned on, or the node restored), words are matched.
   */
  rank(query: string, read: () => Memory[]): { score: number; m: Memory }[] | undefined {
    if (!this.enabled()) return undefined;
    let asked: Float32Array;
    let readable: Memory[];
    let vectors: Map<string, Float32Array>;
    try {
      const model = this.model();
      if (!model) return undefined;
      asked = embedOrThrow(model, query);
      readable = read();
      vectors = this.vectors(readable);
      const missing = readable.filter((m) => !vectors.has(m.id));
      if (missing.length > 0) {
        const made = this.catchUp(model, missing);
        readable = read();
        vectors = this.vectors(readable);
        for (const m of readable) if (!vectors.has(m.id) && made.get(m.id)?.content === m.content) vectors.set(m.id, made.get(m.id)!.vector);
        if (readable.some((m) => !vectors.has(m.id))) return undefined;
      }
    } catch {
      this.close(); // The model's file was taken away, or it is damaged.
      return undefined;
    }
    const words = contentWords(query);
    const hits = readable.map((m) => {
      return { score: score(cosine(asked, vectors.get(m.id)!), wordShare(words, contentWords(allText(m)))), m };
    });
    hits.sort((a, b) => b.score - a.score || Date.parse(b.m.updated_at) - Date.parse(a.m.updated_at) || (a.m.id < b.m.id ? -1 : 1));
    return cut(hits);
  }

  /** Works out some of these memories' vectors, at least one, and stores them if the store is free. */
  private catchUp(model: Embedder, missing: Memory[]): Map<string, { content: string; vector: Float32Array }> {
    const made = new Map<string, { content: string; vector: Float32Array }>();
    let [chars, free] = [0, true];
    for (const { memory, seen } of this.store.withoutVector(this.id, CATCH_UP.memories, missing.map((m) => m.id))) {
      chars += memory.content.length;
      if (chars > CATCH_UP.chars && made.size > 0) break;
      const packed = pack(embedOrThrow(model, memory.content));
      made.set(memory.id, { content: memory.content, vector: unpack(packed) });
      // A busy store makes each write wait for seconds. After the first the thread is left to store the rest.
      if (free) try { this.put(model, memory.id, seen, packed); } catch { free = false; }
    }
    return made;
  }

  /**
   * Called once a minute by every process that keeps the node open. Lets an
   * idle model go, and has missing vectors worked out on another thread. Never
   * on this one: this process may serve an agent, which would feel the pause,
   * and learn from its length that a memory was accepted that it may not read.
   * For the same reason the thread is started whether or not anything is
   * missing. It looks for itself, and ends at once if there is nothing to do.
   */
  keepUp(): void {
    if (this.embedder && performance.now() - this.lastUse > IDLE_MS) this.close();
    if (this.filling || !this.startWorker || !this.enabled()) return;
    this.filling = true;
    try {
      this.startWorker(() => { this.filling = false; });
    } catch {
      this.filling = false; // No thread could be started. The next minute tries again.
    }
  }

  /**
   * Works out vectors that are missing: for new memories, after a restore,
   * after the model changed. Between two memories it gives way to whatever
   * else the thread has to do. Returns how many it worked out: 0 if none is
   * missing, another process is at it, or the model cannot be used.
   */
  async fill(): Promise<number> {
    if (this.filling) return 0;
    this.filling = true;
    let done = 0;
    try {
      while (this.fillOne()) {
        done++;
        await new Promise((next) => { setImmediate(next); });
      }
    } catch {
      this.close(); // The store is closing, or the model is damaged. The next minute tries again.
    } finally {
      this.filling = false;
      try { this.releaseLease(); } catch { /* the store is closed: the lease ends by itself */ }
    }
    return done;
  }

  private fillOne(): boolean {
    if (!this.enabled()) return false;
    // Asked before the model is opened, so a process with nothing to do never loads it.
    const [next] = this.store.withoutVector(this.id, 1);
    if (!next || !this.holdLease()) return false;
    const model = this.model();
    if (!model) return false;
    return this.put(model, next.memory.id, next.seen, pack(embedOrThrow(model, next.memory.content)));
  }

  /**
   * Returns false if another process has turned this off or replaced the model
   * meanwhile, and deleted every vector.
   */
  private put(model: Embedder, id: string, seen: Uint8Array, vector: Int8Array): boolean {
    return this.store.tx(() => {
      if (!this.enabled() || model.current?.() === false) return false;
      this.store.putVector(id, seen, this.id, vector);
      return true;
    });
  }

  private heldByAnother(): boolean {
    const now = Date.now();
    const lease = this.store.getSecret<{ holder: string; until_ms: number }>(LEASE);
    // A lease further ahead than its own lifetime was written before the clock moved back: it is not honoured.
    return lease !== undefined && lease.holder !== this.holder && lease.until_ms > now && lease.until_ms <= now + LEASE_MS;
  }

  private holdLease(): boolean {
    return this.store.tx(() => {
      if (this.heldByAnother()) return false;
      this.store.setSecret(LEASE, { holder: this.holder, until_ms: Date.now() + LEASE_MS });
      return true;
    });
  }

  private releaseLease(): void {
    this.store.tx(() => {
      if (this.store.getSecret<{ holder: string }>(LEASE)?.holder === this.holder) this.store.deleteSecret(LEASE);
    });
  }

  /** Whether it is on, whether the model works, and how many accepted memories have no vector yet. */
  status(): { on: boolean; model: boolean; missing: number } {
    return { on: this.enabled(), model: this.works(), missing: this.store.countWithoutVector(this.id) };
  }

  private works(): boolean {
    try {
      const model = this.model();
      return model !== undefined && embedOrThrow(model, 'The user drinks tea.').length === model.dims;
    } catch {
      this.close();
      return false;
    }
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
      const model = this.model();
      if (!model) return [];
      const own = embedOrThrow(model, proposal.content);
      // Two memories in slots are two different things (spec 3.4), or the proposal would replace the other.
      if (proposal.key !== undefined) memories = memories.filter((m) => m.key === undefined);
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
