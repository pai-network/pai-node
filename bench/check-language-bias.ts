// Is a model's failure to find memories in the other language a language bias? For each cross-language query:
// the rank of the right memory among all memories, and among the memories of its own language only.
import { cosine } from '../src/meaning/embedder.ts';
import { vectors } from './evaluate.ts';
import { loadSet } from './metrics.ts';

for (const model of ['static', 'a8m', 'e5', 'qwen3']) {
  const v = vectors(model);
  if (!v) continue;
  for (const kind of ['zh_en', 'en_zh']) {
    let all = 0; let own = 0; let n = 0;
    for (const name of ['a', 'b']) {
      const set = loadSet(name);
      for (const q of set.queries.filter((x) => x.kind === kind)) {
        const order = set.memories.map((m) => ({ m, c: cosine(v(q.query, 'query'), v(m.content, 'memory')) })).sort((x, y) => y.c - x.c);
        const lang = kind === 'zh_en' ? 'en' : 'zh';
        if (order.findIndex((o) => q.relevant.includes(o.m.id)) < 10) all++;
        if (order.filter((o) => o.m.lang === lang).findIndex((o) => q.relevant.includes(o.m.id)) < 10) own++;
        n++;
      }
    }
    console.log(`${model} ${kind}: right memory in the first 10 of all memories ${all}/${n}, of its own language only ${own}/${n}`);
  }
}
