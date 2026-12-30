// Single figures that the design document quotes and no other script prints.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { cosine } from '../src/meaning/embedder.ts';
import { openEncoder } from '../src/meaning/encoder.ts';
import { contentWords, wordShare } from '../src/meaning/rank.ts';
import { today, vectors } from './evaluate.ts';
import { type BenchSet, loadSet, type Search } from './metrics.ts';
import { BENCH_DIR } from './onnx-embedder.ts';

const sets = [loadSet('a'), loadSet('b')];
const pct = (n: number, of: number): string => `${Math.round((100 * n) / of)}%`;

const byMeaning = (name: string) => { const v = vectors(name)!; return (set: BenchSet): Search => { const mem = set.memories.map((m) => ({ id: m.id, v: v(m.content, 'memory') })); return (q) => { const a = v(q, 'query'); return mem.map((m) => ({ id: m.id, score: cosine(a, m.v) })).sort((x, y) => y.score - x.score); }; }; };
const methods: Record<string, (set: BenchSet) => Search> = { 'words, as today': today, static: byMeaning('static'), own: byMeaning('own'), e5: byMeaning('e5'), qwen3: byMeaning('qwen3') };
const groups: Record<string, string[]> = { all: ['para_en', 'para_zh', 'en_zh', 'zh_en', 'exact'], para_zh: ['para_zh'], 'other language': ['en_zh', 'zh_en'] };
console.log('| both sets | first | in 10 | para_zh first | other language, in 10 |\n|---|---|---|---|---|');
const firsts = new Map<string, boolean[]>();
for (const [name, make] of Object.entries(methods)) {
  const got = sets.flatMap((set) => { const search = make(set); return set.queries.filter((q) => q.relevant.length > 0).map((q) => { const ids = search(q.query).slice(0, 10).map((h) => h.id); return { kind: q.kind, first: q.relevant.includes(ids[0]), ten: q.relevant.filter((id) => ids.includes(id)).length / q.relevant.length }; }); });
  firsts.set(name, got.map((g) => g.first));
  const first = (g: string): string => { const x = got.filter((y) => groups[g].includes(y.kind)); return pct(x.filter((y) => y.first).length, x.length); };
  const ten = (g: string): string => { const x = got.filter((y) => groups[g].includes(y.kind)); return pct(x.reduce((n, y) => n + y.ten, 0), x.length); };
  console.log(`| ${name} | ${first('all')} | ${ten('all')} | ${first('para_zh')} | ${ten('other language')} |`);
}
const [own, qwen] = [firsts.get('own')!, firsts.get('qwen3')!];
console.log(`first, of ${own.length}: only qwen3 right ${qwen.filter((x, i) => x && !own[i]).length}, only the chosen model right ${own.filter((x, i) => x && !qwen[i]).length}`);

for (const set of sets) {
  const answered = set.queries.filter((q) => q.relevant.length > 0);
  const shares = answered.filter((q) => q.relevant.some((id) => wordShare(contentWords(q.query), contentWords(set.memories.find((m) => m.id === id)!.content)) > 0));
  console.log(`set ${set.name}: ${answered.length - shares.length} of ${answered.length} questions share no content word with an answer`);
}

const e = openEncoder(join(BENCH_DIR, 'models', 'bekko-a8m'), 'figures');
const near = (a: string, b: string): number => cosine(e.embed(a), e.embed(b));
console.log('review on Thursday, review on Friday:', near("The user's review is on Thursday.", "The user's review is on Friday.").toFixed(2));
const v = vectors('own')!;
const same = sets[1].pairs.filter((p) => p.same).map((p) => cosine(v(p.a, 'memory'), v(p.b, 'memory'))).sort((a, b) => a - b);
console.log(`true duplicates of set B: middle ${same[same.length >> 1].toFixed(2)}, closest ${same.at(-1)!.toFixed(2)}`);

const ort = createRequire(join(BENCH_DIR, 'npm', 'package.json'))('onnxruntime-web');
ort.env.wasm.numThreads = 1;
const s = performance.now();
await ort.InferenceSession.create(readFileSync(join(BENCH_DIR, 'models', 'bekko-a8m', 'model.onnx')));
console.log(`onnxruntime-web, one thread, opening this model: ${((performance.now() - s) / 1000).toFixed(1)} s, peak memory so far ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`);
