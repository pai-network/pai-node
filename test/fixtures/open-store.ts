// Opens the store at argv[2] with the master key in argv[3] (hex), once the time in argv[4] has come,
// and prints "ok" or the error. Used by concurrent-open.test.ts to open one file from several processes at once.
import { deriveKeys } from '../../src/crypto.ts';
import { Store } from '../../src/store.ts';

const [, , path, keyHex, startAt] = process.argv;
const wait = Number(startAt) - Date.now();
if (wait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
try {
  const store = new Store(path, deriveKeys(Buffer.from(keyHex, 'hex')));
  store.close();
  process.stdout.write('ok');
} catch (err) {
  process.stdout.write(`error: ${(err as Error).message}`);
}
