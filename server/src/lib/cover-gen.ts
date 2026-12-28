import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import sharp from 'sharp';
import { asc, eq } from 'drizzle-orm';
import type { ImageGenConfigDTO, ImageGenProtocol, ImageGenSlotDTO } from '@luobi/shared';
import type { AppConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { characters, modelProviders, systemSettings, works } from '../db/schema.js';
import { decryptSecret } from './crypto.js';
import type { GracefulDrainController } from './drain.js';
import { decryptCustomHeaders, formatUpstreamErrorMessage } from './relay.js';

export const IMAGE_GEN_SETTINGS_KEYS = {
  configJson: 'image_gen_config_v2',
  primaryApiKey: 'image_gen_primary_api_key',
  fallbackApiKey: 'image_gen_fallback_api_key',
} as const;

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_JSON_RESPONSE_BYTES = 24 * 1024 * 1024;
const MAX_ERROR_TEXT_BYTES = 64 * 1024;
const MAX_IMAGE_REDIRECTS = 3;
const IMAGE_TIMEOUT_MS = 120_000;

const PRIVATE_NET_BLOCKLIST = (() => {
  const list = new net.BlockList();
  list.addSubnet('0.0.0.0', 8, 'ipv4');
  list.addSubnet('10.0.0.0', 8, 'ipv4');
  list.addSubnet('100.64.0.0', 10, 'ipv4');
  list.addSubnet('127.0.0.0', 8, 'ipv4');
  list.addSubnet('169.254.0.0', 16, 'ipv4');
  list.addSubnet('172.16.0.0', 12, 'ipv4');
  list.addSubnet('192.168.0.0', 16, 'ipv4');
  list.addSubnet('224.0.0.0', 4, 'ipv4');
  list.addSubnet('240.0.0.0', 4, 'ipv4');
  list.addAddress('::', 'ipv6');
  list.addAddress('::1', 'ipv6');
  list.addSubnet('fc00::', 7, 'ipv6');
  list.addSubnet('fe80::', 10, 'ipv6');
  list.addSubnet('ff00::', 8, 'ipv6');
  return list;
})();

function isPrivateOrBlockedIp(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  const family = net.isIP(bare);
  if (family === 4) {
    return PRIVATE_NET_BLOCKLIST.check(bare, 'ipv4');
  }
  if (family === 6) {
    if (PRIVATE_NET_BLOCKLIST.check(bare, 'ipv6')) return true;
    const mapped = bare.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (mapped?.[1] && net.isIP(mapped[1]) === 4) {
      return PRIVATE_NET_BLOCKLIST.check(mapped[1], 'ipv4');
    }
    return false;
  }
  return true;
}

async function readBoundedResponseText(resp: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(resp.headers.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error('上游响应体积超过安全上限');
  }
  if (!resp.body) {
    const text = await resp.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('上游响应体积超过安全上限');
    }
    return text;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('上游响应体积超过安全上限');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

async function readBoundedResponseJson<T>(resp: Response): Promise<T> {
  const text = await readBoundedResponseText(resp, MAX_JSON_RESPONSE_BYTES);
  return JSON.parse(text) as T;
}

async function readShortErrorText(resp: Response): Promise<string> {
  try {
    return await readBoundedResponseText(resp, MAX_ERROR_TEXT_BYTES);
  } catch {
    return '';
  }
}

async function resolveSafeImageTarget(
  rawUrl: string,
  trustedOrigin: string | null,
): Promise<{ parsed: URL; resolvedAddress: string; resolvedFamily: 4 | 6 }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('上游返回的图片地址格式无效');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('上游返回的图片地址协议不受支持');
  }
  if (parsed.username || parsed.password) {
    throw new Error('上游返回的图片地址不允许包含认证信息');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isSameOriginTrusted = Boolean(trustedOrigin && parsed.origin === trustedOrigin);
  const literalFamily = net.isIP(hostname);

  if (literalFamily === 4 || literalFamily === 6) {
    if (!isSameOriginTrusted && isPrivateOrBlockedIp(hostname)) {
      throw new Error('已拦截指向内网或本机地址的图片下载请求');
    }
    return { parsed, resolvedAddress: hostname, resolvedFamily: literalFamily };
  }

  if (!isSameOriginTrusted && (hostname === 'localhost' || hostname.endsWith('.local'))) {
    throw new Error('已拦截指向内网或本机地址的图片下载请求');
  }

  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!records.length) {
    throw new Error('无法解析上游图片地址域名');
  }
  for (const rec of records) {
    if (!isSameOriginTrusted && isPrivateOrBlockedIp(rec.address)) {
      throw new Error('已拦截解析至内网或本机地址的图片下载请求');
    }
  }
  const first = records[0]!;
  return {
    parsed,
    resolvedAddress: first.address,
    resolvedFamily: first.family === 6 ? 6 : 4,
  };
}

function fetchPinnedImageOnce(
  parsed: URL,
  resolvedAddress: string,
  resolvedFamily: 4 | 6,
  signal: AbortSignal,
): Promise<{ statusCode: number; location?: string; body?: Buffer }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('下载图片已取消'));
      return;
    }

    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    let settled = false;
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      reject(err);
    };
    const finishOk = (val: { statusCode: number; location?: string; body?: Buffer }) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(val);
    };

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        // 禁用连接池复用，强制本次请求落到刚刚 DNS 校验通过并固定的目标 IP 上
        agent: false,
        headers: {
          Host: parsed.host,
          Accept: 'image/*,*/*;q=0.8',
          'User-Agent': 'LuobiChengzhang-CoverFetcher/1.0',
        },
        lookup: (_host, opts, cb) => {
          if (opts && typeof opts === 'object' && opts.all) {
            cb(null, [{ address: resolvedAddress, family: resolvedFamily }]);
          } else {
            cb(null, resolvedAddress, resolvedFamily);
          }
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        const locHeader = res.headers.location;
        const location = Array.isArray(locHeader) ? locHeader[0] : locHeader;
        if (statusCode >= 300 && statusCode < 400 && location) {
          res.destroy();
          finishOk({ statusCode, location });
          return;
        }
        if (statusCode < 200 || statusCode >= 300) {
          res.destroy();
          finishErr(
            Object.assign(new Error(`拉取生成图片失败（HTTP ${statusCode}）`), {
              statusCode,
            }),
          );
          return;
        }
        const declaredLen = Number(res.headers['content-length'] || 0);
        if (Number.isFinite(declaredLen) && declaredLen > MAX_IMAGE_BYTES) {
          res.destroy();
          finishErr(new Error('生成的封面图片体积超过 15MB 上限'));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total > MAX_IMAGE_BYTES) {
            res.destroy();
            finishErr(new Error('生成的封面图片体积超过 15MB 上限'));
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          finishOk({ statusCode, body: Buffer.concat(chunks, total) });
        });
        res.on('error', (err) => {
          finishErr(err instanceof Error ? err : new Error('读取图片流失败'));
        });
      },
    );

    const onAbort = () => {
      req.destroy(new Error('拉取生成图片超时或已取消'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => {
      finishErr(err instanceof Error ? err : new Error('拉取生成图片失败'));
    });
    req.end();
  });
}

