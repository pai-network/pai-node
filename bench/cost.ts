// What the encoder costs one process: the time to open it, its memory, and the time per text by length.
import { join } from 'node:path';
import { openEncoder } from '../src/meaning/encoder.ts';
import { BENCH_DIR } from './onnx-embedder.ts';

const dir = process.argv[2] ?? join(BENCH_DIR, 'models', 'bekko-a8m');
const mb = (x: number): number => Math.round(x / 1e6);
globalThis.gc?.();
const before = process.memoryUsage().rss;
const t0 = performance.now();
const e = openEncoder(dir, 'cost');
const opened = performance.now() - t0;
const t1 = performance.now();
e.embed('first text');
const first = performance.now() - t1;
const words = 'The user prefers a quiet table by the window and orders oat milk coffee in the morning before work'.split(' ');
const zh = '用户早上上班前喜欢坐在靠窗安静的位置喝一杯燕麦奶咖啡然后再去公司开会';
const rows: Record<string, number> = {};
for (let i = 0; i < 40; i++) e.embed(words.slice(0, 8).join(' '));
for (const [name, text] of Object.entries({ 'query, 4 words': words.slice(0, 4).join(' '), 'memory, 19 words': words.join(' '), 'memory, 35 Chinese characters': zh, 'longest memory, 500 Chinese characters': zh.repeat(15).slice(0, 500) })) {
  const t: number[] = [];
  for (let i = 0; i < (text.length > 200 ? 5 : 25); i++) { const s = performance.now(); e.embed(text); t.push(performance.now() - s); }
  t.sort((a, b) => a - b);
  rows[`${name} (${e.tokens(text).length} tokens)`] = +t[t.length >> 1].toFixed(1);
}
globalThis.gc?.();
console.log(JSON.stringify({ open_ms: +opened.toFixed(0), first_text_ms: +first.toFixed(0), memory_added_mb: mb(process.memoryUsage().rss - before), peak_rss_mb: Math.round(process.resourceUsage().maxRSS / 1024), ms_per_text: rows }, null, 1));
