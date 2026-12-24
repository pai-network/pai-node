// Where the embedding model comes from, and putting it on this computer.
//
// The node never fetches it by itself. The owner turns search by meaning on, sees the model's name,
// size, license and address first, and only then is it downloaded. Each file is pinned to one
// revision and must have exactly the hash below; a file that does not is deleted unread. The files
// hold numbers and a word list. Nothing in them is executed.
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { Embedder } from './embedder.ts';
import { MODEL_FILE, openEncoder, VOCAB_FILE } from './encoder.ts';
import { buildVocab } from './vocab.ts';

export interface ModelFile {
  name: string;
  url: string;
  bytes: number;
  sha256: string;
}

export interface ModelSpec {
  /** Stored with every vector. Another model, or another revision whose vectors differ, needs another id. */
  id: string;
  name: string;
  license: string;
  source: string;
  files: { model: ModelFile; tokenizer: ModelFile };
}

const REVISION = 'https://huggingface.co/hotchpotch/bekko-embedding-v1-a8m/resolve/c721113d59a1d91b447450324f51c4b3332c924a';

export const MODEL: ModelSpec = {
  id: 'bekko-a8m-v1',
  name: 'bekko-embedding-v1-a8m',
  license: 'MIT',
  source: 'https://huggingface.co/hotchpotch/bekko-embedding-v1-a8m',
  files: {
    model: { name: MODEL_FILE, url: `${REVISION}/onnx/model.onnx`, bytes: 130_099_079, sha256: '96d8cc6199e96357b21b2fb12f6d7ffd2d4abc7b182fe94b5468fbd6dc819af7' },
    tokenizer: { name: 'tokenizer.json', url: `${REVISION}/tokenizer.json`, bytes: 34_363_442, sha256: '8bd47075711f75a143d1b78e01a41cc65c1c591b00d3cfeffc23db07adce1392' },
  },
};

export class ModelError extends Error {}

export function sha256File(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    for (let n = readSync(fd, buf, 0, buf.length, null); n > 0; n = readSync(fd, buf, 0, buf.length, null)) hash.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

export function modelDir(home: string, spec: ModelSpec = MODEL): string {
  return join(home, 'models', spec.id);
}

export function isInstalled(home: string, spec: ModelSpec = MODEL): boolean {
  const dir = modelDir(home, spec);
  try {
    return statSync(join(dir, MODEL_FILE)).size === spec.files.model.bytes && existsSync(join(dir, VOCAB_FILE));
  } catch {
    return false;
  }
}

function check(path: string, file: ModelFile): void {
  if (statSync(path).size !== file.bytes || sha256File(path) !== file.sha256) throw new ModelError(`${file.name} is not the expected file. Nothing was installed.`);
}

async function download(file: ModelFile, target: string, get: typeof fetch, onProgress?: (bytes: number) => void): Promise<void> {
  // The request says nothing about the user, the node or its version.
  const res = await get(file.url, { headers: { 'user-agent': 'pai-node' } });
  if (!res.ok || !res.body) throw new ModelError(`${file.name} could not be downloaded (HTTP ${res.status}).`);
  const fd = openSync(target, 'w', 0o600);
  let bytes = 0;
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += chunk.length;
      if (bytes > file.bytes) throw new ModelError(`${file.name} is larger than expected. Nothing was installed.`);
      writeSync(fd, chunk);
      onProgress?.(chunk.length);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Puts the model into `home`: downloads it, or copies it from a folder that
 * holds the two files (`from`), checks both hashes, and makes the vocabulary
 * file. Everything happens in a folder of its own that is renamed at the end,
 * so a model is either there completely or not at all.
 */
export async function installModel(home: string, opts: { from?: string; spec?: ModelSpec; fetch?: typeof fetch; onProgress?: (bytes: number) => void } = {}): Promise<void> {
  const spec = opts.spec ?? MODEL;
  if (isInstalled(home, spec)) return;
  const dir = modelDir(home, spec);
  const staging = `${dir}.new`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    for (const file of [spec.files.tokenizer, spec.files.model]) {
      const target = join(staging, file.name);
      if (opts.from !== undefined) copyFileSync(join(opts.from, file.name), target);
      else await download(file, target, opts.fetch ?? fetch, opts.onProgress);
      check(target, file);
    }
    buildVocab(join(staging, spec.files.tokenizer.name), join(staging, VOCAB_FILE));
    rmSync(join(staging, spec.files.tokenizer.name));
    rmSync(dir, { recursive: true, force: true });
    renameSync(staging, dir);
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    if (err instanceof ModelError) throw err;
    throw new ModelError(opts.from !== undefined ? `The model could not be copied from ${opts.from}.` : 'The model could not be downloaded. Check the connection and try again: nothing was changed.');
  }
}

export function removeModel(home: string, spec: ModelSpec = MODEL): void {
  rmSync(modelDir(home, spec), { recursive: true, force: true });
}

/** Opens the installed model, or returns undefined if it is not there or cannot be read. */
export function openModel(home: string, spec: ModelSpec = MODEL): Embedder | undefined {
  if (!isInstalled(home, spec)) return undefined;
  try {
    return openEncoder(modelDir(home, spec), spec.id);
  } catch {
    return undefined;
  }
}
