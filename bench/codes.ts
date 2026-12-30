// Codes that look alike: serial numbers, flights, call signs. Can the right one be found among sixty?
import { join } from 'node:path';
import { cosine } from '../src/meaning/embedder.ts';
import { openEncoder } from '../src/meaning/encoder.ts';
import { contentWords, wordShare } from '../src/meaning/rank.ts';
import { BENCH_DIR } from './onnx-embedder.ts';

let seed = 7;
const r = (n: number): number => { seed = (seed * 48271) % 2147483647; return seed % n; };
const letter = (): string => 'ABCDEFGHJKLMNPQRSTUVWXYZ'[r(24)];
const code = (): string => `${letter()}${letter()}${1000 + r(9000)}`;
const things = ['bike lock', 'camera', 'router', 'washing machine', 'laptop', 'boiler'];
const all = Array.from({ length: 60 }, (_, i) => { const c = code(); return { c, text: i % 2 ? `The serial number of the user's ${things[i % 6]} is ${c}.` : `用户的${['行李箱', '相机', '路由器', '洗衣机', '电脑', '热水器'][i % 6]}编号是${c}。` }; });
const e = openEncoder(join(BENCH_DIR, 'models', 'bekko-a8m'), 'codes');
const mem = all.map((m) => ({ ...m, v: e.embed(m.text), w: contentWords(m.text) }));
for (const words of [0, 0.05, 0.1, 0.15, 0.2, 0.3]) {
  let first = 0;
  for (const m of mem) {
    const qv = e.embed(m.c); const qw = contentWords(m.c);
    const best = mem.map((x) => ({ x, s: cosine(qv, x.v) + words * wordShare(qw, x.w) })).sort((a, b) => b.s - a.s)[0];
    if (best.x === m) first++;
  }
  console.log(`weight of words ${words}: the right code comes first for ${first} of ${mem.length}`);
}
