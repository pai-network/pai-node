// Chooses the ranking settings on set A alone, and prints what they give on both sets.
import { cosine } from '../src/meaning/embedder.ts';
import { contentWords, cut, type RankSettings, wordShare } from '../src/meaning/rank.ts';
import { today, vectors } from './evaluate.ts';
import { type BenchSet, HEAD, loadSet, noise, quality, row, type Search } from './metrics.ts';

const v = vectors(process.argv[2] ?? 'own')!;
type Part = { id: string; cos: number; share: number };
const parts = (set: BenchSet): Map<string, Part[]> => {
  const mem = set.memories.map((m) => ({ id: m.id, v: v(m.content, 'memory'), w: contentWords(`${m.content} ${m.category.replace(/[._]/g, ' ')}`) }));
  return new Map(set.queries.map((q) => { const qv = v(q.query, 'query'); const qw = contentWords(q.query); return [q.query, mem.map((m) => ({ id: m.id, cos: cosine(qv, m.v), share: wordShare(qw, m.w) }))]; }));
};
const search = (p: Map<string, Part[]>, s: RankSettings, meaning = true): Search => (q) =>
  cut(p.get(q)!.map((x) => ({ id: x.id, score: Math.max(meaning ? x.cos : 0, s.words * x.share) })).sort((a, b) => b.score - a.score), s);

const A = loadSet('a'); const B = loadSet('b');
const pa = parts(A); const pb = parts(B);
/** Finding the memory counts most; every ten memories handed over for nothing cost as much as three points of recall and rank. */
const worth = (s: RankSettings): number => { const q = quality(A.queries, search(pa, s)); const n = noise(A.queries, search(pa, s)); return q.mrr10 + q.recall10 - 0.006 * (n.irrelevantPerQuery + n.perEmptyQuery); };
const all: { s: RankSettings; w: number }[] = [];
for (const words of [0, 0.3, 0.4, 0.5, 0.6, 0.7]) for (const floor of [0.15, 0.2, 0.25, 0.3]) for (const within of [0.1, 0.15, 0.2, 0.25, 1]) all.push({ s: { words, floor, within }, w: worth({ words, floor, within }) });
all.sort((x, y) => y.w - x.w);
console.log('best on set A:'); for (const x of all.slice(0, 6)) console.log(JSON.stringify(x.s), x.w.toFixed(4));
console.log('best on set A for each weight of words:'); for (const w of [0, 0.3, 0.4, 0.5, 0.6, 0.7]) { const x = all.find((y) => y.s.words === w)!; console.log(JSON.stringify(x.s), x.w.toFixed(4)); }
const s = process.argv[3] ? { ...all[0].s, ...JSON.parse(process.argv[3]) } : all[0].s;
console.log('used below:', JSON.stringify(s));
for (const [title, set, p] of [['A', A, pa], ['B (held out)', B, pb]] as const) {
  console.log(`\nSet ${title}\n\n${HEAD}`);
  console.log(row('words, as today', set, today(set)));
  console.log(row('words that carry meaning, no model', set, search(p, { words: 1, floor: 0.01, within: 1 }, false)));
  console.log(row('meaning and words, chosen settings', set, search(p, s)));
}
