// The Node path written into a launch configuration must survive an upgrade of Node (src/app.ts, stableRuntime).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, it } from 'node:test';
import { stableRuntime } from '../src/app.ts';

describe('the Node path in a launch configuration', () => {
  // As a package manager lays it out: the real file in a folder named after the version, a link on PATH.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pai-runtime-')));
  const versioned = join(root, 'Cellar', 'node', '24.1.0', 'bin');
  const bin = join(root, 'bin');
  const other = join(root, 'other');
  for (const dir of [versioned, bin, other]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(versioned, 'node'), '');
  symlinkSync(join(versioned, 'node'), join(bin, 'node'));
  writeFileSync(join(other, 'node'), '');

  it('is the path on PATH when that is the running Node', () => {
    assert.equal(stableRuntime(join(versioned, 'node'), [other, bin].join(delimiter), 'node'), join(bin, 'node'));
  });

  it('is the resolved path when PATH holds a different Node, or none', () => {
    assert.equal(stableRuntime(join(versioned, 'node'), other, 'node'), join(versioned, 'node'));
    assert.equal(stableRuntime(join(versioned, 'node'), undefined, 'node'), join(versioned, 'node'));
    assert.equal(stableRuntime(join(versioned, 'node'), ['', '.', 'relative/bin'].join(delimiter), 'node'), join(versioned, 'node'));
  });

  it('is left alone outside that layout, where a link on PATH may be the one that moves', () => {
    // A version manager: the real file under a lasting folder, and a per-shell link folder first on PATH.
    const lasting = join(root, 'node-versions', 'v24.1.0', 'installation', 'bin');
    const perShell = join(root, 'multishells', '123_456', 'bin');
    for (const dir of [lasting, perShell]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(lasting, 'node'), '');
    symlinkSync(join(lasting, 'node'), join(perShell, 'node'));
    assert.equal(stableRuntime(join(lasting, 'node'), perShell, 'node'), join(lasting, 'node'));
  });

  it('is what it was given when that file does not exist', () => {
    assert.equal(stableRuntime(join(root, 'gone', 'node'), bin, 'node'), join(root, 'gone', 'node'));
  });
});
