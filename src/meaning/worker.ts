// Works out missing vectors on a thread of its own, with its own connection to the store, and ends.
// See `Meaning.keepUp` for why this never happens on the thread that answers an agent.
import { workerData } from 'node:worker_threads';
import type { DerivedKeys } from '../crypto.ts';
import { Store } from '../store.ts';
import { Meaning } from './meaning.ts';
import { MODEL, openModel } from './model.ts';

export interface FillOrder {
  home: string;
  db: string;
  /** This thread is part of the process that already holds them. */
  keys: DerivedKeys;
}

const { home, db, keys } = workerData as FillOrder;
const store = new Store(db, keys);
const meaning = new Meaning(store, MODEL.id, () => openModel(home));
try {
  await meaning.fill();
} finally {
  meaning.close();
  store.close();
}