export interface StoredImageSlot {
  providerId: string | null;
  protocol: ImageGenProtocol;
  baseUrl: string;
  modelId: string;
  size: string;
}

export interface StoredImageConfig {
  enabled: boolean;
  autoGenerateOnOutline: boolean;
  primary: StoredImageSlot;
  fallbackEnabled: boolean;
  fallback: StoredImageSlot;
}

export interface ImageSlotRuntime {
  slot: 'primary' | 'fallback';
  label: string;
  protocol: ImageGenProtocol;
  baseUrl: string;
  apiKey: string;
  customHeaders: Record<string, string>;
  modelId: string;
  size: string;
}

export interface ImageGenRuntimePlan {
  enabled: boolean;
  autoGenerateOnOutline: boolean;
  slots: ImageSlotRuntime[];
}

export interface GeneratedCoverResult {
  coverUrl: string;
  coverUpdatedAt: string;
  fileName: string;
  mime: string;
  usedSlot: 'primary' | 'fallback';
  usedModel: string;
  fallbackNotice?: string;
}

export interface ImageTestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  slot?: 'primary' | 'fallback';
  usedModel?: string;
  previewDataUrl?: string;
}

const MAX_COVER_FEEDBACK_ENTRIES = 500;
const COVER_FEEDBACK_TTL_MS = 30 * 60 * 1000;
const MAX_COVER_CACHE_BYTES = 32 * 1024 * 1024;

interface CoverFeedbackEntry {
  error?: string;
  notice?: string;
  updatedAtMs: number;
}

export interface CachedCoverImage {
  bytes: Buffer;
  mime: string;
  ext: string;
  etag: string;
  mtimeMs: number;
}

const activeCoverJobs = new Map<string, Promise<GeneratedCoverResult>>();
// 进程内有界反馈状态表（上限 500 项 + 30 分钟过期驱逐；仅反映当前槽位进程的生图状态）
const lastCoverFeedback = new Map<string, CoverFeedbackEntry>();
// 封面图片有界 LRU 内存缓存（上限 32 MiB；封面文件名含时间戳与随机串且原子重命名发布，删除时同步失效）
const coverImageCache = new Map<string, CachedCoverImage>();
let coverImageCacheBytes = 0;

function setCoverFeedback(key: string, value: { error?: string; notice?: string }): void {
  const now = Date.now();
  if (lastCoverFeedback.has(key)) {
    lastCoverFeedback.delete(key);
  }
  if (lastCoverFeedback.size >= MAX_COVER_FEEDBACK_ENTRIES) {
    for (const [k, entry] of lastCoverFeedback) {
      if (now - entry.updatedAtMs > COVER_FEEDBACK_TTL_MS) {
        lastCoverFeedback.delete(k);
      }
    }
    while (lastCoverFeedback.size >= MAX_COVER_FEEDBACK_ENTRIES) {
      const oldestKey = lastCoverFeedback.keys().next().value;
      if (oldestKey === undefined) break;
      lastCoverFeedback.delete(oldestKey);
    }
  }
  lastCoverFeedback.set(key, { ...value, updatedAtMs: now });
}

function evictCoverImageCacheEntry(fullPath: string): void {
  const existing = coverImageCache.get(fullPath);
  if (existing) {
    coverImageCache.delete(fullPath);
    coverImageCacheBytes = Math.max(0, coverImageCacheBytes - existing.bytes.length);
  }
}

function putCoverImageCacheEntry(fullPath: string, entry: CachedCoverImage): void {
  evictCoverImageCacheEntry(fullPath);
  if (entry.bytes.length > MAX_COVER_CACHE_BYTES) {
    return;
  }
  while (coverImageCacheBytes + entry.bytes.length > MAX_COVER_CACHE_BYTES && coverImageCache.size > 0) {
    const oldestKey = coverImageCache.keys().next().value;
    if (oldestKey === undefined) break;
    evictCoverImageCacheEntry(oldestKey);
  }
  coverImageCache.set(fullPath, entry);
  coverImageCacheBytes += entry.bytes.length;
}

function coverJobKey(coversDir: string, workId: string): string {
  return `${path.resolve(coversDir)}::${workId}`;
}

export function isWorkCoverGenerating(coversDir: string, workId: string): boolean {
  return activeCoverJobs.has(coverJobKey(coversDir, workId));
}

export function getWorkCoverFeedback(
  coversDir: string,
  workId: string,
): { error: string | null; notice: string | null } {
  const key = coverJobKey(coversDir, workId);
  const entry = lastCoverFeedback.get(key);
  if (!entry) {
    return { error: null, notice: null };
  }
  if (Date.now() - entry.updatedAtMs > COVER_FEEDBACK_TTL_MS) {
    lastCoverFeedback.delete(key);
    return { error: null, notice: null };
  }
  return {
    error: entry.error ?? null,
    notice: entry.notice ?? null,
  };
}

export function clearWorkCoverFeedback(coversDir: string, workId: string): void {
  lastCoverFeedback.delete(coverJobKey(coversDir, workId));
}

export function buildCoverUrl(
  workId: string,
  coverImageFile: string,
  coverUpdatedAt: string,
): string | null {
  if (!coverImageFile) return null;
  const v = coverUpdatedAt || coverImageFile;
  return `/api/works/${workId}/cover?v=${encodeURIComponent(v)}`;
}

function normalizeProtocol(raw: string | undefined): ImageGenProtocol {
  if (
    raw === 'dashscope_multimodal' ||
    raw === 'openai_chat_image' ||
    raw === 'google_gemini_image'
  ) {
    return raw;
  }
  return 'openai_images';
}

function defaultSlot(size = '1024x1536'): StoredImageSlot {
  return {
    providerId: null,
    protocol: 'openai_images',
    baseUrl: '',
    modelId: '',
    size,
  };
}

