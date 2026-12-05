import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { finalFixture } from '../test/final-runtime-fixture.mjs';

// The MCP servers use the regular entry point. The fixture supplies a loopback
// Notion API and owns the temporary SQLite file and child processes.
await using resources = new AsyncDisposableStack();
const workspace = await finalFixture({ after: (cleanup) => resources.defer(cleanup) });
const writer = await workspace.launch({ models: false });
const scope = 'catalog';
console.log('Offline demo: two MCP sessions, one disposable catalog notebook.');

const original = await writer.call('memory_remember', {
  operation_id: randomUUID(),
  scope,
  title: 'Original catalog decision',
  text: 'The catalog uses MySQL.',
  valid_from: '2022-01-01T00:00:00Z',
  resolution: 'create',
});
const replacement = await writer.call('memory_supersede', {
  operation_id: randomUUID(),
  scope,
  old_page_id: original.page_id,
  title: 'Current catalog decision',
  text: 'The catalog uses PostgreSQL for transactional inventory updates.',
  valid_from: '2024-01-01T00:00:00Z',
});
await writer.stop();

const reader = await workspace.launch({ models: false, writes: false });
const query = { query: 'MySQL', scope, reinforce: false };
for (const [label, asOf, expected] of [
  ['Today', undefined, replacement],
  ['On 2023-01-01', '2023-01-01T00:00:00Z', original],
]) {
  const when = asOf ? { as_of_iso: asOf } : {};
  const { hits } = await reader.call('memory_recall', { ...query, ...when });
  const [hit] = hits;
  assert.equal(hit?.page_id, expected.page_id, 'Recall returned an unexpected decision');
  const evidence = await reader.call('memory_expand', { page_id: hit.page_id, scope, ...when });
  const paragraph = evidence.chunks.find((chunk) => chunk.text.startsWith('The catalog uses '));
  assert.ok(paragraph?.block_id, 'The cited decision paragraph is missing');
  console.log(`\n${label}, search for "${query.query}" -> ${evidence.title}`);
  console.log(`  "${paragraph.text}"`);
  console.log(`  Matched via: ${hit.matched_via} | Source: sample block ${paragraph.block_id}`);
}
