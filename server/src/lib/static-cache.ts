import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);

export type ContentEncodingName = 'br' | 'gzip' | 'identity';

export const STATIC_MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
};

const COMPRESSIBLE_EXTENSIONS = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.svg',
  '.json',
  '.txt',
  '.xml',
]);

const COMPRESSIBLE_MIME_PREFIXES = [
  'application/json',
  'application/problem+json',
  'application/javascript',
  'application/xml',
  'image/svg+xml',
  'text/plain',
  'text/html',
  'text/css',
  'text/csv',
  'text/xml',
  'text/javascript',
];

export const DEFAULT_STATIC_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_DIST_CACHE_MAX_BYTES = 32 * 1024 * 1024;
export const DEFAULT_LEGACY_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const DEFAULT_PRECOMPRESS_CONCURRENCY = 4;

/**
 * 判断 MIME 类型是否属于适合文本/JSON 压缩的内容类型（显式排除 text/event-stream）。
 */
export function isCompressibleContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!mediaType || mediaType === 'text/event-stream') return false;
  return COMPRESSIBLE_MIME_PREFIXES.includes(mediaType);
}

/**
 * 基于实际输出字节流计算 RFC 9110 强 ETag（双引号包裹的 SHA-256 摘要）。
 */
export function makeStrongEtag(bytes: Uint8Array): string {
  const digest = crypto.createHash('sha256').update(bytes).digest('base64url').slice(0, 27);
  return `"${digest}"`;
}

/**
 * 合并 Vary 响应头，去重保留既有字段；若已有 * 则保持 *。
 */
export function mergeVaryHeader(existing: string | null | undefined, token: string): string {
  if (!existing || !existing.trim()) return token;
  const parts = existing
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.includes('*')) return '*';
  const lowerToken = token.toLowerCase();
  if (parts.some((p) => p.toLowerCase() === lowerToken)) {
    return parts.join(', ');
  }
  parts.push(token);
  return parts.join(', ');
}

function parseAcceptEncodingWeights(header: string | null | undefined): {
  explicit: Map<string, number>;
  wildcard?: number;
} {
  const explicit = new Map<string, number>();
  let wildcard: number | undefined;
  if (!header || !header.trim()) {
    return { explicit };
  }

  for (const rawPart of header.split(',')) {
    const trimmed = rawPart.trim();
    if (!trimmed) continue;
    const segments = trimmed.split(';').map((s) => s.trim());
    let coding = (segments[0] || '').toLowerCase();
    if (!coding) continue;
    if (coding === 'x-gzip') coding = 'gzip';

    let q = 1;
    let invalidQ = false;
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i]!;
      const eqIdx = param.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = param.slice(0, eqIdx).trim().toLowerCase();
      if (key !== 'q') continue;
      const val = Number(param.slice(eqIdx + 1).trim());
      if (!Number.isFinite(val) || val < 0 || val > 1) {
        invalidQ = true;
      } else {
        q = val;
      }
      break;
    }
    if (invalidQ) continue;

    if (coding === '*') {
      wildcard = wildcard === undefined ? q : Math.max(wildcard, q);
    } else {
      const prev = explicit.get(coding);
      explicit.set(coding, prev === undefined ? q : Math.max(prev, q));
    }
  }

  return { explicit, wildcard };
}

/**
 * 按 RFC 9110 §12.5.3 解析 Accept-Encoding 权重并返回最佳匹配编码。
 * 返回 null 表示客户端显式以 q=0 拒绝了全部可用表示（应返回 406）。
 */
