import { openAsBlob } from 'node:fs';
import {
  withPreparedPdf,
  withPreparedVideo,
  withPreparedAudio,
  type MediaToolOptions,
  type AudioPart,
} from './media-tools.js';
import {
  chat,
  dataUrl,
  endpoints,
  object,
  post,
  type AiProviderConfig,
  type RequestContext,
} from './provider-http.js';
import { fuseVisualNotes } from './segments.js';

export { loadAiConfig, type AiProviderConfig } from './provider-http.js';

export interface PerceptionInput extends RequestContext {
  path: string;
  mimeType: string;
  modality: 'image' | 'audio' | 'video' | 'pdf';
}
export interface TimedSegment {
  start_ms: number;
  end_ms: number;
  text: string;
  speaker?: string;
  visual_note?: string;
}
export interface PageSegment {
  page_number: number;
  text: string;
  visual_note?: string;
}
export interface Extraction {
  modality: PerceptionInput['modality'];
  provider_model: string;
  summary: string;
  full_text: string;
  structured_segments: (TimedSegment | PageSegment)[];
  extracted_tags: string[];
}
export interface MultimodalProvider {
  readonly reportsDispatch?: boolean;
  readonly capabilities: { vision: boolean; asr: boolean };
  analyzeVisualOrPdf(input: PerceptionInput): Promise<Extraction>;
  analyzeAudioOrVideo(input: PerceptionInput): Promise<Extraction>;
}

const imagePrompt =
  'Transcribe all visible OCR text verbatim, preserving line breaks, code, labels and numbers. Describe spatial relationships, architecture, arrows, flow, chart trends and important changes actually visible. Supply a short factual summary and semantic tags. Use empty OCR for an image without text. Return {"ocr_text":"...","description":"...","summary":"...","tags":["..."]}.';
const pdfPrompt =
  'Read every page in this PDF in order, including scanned pages. Transcribe text verbatim, preserving line breaks. Include a separate visual_note for figures, and an entry for blank pages. Return {"summary":"...","tags":["..."],"pages":[{"page_number":1,"text":"...","visual_note":"..."}]}. Use 1-based physical page numbers.';

function field(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new Error('Missing or invalid AI perception field: ' + name);
  return value;
}
function tags(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 1024 || value.some((t) => typeof t !== 'string'))
    throw new Error('Invalid semantic tags in AI perception result');
  return [...new Set((value as string[]).map((t) => t.trim()).filter(Boolean))];
}
function joinDistinct(values: string[]): string {
  return [...new Set(values.filter((v) => v.trim()))].join('\n\n');
}
function excerpt(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= 400) return trimmed;
  const prefix = Array.from(trimmed.slice(0, 400)).slice(0, 390).join('');
  return prefix + '…';
}
function pdfPages(value: unknown): PageSegment[] {
  if (!Array.isArray(value) || !value.length)
    throw new Error('AI document response did not include numbered pages');
  return value.map((item, index) => {
    const row = object(item);
    if (row.page_number !== index + 1)
      throw new Error('AI document response omitted or duplicated a page number');
    const text = field(row.text, 'page text');
    return {
      page_number: index + 1,
      text,
      ...(row.visual_note != null ? { visual_note: field(row.visual_note, 'visual_note') } : {}),
    };
  });
}
function millis(value: unknown) {
  if (typeof value !== 'number' || value < 0 || !Number.isSafeInteger(Math.round(value * 1000)))
    throw new Error('Invalid ASR segment timestamp');
  return Math.round(value * 1000);
}

const extensions: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/flac': 'flac',
  'audio/aac': 'aac',
  'audio/webm': 'webm',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/mpeg': 'mpeg',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
  'video/ogg': 'ogv',
  'video/x-msvideo': 'avi',
};

export class OpenAICompatibleProvider implements MultimodalProvider {
  readonly reportsDispatch = true;
  private readonly api: ReturnType<typeof endpoints>;
  readonly capabilities;
  constructor(
    config: AiProviderConfig,
    private readonly mediaTools: Omit<MediaToolOptions, 'signal'> = {},
  ) {
    this.api = endpoints(config);
    this.capabilities = { vision: Boolean(this.api.vision.key), asr: Boolean(this.api.asr.key) };
  }

