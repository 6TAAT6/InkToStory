import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { countNovelWords } from '@luobi/shared';
import { AlignmentType, Document, Packer, Paragraph, TextRun } from 'docx';
import { buildZipBuffer } from './zip-writer.js';
import type { ExporterWorkerTask } from './exporter-worker.js';

/** 超过 5 万字的大型整书 DOCX 导出自动卸载至 worker_threads，避免阻塞主线程事件循环 */
export const DOCX_WORKER_WORD_THRESHOLD = 50_000;
const DOCX_WORKER_TIMEOUT_MS = 180_000;
const MAX_CONCURRENT_EXPORT_WORKERS = 2;
const MAX_QUEUED_EXPORT_WORKERS = 6;

export class ExportQueueBusyError extends Error {
  constructor(message = '当前正在导出大型文档的作者较多，请稍候几秒再试') {
    super(message);
    this.name = 'ExportQueueBusyError';
  }
}

interface QueuedExportWorkerJob {
  task: ExporterWorkerTask;
  workerUrl: URL;
  signal?: AbortSignal;
  resolve: (buf: Buffer) => void;
  reject: (err: Error) => void;
  onAbort?: () => void;
}

let activeExportWorkers = 0;
const exportWorkerQueue: QueuedExportWorkerJob[] = [];

function pumpExportWorkerQueue(): void {
  while (activeExportWorkers < MAX_CONCURRENT_EXPORT_WORKERS && exportWorkerQueue.length > 0) {
    const next = exportWorkerQueue.shift()!;
    if (next.onAbort && next.signal) {
      next.signal.removeEventListener('abort', next.onAbort);
    }
    if (next.signal?.aborted) {
      next.reject(new Error('导出请求已取消'));
      continue;
    }
    activeExportWorkers += 1;
    let released = false;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      activeExportWorkers = Math.max(0, activeExportWorkers - 1);
      pumpExportWorkerQueue();
    };
    spawnExporterWorkerOnce(next.task, next.workerUrl, next.signal, releaseSlot)
      .then(next.resolve, next.reject);
  }
}

export interface ExportChapterInput {
  title: string;
  contentText: string;
}

export interface ExportVolumeInput {
  title: string;
  outlineText?: string;
  chapters: ExportChapterInput[];
}

export interface ExportWorkInput {
  title: string;
  authorName: string;
  synopsis?: string;
  volumes: ExportVolumeInput[];
}

export interface SnapshotExportResult {
  txtFilePath: string;
  docxFilePath: string;
  wordCount: number;
  chapterCount: number;
}

interface WorkParagraph {
  role: 'title' | 'metadata' | 'volume' | 'chapter' | 'body';
  text: string;
}

const paragraphStyles = {
  metadata: 'LuobiMetadata',
  volume: 'LuobiVolume',
  chapter: 'LuobiChapter',
  body: 'LuobiBody',
};

function* workParagraphs(work: ExportWorkInput): Generator<WorkParagraph> {
  yield { role: 'title', text: work.title };
  if (work.authorName) yield { role: 'metadata', text: `作者：${work.authorName}` };
  if (work.synopsis?.trim()) {
    for (const text of `简介：${work.synopsis}`.split(/\r\n?|\n/u)) yield { role: 'metadata', text };
  }
  for (const volume of work.volumes) {
    yield { role: 'volume', text: volume.title };
    if (volume.outlineText?.trim()) {
      for (const text of `卷纲：${volume.outlineText}`.split(/\r\n?|\n/u)) yield { role: 'metadata', text };
    }
    for (const chapter of volume.chapters) {
      yield { role: 'chapter', text: chapter.title };
      for (const text of chapter.contentText.split(/\r\n?|\n/u)) yield { role: 'body', text };
    }
  }
}

export function buildWorkTxt(work: ExportWorkInput): string {
  const paragraphs: string[] = [];
  for (const { text } of workParagraphs(work)) {
    if (text.trim()) paragraphs.push(text);
  }
  return paragraphs.join('\n\n') + '\n';
}

function singleChapterBody(chapter: ExportChapterInput): string[] {
  return chapter.contentText.split(/\r\n?|\n/u).filter(line => line.trim());
}

export function buildSingleChapterTxt(chapter: ExportChapterInput): string {
  return [chapter.title, ...singleChapterBody(chapter)].join('\n\n') + '\n';
}

export async function buildSingleChapterDocxBufferDirect(
  chapter: ExportChapterInput,
  meta?: { creator?: string },
): Promise<Buffer> {
  return packDocument(chapter.title, meta?.creator, [
    new Paragraph({ style: paragraphStyles.chapter, text: chapter.title }),
    ...singleChapterBody(chapter).map(text => new Paragraph({ style: paragraphStyles.body, text })),
  ]);
}

