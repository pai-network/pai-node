// Can the closeness of two sentences tell "the same fact in other words" from "another fact"?
//   node bench/pairs.ts
import { cosine } from '../src/meaning/embedder.ts';
import { vectors } from './evaluate.ts';
import { loadSet } from './metrics.ts';

const SAME = ['same_en', 'same_zh', 'same_cross'];
const DIFF = ['diff_negated', 'diff_value', 'diff_who', 'diff_topic'];
for (const model of ['static', 'own', 'e5', 'qwen3']) {
  const v = vectors(model);
  if (!v) continue;
  const score = (name: string) => loadSet(name).pairs.map((p) => ({ ...p, cos: cosine(v(p.a, 'memory'), v(p.b, 'memory')) }));
  const A = score('a');
  const B = score('b');
  const share = (set: typeof A, kind: string, t: number): string => { const k = set.filter((p) => p.kind === kind); return `${Math.round((100 * k.filter((p) => p.cos >= t).length) / k.length)}%`; };
  console.log(`\n${model}: share of pairs at or above the threshold (threshold from set A, shares on set B)\n| set A: same facts found | threshold | ${[...SAME, ...DIFF].join(' | ')} |\n|${'---|'.repeat(9)}`);
  const same = A.filter((p) => p.same).map((p) => p.cos).sort((a, b) => b - a);
  for (const want of [0.5, 0.7, 0.8, 0.9, 0.95]) {
    const t = same[Math.ceil(want * same.length) - 1];
    console.log(`| ${want * 100}% | ${t.toFixed(3)} | ${[...SAME, ...DIFF].map((k) => share(B, k, t)).join(' | ')} |`);
  }
  // The strictest threshold that lets through no different pair at all.
  const clean = Math.max(...A.filter((p) => !p.same).map((p) => p.cos));
  console.log(`A threshold above every different pair of set A (${clean.toFixed(3)}) finds ${SAME.map((k) => `${k} ${share(B, k, clean)}`).join(', ')} of set B`);
}
