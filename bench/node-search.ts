// The measurement that counts: `memory_search` of the node itself, as an agent calls it, with search by meaning
// off (words, as today) and on (stored vectors, 1 byte per number). Made-up memories in a temporary folder.
//   node bench/node-search.ts quality       both test sets
//   node bench/node-search.ts speed         time of one search with 100, 1000 and 5000 memories, and how long the
//                                          thread that answers callers stands still while the pairs are compared
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveKeys, randomBytes } from '../src/crypto.ts';
import { type Embedder, normalize, pack } from '../src/meaning/embedder.ts';
import { openEncoder } from '../src/meaning/encoder.ts';
import { Meaning } from '../src/meaning/meaning.ts';
import { MODEL } from '../src/meaning/model.ts';
import { PaiNode } from '../src/node.ts';
import { Owner } from '../src/owner.ts';
import { Store } from '../src/store.ts';
import { type BenchSet, HEAD, loadSet, row, type Search } from './metrics.ts';
import { BENCH_DIR } from './onnx-embedder.ts';

const dir = mkdtempSync(join(tmpdir(), 'pai-bench-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const encoder = openEncoder(join(BENCH_DIR, 'models/bekko-a8m'), MODEL.id);
/** The queries are asked several times; each is worked out once. */
const known = new Map<string, Float32Array>();
const model: Embedder = { id: encoder.id, dims: encoder.dims, embed: (t) => { let v = known.get(t); if (!v) known.set(t, v = encoder.embed(t)); return v; }, close: () => undefined };

let n = 0;
function newNode(e: Embedder = model): { store: Store; node: PaiNode; owner: Owner; meaning: Meaning; search: (query: string, limit?: number) => { score: number; memory: { id: string } }[] } {
  const store = new Store(join(dir, `${++n}.db`), deriveKeys(randomBytes(32)));
  const meaning = new Meaning(store, e.id, () => e);
  const node = new PaiNode(store, { ratePerMinute: 1e9, meaning });
  const owner = new Owner(node);
  const { clientKey } = owner.addAgent('Bench', [{ category: 'preference.*', actions: ['read'], max_sensitivity: 'restricted' }]);
  const who = node.authenticate(clientKey);
  return { store, node, owner, meaning, search: (query, limit = 10) => (node.callTool(who, 'memory_search', { query, limit, categories: ['preference.*'] }) as { items: { score: number; memory: { id: string } }[] }).items };
}

/** Puts a set into a node. Every memory goes into one readable category: the sets test ranking, not grants. */
function fill(set: BenchSet): ReturnType<typeof newNode> & { searchSet: Search } {
  const t = newNode();
  const ids = new Map<string, string>();
  for (const m of set.memories) {
    const r = t.owner.addMemory({ category: 'preference.bench', content: m.content }, { force: true });
    if (r.status !== 'accepted') throw new Error(`${m.id}: ${r.status}`);
    ids.set(r.id, m.id);
  }
  return { ...t, searchSet: (q) => t.search(q).map((h) => ({ id: ids.get(h.memory.id)!, score: h.score })) };
}

const what = process.argv[2] ?? 'quality';
if (what === 'quality') {
  for (const name of ['a', 'b']) {
    const set = loadSet(name);
    const t = fill(set);
    console.log(`\nSet ${set.name}\n\n${HEAD}`);
    console.log(row('off: words, as today', set, t.searchSet));
    t.meaning.turnOn();
    await t.meaning.fill();
    console.log(row('on', set, t.searchSet));
  }
} else {
  const random = (): Float32Array => normalize(Float32Array.from({ length: encoder.dims }, () => Math.random() - 0.5));
  const words = loadSet('a').memories.map((m) => m.content);
  const queries = loadSet('a').queries.map((q) => q.query);
  const longest = { 'question of 200 English characters': 'which quiet table by the window does the user prefer in the morning before work and what do they order there '.repeat(2).slice(0, 200), 'question of 200 Chinese characters': '用户早上上班前喜欢坐在哪个安静的靠窗位置喝什么咖啡然后再去公司开会'.repeat(7).slice(0, 200) };
  for (const [name, q] of Object.entries(longest)) { const ms = [1, 2, 3, 4, 5].map(() => { const s = performance.now(); encoder.embed(q); return performance.now() - s; }).sort((a, b) => a - b); console.log(`${name}: ${encoder.tokens(q).length} tokens, ${ms[2].toFixed(0)} ms`); }
  console.log('| memories | words, as today p50 / p95 | by meaning, without the query\'s own vector p50 / p95 | by meaning, all p50 / p95 | similar pairs, all | longest pause meanwhile | database |\n|---|---|---|---|---|---|---|');
  for (const size of [100, 1000, 5000]) {
    const t = newNode();
    t.store.tx(() => { for (let i = 0; i < size; i++) t.owner.addMemory({ category: 'preference.bench', content: `${words[i % words.length]} (${i})` }, { force: true }); });
    const time = (f: (q: string) => void): string => { const ms = queries.map((q) => { const s = performance.now(); f(q); return performance.now() - s; }).sort((a, b) => a - b); return `${ms[ms.length >> 1].toFixed(1)} / ${ms[Math.floor(ms.length * 0.95)].toFixed(1)} ms`; };
    const pages = (): number => (t.store.db.prepare('SELECT page_count * page_size AS n FROM pragma_page_count, pragma_page_size').get() as { n: number }).n;
    const before = pages();
    const off = time((q) => t.search(q));
    t.meaning.turnOn();
    t.store.tx(() => { for (const w of t.store.withoutVector(model.id, size)) t.store.putVector(w.memory.id, w.seen, model.id, pack(random())); });
    for (const q of queries) model.embed(q);
    const on = time((q) => t.search(q));
    known.clear();
    const all = time((q) => { known.delete(q); t.search(q); });
    let last = performance.now(); let pause = 0; let busy = true;
    const tick = (): void => { const now = performance.now(); pause = Math.max(pause, now - last); last = now; if (busy) setTimeout(tick, 0); };
    setTimeout(tick, 0);
    const s = performance.now(); await t.owner.similarPairs(); const pairs = performance.now() - s;
    await new Promise((next) => { setTimeout(next, 5); });
    busy = false;
    console.log(`| ${size} | ${off} | ${on} | ${all} | ${(pairs / 1000).toFixed(2)} s | ${pause.toFixed(0)} ms | ${(before / 1e6).toFixed(1)} → ${(pages() / 1e6).toFixed(1)} MB |`);
  }
}
