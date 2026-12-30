// Checks the node's own encoder against the reference implementations: Hugging Face's tokenizers
// (token by token) and ONNX Runtime (the finished vector, and how long each takes).
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { cosine } from '../src/meaning/embedder.ts';
import { openEncoder } from '../src/meaning/encoder.ts';
import { buildVocab } from '../src/meaning/vocab.ts';
import { loadSet } from './metrics.ts';
import { BENCH_DIR, openTransformer, TRANSFORMERS } from './onnx-embedder.ts';

const dir = join(BENCH_DIR, 'models', 'bekko-a8m');
const tokenizerJson = join(dir, 'tokenizer.json');
if (!existsSync(join(dir, 'vocab.bin'))) buildVocab(tokenizerJson, join(dir, 'vocab.bin'));
const { Tokenizer } = createRequire(join(BENCH_DIR, 'npm', 'package.json'))('@huggingface/tokenizers');
const json = JSON.parse(readFileSync(tokenizerJson, 'utf8'));

// The merges say nothing the vocabulary does not.
const vocab = json.model.vocab as Record<string, number>;
const merges = new Set((json.model.merges as [string, string][]).map((m) => m.join('\0')));
let splits = 0;
for (const p of Object.keys(vocab)) { const c = [...p]; for (let i = 1; i < c.length; i++) { const a = c.slice(0, i).join(''); const b = c.slice(i).join(''); if (a in vocab && b in vocab) { splits++; if (!merges.has(`${a}\0${b}`)) throw new Error('a split that is no merge'); } } }
console.log(`merges: ${merges.size} in the file, ${splits} ways to split a piece into two pieces, all of them merges`);

const texts = ['a', 'b'].flatMap((n) => { const s = loadSet(n); return [...s.memories.map((m) => m.content), ...s.queries.map((q) => q.query), ...s.pairs.flatMap((p) => [p.a, p.b])]; });
const odd = ['Café naïve ÅNGSTRÖM résumé', '全角ＡＢＣ　１２３，标点。「引号」', 'emoji 😀👍🏽 test', 'İstanbul STRASSE ß ﬁ', 'x'.repeat(120), '한국어 문장', 'ひらがな カタカナ が ガ', '𠮷野家 𪚥', "don't re-enter $5.00 a+b=c ~`^|", 'नमस्ते दुनिया', 'مرحبا بالعالم', '®©™ № ½', 'a\u0301e\u0301', 'ZL4QVX-7/12:30', '\u{10FFFD}\u{E000}'];
const long = Array.from({ length: 12 }, (_, i) => texts[i * 7]).join(' ');
const own = openEncoder(dir, 'check');
const reference = new Tokenizer(json, {});
let wrong = 0;
for (const t of [...texts, ...odd, long]) {
  const a = own.tokens(t).join(' ');
  const b = (reference.encode(t).ids as number[]).join(' ');
  if (a !== b) { wrong++; console.log('DIFF', JSON.stringify(t.slice(0, 60)), '\n own', a.slice(0, 200), '\n ref', b.slice(0, 200)); }
}
console.log(`tokenizer: ${texts.length + odd.length + 1} texts, ${wrong} different`);

const ort = await openTransformer(TRANSFORMERS.a8m, 1);
const sample = [...texts.filter((_, i) => i % 4 === 0), ...odd, long];
for (const t of sample.slice(0, 20)) { own.embed(t); await ort.embed(t, 'memory'); }
let least = 1; let mine = 0; let theirs = 0; let tokens = 0;
for (const t of sample) {
  const t0 = performance.now(); const a = own.embed(t); const t1 = performance.now(); const b = await ort.embed(t, 'memory'); const t2 = performance.now();
  mine += t1 - t0; theirs += t2 - t1; tokens += own.tokens(t).length;
  least = Math.min(least, cosine(a, b));
}
console.log(`vectors: ${sample.length} texts (longest ${own.tokens(long).length} tokens), least cosine to ONNX Runtime ${least.toFixed(7)}`);
console.log(`time per text (mean ${(tokens / sample.length).toFixed(0)} tokens): own ${(mine / sample.length).toFixed(1)} ms, ONNX Runtime WebAssembly with one thread ${(theirs / sample.length).toFixed(1)} ms`);
process.exit(wrong === 0 && least > 0.9999 ? 0 : 1);