export function negotiateEncoding(
  acceptEncodingHeader: string | null | undefined,
  available: ReadonlySet<ContentEncodingName>,
): ContentEncodingName | null {
  if (!acceptEncodingHeader || !acceptEncodingHeader.trim()) {
    return available.has('identity') ? 'identity' : null;
  }

  const { explicit, wildcard } = parseAcceptEncodingWeights(acceptEncodingHeader);
  const candidates: Array<{ coding: ContentEncodingName; q: number; priority: number }> = [];

  const getWeight = (coding: ContentEncodingName): number => {
    if (explicit.has(coding)) return explicit.get(coding)!;
    if (wildcard !== undefined) return wildcard;
    // RFC 9110: identity 未被显式设为 q=0 且无 *=0 时默认可接受（最低正权重）
    return coding === 'identity' ? 0.0001 : 0;
  };

  const order: Array<{ coding: ContentEncodingName; priority: number }> = [
    { coding: 'br', priority: 3 },
    { coding: 'gzip', priority: 2 },
    { coding: 'identity', priority: 1 },
  ];

  for (const item of order) {
    if (!available.has(item.coding)) continue;
    const q = getWeight(item.coding);
    if (q > 0) {
      candidates.push({ coding: item.coding, q, priority: item.priority });
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  candidates.sort((a, b) => {
    if (b.q !== a.q) return b.q - a.q;
    return b.priority - a.priority;
  });

  return candidates[0]!.coding;
}

function stripWeakPrefix(etag: string): string {
  const trimmed = etag.trim();
  if (trimmed.startsWith('W/') || trimmed.startsWith('w/')) {
    return trimmed.slice(2).trim();
  }
  return trimmed;
}

function splitEtagList(header: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && inQuotes) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === ',' && !inQuotes) {
      const t = current.trim();
      if (t) tokens.push(t);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) tokens.push(tail);
  return tokens;
}

/**
 * RFC 9110 §13.1.2 If-None-Match 弱比较（支持 * 与多值 ETag 列表）。
 */
export function matchesIfNoneMatch(
  ifNoneMatch: string | null | undefined,
  representationEtag: string,
): boolean {
  if (!ifNoneMatch || !ifNoneMatch.trim()) return false;
  const targetOpaque = stripWeakPrefix(representationEtag);
  for (const token of splitEtagList(ifNoneMatch)) {
    if (token === '*') return true;
    if (stripWeakPrefix(token) === targetOpaque) return true;
  }
  return false;
}

const IDENTITY_ONLY_ENCODINGS: ReadonlySet<ContentEncodingName> = new Set(['identity']);

/**
 * RFC 9110 §13.1.5 If-Range 校验：
 * - 无 If-Range 时返回 true；
 * - 若为 entity-tag 形式，严格采用强比较（弱 ETag W/ 永不匹配，缺失 strongEtag 时亦不匹配）；
 * - 若为 HTTP-date 形式，按秒精度比对 lastModifiedMs。
 */
export function matchesIfRange(
  ifRangeHeader: string | null | undefined,
  strongEtag: string | null,
  lastModifiedMs: number,
): boolean {
  if (!ifRangeHeader || !ifRangeHeader.trim()) return true;
  const trimmed = ifRangeHeader.trim();
  if (trimmed.startsWith('W/') || trimmed.startsWith('w/')) {
    return false;
  }
  if (trimmed.startsWith('"')) {
    return strongEtag !== null && trimmed === strongEtag;
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    return false;
  }
  return Math.floor(parsedMs / 1000) === Math.floor(lastModifiedMs / 1000);
}

interface ByteRangeResult {
  kind: 'ok';
  start: number;
  end: number;
}
interface ByteRangeInvalid {
  kind: 'unsatisfiable';
}
interface ByteRangeIgnore {
  kind: 'ignore';
}

function parseSingleByteRange(
  rangeHeader: string,
  totalSize: number,
): ByteRangeResult | ByteRangeInvalid | ByteRangeIgnore {
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) {
    return { kind: 'ignore' };
  }
  const spec = trimmed.slice(6).trim();
  // 多区间 Range 按 RFC 9110 允许回退为 200 完整响应
  if (!spec || spec.includes(',')) {
    return { kind: 'ignore' };
  }
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) {
    return { kind: 'ignore' };
  }
  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  if (totalSize <= 0) {
    return { kind: 'unsatisfiable' };
  }

  if (startStr === '') {
    const suffixLen = Number(endStr);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) {
      return { kind: 'unsatisfiable' };
    }
    const start = Math.max(0, totalSize - suffixLen);
    return { kind: 'ok', start, end: totalSize - 1 };
  }

  const start = Number(startStr);
  if (!Number.isInteger(start) || start < 0 || start >= totalSize) {
    return { kind: 'unsatisfiable' };
  }

  if (endStr === '') {
    return { kind: 'ok', start, end: totalSize - 1 };
  }

  const end = Number(endStr);
  if (!Number.isInteger(end) || end < start) {
    return { kind: 'unsatisfiable' };
  }

  return { kind: 'ok', start, end: Math.min(end, totalSize - 1) };
}

