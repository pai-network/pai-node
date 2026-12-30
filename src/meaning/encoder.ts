// The embedding model itself, in plain TypeScript: a 4-layer ModernBERT encoder (hidden size 384,
// 6 heads, 7.7 million active parameters), read from the published .onnx file. No ONNX runtime and
// no native code: bench/check-encoder.ts compares its vectors with ONNX Runtime's.
//
// The 98 MB table of token vectors stays in the file; only the rows of the tokens at hand are read.
// The rest of the model, 31 MB, is held in memory while the model is open.
import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { type Embedder, normalize } from './embedder.ts';
import { floats, identityOf, tensors, TokenTable } from './onnx-file.ts';
import { Vocab } from './vocab.ts';

const HIDDEN = 384;
const HEADS = 6;
const HEAD = HIDDEN / HEADS;
const INNER = 1152;
const LAYERS = 4;
const EPS = 1e-5;
/** Layers 0 and 3 look at the whole text, the others at 64 tokens to each side. */
const GLOBAL_EVERY = 3;
const WINDOW = 64;
const THETA = 160_000;
/** The rest of a longer text is not read. Only a text full of characters that no piece has gets there: 500 Chinese characters are about 310 tokens. */
const MAX_TOKENS = 512;

/** A weight matrix, stored so that each output is the product of the input with one contiguous row. */
interface Matrix { from: number; to: number; w: Float32Array }

/** `w` is given as the file has it, [from][to]. */
function matrix(w: Float32Array, from: number, to: number): Matrix {
  const t = new Float32Array(w.length);
  for (let i = 0; i < from; i++) for (let o = 0; o < to; o++) t[o * from + i] = w[i * to + o];
  return { from, to, w: t };
}

/** y = x · M for `n` rows. Four outputs at a time, which keeps the processor's units busy. */
function multiply(x: Float32Array, n: number, m: Matrix, y: Float32Array): void {
  const { from, to, w } = m;
  for (let t = 0; t < n; t++) {
    const xs = t * from;
    const ys = t * to;
    for (let o = 0; o < to; o += 4) {
      const r0 = o * from;
      const r1 = r0 + from;
      const r2 = r1 + from;
      const r3 = r2 + from;
      let a = 0; let b = 0; let c = 0; let d = 0;
      for (let i = 0; i < from; i++) {
        const v = x[xs + i];
        a += v * w[r0 + i];
        b += v * w[r1 + i];
        c += v * w[r2 + i];
        d += v * w[r3 + i];
      }
      y[ys + o] = a; y[ys + o + 1] = b; y[ys + o + 2] = c; y[ys + o + 3] = d;
    }
  }
}

/** Layer normalization with a scale and no offset. `out` may be `x`. */
function layerNorm(x: Float32Array, n: number, scale: Float32Array, out: Float32Array): void {
  for (let t = 0; t < n; t++) {
    const s = t * HIDDEN;
    let mean = 0;
    for (let i = 0; i < HIDDEN; i++) mean += x[s + i];
    mean /= HIDDEN;
    let variance = 0;
    for (let i = 0; i < HIDDEN; i++) { const d = x[s + i] - mean; variance += d * d; }
    const f = 1 / Math.sqrt(variance / HIDDEN + EPS);
    for (let i = 0; i < HIDDEN; i++) out[s + i] = (x[s + i] - mean) * f * scale[i];
  }
}

/** x times the normal distribution's cumulative function: GELU. erf is formula 7.1.26 of Abramowitz and Stegun, which is off by at most 1.5e-7. */
function gelu(x: number): number {
  const z = Math.abs(x) * Math.SQRT1_2;
  const t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return 0.5 * x * (1 + (x < 0 ? -erf : erf));
}

interface Layer { attnNorm?: Float32Array; qkv: Matrix; out: Matrix; mlpNorm: Float32Array; up: Matrix; down: Matrix }

export class Encoder implements Embedder {
  readonly id: string;
  readonly dims = HIDDEN;
  /** The two files this was read from (`identityOf`). */
  readonly files: string;
  private readonly paths: [string, string];
  private readonly vocab: Vocab;
  private readonly table: TokenTable;
  private readonly inputNorm: Float32Array;
  private readonly finalNorm: Float32Array;
  private readonly layers: Layer[];
  private readonly cos: Float32Array;
  private readonly sin: Float32Array;

