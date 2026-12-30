// The threads of search by meaning, with a real encoder and an invented model (fixtures/small-model.ts).
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import type { Worker } from 'node:worker_threads';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { initNode, type OpenNode, turnOffMeaning, turnOnMeaning } from '../src/app.ts';
import { cosine } from '../src/meaning/embedder.ts';
import { openEncoder } from '../src/meaning/encoder.ts';
import { installModel, isIntact, type ModelSpec, modelDir } from '../src/meaning/model.ts';
import { installOnThread, threadsFor } from '../src/meaning/threads.ts';
import { AskOwner } from '../src/node.ts';
import { createServer as createMcpServer } from '../src/server.ts';
import { rw } from './helpers.ts';
import { writeSmallModel } from './fixtures/small-model.ts';

const dir = mkdtempSync(join(tmpdir(), 'pai-threads-'));
const files = join(dir, 'files');
mkdirSync(files);
const spec = writeSmallModel(files);
const opened: OpenNode[] = [];
const sites: Server[] = [];
after(() => {
  for (const s of sites) { s.close(); s.closeAllConnections(); }
  for (const n of opened) { n.node.meaning!.close(); n.store.close(); }
  rmSync(dir, { recursive: true, force: true });
});

let homes = 0;
const newHome = (): string => join(dir, `home-${++homes}`);
function newNode(model: ModelSpec = spec): OpenNode {
  const n = initNode(newHome(), 'file', { PAI_DEFAULT_RELAY: 'https://relay.pai.test' }, { model });
  opened.push(n);
  return n;
}
async function on(): Promise<OpenNode> {
  const n = newNode();
  turnOnMeaning(n, await installModel(n.home, { spec, from: files }));
  return n;
}
const add = (n: OpenNode, content: string): string => n.owner.addMemory({ category: 'preference.food', content }, { force: true }).id;
const agent = (n: OpenNode, name = 'A') => n.owner.addAgent(name, [rw('preference.*', { max_sensitivity: 'restricted' })]);
async function until(what: string, is: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 400; i++) { if (await is()) return; await new Promise((r) => { setTimeout(r, 25); }); }
  assert.fail(`waited for ${what}`);
}