interface EncodedVariant {
  bytes: Buffer;
  etag: string;
}

interface CachedStaticEntry {
  contentType: string;
  compressible: boolean;
  totalBytes: number;
  mtimeMs: number;
  size: number;
  ino: number;
  variants: Partial<Record<ContentEncodingName, EncodedVariant>>;
  availableEncodings: Set<ContentEncodingName>;
}

export interface StaticAssetCacheOptions {
  distRoot: string;
  legacyAssetsRoot: string;
  isProduction: boolean;
  maxFileBytes?: number;
  distMaxTotalBytes?: number;
  legacyMaxTotalBytes?: number;
  precompressConcurrency?: number;
}

export interface StaticCacheStats {
  distEntries: number;
  distTotalBytes: number;
  legacyEntries: number;
  legacyTotalBytes: number;
}

interface ResolvedSafeFile {
  realPath: string;
  ext: string;
  stat: fs.Stats;
}

function resolveSafeFile(rootDir: string, relativePath: string): ResolvedSafeFile | null {
  if (!fs.existsSync(rootDir)) return null;
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(rootDir);
  } catch {
    return null;
  }
  const candidate = path.resolve(realRoot, relativePath);
  if (!candidate.startsWith(realRoot + path.sep)) {
    return null;
  }
  let realCandidate: string;
  try {
    realCandidate = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  if (!realCandidate.startsWith(realRoot + path.sep)) {
    return null;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(realCandidate);
  } catch {
    return null;
  }
  if (!stat.isFile()) {
    return null;
  }
  const ext = path.extname(realCandidate).toLowerCase();
  if (ext === '.map') {
    return null;
  }
  return { realPath: realCandidate, ext, stat };
}

function listSafeFilesInRoot(rootDir: string): Array<{ relPath: string; resolved: ResolvedSafeFile }> {
  if (!fs.existsSync(rootDir)) return [];
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(rootDir);
  } catch {
    return [];
  }
  const results: Array<{ relPath: string; resolved: ResolvedSafeFile }> = [];
  const walk = (dir: string, relPrefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const fullPath = path.join(dir, ent.name);
      const relPath = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(fullPath, relPath);
      } else {
        if (ent.name.toLowerCase().endsWith('.map')) continue;
        const resolved = resolveSafeFile(realRoot, relPath);
        if (resolved) {
          results.push({ relPath, resolved });
        }
      }
    }
  };
  walk(realRoot, '');
  return results;
}

async function buildEntryFromDisk(resolved: ResolvedSafeFile): Promise<CachedStaticEntry> {
  const raw = await fs.promises.readFile(resolved.realPath);
  const contentType = STATIC_MIME_MAP[resolved.ext] || 'application/octet-stream';
  const compressible = COMPRESSIBLE_EXTENSIONS.has(resolved.ext) && raw.byteLength > 0;
  const variants: Partial<Record<ContentEncodingName, EncodedVariant>> = {
    identity: {
      bytes: raw,
      etag: makeStrongEtag(raw),
    },
  };
  const availableEncodings = new Set<ContentEncodingName>(['identity']);
  let totalBytes = raw.byteLength;

  if (compressible) {
    const [brBytes, gzipBytes] = await Promise.all([
      brotliCompressAsync(raw, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 6,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
        },
      }),
      gzipAsync(raw, { level: 6 }),
    ]);
    variants.br = {
      bytes: brBytes,
      etag: makeStrongEtag(brBytes),
    };
    variants.gzip = {
      bytes: gzipBytes,
      etag: makeStrongEtag(gzipBytes),
    };
    availableEncodings.add('br');
    availableEncodings.add('gzip');
    totalBytes += brBytes.byteLength + gzipBytes.byteLength;
  }

  return {
    contentType,
    compressible,
    totalBytes,
    mtimeMs: resolved.stat.mtimeMs,
    size: resolved.stat.size,
    ino: resolved.stat.ino,
    variants,
    availableEncodings,
  };
}

