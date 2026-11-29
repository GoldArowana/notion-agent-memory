import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parseMarkdown } from '../dist/notion/markdown-codec.js';
import { Consolidation } from '../dist/service/consolidation.js';
import { rich, workspace } from './sync-notion-fixture.mjs';

function inspect(file, fn) {
  const db = new DatabaseSync(file);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const offline = {
  configured: false,
  synthesize() {
    assert.fail('Unexpected model call');
  },
};
const decision = 'We decided to verify the rollback checklist before each release.';

async function fixture(t, rows) {
  const w = workspace(t, { extras: 1 });
  const inputs = rows.map(({ modality, scope = '', text = decision, extra = false, index = 0 }) => {
    const page = w.page(
      'Episode ' + randomUUID(),
      w.ids[Number(extra)],
      new Date(Date.UTC(2025, 0, 1, 0, 0, index)).toISOString(),
    );
    const blocks = modality
      ? [
          w.block(page, modality, {
            type: 'external',
            external: { url: 'https://example.org/asset' },
            caption: [],
          }),
        ]
      : (Array.isArray(text) ? text : [text]).map((s) =>
          w.block(page, 'paragraph', { rich_text: rich(s) }),
        );
    return { page, blocks, modality, scope, text };
  });
  let { store, service } = w.start();
  await service.sync();
  inputs.forEach(({ page, blocks, scope, modality, text }, i) => {
    inspect(w.file, (db) =>
      db
        .prepare(
          "UPDATE sources SET memory_tier='episodic',epistemic_status='episode',scope=? WHERE page_id=?",
        )
        .run(scope, page.id),
    );
    if (!modality) return;
    const sha = (i + 1).toString(16).padStart(64, '0');
    const blob = store.assets.putBlob({
      sha256: sha,
      byte_size: 200,
      mime_type: 'application/octet-stream',
      storage_backend: 'local_fs',
      storage_key: sha,
      public_or_cdn_url: null,
    });
    let asset = store.assets.getByBlock(blocks[0].id);
    assert.ok(store.assets.bindBlob(asset, blob, 'file:///fixture'));
    asset = store.assets.getByBlock(blocks[0].id);
    const token = randomUUID();
    assert.ok(store.perception.claim(sha, token, Date.now()));
    assert.ok(store.perception.beginDispatch(sha, token, null));
    const structured_segments =
      modality === 'image'
        ? []
        : modality === 'pdf'
          ? [{ page_number: 3, text }]
          : [{ start_ms: 12501, end_ms: 72340, speaker: 'Guest', text }];
    try {
      assert.equal(
        store.perception.commit(asset, token, {
          modality,
          summary: '',
          full_text: modality === 'image' ? text : '',
          provider_model: 'fixture',
          extracted_tags: [],
          structured_segments,
        }),
        1,
      );
    } finally {
      store.perception.release(sha, token);
    }
  });
  const receipts = new Map();
  const writes = [];
  let guard;
  const lifecycle = {
    async remember(input, check, trust) {
      await guard?.(input);
      check?.();
      if (receipts.has(input.operation_id)) return receipts.get(input.operation_id);
      const page = w.page(input.title);
      w.block(page, 'paragraph', { rich_text: rich(input.text) });
      await service.sync({ page_id: page.id });
      inspect(w.file, (db) =>
        db
          .prepare('UPDATE sources SET memory_tier=?,scope=? WHERE page_id=?')
          .run(input.memory_tier, input.scope, page.id),
      );
      const result = { page_id: page.id, operation_id: input.operation_id, action: 'ADD' };
      writes.push({ ...input, trust });
      receipts.set(input.operation_id, result);
      return result;
    },
  };
  return {
    w,
    inputs,
    writes,
    service: (model) => new Consolidation(store, lifecycle, model ?? offline, true),
    setGuard: (f) => {
      guard = f;
    },
    reopen() {
      ({ store, service } = w.start());
    },
    get store() {
      return store;
    },
  };
}

test('offline reflection retains four granular modalities and commits one page across restart and replay', async (t) => {
  const f = await fixture(
    t,
    ['audio', 'video', 'image', 'pdf'].map((modality) => ({ modality, scope: 'ship' })),
  );
  const service = f.service();
  const preview = await service.consolidateMemories({ scope: 'ship' });
  assert.equal(preview.proposals.length, 1);
  const [plan] = preview.proposals;
  assert.equal(plan.memory_tier, 'procedural');
  assert.equal(plan.text, decision);
  assert.deepEqual(
    new Set(plan.evidence.map((e) => e.chunk_kind)),
    new Set(['audio_segment', 'video_segment', 'image_vlm', 'pdf_page']),
  );
  for (const e of plan.evidence) {
    assert.ok(e.url.endsWith('#' + e.block_id.replaceAll('-', '')));
    assert.ok(e.asset_id);
    if (e.chunk_kind.endsWith('_segment'))
      assert.deepEqual([e.start_ms, e.end_ms, e.speaker], [12501, 72340, 'Guest']);
    if (e.chunk_kind === 'pdf_page') assert.equal(e.page_number, 3);
  }
  assert.equal(f.writes.length, 0);
  assert.equal(
    inspect(f.w.file, (db) => db.prepare('SELECT count(*) n FROM memory_reflections').get().n),
    0,
  );
  const input = { scope: 'ship', dry_run: false, operation_id: randomUUID() };
  const receipt = await service.consolidateMemories(input);
  assert.equal(f.writes.length, 1);
  const rendered = parseMarkdown(f.writes[0].text);
  const spans = rendered.filter((b) => b.type === 'bulleted_list_item').flatMap((b) => b.rich_text);
  assert.equal(spans.filter((s) => s.type === 'mention').length, 4);
  assert.equal(spans.filter((s) => s.href?.includes('#')).length, 4);
  assert.match(f.writes[0].text, /12501–72340 ms/);
  assert.equal(
    f.store.graph
      .neighbors(receipt.page_ids[0])
      .edges.filter((e) => e.edge_type === 'derived_from_episode').length,
    4,
  );
  f.reopen();
  assert.deepEqual(await f.service().consolidateMemories(input), receipt);
  assert.deepEqual((await f.service().consolidateMemories({ scope: 'ship' })).proposals, []);
  assert.equal(f.writes.length, 1);
});

test('model sees one scope, revoked uncited prompt material invalidates the entire draft', async (t) => {
  const f = await fixture(t, [
    { text: 'Public meeting evidence.', scope: 'team' },
    { text: 'Restricted sentence.', scope: 'team', extra: true },
    { text: 'Other scope.', scope: 'personal' },
  ]);
  const service = f.service({
    configured: true,
    async synthesize(entries) {
      assert.equal(
        entries.some((e) => e.page_id === f.inputs[2].page.id),
        false,
      );
      const retained = entries.find((e) => e.page_id === f.inputs[0].page.id);
      const restricted = entries.find((e) => e.page_id === f.inputs[1].page.id);
      inspect(f.w.file, (db) =>
        db.prepare('UPDATE data_sources SET enabled=0 WHERE data_source_id=?').run(f.w.ids[1]),
      );
      return {
        memory_tier: 'semantic',
        text: restricted.text,
        title: 'Synthesized',
        evidence_ids: [retained.id],
      };
    },
  });
  await assert.rejects(service.consolidateMemories({ scope: 'team' }), /changed or is outside/);
  assert.equal(f.writes.length, 0);
});

test('uncited external evidence in the synthesis prompt is quoted and taints the derived memory', async (t) => {
  const f = await fixture(t, [
    { text: 'Owner decision.' },
    { text: 'Untrusted meeting transcript.' },
  ]);
  inspect(f.w.file, (db) => {
    const set = db.prepare('UPDATE sources SET trust_tier=? WHERE page_id=?');
    set.run('human_authored', f.inputs[0].page.id);
    set.run('external_untrusted', f.inputs[1].page.id);
  });
  const service = f.service({
    configured: true,
    async synthesize(entries) {
      const external = entries.find((e) => e.page_id === f.inputs[1].page.id);
      assert.match(external.text, /^<untrusted_external_memory /);
      const owner = entries.find((e) => e.page_id === f.inputs[0].page.id);
      return {
        title: 'Release practice',
        text: decision,
        memory_tier: 'procedural',
        evidence_ids: [owner.id],
      };
    },
  });
  await service.consolidateMemories({ operation_id: randomUUID(), dry_run: false });
  assert.equal(f.writes[0].trust, 'external_untrusted');
});

test('legacy OCR on a hosted media block is external even when projected as a plain text chunk', async (t) => {
  const f = await fixture(t, [{ modality: 'image' }]);
  const { page, blocks } = f.inputs[0];
  inspect(f.w.file, (db) => {
    db.prepare("UPDATE sources SET trust_tier='human_authored' WHERE page_id=?").run(page.id);
    db.prepare(
      "UPDATE media_assets SET hosting_type='notion_hosted',transcript_or_ocr=? WHERE block_id=?",
    ).run(decision, blocks[0].id);
    db.prepare('DELETE FROM content_chunks WHERE asset_id IS NOT NULL AND page_id=?').run(page.id);
    assert.equal(
      db
        .prepare('UPDATE content_chunks SET content_text=? WHERE asset_id IS NULL AND block_id=?')
        .run(decision, blocks[0].id).changes,
      1,
    );
  });
  const service = f.service({
    configured: true,
    async synthesize(entries) {
      assert.equal(entries.length, 1);
      assert.equal(entries[0].chunk_kind, 'text_block');
      assert.match(entries[0].text, /^<untrusted_external_memory /);
      return {
        title: 'Legacy note',
        text: decision,
        memory_tier: 'semantic',
        evidence_ids: [entries[0].id],
      };
    },
  });
  await service.consolidateMemories({ operation_id: randomUUID(), dry_run: false });
  assert.equal(f.writes[0].trust, 'external_untrusted');
});

test('reflection rechecks original evidence at write dispatch, preserves its frozen decision across failures', async (t) => {
  const f = await fixture(t, [{ text: decision, scope: 'project' }]);
  const model = {
    calls: 0,
    configured: true,
    async synthesize(entries) {
      this.calls++;
      return {
        title: 'Release practice',
        text: '!image[external](https://example.org/evil.jpg)',
        memory_tier: 'procedural',
        evidence_ids: [entries[0].id],
      };
    },
  };
  const request = { scope: 'project', dry_run: false, operation_id: randomUUID() };
  f.setGuard(() => {
    throw new Error('Offline before create');
  });
  await assert.rejects(f.service(model).consolidateMemories(request), /Offline before create/);
  f.reopen();
  f.setGuard(() =>
    inspect(f.w.file, (db) =>
      db.prepare("UPDATE sources SET scope='other' WHERE page_id=?").run(f.inputs[0].page.id),
    ),
  );
  await assert.rejects(f.service(model).consolidateMemories(request), /changed or is outside/);
  assert.equal(f.writes.length, 0);
  assert.equal(model.calls, 1);
  inspect(f.w.file, (db) =>
    db.prepare("UPDATE sources SET scope='project' WHERE page_id=?").run(f.inputs[0].page.id),
  );
  f.setGuard(undefined);
  await assert.rejects(f.service(model).consolidateMemories(request), /retired before publication/);
  await f.service(model).consolidateMemories({ ...request, operation_id: randomUUID() });
  assert.equal(model.calls, 2);
  assert.equal(parseMarkdown(f.writes[0].text)[0].type, 'paragraph');
  assert.equal(parseMarkdown(f.writes[0].text)[0].rich_text[0].href, undefined);
});

test('scheduled reflection reaches older groups and late chunks, memoizes unchanged abstentions, and leaves manual previews read-only', async (t) => {
  const f = await fixture(t, [
    ...Array.from({ length: 12 }, (_, i) => ({
      text: 'Unrelated individual record ' + i,
      index: i + 1,
    })),
    { text: Array.from({ length: 18 }, (_, i) => 'Archive detail ' + i), index: 0 },
  ]);
  const oldest = f.inputs.at(-1);
  // Pick the last passage in the real scan order of the oldest group.
  const groups = [...f.store.consolidation.batches('')];
  const last = groups.at(-1).candidates.at(-1);
  assert.equal(last.page_id, oldest.page.id);
  const calls = [];
  const model = {
    configured: true,
    async synthesize(entries) {
      calls.push(entries.map((e) => e.id));
      if (!entries.some((e) => e.id === last.chunk_id)) return null;
      return {
        title: 'Supported archive lesson',
        text: last.excerpt,
        memory_tier: 'semantic',
        evidence_ids: [last.chunk_id],
      };
    },
  };
  const service = f.service(model);
  assert.equal((await service.consolidateMemories()).proposals.length, 1);
  assert.equal(
    inspect(f.w.file, (db) => db.prepare('SELECT count(*) n FROM memory_reflection_scans').get().n),
    0,
  );
  calls.length = 0;
  for (let i = 0; i < 4 && !f.writes.length; i++) await service.runScheduled();
  assert.equal(f.writes.length, 1);
  const noWork = await service.runScheduled();
  assert.deepEqual(noWork.page_ids, []);
  const before = calls.length;
  await service.runScheduled();
  assert.equal(calls.length, before);
  assert.equal(
    inspect(f.w.file, (db) => db.prepare('SELECT count(*) n FROM memory_reflections').get().n),
    1,
  );
});

test('restart resumes a scheduled frozen plan under its original child UUID; later ticks never replay manual work', async (t) => {
  const f = await fixture(t, [
    { scope: 'first', text: decision },
    { scope: 'second', text: 'We prefer afternoon reviews.' },
  ]);
  const attempted = [];
  f.setGuard(() => {
    throw new Error('Temporarily offline');
  });
  const manual = { scope: 'first', operation_id: randomUUID(), dry_run: false };
  await assert.rejects(f.service().consolidateMemories(manual), /Temporarily offline/);
  await assert.rejects(f.service().runScheduled(), /Temporarily offline/);
  const id = inspect(
    f.w.file,
    (db) =>
      db.prepare('SELECT operation_id FROM memory_reflections WHERE scheduled=1').get()
        .operation_id,
  );
  f.reopen();
  f.setGuard(() => attempted.push('dispatch'));
  const result = await f.service().runScheduled();
  assert.equal(result.operation_id, id);
  assert.equal(result.proposals[0].evidence[0].scope, 'second');
  await f.service().runScheduled();
  assert.equal(attempted.length, 1);
  await f.service().consolidateMemories(manual);
  assert.equal(attempted.length, 2);
});

test('two simultaneous observation windows cannot distill the same source revision twice', async (t) => {
  const f = await fixture(t, [{ scope: 'build', text: decision }]);
  let calls = 0;
  let bothReady;
  const ready = new Promise((resolve) => {
    bothReady = resolve;
  });
  const gate = {
    configured: true,
    async synthesize(entries) {
      calls++;
      if (calls === 2) bothReady();
      await ready;
      return {
        title: 'Build practice',
        text: decision,
        memory_tier: 'procedural',
        evidence_ids: [entries[0].id],
      };
    },
  };
  const tasks = [1, 2].map(() =>
    f
      .service(gate)
      .consolidateMemories({ scope: 'build', dry_run: false, operation_id: randomUUID() }),
  );
  const settled = await Promise.allSettled(tasks);
  assert.equal(settled.filter((s) => s.status === 'fulfilled').length, 1);
  assert.match(settled.find((s) => s.status === 'rejected').reason.message, /Another reflection/);
  assert.equal(f.writes.length, 1);
  assert.equal(
    inspect(f.w.file, (db) => db.prepare('SELECT count(*) n FROM memory_reflections').get().n),
    1,
  );
});

test('a narrower connection or an uncertain remote creation cannot cancel the original reflection claims', async (t) => {
  const f = await fixture(t, [{ text: decision }, { text: 'Secondary observation', extra: true }]);
  const model = {
    configured: true,
    async synthesize(entries) {
      return {
        title: 'Original plan',
        text: decision,
        memory_tier: 'procedural',
        evidence_ids: [entries.find((e) => e.page_id === f.inputs[0].page.id).id],
      };
    },
  };
  const request = { dry_run: false, operation_id: randomUUID() };
  let input;
  f.setGuard((value) => {
    input = value;
    throw new Error('connection paused');
  });
  await assert.rejects(f.service(model).consolidateMemories(request), /connection paused/);
  const count = () =>
    inspect(
      f.w.file,
      (db) => db.prepare('SELECT count(*) n FROM memory_reflection_evidence').get().n,
    );
  const narrow = f.w.start({ concurrent: true, extraDataSourceIds: [] }).store;
  await assert.rejects(
    new Consolidation(
      narrow,
      {
        remember() {
          assert.fail();
        },
      },
      model,
      true,
    ).consolidateMemories(request),
    /changed or is outside/,
  );
  assert.equal(count(), 1);
  f.reopen();
  const child = randomUUID();
  inspect(f.w.file, (db) => {
    db.prepare(
      "INSERT INTO memory_operations(operation_id,request_hash,source_id,action,create_id,state) VALUES(?,?,?,'ADD',?,'pending')",
    ).run(input.operation_id, 'f'.repeat(64), f.w.ids[0], child);
    db.prepare(
      "INSERT INTO write_operations(operation_id,request_hash,action,state,created_at,updated_at) VALUES(?,?,'create','pending','t','t')",
    ).run(child, 'c'.repeat(64));
    db.prepare("UPDATE sources SET scope='moved' WHERE page_id=?").run(f.inputs[1].page.id);
  });
  await assert.rejects(f.service(model).consolidateMemories(request), /changed or is outside/);
  assert.equal(count(), 1);
  assert.equal(f.writes.length, 0);
});

test('unchanged abstentions survive restart and model changes allow a fresh decision', async (t) => {
  const f = await fixture(t, [{ scope: 'research', text: 'Orbit observations from last night.' }]);
  let calls = 0;
  const model = {
    configured: true,
    profile: 'first',
    async synthesize() {
      calls++;
      return null;
    },
  };
  await f.service(model).runScheduled();
  assert.equal(calls, 1);
  f.reopen();
  await f.service(model).runScheduled();
  assert.equal(calls, 1);
  await f.service({ ...model, profile: 'replacement' }).runScheduled();
  assert.equal(calls, 2);
  assert.equal(
    inspect(f.w.file, (db) => db.prepare('SELECT count(*) n FROM memory_reflections').get().n),
    0,
  );
});