  constructor(id: string, modelPath: string, vocabPath: string) {
    this.id = id;
    this.paths = [modelPath, vocabPath];
    // First: if a file is replaced while they are read, `current` says so.
    this.files = identityOf(...this.paths);
    this.table = new TokenTable(modelPath);
    let fd: number | undefined;
    try {
      this.vocab = new Vocab(vocabPath);
      if (this.table.rows !== this.vocab.size || this.table.dims !== HIDDEN) throw new Error('The vocabulary does not belong to this model');
      const from = fd = openSync(modelPath, 'r');
      const all = new Map(tensors(from).map((t) => [t.name, t]));
      const read = (name: string, ...dims: number[]): Float32Array => {
        const t = all.get(name);
        if (!t || t.dims.join() !== dims.join()) throw new Error('The model file is not the expected model');
        return floats(from, t);
      };
      // The matrices have generated names; their numbers follow the order in which the layers use them.
      const names = [...all.keys()].filter((n) => n.startsWith('onnx::MatMul_')).sort((a, b) => Number(a.slice(13)) - Number(b.slice(13)));
      if (names.length !== 4 * LAYERS) throw new Error('The model file is not the expected model');
      this.inputNorm = read('embeddings.norm.weight', HIDDEN);
      this.finalNorm = read('final_norm.weight', HIDDEN);
      this.layers = Array.from({ length: LAYERS }, (_, l) => ({
        ...(l > 0 && { attnNorm: read(`layers.${l}.attn_norm.weight`, HIDDEN) }),
        qkv: matrix(read(names[4 * l], HIDDEN, 3 * HIDDEN), HIDDEN, 3 * HIDDEN),
        out: matrix(read(names[4 * l + 1], HIDDEN, HIDDEN), HIDDEN, HIDDEN),
        mlpNorm: read(`layers.${l}.mlp_norm.weight`, HIDDEN),
        up: matrix(read(names[4 * l + 2], HIDDEN, 2 * INNER), HIDDEN, 2 * INNER),
        down: matrix(read(names[4 * l + 3], INNER, HIDDEN), INNER, HIDDEN),
      }));
    } catch (err) {
      this.table.close();
      throw err;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    // The rotation of each pair of numbers at each position.
    const half = HEAD / 2;
    this.cos = new Float32Array(MAX_TOKENS * half);
    this.sin = new Float32Array(MAX_TOKENS * half);
    for (let p = 0; p < MAX_TOKENS; p++) for (let i = 0; i < half; i++) {
      const angle = p / THETA ** ((2 * i) / HEAD);
      this.cos[p * half + i] = Math.cos(angle);
      this.sin[p * half + i] = Math.sin(angle);
    }
  }

  tokens(text: string): number[] {
    const all = this.vocab.encode(text);
    return all.length <= MAX_TOKENS ? all : [...all.slice(0, MAX_TOKENS - 1), all[all.length - 1]];
  }

  embed(text: string): Float32Array {
    const ids = this.tokens(text);
    const n = ids.length;
    const x = new Float32Array(n * HIDDEN);
    ids.forEach((id, t) => this.table.add(id, x.subarray(t * HIDDEN, (t + 1) * HIDDEN)));
    layerNorm(x, n, this.inputNorm, x);
    const normed = new Float32Array(n * HIDDEN);
    const qkv = new Float32Array(n * 3 * HIDDEN);
    const mixed = new Float32Array(n * HIDDEN);
    const added = new Float32Array(n * HIDDEN);
    const wide = new Float32Array(n * 2 * INNER);
    const gated = new Float32Array(n * INNER);
    this.layers.forEach((layer, l) => {
      if (layer.attnNorm) layerNorm(x, n, layer.attnNorm, normed);
      else normed.set(x);
      multiply(normed, n, layer.qkv, qkv);
      this.attend(qkv, n, l % GLOBAL_EVERY === 0 ? n : WINDOW, mixed);
      multiply(mixed, n, layer.out, added);
      for (let i = 0; i < x.length; i++) x[i] += added[i];
      layerNorm(x, n, layer.mlpNorm, normed);
      multiply(normed, n, layer.up, wide);
      for (let t = 0; t < n; t++) {
        const s = t * 2 * INNER;
        for (let i = 0; i < INNER; i++) gated[t * INNER + i] = gelu(wide[s + i]) * wide[s + INNER + i];
      }
      multiply(gated, n, layer.down, added);
      for (let i = 0; i < x.length; i++) x[i] += added[i];
    });
    layerNorm(x, n, this.finalNorm, x);
    const mean = new Float32Array(HIDDEN);
    for (let t = 0; t < n; t++) for (let i = 0; i < HIDDEN; i++) mean[i] += x[t * HIDDEN + i];
    return normalize(mean);
  }

  /** Every token gathers from the others within reach what its question asks for, in 6 heads. */
  private attend(qkv: Float32Array, n: number, reach: number, out: Float32Array): void {
    const half = HEAD / 2;
    const row = 3 * HIDDEN;
    // Questions and keys are rotated by their position.
    for (let t = 0; t < n; t++) for (let h = 0; h < 2 * HEADS; h++) {
      const s = t * row + h * HEAD;
      for (let i = 0; i < half; i++) {
        const c = this.cos[t * half + i];
        const d = this.sin[t * half + i];
        const a = qkv[s + i];
        const b = qkv[s + half + i];
        qkv[s + i] = a * c - b * d;
        qkv[s + half + i] = b * c + a * d;
      }
    }
    out.fill(0, 0, n * HIDDEN);
    const weights = new Float64Array(n);
    const scale = 1 / Math.sqrt(HEAD);
    for (let h = 0; h < HEADS; h++) for (let t = 0; t < n; t++) {
      const q = t * row + h * HEAD;
      const first = Math.max(0, t - reach);
      const last = Math.min(n - 1, t + reach);
      let top = -Infinity;
      for (let u = first; u <= last; u++) {
        const k = u * row + HIDDEN + h * HEAD;
        let dot = 0;
        for (let i = 0; i < HEAD; i++) dot += qkv[q + i] * qkv[k + i];
        weights[u] = dot * scale;
        if (weights[u] > top) top = weights[u];
      }
      let total = 0;
      for (let u = first; u <= last; u++) total += (weights[u] = Math.exp(weights[u] - top));
      const o = t * HIDDEN + h * HEAD;
      for (let u = first; u <= last; u++) {
        const f = weights[u] / total;
        const v = u * row + 2 * HIDDEN + h * HEAD;
        for (let i = 0; i < HEAD; i++) out[o + i] += f * qkv[v + i];
      }
    }
  }

  /** Whether both files are still the ones this was read from. */
  current(): boolean {
    return identityOf(...this.paths) === this.files;
  }

  close(): void {
    this.table.close();
  }
}

export const MODEL_FILE = 'model.onnx';
export const VOCAB_FILE = 'vocab.bin';

export function openEncoder(dir: string, id: string): Encoder {
  return new Encoder(id, join(dir, MODEL_FILE), join(dir, VOCAB_FILE));
}
