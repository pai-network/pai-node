// A stand-in for the embedding model with the same structure as the published one: the same layers and
// sizes, with invented weights and a small invented vocabulary. It knows nothing about language. What it
// is for: the node's own encoder and tokenizer are checked against vectors and tokens that ONNX Runtime
// and Hugging Face's tokenizers worked out from this same model once (small-model.json, made by
// bench/make-small-model.ts), so that the tests need no download.
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ModelSpec, sha256File } from '../../src/meaning/model.ts';
import { buildVocab } from '../../src/meaning/vocab.ts';

export interface SmallModel {
  /** Text pieces in the order of their ids, after the four marks and the 256 bytes. */
  pieces: string[];
  /** What the reference implementations make of some texts. `vector` is base64 of 384 little-endian float32. */
  texts: { text: string; tokens: number[]; vector: string }[];
}

const JSON_FILE = new URL('./small-model.json', import.meta.url);
export const smallModel = (): SmallModel => JSON.parse(readFileSync(JSON_FILE, 'utf8')) as SmallModel;

/** Numbers between -1 and 1 that are the same on every machine. */
function numbers(seed: number, count: number): Float32Array {
  const out = new Float32Array(count);
  let a = seed;
  for (let i = 0; i < count; i++) {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    out[i] = ((t ^ (t >>> 14)) >>> 0) / 2147483648 - 1;
  }
  return out;
}

export interface Tensor { name: string; dims: number[]; type: 1 | 3; raw: Uint8Array }

/** Every tensor of the model, under the names the published file uses. */
export function smallTensors(rows: number): Tensor[] {
  let seed = 0;
  const float = (name: string, dims: number[], middle: number, spread: number): Tensor => {
    const v = numbers(++seed, dims.reduce((a, b) => a * b, 1)).map((x) => middle + spread * x);
    return { name, dims, type: 1, raw: new Uint8Array(v.buffer) };
  };
  const norm = (name: string): Tensor => float(name, [384], 1, 0.5);
  const table = Int8Array.from(numbers(++seed, rows * 384), (x) => Math.round(x * 127));
  return [
    { name: 'embeddings.tok_embeddings.weight', dims: [rows, 384], type: 3, raw: new Uint8Array(table.buffer) },
    float('static_small_embeddings.rowwise_scale', [rows, 1], 0.01, 0.005),
    norm('embeddings.norm.weight'), norm('final_norm.weight'),
    ...[1, 2, 3].map((l) => norm(`layers.${l}.attn_norm.weight`)), ...[0, 1, 2, 3].map((l) => norm(`layers.${l}.mlp_norm.weight`)),
    // The generated names of the published file, four to a layer. Large enough that every token looks at some others much more than at the rest.
    ...[[713, 734, 735, 736], [737, 756, 757, 758], [759, 778, 779, 780], [781, 800, 801, 802]].flatMap(([qkv, out, up, down]) => [
      float(`onnx::MatMul_${qkv}`, [384, 1152], 0, 0.15), float(`onnx::MatMul_${out}`, [384, 384], 0, 0.15),
      float(`onnx::MatMul_${up}`, [384, 2304], 0, 0.1), float(`onnx::MatMul_${down}`, [1152, 384], 0, 0.1),
    ]),
  ];
}

function varint(n: number): Uint8Array {
  const out: number[] = [];
  for (; n >= 128; n = Math.floor(n / 128)) out.push((n % 128) | 128);
  return Uint8Array.from([...out, n]);
}

/** One field of a protobuf message that holds bytes: another message, a text or numbers. */
export function field(number: number, ...parts: Uint8Array[]): Buffer {
  return Buffer.concat([varint(number * 8 + 2), varint(parts.reduce((n, p) => n + p.length, 0)), ...parts]);
}

/** A tensor as a graph's initializer: dims = 1, data_type = 2, name = 8, raw_data = 9. */
export function initializer(t: Tensor): Buffer {
  return field(5, ...t.dims.map((d) => Buffer.concat([varint(8), varint(d)])), Uint8Array.of(16, t.type), field(8, Buffer.from(t.name)), field(9, t.raw));
}

const MARKS = ['<pad>', '<eos>', '<bos>', '<unk>'];

/** A tokenizer.json with these pieces. The merges are every way to split a piece into two others, in the order of the pieces. */
export function tokenizerJson(pieces: string[]): string {
  const all = [...MARKS, ...Array.from({ length: 256 }, (_, b) => `<0x${b.toString(16).toUpperCase().padStart(2, '0')}>`), ...pieces];
  const known = new Set(pieces);
  const merges = pieces.flatMap((p) => {
    const c = [...p];
    return c.slice(1).map((_, i) => [c.slice(0, i + 1).join(''), c.slice(i + 1).join('')]).filter(([a, b]) => known.has(a) && known.has(b));
  });
  const mark = (id: number): object => ({ id, content: MARKS[id], single_word: false, lstrip: false, rstrip: false, normalized: false, special: true });
  const template = [{ SpecialToken: { id: '<bos>', type_id: 0 } }, { Sequence: { id: 'A', type_id: 0 } }, { SpecialToken: { id: '<eos>', type_id: 0 } }];
  return JSON.stringify({
    version: '1.0', truncation: null, padding: null, added_tokens: [0, 1, 2, 3].map(mark),
    normalizer: { type: 'Replace', pattern: { String: ' ' }, content: '\u2581' },
    pre_tokenizer: { type: 'Metaspace', replacement: '\u2581', prepend_scheme: 'always', split: true },
    post_processor: { type: 'TemplateProcessing', single: template, pair: template, special_tokens: { '<bos>': { id: '<bos>', ids: [2], tokens: ['<bos>'] }, '<eos>': { id: '<eos>', ids: [1], tokens: ['<eos>'] } } },
    decoder: null,
    model: { type: 'BPE', dropout: null, unk_token: '<unk>', continuing_subword_prefix: null, end_of_word_suffix: null, fuse_unk: true, byte_fallback: true, ignore_merges: false, vocab: Object.fromEntries(all.map((p, id) => [p, id])), merges },
  });
}

/** Writes the two files that a download would bring into `dir`, and says what an install has to find. */
export function writeSmallModel(dir: string, site = 'https://models.invalid'): ModelSpec {
  const { pieces } = smallModel();
  const [model, tokenizer, vocab] = ['model.onnx', 'tokenizer.json', 'vocab.bin'].map((n) => join(dir, n));
  writeFileSync(model, field(7, ...smallTensors(MARKS.length + 256 + pieces.length).map(initializer)));
  writeFileSync(tokenizer, tokenizerJson(pieces));
  buildVocab(tokenizer, vocab);
  const file = (path: string, name: string) => ({ name, bytes: statSync(path).size, sha256: sha256File(path) });
  const spec = {
    id: 'small-model', name: 'small model for tests', license: 'none', source: site,
    files: {
      model: { ...file(model, 'model.onnx'), url: `${site}/model.onnx` },
      tokenizer: { ...file(tokenizer, 'tokenizer.json'), url: `${site}/tokenizer.json` },
      vocab: file(vocab, 'vocab.bin'),
    },
  };
  rmSync(vocab);
  return spec;
}