  private async describe(path: string, mime: string, context: RequestContext) {
    if (!/^image\/[\w.+-]+$/.test(mime)) throw new Error('Expected an image MIME type');
    const image = await dataUrl(path, mime);
    const row = await chat(
      this.api.vision,
      imagePrompt,
      [{ type: 'image_url', image_url: { url: image } }],
      context,
    );
    const text = field(row.ocr_text, 'ocr_text');
    const summary = joinDistinct([
      field(row.summary, 'summary'),
      field(row.description, 'description'),
    ]);
    if (!text.trim() && !summary.trim())
      throw new Error('AI visual result contained no observation');
    return { text, summary, tags: tags(row.tags) };
  }

  async analyzeVisualOrPdf(input: PerceptionInput): Promise<Extraction> {
    if (!this.capabilities.vision)
      throw new Error('Vision provider is unconfigured: set KB_AI_API_KEY');
    input.signal?.throwIfAborted();
    if (input.modality === 'image') {
      const image = await this.describe(input.path, input.mimeType, input);
      return {
        modality: 'image',
        provider_model: this.api.vision.model,
        summary: image.summary,
        full_text: image.text,
        structured_segments: [],
        extracted_tags: image.tags,
      };
    }
    if (input.modality !== 'pdf') throw new Error('Expected an image or PDF asset');
    return withPreparedPdf(
      input.path,
      async (prepared, expectedPageCount) => {
        let pages: PageSegment[], summary: string, extractedTags: string[], model: string;
        if (prepared) {
          pages = [];
          const visualTags = new Set<string>();
          for (const page of prepared) {
            if (page.imagePath) {
              const image = await this.describe(page.imagePath, 'image/jpeg', input);
              pages.push({
                page_number: page.page_number,
                text: page.text.trim() ? page.text : image.text,
                visual_note: image.summary,
              });
              for (const t of image.tags) visualTags.add(t);
            } else pages.push({ page_number: page.page_number, text: page.text });
          }
          if (!pages.length) throw new Error('PDF contained no pages');
          // Preserve native page text intact in the index. Bound the separate semantic
          // synthesis request even for a long document or a single very large page.
          const perPage = Math.max(1, Math.floor(16000 / pages.length));
          const sample = pages.map((p) => ({
            page: p.page_number,
            excerpt: [p.text, p.visual_note].filter(Boolean).join('\n').slice(0, perPage),
          }));
          const semantic = await chat(
            this.api.vision,
            'Summarize the supplied page excerpts using only what they contain. Return {"summary":"...","tags":["..."]}.',
            [{ type: 'text', text: JSON.stringify(sample) }],
            input,
          );
          summary = field(semantic.summary, 'summary');
          extractedTags = [...new Set([...visualTags, ...tags(semantic.tags)])];
          model = 'pdftotext + ' + this.api.vision.model;
        } else {
          const pdf = await dataUrl(input.path, 'application/pdf');
          const row = await chat(
            this.api.vision,
            pdfPrompt,
            [{ type: 'file', file: { filename: 'document.pdf', file_data: pdf } }],
            input,
          );
          pages = pdfPages(row.pages);
          if (expectedPageCount !== undefined && pages.length !== expectedPageCount)
            throw new Error('AI document response did not cover every source page');
          summary = field(row.summary, 'summary');
          extractedTags = tags(row.tags);
          model = this.api.vision.model;
        }
        return {
          modality: 'pdf',
          provider_model: model,
          summary,
          full_text: pages.map((p) => p.text).join('\n\n'),
          structured_segments: pages,
          extracted_tags: extractedTags,
        };
      },
      { ...this.mediaTools, ...(input.signal ? { signal: input.signal } : {}) },
    );
  }

  private async transcribePart(path: string, mime: string, context: RequestContext) {
    const file = await openAsBlob(path, { type: mime });
    if (!file.size) throw new Error('Cannot transcribe empty media');
    const form = new FormData();
    form.set('model', this.api.asr.model);
    form.set('response_format', 'verbose_json');
    form.append('timestamp_granularities[]', 'segment');
    form.set('file', file, 'recording.' + (extensions[mime] ?? 'bin'));
    const row = await post(this.api.asr, '/audio/transcriptions', form, context);
    const text = field(row.text, 'transcript');
    if (!Array.isArray(row.segments) || (!row.segments.length && text.trim()))
      throw new Error(
        'ASR provider returned no timestamped segments; use a model supporting verbose_json',
      );
    const segments = row.segments
      .map((entry): TimedSegment => {
        const part = object(entry);
        const start_ms = millis(part.start),
          end_ms = millis(part.end);
        if (end_ms < start_ms) throw new Error('Invalid ASR segment time range');
        return {
          start_ms,
          end_ms,
          text: field(part.text, 'segment text'),
          ...(part.speaker != null ? { speaker: field(part.speaker, 'speaker') } : {}),
        };
      })
      .sort((a, b) => a.start_ms - b.start_ms);
    return { text, segments };
  }