export async function buildSingleChapterDocxBuffer(
  chapter: ExportChapterInput,
  meta?: { creator?: string },
  options?: { forceWorker?: boolean; signal?: AbortSignal },
): Promise<Buffer> {
  const shouldOffload =
    options?.forceWorker === true || chapter.contentText.length > DOCX_WORKER_WORD_THRESHOLD;
  if (shouldOffload) {
    const workerUrl = resolveExporterWorkerUrl();
    if (workerUrl) {
      return runExporterWorker(
        { kind: 'single_chapter_docx', chapter, creator: meta?.creator },
        workerUrl,
        options?.signal,
      );
    }
  }
  return buildSingleChapterDocxBufferDirect(chapter, meta);
}

export async function buildPerChapterZipBuffer(
  chapters: ExportChapterInput[],
  format: 'docx' | 'txt',
  meta?: { creator?: string },
  options?: { forceWorker?: boolean; signal?: AbortSignal },
): Promise<Buffer> {
  const totalChars = chapters.reduce((sum, ch) => sum + ch.contentText.length, 0);
  const shouldOffload =
    options?.forceWorker === true || totalChars > DOCX_WORKER_WORD_THRESHOLD;
  if (shouldOffload) {
    const workerUrl = resolveExporterWorkerUrl();
    if (workerUrl) {
      return runExporterWorker(
        { kind: 'per_chapter_zip', format, chapters, creator: meta?.creator },
        workerUrl,
        options?.signal,
      );
    }
  }
  const entries: Array<{ name: string; data: Buffer | string }> = [];
  for (const [index, chapter] of chapters.entries()) {
    const name = `${String(index + 1).padStart(3, '0')}-${chapter.title}.${format}`;
    const data =
      format === 'txt'
        ? buildSingleChapterTxt(chapter)
        : await buildSingleChapterDocxBufferDirect(chapter, meta);
    entries.push({ name, data });
  }
  return buildZipBuffer(entries);
}

export async function buildWorkDocxBufferDirect(work: ExportWorkInput): Promise<Buffer> {
  const children: Paragraph[] = [];
  for (const { role, text } of workParagraphs(work)) {
    if (role === 'title') {
      children.push(new Paragraph({
        style: paragraphStyles.metadata,
        alignment: AlignmentType.CENTER,
        spacing: { before: 1800, after: 480 },
        children: [new TextRun({ text, bold: true, size: 48 })],
      }));
    } else {
      children.push(new Paragraph({ style: paragraphStyles[role], pageBreakBefore: role === 'volume', text }));
    }
  }
  return packDocument(work.title, work.authorName, children);
}

function packDocument(title: string, creator: string | undefined, children: Paragraph[]): Promise<Buffer> {
  const doc = new Document({
    title,
    creator,
    styles: {
      default: {
        document: { run: { font: '宋体', size: 24 }, paragraph: { spacing: { line: 360, after: 120 } } },
      },
      paragraphStyles: [
        { id: paragraphStyles.metadata, name: '作品信息', basedOn: 'Normal' },
        { id: paragraphStyles.body, name: '小说正文', basedOn: 'Normal', paragraph: { indent: { firstLine: 480 } } },
        {
          id: paragraphStyles.volume, name: '分卷标题', basedOn: 'Heading1',
          run: { font: '黑体', size: 36, bold: true, color: '000000' },
          paragraph: { outlineLevel: 0, keepNext: true, spacing: { after: 360 } },
        },
        {
          id: paragraphStyles.chapter, name: '章节标题', basedOn: 'Heading2',
          run: { font: '黑体', size: 30, bold: true, color: '000000' },
          paragraph: { outlineLevel: 1, keepNext: true, spacing: { before: 360, after: 180 } },
        },
      ],
    },
    sections: [{
      properties: {
        page: { size: { width: 11906, height: 16838 }, margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 } },
      },
      children,
    }],
  });
  return Packer.toBuffer(doc);
}

function resolveExporterWorkerUrl(): URL | null {
  const jsUrl = new URL('./exporter-worker.js', import.meta.url);
  if (existsSync(jsUrl)) {
    return jsUrl;
  }
  const tsUrl = new URL('./exporter-worker.ts', import.meta.url);
  if (existsSync(tsUrl)) {
    return tsUrl;
  }
  return null;
}

function estimateExportCharCount(work: ExportWorkInput): number {
  let chars = 0;
  for (const volume of work.volumes) {
    for (const chapter of volume.chapters) {
      chars += chapter.contentText.length;
    }
  }
  return chars;
}

