import { isUtf8 } from 'node:buffer';
import { win32 as path } from 'node:path';
import { createInflateRaw, inflateRawSync } from 'node:zlib';
import iconv from 'iconv-lite';
import mammoth from 'mammoth';
import { extractText as extractPdfTextRaw } from 'unpdf';
import WordExtractor from 'word-extractor';
import * as XLSX from 'xlsx';

export const MAX_ZIP_UNCOMPRESSED_BYTES = 80 * 1024 * 1024;
export const MAX_ZIP_SINGLE_ENTRY_BYTES = 40 * 1024 * 1024;
const MAX_ATTACHMENT_EXTRACTED_CHARS = 300_000;
const MAX_SPREADSHEET_SHEETS = 30;
const MAX_SPREADSHEET_ROWS_PER_SHEET = 5_000;
const MAX_SPREADSHEET_COLS = 64;

export const SUPPORTED_ATTACHMENT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.docx',
  '.doc',
  '.wps',
  '.pdf',
  '.xlsx',
  '.xls',
  '.xlsm',
  '.et',
  '.ods',
  '.csv',
  '.tsv',
  '.pptx',
  '.dps',
  '.rtf',
  '.html',
  '.htm',
  '.json',
  '.xml',
]);

export const SUPPORTED_IMPORT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.docx',
  '.doc',
  '.wps',
  '.pdf',
  '.rtf',
]);

export interface ParsedAttachmentResult {
  text: string;
  formatLabel: string;
}

export function isZipBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)
  );
}

export function isOle2Buffer(buf: Buffer): boolean {
  return (
    buf.length >= 8 &&
    buf[0] === 0xd0 &&
    buf[1] === 0xcf &&
    buf[2] === 0x11 &&
    buf[3] === 0xe0 &&
    buf[4] === 0xa1 &&
    buf[5] === 0xb1 &&
    buf[6] === 0x1a &&
    buf[7] === 0xe1
  );
}

export function isRtfBuffer(buf: Buffer): boolean {
  const head = buf.subarray(0, 16).toString('ascii').trimStart();
  return head.startsWith('{\\rtf');
}

export function isPdfBuffer(buf: Buffer): boolean {
  const head = buf.subarray(0, 1024).toString('ascii');
  return head.includes('%PDF-');
}

export function decodeTextBuffer(buffer: Buffer): { text: string; encoding: string } {
  // 支持 UTF-16 LE / BE BOM（Windows 记事本、WPS / Excel Unicode 文本常用）
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    const text = iconv.decode(buffer.subarray(2), 'utf16-le');
    if (/[\u0000-\u0008\u000e-\u001f\u007f]/u.test(text)) {
      throw new Error('文件包含无效的文本控制字符，请检查文件格式和编码');
    }
    return { text, encoding: 'UTF-16LE' };
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const text = iconv.decode(buffer.subarray(2), 'utf16-be');
    if (/[\u0000-\u0008\u000e-\u001f\u007f]/u.test(text)) {
      throw new Error('文件包含无效的文本控制字符，请检查文件格式和编码');
    }
    return { text, encoding: 'UTF-16BE' };
  }

  let encoding = 'UTF-8';
  let text: string;
  if (isUtf8(buffer)) {
    text = iconv.decode(buffer, encoding);
  } else {
    // GBK 是 GB18030 的子集，四字节字符无法按 GBK 解出。
    encoding = 'GBK';
    text = iconv.decode(buffer, encoding);
    if (text.includes('\uFFFD')) {
      encoding = 'GB18030';
      try {
        text = new TextDecoder(encoding, { fatal: true }).decode(buffer);
      } catch {
        throw new Error('无法识别文本编码，请另存为 UTF-8、GBK 或 GB18030 编码后再导入');
      }
    }
  }
  if (/[\u0000-\u0008\u000e-\u001f\u007f]/u.test(text)) {
    throw new Error('文件包含无效的文本控制字符，请检查文件格式和编码');
  }
  return { text, encoding };
}

interface ZipEntryRef {
  name: string;
  method: number;
  dataStart: number;
  dataEnd: number;
}

interface ParsedZipHeader {
  entries: Array<ZipEntryRef & { compressedSize: number; uncompressedSize: number }>;
  corruptMsg: string;
  tooLargeMsg: string;
}

