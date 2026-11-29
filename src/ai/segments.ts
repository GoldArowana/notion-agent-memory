import { createHash } from 'node:crypto';
import type { Extraction, PageSegment, TimedSegment } from './provider.js';

const minDuration = 30_000;
const maxDuration = 120_000;
const maxTokens = 600;
const sentences = new Intl.Segmenter('und', { granularity: 'sentence' });
const words = new Intl.Segmenter('und', { granularity: 'word' });
// Roughly four ASCII characters or one CJK character per model token.
function textWeight(text: string): number {
  const bytes = Buffer.byteLength(text);
  return bytes + (bytes - text.length) / 2;
}

export function estimateTokens(text: string): number {
  return Math.ceil(textWeight(text) / 4);
}

export function contentDigest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function formatTimestamp(ms: number): string {
  const s = Math.floor(ms / 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    (s >= 3600 ? pad(Math.floor(s / 3600)) + ':' : '') +
    pad(Math.floor((s % 3600) / 60)) +
    ':' +
    pad(s % 60)
  );
}

export function formatTimeRange(start: number, end: number): string {
  return formatTimestamp(start) + '–' + formatTimestamp(end);
}

export interface TimelineFilter {
  start_ms?: number;
  end_ms?: number;
  page_number?: number;
}

export function filterSegments<T extends TimedSegment | PageSegment>(
  segments: readonly T[],
  { start_ms, end_ms, page_number }: TimelineFilter = {},
): T[] {
  const timed = start_ms !== undefined || end_ms !== undefined;
  if (page_number !== undefined) {
    if (!Number.isSafeInteger(page_number) || page_number < 1 || timed)
      throw new Error('Use a positive page_number without a time range');
    return segments.filter(
      (segment) => 'page_number' in segment && segment.page_number === page_number,
    );
  }
  if (!timed) return [...segments];
  const lower = start_ms ?? 0;
  const upper = end_ms ?? Infinity;
  if (
    !Number.isSafeInteger(lower) ||
    lower < 0 ||
    (end_ms !== undefined && !Number.isSafeInteger(end_ms)) ||
    upper <= lower
  )
    throw new Error('Use nonnegative integer milliseconds with end_ms greater than start_ms');
  return segments.filter(
    (segment) =>
      'start_ms' in segment &&
      segment.start_ms < upper &&
      (segment.end_ms > lower ||
        (segment.start_ms === segment.end_ms && segment.start_ms >= lower)),
  );
}

/** Keep a frame's observed timestamp even in silence or when several speakers overlap. */
export function fuseVisualNotes(
  speech: readonly TimedSegment[],
  notes: readonly { at_ms: number; text: string }[],
): TimedSegment[] {
  const segments = speech.map((s) => ({ ...s })).sort((a, b) => a.start_ms - b.start_ms);
  const silent: TimedSegment[] = [];
  let i = 0;
  for (const frame of [...notes].sort((a, b) => a.at_ms - b.at_ms)) {
    if (!frame.text.trim()) continue;
    while (i < segments.length && segments[i]!.end_ms <= frame.at_ms) i++;
    const segment = segments[i];
    const note = '[' + formatTimestamp(frame.at_ms) + '] ' + frame.text;
    if (segment && segment.start_ms <= frame.at_ms) {
      segment.visual_note = segment.visual_note ? segment.visual_note + '\n' + note : note;
    } else {
      silent.push({ start_ms: frame.at_ms, end_ms: frame.at_ms, text: '', visual_note: note });
    }
  }
  return [...segments, ...silent].sort((a, b) => a.start_ms - b.start_ms);
}

/** Prefer sentence boundaries. A single oversized word (OCR, code, long URLs) splits on scalar boundaries. */
function* textPieces(text: string): Generator<string> {
  if (estimateTokens(text) <= maxTokens) {
    if (text.trim()) yield text;
    return;
  }
  function* units(): Generator<string> {
    for (const { segment: sentence } of sentences.segment(text)) {
      if (estimateTokens(sentence) <= maxTokens) yield sentence;
      else
        for (const { segment: word } of words.segment(sentence)) {
          if (estimateTokens(word) <= maxTokens) yield word;
          else yield* word;
        }
    }
  }
  let current = '';
  let weight = 0;
  for (const unit of units()) {
    const cost = textWeight(unit);
    if (current && weight + cost > 4 * maxTokens) {
      if (current.trim()) yield current;
      current = '';
      weight = 0;
    }
    current += unit;
    weight += cost;
  }
  if (current.trim()) yield current;
}

function* pieces(s: TimedSegment): Generator<TimedSegment> {
  if (estimateTokens(s.text) + estimateTokens(s.visual_note ?? '') <= maxTokens) {
    if (s.text.trim() || s.visual_note?.trim()) yield s;
    return;
  }
  // No word-level timestamps are available. Each part retains the real source range.
  const { visual_note, ...spoken } = s;
  for (const text of textPieces(s.text)) yield { ...spoken, text };
  if (visual_note)
    for (const note of textPieces(visual_note))
      yield { start_ms: s.start_ms, end_ms: s.end_ms, text: '', visual_note: note };
}

