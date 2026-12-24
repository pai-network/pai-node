// The test sets and the measures. A set is written by an author who saw neither the code nor the other set.
import { readFileSync } from 'node:fs';

export interface BenchMemory { id: string; lang: 'en' | 'zh'; category: string; content: string }
export interface BenchQuery { id: string; kind: string; query: string; relevant: string[] }
export interface BenchPair { id: string; kind: string; a: string; b: string; same: boolean }
export interface BenchSet { name: string; memories: BenchMemory[]; queries: BenchQuery[]; pairs: BenchPair[] }

export function loadSet(name: string): BenchSet {
  return JSON.parse(readFileSync(new URL(`./data/set-${name}.json`, import.meta.url), 'utf8')) as BenchSet;
}

/** Returns the ids of the memories a method returns for a query, best first, with their scores. */
export type Search = (query: string) => { id: string; score: number }[];

export interface Quality { n: number; hit1: number; hit3: number; recall10: number; mrr10: number }

export const KINDS = ['para_en', 'para_zh', 'en_zh', 'zh_en', 'exact'];

/** hit@1, hit@3, recall@10 and MRR@10 over the queries that have an answer. */
export function quality(queries: BenchQuery[], search: Search): Quality {
  const q = queries.filter((x) => x.relevant.length > 0);
  let hit1 = 0; let hit3 = 0; let recall = 0; let mrr = 0;
  for (const x of q) {
    const got = search(x.query).slice(0, 10).map((h) => h.id);
    const first = got.findIndex((id) => x.relevant.includes(id));
    if (first === 0) hit1++;
    if (first >= 0 && first < 3) hit3++;
    if (first >= 0) mrr += 1 / (first + 1);
    recall += x.relevant.filter((id) => got.includes(id)).length / x.relevant.length;
  }
  const n = q.length || 1;
  return { n: q.length, hit1: hit1 / n, hit3: hit3 / n, recall10: recall / n, mrr10: mrr / n };
}

/** How much a search hands over that was not asked for: results per query that has no answer, and the share of such queries that get none. */
export function noise(queries: BenchQuery[], search: Search): { perEmptyQuery: number; emptyAnsweredEmpty: number; irrelevantPerQuery: number } {
  const none = queries.filter((x) => x.relevant.length === 0).map((x) => search(x.query).slice(0, 10).length);
  const some = queries.filter((x) => x.relevant.length > 0).map((x) => search(x.query).slice(0, 10).filter((h) => !x.relevant.includes(h.id)).length);
  const mean = (a: number[]): number => a.reduce((s, x) => s + x, 0) / (a.length || 1);
  return { perEmptyQuery: mean(none), emptyAnsweredEmpty: none.filter((x) => x === 0).length / (none.length || 1), irrelevantPerQuery: mean(some) };
}

export const pct = (x: number): string => (100 * x).toFixed(0).padStart(3);

export function row(name: string, set: BenchSet, search: Search): string {
  const parts = KINDS.map((k) => { const q = quality(set.queries.filter((x) => x.kind === k), search); return `${pct(q.hit1)}/${pct(q.recall10)}`; });
  const all = quality(set.queries, search);
  const n = noise(set.queries, search);
  return `| ${name} | ${parts.join(' | ')} | ${pct(all.hit1)} | ${pct(all.hit3)} | ${pct(all.recall10)} | ${all.mrr10.toFixed(3)} | ${n.irrelevantPerQuery.toFixed(1)} | ${n.perEmptyQuery.toFixed(1)} | ${pct(n.emptyAnsweredEmpty)} |`;
}

export const HEAD = `| method | ${KINDS.map((k) => `${k} hit@1/recall@10`).join(' | ')} | hit@1 | hit@3 | recall@10 | MRR@10 | wrong per query | returned when nothing fits | says nothing when nothing fits |\n|${'---|'.repeat(KINDS.length + 8)}`;