function parseZipCentralDirectory(buffer: Buffer, docLabel: string): ParsedZipHeader {
  const corruptMsg = `无法读取 ${docLabel}，请确认文件完整且未加密`;
  const tooLargeMsg = `${docLabel}解压后体积过大，请拆分或另存为 TXT 后再上传`;

  if (buffer.length < 22) {
    throw new Error(corruptMsg);
  }
  const minOffset = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error(corruptMsg);
  }
  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (entryCount === 0 || cdOffset + cdSize > eocdOffset) {
    throw new Error(corruptMsg);
  }
  if (entryCount > 20000) {
    throw new Error(`${docLabel}内部条目过多，无法安全解析，请拆分或另存为 TXT 后再上传`);
  }

  const cdEnd = cdOffset + cdSize;
  const entries: Array<ZipEntryRef & { compressedSize: number; uncompressedSize: number }> = [];
  let pos = cdOffset;
  let declaredTotal = 0;
  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdEnd || buffer.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(corruptMsg);
    }
    const flags = buffer.readUInt16LE(pos + 8);
    const method = buffer.readUInt16LE(pos + 10);
    // 严格拒绝未知或不受支持的压缩算法，防止未校验压缩条目绕过解压体积预算交由下游解析器展开
    if (method !== 0 && method !== 8) {
      throw new Error(corruptMsg);
    }
    const compressedSize = buffer.readUInt32LE(pos + 20);
    const uncompressedSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localHeaderOffset = buffer.readUInt32LE(pos + 42);
    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > cdEnd) {
      throw new Error(corruptMsg);
    }
    const entryName = buffer.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');

    declaredTotal += uncompressedSize;
    if (
      uncompressedSize > MAX_ZIP_SINGLE_ENTRY_BYTES ||
      declaredTotal > MAX_ZIP_UNCOMPRESSED_BYTES
    ) {
      throw new Error(tooLargeMsg);
    }

    if (
      localHeaderOffset + 30 > cdOffset ||
      buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50
    ) {
      throw new Error(corruptMsg);
    }
    const localFlags = buffer.readUInt16LE(localHeaderOffset + 6);
    const localMethod = buffer.readUInt16LE(localHeaderOffset + 8);
    const localCompressedSize = buffer.readUInt32LE(localHeaderOffset + 18);
    const localUncompressedSize = buffer.readUInt32LE(localHeaderOffset + 22);
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const hasDataDescriptor = Boolean((flags & 0x08) || (localFlags & 0x08));
    if (localMethod !== method) {
      throw new Error(corruptMsg);
    }
    if (
      !hasDataDescriptor &&
      (localCompressedSize !== compressedSize || localUncompressedSize !== uncompressedSize)
    ) {
      throw new Error(corruptMsg);
    }

    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new Error(corruptMsg);
    }

    entries.push({
      name: entryName,
      method,
      dataStart,
      dataEnd,
      compressedSize,
      uncompressedSize,
    });
    pos = nextPos;
  }

  if (pos !== cdEnd) {
    throw new Error(corruptMsg);
  }

  return { entries, corruptMsg, tooLargeMsg };
}

/** 异步流式试解压单条 deflate 条目并逐块累加真实字节数，超限立刻销毁流拒绝，绝不分配大块连续内存 */
function measureDeflatedEntryAsync(
  slice: Buffer,
  maxAllowedBytes: number,
  tooLargeMsg: string,
  corruptMsg: string,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const inflate = createInflateRaw({ chunkSize: 64 * 1024 });
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      inflate.destroy();
      reject(err);
    };

    inflate.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxAllowedBytes) {
        fail(new Error(tooLargeMsg));
      }
    });

    inflate.on('error', (err) => {
      fail(new Error(corruptMsg, { cause: err }));
    });

    inflate.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(total);
    });

    inflate.end(slice);
  });
}

/**
 * 异步流式校验 ZIP 容器结构与解压预算（基于 zlib.createInflateRaw，不阻塞事件循环）：
 * 严格保持单条目上限 40 MiB、累计上限 80 MiB（声明与实际膨胀字节双受限）。
 */
