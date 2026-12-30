// The owner's interface in a browser: the home node's own interface (spec 6.4, 9.6), served by
// a small HTTP server on the loopback address. One page, and a JSON API behind it that does what
// the command line does.
//
// Who may call the API: only the holder of the session token. The token is made when the server
// starts and lives in memory. It reaches the browser in the fragment of the address, which a
// browser never sends to a server, and the page then sends it in the Authorization header.
// There are no cookies, so another web page cannot ride on the owner's session, and no CORS
// headers, so another page can neither send that header nor read an answer. Every request must
// also name this server in its Host header: a web page whose own domain points at 127.0.0.1
// gets nothing. Memory content is attacker-influenced text; the page only ever inserts it as
// text, and a content security policy forbids inline and remote scripts.
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initNode, launchConfig, type OpenNode, openNode, readConfig, restoreNode, type ServerCommand, turnOffMeaning, turnOnMeaning } from './app.ts';
import { BackupError } from './backup.ts';
import { CertificateError, DEFAULT_RELAY, DEFAULT_RELAY_LIVE } from './certificate.ts';
import { planRestore, type RestoreChoices, scanForRestore } from './restore.ts';
import { parseDevMap } from './wire/relay-client.ts';
import { b64u, randomBytes } from './crypto.ts';
import { ToolError } from './errors.ts';
import { RecoveryKeyError } from './identity.ts';
import { cleanLabel, type Invite, Link, LinkError, pairingNotice } from './link/link.ts';
import { LinkWorker } from './link/worker.ts';
import { genericName } from './wire/types.ts';
import qrcode from 'qrcode-generator';
import { defaultKeyStore, type KeyStoreKind, NodeLockedError } from './keystore.ts';
import { installedAs, isInstalled, MODEL, type ModelSpec, removeLeftovers, removeModel } from './meaning/model.ts';
import { type Installing, installOnThread } from './meaning/threads.ts';
import type { Action, Memory } from './model.ts';
import type { ProposalInput } from './node.ts';
import { GRANT_NOTICE, type GrantInput, MOVED_NOTICE, type Owner, OwnerError, PRESETS, RECOVERY_NOTICE } from './owner.ts';
import { protocolSource, taxonomyFile } from './protocol.ts';
import { checkForUpdate, knownUpdate } from './update.ts';
import { type AutoAccept, type Sensitivity } from './taxonomy.ts';

export const DEFAULT_UI_PORT = 4724;
const UPDATE_ASK_MS = 6 * 60 * 60 * 1000;
/** Large enough for the longest text an assistant import takes (IMPORT_LIMITS.textChars), in any script, as JSON. */
const MAX_BODY_BYTES = 1024 * 1024;
/** How often the node looks for due backups and for a node that replaced it (spec 10.3). */
const HOUSEKEEPING_MS = 60 * 1000;

const STATIC_FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
  '/mark.svg': { file: 'mark.svg', type: 'image/svg+xml' },
  '/icon.svg': { file: 'icon.svg', type: 'image/svg+xml' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/i18n.js': { file: 'i18n.js', type: 'text/javascript; charset=utf-8' },
};

const CONTENT_SECURITY_POLICY = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'", "img-src 'self' data:",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');

export interface UiOptions {
  home: string;
  /** The port to listen on. Without one, the default port, or any free port if that one is taken. */
  port?: number;
  env?: NodeJS.ProcessEnv;
  /** The command an MCP client runs to start this node, for the launch configuration shown with a client key. */
  serverCommand: ServerCommand;
  version: string;
  log?: (line: string) => void;
  /**
   * Ask GitHub, at most once a day, whether a newer release exists, and tell the owner on the Overview
   * page (update.ts). Off unless the caller turns it on: the command line and the desktop app do.
   */
  checkUpdates?: boolean;
  /** For tests: stands in for the network in that check. */
  fetch?: typeof fetch;
  /** For tests: another model for search by meaning, from an address on this machine. */
  model?: ModelSpec;
}

export interface RunningUi {
  /** The address to open, with the session token in its fragment. */
  url: string;
  origin: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type Body = Record<string, unknown>;

function bad(message: string): ApiError {
  return new ApiError(400, 'invalid', message);
}

function str(body: Body, name: string, max = 4096): string {
  const v = body[name];
  if (typeof v !== 'string' || v.length === 0) throw bad(`"${name}" is missing.`);
  if (v.length > max) throw bad(`"${name}" is too long.`);
  return v;
}

function optStr(body: Body, name: string, max = 4096): string | undefined {
  const v = body[name];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw bad(`"${name}" must be text.`);
  if (v.length > max) throw bad(`"${name}" is too long.`);
  return v;
}

/** A list of short texts, such as ids or paths. Absent means empty. */
function strList(body: Body, name: string, max = 200): string[] {
  const v = body[name];
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== 'string' || x.length === 0 || x.length > 4096)) throw bad(`"${name}" must be a list of texts.`);
  return v as string[];
}

