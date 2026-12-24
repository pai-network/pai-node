// Several AI apps can start at the same moment, and each starts its own server process over the
// same database file. Every one of them has to get the store open, whether the file exists or not.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deriveKeys, randomBytes } from '../src/crypto.ts';
import { Store } from '../src/store.ts';

const OPENER = fileURLToPath(new URL('./fixtures/open-store.ts', import.meta.url));

function openTogether(path: string, keyHex: string, processes: number): Promise<string[]> {
  const startAt = Date.now() + 1500;
  return Promise.all(Array.from({ length: processes }, () => new Promise<string>((resolve) => {
    const child = spawn(process.execPath, [OPENER, path, keyHex, String(startAt)], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    child.on('close', (code, signal) => resolve(out || `no answer (exit ${code ?? signal}): ${err.split('\n').filter((l) => l && !/ExperimentalWarning|--trace-warnings/.test(l)).join(' ')}`));
  })));
}

describe('opening one store from several processes at once', () => {
  it('works when the database does not exist yet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pai-open-'));
    try {
      const key = Buffer.from(randomBytes(32)).toString('hex');
      for (let round = 0; round < 3; round++) {
        const results = await openTogether(join(dir, `new-${round}.db`), key, 8);
        assert.deepEqual(results, Array(8).fill('ok'), `round ${round}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('works when the database exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pai-open-'));
    try {
      const master = randomBytes(32);
      const path = join(dir, 'node.db');
      new Store(path, deriveKeys(master)).close();
      for (let round = 0; round < 3; round++) {
        const results = await openTogether(path, Buffer.from(master).toString('hex'), 8);
        assert.deepEqual(results, Array(8).fill('ok'), `round ${round}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
