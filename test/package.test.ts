// The npm package: it must carry everything the built node reads at run time, and nothing it should not.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { NODE_VERSION } from '../src/server.ts';

const root = new URL('../', import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as { version: string; files: string[]; bin: Record<string, string>; scripts: Record<string, string>; engines: { node: string } };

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
    // And it starts from an empty dist, so that a file left by an older build cannot ship.
    assert.equal(pkg.scripts.prepack, 'node scripts/sync-protocol.mjs --check && node scripts/clean-dist.mjs && tsc -p tsconfig.build.json');
    assert.equal(pkg.engines.node, '>=24');
  });

  it('is named for the MCP Registry the same way in package.json and server.json', () => {
    const server = JSON.parse(readFileSync(new URL('server.json', root), 'utf8')) as { name: string; description: string; version: string; packages: { identifier: string; version: string; registryType: string }[] };
    assert.equal((pkg as unknown as { mcpName: string }).mcpName, server.name);
    assert.equal(server.name, 'io.github.pai-network/pai-node');
    assert.ok(server.description.length <= 100, 'the registry allows 100 characters');
    assert.deepEqual([server.version, server.packages.length, server.packages[0]!.registryType, server.packages[0]!.identifier, server.packages[0]!.version], [pkg.version, 1, 'npm', (pkg as unknown as { name: string }).name, pkg.version]);
  });

  it('has one version: the node reports the one the package carries', () => {
    assert.equal(NODE_VERSION, pkg.version);
    const desktop = JSON.parse(readFileSync(new URL('desktop/package.json', root), 'utf8')) as { version: string };
    assert.equal(desktop.version, pkg.version);
  });
});
