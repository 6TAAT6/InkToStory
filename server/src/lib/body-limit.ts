import type { MiddlewareHandler } from 'hono';
import {
  DEFAULT_EDITOR_JSON_BODY_LIMIT_BYTES,
  DEFAULT_JSON_BODY_LIMIT_BYTES,
  type AppConfig,
} from '../config.js';

/**
 * 面向流式请求体的硬字节上限读取器：
 * 即使客户端未发送 Content-Length（chunked 传输）或伪造较小声明值，
 * 也会在实际接收字节超限时立即中止读取并抛出 BodyTooLargeError（返回 413）。
 */
export class BodyTooLargeError extends Error {
  constructor(message = '请求体体积超过系统上限') {
    super(message);
    this.name = 'BodyTooLargeError';
  }
}

export async function readBoundedRawBody(
  req: Request,
  maxBytes: number,
  errorMessage?: string,
): Promise<Buffer> {
  const declaredLen = Number(req.headers.get('content-length') || 0);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    if (req.body && !req.body.locked) {
      await req.body.cancel().catch(() => {});
    }
    throw new BodyTooLargeError(errorMessage);
  }

  if (!req.body) {
    return Buffer.alloc(0);
  }

  const reader = req.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new BodyTooLargeError(errorMessage);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total);
}

export async function readBoundedFormData(
  req: Request,
  maxBytes: number,
  errorMessage?: string,
): Promise<FormData> {
  const raw = await readBoundedRawBody(req, maxBytes, errorMessage);
  const contentType = req.headers.get('content-type');
  const headers = new Headers();
  if (contentType) headers.set('content-type', contentType);
  const bounded = new Request('http://local.invalid/upload', {
    method: 'POST',
    headers,
    body: new Uint8Array(raw),
  });
  return bounded.formData();
}

export async function readBoundedText(
  req: Request,
  maxBytes: number,
  errorMessage?: string,
): Promise<string> {
  const raw = await readBoundedRawBody(req, maxBytes, errorMessage);
  return raw.toString('utf8');
}

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export const IMPORT_PREVIEW_LIMIT_BYTES = 32 * 1024 * 1024;
export const IMPORT_CONFIRM_LIMIT_BYTES = 40 * 1024 * 1024;
export const CHAT_ATTACHMENT_LIMIT_BYTES = 22 * 1024 * 1024;
export const SUBMISSION_CALLBACK_LIMIT_BYTES = 1 * 1024 * 1024;

export interface BodyLimitRule {
  maxBytes: number;
  message: string;
  /** 路由自身已采用 readBoundedFormData/readBoundedText 流式读取，中间件仅前置校验 Content-Length 避免大文件双倍内存拷贝 */
  routeHandlesStreaming: boolean;
}

const RE_CHAT_ATTACHMENTS = /^\/api\/chat\/(?:works|free\/sessions)\/[^/]+\/attachments$/;
const RE_WORK_DETAIL = /^\/api\/works\/[^/]+$/;
const RE_WORK_VOLUMES = /^\/api\/works\/[^/]+\/volumes$/;
const RE_WORK_VOLUME_DETAIL = /^\/api\/works\/[^/]+\/volumes\/[^/]+$/;
const RE_WORK_CHAPTERS = /^\/api\/works\/[^/]+\/chapters$/;
const RE_WORK_CHAPTER_DETAIL = /^\/api\/works\/[^/]+\/chapters\/[^/]+$/;

/**
 * 精确方法 + 路径分级限体矩阵：
 * - POST /api/works/import/preview：32 MiB
 * - POST /api/works/import/confirm：40 MiB
 * - 小豹与自由对话上传附件：22 MiB
 * - 富文本正文与大纲写入口（PATCH /works/:id、POST/PATCH /volumes、POST/PATCH /chapters）：默认 16 MiB
 * - POST /api/submissions/callback：1 MiB（保留原始正文字节流供 HMAC 验签，绝不重序列化）
 * - 其余全部 /api/* 写接口：默认 5 MiB
 */
