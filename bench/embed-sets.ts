// Embeds both test sets with one model and stores the vectors next to the models, so that settings can be tried without running a model again.
//   node bench/embed-sets.ts own|static|a8m|e5|qwen3   (own: the prototype's encoder)
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openEncoder } from '../src/meaning/encoder.ts';
import { openStaticModel } from './static-model.ts';
import { loadSet } from './metrics.ts';
import { type AsyncEmbedder, BENCH_DIR, openTransformer, TRANSFORMERS } from './onnx-embedder.ts';

const which = process.argv[2];
const before = process.memoryUsage().rss;
const t0 = performance.now();
let model: AsyncEmbedder;
if (which === 'static') {
  const m = openStaticModel(join(BENCH_DIR, 'models', 'bekko-static'));
  model = { name: 'bekko-static-embedding-v1 int8 512', embed: async (text) => m.embed(text) };
} else if (which === 'own') {
  const m = openEncoder(join(BENCH_DIR, 'models', 'bekko-a8m'), 'own');
  model = { name: 'a8m, own encoder', embed: async (text) => m.embed(text) };
} else {
  model = await openTransformer(TRANSFORMERS[which], 1);
}
await model.embed('warm up', 'query');
const load = performance.now() - t0;

const out: Record<string, number[]> = {};
const times: number[] = [];
const add = async (text: string, role: 'query' | 'memory'): Promise<void> => {
  const key = `${role}:${text}`;
  if (out[key]) return;
  const t = performance.now();
  const v = await model.embed(text, role);
  times.push(performance.now() - t);
  out[key] = Array.from(v, (x) => Math.round(x * 1e6) / 1e6);
};
for (const name of ['a', 'b']) {
  const set = loadSet(name);
  for (const m of set.memories) await add(m.content, 'memory');
  for (const q of set.queries) await add(q.query, 'query');
  for (const p of set.pairs) { await add(p.a, 'memory'); await add(p.b, 'memory'); }
}
times.sort((a, b) => a - b);
mkdirSync(join(BENCH_DIR, 'vectors'), { recursive: true });
writeFileSync(join(BENCH_DIR, 'vectors', `${which}.json`), JSON.stringify(out));
console.log(JSON.stringify({ model: model.name, load_ms: Math.round(load), texts: times.length, p50_ms: +times[times.length >> 1].toFixed(3), p95_ms: +times[Math.floor(times.length * 0.95)].toFixed(3), rss_added_mb: Math.round((process.memoryUsage().rss - before) / 1e6), peak_rss_mb: Math.round(process.resourceUsage().maxRSS / 1024) }));
process.exit(0);
