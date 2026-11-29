/** Ignore later accesses when answering an as-of query; historical per-access events are not stored. */
export function memoryActivation(
  at: number,
  occurredAt: string,
  lastAccessedAt: string | null,
  accessCount: number,
  importance: number,
  halfLifeDays: number | null,
) {
  const event = Date.parse(occurredAt);
  const last = lastAccessedAt === null ? NaN : Date.parse(lastAccessedAt);
  const useAccess = Number.isFinite(last) && last <= at;
  const ageDays = Math.max(0, at - (useAccess ? Math.max(last, event) : event)) / 86_400_000;
  const decay =
    halfLifeDays === null ? 1 : Math.pow(0.5, ageDays / halfLifeDays / (0.5 + importance));
  const count = Math.log1p(useAccess ? accessCount : 0);
  return decay * (0.65 + (0.35 * count) / (1 + count));
}
