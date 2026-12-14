import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { MiddlewareHandler } from 'hono';
import {
  isCompressibleContentType,
  mergeVaryHeader,
  negotiateEncoding,
  type ContentEncodingName,
} from './static-cache.js';

const brotliCompressAsync = promisify(zlib.brotliCompress);
const gzipAsync = promisify(zlib.gzip);

const AVAILABLE_API_ENCODINGS: ReadonlySet<ContentEncodingName> = new Set([
  'br',
  'gzip',
  'identity',
]);

export interface ApiCompressionOptions {
  /** 启用动态压缩的最小字节阈值，默认 1024 字节 */
  thresholdBytes?: number;
  /** 单响应允许动态压缩的最大字节数护栏，默认 16 MiB */
  maxCompressBytes?: number;
}

const DEFAULT_THRESHOLD_BYTES = 1024;
const DEFAULT_MAX_COMPRESS_BYTES = 16 * 1024 * 1024;

function hasNoTransformDirective(cacheControl: string | null): boolean {
  if (!cacheControl) return false;
  return /(?:^|,)\s*no-transform\s*(?:,|$)/i.test(cacheControl);
}

/**
 * 动态 API 响应压缩中间件：
 * - 仅对可证明有界的完整 JSON/文本响应（同步由 c.json/c.text 构造，或携带明确 Content-Length）按 Accept-Encoding 启用 br/gzip；
 * - 绝对跳过 text/event-stream（SSE）、Content-Disposition 下载、206/Range、no-transform、HEAD/204/304、已有 Content-Encoding 及未知流（严禁对未知流调 arrayBuffer()）；
 * - 压缩后自动更新 Content-Length、合并 Vary: Accept-Encoding，并移除过时强 ETag。
 */