/**
 * RFC 9110 表示级静态资源内存缓存：
 * - 启动预载 distRoot（单文件 <= 4 MiB、总预算 <= 32 MiB、并发 <= 4）生成原始 + br + gzip 三表示；
 * - 每种表示按各自实际输出字节 SHA-256 生成强 ETag；
 * - legacyAssetsRoot 仅按需回退并维护有界 16 MiB LRU 缓存；
 * - 冷 HEAD / 304 / Range(206) 绝不写入缓存；超预算文件降级按需流式直出。
 */
export class StaticAssetCache {
  private readonly distRoot: string;
  private readonly legacyAssetsRoot: string;
  private readonly isProduction: boolean;
  private readonly maxFileBytes: number;
  private readonly distMaxTotalBytes: number;
  private readonly legacyMaxTotalBytes: number;
  private readonly precompressConcurrency: number;

  private readonly distCache = new Map<string, CachedStaticEntry>();
  private distTotalBytes = 0;
  private readonly legacyCache = new Map<string, CachedStaticEntry>();
  private legacyTotalBytes = 0;

  private readonly inflightBuilds = new Map<string, Promise<CachedStaticEntry | null>>();
  private activeCompressTasks = 0;
  private readonly compressWaiters: Array<() => void> = [];
  public readonly preloadPromise: Promise<void>;

  constructor(options: StaticAssetCacheOptions) {
    this.distRoot = path.resolve(options.distRoot);
    this.legacyAssetsRoot = path.resolve(options.legacyAssetsRoot);
    this.isProduction = options.isProduction;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_STATIC_MAX_FILE_BYTES;
    this.distMaxTotalBytes = options.distMaxTotalBytes ?? DEFAULT_DIST_CACHE_MAX_BYTES;
    this.legacyMaxTotalBytes = options.legacyMaxTotalBytes ?? DEFAULT_LEGACY_CACHE_MAX_BYTES;
    this.precompressConcurrency = Math.max(
      1,
      options.precompressConcurrency ?? DEFAULT_PRECOMPRESS_CONCURRENCY,
    );

    this.preloadPromise = this.preloadDistRoot();
  }