export async function assertSafeZipBudgetAsync(
  buffer: Buffer,
  docLabel = '.docx 文档',
): Promise<ZipEntryRef[]> {
  const { entries, corruptMsg, tooLargeMsg } = parseZipCentralDirectory(buffer, docLabel);
  let actualTotal = 0;

  for (const entry of entries) {
    const remainingBudget = Math.min(
      MAX_ZIP_SINGLE_ENTRY_BYTES,
      MAX_ZIP_UNCOMPRESSED_BYTES - actualTotal,
    );
    if (entry.method === 0) {
      if (entry.compressedSize > remainingBudget) {
        throw new Error(tooLargeMsg);
      }
      actualTotal += entry.compressedSize;
    } else if (entry.method === 8) {
      const inflatedBytes = await measureDeflatedEntryAsync(
        buffer.subarray(entry.dataStart, entry.dataEnd),
        remainingBudget,
        tooLargeMsg,
        corruptMsg,
      );
      actualTotal += inflatedBytes;
    }
  }

  return entries.map(({ name, method, dataStart, dataEnd }) => ({
    name,
    method,
    dataStart,
    dataEnd,
  }));
}

/**
 * 同步校验 ZIP 容器结构并按硬预算试解压所有压缩条目（保留供同步调用方兼容，严格执行单条 40 MiB / 累计 80 MiB 上限）。
 */
export function assertSafeZipBudget(buffer: Buffer, docLabel = '.docx 文档'): ZipEntryRef[] {
  const { entries, corruptMsg, tooLargeMsg } = parseZipCentralDirectory(buffer, docLabel);
  let actualTotal = 0;

  for (const entry of entries) {
    const remainingBudget = Math.min(
      MAX_ZIP_SINGLE_ENTRY_BYTES,
      MAX_ZIP_UNCOMPRESSED_BYTES - actualTotal,
    );
    if (entry.method === 0) {
      if (entry.compressedSize > remainingBudget) {
        throw new Error(tooLargeMsg);
      }
      actualTotal += entry.compressedSize;
    } else if (entry.method === 8) {
      try {
        const inflated = inflateRawSync(buffer.subarray(entry.dataStart, entry.dataEnd), {
          maxOutputLength: remainingBudget,
        });
        actualTotal += inflated.length;
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          throw new Error(tooLargeMsg);
        }
        throw new Error(corruptMsg, { cause: err });
      }
    }
  }

  return entries.map(({ name, method, dataStart, dataEnd }) => ({
    name,
    method,
    dataStart,
    dataEnd,
  }));
}

function readZipEntryBufferAsync(buffer: Buffer, entry: ZipEntryRef): Promise<Buffer> {
  const slice = buffer.subarray(entry.dataStart, entry.dataEnd);
  if (entry.method === 0) return Promise.resolve(slice);
  if (entry.method === 8) {
    return new Promise<Buffer>((resolve, reject) => {
      const inflate = createInflateRaw({ chunkSize: 64 * 1024 });
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        inflate.destroy();
        reject(err);
      };

      inflate.on('data', (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > MAX_ZIP_SINGLE_ENTRY_BYTES) {
          fail(new Error('压缩条目解压后体积过大'));
          return;
        }
        chunks.push(chunk);
      });
      inflate.on('error', (err) => fail(err instanceof Error ? err : new Error('解压失败')));
      inflate.on('end', () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks, total));
      });
      inflate.end(slice);
    });
  }
  return Promise.resolve(Buffer.alloc(0));
}

function safeXmlCodePoint(code: number): string {
  if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return '';
  if (code >= 0xd800 && code <= 0xdfff) return '';
  return String.fromCodePoint(code);
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_m, n) => safeXmlCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => safeXmlCodePoint(Number.parseInt(h, 16)));
}

