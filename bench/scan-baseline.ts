// How long today's search takes, by number of memories: the node decrypts and reads every accepted memory on each call.
import { deriveKeys, randomBytes } from '../src/crypto.ts';
import { PaiNode } from '../src/node.ts';
import { Owner } from '../src/owner.ts';
import { Store } from '../src/store.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const words = 'coffee tea dog walk project meeting train london garden piano swim report budget recipe noodles spicy quiet morning evening friday sister mother camera bicycle window paint'.split(' ');
const han = '喜欢咖啡茶狗散步项目会议火车花园钢琴游泳报告预算菜谱面条辣安静早上晚上周五姐姐妈妈相机自行车窗户'.split('');
const pick = <T>(a: T[]): T => a[Math.floor(Math.random() * a.length)];
const dir = mkdtempSync(join(tmpdir(), 'pai-bench-'));
try {
  for (const n of [100, 1000, 5000]) {
    const store = new Store(join(dir, `${n}.db`), deriveKeys(randomBytes(32)));
    const node = new PaiNode(store, { ratePerMinute: 1e9 });
    const owner = new Owner(node);
    const agent = owner.addAgent('Bench', [{ category: '*', actions: ['read', 'propose'] }]);
    store.tx(() => {
      for (let i = 0; i < n; i++) {
        const content = i % 2 ? `The user ${Array.from({ length: 9 }, () => pick(words)).join(' ')} ${i}.` : `用户${Array.from({ length: 18 }, () => pick(han)).join('')}${i}。`;
        node.submit({ category: 'preference.food', content }, { source: { kind: 'user', id: 'user', name: 'x' }, trust: { kind: 'owner' }, knownNew: true });
      }
    });
    const who = node.authenticate(agent.clientKey);
    const times: number[] = [];
    for (let i = 0; i < 25; i++) {
      const t = performance.now();
      node.callTool(who, 'memory_search', { query: i % 2 ? 'quiet coffee in the morning' : '早上喜欢喝什么咖啡' });
      times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    const t0 = performance.now(); store.listByStatus('accepted'); const decrypt = performance.now() - t0;
    console.log(JSON.stringify({ memories: n, search_p50_ms: +times[12].toFixed(1), search_p95_ms: +times[23].toFixed(1), decrypt_only_ms: +decrypt.toFixed(1) }));
    store.close();
  }
} finally { rmSync(dir, { recursive: true, force: true }); }
