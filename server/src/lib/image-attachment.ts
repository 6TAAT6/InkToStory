import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { AttachmentRef } from '@luobi/shared';

export const MAX_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_ATTACHMENTS_PER_MESSAGE = 6;
export const MAX_IMAGE_DIMENSION = 8192;
export const MAX_IMAGE_PIXELS = 36_000_000;

export type SupportedImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

export const SUPPORTED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

const IMAGE_HINT_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.svg',
  '.bmp',
  '.ico',
  '.heic',
  '.heif',
  '.avif',
  '.tif',
  '.tiff',
]);

const SAFE_IMAGE_FILE_NAME_RE = /^[a-zA-Z0-9_-]+\.(png|jpg|webp|gif)$/;

export interface InspectedImageAttachment {
  mimeType: SupportedImageMime;
  ext: 'png' | 'jpg' | 'webp' | 'gif';
  width: number;
  height: number;
  fileSize: number;
}

/**
 * 通过文件头魔数识别受支持的位图格式（不信任客户端 MIME 与扩展名，天然屏蔽 SVG 脚本等高风险格式）。
 */
export function detectImageFormatByMagic(
  buf: Buffer,
): { mimeType: SupportedImageMime; ext: 'png' | 'jpg' | 'webp' | 'gif' } | null {
  if (buf.length < 12) return null;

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
    return { mimeType: 'image/png', ext: 'png' };
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }

  // GIF: GIF87a / GIF89a
  const gifHead = buf.subarray(0, 6).toString('ascii');
  if (gifHead === 'GIF87a' || gifHead === 'GIF89a') {
    return { mimeType: 'image/gif', ext: 'gif' };
  }

  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }

  return null;
}

/**
 * 判断上传文件是否应走图片校验分支（魔数命中位图、或扩展名/声明 MIME 属于图片类型）。
 */
export function isLikelyImageUpload(fileName: string, declaredMime: string, buf: Buffer): boolean {
  if (detectImageFormatByMagic(buf)) return true;
  const ext = path.extname(fileName || '').toLowerCase();
  if (IMAGE_HINT_EXTENSIONS.has(ext)) return true;
  if ((declaredMime || '').trim().toLowerCase().startsWith('image/')) return true;
  return false;
}

/** 校验 PNG 必需块结构（IHDR -> 至少 1 个非空 IDAT -> IEND，且所有块长不越界）并读取宽高 */
function inspectPngStructure(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 33) return null;
  let offset = 8;
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;

  while (offset + 12 <= buf.length) {
    const chunkLen = buf.readUInt32BE(offset);
    const chunkType = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const nextOffset = dataStart + chunkLen + 4; // +4 CRC
    if (nextOffset > buf.length) return null;

    if (!sawIhdr) {
      if (chunkType !== 'IHDR' || chunkLen !== 13) return null;
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      if (width <= 0 || height <= 0) return null;
      sawIhdr = true;
    } else if (chunkType === 'IDAT') {
      if (chunkLen > 0) sawIdat = true;
    } else if (chunkType === 'IEND') {
      if (chunkLen !== 0) return null;
      sawIend = true;
      break;
    }

    offset = nextOffset;
  }

  if (!sawIhdr || !sawIdat || !sawIend) return null;
  return { width, height };
}

