import { win32 as path } from 'node:path';
import { Script } from 'node:vm';
import { countNovelWords, type ImportPreviewResult, type ImportVolumePreview } from '@luobi/shared';
import mammoth from 'mammoth';
import {
  SUPPORTED_IMPORT_EXTENSIONS,
  assertSafeZipBudgetAsync,
  decodeTextBuffer,
  extractPdfText,
  extractRtfText,
  extractWordOrWpsText,
  isZipBuffer,
} from './file-parser.js';

export { decodeTextBuffer };

export interface ParseImportOptions {
  fileName: string;
  buffer: Buffer;
  /** 留空时使用内置章节规则。 */
  customChapterRegex?: string;
}

type LineKind = 'volume' | 'chapter' | 'body';
interface DocumentLine {
  text: string;
  kind?: LineKind;
}

const numeral = '[0-9０-９零〇一二两三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾佰仟]+';
const volumeHeading = new RegExp(`^(?:第\\s*${numeral}\\s*卷|卷\\s*${numeral}|Volume\\s+\\d+\\b)`, 'iu');
const numberedChapter = new RegExp(`^(?:第\\s*${numeral}\\s*[章回节]|Chapter\\s+\\d+\\b)`, 'iu');
const specialChapter = new RegExp(`^(?:序章|序言|序幕|楔子|终章|尾声|后记|番外(?:篇)?(?:\\s*${numeral})?)(?:$|[\\s：:·（(【\\[—-])`, 'u');
const emptyTextMessage = '文档为空或没有有效正文，请检查文件内容后再导入';

interface WordElement {
  type: string;
  value?: string;
  styleId?: string;
  children?: WordElement[];
}

function wordText(node: WordElement): string {
  if (node.type === 'text') return node.value ?? '';
  if (node.type === 'tab') return '\t';
  if (node.type === 'break') return '\n';
  return node.children?.map(wordText).join('') ?? '';
}

const MAX_DOCX_CHARS = 20_000_000;
const MAX_DOCX_LINES = 200_000;

async function readDocx(buffer: Buffer, label = '.docx 文档'): Promise<DocumentLine[]> {
  await assertSafeZipBudgetAsync(buffer, label);
  const lines: DocumentLine[] = [];
  let totalChars = 0;
  const kinds = new Map<string, LineKind>([
    ['LuobiVolume', 'volume'], ['LuobiChapter', 'chapter'], ['LuobiBody', 'body'],
  ]);
  function visit(node: WordElement): void {
    if (node.type === 'paragraph') {
      if (node.styleId === 'LuobiMetadata') return;
      const kind = kinds.get(node.styleId ?? '');
      for (const text of wordText(node).split(/\r\n?|\n/u)) {
        totalChars += text.length;
        if (totalChars > MAX_DOCX_CHARS || lines.length >= MAX_DOCX_LINES) {
          throw new Error('Word 文档解析文本超出系统上限，请拆分为多个文档后导入');
        }
        lines.push({ text, kind });
      }
    } else {
      node.children?.forEach(visit);
    }
  }
  try {
    await mammoth.convertToHtml({ buffer }, {
      includeEmbeddedStyleMap: false,
      externalFileAccess: false,
      transformDocument(document) {
        visit(document);
        // 已从原始段落读取文本与样式，跳过后续的图片和 HTML 渲染。
        return { ...document, children: [] };
      },
    });
  } catch (cause) {
    if (cause instanceof Error && cause.message.includes('Word 文档')) throw cause;
    throw new Error(`无法读取 ${label}，请确认文件完整且未加密`, { cause });
  }
  return lines;
}

