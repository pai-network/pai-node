#!/usr/bin/env node
// A home node and a relay on this computer, for testing a device SDK that runs
// somewhere else: in the iOS Simulator, in an Android emulator, in a test
// program in another language.
//
//   npm run build && node sdk/tools/bench.mjs                    start, print one line of JSON, run until stopped
//   node sdk/tools/bench.mjs -- flutter test integration_test    start, run a command with the settings in its
//                                                               environment, stop, and end with its exit code
//
// The node lives in a new temporary folder that is deleted at the end. The
// real one (~/.pai-node) is never read or written.
//
// The program under test cannot start `pai-node` itself when it runs in a
// simulator, so this offers the node's command line over HTTP, on the loopback
// address only and behind a token that is new for every run:
//
//   POST /cli       {"args": ["memory", "list"]}   ->  {"code": 0, "stdout": "...", "stderr": "..."}
//   POST /move      the node moves to a new computer: backup, stop, restore into a new home
//   POST /relay     {"up": false}                  stops the relay, or starts it again on the same port
//   GET  /vectors   sdk/dart/test/vectors.json
//
// Every request carries the header "Authorization: Bearer <token>".
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSocketServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const cliJs = join(repo, 'dist', 'cli.js');
const relayJs = join(repo, 'dist', 'relay', 'cli.js');
if (!existsSync(cliJs) || !existsSync(relayJs)) {
  console.error('The node is not built. Run "npm install && npm run build" in the repository root.');
  process.exit(2);
}
const at = process.argv.indexOf('--');
const command = at < 0 ? [] : process.argv.slice(at + 1);

const RELAY = 'https://relay.pai.test';
const dir = mkdtempSync(join(tmpdir(), 'pai-bench-'));
const token = randomBytes(24).toString('base64url');
const children = new Set();
let home = join(dir, 'home');
let homes = 1;

const freePort = () => new Promise((done, fail) => {
  const server = createSocketServer();
  server.on('error', fail);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => done(port));
  });
});
const relayPort = await freePort();
const devMap = `${RELAY}=http://127.0.0.1:${relayPort}`;
const env = { ...process.env, PAI_RELAY_DEV_MAP: devMap, PAI_NODE_HOME: home };

function start(args) {
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'ignore', 'inherit'] });
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}
const stop = (child) => new Promise((done) => {
  if (child.exitCode !== null || child.signalCode !== null) return done();
  const hard = setTimeout(() => child.kill('SIGKILL'), 8000);
  child.once('exit', () => { clearTimeout(hard); done(); });
  child.kill('SIGTERM');
});

function cli(args, at_ = home, extra = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [cliJs, '--home', at_, ...args], { env: { ...env, PAI_NODE_HOME: at_, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = { stdout: '', stderr: '' };
    child.stdout.setEncoding('utf8').on('data', (text) => { out.stdout += text; });
    child.stderr.setEncoding('utf8').on('data', (text) => { out.stderr += text; });
    child.once('close', (code) => done({ code: code ?? -1, ...out }));
  });
}
async function must(args, at_, extra) {
  const result = await cli(args, at_, extra);
  if (result.code !== 0) throw new Error(`pai-node ${args.join(' ')} failed: ${result.stderr}${result.stdout}`);
  return result.stdout;
}

async function startRelay() {
  const child = start([relayJs, '--data', join(dir, 'relay.db'), '--port', String(relayPort)]);
  for (let i = 0; i < 100; i++) {
    const open = await new Promise((done) => {
      const socket = connect(relayPort, '127.0.0.1', () => { socket.destroy(); done(true); });
      socket.on('error', () => done(false));
    });
    if (open) return child;
    await new Promise((done) => { setTimeout(done, 100); });
  }
  throw new Error('The relay did not start.');
}

let relay = await startRelay();
const recoveryKey = /((?:[0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4})/.exec(await must(['init', '--key-store', 'file', '--relay', RELAY]))[1];
let runner = start([cliJs, '--home', home, 'run']);

async function move() {
  const backups = join(dir, `backups${homes}`);
  await must(['backup', 'now', '--out', backups]);
  await stop(runner);
  const next = join(dir, `home${++homes}`);
  await must(['restore', join(backups, readdirSync(backups).sort().at(-1)), '--key-store', 'file', '--recovery-key-env', 'PAI_BENCH_RECOVERY_KEY', '--yes'], next, { PAI_BENCH_RECOVERY_KEY: recoveryKey });
  home = next;
  runner = start([cliJs, '--home', home, 'run']);
}

const allowed = (req) => {
  const given = Buffer.from(req.headers.authorization ?? '');
  const wanted = Buffer.from(`Bearer ${token}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
};
const control = createServer(async (req, res) => {
  const answer = (status, value) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof value === 'string' ? value : JSON.stringify(value));
  };
  try {
    if (!allowed(req)) return answer(401, { error: 'token' });
    let text = '';
    for await (const chunk of req.setEncoding('utf8')) text += chunk;
    const body = text === '' ? {} : JSON.parse(text);
    if (req.method === 'POST' && req.url === '/cli') return answer(200, await cli(body.args));
    if (req.method === 'POST' && req.url === '/move') { await move(); return answer(200, {}); }
    if (req.method === 'POST' && req.url === '/relay') {
      if (body.up) relay = await startRelay(); else await stop(relay);
      return answer(200, {});
    }
    if (req.method === 'GET' && req.url === '/vectors') return answer(200, readFileSync(join(repo, 'sdk', 'dart', 'test', 'vectors.json'), 'utf8'));
    return answer(404, { error: 'unknown' });
  } catch (err) {
    return answer(500, { error: String(err?.message ?? err) });
  }
});
await new Promise((done) => { control.listen(0, '127.0.0.1', done); });

const settings = { PAI_RELAY_DEV_MAP: devMap, PAI_BENCH_URL: `http://127.0.0.1:${control.address().port}`, PAI_BENCH_TOKEN: token };

let ending = false;
async function end(code) {
  if (ending) return;
  ending = true;
  control.closeAllConnections();
  control.close();
  await Promise.all([...children].map(stop));
  rmSync(dir, { recursive: true, force: true });
  process.exit(code);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => void end(130));

if (command.length === 0) {
  console.log(JSON.stringify({ ...settings, home }));
} else {
  // "{NAME}" in an argument becomes the setting: some tools take settings only on their command line.
  const args = command.map((arg) => arg.replace(/\{(PAI_[A-Z_]+)\}/g, (all, name) => settings[name] ?? all));
  const child = spawn(args[0], args.slice(1), { env: { ...process.env, ...settings }, stdio: 'inherit' });
  child.once('error', (err) => { console.error(err.message); void end(127); });
  child.once('exit', (code) => void end(code ?? 1));
}
