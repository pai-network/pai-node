// The new-version notice (src/update.ts): what it asks, how often, and what it will show.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { checkForUpdate, isNewer, knownUpdate, parseVersion, releaseLink, RELEASES_PAGE } from '../src/update.ts';

const tempHome = (): string => mkdtempSync(join(tmpdir(), 'pai-update-'));

interface Call { url: string; headers: Record<string, string>; redirect?: string }
function fakeFetch(answer: () => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), headers: init.headers as Record<string, string>, redirect: init.redirect });
    return answer();
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}
const release = (tag: string, extra: object = {}): Response => new Response(JSON.stringify({ tag_name: tag, html_url: `${RELEASES_PAGE}/tag/${tag}`, ...extra }), { status: 200 });

describe('the new-version notice', () => {
  it('compares release versions and ignores anything that is not one', () => {
    assert.deepEqual(parseVersion('v0.1.10'), [0, 1, 10]);
    for (const bad of ['0.1', '0.1.0-beta.1', 'v1.2.3.4', 'latest', '', '1.2.x', '1.2.3\n<script>']) assert.equal(parseVersion(bad), undefined, bad);
    assert.deepEqual([isNewer('0.1.10', '0.1.9'), isNewer('v0.2.0', '0.1.9'), isNewer('1.0.0', '0.9.9')], [true, true, true]);
    assert.deepEqual([isNewer('0.1.0', '0.1.0'), isNewer('0.0.9', '0.1.0'), isNewer('nonsense', '0.1.0'), isNewer('0.2.0', 'dev')], [false, false, false, false]);
  });

  it('asks GitHub for the latest release and names nobody in the request', async () => {
    const home = tempHome();
    const { fetch, calls } = fakeFetch(() => release('v0.2.0'));
    assert.deepEqual(await checkForUpdate({ home, current: '0.1.0', env: {}, fetch }), { version: '0.2.0', url: `${RELEASES_PAGE}/tag/v0.2.0` });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, 'https://api.github.com/repos/pai-network/pai-node/releases/latest');
    assert.deepEqual(calls[0]!.headers, { Accept: 'application/vnd.github+json', 'User-Agent': 'pai-node' });
    assert.equal(calls[0]!.redirect, 'error');
    assert.deepEqual(knownUpdate({ home, current: '0.1.0', env: {} }), { version: '0.2.0', url: `${RELEASES_PAGE}/tag/v0.2.0` });
    // Once the owner runs that version, there is nothing to say.
    assert.equal(knownUpdate({ home, current: '0.2.0', env: {} }), undefined);
  });

  it('asks at most once a day, also when the last attempt failed', async () => {
    const home = tempHome();
    let now = 1_800_000_000_000;
    const down = fakeFetch(() => { throw new Error('offline'); });
    assert.equal(await checkForUpdate({ home, current: '0.1.0', env: {}, fetch: down.fetch, now: () => now }), undefined);
    now += 23 * 3600_000;
    const up = fakeFetch(() => release('v0.1.1'));
    assert.equal(await checkForUpdate({ home, current: '0.1.0', env: {}, fetch: up.fetch, now: () => now }), undefined);
    assert.deepEqual([down.calls.length, up.calls.length], [1, 0]);
    now += 2 * 3600_000;
    assert.equal((await checkForUpdate({ home, current: '0.1.0', env: {}, fetch: up.fetch, now: () => now }))?.version, '0.1.1');
    assert.equal(up.calls.length, 1);
    // A later failure keeps what was known.
    now += 25 * 3600_000;
    assert.equal((await checkForUpdate({ home, current: '0.1.0', env: {}, fetch: down.fetch, now: () => now }))?.version, '0.1.1');
  });

  it('makes no request and shows nothing when turned off', async () => {
    const home = tempHome();
    const { fetch, calls } = fakeFetch(() => release('v9.0.0'));
    assert.equal(await checkForUpdate({ home, current: '0.1.0', env: { PAI_NO_UPDATE_CHECK: '1' }, fetch }), undefined);
    assert.equal(calls.length, 0);
    await checkForUpdate({ home, current: '0.1.0', env: {}, fetch });
    assert.equal(knownUpdate({ home, current: '0.1.0', env: { PAI_NO_UPDATE_CHECK: '1' } }), undefined);
  });

  it('shows nothing for an answer it does not understand, a draft, a pre-release or a refusal', async () => {
    const answers: (() => Response)[] = [
      () => new Response('not json', { status: 200 }),
      () => new Response('{"tag_name":"v9.0.0"}', { status: 403 }),
      () => release('v9.0.0', { draft: true }),
      () => release('v9.0.0', { prerelease: true }),
      () => release('v9.0.0-rc.1'),
      () => new Response(JSON.stringify({ tag_name: 9 }), { status: 200 }),
      () => new Response(`{"tag_name":"v9.0.0","pad":"${'x'.repeat(300_000)}"}`, { status: 200 }),
    ];
    for (const [i, answer] of answers.entries()) {
      assert.equal(await checkForUpdate({ home: tempHome(), current: '0.1.0', env: {}, fetch: fakeFetch(answer).fetch }), undefined, String(i));
    }
  });

  it('links only to this repository\'s release pages, whatever the answer or the stored file says', async () => {
    for (const url of ['https://evil.example/x', 'javascript:alert(1)', `${RELEASES_PAGE}.evil.example/`, `${RELEASES_PAGE}/tag/v9 "onclick="x`, 7]) {
      const home = tempHome();
      const got = await checkForUpdate({ home, current: '0.1.0', env: {}, fetch: fakeFetch(() => release('v9.0.0', { html_url: url })).fetch });
      assert.deepEqual(got, { version: '9.0.0', url: RELEASES_PAGE }, String(url));
    }
    // The stored file is read back with the same care.
    const home = tempHome();
    await checkForUpdate({ home, current: '0.1.0', env: {}, fetch: fakeFetch(() => release('v9.0.0')).fetch });
    const path = join(home, 'update-check.json');
    const stored = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...stored, latest: 'v9.0.0<b>', url: 'https://evil.example/' }));
    assert.equal(knownUpdate({ home, current: '0.1.0', env: {} }), undefined);
    writeFileSync(path, JSON.stringify({ ...stored, url: 'https://evil.example/' }));
    assert.deepEqual(knownUpdate({ home, current: '0.1.0', env: {} }), { version: '9.0.0', url: RELEASES_PAGE });
    writeFileSync(path, 'garbage');
    assert.equal(knownUpdate({ home, current: '0.1.0', env: {} }), undefined);
    // Fields of the wrong kind are dropped; nothing throws, now or at the next check.
    for (const bad of [{ latest: 9 }, { url: 7 }, { latest: ['v9.0.0'], url: {} }, { checked_at_ms: 'yesterday' }]) {
      writeFileSync(path, JSON.stringify({ ...stored, ...bad }));
      assert.doesNotThrow(() => knownUpdate({ home, current: '0.1.0', env: {} }), JSON.stringify(bad));
      await checkForUpdate({ home, current: '0.1.0', env: {}, fetch: fakeFetch(() => { throw new Error('offline'); }).fetch });
    }
    for (const literal of ['null', '7', '[]']) { writeFileSync(path, literal); assert.equal(knownUpdate({ home, current: '0.1.0', env: {} }), undefined, literal); }
  });

  it('never links past the releases pages through dot segments, another host or a user name', () => {
    assert.equal(releaseLink(`${RELEASES_PAGE}/tag/v0.2.0`), `${RELEASES_PAGE}/tag/v0.2.0`);
    for (const url of [`${RELEASES_PAGE}/../../../evil/repo`, `${RELEASES_PAGE}/%2e%2e/%2e%2e/evil`, `${RELEASES_PAGE}/..%2f..%2fevil`, 'https://github.com@evil.example/pai-network/pai-node/releases/x', 'https://x:y@github.com/pai-network/pai-node/releases/x', 'http://github.com/pai-network/pai-node/releases/x', 'https://github.com:444/pai-network/pai-node/releases/x', `${RELEASES_PAGE}s/x`, RELEASES_PAGE.replace('github.com', 'github.com.evil.example') + '/x', 'not a url', undefined]) {
      assert.equal(releaseLink(url), RELEASES_PAGE, String(url));
    }
  });

  it('asks nothing before the node exists, and does not create its folder', async () => {
    // Without a folder the answer could not be noted, and every start would ask again.
    const home = join(tempHome(), 'not-yet');
    const net = fakeFetch(() => release('v9.0.0'));
    assert.equal(await checkForUpdate({ home, current: '0.1.0', env: {}, fetch: net.fetch }), undefined);
    assert.equal(net.calls.length, 0);
    assert.equal(existsSync(home), false);
  });
});