function normalizeCandidateTitle(raw: string, markdown: boolean): string {
  const trimmed = raw.trim();
  return markdown ? trimmed.replace(/^#{1,6}\s+/u, '').replace(/\s+#+$/u, '') : trimmed;
}

const MAX_CUSTOM_CHAPTER_REGEX_LENGTH = 200;

function matchCustomChapters(candidates: string[], pattern: string): boolean[] {
  if (pattern.length > MAX_CUSTOM_CHAPTER_REGEX_LENGTH) {
    throw new Error(`自定义章节正则表达式不能超过 ${MAX_CUSTOM_CHAPTER_REGEX_LENGTH} 个字符`);
  }
  let expression: RegExp;
  try {
    expression = new RegExp(pattern, 'u');
  } catch (cause) {
    throw new Error('自定义章节正则表达式无效，请检查后重试', { cause });
  }
  // 对整份文档的自定义匹配设定总执行时限，避免回溯长期占用服务。
  const script = new Script('candidates.map(title => title.length > 0 && expression.test(title))');
  try {
    return script.runInNewContext({ candidates, expression }, { timeout: 500 }) as boolean[];
  } catch (cause) {
    throw new Error('自定义章节正则匹配超时，请简化表达式后重试', { cause });
  }
}

function classifyLines(lines: DocumentLine[], markdown: boolean, pattern?: string): void {
  const candidates = lines.map((line) => (line.kind ? '' : normalizeCandidateTitle(line.text, markdown)));
  const custom = pattern?.trim() ? matchCustomChapters(candidates, pattern) : undefined;
  for (const [i, line] of lines.entries()) {
    if (line.kind) continue;
    const title = candidates[i] ?? '';
    if (!title) continue;
    if (volumeHeading.test(title)) {
      line.kind = 'volume';
    } else if (custom ? custom[i] : numberedChapter.test(title) || specialChapter.test(title)) {
      line.kind = 'chapter';
    }
    if (line.kind) line.text = title;
  }
}

function collectVolumes(lines: DocumentLine[]): ImportVolumePreview[] {
  const volumes: ImportVolumePreview[] = [];
  const hasChapters = lines.some(line => line.kind === 'chapter');
  let volume: ImportVolumePreview | undefined;
  let chapterTitle: string | undefined;
  let body: DocumentLine[] = [];

  function finishChapter(): void {
    // 纯文本的首尾空行用于分隔标题；带正文样式的 Word 空段落属于原稿。
    const isSeparator = (line: DocumentLine) => line.kind !== 'body' && !line.text.trim();
    let start = 0;
    let end = body.length;
    while (start < end && isSeparator(body[start]!)) start++;
    while (end > start && isSeparator(body[end - 1]!)) end--;
    const contentText = body.slice(start, end).map(line => line.text).join('\n');
    body = [];
    const wordCount = countNovelWords(contentText);
    if (chapterTitle === undefined && !wordCount) return;
    if (!volume) {
      volume = { title: '第一卷', wordCount: 0, chapters: [] };
      volumes.push(volume);
    }
    volume.chapters.push({
      title: chapterTitle ?? '第一章',
      contentText,
      previewText: /^.{0,160}/su.exec(contentText)![0],
      wordCount,
    });
    volume.wordCount += wordCount;
    chapterTitle = undefined;
  }

  for (const line of lines) {
    if (line.kind === 'volume') {
      if (!hasChapters) continue;
      finishChapter();
      volume = { title: line.text, wordCount: 0, chapters: [] };
      volumes.push(volume);
    } else if (line.kind === 'chapter') {
      finishChapter();
      chapterTitle = line.text;
    } else {
      body.push(line);
    }
  }
  finishChapter();
  return volumes;
}

function splitExtractedTextLines(rawText: string): DocumentLine[] {
  if (rawText.length > MAX_DOCX_CHARS) {
    throw new Error('文档解析文本超出系统上限，请拆分为多个文档后导入');
  }
  const split = rawText.split(/\r\n?|\n/u);
  if (split.length > MAX_DOCX_LINES) {
    throw new Error('文档解析行数超出系统上限，请拆分为多个文档后导入');
  }
  return split.map((text) => ({ text }));
}

export async function parseImportDocument(options: ParseImportOptions): Promise<ImportPreviewResult> {
  const { fileName, buffer, customChapterRegex } = options;
  const { name, ext } = path.parse(fileName);
  const extension = ext.toLowerCase();
  if (!SUPPORTED_IMPORT_EXTENSIONS.has(extension)) {
    throw new Error(
      '不支持此文件格式，作品导入支持 TXT、Markdown、Word（.docx/.doc）、WPS（.wps）、PDF 与 RTF 文档；表格或演示文稿请在右侧小豹对话中上传',
    );
  }
  if (!buffer.length) throw new Error(emptyTextMessage);

  let detectedEncoding = 'DOCX';
  let lines: DocumentLine[];
  if (extension === '.docx') {
    lines = await readDocx(buffer, '.docx 文档');
  } else if (extension === '.wps' && isZipBuffer(buffer)) {
    detectedEncoding = 'WPS';
    lines = await readDocx(buffer, 'WPS 文档（.wps）');
  } else if (extension === '.doc' || extension === '.wps') {
    detectedEncoding = extension === '.wps' ? 'WPS' : 'DOC';
    const extracted = await extractWordOrWpsText(buffer, extension);
    lines = splitExtractedTextLines(extracted);
  } else if (extension === '.pdf') {
    detectedEncoding = 'PDF';
    const extracted = await extractPdfText(buffer);
    lines = splitExtractedTextLines(extracted);
  } else if (extension === '.rtf') {
    detectedEncoding = 'RTF';
    const extracted = extractRtfText(buffer);
    lines = splitExtractedTextLines(extracted);
  } else {
    const decoded = decodeTextBuffer(buffer);
    detectedEncoding = decoded.encoding;
    lines = splitExtractedTextLines(decoded.text);
  }
  classifyLines(lines, extension === '.md' || extension === '.markdown', customChapterRegex);
  const volumes = collectVolumes(lines);
  const totalWords = volumes.reduce((sum, volume) => sum + volume.wordCount, 0);
  if (!totalWords) throw new Error(emptyTextMessage);
  const totalChapters = volumes.reduce((sum, volume) => sum + volume.chapters.length, 0);
  return { fileName, detectedEncoding, suggestedTitle: name, totalWords, totalChapters, volumes };
}
