// The threads of search by meaning. The model never runs on the thread that answers an agent or the
// owner's page: that thread would stand still for as long, and an agent could tell from the pause
// that something was accepted which it may not read.
//
//   fill      works out the vectors that are missing, with its own connection to the store, and ends
//   answer    keeps the model open and works out the vectors of the texts it is sent
//   install   downloads or copies the model, checks it, and ends
//
// `answer` and `fill` are two threads, not one: a caller's question must not have to wait for the
// vector of a memory the caller may not read.
import { existsSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import type { DerivedKeys } from '../crypto.ts';
import { Store } from '../store.ts';
import { embedOrThrow } from './embedder.ts';
import type { Encoder } from './encoder.ts';
import { Meaning } from './meaning.ts';
import { installModel, ModelError, type ModelSpec, openModel } from './model.ts';

/** What a thread is started with. It belongs to the process that already holds the keys. */
export type Order =
  | { task: 'fill'; home: string; spec: ModelSpec; db: string; keys: DerivedKeys }
  | { task: 'answer'; home: string; spec: ModelSpec }
  | { task: 'install'; home: string; spec: ModelSpec; from?: string };

export type Question = { id: number; texts: string[] };
/** `file` names the model file that made the vectors (`fileIdentity`). Without vectors, the model could not be used. */
export type Answer = { id: number; vectors?: Float32Array[]; file?: string };
/** How far an install is, and at the end whether it put a model there (false: it was already there) or what went wrong. */
export type InstallNews = { bytes: number } | { installed: boolean } | { problem: string };

const order = workerData as Order;

if (order.task === 'fill') {
  if (!existsSync(order.db)) process.exit(); // The home was moved away. Opening it would make a new, empty one.
  const store = new Store(order.db, order.keys);
  const meaning = new Meaning(store, order.spec.id, () => openModel(order.home, order.spec));
  try {
    await meaning.fill();
  } finally {
    meaning.close();
    store.close();
  }
} else if (order.task === 'answer') {
  let model: Encoder | undefined;
  parentPort!.on('message', ({ id, texts }: Question) => {
    let answer: Answer = { id };
    try {
      if (model && !model.current()) {
        model.close();
        model = undefined;
      }
      model ??= openModel(order.home, order.spec);
      if (model) answer = { id, vectors: texts.map((t) => embedOrThrow(model!, t)), file: model.file };
    } catch {
      try { model?.close(); } catch { /* its file is already closed */ }
      model = undefined;
    }
    parentPort!.postMessage(answer);
  });
} else {
  const stop = new AbortController();
  parentPort!.on('message', () => stop.abort());
  const say = (news: InstallNews): void => parentPort!.postMessage(news);
  const { model, tokenizer } = order.spec.files;
  let bytes = 0;
  let said = 0;
  try {
    const installed = await installModel(order.home, {
      spec: order.spec,
      signal: stop.signal,
      ...(order.from !== undefined && { from: order.from }),
      onProgress(more) {
        bytes += more;
        if (bytes < model.bytes + tokenizer.bytes && performance.now() - said < 200) return;
        said = performance.now();
        say({ bytes });
      },
    });
    say({ installed });
  } catch (err) {
    say({ problem: err instanceof ModelError ? err.message : 'The model could not be installed.' });
  }
  parentPort!.close();
}
