// Search quality of each method on both sets, from stored vectors (embed-sets.ts).
//   node bench/evaluate.ts          the comparison
// Settings are chosen on set A only (`choose`), then applied unchanged to set B.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Memory } from '../src/model.ts';
import { scoreMemory, tokens } from '../src/node.ts';
import { cosine } from '../src/meaning/embedder.ts';
import { combine, type RankSettings } from './combine.ts';
import { type BenchSet, HEAD, loadSet, noise, quality, row, type Search } from './metrics.ts';
import { BENCH_DIR } from './onnx-embedder.ts';

type Vectors = (text: string, role: 'query' | 'memory') => Float32Array;
const unit = (v: Float32Array): Float32Array => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l); };

export function vectors(name: string, dims?: number): Vectors | undefined {
  const file = join(BENCH_DIR, 'vectors', `${name}.json`);
  if (!existsSync(file)) return undefined;
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, number[]>;
  const cache = new Map<string, Float32Array>();
  return (text, role) => {
    const key = `${role}:${text}`;
    let v = cache.get(key);
    if (!v) { v = unit(Float32Array.from(dims ? raw[key].slice(0, dims) : raw[key])); cache.set(key, v); }
    return v;
  };
}

const asMemory = (m: { content: string; category: string }): Memory => ({ content: m.content, category: m.category, confirmed: false } as Memory);

/** Today's search: `scoreMemory` as it is in node.ts. */
export function today(set: BenchSet): Search {
  const mem = set.memories.map((m) => ({ id: m.id, m: asMemory(m) }));
  return (query) => { const q = tokens(query); return mem.map((x) => ({ id: x.id, score: scoreMemory(query, q, x.m) })).filter((h) => h.score > 0).sort((a, b) => b.score - a.score); };
}

/** The share of the query's words found in the memory: today's score without its fixed extras. */
function wordShare(query: string, q: Map<string, number>, m: Memory): number {
  const s = scoreMemory(query, q, m);
  return s === 0 ? 0 : Math.max(0, Math.min(1, (s - 0.025) / 0.85));
}

/** For every query, each memory's share of words and its cosine. Computed once, so that settings can be tried quickly. */
export type Parts = Map<string, { id: string; words: number; cos: number }[]>;

export function parts(set: BenchSet, v: Vectors): Parts {
  const mem = set.memories.map((m) => ({ id: m.id, m: asMemory(m), v: v(m.content, 'memory') }));
  return new Map(set.queries.map((x) => {
    const q = tokens(x.query);
    const qv = v(x.query, 'query');
    return [x.query, mem.map((y) => ({ id: y.id, words: wordShare(x.query, q, y.m), cos: cosine(qv, y.v) }))];
  }));
}

export function hybrid(p: Parts, s: RankSettings): Search {
  return (query) => p.get(query)!.map((x) => ({ id: x.id, score: combine(x.words, x.cos, s) })).filter((h) => h.score >= s.floor && h.score > 0).sort((a, b) => b.score - a.score);
}

/** Meaning alone, everything returned in order. */
export function plain(p: Parts): Search {
  return (query) => p.get(query)!.map((x) => ({ id: x.id, score: x.cos })).sort((a, b) => b.score - a.score);
}

/** The objective, on set A: MRR, less a price for handing over memories nobody asked for. */
function worth(set: BenchSet, search: Search): number {
  const n = noise(set.queries, search);
  const q = quality(set.queries, search);
  return q.mrr10 + q.recall10 - 0.03 * n.irrelevantPerQuery - 0.03 * n.perEmptyQuery;
}

export function choose(set: BenchSet, p: Parts): RankSettings {
  const cos = Float64Array.from([...p.values()].flat().map((x) => x.cos)).sort();
  const at = (p: number): number => cos[Math.floor(p * (cos.length - 1))];
  let best: RankSettings | undefined;
  let bestWorth = -Infinity;
  for (const low of [0.5, 0.8, 0.9, 0.95].map(at)) for (const high of [at(0.999), at(1)]) for (const words of [0, 0.2, 0.35, 0.5, 0.7]) for (const floor of [0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.5]) {
    const s = { low, high, words, floor };
    const w = worth(set, hybrid(p, s));
    if (w > bestWorth) { bestWorth = w; best = s; }
  }
  return best!;
}

if (import.meta.main) {
  const A = loadSet('a');
  const B = loadSet('b');
  const methods: [string, string, number?][] = [['static 512', 'static'], ['static 256', 'static', 256], ['static 128', 'static', 128], ['bekko a8m', 'a8m'], ['e5-small', 'e5'], ['Qwen3 0.6B', 'qwen3']];
  const found = methods.flatMap(([label, file, dims]) => { const v = vectors(file, dims); return v ? [{ label, a: parts(A, v), b: parts(B, v) }] : []; });
  const chosen = found.map((f) => ({ ...f, s: choose(A, f.a) }));
  for (const [title, set] of [['Set A (settings chosen here)', A], ['Set B (held out)', B]] as const) {
    console.log(`\n### ${title}\n\n${HEAD}`);
    console.log(row('words, as today', set, today(set)));
    for (const { label, a, b } of found) console.log(row(`${label}, meaning only, no floor`, set, plain(set === A ? a : b)));
    for (const { label, a, b, s } of chosen) console.log(row(`${label} + words`, set, hybrid(set === A ? a : b, s)));
  }
  console.log('\nSettings chosen on set A:');
  for (const { label, s } of chosen) console.log(`${label}: low ${s.low.toFixed(3)} high ${s.high.toFixed(3)} words ${s.words} floor ${s.floor}`);
}
