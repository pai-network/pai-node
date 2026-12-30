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
// Every request carries the header "Authorization: Bearer <token>". A command
// line can be read by everybody on this computer, so a tool that takes its
// settings there gets the file instead: "{PAI_BENCH_FILE}" in an argument
// becomes the path of a JSON file with all settings, readable by you only.
// For xcodebuild the settings are also in the environment as TEST_RUNNER_*,
// which is how a test in a simulator receives them.
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const CLI_LIMIT_MS = 90_000;
const dir = mkdtempSync(join(tmpdir(), 'pai-bench-'));
const token = randomBytes(24).toString('base64url');

// ---- programs, and ending ---------------------------------------------------------------------

/** Every program that was started and has not ended: the node, the relay, commands of the node, the program under test. */
const children = new Set();
let ending = false;

function launch(program, args, options) {
  if (ending) throw new Error('The bench is stopping.');
  const child = spawn(program, args, options);
  children.add(child);
  child.once('close', () => children.delete(child));
  child.once('error', () => children.delete(child));
  return child;
}
const ended = (child) => child.exitCode !== null || child.signalCode !== null || child.pid === undefined;
const stop = (child) => new Promise((done) => {
  if (ended(child)) return done();
  const hard = setTimeout(() => child.kill('SIGKILL'), 8000);
  child.once('exit', () => { clearTimeout(hard); done(); });
  child.kill('SIGTERM');
});

let control;
async function end(code) {
  if (ending) return;
  ending = true;
  control?.closeAllConnections();
  control?.close();
  await Promise.all([...children].map(stop));
  rmSync(dir, { recursive: true, force: true });
  process.exit(code);
}
// Before anything is started, so that nothing is left behind however early this is stopped.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => void end(130));

// ---- the node and the relay ---------------------------------------------------------------------

let home = join(dir, 'home');
let homes = 1;
let env;
let relayPort;
let relay;
let runner;
let recoveryKey;

const freePort = () => new Promise((done, fail) => {
  const server = createSocketServer();
  server.on('error', fail);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => done(port));
  });
});

const start = (args) => launch(process.execPath, args, { env, stdio: ['ignore', 'ignore', 'inherit'] });

/** Runs one command of the node. One that waits for the owner is ended after a while. */
function cli(args, at_ = home, extra = {}) {
  return new Promise((done, fail) => {
    const child = launch(process.execPath, [cliJs, '--home', at_, ...args], { env: { ...env, PAI_NODE_HOME: at_, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = { stdout: '', stderr: '' };
    const limit = setTimeout(() => { out.stderr += `Stopped by the bench: it took longer than ${CLI_LIMIT_MS / 1000} seconds.\n`; void stop(child); }, CLI_LIMIT_MS);
    child.stdout.setEncoding('utf8').on('data', (text) => { out.stdout += text; });
    child.stderr.setEncoding('utf8').on('data', (text) => { out.stderr += text; });
    child.once('error', fail);
    child.once('close', (code) => { clearTimeout(limit); done({ code: code ?? -1, ...out }); });
  });
}
async function must(args, at_, extra) {
  const result = await cli(args, at_, extra);
  if (result.code !== 0) throw new Error(`pai-node ${args.join(' ')} failed: ${result.stderr}${result.stdout}`);
  return result.stdout;
}

/** A command from outside. It is for the bench's own node: the last --home would win, and could name the real one. */
function outside(args) {
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) throw new Error('"args" is a list of strings.');
  if (args.some((arg) => arg.startsWith('--home'))) throw new Error('--home is not taken here.');
  return cli(args);
}

async function startRelay() {
  if (relay && !ended(relay)) return;
  relay = start([relayJs, '--data', join(dir, 'relay.db'), '--port', String(relayPort)]);
  for (let i = 0; i < 100; i++) {
    const open = await new Promise((done) => {
      const socket = connect(relayPort, '127.0.0.1', () => { socket.destroy(); done(true); });
      socket.on('error', () => done(false));
    });
    if (open) return;
    if (ended(relay)) break;
    await new Promise((done) => { setTimeout(done, 100); });
  }
  throw new Error('The relay did not start.');
}

async function move() {
  const backups = join(dir, `backups${homes}`);
  await must(['backup', 'now', '--out', backups]);
  await stop(runner);
  const next = join(dir, `home${++homes}`);
  await must(['restore', join(backups, readdirSync(backups).sort().at(-1)), '--key-store', 'file', '--recovery-key-env', 'PAI_BENCH_RECOVERY_KEY', '--yes'], next, { PAI_BENCH_RECOVERY_KEY: recoveryKey });
  home = next;
  runner = start([cliJs, '--home', home, 'run']);
}

// ---- the control interface --------------------------------------------------------------------

const allowed = (req) => {
  const given = Buffer.from(req.headers.authorization ?? '');
  const wanted = Buffer.from(`Bearer ${token}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
};
async function serve(req, res) {
  const answer = (status, value) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(typeof value === 'string' ? value : JSON.stringify(value));
  };
  try {
    if (!allowed(req)) return answer(401, { error: 'token' });
    let text = '';
    for await (const chunk of req.setEncoding('utf8')) text += chunk;
    const body = text === '' ? {} : JSON.parse(text);
    if (req.method === 'POST' && req.url === '/cli') return answer(200, await outside(body.args));
    if (req.method === 'POST' && req.url === '/move') { await move(); return answer(200, {}); }
    if (req.method === 'POST' && req.url === '/relay') {
      if (body.up) await startRelay(); else await stop(relay);
      return answer(200, {});
    }
    if (req.method === 'GET' && req.url === '/vectors') return answer(200, readFileSync(join(repo, 'sdk', 'dart', 'test', 'vectors.json'), 'utf8'));
    return answer(404, { error: 'unknown' });
  } catch (err) {
    return answer(500, { error: String(err?.message ?? err) });
  }
}

try {
  relayPort = await freePort();
  const devMap = `${RELAY}=http://127.0.0.1:${relayPort}`;
  env = { ...process.env, PAI_RELAY_DEV_MAP: devMap, PAI_NODE_HOME: home };
  await startRelay();
  recoveryKey = /((?:[0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4})/.exec(await must(['init', '--key-store', 'file', '--relay', RELAY]))[1];
  runner = start([cliJs, '--home', home, 'run']);
  control = createServer(serve);
  await new Promise((done) => { control.listen(0, '127.0.0.1', done); });

  const settings = { PAI_RELAY_DEV_MAP: devMap, PAI_BENCH_URL: `http://127.0.0.1:${control.address().port}`, PAI_BENCH_TOKEN: token };
  const file = join(dir, 'settings.json'); // the folder is readable by its owner only
  writeFileSync(file, JSON.stringify(settings), { mode: 0o600 });
  if (command.length === 0) {
    console.log(JSON.stringify({ ...settings, home }));
  } else {
    const given = { ...settings, PAI_BENCH_FILE: file };
    const args = command.map((arg) => arg.replace(/\{(PAI_[A-Z_]+)\}/g, (all, name) => given[name] ?? all));
    const forTests = Object.fromEntries(Object.entries({ ...settings, PAI_REQUIRE_INTEROP: '1' }).map(([name, value]) => [`TEST_RUNNER_${name}`, value]));
    const child = launch(args[0], args.slice(1), { env: { ...process.env, ...settings, ...forTests }, stdio: 'inherit' });
    child.once('error', (err) => { console.error(err.message); void end(127); });
    child.once('exit', (code) => void end(code ?? 1));
  }
} catch (err) {
  if (!ending) {
    console.error(String(err?.message ?? err));
    await end(1);
  }
}