/** 校验 GIF 逻辑屏头、全局色表与图像描述符（0x2C）完整存在，防止仅 12 字节残头通过 */
function inspectGifStructure(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 15) return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (width <= 0 || height <= 0) return null;

  const packed = buf[10]!;
  let offset = 13;
  if (packed & 0x80) {
    const gctSize = 3 * (1 << ((packed & 0x07) + 1));
    offset += gctSize;
  }
  if (offset >= buf.length) return null;

  let sawImageDescriptor = false;
  while (offset < buf.length) {
    const intro = buf[offset]!;
    if (intro === 0x3b) {
      // Trailer
      break;
    }
    if (intro === 0x21) {
      // 扩展块：0x21 <label> [sub-blocks...] 0x00
      offset += 2;
      if (offset >= buf.length) return null;
      while (offset < buf.length) {
        const subLen = buf[offset]!;
        offset += 1;
        if (subLen === 0) break;
        offset += subLen;
        if (offset > buf.length) return null;
      }
      continue;
    }
    if (intro === 0x2c) {
      // 图像描述符：至少 10 字节 + 可选局部色表 + LZW 最小码长 + 至少 1 个数据子块
      if (offset + 10 > buf.length) return null;
      const imgW = buf.readUInt16LE(offset + 5);
      const imgH = buf.readUInt16LE(offset + 7);
      const imgPacked = buf[offset + 9]!;
      offset += 10;
      if (imgW <= 0 || imgH <= 0) return null;
      if (imgPacked & 0x80) {
        const lctSize = 3 * (1 << ((imgPacked & 0x07) + 1));
        offset += lctSize;
      }
      if (offset + 2 > buf.length) return null;
      // LZW minimum code size + 数据子块序列（必须以 0x00 块终止符结束）
      offset += 1;
      let hasDataBlock = false;
      let sawBlockTerminator = false;
      while (offset < buf.length) {
        const subLen = buf[offset]!;
        offset += 1;
        if (subLen === 0) {
          sawBlockTerminator = true;
          break;
        }
        hasDataBlock = true;
        offset += subLen;
        if (offset > buf.length) return null;
      }
      if (!hasDataBlock || !sawBlockTerminator) return null;
      // 校验后续仍存在 GIF Trailer (0x3B)，拒绝截断残帧
      if (buf.indexOf(0x3b, offset) < 0) return null;
      sawImageDescriptor = true;
      break;
    }
    return null;
  }

  return sawImageDescriptor ? { width, height } : null;
}

/** 校验 JPEG 段结构（合法 SOF 帧 + SOS 扫描段 + 非空扫描数据） */
function inspectJpegStructure(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  let width = 0;
  let height = 0;
  let sawSof = false;
  let sawSosWithData = false;

  while (offset + 2 <= buf.length) {
    if (buf[offset] !== 0xff) return null;
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) break;
    const marker = buf[offset]!;
    offset += 1;

    if (marker === 0xd9) break; // EOI
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }
    if (offset + 2 > buf.length) return null;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) return null;

    if (marker === 0xda) {
      // SOS：扫描头之后必须存在实质熵编码字节（拒绝 SOS 后直接 EOI 的空图）
      const scanStart = offset + segLen;
      const scanRemaining = buf.length - scanStart;
      if (scanRemaining >= 3) {
        const startsWithEoi = buf[scanStart] === 0xff && buf[scanStart + 1] === 0xd9;
        if (!startsWithEoi) {
          sawSosWithData = true;
        }
      }
      break;
    }

    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segLen < 8) return null;
      const components = buf[offset + 7]!;
      if (segLen < 8 + components * 3) return null;
      height = buf.readUInt16BE(offset + 3);
      width = buf.readUInt16BE(offset + 5);
      if (width <= 0 || height <= 0) return null;
      sawSof = true;
    }
    offset += segLen;
  }

  if (!sawSof || !sawSosWithData) return null;
  return { width, height };
}

