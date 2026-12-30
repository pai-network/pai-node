// How strict a search should be: what the floor and the cut below the best result cost in memories found, and save in memories handed over for nothing.
import { cosine } from '../src/meaning/embedder.ts';
import { vectors } from './evaluate.ts';
import { type BenchSet, loadSet, noise, pct, quality, type Search } from './metrics.ts';

const v = vectors(process.argv[2] ?? 'own')!;
const table = (set: BenchSet) => new Map(set.queries.map((q) => [q.query, set.memories.map((m) => ({ id: m.id, score: cosine(v(q.query, 'query'), v(m.content, 'memory')) })).sort((a, b) => b.score - a.score)]));
const sets = ['a', 'b'].map((n) => { const s = loadSet(n); return { s, t: table(s) }; });
console.log('| floor (cosine) | within of best | A: recall@10 | hit@1 | wrong per query | when nothing fits | B: recall@10 | hit@1 | wrong per query | when nothing fits | silent when nothing fits |\n|---|---|---|---|---|---|---|---|---|---|---|');
for (const floor of [0.15, 0.2, 0.25, 0.3, 0.35]) for (const within of [1, 0.25, 0.2, 0.15, 0.1]) {
  const cells = sets.map(({ s, t }) => {
    const search: Search = (q) => { const r = t.get(q)!; return r.filter((h) => h.score >= floor && h.score >= r[0].score - within); };
    const q = quality(s.queries, search); const n = noise(s.queries, search);
    return [pct(q.recall10), pct(q.hit1), n.irrelevantPerQuery.toFixed(1), n.perEmptyQuery.toFixed(1), pct(n.emptyAnsweredEmpty)];
  });
  console.log(`| ${floor} | ${within === 1 ? 'no cut' : within} | ${cells[0].slice(0, 4).join(' | ')} | ${cells[1].join(' | ')} |`);
}
// Of the pairs in a store of ordinary, all different memories, how many would the owner be asked about?
for (const { s } of sets) {
  const cos: number[] = [];
  for (let i = 0; i < s.memories.length; i++) for (let j = 0; j < i; j++) cos.push(cosine(v(s.memories[i].content, 'memory'), v(s.memories[j].content, 'memory')));
  console.log(`set ${s.name}: ${cos.length} pairs of different memories; at or above 0.55: ${cos.filter((c) => c >= 0.55).length}, 0.6: ${cos.filter((c) => c >= 0.6).length}, 0.65: ${cos.filter((c) => c >= 0.65).length}, 0.7: ${cos.filter((c) => c >= 0.7).length}, 0.75: ${cos.filter((c) => c >= 0.75).length}`);
}