export function resolveApiBodyLimit(
  method: string,
  reqPath: string,
  config: AppConfig,
): BodyLimitRule | null {
  const upperMethod = method.toUpperCase();
  if (!BODY_METHODS.has(upperMethod)) {
    return null;
  }

  if (upperMethod === 'POST' && reqPath === '/api/works/import/preview') {
    return {
      maxBytes: IMPORT_PREVIEW_LIMIT_BYTES,
      message: '导入请求体超过 30 MB 上限，请拆分后分批导入',
      routeHandlesStreaming: true,
    };
  }

  if (upperMethod === 'POST' && reqPath === '/api/works/import/confirm') {
    return {
      maxBytes: IMPORT_CONFIRM_LIMIT_BYTES,
      message: '导入数据总量过大，请拆分为多本或精简后再导入',
      routeHandlesStreaming: true,
    };
  }

  if (upperMethod === 'POST' && RE_CHAT_ATTACHMENTS.test(reqPath)) {
    return {
      maxBytes: CHAT_ATTACHMENT_LIMIT_BYTES,
      message: '单个参考附件不能超过 20 MB',
      routeHandlesStreaming: true,
    };
  }

  if (upperMethod === 'POST' && reqPath === '/api/submissions/callback') {
    return {
      maxBytes: SUBMISSION_CALLBACK_LIMIT_BYTES,
      message: '回调请求体超过 1 MB 上限',
      routeHandlesStreaming: true,
    };
  }

  const isEditorRichWrite =
    (upperMethod === 'PATCH' && RE_WORK_DETAIL.test(reqPath)) ||
    (upperMethod === 'POST' && RE_WORK_VOLUMES.test(reqPath)) ||
    (upperMethod === 'PATCH' && RE_WORK_VOLUME_DETAIL.test(reqPath)) ||
    (upperMethod === 'POST' && RE_WORK_CHAPTERS.test(reqPath)) ||
    (upperMethod === 'PATCH' && RE_WORK_CHAPTER_DETAIL.test(reqPath));

  if (isEditorRichWrite) {
    const maxBytes = config.editorJsonBodyLimitBytes ?? DEFAULT_EDITOR_JSON_BODY_LIMIT_BYTES;
    return {
      maxBytes,
      message: '正文或大纲请求体超过系统上限，请拆分后保存',
      routeHandlesStreaming: false,
    };
  }

  const defaultMaxBytes = config.jsonBodyLimitBytes ?? DEFAULT_JSON_BODY_LIMIT_BYTES;
  return {
    maxBytes: defaultMaxBytes,
    message: '请求体体积超过系统上限',
    routeHandlesStreaming: false,
  };
}

/**
 * 统一挂载在 CORS 与 Origin 校验之后、业务路由读体之前的精确分级限体中间件：
 * - 对已申报 Content-Length 超限立即取消流并返回 413；
 * - 对未知长度/流式请求采用零前置缓冲的 TransformStream 透传计数（在下游路由实际消费流时超限即中止，
 *   消除鉴权前全量缓冲与多份内存复制；且对回调等原字节流零重序列化）；
 * - 对导入与附件等自带单次有界读取的路由仅做前置 Content-Length 拦截，由路由内单次流读执行硬上限。
 */
export function createApiBodyLimitMiddleware(config: AppConfig): MiddlewareHandler {
  return async (c, next) => {
    const rule = resolveApiBodyLimit(c.req.method, c.req.path, config);
    if (!rule) {
      await next();
      return;
    }

    const rawReq = c.req.raw;
    const declaredLen = Number(rawReq.headers.get('content-length') || 0);
    if (Number.isFinite(declaredLen) && declaredLen > rule.maxBytes) {
      if (rawReq.body && !rawReq.body.locked) {
        await rawReq.body.cancel().catch(() => {});
      }
      return c.json({ error: rule.message }, 413);
    }

    if (rule.routeHandlesStreaming || !rawReq.body) {
      await next();
      return;
    }

    let totalBytes = 0;
    let exceeded = false;
    const limiter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        totalBytes += chunk.byteLength;
        if (totalBytes > rule.maxBytes) {
          exceeded = true;
          controller.error(new BodyTooLargeError(rule.message));
          return;
        }
        controller.enqueue(chunk);
      },
    });

    const meteredBody = rawReq.body.pipeThrough(limiter);
    const meteredInit: RequestInit & { duplex: 'half' } = {
      method: rawReq.method,
      headers: rawReq.headers,
      body: meteredBody,
      signal: rawReq.signal,
      duplex: 'half',
    };
    c.req.raw = new Request(rawReq.url, meteredInit);

    try {
      await next();
    } catch (err) {
      if (exceeded || err instanceof BodyTooLargeError) {
        return c.json({ error: rule.message }, 413);
      }
      throw err;
    }

    // 兜底：若下游路由对 c.req.json() 等做了 .catch(() => null) 吞掉超限中止错误，仍强制返回 413
    if (exceeded) {
      c.res = new Response(JSON.stringify({ error: rule.message }), {
        status: 413,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
      c.res.headers.set('Content-Type', 'application/json; charset=utf-8');
      c.res.headers.set('Content-Length', String(Buffer.byteLength(JSON.stringify({ error: rule.message }))));
    }
  };
}