/** 校验 WebP RIFF 容器长度与内部图像块边界（含 VP8 / VP8L / VP8X+子图像块） */
function inspectWebpStructure(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 30) return null;
  const riffSize = buf.readUInt32LE(4);
  if (riffSize < 12 || riffSize + 8 > buf.length) return null;
  const containerEnd = riffSize + 8;

  const firstChunk = buf.subarray(12, 16).toString('ascii');
  const firstChunkLen = buf.readUInt32LE(16);
  const firstChunkEnd = 20 + firstChunkLen;
  if (firstChunkEnd > containerEnd) return null;

  if (firstChunk === 'VP8 ') {
    // VP8 关键帧：10 字节帧头后还需有实质位流载荷，且帧标签 bit0 必须为 0（关键帧）
    if (firstChunkLen < 12) return null;
    if ((buf[20]! & 0x01) !== 0) return null;
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (firstChunk === 'VP8L') {
    if (firstChunkLen < 5 || buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (firstChunk === 'VP8X') {
    if (firstChunkLen !== 10 || firstChunkEnd > containerEnd) return null;
    const width = 1 + buf.readUIntLE(24, 3);
    const height = 1 + buf.readUIntLE(27, 3);
    if (width <= 0 || height <= 0) return null;

    // VP8X 后面必须存在实际图像块（VP8 / VP8L / ANMF）且不越界
    let offset = firstChunkEnd + (firstChunkLen % 2);
    let sawImageChunk = false;
    while (offset + 8 <= containerEnd) {
      const subFourCC = buf.subarray(offset, offset + 4).toString('ascii');
      const subLen = buf.readUInt32LE(offset + 4);
      const subEnd = offset + 8 + subLen;
      if (subEnd > containerEnd) return null;
      if (
        (subFourCC === 'VP8 ' || subFourCC === 'VP8L' || subFourCC === 'ANMF') &&
        subLen >= 5
      ) {
        sawImageChunk = true;
      }
      offset = subEnd + (subLen % 2);
    }
    return sawImageChunk ? { width, height } : null;
  }

  return null;
}

/**
 * 严格校验图片附件的格式、结构完整性、大小与尺寸，返回标准化元数据。
 */
export function validateAndInspectImageAttachment(
  fileName: string,
  buf: Buffer,
): InspectedImageAttachment {
  if (buf.length === 0) {
    throw new Error('图片内容为空，请重新截图或选择有效图片');
  }
  if (buf.length > MAX_IMAGE_ATTACHMENT_BYTES) {
    throw new Error('单张图片不能超过 10 MB，请压缩或裁剪后再上传');
  }
  const extLower = path.extname(fileName || '').toLowerCase();
  if (extLower === '.svg') {
    throw new Error('暂不支持 SVG 矢量图，请上传 PNG、JPG、WebP 或 GIF 格式的截图');
  }
  const magic = detectImageFormatByMagic(buf);
  if (!magic) {
    throw new Error('仅支持 PNG、JPG、WebP 或 GIF 格式的图片或截图，请检查文件是否损坏');
  }

  let dims: { width: number; height: number } | null = null;
  if (magic.ext === 'png') dims = inspectPngStructure(buf);
  else if (magic.ext === 'jpg') dims = inspectJpegStructure(buf);
  else if (magic.ext === 'gif') dims = inspectGifStructure(buf);
  else if (magic.ext === 'webp') dims = inspectWebpStructure(buf);

  if (!dims) {
    throw new Error('图片文件结构不完整或已损坏，请重新截图或另存为标准 PNG/JPG 后再上传');
  }
  if (
    dims.width > MAX_IMAGE_DIMENSION ||
    dims.height > MAX_IMAGE_DIMENSION ||
    dims.width * dims.height > MAX_IMAGE_PIXELS
  ) {
    throw new Error(`图片分辨率过高（${dims.width}×${dims.height}），请裁剪或缩放至 8192 像素以内再上传`);
  }

  return {
    mimeType: magic.mimeType,
    ext: magic.ext,
    width: dims.width,
    height: dims.height,
    fileSize: buf.length,
  };
}

/** 保守估算单张图片占用的视觉输入 token（按 512 瓦片阶梯计算，不做过低封顶以保护小上下文窗口） */
export function estimateImageTokens(width: number, height: number): number {
  const safeW = Math.max(1, width || 1024);
  const safeH = Math.max(1, height || 1024);
  const longest = Math.max(safeW, safeH);
  const scaledW = longest > 2048 ? Math.round((safeW * 2048) / longest) : safeW;
  const scaledH = longest > 2048 ? Math.round((safeH * 2048) / longest) : safeH;
  const tiles = Math.ceil(scaledW / 512) * Math.ceil(scaledH / 512);
  return Math.min(2805, Math.max(256, 85 + tiles * 170));
}

export function resolveSafeAttachmentPath(attachmentsDir: string, filePath: string): string | null {
  if (!filePath || !SAFE_IMAGE_FILE_NAME_RE.test(filePath)) return null;
  const root = path.resolve(attachmentsDir);
  const target = path.resolve(root, filePath);
  if (!target.startsWith(root + path.sep)) return null;
  return target;
}

export function saveImageAttachmentFile(
  attachmentsDir: string,
  attachmentId: string,
  ext: 'png' | 'jpg' | 'webp' | 'gif',
  buf: Buffer,
): string {
  const safeName = `${attachmentId}.${ext}`;
  const fullPath = resolveSafeAttachmentPath(attachmentsDir, safeName);
  if (!fullPath) {
    throw new Error('图片附件文件名不合法');
  }
  fs.mkdirSync(attachmentsDir, { recursive: true });
  const tmpPath = `${fullPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, buf);
    fs.renameSync(tmpPath, fullPath);
    return safeName;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // 忽略清理临时文件异常
    }
    throw err;
  }
}

export type ImageAttachmentVariant = 'original' | 'thumb' | 'preview';

const IMAGE_ATTACHMENT_VARIANT_SPECS: Record<
  Exclude<ImageAttachmentVariant, 'original'>,
  { width: number; height: number; quality: number }
> = {
  thumb: { width: 320, height: 320, quality: 78 },
  preview: { width: 1440, height: 1440, quality: 84 },
};

interface CachedAttachmentImage {
  bytes: Buffer;
  mime: string;
}

const ATTACHMENT_VARIANT_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const attachmentVariantCache = new Map<string, CachedAttachmentImage>();
let attachmentVariantCacheBytes = 0;
const inFlightAttachmentVariantBuilds = new Map<string, Promise<CachedAttachmentImage | null>>();
/** 每个原图绝对路径对应的单调删除代次，防止删除后在途转码回写磁盘与内存缓存 */
const attachmentFileGeneration = new Map<string, number>();

function getAttachmentGeneration(origFullPath: string): number {
  return attachmentFileGeneration.get(origFullPath) ?? 0;
}

function bumpAttachmentGeneration(origFullPath: string): void {
  const next = getAttachmentGeneration(origFullPath) + 1;
  attachmentFileGeneration.set(origFullPath, next);
  if (attachmentFileGeneration.size > 4096) {
    const oldest = attachmentFileGeneration.keys().next().value;
    if (oldest) attachmentFileGeneration.delete(oldest);
  }
}

function evictAttachmentVariantCacheKey(key: string): void {
  const prev = attachmentVariantCache.get(key);
  if (prev) {
    attachmentVariantCacheBytes -= prev.bytes.length;
    attachmentVariantCache.delete(key);
  }
}

function putAttachmentVariantCache(key: string, entry: CachedAttachmentImage): void {
  evictAttachmentVariantCacheKey(key);
  if (entry.bytes.length > ATTACHMENT_VARIANT_CACHE_MAX_BYTES / 2) return;
  attachmentVariantCache.set(key, entry);
  attachmentVariantCacheBytes += entry.bytes.length;
  while (attachmentVariantCacheBytes > ATTACHMENT_VARIANT_CACHE_MAX_BYTES && attachmentVariantCache.size > 0) {
    const oldestKey = attachmentVariantCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = attachmentVariantCache.get(oldestKey);
    attachmentVariantCache.delete(oldestKey);
    if (oldest) attachmentVariantCacheBytes -= oldest.bytes.length;
  }
}

function derivedAttachmentFileName(filePath: string, variant: Exclude<ImageAttachmentVariant, 'original'>): string {
  const dotIdx = filePath.lastIndexOf('.');
  const stem = dotIdx > 0 ? filePath.slice(0, dotIdx) : filePath;
  return `${stem}__${variant}.webp`;
}

export function parseImageAttachmentVariant(raw: string | undefined): ImageAttachmentVariant {
  if (raw === 'thumb' || raw === 'preview') return raw;
  return 'original';
}

export function readImageAttachmentFile(attachmentsDir: string, filePath: string): Buffer | null {
  const fullPath = resolveSafeAttachmentPath(attachmentsDir, filePath);
  if (!fullPath || !fs.existsSync(fullPath)) return null;
  try {
    return fs.readFileSync(fullPath);
  } catch {
    return null;
  }
}

/**
 * 读取指定尺寸档位的聊天截图附件（original / thumb / preview）：
 * - original 返回无损原图（默认行为，完全兼容现有调用）；
 * - preview 遇到多帧动态 GIF 时直接复用原图以保留动画；
 * - thumb / preview 优先命中内存 LRU 或磁盘 WebP 派生图，缺失时单飞转码落盘，并在每个落盘/入缓存节点核验删除代次与原图存续，防止删图后在途任务回写残留。
 */
export async function readImageAttachmentVariant(
  attachmentsDir: string,
  filePath: string,
  originalMime: string,
  variant: ImageAttachmentVariant = 'original',
): Promise<CachedAttachmentImage | null> {
  const origFullPath = resolveSafeAttachmentPath(attachmentsDir, filePath);
  if (!origFullPath || !fs.existsSync(origFullPath)) return null;

  if (variant === 'original') {
    const bytes = readImageAttachmentFile(attachmentsDir, filePath);
    return bytes ? { bytes, mime: originalMime || 'image/png' } : null;
  }

  const derivedName = derivedAttachmentFileName(filePath, variant);
  const derivedPath = resolveSafeAttachmentPath(attachmentsDir, derivedName);
  if (!derivedPath) return null;

  const cached = attachmentVariantCache.get(derivedPath);
  if (cached) {
    attachmentVariantCache.delete(derivedPath);
    attachmentVariantCache.set(derivedPath, cached);
    return cached;
  }

  if (fs.existsSync(derivedPath)) {
    try {
      const diskBytes = fs.readFileSync(derivedPath);
      const entry: CachedAttachmentImage = { bytes: diskBytes, mime: 'image/webp' };
      putAttachmentVariantCache(derivedPath, entry);
      return entry;
    } catch {
      // 回退重建
    }
  }

  const inFlight = inFlightAttachmentVariantBuilds.get(derivedPath);
  if (inFlight) return inFlight;

  const startGen = getAttachmentGeneration(origFullPath);
  const isStillValid = () =>
    getAttachmentGeneration(origFullPath) === startGen && fs.existsSync(origFullPath);

  const buildPromise = (async (): Promise<CachedAttachmentImage | null> => {
    const origBytes = readImageAttachmentFile(attachmentsDir, filePath);
    if (!origBytes || !isStillValid()) return null;

    // 预览档位遇到多帧动态图（如 GIF）直接复用原图，保留动画后续帧
    if (variant === 'preview' && originalMime === 'image/gif') {
      try {
        const meta = await sharp(origBytes, { animated: true }).metadata();
        if ((meta.pages ?? 1) > 1) {
          if (!isStillValid()) return null;
          return { bytes: origBytes, mime: 'image/gif' };
        }
      } catch {
        // 无法读取帧数时继续常规处理
      }
    }

    const spec = IMAGE_ATTACHMENT_VARIANT_SPECS[variant];
    try {
      const webpBytes = await sharp(origBytes)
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

      if (originalMime === 'image/webp' && webpBytes.length >= origBytes.length) {
        return { bytes: origBytes, mime: 'image/webp' };
      }

      // 异步原子落盘，并在写前/改名前/入缓存前三重校验删除代次与原图存续，防止删除与转码交错造成残留
      const tmpPath = `${derivedPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
      try {
        await fs.promises.writeFile(tmpPath, webpBytes, { mode: 0o600 });
        if (!isStillValid()) {
          await fs.promises.unlink(tmpPath).catch(() => {});
          return null;
        }
        await fs.promises.rename(tmpPath, derivedPath);
        if (!isStillValid()) {
          await fs.promises.unlink(derivedPath).catch(() => {});
          evictAttachmentVariantCacheKey(derivedPath);
          return null;
        }
      } catch {
        await fs.promises.unlink(tmpPath).catch(() => {});
        if (!isStillValid()) {
          evictAttachmentVariantCacheKey(derivedPath);
          return null;
        }
      }

      if (!isStillValid()) {
        await fs.promises.unlink(derivedPath).catch(() => {});
        evictAttachmentVariantCacheKey(derivedPath);
        return null;
      }
      const entry: CachedAttachmentImage = { bytes: webpBytes, mime: 'image/webp' };
      putAttachmentVariantCache(derivedPath, entry);
      return entry;
    } catch {
      if (!isStillValid()) return null;
      return { bytes: origBytes, mime: originalMime || 'image/png' };
    }
  })();

  inFlightAttachmentVariantBuilds.set(derivedPath, buildPromise);
  try {
    return await buildPromise;
  } finally {
    if (inFlightAttachmentVariantBuilds.get(derivedPath) === buildPromise) {
      inFlightAttachmentVariantBuilds.delete(derivedPath);
    }
  }
}