describe('the model on its own thread', () => {
  it('gives the vectors this thread would give, and says when the model was replaced', async () => {
    const n = await on();
    const texts = ['The user drinks coffee.', '用户喝茶。'];
    const made = (await n.node.meaning!.work(texts))!;
    const here = openEncoder(modelDir(n.home, spec), spec.id);
    texts.forEach((t, i) => assert.ok(cosine(made.vectors[i], here.embed(t)) > 0.999999));
    here.close();
    assert.equal(made.current(), true);
    const path = join(modelDir(n.home, spec), 'model.onnx');
    rmSync(path);
    assert.equal(made.current(), false);
    copyFileSync(join(files, 'model.onnx'), path);
    assert.equal(made.current(), false, 'the same content, but another file');
    assert.equal((await n.node.meaning!.work(texts))!.current(), true, 'the thread opens the new one');
  });

  it('a search finds the same as on this thread, and other work goes on meanwhile', async () => {
    const n = await on();
    const a = agent(n);
    for (let i = 0; i < 12; i++) add(n, `The user drinks coffee number ${i} in the morning.`);
    const query = { query: 'coffee and tea '.repeat(13).trim() };
    let turns = 0;
    let going = true;
    const count = (): void => { turns++; if (going) setImmediate(count); };
    setImmediate(count);
    const there = await n.node.answerTool(() => n.node.authenticate(a.clientKey), 'memory_search', query) as { items: unknown[] };
    going = false;
    assert.ok(turns > 20, `the event loop turned ${turns} times`);
    assert.ok(there.items.length > 0);
    assert.deepEqual(n.node.callTool(n.node.authenticate(a.clientKey), 'memory_search', query), there);
  });

  it('a grant or a key taken back while the model works is not used any more', async () => {
    const n = await on();
    const id = add(n, 'The user drinks coffee.');
    for (const take of [
      (key: string) => { for (const g of n.owner.listGrants(n.node.authenticate(key)!.id)) n.owner.revokeGrant(g.id); },
      (key: string) => { n.owner.revokeKey(n.node.authenticate(key)!.id); },
      (key: string) => { n.owner.rotateKey(n.node.authenticate(key)!.id); },
      (key: string) => { n.owner.removeAgent(n.node.authenticate(key)!.id); },
    ]) {
      const { clientKey } = agent(n);
      const search = () => n.node.answerTool(() => n.node.authenticate(clientKey), 'memory_search', { query: 'coffee' });
      const before = await search();
      assert.ok(!(before instanceof AskOwner) && (before.items as { memory: { id: string } }[])[0].memory.id === id);
      const pending = search();
      take(clientKey);
      await assert.rejects(pending, (e: { body?: { code: string } }) => e.body?.code === 'permission_denied');
    }
  });

  it('a node that another one replaced while the model works does not answer any more', async () => {
    const n = await on();
    add(n, 'The user drinks coffee.');
    const { clientKey } = agent(n);
    const pending = n.node.answerTool(() => n.node.authenticate(clientKey), 'memory_search', { query: 'coffee' });
    n.store.setSecret('replaced', { seq: 1 });
    await assert.rejects(pending, (e: { body?: { code: string; message: string } }) => e.body?.code === 'internal' && /another/i.test(e.body.message));
  });

  it('an assistant marked "review everything" is not asked in its conversation here either', async () => {
    const n = await on();
    const { clientKey, principal } = agent(n);
    const before = n.node.authenticate(clientKey);
    n.owner.setAlwaysAsk(principal.id, true);
    const r = await n.node.answerTool(() => before, 'memory_propose', { category: 'preference.food', content: 'The user drinks tea.' }, { canAsk: true });
    assert.ok(!(r instanceof AskOwner));
    assert.equal(r.status, 'pending');
  });

  it('the MCP server uses it', async () => {
    const n = await on();
    const id = add(n, 'The user drinks coffee.');
    const server = createMcpServer({ getNode: () => n.node, clientKey: agent(n).clientKey });
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a as never), client.connect(b)]);
    const started = once(process, 'worker');
    const result = await client.callTool({ name: 'memory_search', arguments: { query: 'coffee' } });
    assert.equal((result.structuredContent as { items: { memory: { id: string } }[] }).items[0].memory.id, id);
    await started;
    await client.close();
  });

  it('a memory forgotten while the model works is not in the answer', async () => {
    const n = await on();
    const [gone, kept] = [add(n, 'The user drinks coffee.'), add(n, 'The user drinks tea.')];
    const { clientKey } = agent(n);
    const pending = n.node.answerTool(() => n.node.authenticate(clientKey), 'memory_search', { query: 'coffee' }) as Promise<{ items: { memory: { id: string } }[] }>;
    n.owner.forget(gone);
    assert.deepEqual((await pending).items.map((i) => i.memory.id), [kept]);
  });

  it('without a model, with a damaged one, or when it is let go in the middle, search matches words', async () => {
    const n = await on();
    const id = add(n, 'The user drinks coffee.');
    add(n, 'The user has a dog.');
    const { clientKey } = agent(n);
    const search = async (): Promise<string[]> => (await n.node.answerTool(() => n.node.authenticate(clientKey), 'memory_search', { query: 'coffee' }) as { items: { memory: { id: string } }[] }).items.map((i) => i.memory.id);
    const pending = search();
    n.node.meaning!.close();
    assert.deepEqual(await pending, [id]);
    assert.equal(await n.node.meaning!.works(), true, 'the next one starts it again');
    truncateSync(join(modelDir(n.home, spec), 'vocab.bin'), 100);
    assert.deepEqual([await n.node.meaning!.works(), await search()], [false, [id]]);
    turnOffMeaning(n);
    assert.deepEqual([await n.node.meaning!.works(), await search(), existsSync(modelDir(n.home, spec))], [false, [id], false]);
  });

  it('the filling thread works out what is missing', async () => {
    const n = await on();
    for (let i = 0; i < 5; i++) add(n, `The user drinks tea number ${i}.`);
    assert.equal(n.node.meaning!.status().missing, 5);
    n.node.meaning!.keepUp();
    await until('the vectors', () => n.node.meaning!.status().missing === 0);
    add(n, 'The user drinks one more tea.');
    await until('the next one', () => { n.node.meaning!.keepUp(); return n.node.meaning!.status().missing === 0; });
  });
});

