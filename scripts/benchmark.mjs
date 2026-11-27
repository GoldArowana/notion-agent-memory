import { performance } from 'node:perf_hooks';
import { Store } from '../dist/local-store/store.js';
const store = new Store(':memory:', 'synthetic-benchmark');
try {
  const records = Array.from({ length: 1000 }, (_, i) => ({
    id: String(i),
    title: `项目${i} 中文缓存 SQLite`,
    markdown: `这是合成检索语料，记录${i}用于测试本地记忆、权限与缓存一致性。`,
    tags: [i % 2 ? '工作' : '个人'],
    scope: 'benchmark',
    source: 'synthetic',
    kind: 'fact',
    revision: String(i),
    updatedAt: '2026-10-24T00:00:00Z',
  }));
  const start = performance.now();
  store.publish(records, Date.now());
  const buildMs = performance.now() - start;
  const times = [];
  for (let i = 0; i < 200; i++) {
    const begin = performance.now();
    store.search(i % 2 ? '中文缓存' : 'SQLite', 10);
    times.push(performance.now() - begin);
  }
  times.sort((a, b) => a - b);
  console.log(
    JSON.stringify(
      {
        corpus: 'synthetic only',
        records: 1000,
        queries: 200,
        buildMs,
        p50Ms: times[100],
        p95Ms: times[190],
        rssMiB: process.memoryUsage().rss / 1024 ** 2,
      },
      null,
      2,
    ),
  );
} finally {
  store.close();
}