/** 轻量 RTF 文本提取器（完整支持中文 CP936/GBK 字节转义 \'xx 与 Unicode \uN） */
export function extractRtfText(buffer: Buffer): string {
  if (!isRtfBuffer(buffer)) {
    throw new Error('无法读取 RTF 文档，请确认文件完整且为有效的 .rtf 格式');
  }
  const raw = buffer.toString('latin1');
  const skipDestinations = new Set([
    'fonttbl',
    'colortbl',
    'stylesheet',
    'info',
    'pict',
    'object',
    'header',
    'footer',
    'headerl',
    'headerr',
    'footerl',
    'footerr',
    'listtable',
    'listoverridetable',
    'revtbl',
    'rsidtbl',
    'themedata',
    'colorschememapping',
    'datastore',
    'xmlnstbl',
  ]);

  let ucStack = [1];
  let skipDepth = 0;
  let depth = 0;
  const out: string[] = [];
  let hexBytes: number[] = [];

  const flushHex = () => {
    if (hexBytes.length === 0) return;
    out.push(iconv.decode(Buffer.from(hexBytes), 'gb18030'));
    hexBytes = [];
  };

  // 使用粘连正则 /y 原地匹配控制字，消除 raw.slice(i) 带来的 O(N^2) 拷贝开销
  const ctrlWordRe = /\\([a-zA-Z]+)(-?\d+)?[ ]?/y;

  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === '{') {
      flushHex();
      depth += 1;
      ucStack.push(ucStack[ucStack.length - 1] ?? 1);
      if (skipDepth > 0) {
        skipDepth += 1;
      } else if (raw.charCodeAt(i + 1) === 0x5c && raw.charCodeAt(i + 2) === 0x2a) {
        skipDepth = 1;
      }
      i += 1;
      continue;
    }
    if (ch === '}') {
      flushHex();
      depth = Math.max(0, depth - 1);
      if (ucStack.length > 1) ucStack.pop();
      if (skipDepth > 0) skipDepth -= 1;
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '\\') {
      const next = raw[i + 1];
      if (!next) break;
      if (next === "'" && i + 3 < raw.length) {
        const byteVal = Number.parseInt(raw.slice(i + 2, i + 4), 16);
        if (skipDepth === 0 && Number.isFinite(byteVal)) {
          hexBytes.push(byteVal);
        }
        i += 4;
        continue;
      }
      flushHex();
      if (next === '\\' || next === '{' || next === '}') {
        if (skipDepth === 0) out.push(next);
        i += 2;
        continue;
      }
      if (next === '~') {
        if (skipDepth === 0) out.push(' ');
        i += 2;
        continue;
      }
      if (next === '\n' || next === '\r') {
        if (skipDepth === 0) out.push('\n');
        i += 2;
        continue;
      }
      if (next === '*') {
        if (skipDepth === 0) skipDepth = 1;
        i += 2;
        continue;
      }

      // 控制字 \word[-digits][space]（/y 原地匹配 O(1) 步进）
      ctrlWordRe.lastIndex = i;
      const m = ctrlWordRe.exec(raw);
      if (m) {
        const word = m[1]!;
        const num = m[2] !== undefined ? Number(m[2]) : undefined;
        i += m[0].length;

        if (skipDestinations.has(word)) {
          if (skipDepth === 0) skipDepth = 1;
          continue;
        }
        if (skipDepth > 0) continue;

        if (word === 'uc' && num !== undefined && num >= 0) {
          ucStack[ucStack.length - 1] = num;
        } else if (word === 'u' && num !== undefined) {
          const code = num < 0 ? num + 65536 : num;
          if (code > 0 && code <= 0x10ffff) {
            out.push(String.fromCodePoint(code));
          }
          // 跳过紧随 \uN 的替换字符
          let skipChars = ucStack[ucStack.length - 1] ?? 1;
          while (skipChars > 0 && i < raw.length) {
            if (raw[i] === '\\' && raw[i + 1] === "'") {
              i += 4;
            } else {
              i += 1;
            }
            skipChars -= 1;
          }
        } else if (word === 'par' || word === 'line') {
          out.push('\n');
        } else if (word === 'tab') {
          out.push('\t');
        }
        continue;
      }
      i += 2;
      continue;
    }

    flushHex();
    if (skipDepth === 0) out.push(ch);
    i += 1;
  }

  flushHex();
  return out
    .join('')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function extractDocxRawText(buffer: Buffer, label = '.docx 文档'): Promise<string> {
  await assertSafeZipBudgetAsync(buffer, label);
  try {
    const res = await mammoth.extractRawText({ buffer });
    return res.value.replace(/\r\n?/g, '\n').trim();
  } catch (err) {
    throw new Error(`无法读取 ${label}，请确认文件完整且未加密`, { cause: err });
  }
}