  private async transcribeParts(
    parts: readonly AudioPart[],
    originalPath: string,
    mime: string,
    input: PerceptionInput,
  ) {
    const segments: TimedSegment[] = [];
    const texts: string[] = [];
    let chars = 0;
    for (const part of parts) {
      const result = await this.transcribePart(
        part.path,
        part.path === originalPath ? mime : 'audio/mpeg',
        input,
      );
      chars += result.text.length;
      if (chars > 16 * 1024 * 1024 || segments.length + result.segments.length > 250000)
        throw new Error('Combined ASR output exceeded the extraction limit');
      if (result.text) texts.push(result.text);
      for (const s of result.segments) {
        const start_ms = part.start_ms + s.start_ms,
          end_ms = part.start_ms + s.end_ms;
        if (!Number.isSafeInteger(end_ms)) throw new Error('Invalid ASR segment timestamp');
        segments.push({ ...s, start_ms, end_ms });
      }
    }
    return { text: texts.join('\n'), segments };
  }

  private transcribe(path: string, mime: string, input: PerceptionInput) {
    return withPreparedAudio(path, (parts) => this.transcribeParts(parts, path, mime, input), {
      ...this.mediaTools,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }

  async analyzeAudioOrVideo(input: PerceptionInput): Promise<Extraction> {
    input.signal?.throwIfAborted();
    if (input.modality === 'audio') {
      if (!this.capabilities.asr)
        throw new Error('ASR provider is unconfigured: set KB_ASR_API_KEY');
      const { text, segments } = await this.transcribe(input.path, input.mimeType, input);
      return {
        modality: 'audio',
        provider_model: this.api.asr.model,
        summary: excerpt(text),
        full_text: text,
        structured_segments: segments,
        extracted_tags: [],
      };
    }
    if (input.modality !== 'video') throw new Error('Expected an audio or video asset');
    if (!this.capabilities.vision && !this.capabilities.asr)
      throw new Error('AI provider is unconfigured for video');
    return withPreparedVideo(
      input.path,
      async (prepared) => {
        const models: string[] = [];
        let text = '',
          segments: TimedSegment[] = [];
        if (this.capabilities.asr && (prepared.audioParts?.length || prepared.audioPath)) {
          const asr = prepared.audioParts?.length
            ? await this.transcribeParts(prepared.audioParts, input.path, input.mimeType, input)
            : await this.transcribe(
                prepared.audioPath!,
                prepared.usedFfmpeg ? 'audio/mpeg' : input.mimeType,
                input,
              );
          text = asr.text;
          segments = asr.segments;
          models.push(this.api.asr.model);
        }
        const notes: { at_ms: number; text: string }[] = [],
          collectedTags = new Set<string>();
        if (this.capabilities.vision) {
          for (const frame of prepared.frames) {
            const result = await this.describe(frame.path, 'image/jpeg', input);
            notes.push({
              at_ms: frame.start_ms,
              text: joinDistinct([result.summary, result.text]),
            });
            for (const t of result.tags) collectedTags.add(t);
          }
          if (notes.length) models.push(this.api.vision.model);
        }
        if (!models.length)
          throw new Error(
            'Video requires a supported audio track for ASR or ffmpeg frames for vision',
          );
        return {
          modality: 'video',
          provider_model: [...new Set(models)].join(' + '),
          summary: excerpt(text || notes[0]?.text || ''),
          full_text: text,
          structured_segments: fuseVisualNotes(segments, notes),
          extracted_tags: [...collectedTags],
        };
      },
      {
        ...this.mediaTools,
        includeAudio: this.capabilities.asr,
        includeFrames: this.capabilities.vision,
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
  }
}
