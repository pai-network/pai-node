// The operator's way into a running relay: a socket file that only the user
// the relay runs as (and the administrator of the computer) can open. The work
// is done by the relay itself, because a second program on its data file would
// make it wait and leave its counts wrong.
import { lstatSync, unlinkSync } from 'node:fs';
import { createServer, request, type IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import type { Relay } from './server.ts';

const MAX_BODY = 4 * 1024 * 1024;

export interface AdminSocket {
  close(): Promise<void>;
}

async function readAll(stream: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    if ((size += chunk.length) > max) throw new Error('Too much was sent in one request.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** One command of the operator, as the socket takes it. */
async function run(relay: Relay, command: string, args: Record<string, unknown>): Promise<unknown> {
  const number = (name: string): number | undefined => {
    const value = args[name];
    if (value === undefined) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`${name} must be a number.`);
    return value;
  };
  switch (command) {
    case 'counts':
      return relay.counts();
    case 'inboxes':
      if (args.by !== undefined && args.by !== 'size' && args.by !== 'last-fetch') throw new Error('by must be size or last-fetch.');
      return { inboxes: await relay.listInboxes({ by: args.by, limit: number('limit'), minBytes: number('minBytes'), idleMs: number('idleMs') }) };
    case 'streams':
      return { holders: relay.listStreamHolders(number('limit')) };
    case 'remove':
      if (!Array.isArray(args.ids) || !args.ids.every((id) => typeof id === 'string')) throw new Error('ids must be a list of inbox ids.');
      return await relay.removeInboxes(args.ids as string[]);
    case 'write-list':
      return { inboxes: await relay.writeInboxList() };
    default:
      throw new Error(`There is no command ${JSON.stringify(command)}.`);
  }
}

/** Whether something answers on a socket file. */
function answers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path, () => { socket.destroy(); resolve(true); });
    socket.on('error', () => resolve(false));
  });
}

export async function openAdminSocket(relay: Relay, path: string): Promise<AdminSocket> {
  // A relay that was killed leaves its socket file behind. Only such a file is replaced, never anything else.
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isSocket()) throw new Error(`${path} exists and is not a socket.`);
    if (await answers(path)) throw new Error(`Another program answers on ${path}.`);
    unlinkSync(path);
  }
  const server = createServer(async (req, res) => {
    let status = 200;
    let answer: unknown;
    try {
      const args: unknown = JSON.parse((await readAll(req, MAX_BODY)) || '{}');
      if (req.method !== 'POST' || args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('A command is a POST with a JSON object.');
      answer = await run(relay, (req.url ?? '/').slice(1), args as Record<string, unknown>);
    } catch (err) {
      status = 400;
      answer = { error: err instanceof Error ? err.message : 'The command failed.' };
    }
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer));
  });
  // The file is created closed to everybody else, not closed afterwards.
  const umask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => resolve());
    });
  } finally {
    process.umask(umask);
  }
  return {
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

/** Sends one command to a running relay and returns its answer. */
export function askRelay(path: string, command: string, args: Record<string, unknown> = {}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: path, path: `/${command}`, method: 'POST' }, (res) => {
      readAll(res, 256 * 1024 * 1024).then((text) => {
        const answer = JSON.parse(text) as { error?: string };
        if (res.statusCode === 200) resolve(answer);
        else reject(new Error(answer.error ?? 'The command failed.'));
      }).catch(reject);
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      reject(err.code === 'ENOENT' || err.code === 'ECONNREFUSED' ? new Error(`No relay answers on ${path}.`)
        : err.code === 'EACCES' ? new Error(`This user may not open ${path}.`) : err);
    });
    req.end(JSON.stringify(args));
  });
}
