// The client configurations in examples/ must have the shape the node itself prints (src/app.ts, launchConfig).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { launchConfig } from '../src/app.ts';

const read = (name: string): string => readFileSync(new URL(`../examples/${name}`, import.meta.url), 'utf8');
const PLACEHOLDER = 'paik_REPLACE_WITH_YOUR_CLIENT_KEY';
const HOME = '/Users/you/.pai-node';
const expected = launchConfig(HOME, PLACEHOLDER, {
  command: '/Applications/PAI.app/Contents/MacOS/PAI',
  args: ['/Applications/PAI.app/Contents/Resources/app/node/dist/cli.js', 'serve'],
  env: { ELECTRON_RUN_AS_NODE: '1' },
});

describe('examples/', () => {
  it('gives Claude Desktop and Cursor the configuration the node prints', () => {
    for (const name of ['claude-desktop.json', 'cursor.json']) assert.deepEqual(JSON.parse(read(name)), expected, name);
  });

  it('gives Claude Code the same server entry', () => {
    const text = read('claude-code.sh');
    const json = text.slice(text.indexOf("'{") + 1, text.lastIndexOf("}'") + 1);
    assert.deepEqual(JSON.parse(json), expected.mcpServers.pai);
    assert.match(text, /claude mcp add-json pai '/);
  });

  it('gives Codex the same command, arguments and environment', () => {
    const text = read('codex.toml');
    const { command, args, env } = expected.mcpServers.pai;
    assert.ok(text.includes(`[mcp_servers.pai]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args).replace(',', ', ')}\n`));
    const envLines = text.slice(text.indexOf('[mcp_servers.pai.env]')).split('\n').slice(1).filter(Boolean);
    assert.deepEqual(envLines, Object.entries(env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`));
  });

  it('carries a placeholder and never a real key', () => {
    for (const name of ['claude-desktop.json', 'cursor.json', 'claude-code.sh', 'codex.toml', 'README.md']) {
      for (const m of read(name).matchAll(/paik_[A-Za-z0-9_-]+/g)) assert.equal(m[0], PLACEHOLDER, name);
    }
  });
});
