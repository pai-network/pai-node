// Ranking a search (spec 5.4: ranking is up to the node).
//
// The score of a memory is a function of the query and of that memory alone. No word statistics,
// ranks or averages are taken over the store, so a score cannot carry information about a memory
// the caller may not read. Which results are cut off depends on the best result as well, and the
// caller sees that one: only memories the caller may read ever get this far (node.ts, `search`).

/** Words that say nothing about what is asked. "The user" and 用户 are in nearly every memory. */
const EMPTY = new Set(('a an and any are as at be been by can did do does for from had has have he her his how i in is it its me my of on or our she so that the their them they this to '
  + 'user users was we were what when where which who whom whose why will with would you your 用户 他的 她的 什么 怎么 哪个 哪些 哪里 是否 有没 没有 多少 几点 时候 的是 是什').split(' '));

const HAN = /\p{Script=Han}/u;

/** The words of a text that carry meaning; for Chinese, each pair of neighbouring characters. */
export function contentWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const [run] of text.toLowerCase().matchAll(/\p{Script=Han}+|[\p{L}\p{N}]+/gu)) {
    if (HAN.test(run)) {
      const chars = [...run];
      if (chars.length === 1) out.add(run);
      for (let i = 0; i + 1 < chars.length; i++) if (!EMPTY.has(chars[i] + chars[i + 1])) out.add(chars[i] + chars[i + 1]);
    } else if (!EMPTY.has(run)) out.add(run);
  }
  return out;
}

/** The share of the query's words that a memory has, 0 to 1. */
export function wordShare(query: Set<string>, memory: Set<string>): number {
  if (query.size === 0) return 0;
  let found = 0;
  for (const w of query) if (memory.has(w)) found++;
  return found / query.size;
}

export interface RankSettings {
  /** What a memory scores that has every word of the query, however far its meaning seems. */
  words: number;
  /** The least score of a result. */
  floor: number;
  /** How far below the best result a result may be. */
  within: number;
}

/**
 * `floor` and `within` were chosen on test set A alone (bench/settings.ts). They belong to this model:
 * another one needs its own. `words` changes nothing on the test sets once every memory has its vector.
 * It is there for a memory that has none yet, and for what stands only in a key, a category or `value`.
 */
export const RANK: RankSettings = { words: 0.6, floor: 0.2, within: 0.15 };

/** The score of a memory: its closeness in meaning, or its share of the query's words if that says more. */
export function score(closeness: number, share: number, s: RankSettings = RANK): number {
  return Math.round(Math.min(1, Math.max(0, closeness, s.words * share)) * 1000) / 1000;
}

/** Two memories at least this close are shown to the owner as "about the same thing" (bench/pairs.ts). */
export const NEAR = 0.6;

/** Drops the results below the floor and far below the best one. `hits` is sorted, best first. */
export function cut<T extends { score: number }>(hits: T[], s: RankSettings = RANK): T[] {
  const least = Math.max(s.floor, (hits[0]?.score ?? 0) - s.within);
  return hits.filter((h) => h.score >= least);
}
