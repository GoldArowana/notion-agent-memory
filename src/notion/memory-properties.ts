import {
  EPISTEMIC_STATUSES,
  MEMORY_TIERS,
  NOTION_ID_PATTERN,
  normalizeId,
  type MemoryFields,
  type PageFields,
} from '../domain/types.js';

type Json = Record<string, unknown>;
type Field = keyof MemoryFields;
const columns = {
  memory_tier: { names: ['Tier', 'Type'], types: ['select'] },
  epistemic_status: { names: ['Epistemic Status', 'Status'], types: ['select', 'status'] },
  importance: { names: ['Importance'], types: ['number'] },
  confidence: { names: ['Confidence'], types: ['number'] },
  occurred_at: { names: ['Occurred At'], types: ['date'] },
  valid_from: { names: ['Valid From'], types: ['date'] },
  valid_until: { names: ['Valid Until'], types: ['date'] },
  superseded_by_page_id: { names: ['Superseded By'], types: ['relation'] },
} satisfies Record<Field, { names: string[]; types: string[] }>;
const fields = Object.keys(columns) as Field[];

interface MemoryColumn {
  name: string;
  type: string;
  options?: string[];
}
export type MemoryColumns = Partial<Record<Field, MemoryColumn>>;

function object(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

export function hasPageProperties(page: PageFields): boolean {
  return (
    [page.title, page.kind, page.scope, page.tags].some((v) => v !== undefined) ||
    fields.some((key) => page[key] !== undefined)
  );
}

/** Discover compatible optional columns without treating another notebook's workflow as memory metadata. */
export function memoryColumns(properties: Json): MemoryColumns {
  const result: MemoryColumns = {};
  const entries = Object.entries(properties);
  for (const field of fields) {
    const { names, types } = columns[field];
    for (const alias of names) {
      const matches = entries.filter(
        ([name, raw]) =>
          name.toLowerCase() === alias.toLowerCase() && types.includes(String(object(raw).type)),
      );
      if (matches.length > 1) break;
      if (!matches.length) continue;
      const [name, raw] = matches[0]!;
      const type = String(object(raw).type);
      const choices = object(object(raw)[type]).options;
      const options = Array.isArray(choices)
        ? choices.map((choice) => String(object(choice).name))
        : undefined;
      if (options?.length && (alias === 'Type' || alias === 'Status')) {
        const recognized: readonly string[] = alias === 'Type' ? MEMORY_TIERS : EPISTEMIC_STATUSES;
        // "Archived" alone is common on ordinary project boards.
        if (
          !options.some(
            (option) =>
              option.toLowerCase() !== 'archived' && recognized.includes(option.toLowerCase()),
          )
        )
          continue;
      }
      result[field] = { name, type, ...(options ? { options } : {}) };
      break;
    }
  }
  return result;
}

/** Canonicalize Notion's date-only or timezone-qualified ISO date without applying the host's timezone. */
function instant(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/i.test(value)
  )
    return undefined;
  const day = value.slice(0, 10);
  const start = Date.parse(day);
  const time = Date.parse(value);
  if (
    !Number.isFinite(time) ||
    !Number.isFinite(start) ||
    new Date(start).toISOString().slice(0, 10) !== day
  )
    return undefined;
  return new Date(time).toISOString();
}

function selection<T extends string>(value: unknown, supported: readonly T[]): T | undefined {
  const name = object(value).name;
  return typeof name === 'string'
    ? supported.find((option) => option === name.toLowerCase())
    : undefined;
}

/** Used for both live page sync and backfill of existing v6 native properties. */
export function readMemoryProperties(
  properties: Json,
  schema = memoryColumns(properties),
): MemoryFields {
  const result: MemoryFields = {};
  for (const field of fields) {
    const column = schema[field];
    if (!column) continue;
    const value = object(properties[column.name])[column.type];
    if (value === undefined) continue;
    if (field === 'memory_tier') {
      const tier = selection(value, MEMORY_TIERS);
      if (tier) result.memory_tier = tier;
    } else if (field === 'epistemic_status') {
      const status = selection(value, EPISTEMIC_STATUSES);
      if (status) result.epistemic_status = status;
    } else if (field === 'importance' || field === 'confidence') {
      if (value === null) result[field] = field === 'importance' ? 0.5 : 0.8;
      else if (typeof value === 'number' && value >= 0 && value <= 1) result[field] = value;
    } else if (field === 'superseded_by_page_id') {
      // Multiple successors cannot represent a single replacement. Never select an arbitrary page.
      if (Array.isArray(value) && value.length === 0) result[field] = null;
      if (Array.isArray(value) && value.length === 1) {
        const id = object(value[0]).id;
        if (typeof id === 'string' && NOTION_ID_PATTERN.test(id)) result[field] = normalizeId(id);
      }
    } else {
      const start = instant(object(value).start);
      if (start) result[field] = start;
      else if (value === null && field === 'valid_until') result.valid_until = null;
    }
  }
  return result;
}

const resettable = ['memory_tier', 'epistemic_status', 'occurred_at', 'valid_from'] as const;

/** Distinguish a human clearing a previously populated column from a notebook with no such column. */
export function clearedMemoryProperties(
  previous: Json,
  current: Json,
): (typeof resettable)[number][] {
  const schema = memoryColumns(current);
  const empty = resettable.filter((field) => {
    const column = schema[field];
    return column && object(current[column.name])[column.type] === null;
  });
  if (!empty.length) return [];
  const oldSchema = memoryColumns(previous);
  const before = readMemoryProperties(previous, oldSchema);
  return empty.filter((field) => {
    if (before[field] === undefined) return false;
    const oldColumn = oldSchema[field]!;
    const newColumn = schema[field]!;
    const oldId = object(previous[oldColumn.name]).id;
    const newId = object(current[newColumn.name]).id;
    return typeof oldId === 'string' && typeof newId === 'string'
      ? oldId === newId
      : oldColumn.name === newColumn.name;
  });
}

export function writeMemoryProperties(
  page: MemoryFields,
  schema: MemoryColumns,
  previous?: Json,
): Json {
  const properties: Json = Object.create(null);
  const before = previous ? readMemoryProperties(previous, schema) : {};
  for (const field of fields) {
    const column = schema[field];
    const value = page[field];
    if (value === undefined || !column) continue;
    const type = column.type;
    let native: unknown;
    let normalized: unknown = value;
    if (field === 'memory_tier' || field === 'epistemic_status') {
      const choices: readonly string[] =
        field === 'memory_tier' ? MEMORY_TIERS : EPISTEMIC_STATUSES;
      if (typeof value !== 'string' || !choices.includes(value))
        throw new Error('Invalid ' + field);
      const existing = column.options?.find((option) => option.toLowerCase() === value);
      if (type === 'status' && column.options && existing === undefined)
        throw new Error('Add the ' + value + ' option to the Notion ' + column.name + ' property.');
      native = { name: existing ?? value };
    } else if (field === 'importance' || field === 'confidence') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)
        throw new Error(field + ' must be between 0 and 1');
      native = value;
    } else if (field === 'superseded_by_page_id') {
      normalized = value === null ? null : normalizeId(String(value));
      native = normalized === null ? [] : [{ id: normalized }];
    } else {
      const start = instant(value);
      if (value === null && field === 'valid_until') native = null;
      else if (start) {
        native = { start };
        normalized = start;
      } else throw new Error('Invalid ISO date for ' + field);
    }
    const old = previous && object(previous[column.name])[type];
    if (old !== undefined && (old !== null || native === null) && before[field] === normalized)
      continue;
    properties[column.name] = { [type]: native };
  }
  return properties;
}
