import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  chunksForExtraction,
  estimateTokens,
  filterSegments,
  formatTimeRange,
  formatTimestamp,
  fuseVisualNotes,
  temporalWindows,
} from '../dist/ai/segments.js';

const base = {
  provider_model: 'fixture',
  summary: 'Global summary',
  full_text: '',
  extracted_tags: ['globaltag'],
  structured_segments: [],
};

test('five minutes of speech form bounded chapters with actual source boundaries and exact citations', () => {
  const segments = Array.from({ length: 60 }, (_, i) => ({
    start_ms: i * 5000,
    end_ms: (i + 1) * 5000,
    text: i === 33 ? 'The queryneedle is 0.017 seconds.' : '实验结果。',
    speaker: i < 20 ? 'Alice' : 'Bob',
  }));
  const rows = chunksForExtraction({ ...base, modality: 'audio', structured_segments: segments });
  assert.ok(rows.length >= 3 && rows.length <= 7);
  assert.deepEqual(
    rows.map((s) => s.chunk_index),
    rows.map((_, i) => i),
  );
  assert.equal(rows[0].start_ms, 0);
  assert.equal(rows.at(-1).end_ms, 300000);
  for (const [i, row] of rows.entries()) {
    assert.equal(row.chunk_kind, 'audio_segment');
    assert.ok(row.end_ms - row.start_ms >= 30000 && row.end_ms - row.start_ms <= 120000);
    if (i) assert.equal(row.start_ms, rows[i - 1].end_ms);
    assert.ok(row.token_estimate > 0 && row.token_estimate <= 600);
    assert.equal(row.content_hash, createHash('sha256').update(row.content_text).digest('hex'));
    assert.doesNotMatch(row.content_text, /Global summary|globaltag/);
  }
  const query = rows.filter((s) => s.content_text.includes('queryneedle'));
  assert.equal(query.length, 1);
  assert.ok(query[0].start_ms <= 165000 && query[0].end_ms >= 170000);
  assert.equal(formatTimeRange(872000, 910000), '14:32–15:10');
  assert.equal(formatTimestamp(4000010), '01:06:40');
});

test('diarization, concurrent speech, silence and visual-only frames retain grounded references', () => {
  const speech = [
    { start_ms: 0, end_ms: 5000, text: 'first.', speaker: 'Ada' },
    { start_ms: 2000, end_ms: 6500, text: 'second.', speaker: 'Lin' },
    { start_ms: 140000, end_ms: 142000, text: 'last.', speaker: 'Ada' },
  ];
  const frames = [
    { at_ms: 90000, text: 'unspoken chart' },
    { at_ms: 3000, text: 'overlap frame' },
    { at_ms: 6000, text: 'second slide' },
  ];
  const fused = fuseVisualNotes(speech, frames);
  assert.ok(speech.every((s) => s.visual_note === undefined));
  assert.equal(fused.filter((s) => s.visual_note?.includes('overlap frame')).length, 1);
  const rows = chunksForExtraction({ ...base, modality: 'video', structured_segments: fused });
  assert.match(rows[0].content_text, /Ada: first\.\nLin: second\./u);
  assert.match(rows[0].content_text, /\[00:06\] second slide/u);
  assert.equal(rows[0].speaker, null);
  assert.deepEqual(
    rows.map((r) => [r.start_ms, r.end_ms]),
    [
      [0, 6500],
      [90000, 90000],
      [140000, 142000],
    ],
  );
  assert.equal(rows.at(-1).speaker, 'Ada');
  assert.deepEqual(filterSegments(fused, { start_ms: 90000, end_ms: 90001 }), [fused[2]]);
  assert.deepEqual(filterSegments(fused, { start_ms: 6500, end_ms: 90000 }), []);
  assert.deepEqual(filterSegments(fused, { end_ms: 2000 }), [fused[0]]);
  assert.deepEqual(
    fuseVisualNotes([], frames).map((s) => s.start_ms),
    [3000, 6000, 90000],
  );
});

test('long unaligned ASR turns split on text boundaries without inventing word timestamps', () => {
  const text = '词语。'.repeat(900) + 'x'.repeat(3100) + '🛰'.repeat(2000);
  const groups = temporalWindows([{ start_ms: 2000, end_ms: 151000, text }]);
  assert.ok(groups.length >= 4);
  assert.equal(groups.map((w) => w.text).join(''), text);
  assert.ok(
    groups.every(
      (w) => w.start_ms === 2000 && w.end_ms === 151000 && estimateTokens(w.text) <= 600,
    ),
  );
  assert.ok(groups.every((w) => Buffer.from(w.text).toString('utf8') === w.text));
  const overlap = temporalWindows([
    { start_ms: 5, end_ms: 9000, text: 'long' },
    { start_ms: 7, end_ms: 12, text: 'short' },
  ]);
  assert.equal(overlap[0].end_ms, 9000);
});

test('dense speaker labels count toward the window budget and short tails can share the preceding chapter', () => {
  const dense = Array.from({ length: 700 }, (_, i) => ({
    start_ms: i * 20,
    end_ms: (i + 1) * 20,
    text: '四字摘要',
    speaker: i % 2 ? 'Department One' : 'Department Two',
  }));
  const rows = chunksForExtraction({ ...base, modality: 'audio', structured_segments: dense });
  assert.ok(rows.length > 1);
  assert.ok(rows.every((row) => row.token_estimate <= 600));
  const shortTail = Array.from({ length: 16 }, (_, i) => ({
    start_ms: i * 5000,
    end_ms: (i + 1) * 5000,
    text: 'Complete thought.',
  }));
  const chapters = temporalWindows(shortTail);
  assert.equal(chapters.length, 1);
  assert.equal(chapters[0].end_ms, 80000);
});

test('image OCR preserves whitespace; a PDF page does not inherit other pages or global phrases', () => {
  const ocr = '  if x < 42:\n      return 0.016';
  const image = chunksForExtraction({ ...base, modality: 'image', full_text: ocr });
  assert.ok(image[0].content_text.startsWith(ocr));
  assert.equal(image[0].start_ms, null);
  const pages = [
    { page_number: 6, text: 'original six' },
    { page_number: 2, text: '', visual_note: 'diagram only' },
    { page_number: 1, text: '  ' },
  ];
  const pdf = chunksForExtraction({ ...base, modality: 'pdf', structured_segments: pages });
  assert.deepEqual(
    pdf.map((p) => [p.page_number, p.content_text]),
    [
      [2, 'diagram only'],
      [6, 'original six'],
    ],
  );
  assert.deepEqual(
    pages.map((p) => p.page_number),
    [6, 2, 1],
  );
  assert.deepEqual(filterSegments(pages, { page_number: 2 }), [pages[1]]);
  assert.deepEqual(filterSegments(pages, { page_number: 4 }), []);
  for (const filter of [
    { page_number: 0 },
    { page_number: 1, end_ms: 3 },
    { start_ms: 5, end_ms: 5 },
    { start_ms: 1.5 },
    { end_ms: -1 },
  ])
    assert.throws(() => filterSegments([], filter));
});