  /**
   * 共享有界并发预压缩信号量：启动预载与全部按需构建共用上限 precompressConcurrency（默认 4），
   * 避免冷请求爆发时并发无界读取和压缩撑爆内存与线程池。
   */
  private async runWithCompressSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeCompressTasks >= this.precompressConcurrency) {
      await new Promise<void>((resolve) => {
        this.compressWaiters.push(resolve);
      });
    }
    this.activeCompressTasks += 1;
    try {
      return await fn();
    } finally {
      this.activeCompressTasks = Math.max(0, this.activeCompressTasks - 1);
      const next = this.compressWaiters.shift();
      if (next) next();
    }
  }

  public getStats(): StaticCacheStats {
    return {
      distEntries: this.distCache.size,
      distTotalBytes: this.distTotalBytes,
      legacyEntries: this.legacyCache.size,
      legacyTotalBytes: this.legacyTotalBytes,
    };
  }

  private async preloadDistRoot(): Promise<void> {
    const files = listSafeFilesInRoot(this.distRoot);
    if (files.length === 0) return;

    let cursor = 0;
    const worker = async () => {
      while (cursor < files.length) {
        const idx = cursor++;
        const item = files[idx]!;
        if (item.resolved.stat.size > this.maxFileBytes) {
          continue;
        }
        if (this.distTotalBytes + item.resolved.stat.size > this.distMaxTotalBytes) {
          continue;
        }
        if (this.distCache.has(item.relPath)) {
          continue;
        }
        try {
          const entry = await this.runWithCompressSlot(() => buildEntryFromDisk(item.resolved));
          this.tryInsertDistEntry(item.relPath, entry);
        } catch {
          // 启动预载单文件失败不阻断应用，交由按需路径兜底
        }
      }
    };

    const workerCount = Math.min(this.precompressConcurrency, files.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  private tryInsertDistEntry(relPath: string, entry: CachedStaticEntry): boolean {
    const existing = this.distCache.get(relPath);
    if (existing) {
      this.distTotalBytes -= existing.totalBytes;
      this.distCache.delete(relPath);
    }
    if (entry.size > this.maxFileBytes || this.distTotalBytes + entry.totalBytes > this.distMaxTotalBytes) {
      return false;
    }
    this.distCache.set(relPath, entry);
    this.distTotalBytes += entry.totalBytes;
    return true;
  }

  private insertLegacyLruEntry(relPath: string, entry: CachedStaticEntry): boolean {
    if (entry.size > this.maxFileBytes || entry.totalBytes > this.legacyMaxTotalBytes) {
      return false;
    }
    const existing = this.legacyCache.get(relPath);
    if (existing) {
      this.legacyTotalBytes -= existing.totalBytes;
      this.legacyCache.delete(relPath);
    }
    while (
      this.legacyTotalBytes + entry.totalBytes > this.legacyMaxTotalBytes &&
      this.legacyCache.size > 0
    ) {
      const oldestKey = this.legacyCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.legacyCache.get(oldestKey)!;
      this.legacyCache.delete(oldestKey);
      this.legacyTotalBytes -= oldest.totalBytes;
    }
    if (this.legacyTotalBytes + entry.totalBytes > this.legacyMaxTotalBytes) {
      return false;
    }
    this.legacyCache.set(relPath, entry);
    this.legacyTotalBytes += entry.totalBytes;
    return true;
  }

  private getLegacyCached(relPath: string): CachedStaticEntry | undefined {
    const entry = this.legacyCache.get(relPath);
    if (!entry) return undefined;
    // LRU 命中移动到最新位
    this.legacyCache.delete(relPath);
    this.legacyCache.set(relPath, entry);
    return entry;
  }

  private async getOrBuildEntry(
    cacheKey: string,
    resolved: ResolvedSafeFile,
    store: 'dist' | 'legacy' | 'none',
  ): Promise<CachedStaticEntry | null> {
    if (store !== 'none') {
      const existingPromise = this.inflightBuilds.get(cacheKey);
      if (existingPromise) return existingPromise;
    }

    const work = (async () => {
      try {
        const entry = await this.runWithCompressSlot(() => buildEntryFromDisk(resolved));
        if (store === 'dist') {
          this.tryInsertDistEntry(cacheKey.slice(5), entry);
        } else if (store === 'legacy') {
          this.insertLegacyLruEntry(cacheKey.slice(7), entry);
        }
        return entry;
      } catch {
        return null;
      } finally {
        if (store !== 'none') {
          this.inflightBuilds.delete(cacheKey);
        }
      }
    })();

    if (store !== 'none') {
      this.inflightBuilds.set(cacheKey, work);
    }
    return work;
  }

  /**
   * RFC 9110 §13.2.2 统一条件与范围响应构造顺序：
   * 1. 先按 Accept-Encoding 协商表示（无匹配返 406）；
   * 2. 再用选中表示强 ETag 校验 If-None-Match（命中直接返 304，优先级高于 Range）；
   * 3. 仅 GET 请求且 If-Range 强匹配当前表示时处理 Range 返回 206 / 416，HEAD + Range 或过期 If-Range 回退 200；
   * 4. 其余返回 200 完整表示（HEAD 无体）。
   */
  private buildResponseFromEntry(
    req: Request,
    entry: CachedStaticEntry,
    cacheControl: string,
  ): Response {
    const method = req.method.toUpperCase();
    const isHead = method === 'HEAD';

    // 1. 协商可接受表示
    const selected = negotiateEncoding(req.headers.get('accept-encoding'), entry.availableEncodings);
    if (!selected) {
      return new Response('Not Acceptable', {
        status: 406,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          Vary: 'Accept-Encoding',
        },
      });
    }

    const variant = entry.variants[selected]!;
    const lastModified = new Date(entry.mtimeMs).toUTCString();
    const ifNoneMatch = req.headers.get('if-none-match');
    const baseHeaders = new Headers({
      'Cache-Control': cacheControl,
      ETag: variant.etag,
      'Last-Modified': lastModified,
      Vary: 'Accept-Encoding',
    });

    // 2. 校验 If-None-Match（优先级高于 Range / If-Range）
    if (matchesIfNoneMatch(ifNoneMatch, variant.etag)) {
      return new Response(null, { status: 304, headers: baseHeaders });
    }

    // 3. 仅 GET 才处理 Range，且要求 If-Range 强匹配所选表示（否则回退完整 200）
    const rangeHeader = req.headers.get('range');
    if (method === 'GET' && rangeHeader) {
      const ifRangeHeader = req.headers.get('if-range');
      if (matchesIfRange(ifRangeHeader, variant.etag, entry.mtimeMs)) {
        const rangeRes = parseSingleByteRange(rangeHeader, variant.bytes.byteLength);
        if (rangeRes.kind === 'unsatisfiable') {
          baseHeaders.set('Content-Range', `bytes */${variant.bytes.byteLength}`);
          baseHeaders.set('Accept-Ranges', 'bytes');
          return new Response(null, { status: 416, headers: baseHeaders });
        }
        if (rangeRes.kind === 'ok') {
          const slice = variant.bytes.subarray(rangeRes.start, rangeRes.end + 1);
          baseHeaders.set('Content-Type', entry.contentType);
          baseHeaders.set('Accept-Ranges', 'bytes');
          baseHeaders.set(
            'Content-Range',
            `bytes ${rangeRes.start}-${rangeRes.end}/${variant.bytes.byteLength}`,
          );
          baseHeaders.set('Content-Length', String(slice.byteLength));
          if (selected !== 'identity') {
            baseHeaders.set('Content-Encoding', selected);
          }
          return new Response(new Uint8Array(slice), {
            status: 206,
            headers: baseHeaders,
          });
        }
      }
    }

    // 4. 返回 200 完整表示（HEAD 不发体，头信息与 GET 一致）
    baseHeaders.set('Content-Type', entry.contentType);
    baseHeaders.set('Accept-Ranges', 'bytes');
    baseHeaders.set('Content-Length', String(variant.bytes.byteLength));
    if (selected !== 'identity') {
      baseHeaders.set('Content-Encoding', selected);
    }

    return new Response(isHead ? null : new Uint8Array(variant.bytes), {
      status: 200,
      headers: baseHeaders,
    });
  }

  /**
   * 面向超大文件（> maxFileBytes）或缓存总预算已满的按需流式直出，绝不写入内存缓存；
   * 严格遵循与内存路径一致的 RFC 9110 协商、If-None-Match、HEAD 与 If-Range/Range 顺序。
   */
  private serveDiskStreaming(
    req: Request,
    resolved: ResolvedSafeFile,
    cacheControl: string,
  ): Response {
    const method = req.method.toUpperCase();
    const isHead = method === 'HEAD';

    // 1. 磁盘流式直出仅提供 identity 表示，若客户端显式以 q=0 拒绝 identity 则返回 406
    const selected = negotiateEncoding(req.headers.get('accept-encoding'), IDENTITY_ONLY_ENCODINGS);
    if (!selected) {
      return new Response('Not Acceptable', {
        status: 406,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          Vary: 'Accept-Encoding',
        },
      });
    }

    const contentType = STATIC_MIME_MAP[resolved.ext] || 'application/octet-stream';
    const totalSize = resolved.stat.size;
    const lastModified = new Date(resolved.stat.mtimeMs).toUTCString();
    const baseHeaders = new Headers({
      'Cache-Control': cacheControl,
      'Last-Modified': lastModified,
      Vary: 'Accept-Encoding',
    });

    // 2. If-None-Match: * 命中返回 304（流式路径不加载整文件算哈希，具体 ETag 无法匹配则安全走 200）
    const ifNoneMatch = req.headers.get('if-none-match');
    if (ifNoneMatch && ifNoneMatch.split(',').some((t) => t.trim() === '*')) {
      return new Response(null, { status: 304, headers: baseHeaders });
    }

    // 3. 仅 GET 才处理 Range，且需通过 If-Range 校验（超大文件无内容强 ETag，带 ETag 的 If-Range 安全回退 200）
    const rangeHeader = req.headers.get('range');
    if (method === 'GET' && rangeHeader) {
      const ifRangeHeader = req.headers.get('if-range');
      if (matchesIfRange(ifRangeHeader, null, resolved.stat.mtimeMs)) {
        const rangeRes = parseSingleByteRange(rangeHeader, totalSize);
        if (rangeRes.kind === 'unsatisfiable') {
          baseHeaders.set('Content-Range', `bytes */${totalSize}`);
          baseHeaders.set('Accept-Ranges', 'bytes');
          return new Response(null, { status: 416, headers: baseHeaders });
        }
        if (rangeRes.kind === 'ok') {
          const chunkLen = rangeRes.end - rangeRes.start + 1;
          baseHeaders.set('Content-Type', contentType);
          baseHeaders.set('Accept-Ranges', 'bytes');
          baseHeaders.set('Content-Range', `bytes ${rangeRes.start}-${rangeRes.end}/${totalSize}`);
          baseHeaders.set('Content-Length', String(chunkLen));
          const stream = Readable.toWeb(
            fs.createReadStream(resolved.realPath, { start: rangeRes.start, end: rangeRes.end }),
          ) as ReadableStream<Uint8Array>;
          return new Response(stream, { status: 206, headers: baseHeaders });
        }
      }
    }

    // 4. 完整流式 200（HEAD 无体）
    baseHeaders.set('Content-Type', contentType);
    baseHeaders.set('Accept-Ranges', 'bytes');
    baseHeaders.set('Content-Length', String(totalSize));
    if (isHead) {
      return new Response(null, { status: 200, headers: baseHeaders });
    }
    const stream = Readable.toWeb(
      fs.createReadStream(resolved.realPath),
    ) as ReadableStream<Uint8Array>;
    return new Response(stream, { status: 200, headers: baseHeaders });
  }

  private async serveFromRoot(
    req: Request,
    rootKind: 'dist' | 'legacy',
    rootDir: string,
    relPath: string,
    cacheControl: string,
  ): Promise<Response | null> {
    const method = req.method.toUpperCase();
    const isColdSkipCache = method === 'HEAD' || req.headers.has('range');
    const isMutableNonAsset = rootKind === 'dist' && !this.isProduction && !relPath.startsWith('assets/');

    // 1. 优先命中内存缓存
    const cached = rootKind === 'dist' ? this.distCache.get(relPath) : this.getLegacyCached(relPath);

    // 非生产模式下对非 immutable 静态文件（如 index.html）实时复核 realpath 边界与变更，防越界符号链接替换
    if (isMutableNonAsset) {
      const resolved = resolveSafeFile(rootDir, relPath);
      if (!resolved) {
        if (cached) {
          this.distTotalBytes -= cached.totalBytes;
          this.distCache.delete(relPath);
        }
        return null;
      }
      if (
        cached &&
        cached.ino === resolved.stat.ino &&
        cached.mtimeMs === resolved.stat.mtimeMs &&
        cached.size === resolved.stat.size
      ) {
        return this.buildResponseFromEntry(req, cached, cacheControl);
      }
      if (resolved.stat.size > this.maxFileBytes) {
        return this.serveDiskStreaming(req, resolved, cacheControl);
      }
      if (isColdSkipCache) {
        const transient = await this.runWithCompressSlot(() => buildEntryFromDisk(resolved));
        return this.buildResponseFromEntry(req, transient, cacheControl);
      }
      const rebuilt = await this.getOrBuildEntry(`dist:${relPath}`, resolved, 'dist');
      if (!rebuilt) return null;
      return this.buildResponseFromEntry(req, rebuilt, cacheControl);
    }

    if (cached) {
      return this.buildResponseFromEntry(req, cached, cacheControl);
    }

    // 2. 缓存未命中：严格 realpath 边界安全校验
    const resolved = resolveSafeFile(rootDir, relPath);
    if (!resolved) return null;

    // 3. 超单文件预算（>4MiB）或缓存总预算已无余量：直接流式直出，既不入缓存也不反复冷重建压缩
    const overTotalBudget =
      rootKind === 'dist'
        ? this.distTotalBytes + resolved.stat.size > this.distMaxTotalBytes
        : resolved.stat.size > this.legacyMaxTotalBytes;
    if (resolved.stat.size > this.maxFileBytes || overTotalBudget) {
      return this.serveDiskStreaming(req, resolved, cacheControl);
    }

    // 4. 冷 HEAD / 冷 Range / 冷条件请求：经有界压缩槽验证 ETag/条件并严格遵循 RFC 9110 顺序，
    //    但冷 HEAD、冷 304、冷 206 绝不写入内存缓存！
    const isConditional = req.headers.has('if-none-match');
    if (isColdSkipCache || isConditional) {
      const transient = await this.runWithCompressSlot(() => buildEntryFromDisk(resolved));
      const resp = this.buildResponseFromEntry(req, transient, cacheControl);
      // 仅当客户端是普通 GET（非 Range）且返回 200（如 If-None-Match 未命中或过期 If-Range）时回填缓存
      if (method === 'GET' && resp.status === 200 && !req.headers.has('range')) {
        if (rootKind === 'dist') {
          this.tryInsertDistEntry(relPath, transient);
        } else {
          this.insertLegacyLruEntry(relPath, transient);
        }
      }
      return resp;
    }

    // 5. 普通冷 GET：经有界并发槽构建三表示并在预算内写入缓存
    const built = await this.getOrBuildEntry(`${rootKind}:${relPath}`, resolved, rootKind);
    if (!built) return null;
    return this.buildResponseFromEntry(req, built, cacheControl);
  }

  public async serveRequest(req: Request, reqPathname: string): Promise<Response | null> {
    if ((!this.isProduction || this.distCache.size === 0) && !fs.existsSync(this.distRoot)) {
      return new Response('前端资源尚未构建，请先运行 pnpm build 或使用 pnpm dev 启动开发服务。', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    let reqPath = reqPathname === '/' ? '/index.html' : reqPathname;
    try {
      reqPath = decodeURIComponent(reqPath);
    } catch {
      return null;
    }
    if (reqPath.includes('\0') || reqPath.includes('\\') || reqPath.split('/').includes('..')) {
      return null;
    }

    const normalized = path.posix.normalize(reqPath).replace(/^\/+/, '');
    const segments = normalized.split('/').filter(Boolean);
    if (
      normalized.toLowerCase().endsWith('.map') ||
      segments.some((seg) => seg.startsWith('.') || seg === '..')
    ) {
      return null;
    }

    const isAssetReq = normalized.startsWith('assets/');
    const cacheControl = isAssetReq
      ? 'public, max-age=31536000, immutable'
      : 'no-store, no-cache, must-revalidate';

    const directHit = await this.serveFromRoot(req, 'dist', this.distRoot, normalized, cacheControl);
    if (directHit) return directHit;

    // 老页面尚未刷新时按需加载上一版本的带哈希静态资源：回退 legacyAssetsRoot + 16 MiB LRU；
    // 无论归档目录是否存在，所有未命中的 /assets/* 一律返回 404，绝不回退 index.html
    if (isAssetReq) {
      const assetSubPath = normalized.slice('assets/'.length);
      if (assetSubPath && !assetSubPath.includes('..') && fs.existsSync(this.legacyAssetsRoot)) {
        const legacyHit = await this.serveFromRoot(
          req,
          'legacy',
          this.legacyAssetsRoot,
          assetSubPath,
          'public, max-age=31536000, immutable',
        );
        if (legacyHit) return legacyHit;
      }
      return null;
    }

    return this.serveFromRoot(
      req,
      'dist',
      this.distRoot,
      'index.html',
      'no-store, no-cache, must-revalidate',
    );
  }
}