/** 统一解析 Word(.doc) 与 WPS 文字(.wps)，自动识别 OOXML / OLE2 / RTF / 纯文本 */
export async function extractWordOrWpsText(buffer: Buffer, ext: string): Promise<string> {
  const label = ext === '.wps' ? 'WPS 文档（.wps）' : 'Word 文档（.doc）';

  if (isZipBuffer(buffer)) {
    return extractDocxRawText(buffer, label);
  }
  if (isRtfBuffer(buffer)) {
    return extractRtfText(buffer);
  }
  if (isOle2Buffer(buffer)) {
    try {
      const ExtractorCtor =
        (WordExtractor as unknown as { default?: typeof WordExtractor }).default ?? WordExtractor;
      const extractor = new ExtractorCtor();
      const doc = await extractor.extract(buffer);
      const parts = [doc.getBody(), doc.getFootnotes(), doc.getEndnotes()]
        .map((s) => (s || '').trim())
        .filter(Boolean);
      const text = parts.join('\n\n').replace(/\r\n?/g, '\n').trim();
      if (text) return text;
    } catch {
      // 继续尝试兜底或给出明确引导
    }
    throw new Error(
      `无法直接解析该加密或老版本 ${label}，请在 WPS 或 Word 中另存为 .docx 后再上传`,
    );
  }

  // 少数软件生成的 .doc/.wps 实际是纯文本或 HTML
  try {
    const { text } = decodeTextBuffer(buffer);
    if (text.trim()) {
      return /<html[\s>]|<body[\s>]/i.test(text) ? stripHtmlToText(text) : text.trim();
    }
  } catch {
    // 忽略纯文本试解失败
  }

  throw new Error(`无法读取 ${label}，请确认文件完整未损坏，或在 WPS 中另存为 .docx 后重试`);
}

function escapeMdCell(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return val.toISOString().slice(0, 10);
  }
  return String(val)
    .replace(/\r\n?|\n/g, ' ')
    .replace(/\|/g, '｜')
    .trim();
}

function rowsToMarkdownTable(rows: unknown[][], maxCharsRemaining: number): { text: string; truncated: boolean } {
  const nonEmptyRows = rows
    .slice(0, MAX_SPREADSHEET_ROWS_PER_SHEET)
    .map((r) => (Array.isArray(r) ? r.map(escapeMdCell) : []))
    .filter((r) => r.some((cell) => cell.length > 0));

  if (nonEmptyRows.length === 0) return { text: '', truncated: false };

  const colCount = Math.min(
    60,
    nonEmptyRows.reduce((max, r) => Math.max(max, r.length), 0),
  );
  if (colCount === 0) return { text: '', truncated: false };

  const normalizeRow = (r: string[]) => {
    const padded = Array.from({ length: colCount }, (_, i) => r[i] ?? '');
    return `| ${padded.join(' | ')} |`;
  };

  const lines: string[] = [];
  let charCount = 0;
  let truncated = rows.length > MAX_SPREADSHEET_ROWS_PER_SHEET;

  const headerLine = normalizeRow(nonEmptyRows[0]!);
  const sepLine = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
  lines.push(headerLine, sepLine);
  charCount += headerLine.length + sepLine.length + 2;

  for (let i = 1; i < nonEmptyRows.length; i++) {
    const line = normalizeRow(nonEmptyRows[i]!);
    if (charCount + line.length + 1 > maxCharsRemaining) {
      truncated = true;
      break;
    }
    lines.push(line);
    charCount += line.length + 1;
  }

  return { text: lines.join('\n'), truncated };
}

