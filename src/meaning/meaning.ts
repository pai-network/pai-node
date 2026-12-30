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
/** How long a list of pairs is compared before the thread may do something else. */
const SLICE_MS = 10;
/** The longest list of pairs, the closest first. Whoever has more finds the rest after dealing with these. */
const MAX_PAIRS = 1000;
/** A search works out up to this much of the missing vectors itself: about half a second for ordinary memories. */
const CATCH_UP = { chars: 600, memories: 30 };

/** What the model made of some texts: a vector for each, and whether the model that made them is still the installed one. */
export interface Worked {
  vectors: Float32Array[];
  current(): boolean;
}

/**
 * Something that needs the model on its way: it hands out texts, and goes on
 * with their vectors, or with undefined if the model cannot be used. So the
 * same steps serve a caller who waits for another thread (`work`) and one who
 * has it done on this thread (`workHere`).
 */
export type Steps<T> = Generator<string[], T, Worked | undefined>;

/** Two memories that are about the same thing. */
export interface Pair { a: Memory; b: Memory }

/** The other threads (threads.ts). Without them everything is done on this one: on those threads themselves, and in tests. */
export interface MeaningThreads {
  /** Works out the vectors of texts, or gives undefined if the model cannot be used. Never fails. */
  work(texts: string[]): Promise<Worked | undefined>;
  /** Runs `Meaning.fill` and calls `done` when it has ended. */
  fill(done: () => void): void;
  /** Lets the model go. */
  close(): void;
}

export class Meaning {
  private readonly store: Store;
  /** The id of the model in use, known without opening it. */
  private readonly id: string;
  private readonly open: () => Embedder | undefined;
  private readonly holder = b64u(randomBytes(9));
  private embedder: Embedder | undefined;
  private lastUse = 0;
  private filling = false;
  private comparing: Promise<Pair[]> | undefined;
  /** Texts whose vectors another thread is working out, for whoever needs the same one meanwhile. */
  private readonly underWay = new Map<string, Promise<{ vector: Float32Array; current(): boolean } | undefined>>();
  private readonly threads: MeaningThreads | undefined;

  /**
   * `open` opens the installed model on this thread, or returns undefined. It
   * is called at the first use, not at the start of the process.
   */
  constructor(store: Store, id: string, open: () => Embedder | undefined, threads?: MeaningThreads) {
    this.store = store;
    this.id = id;
    this.open = open;
    this.threads = threads;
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
    this.threads?.close();
    const model = this.embedder;
    this.embedder = undefined;
    try { model?.close(); } catch { /* its file is already closed */ }
  }

  /** Works out the vectors of texts on this thread. Undefined if this is off, or the model is missing or damaged. */
  workHere(texts: string[]): Worked | undefined {
    try {
      const model = this.model();
      return model && { vectors: texts.map((t) => embedOrThrow(model, t)), current: () => model.current?.() !== false };
    } catch {
      this.close(); // The model's file was taken away, or it is damaged.
      return undefined;
    }
  }

  /**
   * The same on the model's own thread, so that this one can answer others
   * meanwhile. An assistant often searches several times at once, and all of
   * these searches need the vector of the same new memory: it is worked out
   * once.
   */
  async work(texts: string[]): Promise<Worked | undefined> {
    if (!this.threads) return this.workHere(texts);
    try {
      if (!this.enabled()) return undefined;
    } catch {
      return undefined; // The store is busy or closing. The caller goes on without the model.
    }
    const fresh = [...new Set(texts)].filter((t) => !this.underWay.has(t));
    if (fresh.length > 0) {
      const batch = this.threads.work(fresh);
      fresh.forEach((text, i) => this.underWay.set(text, batch.then((w) => w && { vector: w.vectors[i], current: w.current })));
      void batch.then(() => { for (const text of fresh) this.underWay.delete(text); });
    }
    const all = await Promise.all(texts.map((t) => this.underWay.get(t)!));
    if (all.some((one) => one === undefined)) return undefined;
    return { vectors: all.map((one) => one!.vector), current: () => all.every((one) => one!.current()) };
  }

  /**
   * Ranks memories for a query, or returns undefined if search by meaning is
   * off or the model cannot be used: then the node matches words, as without
   * it. `read` gives only memories the caller may read and that the search
   * covers. The access rules come first, and nothing in here ever sees another
   * memory. After every wait for the model `read` is asked again: meanwhile a
   * memory can have been forgotten, or a grant taken back.
   *
   * Either every one of them is ranked by meaning or none is. Each search works
   * out a few missing vectors itself; while more are missing (search by meaning
   * was just turned on, or the node restored), words are matched.
   */
  *rank(query: string, read: () => Memory[]): Steps<{ score: number; m: Memory }[] | undefined> {
    if (!this.enabled()) return undefined;
    const question = yield [query];
    if (!question) return undefined;
    const asked = question.vectors[0];
    let readable = read();
    let vectors = this.vectors(readable);
    const missing = readable.filter((m) => !vectors.has(m.id));
    if (missing.length > 0) {
      const some = this.someOf(missing);
      const worked = yield some.map((s) => s.memory.content);
      if (!worked) return undefined;
      const made = new Map(some.map(({ memory }, i) => [memory.id, { content: memory.content, packed: pack(worked.vectors[i]) }]));
      for (const { memory, seen } of some) {
        // A busy store makes each write wait for seconds. After the first, the filling thread is left to store the rest.
        try { this.put(worked, memory.id, seen, made.get(memory.id)!.packed); } catch { break; }
      }
      readable = read();
      vectors = this.vectors(readable);
      for (const m of readable) if (!vectors.has(m.id) && made.get(m.id)?.content === m.content) vectors.set(m.id, unpack(made.get(m.id)!.packed));
      if (readable.some((m) => !vectors.has(m.id))) return undefined;
    }
    const words = contentWords(query);
    const hits = readable.map((m) => {
      return { score: score(cosine(asked, vectors.get(m.id)!), wordShare(words, contentWords(allText(m)))), m };
    });
    hits.sort((a, b) => b.score - a.score || Date.parse(b.m.updated_at) - Date.parse(a.m.updated_at) || (a.m.id < b.m.id ? -1 : 1));
    return cut(hits);
  }

