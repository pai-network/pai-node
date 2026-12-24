// The built-in default relay is not in service yet (DEFAULT_RELAY_LIVE). A node that names it and has
// nothing to do with devices sends it nothing; a node on any other relay, or one whose owner has
// started to pair a device, registers its inbox as before.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RELAY, DEFAULT_RELAY_LIVE } from '../src/certificate.ts';
import { Link } from '../src/link/link.ts';
import { LinkWorker } from '../src/link/worker.ts';
import { makeNode } from './helpers.ts';

function counted(): { fetch: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const f = ((input: Parameters<typeof fetch>[0]) => {
    urls.push(String(input instanceof Request ? input.url : input));
    return Promise.reject(new Error('no network in this test'));
  }) as typeof fetch;
  return { fetch: f, urls };
}

describe('a node on the default relay before that relay is in service', () => {
  it('ships with the default relay marked as not in service', () => {
    // When this changes, the Devices page and this silence both end: see docs/RELEASING.md.
    assert.equal(DEFAULT_RELAY_LIVE, false);
  });

  it('sends nothing while it has no device, no invitation and nothing to send', async () => {
    const t = makeNode();
    t.owner.setupRecovery({ env: {} });
    assert.equal(t.owner.certificate()!.relay, DEFAULT_RELAY);
    const net = counted();
    const worker = new LinkWorker(new Link(t.owner), t.node, { fetch: net.fetch, devMap: new Map() });
    for (let i = 0; i < 3; i++) {
      const report = await worker.tick();
      // Active and quiet: not "another process holds the link", and not a problem.
      assert.deepEqual([report.active, report.quiet, report.problem], [true, true, undefined]);
      assert.deepEqual(worker.lastReport(), report);
      t.advance(11 * 60_000);
    }
    assert.deepEqual(net.urls, []);
    await worker.stop();
  });

  it('reaches the relay once the owner starts to pair a device', async () => {
    const t = makeNode();
    t.owner.setupRecovery({ env: {} });
    const link = new Link(t.owner);
    const net = counted();
    const worker = new LinkWorker(link, t.node, { fetch: net.fetch, devMap: new Map() });
    await worker.tick();
    assert.equal(net.urls.length, 0);
    link.createInvite('qr');
    assert.equal(link.idle(), false);
    const report = await worker.tick();
    assert.deepEqual([report.active, report.problem], [true, 'unreachable']);
    assert.ok(net.urls.length > 0 && net.urls.every((u) => u.startsWith(`${DEFAULT_RELAY}/v1/inboxes/`)), net.urls.join(' '));
    await worker.stop();
  });

  it('asks afresh after a move from another relay to the default one', async () => {
    const t = makeNode();
    const { recoveryKey } = t.owner.setupRecovery({ relay: 'https://relay.example', env: {} });
    const link = new Link(t.owner);
    const net = counted();
    // The first relay answers, so this process has an inbox registered there.
    const answering = ((input: Parameters<typeof fetch>[0]) => { net.urls.push(String(input)); return Promise.resolve(new Response(null, { status: 204 })); }) as typeof fetch;
    const worker = new LinkWorker(link, t.node, { fetch: answering, devMap: new Map() });
    await worker.tick();
    assert.ok(net.urls.length > 0 && net.urls.every((u) => u.startsWith('https://relay.example/')));
    t.advance(1000);
    link.enable(DEFAULT_RELAY, { recoveryKey });
    net.urls.length = 0;
    const report = await worker.tick();
    assert.equal(link.idle(), true);
    assert.deepEqual([report.quiet, net.urls], [true, []]);
    await worker.stop();
  });

  it('says nothing about devices or the PAI app when a command on such a node forgets a memory', () => {
    const home = join(mkdtempSync(join(tmpdir(), 'pai-default-relay-')), 'node');
    // The default relay's name is mapped to a closed loopback port: even a mistake here cannot reach the real host.
    const env = { PATH: process.env.PATH ?? '', PAI_NODE_HOME: home, PAI_NO_UPDATE_CHECK: '1', PAI_RELAY_DEV_MAP: `${DEFAULT_RELAY}=http://127.0.0.1:9` };
    const run = (...args: string[]): string => execFileSync(process.execPath, [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    run('init', '--key-store', 'file');
    assert.match(run('relay', 'show'), new RegExp(`^${DEFAULT_RELAY.replaceAll('.', '\\.')} `));
    run('memory', 'add', '--category', 'preference.food', '--key', 'tea', '--content', 'The user likes tea.');
    const said = run('memory', 'forget', 'preference.food#tea', '--yes');
    assert.match(said, /^Forgotten/);
    assert.doesNotMatch(said, /PAI app|relay/i);
  });

  it('registers at once when the default relay is in service', async () => {
    const t = makeNode();
    t.owner.setupRecovery({ env: {} });
    const net = counted();
    const worker = new LinkWorker(new Link(t.owner), t.node, { fetch: net.fetch, devMap: new Map(), defaultRelayLive: true });
    const report = await worker.tick();
    assert.deepEqual([report.active, report.problem], [true, 'unreachable']);
    assert.equal(net.urls.length, 1);
    await worker.stop();
  });

  it('registers at once on a relay of the owner\'s own', async () => {
    const t = makeNode();
    t.owner.setupRecovery({ relay: 'https://relay.example', env: {} });
    const net = counted();
    const worker = new LinkWorker(new Link(t.owner), t.node, { fetch: net.fetch, devMap: new Map() });
    const report = await worker.tick();
    assert.deepEqual([report.active, report.problem], [true, 'unreachable']);
    assert.ok(net.urls.length === 1 && net.urls[0]!.startsWith('https://relay.example/v1/inboxes/'));
    await worker.stop();
  });
});