export function readStoredImageConfig(db: AppDb): {
  stored: StoredImageConfig;
  primaryKeyEnc: string;
  fallbackKeyEnc: string;
} {
  const rows = db.select().from(systemSettings).all();
  const map = new Map(rows.map((r) => [r.key, r.value]));

  const primaryKeyEnc = map.get(IMAGE_GEN_SETTINGS_KEYS.primaryApiKey) || '';
  const fallbackKeyEnc = map.get(IMAGE_GEN_SETTINGS_KEYS.fallbackApiKey) || '';
  const rawJson = map.get(IMAGE_GEN_SETTINGS_KEYS.configJson);

  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as Partial<StoredImageConfig>;
      const parseSlot = (s: Partial<StoredImageSlot> | undefined, fallbackSize: string): StoredImageSlot => ({
        providerId: typeof s?.providerId === 'string' && s.providerId ? s.providerId : null,
        protocol: normalizeProtocol(s?.protocol),
        baseUrl: typeof s?.baseUrl === 'string' ? s.baseUrl.trim().replace(/\/+$/, '') : '',
        modelId: typeof s?.modelId === 'string' ? s.modelId.trim() : '',
        size: typeof s?.size === 'string' && s.size.trim() ? s.size.trim() : fallbackSize,
      });
      return {
        stored: {
          enabled: Boolean(parsed.enabled),
          autoGenerateOnOutline: false,
          primary: parseSlot(parsed.primary, '1024x1536'),
          fallbackEnabled: Boolean(parsed.fallbackEnabled),
          fallback: parseSlot(parsed.fallback, '1140x1472'),
        },
        primaryKeyEnc,
        fallbackKeyEnc,
      };
    } catch {
      // 回落默认配置
    }
  }

  return {
    stored: {
      enabled: false,
      autoGenerateOnOutline: false,
      primary: defaultSlot('1024x1536'),
      fallbackEnabled: false,
      fallback: {
        ...defaultSlot('1140x1472'),
        protocol: 'dashscope_multimodal',
      },
    },
    primaryKeyEnc,
    fallbackKeyEnc,
  };
}

export function readImageGenConfig(db: AppDb): ImageGenConfigDTO {
  const { stored, primaryKeyEnc, fallbackKeyEnc } = readStoredImageConfig(db);
  const providers = db.select().from(modelProviders).all();
  const providerMap = new Map(providers.map((p) => [p.id, p]));

  const toSlotDTO = (slot: StoredImageSlot, customKeyEnc: string): ImageGenSlotDTO => {
    const prov = slot.providerId ? providerMap.get(slot.providerId) : undefined;
    if (prov) {
      return {
        providerId: prov.id,
        providerName: prov.name,
        protocol: slot.protocol,
        baseUrl: prov.baseUrl,
        hasApiKey: Boolean(prov.apiKeyEncrypted),
        modelId: slot.modelId,
        size: slot.size,
      };
    }
    return {
      providerId: null,
      protocol: slot.protocol,
      baseUrl: slot.baseUrl,
      hasApiKey: Boolean(customKeyEnc),
      modelId: slot.modelId,
      size: slot.size,
    };
  };

  return {
    enabled: stored.enabled,
    autoGenerateOnOutline: stored.autoGenerateOnOutline,
    primary: toSlotDTO(stored.primary, primaryKeyEnc),
    fallbackEnabled: stored.fallbackEnabled,
    fallback: toSlotDTO(stored.fallback, fallbackKeyEnc),
  };
}

function resolveSlotRuntime(
  db: AppDb,
  config: AppConfig,
  slotName: 'primary' | 'fallback',
  slot: StoredImageSlot,
  customKeyEnc: string,
): ImageSlotRuntime | null {
  const modelId = slot.modelId.trim();
  if (!modelId) return null;

  if (slot.providerId) {
    const prov = db
      .select()
      .from(modelProviders)
      .where(eq(modelProviders.id, slot.providerId))
      .get();
    if (!prov || !prov.enabled || !prov.apiKeyEncrypted) return null;
    const apiKey = decryptSecret(prov.apiKeyEncrypted, config.appSecret);
    if (!apiKey) return null;
    return {
      slot: slotName,
      label: `${prov.name} / ${modelId}`,
      protocol: slot.protocol,
      baseUrl: prov.baseUrl.replace(/\/+$/, ''),
      apiKey,
      customHeaders: decryptCustomHeaders(prov.customHeadersEncrypted, config.appSecret),
      modelId,
      size: slot.size || '1024x1536',
    };
  }

  const baseUrl = slot.baseUrl.trim().replace(/\/+$/, '');
  if (!baseUrl || !customKeyEnc) return null;
  const apiKey = decryptSecret(customKeyEnc, config.appSecret);
  if (!apiKey) return null;

  return {
    slot: slotName,
    label: modelId,
    protocol: slot.protocol,
    baseUrl,
    apiKey,
    customHeaders: {},
    modelId,
    size: slot.size || '1024x1536',
  };
}

export function readImageGenRuntimePlan(
  db: AppDb,
  config: AppConfig,
): ImageGenRuntimePlan | null {
  const { stored, primaryKeyEnc, fallbackKeyEnc } = readStoredImageConfig(db);
  if (!stored.enabled) return null;

  const slots: ImageSlotRuntime[] = [];
  const primaryRt = resolveSlotRuntime(db, config, 'primary', stored.primary, primaryKeyEnc);
  if (primaryRt) slots.push(primaryRt);

  if (stored.fallbackEnabled) {
    const fallbackRt = resolveSlotRuntime(db, config, 'fallback', stored.fallback, fallbackKeyEnc);
    if (fallbackRt) slots.push(fallbackRt);
  }

  if (slots.length === 0) return null;
  return {
    enabled: true,
    autoGenerateOnOutline: stored.autoGenerateOnOutline,
    slots,
  };
}

