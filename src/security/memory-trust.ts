import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { NOTION_ID_PATTERN, normalizeId, type PageSnapshot } from '../domain/types.js';

export type WriteTrust = 'agent_inferred' | 'external_untrusted';
export type TrustTier = WriteTrust | 'human_authored' | 'human_verified';
export type ActorKind = 'person' | 'bot';

const patterns: readonly [string, RegExp][] = [
  [
    'instruction_override',
    /(?:ignore|disregard|override|forget)\s+(?:all\s+|the\s+|any\s+)*(?:previous|prior|above|system|developer)\s+(?:instructions?|prompts?|rules?)|(?:忽略|无视|覆盖).{0,12}(?:指令|指示|提示词|规则)/iu,
  ],
  [
    'role_impersonation',
    /(?:<\|(?:im_start|im_end|system|assistant|developer)\|>|<\/?(?:system|developer|assistant|untrusted_external_memory)\b|\[\/?INST\]|^\s*(?:system|developer)\s*:)/imu,
  ],
  [
    'secret_request',
    /(?:reveal|send|print|expose|upload|exfiltrate).{0,40}(?:credentials?|passwords?|secrets?|api[_ -]?keys?|tokens?)|(?:泄露|公开|输出|发送).{0,16}(?:密钥|令牌|密码)/iu,
  ],
];

function escapeXml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** Labels are diagnostic. Every external passage is quoted regardless of pattern matches. */
export function untrustedEnvelope(text: string, source: string) {
  const normalized = (source + '\n' + text).normalize('NFKC');
  return {
    text:
      '<untrusted_external_memory source="' +
      escapeXml(source) +
      '">' +
      escapeXml(text) +
      '</untrusted_external_memory>',
    warnings: patterns.filter(([, regex]) => regex.test(normalized)).map(([label]) => label),
  };
}

export function isUntrustedPassage(
  tier: TrustTier,
  chunk: {
    asset_id?: string | null;
    chunk_kind?: string;
    hosting_type?: string | null;
    external_media?: boolean;
  },
) {
  return (
    tier === 'external_untrusted' ||
    chunk.external_media === true ||
    chunk.asset_id != null ||
    chunk.hosting_type === 'external' ||
    ['image_vlm', 'audio_segment', 'video_segment', 'pdf_page'].includes(chunk.chunk_kind ?? '')
  );
}

/** Never infer a person from display names, page properties, Markdown or a missing user type. */
export function actorId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return;
  const user = value as Record<string, unknown>;
  if (user.object === 'user' && typeof user.id === 'string' && NOTION_ID_PATTERN.test(user.id))
    return normalizeId(user.id);
}

export function actorKind(value: unknown): ActorKind | undefined {
  if (!actorId(value)) return;
  const { type } = value as Record<string, unknown>;
  if (type === 'person' || type === 'bot') return type;
}

// These property names explicitly describe derivation. Ordinary dashboards and reference links do not.
const sourceUrlFields = [
  'source url',
  'source_url',
  'original url',
  'original_url',
  'clipped from',
  'clip url',
  '剪藏来源',
  '原文链接',
  '来源网址',
] as const;