function bool(body: Body, name: string): boolean {
  const v = body[name];
  if (typeof v !== 'boolean') throw bad(`"${name}" must be true or false.`);
  return v;
}

function keyStore(body: Body): KeyStoreKind {
  const kind = optStr(body, 'key_store') ?? defaultKeyStore();
  if (kind !== 'keychain' && kind !== 'file' && kind !== 'passphrase') throw bad('The key store must be keychain, file or passphrase.');
  return kind;
}

/** A grant as the page sends it. Only the shape is checked here; the owner API checks what it means. */
function grantInput(value: unknown): GrantInput {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw bad('A grant must be an object.');
  const g = value as Body;
  const actions = g.actions;
  if (!Array.isArray(actions) || actions.some((a) => typeof a !== 'string')) throw bad('"actions" must be a list.');
  const max = optStr(g, 'max_sensitivity', 16);
  const auto = optStr(g, 'auto_accept_up_to', 16);
  const expires = optStr(g, 'expires_at', 64);
  return {
    category: str(g, 'category', 256),
    actions: actions as Action[],
    ...(max && { max_sensitivity: max as Sensitivity }),
    ...(auto && { auto_accept_up_to: auto as AutoAccept }),
    ...(expires && { expires_at: expires }),
  };
}

/** A folder or file the owner typed. A leading "~" means their home folder, as in a shell. */
function userPath(text: string): string {
  const trimmed = text.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

function sameText(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function readBody(req: IncomingMessage): Promise<Body> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new ApiError(413, 'too_large', 'The request is too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        resolveBody(parsed as Body);
      } catch {
        reject(bad('The request body must be a JSON object.'));
      }
    });
  });
}

