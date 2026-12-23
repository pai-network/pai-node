// New-version notice. The node has no automatic update; this only tells the
// owner that a newer release exists and where to get it.
//
// What leaves the computer: one HTTPS GET to GitHub's public API for the
// latest release of this repository, at most once a day, and only while the
// owner's interface runs (never from `serve`, which an AI client starts). The
// request names no user, no node and no version. GitHub sees the address it
// came from, as it does for a download. PAI_NO_UPDATE_CHECK=1 turns it off.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const RELEASES_PAGE = 'https://github.com/pai-network/pai-node/releases';
const LATEST_API = 'https://api.github.com/repos/pai-network/pai-node/releases/latest';
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 5000;
const MAX_ANSWER_BYTES = 256 * 1024;
const CACHE_FILE = 'update-check.json';

export interface UpdateNotice {
  /** The newer version, without a leading "v". */
  version: string;
  /** The release's page on GitHub. */
  url: string;
}

interface Cache { checked_at_ms: number; latest?: string; url?: string }

/** Parses "1.2.3" or "v1.2.3". Anything else, pre-release versions included, is not a release this notice is about. */
export function parseVersion(text: string): [number, number, number] | undefined {
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/** True if `candidate` is a later release than `current`. */
export function isNewer(candidate: string, current: string): boolean {
  const a = parseVersion(candidate);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

function readCache(home: string): Cache | undefined {
  try {
    const c = JSON.parse(readFileSync(join(home, CACHE_FILE), 'utf8')) as Cache;
    return typeof c.checked_at_ms === 'number' ? c : undefined;
  } catch { return undefined; }
}

function writeCache(home: string, cache: Cache): void {
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const path = join(home, CACHE_FILE);
    writeFileSync(`${path}.tmp`, JSON.stringify(cache), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  } catch { /* the notice is a convenience: a folder that cannot be written only means asking again next time */ }
}

function notice(cache: Cache | undefined, current: string): UpdateNotice | undefined {
  if (!cache?.latest || !isNewer(cache.latest, current)) return undefined;
  const [major, minor, patch] = parseVersion(cache.latest)!;
  // Only an address under this repository's releases is ever shown as a link.
  const url = cache.url !== undefined && cache.url.startsWith(`${RELEASES_PAGE}/`) && !/[\s"'<>\\]/.test(cache.url) ? cache.url : RELEASES_PAGE;
  return { version: `${major}.${minor}.${patch}`, url };
}

export interface UpdateOptions {
  home: string;
  /** The version that is running. */
  current: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  fetch?: typeof fetch;
}

/** What the last check found, without asking anyone. */
export function knownUpdate(opts: UpdateOptions): UpdateNotice | undefined {
  if ((opts.env ?? process.env).PAI_NO_UPDATE_CHECK === '1') return undefined;
  return notice(readCache(opts.home), opts.current);
}

/**
 * Asks GitHub for the latest release, unless it was asked within the past day,
 * and returns the notice to show, if any. Never throws: no network, a refusal
 * or an answer it does not understand all mean "nothing new known".
 */
export async function checkForUpdate(opts: UpdateOptions): Promise<UpdateNotice | undefined> {
  const env = opts.env ?? process.env;
  if (env.PAI_NO_UPDATE_CHECK === '1') return undefined;
  const now = (opts.now ?? Date.now)();
  const cached = readCache(opts.home);
  if (cached && now - cached.checked_at_ms >= 0 && now - cached.checked_at_ms < CHECK_EVERY_MS) return notice(cached, opts.current);
  let next: Cache = { checked_at_ms: now, ...(cached?.latest !== undefined && { latest: cached.latest }), ...(cached?.url !== undefined && { url: cached.url }) };
  try {
    const res = await (opts.fetch ?? fetch)(LATEST_API, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'pai-node' },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) {
      const text = await res.text();
      if (text.length <= MAX_ANSWER_BYTES) {
        const body = JSON.parse(text) as { tag_name?: unknown; html_url?: unknown; draft?: unknown; prerelease?: unknown };
        if (typeof body.tag_name === 'string' && parseVersion(body.tag_name) && body.draft !== true && body.prerelease !== true) {
          next = { checked_at_ms: now, latest: body.tag_name, ...(typeof body.html_url === 'string' && { url: body.html_url }) };
        }
      }
    }
  } catch { /* offline, timed out, or not JSON: keep what was known */ }
  // Written also after a failure, so that a computer without a network asks once a day and not at every start.
  writeCache(opts.home, next);
  return notice(next, opts.current);
}