describe('the life of the answering thread', () => {
  /** The threads of a home with the model, under other time limits, and the thread the next call starts. */
  async function threads(limits: { idleMs?: number; stuckMs?: number }) {
    const home = newHome();
    mkdirSync(home);
    await installModel(home, { spec, from: files });
    const t = threadsFor(home, 'unused', undefined as never, spec, limits);
    return { ...t, started: async () => (await once(process, 'worker'))[0] as Worker };
  }

  it('it ends when nobody needs it, and the next question starts another', async () => {
    const t = await threads({ idleMs: 50 });
    const started = t.started();
    assert.ok(await t.work(['coffee']));
    await once(await started, 'exit');
    assert.ok(await t.work(['coffee']));
    t.close();
  });

  it('it is given up when it does not answer in time', async () => {
    const t = await threads({ stuckMs: 1 });
    const started = t.started();
    const [one, two] = [t.work(['coffee']), t.work(['tea'])];
    const ended = once(await started, 'exit');
    assert.deepEqual([await one, await two], [undefined, undefined]);
    await ended;
  });

  it('when it breaks, whoever waits is answered, and the next question starts another', async () => {
    const t = await threads({});
    const started = t.started();
    const pending = t.work(['coffee']);
    void (await started).terminate();
    const since = performance.now();
    assert.equal(await pending, undefined);
    assert.ok(performance.now() - since < 10_000, 'at once, not when the time for an answer is over');
    assert.ok(await t.work(['coffee']));
    t.close();
  });

  it('it keeps a process alive while somebody waits, and no longer', async () => {
    const n = await on();
    add(n, 'The user drinks coffee.');
    const { clientKey } = agent(n);
    const script = `
      const { openNode } = await import(${JSON.stringify(new URL('../src/app.ts', import.meta.url).href)});
      const n = openNode(${JSON.stringify(n.home)}, {}, ${JSON.stringify(spec)});
      n.node.answerTool(() => n.node.authenticate(${JSON.stringify(clientKey)}), 'memory_search', { query: 'coffee' }).then((r) => console.log('found', r.items.length, 'missing', n.node.meaning.status().missing));`;
    writeFileSync(join(dir, 'search.mjs'), script);
    const child = spawn(process.execPath, [join(dir, 'search.mjs')], { stdio: ['ignore', 'pipe', 'inherit'] });
    let said = '';
    child.stdout.on('data', (d) => { said += d; });
    const late = setTimeout(() => child.kill('SIGKILL'), 20_000);
    assert.deepEqual([await once(child, 'exit'), said], [[0, null], 'found 1 missing 0\n'], 'by meaning: the vector was worked out on the way');
    clearTimeout(late);
  });
});

