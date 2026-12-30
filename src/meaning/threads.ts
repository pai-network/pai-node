// Starts and talks to the threads of worker.ts.
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { DerivedKeys } from '../crypto.ts';
import { MODEL_FILE } from './encoder.ts';
import type { MeaningThreads, Worked } from './meaning.ts';
import { isInstalled, modelDir, type ModelSpec } from './model.ts';
import { fileIdentity } from './onnx-file.ts';
import type { Answer, InstallNews, Order, Question } from './worker.ts';

/** The model's thread is ended when nobody has asked it for this long. Starting it again takes about 0.2 s. */
const IDLE_MS = 5 * 60_000;
/** A thread that has not answered for this long is given up. The longest text takes about 2 s on an M4. */
const STUCK_MS = 30_000;
/** How long an install that was told to stop may take over it. Checking a file cannot be interrupted, and takes about a second. */
const STOP_MS = 5_000;

function start(order: Order): Worker {
  const thread = new Worker(new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js', import.meta.url), { workerData: order });
  thread.on('error', () => undefined); // Whoever started it hears of its end.
  return thread;
}

/** The two threads that serve a node's store: one that answers, one that fills. Neither keeps the process alive by itself. */
export function threadsFor(home: string, db: string, keys: DerivedKeys, spec: ModelSpec, limits: { idleMs?: number; stuckMs?: number } = {}): MeaningThreads {
  const file = join(modelDir(home, spec), MODEL_FILE);
  let thread: Worker | undefined;
  let timer: NodeJS.Timeout | undefined;
  let last = 0;
  const waiting = new Map<number, (worked: Worked | undefined) => void>();

  function close(): void {
    clearTimeout(timer);
    const old = thread;
    thread = undefined;
    for (const answer of waiting.values()) answer(undefined);
    waiting.clear();
    void old?.terminate();
  }

  function open(): Worker {
    const opened = start({ task: 'answer', home, spec });
    opened.on('message', ({ id, vectors, file: made }: Answer) => {
      waiting.get(id)?.(vectors && { vectors, current: () => made !== undefined && fileIdentity(file) === made });
      waiting.delete(id);
      rest();
    });
    opened.on('exit', () => { if (thread === opened) close(); });
    return opened;
  }

  /** While somebody waits, the thread keeps the process alive and may take a while. Afterwards it is let go in time. */
  function rest(): void {
    clearTimeout(timer);
    timer = setTimeout(close, waiting.size > 0 ? limits.stuckMs ?? STUCK_MS : limits.idleMs ?? IDLE_MS);
    timer.unref();
    if (waiting.size > 0) thread?.ref();
    else thread?.unref();
  }

  return {
    async work(texts) {
      if (!isInstalled(home, spec)) return undefined; // On, but the model is not here: after a restore, for example.
      try {
        thread ??= open();
      } catch {
        return undefined; // The system has no threads left.
      }
      const id = ++last;
      return new Promise((answer) => {
        waiting.set(id, answer);
        thread!.postMessage({ id, texts } satisfies Question);
        // One more question does not give a thread that is stuck on an earlier one more time.
        if (waiting.size === 1) rest();
      });
    },
    fill(done) {
      if (!isInstalled(home, spec)) return done();
      const filling = start({ task: 'fill', home, spec, db, keys });
      filling.on('exit', done);
      filling.unref();
    },
    close,
  };
}

/** How an install ended: `installed` is false if an intact model was already there. */
export type Installed = { installed: boolean } | { problem: string };

export interface Installing {
  ended: Promise<Installed>;
  /** Stops it, and waits until what it brought so far is removed, or until it is clear that the thread hangs. */
  stop(): Promise<void>;
}

/** Installs the model on a thread, because checking it takes a second or two. */
export function installOnThread(home: string, spec: ModelSpec, from: string | undefined, onBytes: (bytes: number) => void): Installing {
  let result: Installed = { problem: 'The model could not be installed.' };
  const thread = start({ task: 'install', home, spec, ...(from !== undefined && { from }) });
  thread.on('message', (news: InstallNews) => {
    if ('bytes' in news) onBytes(news.bytes);
    else result = news;
  });
  const ended = new Promise<Installed>((resolve) => { thread.on('exit', () => resolve(result)); });
  return {
    ended,
    async stop() {
      thread.postMessage('stop');
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, STOP_MS); });
      await Promise.race([ended, late.then(() => { void thread.terminate(); })]);
      clearTimeout(timer);
    },
  };
}