/** 校验真实图片文件头，杜绝非图片或伪造内容落盘 */
export function detectImageFormat(
  buf: Buffer,
): { ext: 'png' | 'jpg' | 'webp'; mime: string } | null {
  if (buf.length < 12 || buf.length > MAX_IMAGE_BYTES) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

export type CoverVariant = 'original' | 'preview' | 'thumb';

const COVER_VARIANT_SPECS: Record<
  Exclude<CoverVariant, 'original'>,
  { width: number; height: number; quality: number }
> = {
  // 书架与作品信息缩略图（92~108px 卡片，3× Retina 仍锐利，单张仅约 15~25 KB）
  thumb: { width: 300, height: 400, quality: 82 },
  // 封面弹窗大图预览（340px 弹窗，Retina 仍清晰，单张约 70~120 KB）
  preview: { width: 768, height: 1024, quality: 84 },
};

export function parseCoverVariant(raw: string | undefined | null): CoverVariant {
  if (raw === 'thumb') return 'thumb';
  if (raw === 'preview') return 'preview';
  return 'original';
}

function derivedCoverFileName(
  originalFileName: string,
  variant: Exclude<CoverVariant, 'original'>,
): string {
  const stem = originalFileName.replace(/\.(png|jpe?g|webp)$/i, '');
  return `${stem}.${variant}.webp`;
}

// 进程内单飞锁与删除代次：防重复转码且防止删书后在途转码回写残留
const inFlightVariantBuilds = new Map<string, Promise<CachedCoverImage | null>>();
const coverFileGeneration = new Map<string, number>();

function getCoverGeneration(origFullPath: string): number {
  return coverFileGeneration.get(origFullPath) ?? 0;
}

function bumpCoverGeneration(origFullPath: string): void {
  const next = getCoverGeneration(origFullPath) + 1;
  coverFileGeneration.set(origFullPath, next);
  if (coverFileGeneration.size > 4096) {
    const oldest = coverFileGeneration.keys().next().value;
    if (oldest) coverFileGeneration.delete(oldest);
  }
}

export function deleteCoverImageFile(coversDir: string, fileName: string): void {
  if (!fileName || path.basename(fileName) !== fileName) return;
  const root = path.resolve(coversDir);
  const origFullPath = path.resolve(root, fileName);
  if (origFullPath.startsWith(root + path.sep)) {
    bumpCoverGeneration(origFullPath);
  }
  const targets = [
    fileName,
    derivedCoverFileName(fileName, 'thumb'),
    derivedCoverFileName(fileName, 'preview'),
  ];
  for (const name of targets) {
    const fullPath = path.resolve(root, name);
    if (!fullPath.startsWith(root + path.sep)) continue;
    inFlightVariantBuilds.delete(fullPath);
    evictCoverImageCacheEntry(fullPath);
    try {
      if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
    } catch {
      // 忽略清理失败
    }
  }
}

export function readCoverImageFile(
  coversDir: string,
  fileName: string,
): CachedCoverImage | null {
  if (!fileName || path.basename(fileName) !== fileName) return null;
  const root = path.resolve(coversDir);
  const fullPath = path.resolve(root, fileName);
  if (!fullPath.startsWith(root + path.sep)) return null;

  const cached = coverImageCache.get(fullPath);
  if (cached) {
    // LRU 刷新访问顺序
    coverImageCache.delete(fullPath);
    coverImageCache.set(fullPath, cached);
    return cached;
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(fullPath);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }

  const bytes = fs.readFileSync(fullPath);
  const fmt = detectImageFormat(bytes);
  if (!fmt) return null;
  const etag = `"${crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 32)}"`;
  const entry: CachedCoverImage = {
    bytes,
    mime: fmt.mime,
    ext: fmt.ext,
    etag,
    mtimeMs: stat.mtimeMs,
  };
  putCoverImageCacheEntry(fullPath, entry);
  return entry;
}

// 全局共享有界封面预热队列（跨请求/跨用户全局限并发 4、队列上限 64、按路径与档位去重）
const MAX_COVER_WARM_CONCURRENCY = 4;
const MAX_COVER_WARM_QUEUE = 64;
const coverWarmQueue: Array<{ key: string; coversDir: string; fileName: string; variant: 'thumb' | 'preview' }> = [];
const coverWarmQueuedKeys = new Set<string>();
let activeCoverWarmWorkers = 0;

function drainCoverWarmQueue(): void {
  while (activeCoverWarmWorkers < MAX_COVER_WARM_CONCURRENCY && coverWarmQueue.length > 0) {
    const job = coverWarmQueue.shift();
    if (!job) break;
    activeCoverWarmWorkers += 1;
    void (async () => {
      try {
        await readCoverImageVariant(job.coversDir, job.fileName, job.variant);
      } catch {
        // 后台预热异常静默忽略，按需读取路径会正常兜底
      } finally {
        coverWarmQueuedKeys.delete(job.key);
        activeCoverWarmWorkers -= 1;
        drainCoverWarmQueue();
      }
    })();
  }
}

/** 后台共享有界队列预热封面 WebP 派生图（全局限并发且按文件+档位去重，不阻塞接口返回） */
export function warmCoverVariantsInBackground(
  coversDir: string,
  fileNames: Array<string | null | undefined>,
  variants: Array<'thumb' | 'preview'> = ['thumb'],
): void {
  const root = path.resolve(coversDir);
  for (const variant of variants) {
    for (const rawName of fileNames) {
      if (!rawName || path.basename(rawName) !== rawName) continue;
      if (coverWarmQueue.length >= MAX_COVER_WARM_QUEUE) break;
      const derivedPath = path.resolve(root, derivedCoverFileName(rawName, variant));
      if (!derivedPath.startsWith(root + path.sep)) continue;
      if (coverImageCache.has(derivedPath) || inFlightVariantBuilds.has(derivedPath)) continue;
      if (coverWarmQueuedKeys.has(derivedPath)) continue;
      coverWarmQueuedKeys.add(derivedPath);
      const job = { key: derivedPath, coversDir: root, fileName: rawName, variant };
      // 首屏缩略图优先于较重的高清预览图排队，避免后台 preview 转码抢占首屏 thumb 冷解码带宽与 CPU
      if (variant === 'thumb') {
        const firstPreviewIdx = coverWarmQueue.findIndex((item) => item.variant === 'preview');
        if (firstPreviewIdx >= 0) {
          coverWarmQueue.splice(firstPreviewIdx, 0, job);
        } else {
          coverWarmQueue.push(job);
        }
      } else {
        coverWarmQueue.push(job);
      }
    }
  }
  drainCoverWarmQueue();
}

/**
 * 读取指定尺寸档位的封面图（thumb / preview / original）：
 * - original 直接返回无损原图（用于「下载封面」）；
 * - thumb / preview 优先命中内存缓存，其次命中磁盘 WebP 派生图，缺失时按原图单飞转码并原子落盘；
 * - 每个落盘与入缓存节点核验删除代次与原图存续，防止删书与在途转码交错造成残留。
 */
export async function readCoverImageVariant(
  coversDir: string,
  fileName: string,
  variant: CoverVariant = 'original',
): Promise<CachedCoverImage | null> {
  if (!fileName || path.basename(fileName) !== fileName) return null;
  const root = path.resolve(coversDir);
  const origFullPath = path.resolve(root, fileName);
  if (!origFullPath.startsWith(root + path.sep) || !fs.existsSync(origFullPath)) return null;

  if (variant === 'original') {
    return readCoverImageFile(coversDir, fileName);
  }

  const derivedName = derivedCoverFileName(fileName, variant);
  const derivedPath = path.resolve(root, derivedName);
  if (!derivedPath.startsWith(root + path.sep)) return null;

  const fromDiskOrMem = readCoverImageFile(coversDir, derivedName);
  if (fromDiskOrMem) {
    return fromDiskOrMem;
  }

  const existingJob = inFlightVariantBuilds.get(derivedPath);
  if (existingJob) {
    return existingJob;
  }

  const startGen = getCoverGeneration(origFullPath);
  const isStillValid = () =>
    getCoverGeneration(origFullPath) === startGen && fs.existsSync(origFullPath);

  const buildPromise = (async (): Promise<CachedCoverImage | null> => {
    const orig = readCoverImageFile(coversDir, fileName);
    if (!orig || !isStillValid()) return null;
    const spec = COVER_VARIANT_SPECS[variant];
    try {
      const webpBytes = await sharp(orig.bytes)
        .rotate()
        .resize({
          width: spec.width,
          height: spec.height,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality: spec.quality, effort: 1 })
        .toBuffer();

      if (!isStillValid()) return null;

      // 若原图本身已是更小的 WebP，则直接复用原图避免反向膨胀
      if (orig.ext === 'webp' && webpBytes.length >= orig.bytes.length) {
        return orig;
      }

      // 异步原子落盘，写前/改名前/入缓存前三重校验删除代次与原图存续，杜绝删书后残留
      const tmpPath = path.join(root, `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}-${derivedName}`);
      try {
        await fs.promises.writeFile(tmpPath, webpBytes, { mode: 0o600 });
        if (!isStillValid()) {
          await fs.promises.unlink(tmpPath).catch(() => {});
          return null;
        }
        await fs.promises.rename(tmpPath, derivedPath);
        if (!isStillValid()) {
          await fs.promises.unlink(derivedPath).catch(() => {});
          evictCoverImageCacheEntry(derivedPath);
          return null;
        }
      } catch {
        await fs.promises.unlink(tmpPath).catch(() => {});
        if (!isStillValid()) {
          evictCoverImageCacheEntry(derivedPath);
          return null;
        }
      }

      if (!isStillValid()) {
        await fs.promises.unlink(derivedPath).catch(() => {});
        evictCoverImageCacheEntry(derivedPath);
        return null;
      }
      const etag = `"${crypto.createHash('sha256').update(webpBytes).digest('hex').slice(0, 32)}"`;
      const entry: CachedCoverImage = {
        bytes: webpBytes,
        mime: 'image/webp',
        ext: 'webp',
        etag,
        mtimeMs: Date.now(),
      };
      putCoverImageCacheEntry(derivedPath, entry);
      return entry;
    } catch {
      if (!isStillValid()) return null;
      return orig;
    }
  })();

  inFlightVariantBuilds.set(derivedPath, buildPromise);
  try {
    return await buildPromise;
  } finally {
    if (inFlightVariantBuilds.get(derivedPath) === buildPromise) {
      inFlightVariantBuilds.delete(derivedPath);
    }
  }
}

function saveCoverImageAtomic(
  coversDir: string,
  workId: string,
  bytes: Buffer,
  ext: 'png' | 'jpg' | 'webp',
): string {
  const root = path.resolve(coversDir);
  fs.mkdirSync(root, { recursive: true });
  const safeId = workId.replace(/[^a-zA-Z0-9_-]/g, '');
  const rand = crypto.randomBytes(6).toString('hex');
  const fileName = `${safeId}-${Date.now()}-${rand}.${ext}`;
  const tmpPath = path.join(root, `.tmp-${fileName}`);
  const finalPath = path.join(root, fileName);
  fs.writeFileSync(tmpPath, bytes, { mode: 0o600 });
  fs.renameSync(tmpPath, finalPath);
  evictCoverImageCacheEntry(finalPath);
  return fileName;
}

function resolveArtStyleByTags(tags: string[], audience: string): string {
  const joined = tags.join(' ');
  if (/玄幻|仙侠|异世|远古|武侠/.test(joined)) {
    return '东方史诗奇幻插画风，宏大云海星辰或秘境氛围，电影级逆光与纵深构图，苍劲大气的书法金属质感书名';
  }
  if (/末世|未来科技/.test(joined)) {
    return '电影级科幻/末世史诗概念画，强烈明暗对比与宏大废土或星际氛围，厚重冷峻质感';
  }
  if (/古代|权谋|宫闱|民国|种田/.test(joined)) {
    return '东方古典精致工笔电影光影，宫阙长夜、飞雪灯火或江南烟雨意境，雅致烫金或水墨书法书名';
  }
  if (/悬疑|脑洞|都市|现实|职场|豪门|网游|电竞/.test(joined)) {
    return '高质感现代电影海报风，都市霓虹雨夜或强烈悬疑光影层次，克制高级的视觉焦点';
  }
  if (/校园|甜宠|言情|纯爱|娱乐|快穿|穿书/.test(joined)) {
    return '唯美清透的日系/国风电影插画光影，柔和层次色彩与浪漫叙事氛围，精致清雅书名排版';
  }
  if (audience === 'male') {
    return '大气史诗感东方电影插画风，强烈光影层次与故事张力，立体质感中文书名';
  }
  return '精致唯美的出版级小说插画风，细腻氛围光影与优雅构图，具有高级书封质感的中文书名';
}

/** 结合书名、篇幅、频道、标签、简介、总纲与主要角色自动构造 3:4 竖版书封提示词 */
export function buildCoverPrompt(params: {
  title: string;
  workType: string;
  audience: string;
  tags: string[];
  synopsis: string;
  outlineText: string;
  characterNames: string[];
}): string {
  const audienceLabel =
    params.audience === 'male' ? '男频' : params.audience === 'female' ? '女频' : '全频';
  const typeLabel = params.workType === 'short' ? '短篇小说' : '长篇小说';
  const styleHint = resolveArtStyleByTags(params.tags, params.audience);
  const synopsisSlice = params.synopsis.trim().slice(0, 360);
  const outlineSlice = params.outlineText.trim().slice(0, 1000);

  const lines: string[] = [
    '请创作一张高品质的 3:4 竖版中文小说电子书封面插画。',
    `书名：《${params.title}》（请在画面上方或视觉重心位置，以与题材气质高度契合的艺术中文字体醒目呈现书名“${params.title}”，字形清晰端正，不要出现错别字）。`,
    `作品定位：${typeLabel} · ${audienceLabel}${params.tags.length > 0 ? ` · 标签：${params.tags.join('、')}` : ''}。`,
    `画面风格：${styleHint}。`,
  ];

  if (params.characterNames.length > 0) {
    lines.push(`核心人物：${params.characterNames.slice(0, 4).join('、')}。`);
  }
  if (synopsisSlice) {
    lines.push(`作品简介：${synopsisSlice}`);
  }
  if (outlineSlice) {
    lines.push(`故事总纲要点：${outlineSlice}`);
  }
  if (!synopsisSlice && !outlineSlice) {
    lines.push(`请紧密围绕书名“${params.title}”的意象展开富有想象力与故事感的封面主画面。`);
  }

  lines.push(
    '构图与质量要求：出版级竖版封面构图，主体突出、意境深远、细节丰富、光影高级；不要添加作者名、出版社标志、价格标签、条形码、水印、边框或实体书斜拍样机，只需完整铺满画面的封面原图。',
  );
  return lines.join('\n');
}

async function downloadImageBytes(
  url: string,
  signal: AbortSignal,
  trustedApiBaseUrl?: string,
): Promise<Buffer> {
  let trustedOrigin: string | null = null;
  if (trustedApiBaseUrl) {
    try {
      trustedOrigin = new URL(trustedApiBaseUrl).origin;
    } catch {
      trustedOrigin = null;
    }
  }

  let currentUrl = url;
  for (let hop = 0; hop <= MAX_IMAGE_REDIRECTS; hop += 1) {
    // 仅首跳允许同源受信生图 API；任何重定向跳转均强制要求公网安全地址
    const { parsed, resolvedAddress, resolvedFamily } = await resolveSafeImageTarget(
      currentUrl,
      hop === 0 ? trustedOrigin : null,
    );
    const res = await fetchPinnedImageOnce(parsed, resolvedAddress, resolvedFamily, signal);
    if (res.location) {
      if (hop >= MAX_IMAGE_REDIRECTS) {
        throw new Error('上游图片地址重定向次数过多');
      }
      currentUrl = new URL(res.location, parsed).toString();
      continue;
    }
    if (!res.body || res.body.byteLength === 0) {
      throw new Error('上游返回的图片数据为空');
    }
    return res.body;
  }
  throw new Error('上游图片地址重定向次数过多');
}

function decodeBase64Image(raw: string): Buffer {
  const stripped = raw.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '').replace(/\s+/g, '');
  const estimatedBytes = Math.ceil((stripped.length * 3) / 4);
  if (estimatedBytes > MAX_IMAGE_BYTES + 4) {
    throw new Error('生成的封面图片体积超过 15MB 上限');
  }
  const buf = Buffer.from(stripped, 'base64');
  if (buf.byteLength > MAX_IMAGE_BYTES) {
    throw new Error('生成的封面图片体积超过 15MB 上限');
  }
  return buf;
}

