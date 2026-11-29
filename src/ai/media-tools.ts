import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const maxPages = 512;
const maxScannedPages = 64;
const maxFrames = 24;
const directAudioBytes = 24 * 1024 * 1024;
const partSeconds = 20 * 60;
const maxAudioSeconds = 12 * 60 * 60;
const maxImageBytes = 4 * 1024 * 1024;
const mediaFormats = 'mov,matroska,webm,avi,mpeg,mpegts,asf,flv,ogg,gif';
const audioFormats = mediaFormats + ',mp3,wav,flac,aac,ac3,eac3,amr,aiff,ape,caf,dsf,tta,wv,w64';

type Tool = 'pdftotext' | 'pdfinfo' | 'pdftoppm' | 'ffmpeg' | 'ffprobe';
type ToolRun = (
  tool: Tool,
  args: readonly string[],
  cwd: string,
  signal: AbortSignal,
  maxBuffer: number,
) => Promise<{ stdout: string; stderr: string }>;

export interface MediaToolOptions {
  signal?: AbortSignal;
  /** Optional injected native tool runner. */
  run?: ToolRun;
  tempDir?: string;
}
interface VideoOptions extends MediaToolOptions {
  includeAudio?: boolean;
  includeFrames?: boolean;
}
export interface PdfInputPage {
  page_number: number;
  text: string;
  imagePath?: string;
}
export interface VideoFrame {
  start_ms: number;
  path: string;
}
export interface PreparedVideo {
  audioPath: string | null;
  audioParts?: readonly AudioPart[];
  frames: readonly VideoFrame[];
  usedFfmpeg: boolean;
}
export interface AudioPart {
  path: string;
  start_ms: number;
}

const runFile: ToolRun = (tool, args, cwd, signal, maxBuffer) =>
  exec(tool, args, {
    cwd,
    signal,
    maxBuffer,
    shell: false,
    windowsHide: true,
    killSignal: 'SIGKILL',
    encoding: 'utf8',
  });

class ToolMissing extends Error {}

async function withWorkspace<T>(
  path: string,
  options: MediaToolOptions,
  work: (dir: string, run: ReturnType<typeof toolRunner>) => Promise<T>,
) {
  if (!isAbsolute(path) || !(await stat(path).catch(() => undefined))?.isFile())
    throw new Error('Media preparation needs a staged local file');
  const dir = await mkdtemp(join(options.tempDir ?? tmpdir(), 'kb-perception-'));
  try {
    return await work(dir, toolRunner(dir, options));
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}
function toolRunner(dir: string, options: MediaToolOptions) {
  const timeout = AbortSignal.timeout(5 * 60_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  return async (tool: Tool, args: readonly string[], maxBuffer = 1024 * 1024) => {
    try {
      signal.throwIfAborted();
      return await (options.run ?? runFile)(tool, args, dir, signal, maxBuffer);
    } catch (err) {
      if (signal.aborted) throw new Error('Media preparation was cancelled or timed out');
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new ToolMissing(tool);
      // Native diagnostics can include user filenames and PDF content.
      throw new Error(tool + ' could not process the staged media within the resource limits');
    }
  };
}

async function checkedFile(path: string, maxBytes: number) {
  const entry = await stat(path).catch(() => undefined);
  if (!entry?.isFile() || entry.size === 0 || entry.size > maxBytes)
    throw new Error('Native media output was empty, missing, or exceeded its size limit');
  return entry.size;
}

/** The callback borrows rendered page files. Null requests a PDF-capable provider fallback. */
export async function withPreparedPdf<T>(
  path: string,
  consume: (pages: readonly PdfInputPage[] | null, expectedPageCount?: number) => Promise<T>,
  options: MediaToolOptions = {},
): Promise<T> {
  return withWorkspace(path, options, async (dir, run) => {
    let texts: string[];
    try {
      const { stdout } = await run(
        'pdftotext',
        ['-enc', 'UTF-8', '-layout', '-eol', 'unix', path, '-'],
        8 * 1024 * 1024,
      );
      texts = stdout.replace(/\r\n?/g, '\n').split('\f');
      if (texts.length > 1 && !texts.at(-1)!.trim()) texts.pop();
    } catch (err) {
      if (!(err instanceof ToolMissing)) throw err;
      try {
        const { stdout } = await run('pdfinfo', [path]);
        const match = /^Pages:\s+(\d+)\s*$/m.exec(stdout);
        const count = match ? Number(match[1]) : 0;
        if (!count || count > maxPages)
          throw new Error('PDF page count is unknown or exceeds the page limit');
        texts = Array<string>(count).fill('');
      } catch (infoError) {
        if (!(infoError instanceof ToolMissing)) throw infoError;
        return consume(null);
      }
    }
    if (texts.length > maxPages) throw new Error('PDF exceeds the page limit');
    if (texts.filter((text) => !text.trim()).length > maxScannedPages)
      return consume(null, texts.length);
    const pages: PdfInputPage[] = [];
    for (const [i, raw] of texts.entries()) {
      const page: PdfInputPage = { page_number: i + 1, text: raw.replace(/^\n+|\n+$/g, '') };
      if (!page.text.trim()) {
        const number = String(page.page_number);
        const output = join(dir, 'page-' + number);
        try {
          await run('pdftoppm', [
            '-f',
            number,
            '-l',
            number,
            '-scale-to',
            '1280',
            '-jpeg',
            '-jpegopt',
            'quality=80',
            '-singlefile',
            path,
            output,
          ]);
        } catch (err) {
          if (!(err instanceof ToolMissing)) throw err;
          return consume(null, texts.length);
        }
        page.imagePath = output + '.jpg';
        await checkedFile(page.imagePath, maxImageBytes);
      }
      pages.push(page);
    }
    return consume(pages, pages.length);
  });
}

interface VideoInfo {
  audio: boolean;
  video: boolean;
  duration: number;
}
type Run = ReturnType<typeof toolRunner>;

async function probeVideo(path: string, run: Run): Promise<VideoInfo> {
  const input = ['-protocol_whitelist', 'file', '-format_whitelist', mediaFormats];
  try {
    const { stdout } = await run('ffprobe', [
      '-v',
      'error',
      ...input,
      '-show_entries',
      'format=duration:stream=codec_type',
      '-of',
      'json',
      path,
    ]);
    const meta: { streams?: { codec_type?: string }[]; format?: { duration?: string } } =
      JSON.parse(stdout);
    return {
      audio: meta.streams?.some((s) => s.codec_type === 'audio') ?? false,
      video: meta.streams?.some((s) => s.codec_type === 'video') ?? false,
      duration: Number(meta.format?.duration),
    };
  } catch (err) {
    if (!(err instanceof ToolMissing)) throw err;
  }
  // ffprobe is optional, including for ffmpeg-only installations.
  const { stderr } = await run('ffmpeg', [
    '-hide_banner',
    '-nostdin',
    ...input,
    '-i',
    path,
    '-map',
    '0:v:0?',
    '-map',
    '0:a:0?',
    '-c',
    'copy',
    '-t',
    '0',
    '-f',
    'null',
    '-',
  ]);
  const header = stderr.split('Stream mapping:')[0] ?? '';
  const duration = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(header);
  return {
    audio: /^\s*Stream #0:[^\r\n]*:\s*Audio:/m.test(header),
    video: /^\s*Stream #0:[^\r\n]*:\s*Video:/m.test(header),
    duration: duration
      ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3])
      : NaN,
  };
}

