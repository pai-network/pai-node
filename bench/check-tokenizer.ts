// Checks this node's own tokenizer and model reader against the reference implementations:
// Hugging Face's tokenizers (token by token) and ONNX Runtime (the finished vector).
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { cosine, normalize } from '../src/meaning/embedder.ts';
import { openStaticModel } from './static-model.ts';
import { WordPiece } from './wordpiece.ts';
import { loadSet } from './metrics.ts';
import { BENCH_DIR } from './onnx-embedder.ts';

const require = createRequire(join(BENCH_DIR, 'npm', 'package.json'));
const { Tokenizer } = require('@huggingface/tokenizers');
const ort = require('onnxruntime-web');
const dir = join(BENCH_DIR, 'models', 'bekko-static');
const json = JSON.parse(readFileSync(join(dir, 'tokenizer.json'), 'utf8'));
const reference = new Tokenizer(json, {});
const own = new WordPiece(json);

const texts = ['a', 'b'].flatMap((n) => { const s = loadSet(n); return [...s.memories.map((m) => m.content), ...s.queries.map((q) => q.query), ...s.pairs.flatMap((p) => [p.a, p.b])]; });
texts.push('Café naïve ÅNGSTRÖM résumé', '全角ＡＢＣ　１２３，标点。「引号」', 'emoji 😀👍🏽 test', 'tab\tnew\nline', 'İstanbul STRASSE ß ﬁ', 'x'.repeat(120), '한국어 문장', 'ひらがな カタカナ が ガ', '𠮷野家 𪚥', "don't re-enter $5.00 a+b=c <tag> ~`^|", 'zero\u200bwidth\u00adsoft', 'नमस्ते दुनिया', 'مرحبا بالعالم', '', '   ', '®©™ № ½', 'a\u0301e\u0301');
let wrong = 0;
for (const t of texts) {
  const a = own.encode(t).join(' ');
  const b = (reference.encode(t, { add_special_tokens: false }).ids as number[]).join(' ');
  if (a !== b) { wrong++; console.log('DIFF', JSON.stringify(t.slice(0, 60)), '\n own', a.slice(0, 200), '\n ref', b.slice(0, 200)); }
}
console.log(`tokenizer: ${texts.length} texts, ${wrong} different`);

const model = openStaticModel(dir);
const session = await ort.InferenceSession.create(new Uint8Array(readFileSync(join(dir, 'model_int8_dim512.onnx'))), { executionProviders: ['wasm'] });
let least = 1;
for (const t of texts.slice(0, 300)) {
  const ids = own.encode(t);
  const n = ids.length;
  const out = await session.run({ input_ids: new ort.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, n]), attention_mask: new ort.Tensor('int64', new BigInt64Array(n).fill(1n), [1, n]) });
  least = Math.min(least, cosine(normalize(Float32Array.from(out.sentence_embedding.data)), model.embed(t)));
}
console.log(`vectors: 300 texts, least cosine to ONNX Runtime ${least.toFixed(7)}`);
process.exit(wrong === 0 && least > 0.99999 ? 0 : 1);
