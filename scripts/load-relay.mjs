// The load test for the relay (docs/RELAY.md).
//
//   npm run build && node scripts/load-relay.mjs [--only name,name] [--relay <cli.js>] [--installs 10000] [--store-gb 1]
//
// It starts relays of its own on this computer, in processes of their own, with
// throwaway data files, and refuses to talk to anything else. Clients are told
// apart by X-Forwarded-For, as they are behind a load balancer. With --relay it
// tries another build of the relay, to compare.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { blake2b, b64u } from '../dist/crypto.js';

const { values: options } = parseArgs({
  options: {
    only: { type: 'string' },
    relay: { type: 'string', default: fileURLToPath(new URL('../dist/relay/cli.js', import.meta.url)) },
    installs: { type: 'string', default: '10000' },
    'store-gb': { type: 'string', default: '1' },
    seconds: { type: 'string', default: '20' },
  },
});
const INSTALLS = Number(options.installs);
const STORE_GB = Number(options['store-gb']);
const SECONDS = Number(options.seconds);

const SMALL = 1072;
const LARGE = 65584;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const HOST = '127.0.0.1';
const EMPTY_HASH = b64u(blake2b(new Uint8Array(0)));

const say = (text) => process.stdout.write(`${text}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const id26 = () => Array.from(randomBytes(26), (b) => ALPHABET[b & 31]).join('');
const ip = (n) => `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
const ms = (n) => (n < 10 ? n.toFixed(1) : n.toFixed(0));

// ---- the relay under test -----------------------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), 'pai-load-'));

// Asks `ps` about a process. The shell is started once: macOS cannot start programs from a process with 20,000 open connections.
const ps = spawn('/bin/sh', ['-c', 'while read pid; do ps -o rss=,time= -p "$pid" || echo gone; done'], { stdio: ['pipe', 'pipe', 'ignore'] });
const psAnswers = createInterface({ input: ps.stdout })[Symbol.asyncIterator]();
async function measure(pid) {
  ps.stdin.write(`${pid}\n`);
  return (await psAnswers.next()).value.trim();
}
const running = new Set();
let serial = 0;

class RelayProcess {
  constructor(data) {
    this.data = data;
    this.isNew = existsSync(join(options.relay, '..', 'store.js'));
  }

  async start() {
    const args = [options.relay, '--data', this.data, '--port', '0', '--trust-proxy'];
    if (this.isNew) {
      if (!existsSync(this.data)) execFileSync(process.execPath, [options.relay, 'init', '--data', this.data], { stdio: 'ignore' });
      this.socket = join(dir, `${++serial}.sock`);
      args.push('--admin', this.socket, '--counts', '--idle-timeout', '75', ...this.extra ?? []);
    }
    const began = performance.now();
    this.child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    running.add(this.child);
    this.log = '';
    this.child.stderr.on('data', (c) => { this.log += c; });
    this.child.stdout.on('data', () => undefined);
    this.ended = new Promise((resolve) => this.child.once('exit', (code, signal) => { this.exit = signal ?? code; running.delete(this.child); resolve(); }));
    while (!/listening on \S+:([0-9]+)/.test(this.log)) {
      if (this.exit !== undefined) throw new Error(`The relay did not start: ${this.log}`);
      await sleep(5);
    }
    this.port = Number(/listening on \S+:([0-9]+)/.exec(this.log)[1]);
    this.startMs = performance.now() - began;
    return this;
  }

  /** Memory in MB and processor time in seconds, as the system sees them. */
  async usage() {
    const [rss, time] = (await measure(this.child.pid)).split(/\s+/);
    return { mb: Math.round(Number(rss) / 1024), cpu: time.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) };
  }

  async stop() {
    if (this.exit === undefined) this.child.kill('SIGTERM');
    await this.ended;
  }
}

// ---- clients --------------------------------------------------------------------------------

function newInbox() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { id: `ibx_${id26()}`, privateKey, pk: publicKey.export({ format: 'der', type: 'spki' }).subarray(-32) };
}

function auth(inbox, method, target, body) {
  const ts = Math.floor(Date.now() / 1000);
  const hash = body ? b64u(blake2b(body)) : EMPTY_HASH;
  const sig = sign(null, Buffer.from(`PAI-RELAY/0.1\n${method}\n${target}\n${ts}\n${hash}`), inbox.privateKey);
  return `PAI-Sig ts=${ts},sig=${sig.toString('base64url')}`;
}

