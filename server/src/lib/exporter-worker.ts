import { parentPort, workerData } from 'node:worker_threads';
import { AlignmentType, Document, Packer, Paragraph, TextRun } from 'docx';

type ZipWriterModule = typeof import('./zip-writer.js');

async function loadZipWriter(): Promise<ZipWriterModule> {
  const target = import.meta.url.endsWith('.ts') ? './zip-writer.ts' : './zip-writer.js';
  return (await import(new URL(target, import.meta.url).href)) as ZipWriterModule;
}

export interface WorkerChapterInput {
  title: string;
  contentText: string;
}

export interface WorkerVolumeInput {
  title: string;
  outlineText?: string;
  chapters: WorkerChapterInput[];
}

export interface WorkerWorkInput {
  title: string;
  authorName: string;
  synopsis?: string;
  volumes: WorkerVolumeInput[];
}

export type ExporterWorkerTask =
  | { kind: 'work_docx'; work: WorkerWorkInput }
  | { kind: 'single_chapter_docx'; chapter: WorkerChapterInput; creator?: string }
  | { kind: 'per_chapter_zip'; format: 'docx' | 'txt'; chapters: WorkerChapterInput[]; creator?: string };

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

function createStyledDocx(title: string, creator: string, children: Paragraph[]): Document {
  return new Document({
    title,
    creator,
    styles: {
      default: {
        document: {
          run: { font: '宋体', size: 24 },
          paragraph: { spacing: { line: 360, after: 120 } },
        },
      },
      paragraphStyles: [
        { id: paragraphStyles.metadata, name: '作品信息', basedOn: 'Normal' },
        {
          id: paragraphStyles.body,
          name: '小说正文',
          basedOn: 'Normal',
          paragraph: { indent: { firstLine: 480 } },
        },
        {
          id: paragraphStyles.volume,
          name: '分卷标题',
          basedOn: 'Heading1',
          run: { font: '黑体', size: 36, bold: true, color: '000000' },
          paragraph: { outlineLevel: 0, keepNext: true, spacing: { after: 360 } },
        },
        {
          id: paragraphStyles.chapter,
          name: '章节标题',
          basedOn: 'Heading2',
          run: { font: '黑体', size: 30, bold: true, color: '000000' },
          paragraph: { outlineLevel: 1, keepNext: true, spacing: { before: 360, after: 180 } },
        },
      ],
    },
    sections: [
      {
        properties: {
          page: {
            size: { width: 11906, height: 16838 },
            margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 },
          },
        },
        children,
      },
    ],
  });
}

function* workParagraphs(work: WorkerWorkInput): Generator<WorkParagraph> {
  yield { role: 'title', text: work.title };
  if (work.authorName) yield { role: 'metadata', text: `作者：${work.authorName}` };
  if (work.synopsis?.trim()) {
    for (const text of `简介：${work.synopsis}`.split(/\r\n?|\n/u)) {
      yield { role: 'metadata', text };
    }
  }
  for (const volume of work.volumes) {
    yield { role: 'volume', text: volume.title };
    if (volume.outlineText?.trim()) {
      for (const text of `卷纲：${volume.outlineText}`.split(/\r\n?|\n/u)) {
        yield { role: 'metadata', text };
      }
    }
    for (const chapter of volume.chapters) {
      yield { role: 'chapter', text: chapter.title };
      for (const text of chapter.contentText.split(/\r\n?|\n/u)) {
        yield { role: 'body', text };
      }
    }
  }
}

async function packDocxInWorker(work: WorkerWorkInput): Promise<Buffer> {
  const children: Paragraph[] = [];
  for (const { role, text } of workParagraphs(work)) {
    if (role === 'title') {
      children.push(
        new Paragraph({
          style: paragraphStyles.metadata,
          alignment: AlignmentType.CENTER,
          spacing: { before: 1800, after: 480 },
          children: [new TextRun({ text, bold: true, size: 48 })],
        }),
      );
    } else {
      children.push(
        new Paragraph({
          style: paragraphStyles[role],
          pageBreakBefore: role === 'volume',
          text,
        }),
      );
    }
  }
  return Packer.toBuffer(createStyledDocx(work.title, work.authorName, children));
}

function buildSingleChapterTxtInWorker(chapter: WorkerChapterInput): string {
  const paragraphs = [chapter.title];
  for (const text of chapter.contentText.split(/\r\n?|\n/u)) {
    if (text.trim()) paragraphs.push(text);
  }
  return paragraphs.join('\n\n') + '\n';
}

async function packSingleChapterDocxInWorker(
  chapter: WorkerChapterInput,
  creator = '',
): Promise<Buffer> {
  const children: Paragraph[] = [
    new Paragraph({ style: paragraphStyles.chapter, text: chapter.title }),
  ];
  for (const text of chapter.contentText.split(/\r\n?|\n/u)) {
    if (text.trim()) children.push(new Paragraph({ style: paragraphStyles.body, text }));
  }
  return Packer.toBuffer(createStyledDocx(chapter.title, creator, children));
}

async function runWorkerTask(raw: ExporterWorkerTask | WorkerWorkInput): Promise<Buffer> {
  if ('kind' in raw) {
    if (raw.kind === 'work_docx') {
      return packDocxInWorker(raw.work);
    }
    if (raw.kind === 'single_chapter_docx') {
      return packSingleChapterDocxInWorker(raw.chapter, raw.creator);
    }
    const { buildZipBuffer } = await loadZipWriter();
    const entries: Array<{ name: string; data: Buffer | string }> = [];
    for (const [index, chapter] of raw.chapters.entries()) {
      const name = `${String(index + 1).padStart(3, '0')}-${chapter.title}.${raw.format}`;
      const data =
        raw.format === 'txt'
          ? buildSingleChapterTxtInWorker(chapter)
          : await packSingleChapterDocxInWorker(chapter, raw.creator);
      entries.push({ name, data });
    }
    return buildZipBuffer(entries);
  }
  return packDocxInWorker(raw);
}

if (parentPort) {
  runWorkerTask(workerData as ExporterWorkerTask | WorkerWorkInput)
    .then((buf) => {
      // 复制出独立的 ArrayBuffer 进行零拷贝转移，避免共享 Node Buffer 池被整池转移
      const copy = new Uint8Array(buf.byteLength);
      copy.set(buf);
      parentPort!.postMessage({ ok: true, bytes: copy }, [copy.buffer]);
    })
    .catch((err) => {
      parentPort!.postMessage({
        ok: false,
        error: err instanceof Error ? err.message : '后台生成导出文件失败',
      });
    });
}