export function createApiCompressionMiddleware(
  options: ApiCompressionOptions = {},
): MiddlewareHandler {
  const thresholdBytes = options.thresholdBytes ?? DEFAULT_THRESHOLD_BYTES;
  const maxCompressBytes = options.maxCompressBytes ?? DEFAULT_MAX_COMPRESS_BYTES;

  return async (c, next) => {
    // HEAD 或携带 Range 的范围请求直接跳过动态压缩
    if (c.req.method.toUpperCase() === 'HEAD' || c.req.header('range') !== undefined) {
      await next();
      return;
    }

    // 捕获本次请求内通过 Hono c.json / c.text 同步构造的完整字节体，避免对未知流调用 arrayBuffer()，
    // 同时避免对大 JSON 响应重复执行两次 JSON.stringify
    const captureBox: { current: { res: Response; bytes: Buffer } | null } = { current: null };
    const origBody = c.body.bind(c);
    const origText = c.text.bind(c);

    c.json = ((data: unknown, arg?: unknown, headers?: Record<string, string | string[]>) => {
      const serialized = JSON.stringify(data);
      const bytes = Buffer.from(serialized ?? 'null', 'utf8');
      const nextHeaders: Record<string, string | string[]> = headers ? { ...headers } : {};
      const hasContentType =
        Object.keys(nextHeaders).some((k) => k.toLowerCase() === 'content-type') ||
        (typeof arg === 'object' &&
          arg !== null &&
          'headers' in arg &&
          Boolean((arg as { headers?: Record<string, unknown> }).headers) &&
          Object.keys((arg as { headers: Record<string, unknown> }).headers).some(
            (k) => k.toLowerCase() === 'content-type',
          ));
      if (!hasContentType) {
        nextHeaders['Content-Type'] = 'application/json';
      }
      const hasContentLength = Object.keys(nextHeaders).some(
        (k) => k.toLowerCase() === 'content-length',
      );
      if (!hasContentLength) {
        nextHeaders['Content-Length'] = String(bytes.byteLength);
      }
      const resp = (origBody as (...a: unknown[]) => Response)(
        serialized ?? 'null',
        arg,
        nextHeaders,
      );
      captureBox.current = { res: resp, bytes };
      return resp;
    }) as typeof c.json;

    c.text = ((text: string, arg?: unknown, headers?: Record<string, string | string[]>) => {
      const resp = (origText as (...a: unknown[]) => Response)(text, arg, headers);
      if (typeof text === 'string') {
        captureBox.current = { res: resp, bytes: Buffer.from(text, 'utf8') };
      }
      return resp;
    }) as typeof c.text;

    await next();

    const res = c.res;
    if (!res) return;

    const status = res.status;
    if (status < 200 || status === 204 || status === 206 || status === 304) {
      return;
    }

    const existingEncoding = res.headers.get('content-encoding');
    if (existingEncoding && existingEncoding.trim().toLowerCase() !== 'identity') {
      return;
    }

    if (res.headers.has('content-disposition') || res.headers.has('content-range')) {
      return;
    }

    if (hasNoTransformDirective(res.headers.get('cache-control'))) {
      return;
    }

    const contentType = res.headers.get('content-type');
    if (!isCompressibleContentType(contentType)) {
      return;
    }

    const acceptEncoding = c.req.header('accept-encoding');
    const selected = negotiateEncoding(acceptEncoding, AVAILABLE_API_ENCODINGS);

    // 定位可证明有界的完整响应字节：
    // 1. 优先复用同步构造的 c.json/c.text 捕获字节（零二次读取、零未知流风险）；
    // 2. 否则仅在响应明确携带有限 Content-Length 且位于 [threshold, max] 时读取；
    // 3. 未知流（无 Content-Length 且非同步构造）一律跳过，绝不调用 arrayBuffer()。
    let rawBytes: Buffer | null = null;
    let consumedOriginalBody = false;
    const captured = captureBox.current;
    if (captured && captured.res === res) {
      rawBytes = captured.bytes;
    } else {
      const clHeader = res.headers.get('content-length');
      if (clHeader === null) {
        return;
      }
      const declaredLen = Number(clHeader.trim());
      if (
        !Number.isInteger(declaredLen) ||
        declaredLen < thresholdBytes ||
        declaredLen > maxCompressBytes
      ) {
        return;
      }
      if (!selected || selected === 'identity') {
        const mergedVary = mergeVaryHeader(res.headers.get('vary'), 'Accept-Encoding');
        c.header('Vary', mergedVary);
        return;
      }
      rawBytes = Buffer.from(await res.arrayBuffer());
      consumedOriginalBody = true;
    }

    if (!rawBytes || rawBytes.byteLength < thresholdBytes || rawBytes.byteLength > maxCompressBytes) {
      if (consumedOriginalBody && rawBytes) {
        c.res = new Response(new Uint8Array(rawBytes), {
          status: res.status,
          statusText: res.statusText,
          headers: new Headers(res.headers),
        });
        c.res.headers.set('Content-Length', String(rawBytes.byteLength));
      }
      return;
    }

    if (!selected || selected === 'identity') {
      const mergedVary = mergeVaryHeader(res.headers.get('vary'), 'Accept-Encoding');
      c.header('Vary', mergedVary);
      return;
    }

    const compressed =
      selected === 'br'
        ? await brotliCompressAsync(rawBytes, {
            params: {
              [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
              [zlib.constants.BROTLI_PARAM_SIZE_HINT]: rawBytes.byteLength,
            },
          })
        : await gzipAsync(rawBytes, { level: 6 });

    const mergedVary = mergeVaryHeader(res.headers.get('vary'), 'Accept-Encoding');

    // 若压缩后体积未缩小，保留未压缩正文；若已消费原响应体必须重建 Response 避免返回已消费流
    if (compressed.byteLength >= rawBytes.byteLength) {
      if (consumedOriginalBody) {
        c.res = new Response(new Uint8Array(rawBytes), {
          status: res.status,
          statusText: res.statusText,
          headers: new Headers(res.headers),
        });
        c.res.headers.set('Content-Length', String(rawBytes.byteLength));
        c.res.headers.set('Vary', mergedVary);
      } else {
        c.header('Vary', mergedVary);
      }
      return;
    }

    const existingEtag = res.headers.get('etag');
    const hasStrongEtag = Boolean(
      existingEtag &&
        !existingEtag.trim().startsWith('W/') &&
        !existingEtag.trim().startsWith('w/'),
    );

    const nextHeaders = new Headers(res.headers);
    c.res = new Response(new Uint8Array(compressed), {
      status: res.status,
      statusText: res.statusText,
      headers: nextHeaders,
    });

    // 注意：Hono Context 的 `set res` 会在赋值时把旧响应头（含压缩前的 Content-Length、旧强 ETag、旧 Vary）
    // 回写覆盖到新 Response 上，因此必须在赋值之后再次写入压缩后的真实响应头并删除过时强 ETag。
    c.res.headers.set('Content-Encoding', selected);
    c.res.headers.set('Content-Length', String(compressed.byteLength));
    c.res.headers.set('Vary', mergedVary);
    if (hasStrongEtag) {
      c.res.headers.delete('etag');
    }
  };
}