function extractImageSourceFromText(text: string): { b64?: string; url?: string } | null {
  const dataUriMatch = text.match(
    /data:image\/(?:png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]{64,})/i,
  );
  if (dataUriMatch?.[1]) {
    return { b64: dataUriMatch[1] };
  }
  const mdImgMatch = text.match(/!\[[^\]]*\]\((https?:\/\/[^\s)]+)\)/i);
  if (mdImgMatch?.[1]) {
    return { url: mdImgMatch[1] };
  }
  const rawUrlMatch = text.match(/https?:\/\/[^\s"'<>)]+\.(?:png|jpe?g|webp)(?:\?[^\s"'<>)]*)?/i);
  if (rawUrlMatch?.[0]) {
    return { url: rawUrlMatch[0] };
  }
  return null;
}

async function callOpenAiImages(
  runtime: ImageSlotRuntime,
  prompt: string,
  signal: AbortSignal,
): Promise<Buffer> {
  const endpoint = `${runtime.baseUrl}/images/generations`;
  const headers: Record<string, string> = {
    ...runtime.customHeaders,
    'Content-Type': 'application/json',
    Authorization: `Bearer ${runtime.apiKey}`,
  };

  const doPost = async (includeSize: boolean) => {
    const payload: Record<string, unknown> = {
      model: runtime.modelId,
      prompt,
      n: 1,
    };
    if (includeSize && runtime.size && runtime.size !== 'auto') {
      payload.size = runtime.size.replace('*', 'x');
    }
    return fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal,
    });
  };

  let resp = await doPost(true);
  if (resp.status === 400 && runtime.size && runtime.size !== 'auto') {
    const errText = await readShortErrorText(resp);
    if (/size|resolution|aspect|invalid/i.test(errText)) {
      resp = await doPost(false);
    } else {
      throw Object.assign(new Error(errText || '生图参数被上游拒绝'), { statusCode: 400 });
    }
  }

  if (!resp.ok) {
    const errText = await readShortErrorText(resp);
    throw Object.assign(new Error(errText || `HTTP ${resp.status}`), { statusCode: resp.status });
  }

  const json = await readBoundedResponseJson<{
    data?: Array<{ b64_json?: string; url?: string }>;
  }>(resp);
  const first = json?.data?.[0];
  if (first?.b64_json) {
    return decodeBase64Image(first.b64_json);
  }
  if (first?.url) {
    if (first.url.startsWith('data:image/')) {
      return decodeBase64Image(first.url);
    }
    return downloadImageBytes(first.url, signal, runtime.baseUrl);
  }
  throw new Error('生图接口未返回有效图片数据');
}