function ffmpegInput(path: string, formats: string) {
  return [
    '-hide_banner',
    '-nostdin',
    '-nostats',
    '-protocol_whitelist',
    'file',
    '-format_whitelist',
    formats,
    '-threads',
    '1',
    '-filter_threads',
    '1',
    '-max_pixels',
    '33554432',
    '-i',
    path,
  ];
}
const speechOptions = [
  '-map',
  '0:a:0',
  '-vn',
  '-ac',
  '1',
  '-ar',
  '16000',
  '-af',
  'aresample=16000:async=1:first_pts=0',
  '-c:a',
  'libmp3lame',
  '-b:a',
  '32k',
  '-map_metadata',
  '-1',
];

async function encodeParts(dir: string, input: string[], run: Run): Promise<AudioPart[]> {
  // One decode for the entire track. Allow a small overrun solely to detect the
  // duration cap; never pass an incomplete track to ASR as a successful result.
  const { stdout } = await run('ffmpeg', [
    '-loglevel',
    'error',
    ...input,
    ...speechOptions,
    '-t',
    String(maxAudioSeconds + 10),
    '-f',
    'segment',
    '-segment_format',
    'mp3',
    '-segment_time',
    String(partSeconds),
    '-reset_timestamps',
    '1',
    '-segment_list_type',
    'csv',
    '-segment_list',
    'pipe:1',
    join(dir, 'part-%03d.mp3'),
  ]);
  const rows = stdout.trim().split(/\r?\n/);
  if (rows.length > Math.ceil(maxAudioSeconds / partSeconds) + 1)
    throw new Error('Audio exceeds the twelve-hour processing limit');
  const parts: AudioPart[] = [];
  let previousEnd = 0;
  for (const [i, row] of rows.entries()) {
    const match = /^(part-(\d{3})\.mp3),([\d.]+),([\d.]+)$/.exec(row);
    if (!match || Number(match[2]) !== i)
      throw new Error('Audio parts have no valid timestamp manifest');
    const start_ms = Math.round(Number(match[3]) * 1000);
    const end_ms = Math.round(Number(match[4]) * 1000);
    if (
      !Number.isSafeInteger(start_ms) ||
      !Number.isSafeInteger(end_ms) ||
      end_ms <= start_ms ||
      Math.abs(previousEnd - start_ms) > 100
    )
      throw new Error('Audio parts have invalid source timestamps');
    if (end_ms > maxAudioSeconds * 1000)
      throw new Error('Audio exceeds the twelve-hour processing limit');
    previousEnd = end_ms;
    const path = join(dir, match[1]!);
    await checkedFile(path, directAudioBytes);
    parts.push({ path, start_ms });
  }
  return parts;
}