/** Starts the owner's interface. The returned address holds the session token. */
export async function startUi(opts: UiOptions): Promise<RunningUi> {
  const env = opts.env ?? process.env;
  const home = opts.home;
  const log = opts.log ?? (() => undefined);
  const token = b64u(randomBytes(32));
  const updates = { home, current: opts.version, env, ...(opts.fetch && { fetch: opts.fetch }) };
  // Not awaited: the interface opens at once. The app often stays open for weeks, so the question is put again
  // every few hours; checkForUpdate itself sends it at most once a day. The open page learns of the answer
  // through /api/overview, which it reads every few seconds.
  const askForUpdate = (): void => { if (opts.checkUpdates === true) void checkForUpdate(updates).catch(() => undefined); };
  askForUpdate();
  const updateTimer = setInterval(askForUpdate, UPDATE_ASK_MS);
  updateTimer.unref();
  const assets = new Map<string, { bytes: Buffer; type: string }>();
  for (const [path, { file, type }] of Object.entries(STATIC_FILES)) {
    assets.set(path, { bytes: readFileSync(fileURLToPath(new URL(`../ui/${file}`, import.meta.url))), type });
  }

  let opened: OpenNode | undefined;
  // The link worker lives here: this process stays up, and it is where the owner answers pairing requests.
  let worker: LinkWorker | undefined;
  // The model for search by meaning, while it is on its way, and what went wrong with it the last time.
  const model = opts.model ?? MODEL;
  let installing: (Installing & { bytes: number; copying: boolean; cancelled?: boolean }) | undefined;
  let installProblem: string | undefined;
  // The model that was last found to work (`installedAs`), so that a page that stays open does not keep it busy.
  let working: string | undefined;
  let closing = false;
  let allowedHosts = new Set<string>();
  let allowedOrigins = new Set<string>();

  // Housekeeping, as the MCP server does it: when the node opens, and every minute. That covers the
  // daily backup, a backup that a change made due (spec 10.3: within 10 minutes), and noticing that
  // another node has replaced this one.
  const daily = (): void => {
    if (!opened) return;
    try {
      opened.owner.housekeeping();
    } catch (e) {
      log(`a backup or housekeeping failed: ${e instanceof OwnerError || e instanceof BackupError ? e.message : 'unexpected error'}`);
    }
  };
  const timer = setInterval(daily, HOUSEKEEPING_MS);
  timer.unref();

  type State = { state: 'setup' } | { state: 'locked'; message: string } | { state: 'ready'; n: OpenNode };

  /**
   * Whether the interface shows the Devices page. Pairing needs a relay that answers. Until the
   * default relay is in service, a node that uses it has nothing to do on that page, so the page
   * is left out. It stays for a node on a relay of the owner's own, for a node that already has
   * a device, an invitation or a removal in progress, and when PAI_SHOW_DEVICES=1 asks for it.
   * The routes under /api/devices answer either way: this hides a page, it is not a permission.
   */
  function devicesPage(owner: Owner): boolean {
    if (DEFAULT_RELAY_LIVE || env.PAI_SHOW_DEVICES === '1') return true;
    const relay = owner.certificate()?.relay;
    // A node without a relay needs the page to choose one.
    return relay !== DEFAULT_RELAY || !new Link(owner).idle();
  }

  function current(unlockEnv: NodeJS.ProcessEnv = env): State {
    if (opened) return { state: 'ready', n: opened };
    if (!readConfig(home)) return { state: 'setup' };
    try {
      opened = openNode(home, unlockEnv, model);
    } catch (e) {
      if (e instanceof NodeLockedError) return { state: 'locked', message: e.message };
      throw e;
    }
    daily();
    startWorker(opened);
    removeLeftovers(home, model);
    return { state: 'ready', n: opened };
  }

  /** Starts keeping devices in sync, once the node is open. Every node has a relay from setup (spec 7.2). */
  function startWorker(n: OpenNode): void {
    if (worker || !new Link(n.owner).config()) return;
    worker = new LinkWorker(new Link(n.owner), n.node, { log, devMap: parseDevMap(env.PAI_RELAY_DEV_MAP), ...(env.PAI_DEFAULT_RELAY && { defaultRelay: env.PAI_DEFAULT_RELAY }) });
    worker.start();
  }

  function linkOf(): Link {
    return new Link(ready().owner);
  }

  /** For everything that would reach a device: a node that has been replaced serves none (spec 10.3). */
  function servingLink(): Link {
    const n = ready();
    if (n.owner.replaced()) throw new ApiError(409, 'moved', MOVED_NOTICE);
    return new Link(n.owner);
  }

  /** The owner's choices for a restore, as the page sends them. */
  function restoreChoices(body: Body): RestoreChoices {
    const backup = optStr(body, 'backup');
    return {
      ...(backup !== undefined && { backup: userPath(backup) }),
      exclude: strList(body, 'exclude').map(userPath),
      stolen: body.stolen === true,
      keep: strList(body, 'keep'),
      removeDevices: strList(body, 'remove_devices'),
    };
  }

  /** The QR code as rows of 0 and 1, drawn by the page. The text never goes to any other service. */
  function qrMatrix(text: string): string[] {
    const qr = qrcode(0, 'L');
    qr.addData(text, 'Byte');
    qr.make();
    const size = qr.getModuleCount();
    return Array.from({ length: size }, (_, row) => Array.from({ length: size }, (_, col) => (qr.isDark(row, col) ? '1' : '0')).join(''));
  }

  function describeInvite(link: Link, invite: Invite): Record<string, unknown> {
    const shown = invite.state === 'requested' ? {} : link.presentation(invite);
    const r = invite.request;
    return {
      id: invite.id,
      mode: invite.mode,
      state: invite.state,
      exp: invite.exp,
      ...(shown.qr && { qr: qrMatrix(shown.qr) }),
      ...(shown.code && { code: shown.code }),
      ...(r && {
        request: {
          // Text a device sent about itself is shown as text only, with control and direction characters removed.
          name: cleanLabel(r.name), maker: cleanLabel(r.maker), model: cleanLabel(r.model), kind: r.kind,
          generic_name: genericName(r.kind, r.device_category), requested: r.requested, requested_at: invite.requested_at,
          notice: pairingNotice(r.kind, r.maker),
        },
      }),
    };
  }

  function ready(): OpenNode {
    const s = current();
    if (s.state !== 'ready') throw new ApiError(409, s.state, s.state === 'setup' ? 'This node is not set up yet.' : s.message);
    return s.n;
  }

  function withPassphrase(body: Body, kind: KeyStoreKind): NodeJS.ProcessEnv {
    if (kind !== 'passphrase') return env;
    return { ...env, PAI_NODE_PASSPHRASE: str(body, 'passphrase', 1024) };
  }

  function agentName(n: OpenNode, id: string): string | undefined {
    return n.owner.listAgents().find((a) => a.id === id)?.name;
  }

  function withKey(n: OpenNode, clientKey: string): { client_key: string; launch: unknown } {
    return { client_key: clientKey, launch: launchConfig(n.home, clientKey, opts.serverCommand) };
  }

  /** Search by meaning, as the page shows it. */
  async function meaningState(): Promise<Record<string, unknown>> {
    const { home: at, node } = ready();
    const there = node.meaning!.enabled() ? installedAs(at, model) : undefined;
    if (there !== working) working = there !== undefined && await node.meaning!.works() ? there : undefined;
    // Only now, after the wait: an install can have ended meanwhile, and the page must not see half of that.
    const s = node.meaning!.status();
    return {
      ...s,
      // On, but the model is missing or cannot be used: after a restore, for example. Search matches words meanwhile.
      ready: s.on && there !== undefined && there === working,
      installing: installing && !installing.cancelled ? { bytes: installing.bytes, copying: installing.copying } : null,
      problem: installProblem ?? null,
      model: { name: model.name, license: model.license, source: model.source, bytes: model.files.model.bytes + model.files.tokenizer.bytes },
    };
  }

  /** Gets the model and turns search by meaning on when it is there. The page follows by asking for the state. */
  function startInstall(n: OpenNode, from: string | undefined): void {
    installProblem = undefined;
    const at = installOnThread(n.home, model, from, (bytes) => { mine.bytes = bytes; });
    const mine: NonNullable<typeof installing> = { ...at, bytes: 0, copying: from !== undefined };
    installing = mine;
    void at.ended.then((end) => {
      if (installing === mine) installing = undefined;
      if (opened !== n) return; // The interface was closed.
      if ('problem' in end) {
        if (!mine.cancelled) installProblem = end.problem;
        return;
      }
      // It was there a moment before the owner stopped it: what was off stays off.
      if (mine.cancelled && !n.node.meaning!.enabled()) {
        if (end.installed) removeModel(n.home, model);
        return;
      }
      turnOnMeaning(n, end.installed);
      n.node.meaning!.keepUp();
    }).catch(() => { installProblem = 'The node hit an unexpected error.'; });
  }

  /** Stops an install that is on its way. It leaves nothing behind, and nothing to tell the owner, who asked for it. */
  async function stopInstall(): Promise<void> {
    if (installing) installing.cancelled = true;
    await installing?.stop();
    installProblem = undefined;
  }

  const routes: Record<string, (body: Body, query: URLSearchParams) => unknown> = {
    'GET /api/devices': () => {
      const link = linkOf();
      const config = link.config();
      return {
        relay: config?.relay ?? null,
        link: worker?.lastReport() ?? null,
        devices: link.devices().map((d) => ({
          id: d.principal.id, name: d.principal.name, kind: d.principal.kind, created_at: d.principal.created_at,
          maker: d.principal.device!.maker, model: d.principal.device!.model, generic_name: d.generic_name,
          grants: d.grants, last_seen_at: d.last_seen_at, waiting_to_send: d.waiting_to_send, deletions_pending: d.deletions_pending,
        })),
        requests: link.listInvites().filter((i) => i.state === 'requested').map((i) => describeInvite(link, i)),
        // Devices the owner removed, and whether each confirmed that it deleted everything (spec 7.6).
        removed: link.removedDevices(),
      };
    },

    // Another relay than the current one needs a new certificate, so the owner sends the recovery key with it (spec 8.7).
    'POST /api/devices/relay': (body) => {
      const recoveryKey = optStr(body, 'recovery_key', 128);
      const config = servingLink().enable(str(body, 'url', 256), { ...(recoveryKey !== undefined && { recoveryKey }) });
      startWorker(ready());
      return { relay: config.relay };
    },

    'POST /api/devices/invite': async (body) => {
      const mode = str(body, 'mode', 8);
      if (mode !== 'qr' && mode !== 'code') throw bad('mode must be qr or code.');
      const link = servingLink();
      if (!link.config() || !worker) throw new LinkError('Choose a relay first.');
      const invite = link.createInvite(mode);
      // Shown only once the relay has it, so the owner never sees a code no device can use.
      await worker.publish(invite.id);
      return { invite: describeInvite(link, link.getInvite(invite.id)!), relay: link.config()!.relay };
    },

    'GET /api/devices/invite': (_body, query) => {
      const link = linkOf();
      const invite = link.getInvite(query.get('id') ?? '');
      return invite && Date.parse(invite.exp) > 0 ? { invite: describeInvite(link, invite) } : { invite: null };
    },

    // Withdraws a code nobody used. One a device already answered stays, for the owner to approve or decline.
    'POST /api/devices/invite/cancel': (body) => { linkOf().cancelInvite(str(body, 'id', 64)); return {}; },

    'POST /api/devices/approve': (body) => {
      if (!Array.isArray(body.grants) || body.grants.length > 20) throw bad('grants must be a list.');
      const principal = servingLink().approve(str(body, 'id', 64), { name: optStr(body, 'name', 256), grants: body.grants.map(grantInput) });
      return { device: { id: principal.id, name: principal.name } };
    },

    'POST /api/devices/decline': (body) => { linkOf().decline(str(body, 'id', 64)); return {}; },
    'POST /api/devices/rename': (body) => ({ device: { name: linkOf().renameDevice(str(body, 'id', 64), str(body, 'name', 256)).name } }),
    'POST /api/devices/remove': (body) => { linkOf().unpair(str(body, 'id', 64)); return {}; },

    'GET /api/state': () => {
      const s = current();
      return {
        state: s.state,
        ...(s.state === 'locked' && { message: s.message }),
        ...(s.state !== 'setup' && { key_store: readConfig(home)?.key_store }),
        version: opts.version,
        protocol: { version: protocolSource.spec_version, commit: protocolSource.commit.slice(0, 7) },
        home,
        platform: platform(),
        default_key_store: defaultKeyStore(),
        // A newer release, if the daily check found one (update.ts). Read from what the check stored: no request is made here.
        ...(opts.checkUpdates === true && knownUpdate(updates) && { update: knownUpdate(updates) }),
        // Whether the page offers Devices at all (see devicesPage).
        ...(s.state === 'ready' && { devices_page: devicesPage(s.n.owner) }),
        // Set once this node found that another node has replaced it. The page then says so on every view.
        ...(s.state === 'ready' && s.n.owner.replaced() && { moved: { ...s.n.owner.replaced(), notice: MOVED_NOTICE } }),
      };
    },

    'POST /api/setup': (body) => {
      if (current().state !== 'setup') throw new ApiError(409, 'exists', 'This node is already set up.');
      const kind = keyStore(body);
      const n = initNode(home, kind, withPassphrase(body, kind), { relay: optStr(body, 'relay', 256), model });
      n.node.audit('user', 'owner.init', [], 'ok', { key_store: kind });
      opened = n;
      startWorker(n);
      return { recovery_key: n.recoveryKey, user_id: n.owner.identity()?.user_id, notice: RECOVERY_NOTICE };
    },

    'POST /api/unlock': (body) => {
      const s = current({ ...env, PAI_NODE_PASSPHRASE: str(body, 'passphrase', 1024) });
      if (s.state === 'locked') throw new ApiError(403, 'locked', s.message);
      return { state: s.state };
    },

    // The backups in a folder (or one backup file), by what their headers say. No key is needed yet.
    'POST /api/restore/scan': (body) => {
      const found = scanForRestore(userPath(str(body, 'path')));
      return { path: found.folder, backups: found.backups, old_format: found.old_format };
    },

    // The plan the owner reviews before anything is restored (spec 10.3): the chosen backup and its date,
    // what newer backups make it forget or remove, and the devices to reconnect, to pair again, or flagged.
    'POST /api/restore/plan': (body) => {
      if (current().state !== 'setup') throw new ApiError(409, 'exists', 'This node is already set up. A backup is restored into a new, empty home.');
      return { plan: planRestore(userPath(str(body, 'path')), str(body, 'recovery_key', 128), restoreChoices(body)) };
    },

    // Applies the plan the owner reviewed, named by its token. If the backups no longer give that plan, nothing is restored.
    'POST /api/restore': (body) => {
      if (current().state !== 'setup') throw new ApiError(409, 'exists', 'This node is already set up. A backup is restored into a new, empty home.');
      const path = userPath(str(body, 'path'));
      if (!existsSync(path)) throw bad(`No such file or folder: ${path}`);
      const kind = keyStore(body);
      const r = restoreNode(home, kind, path, str(body, 'recovery_key', 128), { ...restoreChoices(body), approved: str(body, 'token', 128), acceptUnreadable: body.accept_unreadable === true, model }, withPassphrase(body, kind));
      opened = r;
      startWorker(r);
      return { created_at: r.header.created_at, summary: r.summary, agents: r.owner.listAgents().map((a) => a.name), link: r.link, pair_again: r.plan.devices.pair_again };
    },

    'GET /api/meta': () => ({
      categories: taxonomyFile.categories,
      extension: taxonomyFile.extension,
      slots: taxonomyFile.slots,
      presets: PRESETS,
      notices: { grant: GRANT_NOTICE, recovery: RECOVERY_NOTICE },
    }),

    'GET /api/overview': () => {
      const { owner } = ready();
      const q = owner.queue();
      const identity = owner.identity();
      return {
        user_id: identity?.user_id ?? null,
        key_store: readConfig(home)?.key_store,
        counts: {
          accepted: owner.listMemories().length,
          pending: q.pending.length,
          quarantined: q.quarantined.length,
          forgets: q.forgets.length,
          tombstones: owner.tombstones().length,
          agents: owner.listAgents().length,
          devices: owner.listDevices().length,
          device_requests: new Link(owner).listInvites().filter((i) => i.state === 'requested').length,
        },
        backup: { dir: owner.backupDir() ?? null, last: owner.lastBackupAt() ?? null, count: owner.backups().length },
        certificate: { seq: owner.certificate()?.seq ?? null, relay: owner.certificate()?.relay ?? null },
        moved: owner.replaced() !== undefined,
        // Both can change while the page is open, so the page reads them here as well as in /api/state.
        devices_page: devicesPage(owner),
        update: (opts.checkUpdates === true && knownUpdate(updates)) || null,
      };
    },

    'GET /api/queue': () => {
      const n = ready();
      const q = n.owner.queue();
      return {
        pending: q.pending.map((r) => ({
          memory: r.memory,
          reasons: r.internal.reasons ?? [],
          suggested_category: r.internal.suggested_category ?? null,
          // Looked up now, not when the proposal arrived: this is what approving it would replace.
          would_replace: n.owner.wouldReplace(r) ?? null,
        })),
        quarantined: q.quarantined.map((r) => ({ memory: r.memory, reasons: r.internal.reasons ?? [] })),
        forgets: q.forgets.map((f) => ({
          id: f.request.id,
          memory_id: f.request.memory_id,
          agent: agentName(n, f.request.principal) ?? f.request.principal,
          reasons: f.request.reasons,
          reason: f.request.reason ?? null,
          created_at: f.request.created_at,
          memory: f.memory ?? null,
        })),
      };
    },
    'POST /api/queue/approve': (body) => ({ memory: ready().owner.approve(str(body, 'id'), { category: optStr(body, 'category', 256) }) }),
    'POST /api/queue/reject': (body) => { ready().owner.reject(str(body, 'id')); return {}; },
    'POST /api/queue/release': (body) => ({ memory: ready().owner.release(str(body, 'id')) }),
    'POST /api/queue/discard': (body) => { ready().owner.discard(str(body, 'id')); return {}; },
    'POST /api/queue/refile': (body) => ({ memory: ready().owner.refilePending(str(body, 'id'), str(body, 'category', 256)) }),
    'POST /api/queue/forget-approve': (body) => ({ forgotten: ready().owner.approveForget(str(body, 'id')) }),
    'POST /api/queue/forget-reject': (body) => { ready().owner.rejectForget(str(body, 'id')); return {}; },

    // ---- import from an AI assistant (spec 10.4) ----
    'POST /api/import/assistant': (body) => {
      // The length of the text is checked by the import itself, which says what to do about it.
      const r = ready().owner.importFromAssistant(str(body, 'text', MAX_BODY_BYTES), str(body, 'label', 256));
      // The waiting statements are read from the queue by the batch; only what was not stored is listed here.
      return {
        batch: r.batch,
        source_name: r.source_name,
        counts: r.counts,
        skipped: r.skipped,
        refused: r.items.filter((i) => i.error !== undefined).map((i) => ({ content: i.content, error: i.error })),
      };
    },
    'GET /api/import/assistant': (_body, query) => {
      const n = ready();
      const waiting = n.owner.importWaiting(query.get('batch') ?? '');
      return {
        source_name: [...waiting.pending, ...waiting.quarantined][0]?.memory.source.name ?? null,
        pending: waiting.pending.map((r) => ({ memory: r.memory, reasons: r.internal.reasons ?? [], would_replace: n.owner.wouldReplace(r) ?? null })),
        quarantined: waiting.quarantined.map((r) => ({ memory: r.memory, reasons: r.internal.reasons ?? [] })),
      };
    },
    'GET /api/imports': () => ({ imports: ready().owner.importsWaiting() }),
    'POST /api/import/assistant/accept': (body) => ready().owner.approveImport(str(body, 'batch', 64)),

    'GET /api/memories': (_body, query) => {
      const { owner } = ready();
      const status = query.get('status');
      const allowed = ['accepted', 'pending', 'quarantined', 'superseded'];
      const statuses = status ? status.split(',') : ['accepted'];
      if (statuses.some((s) => !allowed.includes(s))) throw bad('Unknown status.');
      return {
        memories: owner.listMemories({ status: statuses as Memory['status'][], category: query.get('category') ?? undefined }),
        tombstones: owner.tombstones().length,
        // Memories derived from one the owner has forgotten. They are not forgotten with it: the owner is shown them (spec 3.5).
        derived_from_forgotten: owner.derivedFromForgotten().map((d) => d.memory),
      };
    },
    'GET /api/memory': (_body, query) => {
      const { owner } = ready();
      const id = query.get('id');
      if (!id) throw bad('"id" is missing.');
      const rec = owner.getMemory(id);
      return { memory: rec.memory, reasons: rec.internal.reasons ?? [], history: owner.history(id) };
    },
    'POST /api/memories/add': (body) => {
      const value = body.value;
      if (value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value))) throw bad('"value" must be a JSON object.');
      const key = optStr(body, 'key', 64);
      const lang = optStr(body, 'lang', 64);
      const validUntil = optStr(body, 'valid_until', 64);
      const input: ProposalInput = {
        category: str(body, 'category', 256),
        content: str(body, 'content', 16384),
        ...(key && { key }),
        ...(value !== undefined && { value: value as Record<string, unknown> }),
        ...(lang && { lang }),
        ...(validUntil && { valid_until: validUntil }),
      };
      return ready().owner.addMemory(input, { force: body.force === true });
    },
    'POST /api/memories/confirm': (body) => ({ memory: ready().owner.confirm(str(body, 'id')) }),
    'POST /api/memories/forget': (body) => {
      const n = ready();
      const done = n.owner.forget(str(body, 'id'));
      // How many devices hold a copy and are being told to delete it. The Devices page shows which have confirmed.
      return { ...done, devices: new Link(n.owner).deletionProgress(done.forgotten).told };
    },

    'GET /api/meaning': () => meaningState(),
    'POST /api/meaning/on': async (body) => {
      const n = ready();
      const from = optStr(body, 'from');
      const folder = from === undefined ? undefined : userPath(from);
      // One that was stopped a moment ago, in another window for example, ends first.
      if (installing?.cancelled) await installing.stop();
      if ((!installing || installing.cancelled) && !closing) startInstall(n, folder);
      return meaningState();
    },
    // Stops only an install that is on its way. If search by meaning is on already, it stays on.
    'POST /api/meaning/stop': async () => {
      ready();
      await stopInstall();
      return meaningState();
    },
    'POST /api/meaning/off': async () => {
      await stopInstall();
      const n = ready();
      if (n.node.meaning!.enabled() || isInstalled(n.home, model)) turnOffMeaning(n);
      return meaningState();
    },
    // Pairs that are about the same thing. The page asks once, when the owner opens the list.
    'GET /api/similar': async () => {
      const { node, owner } = ready();
      const pairs = await owner.similarPairs();
      return { ...node.meaning!.status(), pairs };
    },
    'POST /api/similar/keep': (body) => { ready().owner.keepApart(str(body, 'a'), str(body, 'b')); return {}; },
    // What a few waiting proposals are close to. Apart from the queue itself, which must not wait for the model.
    'GET /api/queue/similar': async (_body, query) => {
      const { node, owner } = ready();
      const ids = new Set((query.get('ids') ?? '').split(',').slice(0, 10));
      const waiting = owner.queue().pending.map((r) => r.memory).filter((m) => ids.has(m.id));
      return { on: node.meaning!.enabled(), similar: Object.fromEntries(await owner.similarTo(waiting)) };
    },

    'GET /api/agents': () => {
      const { owner } = ready();
      return { agents: owner.listAgents().map((a) => ({ ...a, confirm_in_conversation: a.confirm_in_conversation !== false, grants: owner.listGrants(a.id) })) };
    },
    'POST /api/agents/add': (body) => {
      const n = ready();
      const grants = body.grants ?? [];
      if (!Array.isArray(grants)) throw bad('"grants" must be a list.');
      const added = n.owner.addAgent(str(body, 'name', 256), grants.map(grantInput));
      return { agent: added.principal, grants: added.grants, ...withKey(n, added.clientKey) };
    },
    'POST /api/agents/rename': (body) => ({ agent: ready().owner.renameAgent(str(body, 'id'), str(body, 'name', 256)) }),
    'POST /api/agents/always-ask': (body) => ({ agent: ready().owner.setAlwaysAsk(str(body, 'id'), bool(body, 'on')) }),
    'POST /api/agents/confirm-in-chat': (body) => ({ agent: ready().owner.setConfirmInConversation(str(body, 'id'), bool(body, 'on')) }),
    'POST /api/agents/rotate-key': (body) => {
      const n = ready();
      const r = n.owner.rotateKey(str(body, 'id'));
      return { agent: r.principal, ...withKey(n, r.clientKey) };
    },
    'POST /api/agents/revoke-key': (body) => ({ agent: ready().owner.revokeKey(str(body, 'id')) }),
    'POST /api/agents/remove': (body) => ({ agent: ready().owner.removeAgent(str(body, 'id')) }),

    'POST /api/grants/add': (body) => ({ grant: ready().owner.addGrant(str(body, 'agent'), grantInput(body.grant)) }),
    'POST /api/grants/revoke': (body) => ({ grant: ready().owner.revokeGrant(str(body, 'id')) }),

    'GET /api/audit': (_body, query) => {
      const n = ready();
      const limit = Math.min(1000, Math.max(1, Number(query.get('limit') ?? 100) || 100));
      const agent = query.get('agent');
      const names = new Map(n.owner.listAgents().map((a) => [a.id, a.name]));
      const entries = n.owner.auditLog({ limit, principal: agent ? n.owner.getAgent(agent).id : undefined });
      return { entries: entries.map((e) => ({ ...e, name: names.get(e.principal) ?? null })) };
    },

    'GET /api/backups': () => {
      const { owner } = ready();
      return {
        user_id: owner.identity()?.user_id ?? null,
        dir: owner.backupDir() ?? null,
        last: owner.lastBackupAt() ?? null,
        backups: owner.backups().map((b) => ({ path: b.path, created_at: b.header.created_at, seq: b.header.seq, bytes: b.bytes })).reverse(),
        // True while a forget, a grant change or a device change is not in a backup yet (spec 10.3).
        pending: owner.backupPending(),
      };
    },
    'POST /api/backups/folder': (body) => {
      const { owner } = ready();
      const wanted = userPath(str(body, 'dir'));
      // The first backup is written at once, and before the folder is saved: a folder that
      // cannot be written to is refused here, not found out on the day a backup is needed.
      const first = owner.identity() ? owner.backupNow({ dir: wanted, becomesFolder: true }) : undefined;
      return { dir: owner.setBackupDir(wanted), written: first?.path ?? null };
    },
    'POST /api/backups/now': () => {
      const b = ready().owner.backupNow();
      return { path: b.path, memories: b.memories, deleted: b.deleted.length };
    },
    'POST /api/recovery/verify': (body) => ({ ok: ready().owner.verifyRecoveryKey(str(body, 'recovery_key', 128)) }),
  };

  function send(res: ServerResponse, status: number, body: unknown): void {
    const bytes = Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': bytes.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    res.end(bytes);
  }

  function fail(res: ServerResponse, e: unknown): void {
    if (e instanceof ApiError) return send(res, e.status, { error: { code: e.code, message: e.message } });
    if (e instanceof ToolError) return send(res, 400, { error: { code: e.body.code, message: e.body.message } });
    if (e instanceof OwnerError || e instanceof LinkError || e instanceof BackupError || e instanceof CertificateError || e instanceof RecoveryKeyError) return send(res, 400, { error: { code: 'refused', message: e.message } });
    if (e instanceof NodeLockedError) return send(res, 409, { error: { code: 'locked', message: e.message } });
    // A folder or file the owner typed that cannot be read or written: say so, in the system's terms.
    const fsError = e as NodeJS.ErrnoException;
    if (e instanceof Error && typeof fsError.code === 'string' && typeof fsError.syscall === 'string' && typeof fsError.path === 'string') {
      return send(res, 400, { error: { code: 'refused', message: `Cannot use ${fsError.path} (${fsError.code}).` } });
    }
    // Not content: an unexpected failure is a defect in the node, and the owner's terminal is the place to see it.
    log(`unexpected error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    send(res, 500, { error: { code: 'internal', message: 'The node hit an unexpected error. See the terminal it runs in.' } });
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = req.headers.host;
    if (!host || !allowedHosts.has(host)) return send(res, 403, { error: { code: 'forbidden', message: 'This address is not served.' } });
    const url = new URL(req.url ?? '/', `http://${host}`);

    if (!url.pathname.startsWith('/api/')) {
      const asset = assets.get(url.pathname);
      if (!asset || (req.method !== 'GET' && req.method !== 'HEAD')) return send(res, 404, { error: { code: 'not_found', message: 'Not found.' } });
      res.writeHead(200, {
        'Content-Type': asset.type,
        'Content-Length': asset.bytes.length,
        'Cache-Control': 'no-store',
        'Content-Security-Policy': CONTENT_SECURITY_POLICY,
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Cross-Origin-Resource-Policy': 'same-origin',
      });
      res.end(req.method === 'HEAD' ? undefined : asset.bytes);
      return;
    }

    const origin = req.headers.origin;
    if ((origin !== undefined && !allowedOrigins.has(origin)) || req.headers['sec-fetch-site'] === 'cross-site') {
      return send(res, 403, { error: { code: 'forbidden', message: 'Requests from other sites are refused.' } });
    }
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer ') || !sameText(auth.slice(7), token)) {
      return send(res, 401, { error: { code: 'unauthorized', message: 'Open this page from the address the "pai-node ui" command printed.' } });
    }
    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) return send(res, 404, { error: { code: 'not_found', message: 'Not found.' } });
    try {
      let body: Body = {};
      if (req.method === 'POST') {
        if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw new ApiError(415, 'invalid', 'Send JSON.');
        body = await readBody(req);
      }
      send(res, 200, (await route(body, url.searchParams)) ?? {});
      // Whatever the owner just did may concern a device: do not wait for the next pass.
      if (req.method === 'POST') worker?.nudge();
    } catch (e) {
      fail(res, e);
    }
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((e) => fail(res, e));
  });

  const listen = (port: number): Promise<number> => new Promise((resolveListen, reject) => {
    const onError = (e: Error): void => reject(e);
    server.once('error', onError);
    // The loopback address only: the interface is never reachable from another machine.
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      const address = server.address();
      resolveListen(typeof address === 'object' && address ? address.port : port);
    });
  });

  let port: number;
  if (opts.port !== undefined) {
    port = await listen(opts.port);
  } else {
    try {
      port = await listen(DEFAULT_UI_PORT);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
      port = await listen(0);
    }
  }
  allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  const origin = `http://127.0.0.1:${port}`;

  return {
    url: `${origin}/#token=${token}`,
    origin,
    port,
    token,
    close: () => new Promise<void>((done) => {
      closing = true;
      clearInterval(timer);
      clearInterval(updateTimer);
      const stopped = worker ? worker.stop() : Promise.resolve();
      worker = undefined;
      void Promise.all([stopped, stopInstall()]).then(() => server.close(() => {
        opened?.node.meaning?.close();
        try { opened?.store.close(); } catch { /* already closed */ }
        opened = undefined;
        done();
      })).then(() => server.closeAllConnections());
    }),
  };
}
