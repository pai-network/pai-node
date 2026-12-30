#!/usr/bin/env node
// pai-relay: runs the reference relay.
//
//   pai-relay --data <file> [--port 4725] [--host 127.0.0.1] [--trust-proxy] …
//   pai-relay init | restore | admin …
//
// The relay speaks plain HTTP. Put a TLS terminator in front of it: PAI
// clients only talk to a relay over HTTPS.
import { existsSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { type AdminSocket, askRelay, openAdminSocket } from './admin.ts';
import { addressKey } from './limits.ts';
import { Relay } from './server.ts';
import { hasStore, type InboxSummary, readInboxList, RelayStore, StoreError } from './store.ts';

const USAGE = `Usage:
  pai-relay --data <file>            Run a relay.
      --port <n>                     The port to listen on (4725).
      --host <address>               The address to listen on (127.0.0.1).
      --trust-proxy                  Take the client address from the last entry of X-Forwarded-For.
                                     Only when a proxy that sets it is the sole way to the relay.
      --idle-timeout <seconds>       How long an idle connection stays open (5). Behind a proxy, longer
                                     than the proxy keeps its own.
      --max-gb <n>                   Envelopes the relay may hold, in GB (17). The file grows to about
                                     1.4 times as much.
      --inbox-list <file>            Write the list of inboxes (ids and owner keys) here once a day.
      --admin <socket>               Take operator commands on this socket file.
      --counts                       Print the relay's counts once a minute, as one line of JSON.

  A relay that others can reach (any --host but this computer's own, or --trust-proxy) starts only with a
  data file that exists. If the file was lost, every inbox id would be free for anyone to register.
  pai-relay init --data <file>       Create an empty data file, for a relay that has never run.
  pai-relay restore --data <file> --inbox-list <file>
                                     Register the inboxes of a list again, with the relay stopped.
                                     Creates the data file if there is none. A key from the list wins.

  pai-relay admin --socket <socket> <command>
      counts                         The relay's counts.
      inboxes [--by size|last-fetch] [--min-bytes <n>] [--idle-days <n>] [--limit 100, at most 10000]
                                     Inboxes with what they hold: id, messages, bytes, created, last fetch.
      streams [--limit 20]           The addresses that hold the most open streams, and how many.
      remove <id>… | --from <file>   Remove inboxes. The first word of each line of the file is an id;
                                     "-" reads the standard input.
      write-list                     Write the list of inboxes now.
`;

class UsageError extends Error {}

function parse<T extends ParseArgsOptionsConfig>(args: string[], options: T, allowPositionals = false) {
  try {
    return parseArgs({ args, options, allowPositionals });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
}

function wholeNumber(name: string, text: string | undefined, min: number, max: number): number | undefined {
  if (text === undefined) return undefined;
  if (!/^[0-9]{1,15}$/.test(text) || Number(text) < min || Number(text) > max) throw new UsageError(`--${name} must be a whole number from ${min} to ${max}.`);
  return Number(text);
}

function required(name: string, value: string | undefined): string {
  if (!value) throw new UsageError(`--${name} is missing.`);
  return value;
}

const say = (text: string): void => { process.stderr.write(`pai-relay: ${text}\n`); };
const isLoopback = (host: string): boolean => host === 'localhost' || host === '::1' || (addressKey(host)?.startsWith('127.') ?? false);

async function serve(args: string[]): Promise<void> {
  const { values } = parse(args, {
    data: { type: 'string' },
    port: { type: 'string', default: '4725' },
    host: { type: 'string', default: '127.0.0.1' },
    'trust-proxy': { type: 'boolean', default: false },
    'idle-timeout': { type: 'string' },
    'max-gb': { type: 'string' },
    'inbox-list': { type: 'string' },
    admin: { type: 'string' },
    counts: { type: 'boolean', default: false },
  });
  const data = required('data', values.data);
  const port = wholeNumber('port', values.port, 0, 65535)!;
  const idleTimeout = wholeNumber('idle-timeout', values['idle-timeout'], 1, 3600);
  const maxGb = wholeNumber('max-gb', values['max-gb'], 1, 100_000);
  // A relay that only this computer reaches is a relay under test. Any other has somebody's inboxes to lose.
  if ((!isLoopback(values.host) || values['trust-proxy']) && !hasStore(data)) {
    throw new StoreError(`${data} holds no relay data. For a relay that has never run, create it with "pai-relay init". `
      + 'If the data was lost, restore the list of inboxes with "pai-relay restore" first: until then anyone could register the ids of others.');
  }

  const relay = new Relay({
    dbPath: data,
    trustProxy: values['trust-proxy'],
    idleTimeoutMs: idleTimeout === undefined ? undefined : idleTimeout * 1000,
    limits: maxGb === undefined ? {} : { totalBytes: maxGb * 1e9 },
    inboxListPath: values['inbox-list'],
    onCounts: values.counts ? (counts) => process.stdout.write(`${JSON.stringify(counts)}\n`) : undefined,
    onProblem: say,
  });
  let admin: AdminSocket | undefined;
  let closing = false;
  const stop = async (code: number): Promise<void> => {
    if (closing) return;
    closing = true;
    await admin?.close();
    await relay.close();
    process.exit(code);
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void stop(0));
  try {
    if (values.admin !== undefined) admin = await openAdminSocket(relay, values.admin);
    const bound = await relay.listen(port, values.host);
    say(`listening on http://${bound.host.includes(':') ? `[${bound.host}]` : bound.host}:${bound.port} (plain HTTP; put TLS in front)`);
  } catch (err) {
    say((err as Error).message);
    await stop(1);
  }
}

function init(args: string[]): void {
  const { values } = parse(args, { data: { type: 'string' } });
  const data = required('data', values.data);
  if (hasStore(data)) throw new StoreError(`${data} already holds a relay's data. Nothing was changed.`);
  new RelayStore(data).close();
  say(`created ${data}`);
}

/**
 * Everything that can fail comes before the data file is there. A failed
 * restore that left an empty file behind would let the relay start on it, with
 * every inbox id free: the very thing it is for.
 */
function restore(args: string[]): void {
  const { values } = parse(args, { data: { type: 'string' }, 'inbox-list': { type: 'string' } });
  const data = required('data', values.data);
  const list = readInboxList(required('inbox-list', values['inbox-list']));
  const isNew = !hasStore(data);
  // Left behind by a data file that is gone, it would be read into the new one.
  if (isNew && existsSync(`${data}-wal`)) throw new StoreError(`${data} is gone, but ${data}-wal is still there. Move it away first. Nothing was changed.`);
  const file = isNew ? `${data}.restoring` : data;
  if (isNew) for (const end of ['', '-wal', '-shm']) if (existsSync(file + end)) unlinkSync(file + end); // from an attempt that broke off
  const store = new RelayStore(file);
  let done;
  try {
    done = store.restoreInboxes(list, Date.now());
  } finally {
    store.close();
  }
  if (isNew) renameSync(file, data);
  say(`${done.created} inboxes registered, ${done.corrected} given back to the key in the list, ${done.unchanged} already as in the list`);
}

async function admin(args: string[]): Promise<void> {
  const { values, positionals } = parse(args, {
    socket: { type: 'string' },
    by: { type: 'string' },
    'min-bytes': { type: 'string' },
    'idle-days': { type: 'string' },
    limit: { type: 'string' },
    from: { type: 'string' },
  }, true);
  const socket = required('socket', values.socket);
  const [command, ...rest] = positionals;
  if (command === 'inboxes') {
    if (values.by !== undefined && values.by !== 'size' && values.by !== 'last-fetch') throw new UsageError('--by must be size or last-fetch.');
    const idleDays = wholeNumber('idle-days', values['idle-days'], 0, 36_500);
    const { inboxes } = await askRelay(socket, 'inboxes', {
      by: values.by,
      limit: wholeNumber('limit', values.limit, 1, 10_000),
      minBytes: wholeNumber('min-bytes', values['min-bytes'], 0, Number.MAX_SAFE_INTEGER),
      idleMs: idleDays === undefined ? undefined : idleDays * 24 * 60 * 60_000,
    }) as { inboxes: InboxSummary[] };
    const minute = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16)}Z`;
    process.stdout.write(inboxes.map((i) => `${i.id}\t${i.messages}\t${i.bytes}\t${minute(i.created_ms)}\t${minute(i.last_fetch_ms)}\n`).join(''));
    return;
  }
  if (command === 'streams') {
    const { holders } = await askRelay(socket, 'streams', { limit: wholeNumber('limit', values.limit, 1, 100_000) }) as { holders: { address: string; streams: number }[] };
    process.stdout.write(holders.map((h) => `${h.address}\t${h.streams}\n`).join(''));
    return;
  }
  if (command === 'remove') {
    const listed = values.from === undefined ? [] : readFileSync(values.from === '-' ? 0 : values.from, 'utf8').split('\n').map((line) => line.trim().split(/\s+/)[0]);
    const ids = [...rest, ...listed].filter(Boolean);
    if (ids.length === 0) throw new UsageError('No inbox was named.');
    const done = { removed: 0, unknown: 0 };
    for (let i = 0; i < ids.length; i += 1000) {
      const part = await askRelay(socket, 'remove', { ids: ids.slice(i, i + 1000) }) as typeof done;
      done.removed += part.removed;
      done.unknown += part.unknown;
    }
    process.stdout.write(`${JSON.stringify(done)}\n`);
    return;
  }
  if ((command === 'counts' || command === 'write-list') && rest.length === 0) {
    process.stdout.write(`${JSON.stringify(await askRelay(socket, command))}\n`);
    return;
  }
  throw new UsageError(command === undefined ? 'No command was given.' : `There is no command "${positionals.join(' ')}".`);
}

// Whoever read the relay's output may go away. That is no reason for the relay to end.
for (const out of [process.stdout, process.stderr]) out.on('error', () => undefined);

const [first, ...others] = process.argv.slice(2);
try {
  if (process.argv.includes('--help')) process.stdout.write(USAGE);
  else if (first === 'init') init(others);
  else if (first === 'restore') restore(others);
  else if (first === 'admin') await admin(others);
  else await serve(process.argv.slice(2));
} catch (err) {
  if (err instanceof UsageError) {
    process.stderr.write(`${err.message}\n\n${USAGE}`);
    process.exit(2);
  }
  say((err as Error).message);
  process.exit(1);
}
