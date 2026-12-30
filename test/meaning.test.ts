// Search by meaning and near-duplicates: what is stored, what forgetting removes, and what a caller can learn.
// The tests use a stand-in for the model. The model's own arithmetic is checked in encoder.test.ts, the threads in meaning-threads.test.ts.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { after, describe, it } from 'node:test';
import { buildArchive, restoreArchive } from '../src/backup.ts';
import { deriveKeys, randomBytes } from '../src/crypto.ts';
import { type Embedder, normalize, pack } from '../src/meaning/embedder.ts';
import { Meaning } from '../src/meaning/meaning.ts';
import { installModel, isInstalled, isIntact, MODEL, ModelError, type ModelSpec, modelDir, removeModel, sha256File } from '../src/meaning/model.ts';
import { buildVocab, Vocab } from '../src/meaning/vocab.ts';
import type { Order } from '../src/meaning/worker.ts';
import { Store } from '../src/store.ts';
import { DAY, iso, makeNode, rw, T0, type TestNode } from './helpers.ts';

const dir = mkdtempSync(join(tmpdir(), 'pai-meaning-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Texts about one of these have the same meaning to the stand-in, whatever the language. */
const TOPICS = [/coffee|espresso|flat white|咖啡/i, /sleep|bed|睡/i, /dog|puppy|狗/i, /penicillin|青霉素/i, /train|railway|火车/i];

class StandIn implements Embedder {
  readonly id = 'stand-in';
  readonly dims = 64;
  texts: string[] = [];
  broken = false;
  damaged = false;
  replaced = false;
  /** Runs before a text is worked out: what another process does meanwhile. */
  meanwhile: ((text: string) => void) | undefined;
  embed(text: string): Float32Array {
    this.meanwhile?.(text);
    if (this.broken) throw new Error('the model file is gone');
    if (this.damaged) return new Float32Array(this.dims).fill(NaN);
    this.texts.push(text);
    const v = new Float32Array(this.dims);
    TOPICS.forEach((t, i) => { if (t.test(text)) v[i] = 1; });
    // What is particular to the text: a little of its own, so that no two vectors are alike.
    createHash('sha256').update(text).digest().forEach((b, i) => { v[8 + i] = (b - 128) / 2200; });
    return normalize(v);
  }
  current(): boolean { return !this.replaced; }
  close(): void { if (this.broken) throw new Error('already closed'); }
}

let files = 0;
const newPath = (): string => join(dir, `n${++files}.db`);

async function on(opts: { path?: string; keys?: ReturnType<typeof deriveKeys>; ratePerMinute?: number } = {}): Promise<TestNode & { model: StandIn }> {
  const model = new StandIn();
  const t = makeNode({ ...opts, embedder: model });
  t.node.meaning!.turnOn();
  return { ...t, model };
}
const vectorIds = (t: { store: Store }): string[] => (t.store.db.prepare('SELECT memory_id FROM vectors ORDER BY memory_id').all() as { memory_id: string }[]).map((r) => r.memory_id);
const sealedVector = (t: { store: Store }, id: string): Buffer => Buffer.from((t.store.db.prepare('SELECT sealed FROM vectors WHERE memory_id = ?').get(id) as { sealed: Uint8Array }).sealed);
const everything = [rw('profile.*'), rw('preference.*'), rw('schedule.*'), rw('work.*')];
const add = (t: TestNode, content: string, category = 'preference.food', extra: Record<string, unknown> = {}): string => t.owner.addMemory({ category, content, ...extra }).id;
const found = (r: { items: { memory: { id: string } }[] }): string[] => r.items.map((h) => h.memory.id);

describe('search by meaning', () => {
  it('is off until the owner turns it on: the model is not opened and search matches words', async () => {
    const model = new StandIn();
    const t = makeNode({ embedder: model });
    const plain = makeNode();
    for (const n of [t, plain]) { add(n, 'The user drinks espresso.'); n.advance(1000); add(n, 'The user has a dog.'); }
    const strip = (r: { items: { score: number; memory: { content: string } }[] }) => r.items.map((h) => [h.score, h.memory.content]);
    const [a, b] = [t, plain].map((n) => strip(n.call(n.agent('A', everything), 'memory_search', { query: 'espresso or dog' })));
    assert.deepEqual(a, b);
    assert.equal(await t.node.meaning!.fill(), 0);
    assert.deepEqual([model.texts, vectorIds(t)], [[], []]);
  });

  it('finds a memory in another language and in other words, best first', async () => {
    const t = await on();
    const a = t.agent('A', everything);
    const coffee = add(t, '用户每天早上喝一杯咖啡。');
    add(t, 'The user has a dog.');
    assert.equal(await t.node.meaning!.fill(), 2);
    const r = t.call(a, 'memory_search', { query: 'espresso habits' });
    assert.deepEqual(found(r), [coffee]);
    assert.ok(r.items[0].score > 0.9 && r.items[0].score <= 1);
    assert.equal(r.more, false);
    assert.equal(await t.node.meaning!.fill(), 0, 'nothing is worked out twice');
  });

  it('finds a memory that was just accepted, by meaning, before anything ran in the background', async () => {
    const t = await on();
    const a = t.agent('A', everything);
    const id = add(t, '用户每天早上喝一杯咖啡。');
    assert.deepEqual(found(t.call(a, 'memory_search', { query: 'espresso habits' })), [id]);
    assert.deepEqual(vectorIds(t), [id], 'and keeps the vector');
    const put = t.store.putVector.bind(t.store);
    t.store.putVector = () => { throw new Error('database is locked'); };
    const dog = add(t, 'The user has a dog.');
    assert.deepEqual(found(t.call(a, 'memory_search', { query: '小狗' })), [dog], 'even if the vector cannot be stored');
    t.store.putVector = put;
  });

  it('matches words while many readable memories have no vector; each search works out some of them', async () => {
    const t = await on();
    const a = t.agent('A', everything);
    const id = add(t, '用户喝咖啡。');
    for (let i = 0; i < 40; i++) add(t, `The user has dog number ${i}, called Spot.`);
    const got: string[][] = [];
    const made: number[] = [];
    for (let i = 0; i < 4; i++) {
      got.push(found(t.call(a, 'memory_search', { query: 'espresso' })));
      made.push(vectorIds(t).length);
    }
    assert.deepEqual(got, [[], [], [id], [id]]);
    assert.ok(made[0] > 0 && made[0] < made[1] && made[1] < 41 && made[2] === 41, made.join());
  });

  it('does not return what another process forgot or changed while the model was at work', async () => {
    const [path, keys] = [newPath(), deriveKeys(randomBytes(32))];
    const one = await on({ path, keys });
    const two = await on({ path, keys });
    const a = one.agent('A', everything);
    const [ready, gone, kept] = ['The user drinks espresso.', 'The user hates coffee ice cream.', 'The user buys coffee beans.'].map((c, i) => { const id = add(one, c); one.advance(1000 * (i + 1)); two.advance(1000 * (i + 1)); return id; });
    one.model.meanwhile = (text) => { if (text.includes('beans')) { one.model.meanwhile = undefined; two.owner.forget(gone); two.owner.confirm(ready); } };
    const r = one.call(a, 'memory_search', { query: '咖啡' });
    assert.ok(!JSON.stringify(r).includes('ice cream'));
    assert.deepEqual(found(one.call(a, 'memory_search', { query: '咖啡' })).sort(), [ready, kept].sort());
    assert.deepEqual(vectorIds(one), [ready, kept].sort());
    one.store.close(); two.store.close();
  });

  it('waits once at most for a busy store', async () => {
    const t = await on();
    const a = t.agent('A', everything);
    const ids = [0, 1, 2].map((i) => add(t, `The user has dog number ${i}.`));
    let tries = 0;
    t.store.putVector = () => { tries++; throw new Error('database is locked'); };
    assert.deepEqual(found(t.call(a, 'memory_search', { query: '小狗' })).sort(), ids.sort());
    assert.equal(tries, 1);
  });

  it('a model that was replaced is opened anew, and what the old one still makes is not stored', async () => {
    const t = makeNode();
    const models: StandIn[] = [];
    const meaning = new Meaning(t.store, 'stand-in', () => { models.push(new StandIn()); return models.at(-1); });
    meaning.turnOn();
    add(t, 'The user has a dog.');
    assert.equal(await meaning.fill(), 1);
    add(t, 'The user drinks tea.');
    models[0].meanwhile = () => { models[0].replaced = true; meaning.startOver(); };
    assert.equal(await meaning.fill(), 0);
    assert.deepEqual([models.length, vectorIds(t)], [1, []]);
    assert.equal(await meaning.fill(), 2);
    assert.deepEqual([models.length, models[1].texts.length], [2, 2]);
  });

  it('finds what stands only in the value', async () => {
    const t = await on();
    const a = t.agent('A', everything);
    const id = add(t, 'The user keeps a fern named Moss.', 'preference.home', { value: { shelf: 'balcony' } });
    assert.deepEqual(found(t.call(a, 'memory_search', { query: 'balcony' })), [id]);
  });

  it('matches words when the model is missing, fails, or gives numbers that are no direction', async () => {
    const t = await on();
    const a = t.agent('A', everything);
    const id = add(t, 'The user drinks espresso.');
    add(t, '用户喝咖啡。');
    await t.node.meaning!.fill();
    add(t, 'The user drinks tea.');
    for (const how of ['broken', 'damaged'] as const) {
      t.model[how] = true;
      assert.deepEqual(found(t.call(a, 'memory_search', { query: 'espresso' })), [id], how);
      assert.equal(await t.node.meaning!.fill(), 0, how);
      assert.deepEqual([t.node.meaning!.status(), await t.node.meaning!.works()], [{ on: true, accepted: 3, missing: 1 }, false], how);
      t.model[how] = false;
    }
    assert.equal(await t.node.meaning!.fill(), 1, 'nothing useless was stored');
    const none = new Meaning(t.store, 'stand-in', () => undefined);
    assert.equal(none.workHere(['espresso']), undefined);
    assert.equal(await none.works(), false);
  });

  it('only one process at a time works out vectors', async () => {
    const [path, keys] = [newPath(), deriveKeys(randomBytes(32))];
    const one = await on({ path, keys });
    const two = await on({ path, keys });
    for (let i = 0; i < 5; i++) add(one, `The user has dog number ${i}.`);
    assert.deepEqual(await Promise.all([one.node.meaning!.fill(), two.node.meaning!.fill()]), [5, 0]);
    assert.deepEqual(two.model.texts, []);
    add(one, 'The user takes the train.');
    assert.equal(await two.node.meaning!.fill(), 1, 'the next one need not wait');
    one.store.close(); two.store.close();
  });

  it('a process that stopped in the middle, or has no model, does not keep the others from it', async () => {
    const t = await on();
    add(t, 'The user has a dog.');
    const lease = (until_ms: number) => t.store.setSecret('meaning_lease', { holder: 'another', until_ms });
    lease(Date.now() + 30_000);
    assert.equal(await t.node.meaning!.fill(), 0);
    lease(Date.now() - 1);
    assert.equal(await new Meaning(t.store, 'stand-in', () => undefined).fill(), 0);
    assert.equal(await t.node.meaning!.fill(), 1);
    add(t, 'The user drinks tea.');
    lease(Date.now() + 10 * DAY);
    assert.equal(await t.node.meaning!.fill(), 1, 'a lease from before the clock was set back');
  });

  it('the once-a-minute work never runs the model on the thread that answers callers', async () => {
    const model = new StandIn();
    const t = makeNode();
    const started: (() => void)[] = [];
    const meaning = new Meaning(t.store, model.id, () => model, { fill: (done) => { started.push(done); }, work: async () => undefined, close: () => undefined });
    add(t, 'The user has a dog.');
    meaning.keepUp();
    assert.equal(started.length, 0, 'off');
    meaning.turnOn();
    meaning.keepUp();
    meaning.keepUp();
    assert.equal(started.length, 1, 'one thread at a time');
    started[0]();
    await meaning.fill();
    model.texts = [];
    meaning.keepUp();
    assert.equal(started.length, 2, 'whether or not anything is missing: a caller must not feel the difference');
    assert.deepEqual(model.texts, []);
    let tries = 0;
    const noThreads = new Meaning(t.store, model.id, () => model, { fill: () => { tries++; throw new Error('no more threads'); }, work: async () => undefined, close: () => undefined });
    noThreads.keepUp();
    noThreads.keepUp();
    assert.equal(tries, 2, 'a thread that could not be started is tried again');
  });

  it('is part of the housekeeping that every process does', async () => {
    const t = await on();
    let times = 0;
    t.node.meaning!.keepUp = () => { times++; };
    t.owner.housekeeping();
    assert.equal(times, 1);
  });

  it('works a text out once for everybody who needs it at the same time', async () => {
    const model = new StandIn();
    const t = makeNode();
    const asked: string[][] = [];
    let go: () => void = () => undefined;
    const meaning = new Meaning(t.store, model.id, () => model, {
      fill: (done) => done(), close: () => undefined,
      work: async (texts) => { asked.push(texts); await new Promise<void>((r) => { go = r; }); return model.broken ? undefined : { vectors: texts.map((x) => model.embed(x)), current: () => true }; },
    });
    meaning.turnOn();
    const one = meaning.work(['coffee', 'dog', 'coffee']);
    const first = go;
    const two = meaning.work(['dog', 'train']);
    await new Promise((r) => { setImmediate(r); });
    assert.deepEqual(asked, [['coffee', 'dog'], ['train']]);
    first(); go();
    const [a, b] = [(await one)!.vectors, (await two)!.vectors];
    assert.deepEqual(a, ['coffee', 'dog', 'coffee'].map((x) => model.embed(x)));
    assert.deepEqual(b, ['dog', 'train'].map((x) => model.embed(x)));
    const later = meaning.work(['dog']);
    await new Promise((r) => { setImmediate(r); });
    assert.deepEqual(asked.at(-1), ['dog'], 'afterwards it is asked anew');
    model.broken = true;
    go();
    assert.equal(await later, undefined);
    t.store.close();
    assert.equal(await meaning.work(['dog']), undefined, 'a store that cannot be read is no reason to fail');
  });

  it('makes no new store where the home was moved away', async () => {
    const [db, home] = [join(dir, 'moved', 'node.db'), join(dir, 'no-model')];
    mkdirSync(join(dir, 'moved'));
    const thread = new Worker(new URL('../src/meaning/worker.ts', import.meta.url), { workerData: { task: 'fill', home, spec: MODEL, db, keys: deriveKeys(randomBytes(32)) } satisfies Order });
    assert.deepEqual(await once(thread, 'exit'), [0]);
    assert.deepEqual(readdirSync(join(dir, 'moved')), []);
  });

  it('the thread starts, and ends by itself when there is no model', async () => {
    const [db, keys] = [newPath(), deriveKeys(randomBytes(32))];
    const t = await on({ path: db, keys });
    add(t, 'The user has a dog.');
    const thread = new Worker(new URL('../src/meaning/worker.ts', import.meta.url), { workerData: { task: 'fill', home: join(dir, 'no-model'), spec: MODEL, db, keys } satisfies Order });
    assert.deepEqual(await once(thread, 'exit'), [0]);
    assert.deepEqual([vectorIds(t), t.store.getSecret('meaning_lease')], [[], undefined]);
    t.store.close();
  });
});

describe('what a caller can learn', () => {
  it('a search works out missing vectors only of memories its caller may read', async () => {
    const t = await on();
    const reader = t.agent('Reader', [rw('preference.*')]);
    const readable = ['The user drinks espresso.', 'The user has a dog.'].map((c) => add(t, c));
    for (let i = 0; i < 40; i++) add(t, `The user works on project ${i}.`, 'work.projects');
    t.call(reader, 'memory_search', { query: 'coffee' });
    assert.deepEqual(vectorIds(t), readable.sort());
    assert.ok(!t.model.texts.some((x) => x.includes('project')));
  });

  it('ranks every memory by meaning or none: a part of them is never taken for the whole', async () => {
    const t = await on();
    const reader = t.agent('Reader', [rw('preference.*')]);
    const id = add(t, 'The user drinks espresso.');
    await t.node.meaning!.fill();
    for (let i = 0; i < 40; i++) add(t, `The user likes the number ${i}.`);
    const found = () => t.call(reader, 'memory_search', { query: 'coffee' }).items.map((h: { memory: { id: string } }) => h.memory.id);
    assert.deepEqual(found(), [], '30 of the 40 are worked out now, and until then words are matched');
    assert.equal(found()[0], id);
  });

  it('memories the caller may not read change nothing: not the results, not a score, not `more`', async () => {
    const t = await on();
    const reader = t.agent('Reader', [rw('preference.*', { max_sensitivity: 'medium' })]);
    for (const c of ['The user drinks espresso.', 'The user has a dog.', 'The user goes to bed at ten.']) add(t, c);
    await t.node.meaning!.fill();
    const ask = () => ['coffee', 'puppy', 'railway', 'penicillin', 'espresso and sleep'].map((query) => [1, 10].map((limit) => t.call(reader, 'memory_search', { query, limit })));
    const before = ask();
    // Close to every query, but in a category without a grant, in a restricted one, and too sensitive.
    for (const c of ['coffee', 'dog', 'train', 'penicillin', 'sleep']) {
      add(t, `The user works on ${c}.`, 'work.projects');
      add(t, `The user is treated for ${c}.`, 'health.conditions');
      const rec = t.store.getMemory(add(t, `The user has thoughts about ${c}.`))!;
      rec.memory.sensitivity = 'high';
      t.store.putMemory(rec);
    }
    assert.deepEqual(ask(), before, 'while they have no vector');
    await t.node.meaning!.fill();
    assert.equal(vectorIds(t).length, 18);
    assert.deepEqual(ask(), before);
  });

  it('a call that is refused never reaches the model', async () => {
    const t = await on({ ratePerMinute: 2 });
    const a = t.agent('A', [rw('preference.*')]);
    t.model.texts = [];
    t.fail(null, 'memory_search', { query: 'secret plans' });
    t.fail(a, 'memory_search', { query: 'secret plans', categories: ['health.*'] });
    t.fail(a, 'memory_search', { query: '' });
    assert.equal(t.fail(a, 'memory_search', { query: 'secret plans' }).code, 'rate_limited');
    assert.deepEqual(t.model.texts, []);
  });

  it('a proposal gets the same answer whether or not something similar is stored', async () => {
    const outcome = async (similar: boolean) => {
      const t = await on();
      if (similar) { add(t, 'The user is allergic to penicillin.', 'health.conditions'); add(t, 'The user drinks espresso.'); }
      await t.node.meaning!.fill();
      t.model.texts = [];
      const a = t.agent('A', [rw('preference.*'), { category: 'health.*', actions: ['propose'] }]);
      const answers = [['preference.food', '用户喜欢喝咖啡。'], ['health.conditions', '用户对青霉素过敏。']].map(([category, content]) => {
        const { id: _id, ...rest } = t.call(a, 'memory_propose', { category, content });
        return rest;
      });
      assert.deepEqual(t.model.texts, [], 'the model is not asked while the caller waits');
      return answers;
    };
    assert.deepEqual(await outcome(true), await outcome(false));
  });
});

describe('vectors at rest', () => {
  it('are sealed, and open only in their own row', async () => {
    const path = newPath();
    const t = await on({ path });
    const [x, y] = [add(t, 'The user drinks espresso.'), add(t, 'The user has a dog.')];
    await t.node.meaning!.fill();
    const plain = Buffer.from(pack(t.model.embed('The user drinks espresso.')).buffer);
    for (const f of [path, `${path}-wal`]) {
      const bytes = readFileSync(f);
      assert.ok(!bytes.includes(plain.subarray(8, 40)) && !bytes.includes('espresso'), f);
    }
    t.store.db.prepare('UPDATE vectors SET sealed = (SELECT sealed FROM vectors WHERE memory_id = ?) WHERE memory_id = ?').run(x, y);
    assert.deepEqual([...t.store.vectorsOf(new Set([x, y]), 'stand-in').keys()], [x]);
    assert.deepEqual(vectorIds(t), [x], 'the one that does not open is dropped, and worked out again');
    assert.equal(await t.node.meaning!.fill(), 1);
    t.store.close();
  });

  it('turning it off deletes every vector', async () => {
    const path = newPath();
    const t = await on({ path });
    const id = add(t, 'The user drinks espresso.');
    await t.node.meaning!.fill();
    const sealed = sealedVector(t, id);
    t.node.meaning!.turnOff();
    assert.deepEqual(vectorIds(t), []);
    for (const f of [path, `${path}-wal`]) assert.ok(!readFileSync(f).includes(sealed.subarray(0, 60)), f);
    t.store.close();
  });
});

describe('forgetting and vectors', () => {
  it('forgetting deletes the vector in the same step, and physically', async () => {
    const path = newPath();
    const t = await on({ path });
    const a = t.agent('A', everything);
    const { id } = t.call(a, 'memory_propose', { category: 'preference.food', content: 'The user drinks espresso.' });
    const other = add(t, 'The user has a dog.');
    await t.node.meaning!.fill();
    const sealed = sealedVector(t, id);
    const onDisk = () => [path, `${path}-wal`].some((f) => existsSync(f) && readFileSync(f).includes(sealed.subarray(0, 60)));
    assert.ok(onDisk());
    t.call(a, 'memory_forget', { id });
    assert.deepEqual(vectorIds(t), [other]);
    assert.ok(!onDisk());
    await t.node.meaning!.fill();
    assert.deepEqual(vectorIds(t), [other], 'it does not come back');
    assert.ok(!t.model.texts.slice(2).some((x) => x.includes('espresso')));
    t.store.close();
  });

  it('every other way a memory ends or changes deletes its vector too', async () => {
    const t = await on();
    const a = t.agent('A', everything);
    const v1 = t.call(a, 'memory_propose', { category: 'preference.food', key: 'coffee', content: 'The user drinks flat whites.' }).id;
    add(t, 'The user takes the train tomorrow.', 'schedule.today', { valid_until: iso(T0 + DAY) });
    const byOwner = add(t, 'The user has a dog.');
    const kept = add(t, 'The user goes to bed at ten.');
    await t.node.meaning!.fill();
    assert.equal(vectorIds(t).length, 4);
    const v2 = t.call(a, 'memory_propose', { category: 'preference.food', key: 'coffee', content: 'The user drinks espresso.' }).id;
    assert.ok(!vectorIds(t).includes(v1), 'replaced by a new version');
    await t.node.meaning!.fill();
    assert.ok(vectorIds(t).includes(v2) && !vectorIds(t).includes(v1), 'history is not searched, so it gets no vector');
    t.owner.forget(byOwner);
    t.advance(32 * DAY);
    t.owner.sweep();
    assert.deepEqual(vectorIds(t), [v2, kept].sort());
  });

  it('a waiting proposal has no vector until it is accepted', async () => {
    const t = await on();
    const a = t.agent('A', [{ category: 'preference.*', actions: ['read', 'propose'], auto_accept_up_to: 'none' }]);
    const { id, status } = t.call(a, 'memory_propose', { category: 'preference.food', content: 'The user drinks espresso.' });
    assert.equal(status, 'pending');
    assert.equal(await t.node.meaning!.fill(), 0);
    t.owner.approve(id);
    assert.equal(await t.node.meaning!.fill(), 1);
  });

  it('a vector worked out while another process forgets or changes the memory is not stored', async () => {
    const [path, keys] = [newPath(), deriveKeys(randomBytes(32))];
    const one = await on({ path, keys });
    const two = await on({ path, keys });
    const [gone, changed, same] = [add(one, 'The user drinks espresso.'), add(one, 'The user has a dog.'), add(one, 'The user goes to bed at ten.')];
    const seen = new Map(one.store.withoutVector('stand-in', 10).map((w) => [w.memory.id, w.seen]));
    two.owner.forget(gone);
    two.owner.confirm(changed);
    const put = (id: string) => one.store.putVector(id, seen.get(id)!, 'stand-in', pack(one.model.embed(id)));
    assert.deepEqual([put(gone), put(changed), put(same)], [false, false, true]);
    assert.deepEqual(vectorIds(two), [same]);
    // Off in one process while the other is at work.
    const embed = one.model.embed.bind(one.model);
    one.model.embed = (text) => { two.node.meaning!.turnOff(); return embed(text); };
    assert.equal(await one.node.meaning!.fill(), 0);
    assert.deepEqual(vectorIds(two), []);
    one.store.close(); two.store.close();
  });

  it('holds for a program that knows nothing of vectors: the store itself ties them to the memory', async () => {
    const t = await on();
    const [x, y] = [add(t, 'The user drinks espresso.'), add(t, 'The user has a dog.')];
    await t.node.meaning!.fill();
    t.store.db.prepare("UPDATE memories SET status = 'forgotten' WHERE id = ?").run(x);
    t.store.db.prepare('DELETE FROM memories WHERE id = ?').run(y);
    assert.deepEqual(vectorIds(t), []);
    const z = add(t, 'The user goes to bed at ten.');
    await t.node.meaning!.fill();
    t.store.db.prepare('INSERT OR REPLACE INTO memories SELECT * FROM memories WHERE id = ?').run(z);
    assert.deepEqual(vectorIds(t), []);
  });
});

describe('the triggers that tie vectors to memories', () => {
  const TRIGGERS = ['kept_apart_follows', 'kept_apart_follows_delete', 'vectors_follow_delete', 'vectors_follow_insert', 'vectors_follow_update'];
  const triggers = (store: Store): string[] => (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as { name: string }[]).map((r) => r.name);

  it('come back when the store is opened, if one is missing, and the vectors are made anew', async () => {
    for (const lost of TRIGGERS) {
      const [path, keys] = [newPath(), deriveKeys(randomBytes(32))];
      const t = await on({ path, keys });
      const [gone, kept] = [add(t, 'The user drinks espresso.'), add(t, 'The user has a dog.')];
      const other = add(t, 'The user takes the train.');
      await t.node.meaning!.fill();
      t.owner.keepApart(gone, kept);
      t.owner.keepApart(other, kept);
      t.store.db.exec(`DROP TRIGGER ${lost}`);
      t.owner.forget(gone);
      t.store.close();
      const again = await on({ path, keys });
      assert.deepEqual([...again.store.keptApart()], [[other, kept].sort().join(' ')], 'nor a pair one of its two');
      assert.deepEqual(triggers(again.store), TRIGGERS, lost);
      assert.deepEqual(vectorIds(again), [], 'a vector may have outlived its memory while the trigger was gone');
      assert.equal(await again.node.meaning!.fill(), 2);
      assert.deepEqual(vectorIds(again), [other, kept].sort());
      again.store.close();
      const third = await on({ path, keys });
      assert.deepEqual(vectorIds(third), [other, kept].sort(), 'a complete store keeps them');
      third.store.close();
    }
  });

  it('are added to a store that version 0.1.0 made', async () => {
    const [path, keys] = [newPath(), deriveKeys(randomBytes(32))];
    const old = makeNode({ path, keys });
    const [dog, train] = [add(old, 'The user has a dog.'), add(old, 'The user takes the train.')];
    // What 0.1.0 did not have.
    for (const name of TRIGGERS) old.store.db.exec(`DROP TRIGGER ${name}`);
    for (const name of ['vectors', 'kept_apart']) old.store.db.exec(`DROP TABLE ${name}`);
    old.store.close();
    const t = await on({ path, keys });
    assert.deepEqual(triggers(t.store), TRIGGERS);
    assert.equal(await t.node.meaning!.fill(), 2);
    t.owner.forget(dog);
    assert.deepEqual(vectorIds(t), [train]);
    t.store.close();
  });
});

describe('backups and vectors', () => {
  it('a backup holds no vector; after a restore, search matches words until the model is there, and then only what was restored gets one', async () => {
    const t = await on();
    t.owner.setupRecovery({ env: {} });
    const [kept, gone] = [add(t, 'The user drinks espresso.'), add(t, 'The user has a dog.')];
    await t.node.meaning!.fill();
    t.owner.forget(gone);
    const archive = buildArchive(t.store, t.owner.identity()!, iso(t.now()));
    const text = JSON.stringify(archive);
    assert.ok(!/vector|stand-in/.test(text));
    const model = new StandIn();
    const r = { ...makeNode({ embedder: model }), model };
    restoreArchive(r.store, archive);
    assert.equal(r.node.meaning!.enabled(), true, 'the owner\'s choice is kept');
    assert.deepEqual(vectorIds(r), []);
    model.broken = true;
    assert.deepEqual(found(r.call(r.agent('B', everything), 'memory_search', { query: 'espresso' })), [kept]);
    model.broken = false;
    await r.node.meaning!.fill();
    assert.deepEqual(vectorIds(r), [kept]);
    assert.deepEqual(r.model.texts, ['The user drinks espresso.']);
  });
});

describe('near-duplicates', () => {
  it('a list of kept pairs that makes no sense does not stop a restore', async () => {
    const t = await on();
    t.owner.setupRecovery({ env: {} });
    const [a, b] = ['The user drinks espresso.', '用户喝咖啡。'].map((s) => add(t, s));
    t.owner.keepApart(a, b);
    const archive = buildArchive(t.store, t.owner.identity()!, iso(t.now()));
    const ext = archive.ext as Record<string, Record<string, unknown>>;
    for (const [pairs, back] of [[5, 0], [{}, 0], ['ab', 0], [[5, null, [a], [1, 2], [a, 'mem_01JD8H0000000000000000000D'], [a, a], [a, b]], 1]] as const) {
      const r = makeNode({ embedder: new StandIn() });
      restoreArchive(r.store, { ...archive, ext: { ...ext, 'pai-node': { ...ext['pai-node'], kept_apart: pairs } } } as typeof archive);
      assert.deepEqual([r.owner.listMemories().length, r.store.keptApart().size], [2, back], JSON.stringify(pairs));
    }
  });

  it('a pair the owner kept comes back with a backup, unless one of the two was forgotten since', async () => {
    const t = await on();
    t.owner.setupRecovery({ env: {} });
    const [a, b, c] = ['The user drinks espresso.', '用户喝咖啡。', 'The user drinks flat whites.'].map((s) => add(t, s));
    const without = JSON.stringify(buildArchive(t.store, t.owner.identity()!, iso(t.now())));
    assert.ok(!without.includes('kept_apart'));
    t.owner.keepApart(b, a);
    t.owner.keepApart(b, c);
    const archive = buildArchive(t.store, t.owner.identity()!, iso(t.now()));
    // What a restore does when a newer backup says that one of them was forgotten (spec 10.3).
    const merged = { ...archive, memories: archive.memories.map((m) => (m.id === c ? { id: c, category: m.category, status: 'forgotten' as const, version: m.version + 1, created_at: m.created_at, updated_at: iso(t.now()) } : m)) };
    for (const [from, pairs] of [[archive, 2], [merged, 1]] as const) {
      const r = { ...makeNode({ embedder: new StandIn() }) };
      restoreArchive(r.store, from as typeof archive);
      assert.equal(r.store.keptApart().size, pairs);
      await r.node.meaning!.fill();
      const shown = (await r.owner.similarPairs()).map((p) => [p.a.id, p.b.id].sort());
      assert.deepEqual(shown, pairs === 2 ? [[a, c].sort()] : []);
    }
  });

  it('a long list is cut to the closest pairs, and whoever asks meanwhile gets the same list', async () => {
    const t = await on();
    for (let i = 0; i < 50; i++) add(t, `The user drinks coffee number ${i}.`);
    await t.node.meaning!.fill();
    const [one, two] = [t.owner.similarPairs(), t.owner.similarPairs()];
    assert.equal((await one).length, 1000, 'of 1225');
    assert.equal(await one, await two);
    assert.notEqual(await t.owner.similarPairs(), await one);
  });

  it('what changed while the pairs were compared is not shown as it was', async () => {
    const t = await on();
    const ids = ['espresso', 'coffee', 'flat whites', 'black coffee'].map((c) => add(t, `The user drinks ${c}.`));
    const changed = add(t, 'The user drinks decaf coffee.');
    await t.node.meaning!.fill();
    let reads = 0;
    const pairs = await t.node.meaning!.nearPairs(() => {
      if (reads++ === 1) {
        t.owner.forget(ids[0]);
        t.owner.keepApart(ids[1], ids[2]);
        // As a device's edit would: the pairs of this memory were found with its old words.
        return t.owner.listMemories().map((m) => (m.id === changed ? { ...m, content: 'The user has a dog.' } : m));
      }
      return t.owner.listMemories();
    });
    assert.equal(reads, 2);
    assert.deepEqual(pairs.map((p) => [p.a.id, p.b.id].sort().join()).sort(), [[ids[1], ids[3]], [ids[2], ids[3]]].map((p) => p.sort().join()).sort());
  });

  const near = async (t: TestNode, id: string): Promise<string[]> => ((await t.owner.similarTo([t.owner.getMemory(id).memory])).get(id) ?? []).map((m) => m.id);

  it('are shown to the owner only, closest first, and nothing is decided by them', async () => {
    const t = await on();
    const [en, zh] = [add(t, 'The user drinks espresso.'), add(t, '用户喝咖啡。')];
    add(t, 'The user has a dog.');
    await t.node.meaning!.fill();
    const pairs = await t.owner.similarPairs();
    assert.deepEqual(pairs.map((p) => [p.a.id, p.b.id].sort()), [[en, zh].sort()]);
    assert.equal(t.owner.listMemories({ status: ['accepted'] }).length, 3);
  });

  it('two slots are two things, however alike', async () => {
    const t = await on();
    add(t, 'The user drinks espresso.', 'preference.food', { key: 'morning_coffee' });
    add(t, 'The user drinks flat whites.', 'preference.food', { key: 'evening_coffee' });
    await t.node.meaning!.fill();
    assert.deepEqual(await t.owner.similarPairs(), []);
  });

  it('a pair the owner keeps is not shown again, and the note goes when either memory does', async () => {
    const t = await on();
    const [x, y] = [add(t, 'The user drinks espresso.'), add(t, '用户喝咖啡。')];
    await t.node.meaning!.fill();
    t.owner.keepApart(y, x);
    assert.deepEqual(await t.owner.similarPairs(), []);
    assert.equal(t.store.keptApart().size, 1);
    t.owner.forget(x);
    assert.equal(t.store.keptApart().size, 0);
    assert.throws(() => t.owner.keepApart(y, y), /two different/);
  });

  it('the owner sees what a waiting proposal is close to; its vector is not stored', async () => {
    const t = await on();
    const a = t.agent('A', [{ category: 'preference.*', actions: ['read', 'propose'], auto_accept_up_to: 'none' }]);
    const id = add(t, 'The user drinks espresso.');
    await t.node.meaning!.fill();
    const p = t.call(a, 'memory_propose', { category: 'preference.food', content: '用户喝咖啡。' });
    assert.deepEqual(await near(t, p.id), [id]);
    assert.deepEqual(vectorIds(t), [id]);
    const slot = add(t, 'The user drinks flat whites.', 'preference.food', { key: 'morning_coffee' });
    await t.node.meaning!.fill();
    const q = t.call(a, 'memory_propose', { category: 'preference.food', key: 'evening_coffee', content: 'The user drinks decaf coffee.' });
    assert.deepEqual(await near(t, q.id), [id], `not ${slot}: two slots are two things`);
  });
});

describe('installing the model', () => {
  const tokenizer = (extra = '') => JSON.stringify({
    added_tokens: [{ content: '<bos>', id: 2 }, { content: '<eos>', id: 1 }], pre_tokenizer: { type: 'Metaspace', prepend_scheme: 'always' }, extra,
    model: { type: 'BPE', byte_fallback: true, vocab: { '<pad>': 0, '<eos>': 1, '<bos>': 2, '\u2581': 3, a: 4, b: 5, ab: 6, '\u2581ab': 7, '<0xE7>': 8, '<0x8C>': 9, '<0xAB>': 10 } },
  });
  const file = (name: string, text: string) => ({ name, url: `https://models.invalid/${name}`, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') });
  const good = { 'tokenizer.json': tokenizer(), 'model.onnx': 'numbers' };
  const built = join(dir, 'expected-vocab.bin');
  writeFileSync(join(dir, 'expected.json'), good['tokenizer.json']);
  buildVocab(join(dir, 'expected.json'), built);
  const spec: ModelSpec = {
    id: 'small', name: 'small', license: 'none', source: 'https://models.invalid',
    files: { model: file('model.onnx', good['model.onnx']), tokenizer: file('tokenizer.json', good['tokenizer.json']), vocab: { name: 'vocab.bin', bytes: statSync(built).size, sha256: sha256File(built) } },
  };
  let homes = 0;
  const newHome = (): string => { const home = join(dir, `home-${++homes}`); mkdirSync(home); return home; };
  /** Answers with these files. `slow` gives the event loop to others between two pieces of a file. */
  const serve = (files: Record<string, string | undefined>, slow = 0) => (async (url: string | URL | Request) => {
    const text = files[String(url).split('/').at(-1)!];
    if (text === undefined) return new Response('', { status: 404 });
    return new Response(new ReadableStream({ async start(c) { for (const ch of [text.slice(0, 3), text.slice(3)]) { c.enqueue(Buffer.from(ch)); await new Promise((r) => { setTimeout(r, slow); }); } c.close(); } }));
  }) as typeof fetch;

  it('installs the pinned files, and makes a word list that reads text', async () => {
    const home = newHome();
    await installModel(home, { spec, fetch: serve(good) });
    assert.ok(isIntact(home, spec));
    assert.deepEqual(readdirSync(join(home, 'models')), ['small']);
    assert.deepEqual(readdirSync(modelDir(home, spec)).sort(), ['model.onnx', 'vocab.bin']);
    assert.deepEqual(new Vocab(join(modelDir(home, spec), 'vocab.bin')).encode('ab  a猫'), [2, 7, 3, 4, 8, 9, 10, 1]);
  });

  it('refuses a file that is not the pinned one, and leaves nothing behind', async () => {
    for (const [name, files] of Object.entries({
      changed: { ...good, 'model.onnx': 'numberz' }, larger: { ...good, 'model.onnx': 'numbers and more' }, missing: { ...good, 'model.onnx': undefined },
      'another tokenizer': { ...good, 'tokenizer.json': tokenizer('x') },
    })) {
      const home = newHome();
      await assert.rejects(installModel(home, { spec, fetch: serve(files) }), ModelError, name);
      assert.equal(isInstalled(home, spec), false);
      assert.deepEqual(readdirSync(join(home, 'models')), []);
    }
    const [home, from] = [newHome(), newHome()];
    writeFileSync(join(from, 'tokenizer.json'), good['tokenizer.json']); writeFileSync(join(from, 'model.onnx'), 'numberz');
    await assert.rejects(installModel(home, { spec, from }), /not the expected file/);
    await assert.rejects(installModel(home, { spec, from: join(from, 'nowhere') }), /ENOENT/);
    mkdirSync(join(from, 'odd', 'tokenizer.json'), { recursive: true });
    await assert.rejects(installModel(home, { spec, from: join(from, 'odd') }), /not the expected file/, 'a folder, or a pipe, under the name of the file');
    await assert.rejects(installModel(home, { spec, fetch: (() => Promise.reject(new TypeError('offline'))) as typeof fetch }), /Check the connection/);
    assert.deepEqual(readdirSync(join(home, 'models')), []);
  });

  it('two installs at once do not touch each other\'s files', async () => {
    const home = newHome();
    const [bad, first, second] = await Promise.allSettled([
      installModel(home, { spec, fetch: serve({ ...good, 'model.onnx': 'numberz' }, 9) }),
      installModel(home, { spec, fetch: serve(good, 3) }), installModel(home, { spec, fetch: serve(good, 3) }),
    ]);
    assert.deepEqual([first.status, second.status], ['fulfilled', 'fulfilled']);
    assert.ok(bad.status === 'rejected' || isIntact(home, spec));
    assert.ok(isIntact(home, spec));
    assert.deepEqual(readdirSync(join(home, 'models')), ['small']);
  });

  it('replaces a damaged model, and clears up after an install that was stopped', async () => {
    const home = newHome();
    await installModel(home, { spec, fetch: serve(good) });
    writeFileSync(join(modelDir(home, spec), 'model.onnx'), 'numberz');
    assert.ok(isInstalled(home, spec) && !isIntact(home, spec));
    const [old, young, slow] = ['small.new-old', 'small.new-young', 'small.new-slow'].map((n) => join(home, 'models', n));
    for (const d of [old, young, slow]) { mkdirSync(d); writeFileSync(join(d, 'model.onnx'), 'num'); }
    utimesSync(join(old, 'model.onnx'), 1, 1);
    for (const d of [old, slow]) utimesSync(d, 1, 1);
    await installModel(home, { spec, fetch: serve(good) });
    assert.ok(isIntact(home, spec));
    assert.deepEqual([old, young, slow].map((d) => existsSync(d)), [false, true, true], 'the others may still be at work');
    removeModel(home, spec);
    assert.deepEqual(readdirSync(join(home, 'models')), []);
  });

  it('replaces a model that cannot be read, and takes read-only files from a folder', async () => {
    const [home, from] = [newHome(), newHome()];
    for (const [name, text] of Object.entries(good)) { writeFileSync(join(from, name), text); chmodSync(join(from, name), 0o444); }
    await installModel(home, { spec, from });
    const model = join(modelDir(home, spec), 'model.onnx');
    assert.equal(statSync(model).mode & 0o777, 0o600);
    writeFileSync(model, 'numberz');
    chmodSync(model, 0);
    assert.equal(isIntact(home, spec), false);
    await installModel(home, { spec, from });
    assert.ok(isIntact(home, spec));
  });
});