  /** As many of these memories as one search works out itself: at least one, the newest first. */
  private someOf(missing: Memory[]): { memory: Memory; seen: Uint8Array }[] {
    let chars = 0;
    return this.store.withoutVector(this.id, CATCH_UP.memories, missing.map((m) => m.id))
      .filter(({ memory }, i) => (chars += memory.content.length) <= CATCH_UP.chars || i === 0);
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
    if (!this.enabled()) return this.close();
    if (this.embedder && performance.now() - this.lastUse > IDLE_MS) this.close();
    if (this.filling || !this.threads) return;
    this.filling = true;
    try {
      this.threads.fill(() => { this.filling = false; });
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
  private put(model: { current?(): boolean }, id: string, seen: Uint8Array, vector: Int8Array): boolean {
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

  /** Whether it is on, how many memories are accepted, and how many of those have no vector yet. */
  status(): { on: boolean; accepted: number; missing: number } {
    return { on: this.enabled(), ...this.store.countVectors(this.id) };
  }

  /** Whether the model is there and gives usable vectors. */
  async works(): Promise<boolean> {
    return await this.work(['The user drinks tea.']) !== undefined;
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
   *
   * Every memory is compared with every other. With thousands that takes
   * seconds, so the thread does whatever else is waiting in between, and
   * whoever asks meanwhile gets the same list.
   */
  nearPairs(read: () => Memory[]): Promise<Pair[]> {
    return this.comparing ??= this.compareAll(read).finally(() => { this.comparing = undefined; });
  }

  private async compareAll(read: () => Memory[]): Promise<Pair[]> {
    if (!this.enabled()) return [];
    const before = read();
    const vectors = this.vectors(before);
    const all = before.filter((m) => vectors.has(m.id));
    const flat = new Float32Array(all.length * (vectors.get(all[0]?.id)?.length ?? 0));
    const dims = flat.length / (all.length || 1);
    all.forEach((m, i) => flat.set(vectors.get(m.id)!, i * dims));
    const apart = this.store.keptApart();
    let found: { a: Memory; b: Memory; near: number }[] = [];
    const closest = (): void => { found = found.sort((p, q) => q.near - p.near).slice(0, MAX_PAIRS); };
    let until = performance.now() + SLICE_MS;
    for (let i = 0; i < all.length; i++) {
      for (let j = 0; j < i; j++) {
        // Two memories in slots are two different things by definition (spec 3.4).
        if (all[i].key !== undefined && all[j].key !== undefined) continue;
        let near = 0;
        for (let k = 0, x = i * dims, y = j * dims; k < dims; k++) near += flat[x + k] * flat[y + k];
        if (near >= NEAR && !apart.has(pairKey(all[j].id, all[i].id))) found.push({ a: all[j], b: all[i], near });
      }
      if (found.length > 4 * MAX_PAIRS) closest();
      if (performance.now() < until) continue;
      await new Promise((next) => { setImmediate(next); });
      until = performance.now() + SLICE_MS;
    }
    closest();
    // Meanwhile a memory can have been forgotten or changed, or a pair kept apart.
    const now = new Map(read().map((m) => [m.id, m]));
    const since = this.store.keptApart();
    return found.filter(({ a, b }) => [a, b].every((m) => now.get(m.id)?.content === m.content) && !since.has(pairKey(a.id, b.id)))
      .map(({ a, b }) => ({ a: now.get(a.id)!, b: now.get(b.id)! }));
  }

  /**
   * For each waiting proposal, by id, the memories it is close to, for the
   * owner who decides on it. A proposal's own vector is not stored.
   */
  async nearTo(proposals: Memory[], read: () => Memory[], limit = 3): Promise<Map<string, Memory[]>> {
    const out = new Map<string, Memory[]>();
    if (proposals.length === 0 || !this.enabled()) return out;
    // A few at a time: whoever else waits for the model gets a turn in between.
    const own: Float32Array[] = [];
    for (let i = 0; i < proposals.length; i += 5) {
      const some = await this.work(proposals.slice(i, i + 5).map((p) => p.content));
      if (!some) return out;
      own.push(...some.vectors);
    }
    const memories = read();
    const vectors = this.vectors(memories);
    proposals.forEach((p, i) => {
      const near = memories
        // Two memories in slots are two different things (spec 3.4), or the proposal would replace the other.
        .filter((m) => vectors.has(m.id) && (p.key === undefined || m.key === undefined))
        .map((m) => ({ m, near: cosine(own[i], vectors.get(m.id)!) }))
        .filter((h) => h.near >= NEAR).sort((x, y) => y.near - x.near).slice(0, limit).map((h) => h.m);
      if (near.length > 0) out.set(p.id, near);
    });
    return out;
  }
}

/** What the words of a query are looked for in: everything a caller who may read the memory sees of its fact. */
function allText(m: Memory): string {
  return [m.content, m.category.replace(/[._]/g, ' '), m.key?.replace(/_/g, ' ') ?? '', m.value ? JSON.stringify(m.value) : ''].join(' ');
}