function spawnExporterWorkerOnce(
  task: ExporterWorkerTask,
  workerUrl: URL,
  signal: AbortSignal | undefined,
  onSlotReleased: () => void,
): Promise<Buffer> {
  return new Promise<Buffer>((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      onSlotReleased();
      rejectPromise(new Error('导出请求已取消'));
      return;
    }

    let worker: Worker;
    try {
      worker = new Worker(workerUrl, { workerData: task });
    } catch (err) {
      // new Worker 同步抛错不会触发 exit，必须立即幂等归还并发名额防永久泄漏
      onSlotReleased();
      rejectPromise(err instanceof Error ? err : new Error('启动导出 Word 工作线程失败'));
      return;
    }
    let settled = false;

    const cleanupListeners = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finish = (err: Error | null, result?: Buffer, shouldTerminate = false) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (shouldTerminate) {
        void worker.terminate().catch(() => {});
      }
      if (err) rejectPromise(err);
      else resolvePromise(result!);
    };

    const onAbort = () => {
      finish(new Error('导出请求已取消'), undefined, true);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      finish(new Error('导出 Word 文档超时，请稍后重试'), undefined, true);
    }, DOCX_WORKER_TIMEOUT_MS);
    timer.unref();

    worker.once('message', (msg: { ok: true; bytes: Uint8Array } | { ok: false; error: string }) => {
      if (msg && msg.ok && msg.bytes) {
        finish(null, Buffer.from(msg.bytes.buffer, msg.bytes.byteOffset, msg.bytes.byteLength));
      } else {
        finish(new Error((msg && !msg.ok && msg.error) || '后台生成 DOCX 文档失败'), undefined, true);
      }
    });

    worker.once('error', (err) => {
      finish(err instanceof Error ? err : new Error('导出 Word 工作线程异常'), undefined, true);
    });

    worker.once('exit', (code) => {
      try {
        if (!settled) {
          finish(new Error(`导出 Word 工作线程异常退出（退出码 ${code}）`));
        }
      } finally {
        // 统一在工作线程彻底退出后归还并发名额，避免内存尚未回收就拉起新线程
        onSlotReleased();
      }
    });
  });
}

function runExporterWorker(
  task: ExporterWorkerTask,
  workerUrl: URL,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (signal?.aborted) {
    return Promise.reject(new Error('导出请求已取消'));
  }
  if (
    activeExportWorkers >= MAX_CONCURRENT_EXPORT_WORKERS &&
    exportWorkerQueue.length >= MAX_QUEUED_EXPORT_WORKERS
  ) {
    return Promise.reject(new ExportQueueBusyError());
  }

  return new Promise<Buffer>((resolvePromise, rejectPromise) => {
    const job: QueuedExportWorkerJob = {
      task,
      workerUrl,
      signal,
      resolve: resolvePromise,
      reject: rejectPromise,
    };
    if (signal) {
      const onAbort = () => {
        const idx = exportWorkerQueue.indexOf(job);
        if (idx >= 0) {
          exportWorkerQueue.splice(idx, 1);
          rejectPromise(new Error('导出请求已取消'));
        }
      };
      job.onAbort = onAbort;
      signal.addEventListener('abort', onAbort, { once: true });
    }
    exportWorkerQueue.push(job);
    pumpExportWorkerQueue();
  });
}

export async function buildWorkDocxBuffer(
  work: ExportWorkInput,
  options?: { forceWorker?: boolean; totalWords?: number; signal?: AbortSignal },
): Promise<Buffer> {
  const shouldOffload =
    options?.forceWorker === true ||
    (options?.totalWords !== undefined
      ? options.totalWords > DOCX_WORKER_WORD_THRESHOLD
      : estimateExportCharCount(work) > DOCX_WORKER_WORD_THRESHOLD);

  if (shouldOffload) {
    const workerUrl = resolveExporterWorkerUrl();
    if (workerUrl) {
      return runExporterWorker({ kind: 'work_docx', work }, workerUrl, options?.signal);
    }
  }

  return buildWorkDocxBufferDirect(work);
}

export async function writeSubmissionSnapshots(
  exportsDir: string,
  submissionId: string,
  work: ExportWorkInput,
): Promise<SnapshotExportResult> {
  if (!submissionId.trim()) throw new Error('交稿记录编号不能为空');
  const root = resolve(exportsDir);
  const archive = join(root, createHash('sha256').update(submissionId).digest('hex'));
  const result: SnapshotExportResult = {
    txtFilePath: join(archive, 'manuscript.txt'),
    docxFilePath: join(archive, 'manuscript.docx'),
    wordCount: 0,
    chapterCount: 0,
  };
  for (const volume of work.volumes) {
    result.chapterCount += volume.chapters.length;
    for (const chapter of volume.chapters) result.wordCount += countNovelWords(chapter.contentText);
  }
  const txt = buildWorkTxt(work);
  const docx = await buildWorkDocxBuffer(work, { totalWords: result.wordCount });
  await mkdir(root, { recursive: true });
  const staging = await mkdtemp(join(root, '.pending-'));
  try {
    await writeFile(join(staging, 'manuscript.txt'), txt, { encoding: 'utf8', mode: 0o444 });
    await writeFile(join(staging, 'manuscript.docx'), docx, { mode: 0o444 });
    // 在同一文件系统内一次发布整对快照；已有非空交稿目录无法被重命名覆盖。
    await rename(staging, archive);
  } catch (cause) {
    await rm(staging, { recursive: true, force: true });
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOTEMPTY') throw new Error('此交稿记录的快照已固化', { cause });
    throw cause;
  }
  return result;
}