/** Multipart transcription borrows files and their source-clock offsets until consume returns. */
export async function withPreparedAudio<T>(
  path: string,
  consume: (parts: readonly AudioPart[]) => Promise<T>,
  options: MediaToolOptions = {},
): Promise<T> {
  return withWorkspace(path, options, async (dir, run) => {
    const original = [{ path, start_ms: 0 }];
    if ((await stat(path)).size <= directAudioBytes) return consume(original);
    let parts;
    try {
      parts = await encodeParts(dir, ffmpegInput(path, audioFormats), run);
    } catch (err) {
      if (!(err instanceof ToolMissing)) throw err;
      return consume(original);
    }
    return consume(parts);
  });
}

/** Real frame PTS are relative to the container start, on the same clock as the mono audio. */
export async function withPreparedVideo<T>(
  path: string,
  consume: (prepared: PreparedVideo) => Promise<T>,
  options: VideoOptions = {},
): Promise<T> {
  return withWorkspace(path, options, async (dir, run) => {
    try {
      await run('ffmpeg', ['-version']);
    } catch (err) {
      if (!(err instanceof ToolMissing)) throw err;
      return consume({
        audioPath: options.includeAudio === false ? null : path,
        frames: [],
        usedFfmpeg: false,
      });
    }
    const info = await probeVideo(path, run);
    if (!info.audio && !info.video)
      throw new Error('No audio or video stream in the media container');
    const input = ffmpegInput(path, mediaFormats);
    let audioPath: string | null = null;
    let audioParts: AudioPart[] | undefined;
    if (info.audio && options.includeAudio !== false) {
      if (
        !Number.isFinite(info.duration) ||
        info.duration <= 0 ||
        info.duration * 4000 >= directAudioBytes - 65536
      ) {
        audioParts = await encodeParts(dir, input, run);
      } else {
        audioPath = join(dir, 'speech.mp3');
        await run('ffmpeg', [
          '-loglevel',
          'error',
          ...input,
          ...speechOptions,
          '-fs',
          String(directAudioBytes + 65536),
          audioPath,
        ]);
        await checkedFile(audioPath, directAudioBytes);
      }
    }
    const frames: VideoFrame[] = [];
    if (info.video && options.includeFrames !== false) {
      const interval =
        Number.isFinite(info.duration) && info.duration > 0
          ? Math.max(30, Math.ceil(info.duration / maxFrames))
          : 30;
      const filter =
        "select='isnan(prev_selected_t)+gte(t-prev_selected_t," +
        interval +
        ")',scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2,showinfo";
      const { stderr } = await run('ffmpeg', [
        '-loglevel',
        'info',
        ...input,
        '-map',
        '0:v:0',
        '-an',
        '-vf',
        filter,
        '-fps_mode',
        'vfr',
        '-frames:v',
        String(maxFrames),
        '-q:v',
        '5',
        '-threads',
        '1',
        '-map_metadata',
        '-1',
        join(dir, 'frame-%03d.jpg'),
      ]);
      const files = (await readdir(dir)).filter((name) => /^frame-\d{3}\.jpg$/.test(name)).sort();
      const times = [
        ...stderr.matchAll(
          /^\[Parsed_showinfo_[^\]]+\]\s*n:\s*\d+\s+pts:\s*-?\d+\s+pts_time:\s*([-+.\deE]+)/gm,
        ),
      ].map((m) => Math.max(0, Math.round(Number(m[1]) * 1000)));
      // ffmpeg can log a filter frame past -frames:v while its encoder drains.
      if (!files.length || files.length > maxFrames || files.length > times.length)
        throw new Error('Video keyframes could not be aligned to playback timestamps');
      for (const [i, name] of files.entries()) {
        const start_ms = times[i]!;
        if (!Number.isSafeInteger(start_ms) || (i && start_ms < times[i - 1]!))
          throw new Error('Invalid video keyframe timestamp');
        const imagePath = join(dir, name);
        await checkedFile(imagePath, maxImageBytes);
        frames.push({ start_ms, path: imagePath });
      }
    }
    return consume({ audioPath, ...(audioParts ? { audioParts } : {}), frames, usedFfmpeg: true });
  });
}