describe('installing on a thread', () => {
  /** A site with the two files. `slow` waits before each piece. */
  async function site(slow = 0): Promise<{ spec: ModelSpec; asked: string[]; agents: Set<string | undefined>; close(): Promise<void> }> {
    const asked: string[] = [];
    const agents = new Set<string | undefined>();
    const server = createServer(async (req, res) => {
      asked.push(req.url!);
      agents.add(req.headers['user-agent']);
      const bytes = readFileSync(join(files, req.url!.slice(1)));
      res.writeHead(200, { 'Content-Length': bytes.length });
      for (let i = 0; i < bytes.length && !res.destroyed; i += 1024 * 1024) {
        res.write(bytes.subarray(i, i + 1024 * 1024));
        await new Promise((r) => { setTimeout(r, slow); });
      }
      res.end();
    });
    sites.push(server);
    await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { model, tokenizer, vocab } = spec.files;
    return {
      spec: { ...spec, files: { model: { ...model, url: `${at}/model.onnx` }, tokenizer: { ...tokenizer, url: `${at}/tokenizer.json` }, vocab } },
      asked, agents,
      close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }),
    };
  }

  it('downloads the two files, says how far it is, and says whether a model was put there', async () => {
    const s = await site(20);
    const home = newHome();
    mkdirSync(home);
    const seen: number[] = [];
    assert.deepEqual(await installOnThread(home, s.spec, undefined, (b) => seen.push(b)).ended, { installed: true });
    assert.ok(isIntact(home, s.spec));
    assert.deepEqual(s.asked, ['/tokenizer.json', '/model.onnx']);
    assert.deepEqual([...s.agents], ['pai-node'], 'the site learns nothing about the node');
    assert.ok(seen.length >= 2 && seen.every((b, i) => i === 0 || b > seen[i - 1]) && seen.at(-1)! <= spec.files.model.bytes + spec.files.tokenizer.bytes, seen.join());
    assert.deepEqual(await installOnThread(home, s.spec, undefined, () => undefined).ended, { installed: false }, 'an intact model stays');
    assert.equal(s.asked.length, 2);
    await s.close();
  });

  it('stops when told to, and leaves nothing behind', async () => {
    const s = await site(200);
    const home = newHome();
    mkdirSync(home);
    let bytes = 0;
    const at = installOnThread(home, s.spec, undefined, (b) => { bytes = b; });
    await until('the first megabytes', () => bytes > 2_000_000);
    assert.equal(readdirSync(join(home, 'models')).length, 1);
    await at.stop();
    assert.deepEqual([await at.ended, readdirSync(join(home, 'models'))], [{ problem: 'Stopped. Nothing was installed.' }, []]);
    await s.close();
  });

  it('stops a copy from a folder too, at any moment', async () => {
    const all = spec.files.tokenizer.bytes + spec.files.model.bytes;
    for (const after of [0, 1, spec.files.tokenizer.bytes + 1]) {
      const home = newHome();
      mkdirSync(home);
      const stop = new AbortController();
      let bytes = 0;
      const pending = installModel(home, { spec, from: files, signal: stop.signal, onProgress: (more) => { bytes += more; if (after > 0 && bytes >= after) stop.abort(); } });
      if (after === 0) stop.abort();
      await assert.rejects(pending, /^Error: Stopped\. Nothing was installed\.$/);
      assert.ok(bytes < all, `${bytes} of ${all}`);
      assert.deepEqual(readdirSync(join(home, 'models')), []);
    }
  });

  it('ends an install that does not stop in time', async () => {
    // Checking a model of 16 GB (which takes no room on the disk) takes many seconds, and hears nothing.
    const home = newHome();
    const large = { ...spec, files: { ...spec.files, model: { ...spec.files.model, bytes: 16 * 2 ** 30 } } };
    mkdirSync(modelDir(home, large), { recursive: true });
    for (const file of [large.files.model, large.files.vocab]) {
      writeFileSync(join(modelDir(home, large), file.name), '');
      truncateSync(join(modelDir(home, large), file.name), file.bytes);
    }
    const at = installOnThread(home, large, files, () => undefined, { stopMs: 300 });
    let ended = false;
    void at.ended.then(() => { ended = true; });
    const since = performance.now();
    await at.stop();
    assert.ok(performance.now() - since < 1_300, 'not when the check is done');
    assert.ok(ended, 'the thread has ended when stop() returns');
  });

  it('says what went wrong', async () => {
    const s = await site();
    await s.close();
    const home = newHome();
    mkdirSync(home);
    assert.match(JSON.stringify(await installOnThread(home, s.spec, undefined, () => undefined).ended), /could not be downloaded/);
    assert.match(JSON.stringify(await installOnThread(home, s.spec, join(dir, 'nowhere'), () => undefined).ended), /ENOENT/);
    assert.deepEqual(readdirSync(join(home, 'models')), []);
  });
});