function chapter(group: TimedSegment[], end: number): TimedSegment {
  const spoken = group.filter((s) => s.text.trim());
  const speakers = new Set(spoken.map((s) => s.speaker));
  const speaker = speakers.size === 1 ? spoken[0]?.speaker : undefined;
  const text = spoken
    .map((s) => (!speaker && s.speaker ? s.speaker + ': ' + s.text : s.text))
    .join('\n');
  const notes = group
    .map((s) => s.visual_note)
    .filter(Boolean)
    .join('\n');
  return {
    start_ms: group[0]!.start_ms,
    end_ms: end,
    text,
    ...(speaker ? { speaker } : {}),
    ...(notes ? { visual_note: notes } : {}),
  };
}

function segmentWeight(s: TimedSegment): number {
  // Budget for the visible speaker label and line breaks when multiple turns are joined.
  return (
    (s.speaker ? textWeight(s.speaker) + 2 : 0) +
    textWeight(s.text) +
    textWeight(s.visual_note ?? '') +
    (s.text && s.visual_note ? 2 : 1)
  );
}

export function temporalWindows(segments: readonly TimedSegment[]): TimedSegment[] {
  const windows: TimedSegment[] = [];
  let group: TimedSegment[] = [];
  let weight = 0;
  let end = 0;
  for (const input of [...segments].sort((a, b) => a.start_ms - b.start_ms)) {
    for (const s of pieces(input)) {
      const cost = segmentWeight(s);
      const first = group[0];
      const last = group.at(-1);
      if (first && last) {
        const duration = end - first.start_ms;
        const boundary =
          /[.!?。！？…][”"'’）)\]]*\s*$/u.test(last.text) ||
          last.speaker !== s.speaker ||
          s.start_ms - end >= 1500;
        if (
          Math.max(end, s.end_ms) - first.start_ms > maxDuration ||
          weight + cost > 4 * maxTokens ||
          s.start_ms - end >= minDuration ||
          (duration >= minDuration && (weight >= 4 * 300 || duration >= 75_000) && boundary)
        ) {
          windows.push(chapter(group, end));
          group = [];
          weight = 0;
        }
      }
      if (!group.length) end = s.end_ms;
      else end = Math.max(end, s.end_ms);
      group.push(s);
      weight += cost;
    }
  }
  if (group.length) {
    const tail = chapter(group, end);
    const prior = windows.at(-1);
    // A topic break near the end should not leave a few seconds alone if they still fit.
    if (
      prior &&
      end - tail.start_ms < minDuration &&
      tail.start_ms - prior.end_ms < minDuration &&
      Math.max(prior.end_ms, end) - prior.start_ms <= maxDuration &&
      segmentWeight(prior) + segmentWeight(tail) <= 4 * maxTokens
    ) {
      windows[windows.length - 1] = chapter([prior, tail], Math.max(prior.end_ms, end));
    } else windows.push(tail);
  }
  return windows;
}

export interface MediaChunk {
  chunk_kind: 'image_vlm' | 'audio_segment' | 'video_segment' | 'pdf_page';
  chunk_index: number;
  content_text: string;
  start_ms: number | null;
  end_ms: number | null;
  page_number: number | null;
  speaker: string | null;
  token_estimate: number;
  content_hash: string;
}

export function chunksForExtraction(extraction: Extraction): MediaChunk[] {
  const rows: MediaChunk[] = [];
  function add(
    kind: MediaChunk['chunk_kind'],
    parts: (string | undefined)[],
    segment?: TimedSegment | PageSegment,
  ) {
    const text = [...new Set(parts.filter((part): part is string => !!part?.trim()))].join('\n');
    if (!text) return;
    rows.push({
      chunk_kind: kind,
      chunk_index: rows.length,
      content_text: text,
      start_ms: segment && 'start_ms' in segment ? segment.start_ms : null,
      end_ms: segment && 'end_ms' in segment ? segment.end_ms : null,
      speaker: segment && 'speaker' in segment ? (segment.speaker ?? null) : null,
      page_number: segment && 'page_number' in segment ? segment.page_number : null,
      token_estimate: estimateTokens(text),
      content_hash: contentDigest(text),
    });
  }
  if (extraction.modality === 'image') {
    add('image_vlm', [
      extraction.full_text,
      extraction.summary,
      extraction.extracted_tags.join(' '),
    ]);
  } else if (extraction.modality === 'pdf') {
    const pages = extraction.structured_segments.filter(
      (s): s is PageSegment => 'page_number' in s,
    );
    for (const p of pages.sort((a, b) => a.page_number - b.page_number))
      add('pdf_page', [p.text, p.visual_note], p);
  } else {
    const kind = extraction.modality === 'audio' ? 'audio_segment' : 'video_segment';
    const timed = extraction.structured_segments.filter((s): s is TimedSegment => 'start_ms' in s);
    for (const s of temporalWindows(timed)) add(kind, [s.speaker, s.text, s.visual_note], s);
  }
  return rows;
}