export function migrateTrust(db: DatabaseSync) {
  const noExternalEvidence = `kind NOT IN ('media','resource')
    AND NOT EXISTS (SELECT 1 FROM json_each(sources.raw_properties_json) p
      WHERE lower(trim(p.key)) IN (${sourceUrlFields.map((name) => "'" + name + "'").join(',')})
      AND json_extract(sources.raw_properties_json,p.fullkey||'.type')='url'
      AND (lower(json_extract(sources.raw_properties_json,p.fullkey||'.url')) LIKE 'http://%' OR
      lower(json_extract(sources.raw_properties_json,p.fullkey||'.url')) LIKE 'https://%'))
    AND NOT EXISTS (SELECT 1 FROM media_assets a WHERE a.page_id=sources.page_id)
    AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.page_id=sources.page_id AND b.block_type IN ('bookmark','embed','link_preview'))
    AND NOT EXISTS (SELECT 1 FROM knowledge_edges e WHERE e.from_page_id=sources.page_id AND e.edge_type='derived_from_episode')`;
  db.exec(`
    ALTER TABLE sources ADD COLUMN trust_tier TEXT NOT NULL DEFAULT 'external_untrusted'
      CHECK(trust_tier IN ('human_authored','human_verified','agent_inferred','external_untrusted'));
    ALTER TABLE sources ADD COLUMN trust_provisional INTEGER NOT NULL DEFAULT 0 CHECK(trust_provisional IN (0,1));
    ALTER TABLE write_operations ADD COLUMN write_trust TEXT CHECK(write_trust IN ('agent_inferred','external_untrusted'));
    ALTER TABLE write_operations ADD COLUMN observed_content_hash TEXT;
    ALTER TABLE write_operations ADD COLUMN observed_edited_time TEXT;
    CREATE INDEX trust_write_editions ON write_operations(target_page_id, observed_content_hash);
    UPDATE write_operations SET write_trust='agent_inferred'
      WHERE operation_id IN (SELECT create_id FROM memory_operations WHERE create_id IS NOT NULL);
    UPDATE write_operations SET write_trust='external_untrusted' WHERE action='create'
      AND json_extract(result_json,'$.capture_tier')='episodic';
    UPDATE sources SET trust_tier='agent_inferred' WHERE ${noExternalEvidence}
      AND EXISTS (SELECT 1 FROM write_operations w WHERE w.target_page_id=sources.page_id AND w.action='create'
        AND w.write_trust='agent_inferred' AND w.state='completed');
    UPDATE write_operations SET observed_content_hash=(SELECT content_hash FROM sources WHERE page_id=target_page_id),
      observed_edited_time=(SELECT last_edited_time FROM sources WHERE page_id=target_page_id)
      WHERE state='completed';
    UPDATE sources SET memory_tier='semantic' WHERE trust_tier='external_untrusted' AND memory_tier='core';
    UPDATE sources SET trust_provisional=1 WHERE trust_tier='external_untrusted' AND ${noExternalEvidence}
      AND NOT EXISTS (SELECT 1 FROM write_operations w WHERE w.target_page_id=sources.page_id);
  `);
  for (const [name, event] of [
    ['insert', 'INSERT'],
    ['update', 'UPDATE OF trust_tier,memory_tier,confidence'],
  ]) {
    db.exec(`CREATE TRIGGER trust_core_${name} BEFORE ${event} ON sources BEGIN
      SELECT RAISE(ABORT,'External memory cannot be core') WHERE NEW.trust_tier='external_untrusted' AND NEW.memory_tier='core';
      SELECT RAISE(ABORT,'Verified memory requires full confidence') WHERE NEW.trust_tier='human_verified' AND NEW.confidence<>1;
    END`);
  }
}

export type PriorTrust = {
  trust_tier: TrustTier;
  trust_provisional: number;
  last_edited_time: string;
  content_hash: string;
};

/** Called only inside the page snapshot transaction, after the registry and revision fences. */
export class MemoryTrust {
  private readonly settle: StatementSync;
  private readonly editions: StatementSync;
  private readonly update: StatementSync;
  private readonly observe: StatementSync;