// The connections a balancer would keep to the relay.
const agent = new Agent({ keepAlive: true, maxSockets: 200 });

/** One request. Resolves with the status (0 if the connection failed), the time it took and the size of the answer. */
function send(port, method, target, { from, inbox, body, keep = false } = {}) {
  const headers = { 'X-Forwarded-For': from ?? ip(1) };
  if (inbox) headers.Authorization = auth(inbox, method, target, body);
  if (body) headers['Content-Length'] = body.length;
  const began = performance.now();
  return new Promise((resolve) => {
    const req = request({ host: HOST, port, method, path: target, headers, agent }, (res) => {
      let size = 0;
      const chunks = [];
      res.on('data', (c) => { size += c.length; if (keep) chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, ms: performance.now() - began, size, text: keep ? Buffer.concat(chunks).toString() : undefined }));
      res.on('error', () => resolve({ status: 0, ms: performance.now() - began, size }));
    });
    req.on('error', () => resolve({ status: 0, ms: performance.now() - began, size: 0 }));
    req.end(body);
  });
}

// The system hands out only about 16,000 ports by itself. Streams take theirs from below that range.
let nextPort = 10_000;
/** Opens a stream on a bare connection. `onNew` is called for each event. */
function listen(port, inbox, from, onNew) {
  const target = `/v1/inboxes/${inbox.id}/listen`;
  return new Promise((resolve) => {
    const attempt = (tries) => {
      const localPort = nextPort;
      nextPort = nextPort >= 48_000 ? 10_000 : nextPort + 1;
      const socket = connect({ host: HOST, port, localPort, localAddress: HOST });
      const stream = { status: 0, open: false, socket };
      socket.on('connect', () => socket.write(`GET ${target} HTTP/1.1\r\nHost: relay\r\nX-Forwarded-For: ${from}\r\nAuthorization: ${auth(inbox, 'GET', target)}\r\n\r\n`));
      socket.on('data', (c) => {
        const text = c.toString('latin1');
        if (stream.status === 0) {
          stream.status = Number(text.slice(9, 12));
          stream.open = stream.status === 200;
          resolve(stream);
        }
        if (text.includes('event: new')) onNew?.();
        // The end of the stream. The old build leaves the connection open behind it.
        if (text.endsWith('\r\n0\r\n\r\n') || text.startsWith('0\r\n\r\n')) stream.open = false;
      });
      socket.on('close', () => { stream.open = false; resolve(stream); });
      socket.on('error', (err) => {
        if (err.code === 'EADDRINUSE' && tries < 50) attempt(tries + 1);
        else resolve(stream);
      });
    };
    attempt(0);
  });
}

async function pool(items, width, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  }));
}

/** Starts `perSecond` calls a second for some seconds, whether or not the earlier ones have been answered, as independent clients do. */
async function steady(perSecond, seconds, fn) {
  const calls = [];
  const began = performance.now();
  for (let n = 0; ; ) {
    const elapsed = (performance.now() - began) / 1000;
    if (elapsed >= seconds) break;
    for (const due = Math.floor(elapsed * perSecond); n < due; n++) calls.push(fn(n));
    await sleep(2);
  }
  return Promise.all(calls);
}

function summary(results) {
  const times = results.map((r) => r.ms).sort((a, b) => a - b);
  const at = (q) => times[Math.min(times.length - 1, Math.floor(times.length * q))] ?? 0;
  const by = {};
  for (const r of results) by[r.status] = (by[r.status] ?? 0) + 1;
  return `${results.length} requests, half within ${ms(at(0.5))} ms, 99 of 100 within ${ms(at(0.99))} ms, slowest ${ms(times.at(-1) ?? 0)} ms; answers ${JSON.stringify(by)}`;
}

/** Inboxes put straight into the data file before the relay starts: registering thousands one by one is not what is tested. */
function seedInboxes(relay, inboxes) {
  const db = new DatabaseSync(relay.data);
  db.exec('BEGIN');
  const insert = db.prepare('INSERT INTO inboxes (id, owner_pk, created_ms, last_fetch_ms) VALUES (?, ?, ?, ?)');
  for (const i of inboxes) insert.run(i.id, i.pk, Date.now(), Date.now());
  db.exec('COMMIT');
  db.close();
}

