import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { normalizeId } from '#runtime/domain/types';
import { bootstrapApi, listNotion, type BootstrapRequest } from '#runtime/notion/bootstrap-api';
import { ensureLayout } from '#runtime/notion/bootstrap-layout';
import { scanLegacy } from '#runtime/notion/bootstrap-scan';
import { importLegacyPage } from '#runtime/notion/legacy-import';
import { warmNotion, writeBootstrapEnv } from './bootstrap-env.ts';

const usage = `Usage: npm run notion:bootstrap -- [--apply [--keep-legacy] [--write-env]]
Preview by default. Set NOTION_ROOT_ID and NOTION_TOKEN in the environment or .env.
--apply        Create or reuse the V2 tables, copy readable notes, and warm the index.
               After verification, move recognized legacy collections to Notion Trash.
--keep-legacy  Leave the source collections online after copying.
--write-env    Update NOTION_DATA_SOURCE_ID and KB_EXTRA_DATA_SOURCE_IDS in .env.`;

type Group = Awaited<ReturnType<typeof scanLegacy>>['groups'][number];
const errorKind = (e: unknown) => (e instanceof Error ? e.name : 'Error');

async function rootChildren(request: BootstrapRequest, rootId: string) {
  const page = await request('GET', 'pages/' + rootId);
  if (page.object !== 'page' || normalizeId(page.id) !== rootId || page.in_trash || page.archived)
    throw new Error('NOTION_ROOT_ID must identify an accessible, active page.');
  return listNotion(request, 'blocks/' + rootId + '/children');
}

async function archive(request: BootstrapRequest, rootId: string, group: Group) {
  const path = (group.kind === 'database' ? 'databases/' : 'pages/') + group.id;
  const before = await request('GET', path);
  if (
    normalizeId(before.id) !== group.id ||
    before.parent?.type !== 'page_id' ||
    normalizeId(before.parent.page_id) !== rootId
  )
    throw new Error('Source is no longer a direct child of this root.');
  if (before.in_trash || before.archived) return;
  const result = await request('PATCH', path, { in_trash: true });
  if (normalizeId(result.id) !== group.id || !(result.in_trash || result.archived))
    throw new Error('Notion did not confirm the archive.');
}

async function main() {
  const flags = new Set(process.argv.slice(2));
  if (flags.has('--help')) {
    console.log(usage);
    return;
  }
  const apply = flags.has('--apply'),
    keep = flags.has('--keep-legacy'),
    write = flags.has('--write-env');
  if (
    [...flags].some((f) => !['--apply', '--keep-legacy', '--write-env'].includes(f)) ||
    (!apply && (keep || write))
  )
    throw new Error(usage);

  const envPath = resolve('.env');
  if (existsSync(envPath)) process.loadEnvFile(envPath);
  const token = process.env.NOTION_TOKEN?.trim();
  if (!token || !process.env.NOTION_ROOT_ID)
    throw new Error('Set NOTION_TOKEN and NOTION_ROOT_ID.');
  const root = normalizeId(process.env.NOTION_ROOT_ID.trim());
  const request = bootstrapApi(token);
  const children = await rootChildren(request, root);
  const before = await ensureLayout(request, root, children, false);
  const currentIds = new Set(Object.values(before).flatMap((x) => (x ? [x.databaseId] : [])));
  const warn = (message: string) => console.error('Warning: ' + message);
  const scan = await scanLegacy(request, root, children, currentIds, warn);
  const ready = scan.groups.reduce((n, g) => n + g.notes.length, 0);
  const incomplete = scan.groups.filter((g) => !g.complete).length + scan.incompleteBranches;
  console.log(
    `${apply ? 'Apply' : 'Preview'}: ${ready} readable notes, ${scan.skipped} skipped, ${incomplete} incomplete groups.`,
  );
  if (!apply) {
    console.log(
      `V2 databases present: ${currentIds.size}/3. Recognized legacy collections: ${scan.groups.filter((g) => g.archive).length}.`,
    );
    if (incomplete) process.exitCode = 2;
    return;
  }

  const layout = await ensureLayout(request, root, children, true);
  const config = {
    NOTION_DATA_SOURCE_ID: layout.primary.dataSourceId,
    KB_EXTRA_DATA_SOURCE_IDS:
      'sources=' + layout.media.dataSourceId + ',entities=' + layout.entities.dataSourceId,
  };
  for (const [key, value] of Object.entries(config)) console.log(key + '=' + value);
  const receipts: { pageId: string; lastEdited: string }[] = [];
  let failed = 0;
  for (const g of scan.groups) {
    for (const note of g.notes) {
      try {
        receipts.push(
          await importLegacyPage(request, layout.primary.dataSourceId, note.id, note.record),
        );
      } catch (error) {
        failed++;
        warn(`Could not verify import of ${note.id} (${errorKind(error)}). Source retained.`);
      }
    }
  }
  console.log(`Verified ${receipts.length} imports; ${failed} failed.`);
  const warm = await warmNotion({ ...process.env, ...config });
  console.log('Index ready: ' + JSON.stringify(warm));
  if (incomplete || failed) {
    warn('Source inventory or imports are incomplete. Re-run with the same root to finish.');
    process.exitCode = 2;
    return;
  }
  const candidates = scan.groups.filter((g) => g.archive);
  if (!keep && candidates.length) {
    const ids = new Set(Object.values(layout).map((x) => x.databaseId));
    const fresh = await scanLegacy(
      request,
      root,
      await rootChildren(request, root),
      ids,
      warn,
      true,
    );
    const byId = new Map(fresh.groups.map((g) => [g.id, g]));
    if (
      fresh.incompleteBranches ||
      fresh.groups.some((g) => !g.complete) ||
      candidates.some((g) => {
        const latest = byId.get(g.id);
        return !latest?.archive || latest.fingerprint !== g.fingerprint;
      })
    )
      throw new Error('Source inventory changed during import. Re-run before archiving.');
    const editions = new Map(
      (await listNotion(request, 'data_sources/' + layout.primary.dataSourceId + '/query', {}))
        .filter(
          (p) =>
            p.object === 'page' &&
            !p.in_trash &&
            !p.archived &&
            p.parent?.type === 'data_source_id' &&
            normalizeId(p.parent.data_source_id) === layout.primary.dataSourceId,
        )
        .map((p) => [normalizeId(p.id), p.last_edited_time]),
    );
    if (receipts.some((r) => editions.get(r.pageId) !== r.lastEdited))
      throw new Error('A verified destination changed or was removed. Sources retained.');
  }
  if (write) {
    await writeBootstrapEnv(envPath, config);
    console.log('Updated .env.');
  }
  if (keep) return;
  // Archive projections first. An interrupted run can still verify against the original pages.
  candidates.sort(
    (a, b) =>
      Number(b.projection) - Number(a.projection) ||
      Number(a.kind === 'database') - Number(b.kind === 'database'),
  );
  for (const g of candidates) {
    await archive(request, root, g);
    console.log('Archived ' + g.kind + ' ' + g.id);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Notion bootstrap failed.');
  process.exitCode = 1;
});