/** 阿里百炼 / DashScope 原生多模态生图接口（适配 wan2.7-image-pro / qwen-image-*） */
async function callDashScopeMultimodal(
  runtime: ImageSlotRuntime,
  prompt: string,
  signal: AbortSignal,
): Promise<Buffer> {
  const endpoint = /\/services\/aigc\//i.test(runtime.baseUrl)
    ? runtime.baseUrl
    : `${new URL(runtime.baseUrl).origin}/api/v1/services/aigc/multimodal-generation/generation`;

  const headers: Record<string, string> = {
    ...runtime.customHeaders,
    'Content-Type': 'application/json',
    Authorization: `Bearer ${runtime.apiKey}`,
  };

  const toDashScopeSize = (sz: string): string | null => {
    const clean = sz.trim();
    if (!clean || clean === 'auto') return null;
    return clean.replace(/[xX×]/g, '*');
  };

  const doPost = async (dashSize: string | null) => {
    const parameters: Record<string, unknown> = { n: 1 };
    if (dashSize) parameters.size = dashSize;
    return fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: runtime.modelId,
        input: {
          messages: [
            {
              role: 'user',
              content: [{ text: prompt }],
            },
          ],
        },
        parameters,
      }),
      signal,
    });
  };

  const requestedSize = toDashScopeSize(runtime.size);
  let resp = await doPost(requestedSize);
  if (resp.status === 400 && requestedSize) {
    const errText = await readShortErrorText(resp);
    if (/size|resolution|pixel|invalid/i.test(errText)) {
      resp = await doPost(requestedSize === '1140*1472' ? null : '1140*1472');
      if (resp.status === 400) {
        await readShortErrorText(resp);
        resp = await doPost(null);
      }
    } else {
      throw Object.assign(new Error(errText || '百炼生图请求参数有误'), { statusCode: 400 });
    }
  }

  if (!resp.ok) {
    const errText = await readShortErrorText(resp);
    throw Object.assign(new Error(errText || `HTTP ${resp.status}`), { statusCode: resp.status });
  }

  const json = await readBoundedResponseJson<{
    output?: {
      choices?: Array<{
        message?: {
          content?: Array<{ image?: string; url?: string; text?: string }>;
        };
      }>;
      results?: Array<{ url?: string; b64_image?: string }>;
    };
  }>(resp);

  for (const choice of json?.output?.choices ?? []) {
    for (const part of choice?.message?.content ?? []) {
      const candidate = part?.image || part?.url;
      if (candidate) {
        return candidate.startsWith('data:image/')
          ? decodeBase64Image(candidate)
          : downloadImageBytes(candidate, signal, runtime.baseUrl);
      }
    }
  }

  for (const resItem of json?.output?.results ?? []) {
    if (resItem?.b64_image) return decodeBase64Image(resItem.b64_image);
    if (resItem?.url) return downloadImageBytes(resItem.url, signal, runtime.baseUrl);
  }

  throw new Error('阿里百炼接口未返回有效图片地址');
}

