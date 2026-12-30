// Makes test/fixtures/small-model.json: the vocabulary of the tests' invented model, and what the reference
// implementations make of a few texts with it. Needed again only if test/fixtures/small-model.ts changes.
//   PAI_BENCH_DIR=... node bench/make-small-model.ts
// The graph is the published model's own; only its numbers are replaced by the invented ones.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { field, initializer, type SmallModel, smallTensors, tokenizerJson } from '../test/fixtures/small-model.ts';
import { BENCH_DIR } from './onnx-embedder.ts';
import { normalize } from '../src/meaning/embedder.ts';

// Invented sentences. The pieces come from them, the texts below also hold characters they do not have.
const SENTENCES = [
  'The user drinks black coffee in the morning and tea in the afternoon.', 'The user has a dog called Biscuit and walks it before breakfast.',
  'The user prefers the window seat on the train and the aisle on a plane.', 'The user is learning to play the cello and practises after dinner.',
  '用户早上喝咖啡，下午喝茶。', '用户养了一条狗，早饭前带它散步。', '用户坐火车喜欢靠窗的座位。', '用户在学大提琴，晚饭后练习。',
];
const TEXTS = [
  'The user drinks coffee.', 'What does the user drink before breakfast?', '用户早上喝什么？', 'Der Hund heißt Biscuit 🐕, naïve café №7', 'x', '早饭前 walks 狗 on the train',
  'aaaaaaaaaaaaaaaaaaaa', "don't re-enter 12:30 — ZL4QVX-7", [...SENTENCES, ...SENTENCES].join(' '),
];

const words = SENTENCES.flatMap((s) => s.split(' ').map((w) => `\u2581${w}`));
const pieces = [...new Set(words.join(''))].sort();
const count = new Map<string, number>();
for (const w of words) { const c = [...w]; for (let n = 2; n <= 6; n++) for (let i = 0; i + n <= c.length; i++) { const p = c.slice(i, i + n).join(''); count.set(p, (count.get(p) ?? 0) + 1); } }
const known = new Set(pieces);
const often = [...count].filter(([, n]) => n >= 2).sort(([a, n], [b, m]) => [...a].length - [...b].length || m - n || (a < b ? -1 : 1)).map(([p]) => p);
for (const p of often) { const c = [...p]; if (c.slice(1).some((_, i) => known.has(c.slice(0, i + 1).join('')) && known.has(c.slice(i + 1).join('')))) { pieces.push(p); known.add(p); } }

// A run of one letter can be joined in more than one way: the leftmost pair goes first.
if (!known.has('aa')) pieces.push('aa');

/** The published file with other tensors. ModelProto.graph = 7, GraphProto.initializer = 5; everything else is copied. */
function withTensors(file: Buffer, tensors: Buffer[]): Buffer {
  const read = (at: number): [number, number] => { let v = 0; for (let i = 0, k = 1; ; i++, k *= 128) { v += (file[at + i] & 127) * k; if (file[at + i] < 128) return [v, at + i + 1]; } };
  const split = (from: number, to: number) => {
    const out: { field: number; whole: Buffer; from: number; to: number }[] = [];
    for (let at = from; at < to;) {
      const [tag, a] = read(at);
      const [value, b] = read(a);
      const end = tag % 8 === 2 ? b + value : tag % 8 === 0 ? b : a + (tag % 8 === 1 ? 8 : 4);
      out.push({ field: Math.floor(tag / 8), whole: file.subarray(at, end), from: b, to: end });
      at = end;
    }
    return out;
  };
  return Buffer.concat(split(0, file.length).map((m) => (m.field !== 7 ? m.whole : field(7, ...split(m.from, m.to).filter((g) => g.field !== 5).map((g) => g.whole), ...tensors))));
}

const require = createRequire(join(BENCH_DIR, 'npm', 'package.json'));
const { Tokenizer } = require('@huggingface/tokenizers');
const ort = require('onnxruntime-web');
ort.env.wasm.numThreads = 1;
const tensors = smallTensors(260 + pieces.length);
const session = await ort.InferenceSession.create(new Uint8Array(withTensors(readFileSync(join(BENCH_DIR, 'models/bekko-a8m/model.onnx')), tensors.map(initializer))), { executionProviders: ['wasm'] });
const tokenizer = new Tokenizer(JSON.parse(tokenizerJson(pieces)), {});
const texts: SmallModel['texts'] = [];
for (const text of TEXTS) {
  const tokens = tokenizer.encode(text).ids as number[];
  const ints = (f: (id: number) => number): unknown => new ort.Tensor('int64', BigInt64Array.from(tokens, (id) => BigInt(f(id))), [1, tokens.length]);
  const out = await session.run({ input_ids: ints((id) => id), attention_mask: ints(() => 1) });
  const direct = out.sentence_embedding;
  const hidden = direct ?? out.last_hidden_state ?? out.token_embeddings ?? out[session.outputNames[0]];
  const v = new Float32Array(384);
  (hidden.data as Float32Array).forEach((x, i) => { v[i % 384] += x; });
  normalize(v);
  texts.push({ text, tokens, vector: Buffer.from(v.buffer).toString('base64') });
}
writeFileSync(new URL('../test/fixtures/small-model.json', import.meta.url), `${JSON.stringify({ pieces, texts } satisfies SmallModel)}\n`);
console.log(`${pieces.length} pieces, ${texts.length} texts of ${texts.map((t) => t.tokens.length).join(', ')} tokens`);
