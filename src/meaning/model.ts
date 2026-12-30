// Where the embedding model comes from, and putting it on this computer.
//
// The node never fetches it by itself. The owner turns search by meaning on, sees the model's name,
// size, license and address first, and only then is it downloaded. Each file is pinned to one
// revision and must have exactly the hash below; a file that does not is deleted unread. The files
// hold numbers and a word list. Nothing in them is executed.
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, createReadStream, createWriteStream, fsyncSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { type Encoder, MODEL_FILE, openEncoder, VOCAB_FILE } from './encoder.ts';
import { fileIdentity } from './onnx-file.ts';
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
  /** `vocab` is made here from `tokenizer`, always byte for byte the same (vocab.ts). */
  files: { model: ModelFile; tokenizer: ModelFile; vocab: Omit<ModelFile, 'url'> };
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
    vocab: { name: VOCAB_FILE, bytes: 5_053_074, sha256: 'd8ee554e030f655e05946724b07271840cb7c0e21a694a97e5879761f24b9dae' },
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

type Sized = Pick<ModelFile, 'name' | 'bytes' | 'sha256'>;
const kept = (spec: ModelSpec): Sized[] => [spec.files.model, spec.files.vocab];

/** Whether both files are there with their right size. Quick: asked whenever the model is opened. */
export function isInstalled(home: string, spec: ModelSpec = MODEL): boolean {
  return kept(spec).every((f) => { try { return statSync(join(modelDir(home, spec), f.name)).size === f.bytes; } catch { return false; } });
}

/** Names the two installed files. Another model, or one written over, has another name. Undefined if they are not there. */
export function installedAs(home: string, spec: ModelSpec = MODEL): string | undefined {
  return isInstalled(home, spec) ? kept(spec).map((f) => fileIdentity(join(modelDir(home, spec), f.name))).join(' ') : undefined;
}

/** Whether both files can be read and are exactly the expected ones. Takes a moment. */
export function isIntact(home: string, spec: ModelSpec = MODEL): boolean {
  return isInstalled(home, spec) && kept(spec).every((f) => { try { return sha256File(join(modelDir(home, spec), f.name)) === f.sha256; } catch { return false; } });
}

function check(folder: string, file: Sized): void {
  const path = join(folder, file.name);
  chmodSync(path, 0o600); // A copy has the mode of its source, which may be read-only.
  if (statSync(path).size !== file.bytes || sha256File(path) !== file.sha256) throw new ModelError(`${file.name} is not the expected file. Nothing was installed.`);
  // On the disk before the folder gets its name: a power cut must not leave a model that only looks complete.
  const fd = openSync(path, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Folders of installs that never finished: `installModel` makes one of its own each time. */
function leftovers(home: string, spec: ModelSpec): string[] {
  const dir = modelDir(home, spec);
  try {
    return readdirSync(dirname(dir)).filter((n) => n.startsWith(`${spec.id}.new-`)).map((n) => join(dirname(dir), n));
  } catch {
    return [];
  }
}

/** When something in the folder was last written, the pieces of a long download included. */
function lastWrite(dir: string): number {
  return Math.max(...[dir, ...readdirSync(dir).map((n) => join(dir, n))].map((p) => statSync(p).mtimeMs));
}

/** Removes what an install left behind whose process ended in the middle. A younger folder may belong to one that is still at work. */
export function removeLeftovers(home: string, spec: ModelSpec = MODEL): void {
  for (const old of leftovers(home, spec)) try { if (Date.now() - lastWrite(old) > 60 * 60 * 1000) rmSync(old, { recursive: true, force: true }); } catch { /* it is gone */ }
}

async function download(file: ModelFile, target: string, get: typeof fetch, onProgress?: (bytes: number) => void, signal?: AbortSignal): Promise<void> {
  // The request says nothing about the user, the node or its version.
  const res = await get(file.url, { headers: { 'user-agent': 'pai-node' }, ...(signal && { signal }) })
    .catch(() => { signal?.throwIfAborted(); throw new ModelError('The model could not be downloaded. Check the connection and try again: nothing was changed.'); });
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
  } finally {
    closeSync(fd);
  }
}

/** Copies a piece at a time, so that `signal` can stop it. */
async function copy(from: string, to: string, file: ModelFile, onProgress?: (bytes: number) => void, signal?: AbortSignal): Promise<void> {
  try {
    const source = statSync(from);
    // A pipe, for example, might never end.
    if (!source.isFile() || source.size !== file.bytes) throw new ModelError(`${file.name} is not the expected file. Nothing was installed.`);
    const counted = async function* (pieces: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
      for await (const piece of pieces) {
        onProgress?.(piece.length);
        yield piece;
      }
    };
    await pipeline(createReadStream(from, { highWaterMark: 1 << 20 }), counted, createWriteStream(to, { mode: 0o600 }), { ...(signal && { signal }) });
  } catch (err) {
    if (err instanceof ModelError) throw err;
    throw new ModelError(`Cannot copy ${from} (${(err as NodeJS.ErrnoException).code ?? 'unexpected error'}). Nothing was changed.`);
  }
}

/**
 * Puts the model into `home`: downloads it, or copies it from a folder that
 * holds the two files (`from`), checks both hashes, and makes the vocabulary
 * file. Everything happens in a folder that belongs to this call alone and is
 * renamed at the end, so a model is either there completely or not at all. A
 * model that is there but damaged is replaced. `signal` stops it; what it
 * brought so far is removed. Returns false if the model was already there.
 */
export async function installModel(home: string, opts: { from?: string; spec?: ModelSpec; fetch?: typeof fetch; onProgress?: (bytes: number) => void; signal?: AbortSignal } = {}): Promise<boolean> {
  const spec = opts.spec ?? MODEL;
  if (isIntact(home, spec)) return false;
  const dir = modelDir(home, spec);
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  removeLeftovers(home, spec);
  const staging = mkdtempSync(`${dir}.new-`);
  try {
    for (const file of [spec.files.tokenizer, spec.files.model]) {
      if (opts.from !== undefined) await copy(join(opts.from, file.name), join(staging, file.name), file, opts.onProgress, opts.signal);
      else await download(file, join(staging, file.name), opts.fetch ?? fetch, opts.onProgress, opts.signal);
      opts.signal?.throwIfAborted();
      check(staging, file);
    }
    buildVocab(join(staging, spec.files.tokenizer.name), join(staging, VOCAB_FILE));
    check(staging, spec.files.vocab);
    rmSync(join(staging, spec.files.tokenizer.name));
    if (isIntact(home, spec)) return false; // Another install was faster.
    rmSync(dir, { recursive: true, force: true });
    renameSync(staging, dir);
    return true;
  } catch (err) {
    if (opts.signal?.aborted) throw new ModelError('Stopped. Nothing was installed.');
    if (isIntact(home, spec)) return false;
    if (err instanceof ModelError) throw err;
    throw new ModelError(`The model could not be installed (${(err as NodeJS.ErrnoException).code ?? 'unexpected error'}). Nothing was changed.`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Removes the model, and what installs that never finished left behind. */
export function removeModel(home: string, spec: ModelSpec = MODEL): void {
  for (const dir of [modelDir(home, spec), ...leftovers(home, spec)]) rmSync(dir, { recursive: true, force: true });
}

/** Opens the installed model, or returns undefined if it is not there or cannot be read. */
export function openModel(home: string, spec: ModelSpec = MODEL): Encoder | undefined {
  if (!isInstalled(home, spec)) return undefined;
  try {
    return openEncoder(modelDir(home, spec), spec.id);
  } catch {
    return undefined;
  }
}