async function callOpenAiChatImage(
  runtime: ImageSlotRuntime,
  prompt: string,
  signal: AbortSignal,
): Promise<Buffer> {
  const endpoint = `${runtime.baseUrl}/chat/completions`;
  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      ...runtime.customHeaders,
      'Content-Type': 'application/json',
      Authorization: `Bearer ${runtime.apiKey}`,
    },
    body: JSON.stringify({
      model: runtime.modelId,
      messages: [{ role: 'user', content: prompt }],
      stream: false,
    }),
    signal,
  });

  if (!resp.ok) {
    const errText = await readShortErrorText(resp);
    throw Object.assign(new Error(errText || `HTTP ${resp.status}`), { statusCode: resp.status });
  }

  const json = await readBoundedResponseJson<{
    choices?: Array<{
      message?: {
        content?: string | Array<Record<string, unknown>>;
        images?: Array<{
          b64_json?: string;
          url?: string;
          image_url?: { url?: string };
        }>;
      };
    }>;
  }>(resp);

  const msg = json?.choices?.[0]?.message;
  if (!msg) throw new Error('对话生图接口未返回消息内容');

  if (Array.isArray(msg.images)) {
    for (const item of msg.images) {
      if (item?.b64_json) return decodeBase64Image(item.b64_json);
      const u = item?.image_url?.url || item?.url;
      if (u) {
        return u.startsWith('data:image/')
          ? decodeBase64Image(u)
          : downloadImageBytes(u, signal, runtime.baseUrl);
      }
    }
  }

  if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      const imgUrl = (part?.image_url as { url?: string } | undefined)?.url;
      if (typeof imgUrl === 'string' && imgUrl) {
        return imgUrl.startsWith('data:image/')
          ? decodeBase64Image(imgUrl)
          : downloadImageBytes(imgUrl, signal, runtime.baseUrl);
      }
      const inline = (part?.inline_data || part?.inlineData) as { data?: string } | undefined;
      if (inline?.data) {
        return decodeBase64Image(inline.data);
      }
      if (typeof part?.text === 'string') {
        const extracted = extractImageSourceFromText(part.text);
        if (extracted?.b64) return decodeBase64Image(extracted.b64);
        if (extracted?.url) return downloadImageBytes(extracted.url, signal, runtime.baseUrl);
      }
    }
  }

  if (typeof msg.content === 'string') {
    const extracted = extractImageSourceFromText(msg.content);
    if (extracted?.b64) return decodeBase64Image(extracted.b64);
    if (extracted?.url) return downloadImageBytes(extracted.url, signal, runtime.baseUrl);
  }

  throw new Error('模型回复中未包含图片，请确认所填模型支持对话生图');
}

async function callGoogleGeminiImage(
  runtime: ImageSlotRuntime,
  prompt: string,
  signal: AbortSignal,
): Promise<Buffer> {
  const cleanModel = runtime.modelId.replace(/^models\//, '');
  const endpoint = `${runtime.baseUrl}/models/${encodeURIComponent(cleanModel)}:generateContent`;
  const headers: Record<string, string> = {
    ...runtime.customHeaders,
    'Content-Type': 'application/json',
    'x-goog-api-key': runtime.apiKey,
  };

  const doPost = async (includeImageConfig: boolean) => {
    const generationConfig: Record<string, unknown> = {
      responseModalities: ['TEXT', 'IMAGE'],
    };
    if (includeImageConfig) {
      generationConfig.imageConfig = { aspectRatio: '3:4' };
    }
    return fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig,
      }),
      signal,
    });
  };

  let resp = await doPost(true);
  if (resp.status === 400) {
    const errText = await readShortErrorText(resp);
    if (/imageConfig|aspectRatio|Unknown name/i.test(errText)) {
      resp = await doPost(false);
    } else {
      throw Object.assign(new Error(errText || 'Gemini 生图请求参数有误'), { statusCode: 400 });
    }
  }

  if (!resp.ok) {
    const errText = await readShortErrorText(resp);
    throw Object.assign(new Error(errText || `HTTP ${resp.status}`), { statusCode: resp.status });
  }

  const json = await readBoundedResponseJson<{
    candidates?: Array<{
      content?: {
        parts?: Array<{
          inlineData?: { data?: string; mimeType?: string };
          inline_data?: { data?: string; mime_type?: string };
        }>;
      };
    }>;
  }>(resp);

  for (const cand of json?.candidates ?? []) {
    for (const part of cand?.content?.parts ?? []) {
      const b64 = part?.inlineData?.data || part?.inline_data?.data;
      if (b64) return decodeBase64Image(b64);
    }
  }

  throw new Error('Gemini 接口未返回图片数据，请确认所填为生图模型');
}

export async function requestImageBytes(
  runtime: ImageSlotRuntime,
  prompt: string,
): Promise<{ bytes: Buffer; ext: 'png' | 'jpg' | 'webp'; mime: string }> {
  const signal = AbortSignal.timeout(IMAGE_TIMEOUT_MS);
  let bytes: Buffer;
  switch (runtime.protocol) {
    case 'dashscope_multimodal':
      bytes = await callDashScopeMultimodal(runtime, prompt, signal);
      break;
    case 'openai_chat_image':
      bytes = await callOpenAiChatImage(runtime, prompt, signal);
      break;
    case 'google_gemini_image':
      bytes = await callGoogleGeminiImage(runtime, prompt, signal);
      break;
    case 'openai_images':
    default:
      bytes = await callOpenAiImages(runtime, prompt, signal);
      break;
  }

  const fmt = detectImageFormat(bytes);
  if (!fmt) {
    throw new Error('上游返回的内容不是有效的 PNG/JPEG/WebP 图片');
  }
  return { bytes, ext: fmt.ext, mime: fmt.mime };
}