function parseDelimitedText(raw: string, delimiter: ',' | '\t'): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && raw[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      if (rows.length >= MAX_SPREADSHEET_ROWS_PER_SHEET) break;
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** 解析 Excel / WPS 表格（.xlsx / .xls / .xlsm / .et / .ods）为清晰的 Markdown 表格 */
export async function extractSpreadsheetText(buffer: Buffer, ext: string): Promise<string> {
  const label = ext === '.et' ? 'WPS 表格（.et）' : `表格文件（${ext}）`;
  if (ext === '.xlsx' || ext === '.xlsm' || ext === '.ods') {
    if (!isZipBuffer(buffer)) {
      if (isOle2Buffer(buffer)) {
        throw new Error(`该 ${label} 可能已加密保护，请取消密码或在 WPS/Excel 中另存为未加密的 .xlsx 后重试`);
      }
      throw new Error(`无法读取 ${label}，请确认文件格式正确且未损坏`);
    }
    await assertSafeZipBudgetAsync(buffer, label);
  } else if (isZipBuffer(buffer)) {
    await assertSafeZipBudgetAsync(buffer, label);
  }

  let workbook: XLSX.WorkBook;
  try {
    // 限制解析行数，防止稀疏大表在主线程构造百万级空单元格导致 OOM
    workbook = XLSX.read(buffer, {
      type: 'buffer',
      cellDates: true,
      sheetRows: MAX_SPREADSHEET_ROWS_PER_SHEET + 2,
    });
  } catch (err) {
    throw new Error(`无法读取 ${label}，请确认文件完整未加密，或在 WPS/Excel 中另存为 .xlsx 后重试`, {
      cause: err,
    });
  }

  const sheetNames = workbook.SheetNames.slice(0, MAX_SPREADSHEET_SHEETS);
  const blocks: string[] = [];
  let remaining = MAX_ATTACHMENT_EXTRACTED_CHARS;

  for (const name of sheetNames) {
    const sheet = workbook.Sheets[name];
    if (!sheet) continue;
    // 钳制稀疏工作表 !ref 行列范围，避免远端孤立单元格在 sheet_to_json 阶段放大内存
    if (typeof sheet['!ref'] === 'string') {
      try {
        const range = XLSX.utils.decode_range(sheet['!ref']);
        const maxRowIdx = Math.min(range.e.r, range.s.r + MAX_SPREADSHEET_ROWS_PER_SHEET);
        const maxColIdx = Math.min(range.e.c, range.s.c + MAX_SPREADSHEET_COLS - 1);
        if (maxRowIdx < range.e.r || maxColIdx < range.e.c) {
          sheet['!ref'] = XLSX.utils.encode_range({
            s: range.s,
            e: { r: maxRowIdx, c: maxColIdx },
          });
        }
      } catch {
        // 保持原范围由 sheet_to_json 兜底
      }
    }
    const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
      header: 1,
      defval: '',
      blankrows: false,
    });
    const { text, truncated } = rowsToMarkdownTable(rows, remaining);
    if (!text) continue;

    const header = sheetNames.length > 1 ? `### 工作表：${name}\n` : '';
    const suffix = truncated ? '\n（表格行数较多，已自动截取前段核心内容供参考）' : '';
    const block = `${header}${text}${suffix}`;
    blocks.push(block);
    remaining -= block.length;
    if (remaining <= 200) break;
  }

  if (blocks.length === 0) {
    throw new Error(`${label}中没有可读取的单元格内容`);
  }
  return blocks.join('\n\n');
}

export function extractCsvOrTsvText(buffer: Buffer, ext: '.csv' | '.tsv'): string {
  const { text } = decodeTextBuffer(buffer);
  const rows = parseDelimitedText(text, ext === '.tsv' ? '\t' : ',');
  const { text: md, truncated } = rowsToMarkdownTable(rows, MAX_ATTACHMENT_EXTRACTED_CHARS);
  if (!md) throw new Error('表格文件内容为空');
  return truncated ? `${md}\n（表格内容较长，已自动截取前段供参考）` : md;
}

/** 解析 PDF 文档文本 */
export async function extractPdfText(buffer: Buffer): Promise<string> {
  if (!isPdfBuffer(buffer)) {
    throw new Error('文件不是有效的 PDF 文档，请检查后重试');
  }
  try {
    const { text } = await extractPdfTextRaw(new Uint8Array(buffer), { mergePages: true });
    const cleaned = (text || '')
      .replace(/\r\n?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (!cleaned) {
      throw new Error(
        '未能从该 PDF 提取到文字（可能是纯图片扫描版 PDF），请先识别为可复制文字后再上传',
      );
    }
    return cleaned;
  } catch (err) {
    if (err instanceof Error && /未能从该 PDF/.test(err.message)) throw err;
    throw new Error('无法读取该 PDF 文档，请确认未加密且文件完整', { cause: err });
  }
}

/** 解析 PPTX / WPS 演示（.dps OOXML）每页幻灯片文字 */
export async function extractPresentationText(buffer: Buffer, ext: string): Promise<string> {
  const label = ext === '.dps' ? 'WPS 演示（.dps）' : 'PPT 演示文稿（.pptx）';
  if (!isZipBuffer(buffer)) {
    throw new Error(`暂不支持老版二进制 ${label}，请在 WPS 演示或 PowerPoint 中另存为 .pptx 后上传`);
  }
  const entries = await assertSafeZipBudgetAsync(buffer, label);
  const slideEntries = entries
    .map((entry) => {
      const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(entry.name);
      return m ? { entry, num: Number(m[1]) } : null;
    })
    .filter((x): x is { entry: ZipEntryRef; num: number } => Boolean(x))
    .sort((a, b) => a.num - b.num);

  if (slideEntries.length === 0) {
    throw new Error(`未在 ${label} 中识别到幻灯片内容`);
  }

  const pages: string[] = [];
  for (const { entry, num } of slideEntries) {
    const xml = (await readZipEntryBufferAsync(buffer, entry)).toString('utf8');
    const paragraphs: string[] = [];
    const pMatches = xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g);
    for (const pm of pMatches) {
      const pBody = pm[1] ?? '';
      const tMatches = pBody.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g);
      const line = Array.from(tMatches, (tm) => decodeXmlEntities(tm[1] ?? '')).join('').trim();
      if (line) paragraphs.push(line);
    }
    if (paragraphs.length > 0) {
      pages.push(`【第 ${num} 页】\n${paragraphs.join('\n')}`);
    }
  }

  if (pages.length === 0) {
    throw new Error(`${label}中没有可提取的文字内容`);
  }
  return pages.join('\n\n');
}