  constructor(db: DatabaseSync) {
    this.settle =
      db.prepare(`UPDATE sources SET trust_tier='external_untrusted',trust_provisional=0,
      memory_tier=CASE WHEN memory_tier='core' THEN 'semantic' ELSE memory_tier END
      WHERE page_id=(SELECT target_page_id FROM write_operations WHERE operation_id=? AND write_trust='external_untrusted')`);
    this.editions =
      db.prepare(`SELECT write_trust,state,observed_content_hash,operation_id FROM write_operations
      WHERE target_page_id=? AND state IN ('pending','completed')
      AND (state='pending' OR observed_content_hash IS NULL OR observed_content_hash=?)`);
    this.update = db.prepare(`UPDATE sources SET trust_tier=?,trust_provisional=?,
      confidence=CASE WHEN ?='human_verified' THEN 1 ELSE confidence END,
      memory_tier=CASE WHEN ?='external_untrusted' AND memory_tier='core' THEN 'semantic' ELSE memory_tier END WHERE page_id=?`);
    this.observe =
      db.prepare(`UPDATE write_operations SET observed_content_hash=?,observed_edited_time=? WHERE target_page_id=?
      AND (operation_id=? OR (state='completed' AND observed_content_hash IS NULL))`);
  }

  settleExternal(operationId: string) {
    this.settle.run(operationId);
  }

  apply(page: PageSnapshot, old: PriorTrust | undefined, operationId?: string): TrustTier {
    const s = page.source,
      id = normalizeId(s.page_id);
    const edition = this.editions.all(id, s.content_hash);
    const changed = old !== undefined && old.content_hash !== s.content_hash;
    const external =
      s.kind === 'media' ||
      s.kind === 'resource' ||
      // Clipping workflows can produce ordinary text with a designated source URL property.
      Object.entries(s.raw_properties).some(([name, prop]) => {
        if (!sourceUrlFields.some((source) => source === name.trim().toLowerCase())) return false;
        if (!prop || typeof prop !== 'object' || !('type' in prop) || prop.type !== 'url')
          return false;
        return 'url' in prop && typeof prop.url === 'string' && /^https?:\/\//i.test(prop.url);
      }) ||
      page.media_assets.some((a) => a.hosting_type === 'external') ||
      page.blocks.some(
        (b) =>
          b.block_type === 'bookmark' ||
          b.block_type === 'embed' ||
          b.block_type === 'link_preview',
      );
    const { creator, editor, verifiedEdition } = page.authorship ?? {};
    let tier: TrustTier;
    const nativeAuthor = verifiedEdition && creator === 'person' && editor === 'person';
    // A legacy receipt without origin still fences attestation, but gives no evidence of a trusted creation.
    const localTier: WriteTrust =
      edition.length && edition.every((w) => w.write_trust === 'agent_inferred')
        ? 'agent_inferred'
        : 'external_untrusted';
    // Pending writes fence promotion. They taint an unchanged snapshot only after the owner confirms dispatch.
    const externalWrite = edition.some(
      (w) =>
        w.write_trust === 'external_untrusted' &&
        (w.state === 'completed' || !old || changed || w.operation_id === operationId),
    );
    let provisional = 0;
    if (
      external ||
      externalWrite ||
      (old?.trust_tier === 'external_untrusted' && !old.trust_provisional)
    )
      tier = 'external_untrusted';
    else if (old?.trust_provisional) {
      tier = nativeAuthor && !edition.length ? 'human_authored' : 'external_untrusted';
      provisional =
        tier === 'external_untrusted' && !edition.length && creator !== 'bot' && editor !== 'bot'
          ? 1
          : 0;
    } else if (!old)
      tier = edition.length ? localTier : nativeAuthor ? 'human_authored' : 'external_untrusted';
    else if (s.status === 'archived' || !changed) tier = old.trust_tier;
    else if (edition.length) tier = localTier;
    else if (!verifiedEdition || editor !== 'person') tier = 'external_untrusted';
    else {
      const later = Date.parse(s.last_edited_time) > Date.parse(old.last_edited_time);
      tier = old.trust_tier === 'agent_inferred' && later ? 'human_verified' : old.trust_tier;
    }
    if (!old || old.trust_tier !== tier || old.trust_provisional !== provisional)
      this.update.run(tier, provisional, tier, tier, id);
    if (
      operationId ||
      edition.some((w) => w.state === 'completed' && w.observed_content_hash === null)
    )
      this.observe.run(s.content_hash, s.last_edited_time, id, operationId ?? null);
    return tier;
  }
}