export function warmImageAttachmentThumbInBackground(
  attachmentsDir: string,
  filePath: string,
  originalMime: string,
): void {
  void readImageAttachmentVariant(attachmentsDir, filePath, originalMime, 'thumb').catch(() => {});
}

export function deleteImageAttachmentFile(attachmentsDir: string, filePath: string): void {
  const origFullPath = resolveSafeAttachmentPath(attachmentsDir, filePath);
  if (origFullPath) {
    bumpAttachmentGeneration(origFullPath);
  }
  const candidates = [
    filePath,
    derivedAttachmentFileName(filePath, 'thumb'),
    derivedAttachmentFileName(filePath, 'preview'),
  ];
  for (const name of candidates) {
    const fullPath = resolveSafeAttachmentPath(attachmentsDir, name);
    if (!fullPath) continue;
    inFlightAttachmentVariantBuilds.delete(fullPath);
    evictAttachmentVariantCacheKey(fullPath);
    try {
      fs.unlinkSync(fullPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT') {
        console.warn(`[清理截图附件失败] file=${name} code=${code ?? 'unknown'}`);
      }
    }
  }
}

export function buildImageAttachmentUrl(attachmentId: string): string {
  return `/api/chat/attachments/${encodeURIComponent(attachmentId)}/content`;
}

export function sanitizeImageFileName(rawName: string | undefined, ext: string): string {
  const base = path.basename((rawName || '').trim());
  if (!base || base === '.' || base === '..') {
    return `截图.${ext}`;
  }
  return base.slice(0, 120);
}

export function toAttachmentRefDTO(row: {
  id: string;
  kind?: string | null;
  fileName: string;
  wordCount: number;
  mimeType?: string | null;
  fileSize?: number | null;
  width?: number | null;
  height?: number | null;
}): AttachmentRef {
  if (row.kind === 'image') {
    return {
      id: row.id,
      fileName: row.fileName,
      wordCount: 0,
      kind: 'image',
      mimeType: row.mimeType || 'image/png',
      fileSize: row.fileSize ?? 0,
      ...(row.width && row.width > 0 ? { width: row.width } : {}),
      ...(row.height && row.height > 0 ? { height: row.height } : {}),
      url: buildImageAttachmentUrl(row.id),
    };
  }
  return {
    id: row.id,
    fileName: row.fileName,
    wordCount: row.wordCount,
    kind: 'document',
  };
}
