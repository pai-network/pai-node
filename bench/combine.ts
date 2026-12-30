// The way meaning and words were combined in the comparison of the models (evaluate.ts). The node itself uses src/meaning/rank.ts.
export interface RankSettings { low: number; high: number; words: number; floor: number }

export function combine(share: number, cos: number, s: RankSettings): number {
  const near = Math.min(1, Math.max(0, (cos - s.low) / (s.high - s.low)));
  const word = Math.min(1, share) * s.words;
  return near + word - near * word;
}