export async function testImageSlot(runtime: ImageSlotRuntime): Promise<ImageTestResult> {
  const start = performance.now();
  const latency = () => Math.round(performance.now() - start);
  try {
    const prompt =
      '请生成一张 3:4 竖版中文小说封面插画，画面为星海云雾中的东方古舟，上方带清晰中文书法书名“星河入梦”，电影级光影，无水印。';
    const { bytes, mime } = await requestImageBytes(runtime, prompt);
    const previewDataUrl = `data:${mime};base64,${bytes.toString('base64')}`;
    return {
      ok: true,
      latencyMs: latency(),
      slot: runtime.slot,
      usedModel: runtime.modelId,
      message: `${runtime.slot === 'primary' ? '主力' : '备用'}模型（${runtime.modelId}）出图成功（${Math.round(bytes.length / 1024)} KB）`,
      previewDataUrl,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : '';
    const friendly =
      rawMsg && /[\u4e00-\u9fa5]/.test(rawMsg) ? rawMsg : formatUpstreamErrorMessage(err);
    return {
      ok: false,
      latencyMs: latency(),
      slot: runtime.slot,
      usedModel: runtime.modelId,
      message: `${runtime.slot === 'primary' ? '主力' : '备用'}模型（${runtime.modelId}）测试失败：${friendly}`,
    };
  }
}

export async function generateCoverForWork(params: {
  db: AppDb;
  config: AppConfig;
  workId: string;
  drainController?: GracefulDrainController;
}): Promise<GeneratedCoverResult> {
  const { db, config, workId, drainController } = params;
  const key = coverJobKey(config.coversDir, workId);
  const existingJob = activeCoverJobs.get(key);
  if (existingJob) {
    return existingJob;
  }

  const plan = readImageGenRuntimePlan(db, config);
  if (!plan || plan.slots.length === 0) {
    throw new Error('尚未启用或未完整配置封面生图接口，请先在「后台配置 → 封面生图」完成配置');
  }

  const work = db.select().from(works).where(eq(works.id, workId)).get();
  if (!work) {
    throw new Error('作品不存在');
  }

  const charRows = db
    .select({ name: characters.name })
    .from(characters)
    .where(eq(characters.workId, workId))
    .orderBy(asc(characters.sortOrder))
    .limit(4)
    .all();

  let tags: string[] = [];
  try {
    const parsed = JSON.parse(work.tagsJson);
    if (Array.isArray(parsed)) tags = parsed.filter((t): t is string => typeof t === 'string');
  } catch {
    tags = [];
  }

  const prompt = buildCoverPrompt({
    title: work.title,
    workType: work.workType,
    audience: work.audience,
    tags,
    synopsis: work.synopsis,
    outlineText: work.outlineText,
    characterNames: charRows.map((c) => c.name),
  });

  const jobPromise = (async (): Promise<GeneratedCoverResult> => {
    lastCoverFeedback.delete(key);
    let generated: { bytes: Buffer; ext: 'png' | 'jpg' | 'webp'; mime: string } | null = null;
    let usedSlot: 'primary' | 'fallback' = 'primary';
    let usedModel = '';
    let primaryErrorMsg = '';
    let lastError: unknown = null;

    for (const slotRt of plan.slots) {
      try {
        generated = await requestImageBytes(slotRt, prompt);
        usedSlot = slotRt.slot;
        usedModel = slotRt.modelId;
        break;
      } catch (err) {
        lastError = err;
        const raw = err instanceof Error ? err.message : '';
        const friendly = raw && /[\u4e00-\u9fa5]/.test(raw) ? raw : formatUpstreamErrorMessage(err);
        if (slotRt.slot === 'primary') {
          primaryErrorMsg = friendly;
          console.warn(
            `[封面生图主备切换] work=${workId} 主力 ${slotRt.label} 失败（${friendly}），准备尝试备用通道`,
          );
        } else {
          console.warn(`[封面生图失败] work=${workId} 备用 ${slotRt.label} 失败（${friendly}）`);
        }
      }
    }

    if (!generated) {
      const raw = lastError instanceof Error ? lastError.message : '';
      const friendly = raw && /[\u4e00-\u9fa5]/.test(raw) ? raw : formatUpstreamErrorMessage(lastError);
      if (plan.slots.length > 1 && primaryErrorMsg) {
        throw new Error(`主力与备用生图通道均暂不可用：${friendly}`);
      }
      throw new Error(friendly);
    }

    const fileName = saveCoverImageAtomic(config.coversDir, workId, generated.bytes, generated.ext);
    // 生成完成即顺手预热缩略图与预览 WebP，确保首次打开书架与预览窗直接毫秒命中
    await Promise.all([
      readCoverImageVariant(config.coversDir, fileName, 'thumb'),
      readCoverImageVariant(config.coversDir, fileName, 'preview'),
    ]).catch(() => {});
    const now = new Date().toISOString();

    const latest = db.select().from(works).where(eq(works.id, workId)).get();
    if (!latest) {
      deleteCoverImageFile(config.coversDir, fileName);
      throw new Error('作品已不存在');
    }

    const oldFile = latest.coverImageFile;
    db.update(works)
      .set({
        coverImageFile: fileName,
        coverUpdatedAt: now,
      })
      .where(eq(works.id, workId))
      .run();

    if (oldFile && oldFile !== fileName) {
      deleteCoverImageFile(config.coversDir, oldFile);
    }

    const fallbackNotice =
      usedSlot === 'fallback' && primaryErrorMsg
        ? `主力模型暂不可用，已自动切换至备用模型（${usedModel}）完成绘制`
        : undefined;
    if (fallbackNotice) {
      setCoverFeedback(key, { notice: fallbackNotice });
    } else {
      lastCoverFeedback.delete(key);
    }

    return {
      coverUrl: buildCoverUrl(workId, fileName, now)!,
      coverUpdatedAt: now,
      fileName,
      mime: generated.mime,
      usedSlot,
      usedModel,
      ...(fallbackNotice ? { fallbackNotice } : {}),
    };
  })();

  drainController?.trackJobStart();
  activeCoverJobs.set(key, jobPromise);
  try {
    return await jobPromise;
  } catch (err) {
    const raw = err instanceof Error ? err.message : '';
    const friendly = raw && /[\u4e00-\u9fa5]/.test(raw) ? raw : formatUpstreamErrorMessage(err);
    setCoverFeedback(key, { error: friendly });
    throw err;
  } finally {
    if (activeCoverJobs.get(key) === jobPromise) {
      activeCoverJobs.delete(key);
    }
    drainController?.trackJobEnd();
  }
}

/** 立即在服务端后台启动封面生成，不阻塞请求、关闭弹窗或切换页面绝不中断 */
export function startCoverGenerationBackground(params: {
  db: AppDb;
  config: AppConfig;
  workId: string;
  drainController?: GracefulDrainController;
}): { coverGenerating: true; alreadyRunning: boolean } {
  const { db, config, workId, drainController } = params;
  const key = coverJobKey(config.coversDir, workId);
  if (activeCoverJobs.has(key)) {
    return { coverGenerating: true, alreadyRunning: true };
  }

  const plan = readImageGenRuntimePlan(db, config);
  if (!plan || plan.slots.length === 0) {
    throw new Error('尚未启用或未完整配置封面生图接口，请先在「后台配置 → 封面生图」完成配置');
  }

  const work = db.select().from(works).where(eq(works.id, workId)).get();
  if (!work) {
    throw new Error('作品不存在');
  }

  lastCoverFeedback.delete(key);
  void generateCoverForWork({ db, config, workId, drainController }).catch(() => {
    // 错误已记录到 lastCoverFeedback，供前端轮询读取提示
  });
  return { coverGenerating: true, alreadyRunning: false };
}
