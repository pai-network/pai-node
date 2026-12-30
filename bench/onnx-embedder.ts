// Runs the transformer models of the comparison with ONNX Runtime's WebAssembly build.
// For the bench only: these packages live next to the models (PAI_BENCH_DIR), not in the node's dependencies.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { normalize } from '../src/meaning/embedder.ts';

/** Where the models, the vectors and the reference packages are. Outside the repository: see bench/README.md. */
export const BENCH_DIR = process.env.PAI_BENCH_DIR ?? '';
if (!BENCH_DIR) throw new Error('Set PAI_BENCH_DIR to the folder made by bench/fetch.sh.');
const require = createRequire(pathToFileURL(join(BENCH_DIR, 'npm', 'package.json')));

export interface AsyncEmbedder {
  name: string;
  embed(text: string, role: 'query' | 'memory'): Promise<Float32Array>;
}

export interface TransformerSpec {
  name: string;
  dir: string;
  /** Text put before a query, and before a memory, as the model card asks. */
  query: string;
  memory: string;
  pooling: 'mean' | 'last';
}

export const TRANSFORMERS: Record<string, TransformerSpec> = {
  a8m: { name: 'bekko-embedding-v1-a8m', dir: 'bekko-a8m', query: '', memory: '', pooling: 'mean' },
  e5: { name: 'multilingual-e5-small int8', dir: 'e5-small', query: 'query: ', memory: 'passage: ', pooling: 'mean' },
  qwen3: {
    name: 'Qwen3-Embedding-0.6B int8', dir: 'qwen3', memory: '', pooling: 'last',
    query: 'Instruct: Given a search query, retrieve the facts about the user that answer it\nQuery:',
  },
};

export async function openTransformer(spec: TransformerSpec, threads: number): Promise<AsyncEmbedder> {
  const ort = require('onnxruntime-web');
  const { Tokenizer } = require('@huggingface/tokenizers');
  ort.env.wasm.numThreads = threads;
  const dir = join(BENCH_DIR, 'models', spec.dir);
  const tokenizer = new Tokenizer(JSON.parse(readFileSync(join(dir, 'tokenizer.json'), 'utf8')), {});
  const session = await ort.InferenceSession.create(new Uint8Array(readFileSync(join(dir, 'model.onnx'))), { executionProviders: ['wasm'] });
  const inputs: string[] = session.inputNames;
  const meta: any[] = session.inputMetadata ?? [];
  const embed = async (text: string, role: 'query' | 'memory'): Promise<Float32Array> => {
    const ids: number[] = tokenizer.encode((role === 'query' ? spec.query : spec.memory) + text).ids;
    const n = ids.length;
    const feeds: Record<string, unknown> = {};
    const ints = (f: (i: number) => number): unknown => new ort.Tensor('int64', BigInt64Array.from({ length: n }, (_, i) => BigInt(f(i))), [1, n]);
    for (const name of inputs) {
      if (name === 'input_ids') feeds[name] = ints((i) => ids[i]);
      else if (name === 'attention_mask') feeds[name] = ints(() => 1);
      else if (name === 'position_ids') feeds[name] = ints((i) => i);
      else if (name === 'token_type_ids') feeds[name] = ints(() => 0);
      else if (name.startsWith('past_key_values')) {
        const shape = (meta.find((m) => m.name === name)?.shape ?? []) as (number | string)[];
        const dims = shape.length === 4 ? shape.map((d, i) => (i === 0 ? 1 : typeof d === 'number' ? d : 0)) : [1, 16, 0, 64];
        feeds[name] = new ort.Tensor('float32', new Float32Array(0), dims);
      }
    }
    const out = await session.run(feeds);
    const direct = out.sentence_embedding;
    if (direct) return normalize(Float32Array.from(direct.data as Float32Array));
    const hidden = out.last_hidden_state ?? out.token_embeddings ?? out[session.outputNames[0]];
    const d = hidden.dims[2] as number;
    const data = hidden.data as Float32Array;
    const v = new Float32Array(d);
    if (spec.pooling === 'last') v.set(data.subarray((n - 1) * d, n * d));
    else for (let t = 0; t < n; t++) for (let i = 0; i < d; i++) v[i] += data[t * d + i];
    return normalize(v);
  };
  return { name: spec.name, embed };
}
