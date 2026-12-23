// The npm package: it must carry everything the built node reads at run time, and nothing it should not.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const root = new URL('../', import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as { files: string[]; bin: Record<string, string>; scripts: Record<string, string>; engines: { node: string } };

describe('the npm package', () => {
  it('ships the built code and the folders that code reads next to itself', () => {
    // dist/protocol.js reads ../protocol, dist/ui.js reads ../ui (src/protocol.ts, src/ui.ts).
    for (const needed of ['dist', 'ui', 'protocol']) assert.ok(pkg.files.includes(needed), needed);
    for (const listed of pkg.files) assert.ok(listed === 'dist' || existsSync(new URL(listed, root)), `${listed} is listed but does not exist`);
  });

  it('leaves out sources, tests, the SDKs and the desktop app', () => {
    for (const out of ['src', 'test', 'sdk', 'desktop', 'scripts', '.github']) assert.ok(!pkg.files.some((f) => f === out || f.startsWith(`${out}/`)), out);
  });

  it('points every command at a built file, and builds from the vendored protocol copy when packed', () => {
    for (const [name, path] of Object.entries(pkg.bin)) assert.match(path, /^dist\/[\w/]+\.js$/, name);
    // Packing must not pull a newer protocol from a sibling folder: it only verifies the copy in the repository.
    assert.equal(pkg.scripts.prepack, 'node scripts/sync-protocol.mjs --check && tsc -p tsconfig.build.json');
    assert.equal(pkg.engines.node, '>=24');
  });
});