/** Messages put straight into the data file. `total` bytes of envelopes, spread over the inboxes. */
function seedMessages(relay, inboxes, perInbox, size, receivedMs) {
  const db = new DatabaseSync(relay.data);
  db.exec('PRAGMA synchronous = OFF; PRAGMA journal_mode = WAL');
  const insert = db.prepare('INSERT INTO messages (inbox, msg_id, received_ms, envelope) VALUES (?, ?, ?, ?)');
  const envelope = randomBytes(size);
  const prefix = id26().slice(0, 14);
  let n = 0;
  for (const inbox of inboxes) {
    db.exec('BEGIN');
    for (let i = 0; i < perInbox; i++) insert.run(inbox.id, `rm_${prefix}${String(n++).padStart(12, '0')}`, receivedMs, envelope);
    db.exec('COMMIT');
  }
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
  return n;
}

/** A relay with its data file made, and not started: what follows can still be put into the file. */
async function fresh() {
  const relay = new RelayProcess(join(dir, `${++serial}.db`));
  await relay.start();
  await relay.stop();
  relay.exit = undefined;
  return relay;
}

// ---- the tests ------------------------------------------------------------------------------------

const tests = {
  /** Every assumed install at work: a stream each, a fetch every 15 seconds each, and messages between them. */
  async installs() {
    const relay = await fresh();
    const inboxes = Array.from({ length: INSTALLS }, newInbox);
    seedInboxes(relay, inboxes);
    await relay.start();
    const arrivals = new Map();
    const delays = [];
    const streams = [];
    const began = performance.now();
    await pool(inboxes, 100, async (inbox, i) => {
      streams.push(await listen(relay.port, inbox, ip(i), () => {
        const at = arrivals.get(inbox.id);
        if (at !== undefined) { delays.push(performance.now() - at); arrivals.delete(inbox.id); }
      }));
    });
    const opened = (performance.now() - began) / 1000;
    say(`  ${streams.filter((s) => s.open).length} of ${INSTALLS} streams opened in ${opened.toFixed(1)} s (${Math.round(INSTALLS / opened)} a second)`);

    const before = await relay.usage();
    const fetchRate = INSTALLS / 15;
    const deliverRate = (INSTALLS * 300) / 86_400 * 10; // 300 messages a day each, ten times as dense in a busy hour
    const [fetches, deliveries] = await Promise.all([
      steady(fetchRate, SECONDS, (n) => {
        const i = (n * 7919) % INSTALLS;
        return send(relay.port, 'GET', `/v1/inboxes/${inboxes[i].id}/messages?limit=20`, { inbox: inboxes[i], from: ip(i) });
      }),
      steady(deliverRate, SECONDS, (n) => {
        const i = (n * 104_729) % INSTALLS;
        arrivals.set(inboxes[i].id, performance.now());
        return send(relay.port, 'POST', `/v1/inboxes/${inboxes[i].id}/messages`, { body: randomBytes(SMALL), from: ip((i + 1) % INSTALLS) });
      }),
    ]);
    const after = await relay.usage();
    say(`  fetches at ${Math.round(fetchRate)} a second: ${summary(fetches)}`);
    say(`  deliveries at ${Math.round(deliverRate)} a second: ${summary(deliveries)}`);
    delays.sort((a, b) => a - b);
    say(`  "new" reached the listener: ${delays.length} times, half within ${ms(delays[delays.length >> 1] ?? 0)} ms, 99 of 100 within ${ms(delays[Math.floor(delays.length * 0.99)] ?? 0)} ms`);
    say(`  the relay used ${(((after.cpu - before.cpu) / SECONDS) * 100).toFixed(0)} percent of one processor and ${after.mb} MB; ${streams.filter((s) => s.open).length} streams still open`);
    for (const s of streams) s.socket.destroy();
    await relay.stop();
  },

  /** The most one relay can do, to know how far the above is from it. */
  async ceiling() {
    const relay = await fresh();
    const inboxes = Array.from({ length: 2000 }, newInbox);
    seedInboxes(relay, inboxes);
    await relay.start();
    for (const [what, call] of [
      ['fetches of an empty inbox', (n) => send(relay.port, 'GET', `/v1/inboxes/${inboxes[n % 2000].id}/messages?limit=20`, { inbox: inboxes[n % 2000], from: ip(n) })],
      ['deliveries of 1 KB', (n) => send(relay.port, 'POST', `/v1/inboxes/${inboxes[n % 2000].id}/messages`, { body: randomBytes(SMALL), from: ip(n) })],
    ]) {
      let n = 0;
      const until = performance.now() + 5000;
      const results = [];
      await Promise.all(Array.from({ length: 100 }, async () => { while (performance.now() < until) results.push(await call(n++)); }));
      say(`  ${what}: ${Math.round(results.length / 5)} a second; ${summary(results)}`);
    }
    await relay.stop();
  },

  /** A store with a lot in it: starting, delivering to a full inbox, fetching, and all of it expiring. */
  async store() {
    const relay = await fresh();
    const full = newInbox();
    const [small, large] = [Array.from({ length: 40 }, newInbox), Array.from({ length: Math.ceil((STORE_GB * 1e9) / (400 * LARGE)) }, newInbox)];
    seedInboxes(relay, [full, ...small, ...large]);
    const now = Date.now();
    let n = seedMessages(relay, [full], 4999, SMALL, now);
    n += seedMessages(relay, small, 4000, SMALL, now);
    n += seedMessages(relay, large, 400, LARGE, now);
    const envelopes = (4999 + 40 * 4000) * SMALL + large.length * 400 * LARGE;
    await relay.start();
    say(`  ${n} messages, ${(envelopes / 1e9).toFixed(2)} GB of envelopes, file ${(statSync(relay.data).size / 1e9).toFixed(2)} GB; started in ${ms(relay.startMs)} ms`);
    const other = small[0];
    say(`  deliveries to an inbox with 4,000 messages: ${summary(await steady(100, 5, (k) => send(relay.port, 'POST', `/v1/inboxes/${small[k % 40].id}/messages`, { body: randomBytes(SMALL), from: ip(k) })))}`);
    await send(relay.port, 'POST', `/v1/inboxes/${full.id}/messages`, { body: randomBytes(SMALL) });
    say(`  deliveries to a full inbox: ${summary(await steady(20, 5, (k) => send(relay.port, 'POST', `/v1/inboxes/${full.id}/messages`, { body: randomBytes(SMALL), from: ip(k) })))}`);
    say(`  fetches of 20 from an inbox with 4,000: ${summary(await steady(100, 5, (k) => send(relay.port, 'GET', `/v1/inboxes/${other.id}/messages?limit=20`, { inbox: other, from: ip(k) })))}`);
    await relay.stop();

    // All of it 30 days old at once, with clients at work meanwhile.
    const db = new DatabaseSync(relay.data);
    db.exec('PRAGMA synchronous = OFF');
    db.prepare('UPDATE messages SET received_ms = ?').run(now - 31 * 86_400_000);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    relay.exit = undefined;
    await relay.start();
    if (!relay.isNew) {
      say('  expiry: this build deletes everything in one step after ten minutes; not tried here');
      await relay.stop();
      return;
    }
    const began = performance.now();
    let done;
    let widest = 0;
    const counting = (async () => {
      while (done === undefined) {
        const { messages } = JSON.parse((await promisify(execFile)(process.execPath, [options.relay, 'admin', '--socket', relay.socket, 'counts'])).stdout);
        if (existsSync(`${relay.data}-wal`)) widest = Math.max(widest, statSync(`${relay.data}-wal`).size);
        if (messages < 1000) done = performance.now() - began;
        else await sleep(200);
      }
    })();
    const during = [];
    while (done === undefined && performance.now() - began < 240_000) during.push(...await steady(50, 1, (k) => send(relay.port, 'GET', `/v1/inboxes/${other.id}/messages?limit=20`, { inbox: other, from: ip(k) })));
    await counting;
    say(`  all of it expired and was deleted in ${(done / 1000).toFixed(1)} s, with a write-ahead log of at most ${(widest / 1e6).toFixed(0)} MB`);
    say(`  fetches meanwhile: ${summary(during)}`);
    await relay.stop();
  },

  /** A flood from many addresses, and whether a new client is still let in. */
  async flood() {
    const relay = await fresh();
    const inbox = newInbox();
    seedInboxes(relay, [inbox]);
    await relay.start();
    const before = await relay.usage();
    let n = 0;
    const until = performance.now() + 60_000;
    const answers = {};
    // 110,000 different addresses within a minute, each with two counts to keep: more than one table of the old
    // build holds, which is 200,000, and more than each table of the new one, which is 100,000.
    await Promise.all(Array.from({ length: 150 }, async () => {
      while (n < 110_000 && performance.now() < until) {
        const k = n++;
        const { status } = await send(relay.port, 'PUT', `/v1/drops/${id26()}`, { from: ip(100_000 + k), body: randomBytes(41) });
        answers[status] = (answers[status] ?? 0) + 1;
      }
    }));
    say(`  ${n} addresses put a drop each: ${JSON.stringify(answers)}; the relay holds ${(await relay.usage()).mb} MB (${before.mb} before)`);
    const newcomers = await steady(100, 5, (k) => send(relay.port, 'GET', `/v1/inboxes/${inbox.id}/messages?limit=20`, { inbox, from: ip(9_000_000 + k) }));
    say(`  new clients afterwards: ${summary(newcomers)}`);
    await relay.stop();
  },

  /** Section 7, first gap: fetching the same large messages over and over. */
  async fetching() {
    const relay = await fresh();
    const all = Array.from({ length: 8 }, newInbox);
    const inboxes = all.slice(0, 4);
    const others = Array.from({ length: 200 }, newInbox);
    seedInboxes(relay, [...all, ...others]);
    seedMessages(relay, all, 400, LARGE, Date.now());
    seedMessages(relay, others, 1, SMALL, Date.now());
    await relay.start();
    const before = await relay.usage();
    let bytes = 0;
    let largest = 0;
    const statuses = {};
    const until = performance.now() + 10_000;
    let n = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (performance.now() < until) {
        const inbox = inboxes[n++ % 4];
        const r = await send(relay.port, 'GET', `/v1/inboxes/${inbox.id}/messages?limit=100`, { inbox, from: ip(5) });
        bytes += r.size;
        largest = Math.max(largest, r.size);
        statuses[r.status] = (statuses[r.status] ?? 0) + 1;
        if (r.status !== 200) await sleep(50);
      }
    }));
    say(`  one address in 10 s got ${(bytes / 1e6).toFixed(0)} MB, at most ${(largest / 1e6).toFixed(1)} MB in one answer; answers ${JSON.stringify(statuses)}; ${((((await relay.usage()).cpu - before.cpu) / 10) * 100).toFixed(0)} percent of one processor`);
    const honest = await steady(50, 3, (k) => send(relay.port, 'GET', `/v1/inboxes/${inboxes[0].id}/listen-not`, { from: ip(1000 + k) }));
    say(`  others afterwards: ${summary(honest)}`);

    // The same, without taking the answers, from other inboxes, whose budgets are untouched.
    // The old build holds 8.7 MB for each of them, so it is given fewer.
    const clients = relay.isNew ? 400 : 100;
    const stuck = await Promise.all(Array.from({ length: clients }, (_, k) => new Promise((resolve) => {
      const inbox = all[4 + (k % 4)];
      const target = `/v1/inboxes/${inbox.id}/messages?limit=100`;
      const socket = connect({ host: HOST, port: relay.port });
      socket.on('connect', () => { socket.pause(); socket.write(`GET ${target} HTTP/1.1\r\nHost: relay\r\nX-Forwarded-For: ${ip(2000 + k)}\r\nAuthorization: ${auth(inbox, 'GET', target)}\r\n\r\n`); resolve(socket); });
      socket.on('error', () => resolve(socket));
    })));
    await sleep(2000);
    say(`  ${clients} clients that ask and do not read: the relay holds ${relay.exit === undefined ? `${(await relay.usage()).mb} MB` : `nothing any more, it ended (${relay.exit})`}`);
    if (relay.exit === undefined) say(`  others meanwhile, each fetching its message: ${summary(await steady(40, 5, (k) => send(relay.port, 'GET', `/v1/inboxes/${others[k].id}/messages?limit=20`, { inbox: others[k], from: ip(5000 + k) })))}`);
    for (const s of stuck) s.destroy();
    await relay.stop();
  },

  /** Section 7: deliveries that are begun and never finished, to an inbox that exists. */
  async unfinished() {
    const relay = await fresh();
    const [mine, honest] = [newInbox(), newInbox()];
    seedInboxes(relay, [mine, honest]);
    await relay.start();
    const before = await relay.usage();
    const sockets = [];
    const part = randomBytes(LARGE - 1);
    const wanted = Array.from({ length: 12_000 }, (_, k) => k);
    await pool(wanted, 100, (k) => new Promise((resolve) => {
      const socket = connect({ host: HOST, port: relay.port, localAddress: HOST });
      sockets.push(socket);
      socket.on('error', () => resolve());
      socket.on('connect', () => socket.write(`POST /v1/inboxes/${mine.id}/messages HTTP/1.1\r\nHost: relay\r\nX-Forwarded-For: ${ip(3000 + (k % 20))}\r\nContent-Length: ${LARGE}\r\n\r\n`, () => socket.write(part, () => resolve())));
    }));
    await sleep(1000);
    say(`  12,000 unfinished deliveries of 64 KB from 20 addresses: the relay holds ${relay.exit === undefined ? `${(await relay.usage()).mb} MB (${before.mb} before)` : `nothing any more, it ended (${relay.exit})`}`);
    if (relay.exit === undefined) say(`  others meanwhile: ${summary(await steady(50, 5, (k) => send(relay.port, 'POST', `/v1/inboxes/${honest.id}/messages`, { body: randomBytes(LARGE), from: ip(6000 + k) })))}`);
    for (const s of sockets) s.destroy();
    await relay.stop();
  },

  /** A million inboxes: starting, the daily list with clients at work, and registering them again from it. */
  async inboxes() {
    const relay = await fresh();
    if (!relay.isNew) return say('  only for a build that has the list of inboxes');
    const mine = newInbox();
    seedInboxes(relay, [mine]);
    const db = new DatabaseSync(relay.data);
    db.exec('PRAGMA synchronous = OFF; BEGIN');
    const insert = db.prepare('INSERT INTO inboxes (id, owner_pk, created_ms, last_fetch_ms) VALUES (?, ?, ?, ?)');
    for (let i = 1; i < 1_000_000; i++) insert.run(`ibx_${id26()}`, randomBytes(32), Date.now(), Date.now());
    db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    await relay.start();
    say(`  started in ${ms(relay.startMs)} ms and holds ${(await relay.usage()).mb} MB; file ${(statSync(relay.data).size / 1e6).toFixed(0)} MB`);
    const list = join(dir, 'inboxes.txt');
    await relay.stop();
    relay.exit = undefined;
    relay.extra = ['--inbox-list', list];
    const began = performance.now();
    await relay.start();
    let listed;
    const waiting = (async () => { while (!existsSync(list)) await sleep(20); listed = performance.now() - began; })();
    const during = [];
    while (listed === undefined) during.push(...await steady(100, 1, (k) => send(relay.port, 'GET', `/v1/inboxes/${mine.id}/messages?limit=20`, { inbox: mine, from: ip(k) })));
    await waiting;
    say(`  the list of ${(statSync(list).size / 1e6).toFixed(0)} MB was there ${(listed / 1000).toFixed(1)} s after the start; fetches meanwhile: ${summary(during)}`);
    await relay.stop();
    const again = performance.now();
    execFileSync(process.execPath, [options.relay, 'restore', '--data', join(dir, 'restored.db'), '--inbox-list', list], { stdio: 'ignore' });
    say(`  registered again from the list in ${((performance.now() - again) / 1000).toFixed(1)} s`);
  },

  /** Section 7: one client taking every stream. The default total is 20,000. */
  async streams() {
    const relay = await fresh();
    const greedy = Array.from({ length: 5000 }, newInbox);
    const honest = Array.from({ length: 200 }, newInbox);
    seedInboxes(relay, [...greedy, ...honest]);
    await relay.start();
    const wanted = greedy.flatMap((inbox, i) => [0, 1, 2, 3].map((k) => ({ inbox, from: i })));
    const opened = [];
    // One address may ask 600 times a minute, so an attacker needs time or, as here, looks like several for the asking.
    // Every group of 500 streams comes from one address.
    for (let round = 0; round < 4; round++) {
      await pool(wanted.filter((_, i) => i % 4 === round), 100, async (w, i) => { opened.push(await listen(relay.port, w.inbox, ip(50 + (i % 40)))); });
      await sleep(1000); // a fresh second, so that the signatures differ
    }
    const all = opened.filter((s) => s.open).length;
    const refused = {};
    for (const s of opened) if (s.status !== 200) refused[s.status] = (refused[s.status] ?? 0) + 1;
    if (Object.keys(refused).length > 0) say(`  not opened: ${JSON.stringify(refused)}`);
    const own = [];
    await pool(honest, 50, async (inbox, i) => { own.push(await listen(relay.port, inbox, ip(5000 + i))); });
    const by = {};
    for (const s of own) by[s.status] = (by[s.status] ?? 0) + 1;
    await sleep(500);
    say(`  40 addresses hold ${all} streams; then 200 honest clients: ${JSON.stringify(by)}, ${own.filter((s) => s.open).length} open; the 40 hold ${opened.filter((s) => s.open).length}; ${(await relay.usage()).mb} MB`);
    const beat = await steady(50, 27, (k) => send(relay.port, 'GET', '/', { from: ip(7000 + k) }));
    say(`  others while every stream gets its comment line: ${summary(beat)}`);
    for (const s of [...opened, ...own]) s.socket.destroy();
    await sleep(1500);
    say(`  after all of them vanished at once: ${summary([await send(relay.port, 'GET', '/', {})])}; the relay ${relay.exit === undefined ? 'goes on' : `ended (${relay.exit})`}`);
    await relay.stop();
  },

  /** Section 7: a signed `listen` sent again by somebody who saw it. */
  async replay() {
    const relay = await fresh();
    const inbox = newInbox();
    seedInboxes(relay, [inbox]);
    await relay.start();
    const target = `/v1/inboxes/${inbox.id}/listen`;
    const header = auth(inbox, 'GET', target);
    const raw = () => new Promise((resolve) => {
      const socket = connect({ host: HOST, port: relay.port }, () => socket.write(`GET ${target} HTTP/1.1\r\nHost: relay\r\nX-Forwarded-For: ${ip(3)}\r\nAuthorization: ${header}\r\n\r\n`));
      const s = { socket, open: true };
      socket.on('data', (c) => {
        const text = c.toString('latin1');
        s.status ??= Number(text.slice(9, 12));
        if (text.endsWith('0\r\n\r\n')) s.open = false;
        resolve(s);
      });
      socket.on('close', () => { s.open = false; resolve(s); });
      socket.on('error', () => undefined);
    });
    const own = await raw();
    const copies = [];
    for (let i = 0; i < 6; i++) copies.push(await raw());
    await sleep(100);
    say(`  the owner's stream is ${own.open ? 'still open' : 'gone'} after six copies of its request, which got ${copies.map((c) => c.status).join(', ')}`);
    for (const s of [own, ...copies]) s.socket.destroy();
    await relay.stop();
  },

  /** A connection left idle for longer than the relay waits for a request's head, then used again, as a balancer does. */
  async idle() {
    const relay = await fresh();
    await relay.start();
    if (!relay.isNew) return void (say('  this build closes an idle connection after 5 seconds'), await relay.stop());
    const socket = connect({ host: HOST, port: relay.port });
    let text = '';
    let open = true;
    socket.on('data', (c) => { text += c; }).on('close', () => { open = false; });
    socket.write('GET / HTTP/1.1\r\nHost: relay\r\n\r\n');
    await sleep(45_000);
    if (open) socket.write('GET / HTTP/1.1\r\nHost: relay\r\n\r\n');
    await sleep(500);
    say(`  after 45 s of silence the connection was ${open ? 'open' : 'closed'}, and ${text.split('HTTP/1.1 200').length - 1} of 2 requests on it were answered`);
    socket.destroy();
    await relay.stop();
  },
};

try {
  const chosen = options.only ? options.only.split(',') : Object.keys(tests);
  say(`Node ${process.version}, ${options.relay}`);
  for (const name of chosen) {
    if (!tests[name]) throw new Error(`There is no test ${name}. There are: ${Object.keys(tests).join(', ')}`);
    const began = performance.now();
    say(`\n${name}`);
    await tests[name]();
    say(`  (${((performance.now() - began) / 1000).toFixed(0)} s)`);
  }
} finally {
  for (const child of running) child.kill('SIGKILL');
  agent.destroy();
  ps.kill();
  rmSync(dir, { recursive: true, force: true });
}