function stripHtmlToText(html: string): string {
  const withoutScripts = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<\/(?:td|th)\b[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, '');
  return decodeXmlEntities(withoutScripts)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 统一解析小豹对话上传的各类常用参考文档与表格 */
export async function parseChatAttachment(
  fileName: string,
  buffer: Buffer,
): Promise<ParsedAttachmentResult> {
  const ext = path.extname(fileName).toLowerCase();
  if (!SUPPORTED_ATTACHMENT_EXTENSIONS.has(ext)) {
    throw new Error(
      '不支持该文件格式，目前支持：Word/WPS（.docx/.doc/.wps）、Excel/WPS 表格（.xlsx/.xls/.et/.csv/.tsv）、PDF、PPT（.pptx）、RTF、TXT、Markdown、HTML 与 JSON',
    );
  }
  if (buffer.length === 0) {
    throw new Error('附件内容为空');
  }

  let text = '';
  let formatLabel = ext.slice(1).toUpperCase();

  if (ext === '.txt' || ext === '.md' || ext === '.markdown' || ext === '.xml') {
    const decoded = decodeTextBuffer(buffer);
    text = decoded.text;
    formatLabel = decoded.encoding;
  } else if (ext === '.json') {
    const decoded = decodeTextBuffer(buffer);
    try {
      text = JSON.stringify(JSON.parse(decoded.text), null, 2);
    } catch {
      text = decoded.text;
    }
    formatLabel = 'JSON';
  } else if (ext === '.html' || ext === '.htm') {
    const decoded = decodeTextBuffer(buffer);
    text = stripHtmlToText(decoded.text);
    formatLabel = 'HTML';
  } else if (ext === '.rtf') {
    text = extractRtfText(buffer);
    formatLabel = 'RTF';
  } else if (ext === '.docx') {
    text = await extractDocxRawText(buffer, 'Word 文档（.docx）');
    formatLabel = 'DOCX';
  } else if (ext === '.doc' || ext === '.wps') {
    text = await extractWordOrWpsText(buffer, ext);
    formatLabel = ext === '.wps' ? 'WPS' : 'DOC';
  } else if (ext === '.xlsx' || ext === '.xls' || ext === '.xlsm' || ext === '.et' || ext === '.ods') {
    text = await extractSpreadsheetText(buffer, ext);
    formatLabel = ext.slice(1).toUpperCase();
  } else if (ext === '.csv' || ext === '.tsv') {
    text = extractCsvOrTsvText(buffer, ext);
    formatLabel = ext.slice(1).toUpperCase();
  } else if (ext === '.pdf') {
    text = await extractPdfText(buffer);
    formatLabel = 'PDF';
  } else if (ext === '.pptx' || ext === '.dps') {
    text = await extractPresentationText(buffer, ext);
    formatLabel = ext.slice(1).toUpperCase();
  }

  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error('未能从该文档提取到有效文字内容');
  }

  const finalText =
    trimmed.length > MAX_ATTACHMENT_EXTRACTED_CHARS
      ? `${trimmed.slice(0, MAX_ATTACHMENT_EXTRACTED_CHARS)}\n\n（原文档较长，已自动保留前 30 万字符供小豹参考）`
      : trimmed;

  return { text: finalText, formatLabel };
}
