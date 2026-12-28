import type {
  AgentActionItemDTO,
  AgentDeleteDecisionResponseDTO,
  AgentUndoResponseDTO,
  AgentWorkChangeScope,
  AttachmentRef,
  ChatRunStatus,
  ChatStopResponseDTO,
  FreeChatMessageDTO,
  FreeChatSessionDTO,
  WebSearchConfigDTO,
  WebSearchProvider,
  WebSearchSourceDTO,
  WebSearchStatusDTO,
  WebSearchTestResultDTO,
  WorkCoverStatusDTO,
  WorkExportRequestDTO,
} from '@luobi/shared';
import {
  getViewCacheToken,
  invalidateAuthSession,
  isViewCacheTokenValid,
  type ViewCacheSessionToken,
} from './view-cache';

export class ApiError extends Error {
  status: number;
  code?: string;
  data?: unknown;

  constructor(message: string, status: number, code?: string, data?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

/** 判定是否为请求主动中止异常（切章、离页、取消轮询时静默忽略） */
export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

/** 为作品封面接口附加场景尺寸档位（书架用 thumb 约 20KB WebP，弹窗预览用 preview 约 90KB WebP；下载仍取无损原图） */
export function withCoverVariant(coverUrl: string, variant: 'thumb' | 'preview'): string {
  const sep = coverUrl.includes('?') ? '&' : '?';
  return `${coverUrl}${sep}size=${variant}`;
}

/**
 * 轻量查询作品封面生成状态：
 * 优先请求冻结契约路径 GET /api/works/:workId/cover/status（避免回传整书大纲与全章目录）；
 * 切槽回退旧后端遇到 404 时自动兜底 GET /api/works/:workId。
 */
export async function getWorkCoverStatus(
  workId: string,
  signal?: AbortSignal,
): Promise<WorkCoverStatusDTO> {
  try {
    const res = await apiFetch<WorkCoverStatusDTO>(`/api/works/${workId}/cover/status`, {
      signal,
    });
    return {
      coverUrl: res.coverUrl ?? null,
      coverGenerating: Boolean(res.coverGenerating),
      coverError: res.coverError ?? null,
      coverNotice: res.coverNotice ?? null,
    };
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      const fallback = await apiFetch<{ work: Partial<WorkCoverStatusDTO> }>(
        `/api/works/${workId}`,
        { signal },
      );
      return {
        coverUrl: fallback.work.coverUrl ?? null,
        coverGenerating: Boolean(fallback.work.coverGenerating),
        coverError: fallback.work.coverError ?? null,
        coverNotice: fallback.work.coverNotice ?? null,
      };
    }
    throw err;
  }
}

type ServerBuildListener = (buildId: string) => void;
const serverBuildListeners = new Set<ServerBuildListener>();

/** 订阅服务端响应头中的构建标识，业务请求命中新版时零额外开销立即触发版本核对 */
export function subscribeServerBuildId(listener: ServerBuildListener): () => void {
  serverBuildListeners.add(listener);
  return () => {
    serverBuildListeners.delete(listener);
  };
}

type UnauthorizedListener = (info: { path: string; token: ViewCacheSessionToken }) => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();

/** 订阅受保护业务接口返回 401 时的统一会话失效通知 */
export function subscribeUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

function isAuthActionPath(path: string): boolean {
  const pathname = path.split('?')[0] || path;
  return (
    pathname === '/api/auth/login' ||
    pathname === '/api/auth/logout' ||
    pathname === '/api/auth/change-password'
  );
}

function notifyUnauthorizedIfCurrentSession(
  path: string,
  reqToken: ViewCacheSessionToken | null,
): void {
  if (isAuthActionPath(path)) return;
  // 仅当请求发起时绑定了有效会话且当前会话仍为该会话时触发，排除未登录探测与早先会话迟到的 401
  if (!reqToken || !isViewCacheTokenValid(reqToken)) return;
  // 先立即作废缓存与会话令牌，确保同步切页也不会再读到旧缓存
  invalidateAuthSession();
  for (const fn of unauthorizedListeners) {
    try {
      fn({ path, token: reqToken });
    } catch {
      // 忽略监听异常，保持原始 401 ApiError 抛出
    }
  }
}

function notifyServerBuildHeader(resp: Response): void {
  const buildId = resp.headers.get('X-App-Build-Id')?.trim();
  if (!buildId) return;
  for (const fn of serverBuildListeners) {
    try {
      fn(buildId);
    } catch {
      // 忽略版本监听回调异常，绝不干扰正常业务请求
    }
  }
}

export async function apiFetch<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const reqToken = getViewCacheToken();
  const headers = new Headers(options.headers || {});
  if (!(options.body instanceof FormData) && options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const resp = await fetch(path, {
    ...options,
    headers,
    credentials: 'include',
  });
  notifyServerBuildHeader(resp);
  // 收到 401 响应头立即按发起时会话令牌作废缓存并通知认证层，防止响应体延迟或读取中断时仍可读旧缓存
  if (resp.status === 401) {
    notifyUnauthorizedIfCurrentSession(path, reqToken);
  }

  const text = await resp.text();
  let data: Record<string, unknown> | null = null;
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      data = null;
    }
  }

  if (!resp.ok) {
    const msg =
      (typeof data?.error === 'string' && data.error) ||
      (resp.status === 401
        ? '登录状态已失效，请重新登录'
        : resp.status === 403
          ? '没有操作权限'
          : `请求失败（状态码 ${resp.status}）`);
    throw new ApiError(
      msg,
      resp.status,
      typeof data?.code === 'string' ? data.code : undefined,
      data,
    );
  }

  return (data ?? {}) as T;
}

export interface StreamChatEvent {
  type:
    | 'meta'
    | 'snapshot'
    | 'reasoning'
    | 'text'
    | 'retry'
    | 'tool_start'
    | 'tool_end'
    | 'work_changed'
    | 'tool_fallback'
    | 'search_status'
    | 'sources'
    | 'error'
    | 'done';
  runId?: string;
  workId?: string;
  sessionId?: string;
  status?: ChatRunStatus | 'searching' | 'done' | 'error' | 'fallback';
  query?: string;
  count?: number;
  webSearchActive?: boolean;
  sources?: WebSearchSourceDTO[];
  seq?: number;
  userMessageId?: string;
  assistantMessageId?: string;
  action?: AgentActionItemDTO | string;
  agentActions?: AgentActionItemDTO[];
  runningTool?: { toolCallId: string; toolName: string; label: string } | null;
  retryNotice?: string | null;
  toolFallbackMessage?: string | null;
  reasoningText?: string;
  contentText?: string;
  toolCallId?: string;
  toolName?: string;
  label?: string;
  scopes?: AgentWorkChangeScope[];
  chapterIds?: string[];
  entityIds?: string[];
  changedScopes?: AgentWorkChangeScope[];
  changedChapterIds?: string[];
  changedEntityIds?: string[];
  modelConfigId?: string;
  modelDisplayName?: string;
  contextPreview?: string[];
  estimatedInputTokens?: number;
  delta?: string;
  attempt?: number;
  maxRetries?: number;
  delayMs?: number;
  resuming?: boolean;
  resetReasoning?: boolean;
  message?: string;
  saved?: boolean;
  aborted?: boolean;
  hadError?: boolean;
  completed?: boolean;
  truncated?: boolean;
  finishReason?: string;
  errorMessage?: string | null;
}

export interface StreamChatSummary {
  receivedDone: boolean;
  saved: boolean;
  aborted: boolean;
  hadError: boolean;
  completed?: boolean;
  truncated?: boolean;
  finishReason?: string;
  errorMessage?: string | null;
}

const CLIENT_STREAM_MAX_RETRIES = 5;
const CLIENT_STREAM_RETRY_DELAYS_MS = [1000, 2000, 3500, 5000, 8000];
const RETRYABLE_CLIENT_HTTP = new Set([408, 429, 502, 503, 504]);

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function streamSsePost(
  url: string,
  payload: Record<string, unknown>,
  onEvent: (event: StreamChatEvent) => void,
  signal?: AbortSignal,
  options?: {
    emitErrorOnUnexpectedClose?: boolean;
    maxRetries?: number;
    unexpectedCloseMessage?: string;
  },
): Promise<StreamChatSummary> {
  let resp: Response | null = null;
  let lastFetchError: unknown = null;
  const maxRetries = options?.maxRetries ?? CLIENT_STREAM_MAX_RETRIES;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      return { receivedDone: false, saved: false, aborted: true, hadError: false };
    }
    try {
      const reqToken = getViewCacheToken();
      const candidate = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(payload),
        signal,
      });

      if (candidate.ok) {
        notifyServerBuildHeader(candidate);
        resp = candidate;
        break;
      }

      if (candidate.status === 401) {
        notifyUnauthorizedIfCurrentSession(url, reqToken);
      }

      if (RETRYABLE_CLIENT_HTTP.has(candidate.status) && attempt < maxRetries) {
        if (candidate.status === 429) {
          const errBody429 = (await candidate.clone().json().catch(() => null)) as {
            error?: string;
            code?: string;
          } | null;
          // 服务端明确返回的业务并发限额（CONCURRENCY_LIMIT）立即反馈给用户，不做无意义的 20 秒反复重试
          if (errBody429?.code === 'CONCURRENCY_LIMIT') {
            throw new ApiError(
              errBody429.error || '同时进行中的任务已达上限，请稍后再试',
              429,
              errBody429.code,
              errBody429,
            );
          }
        }
        const nextAttempt = attempt + 1;
        const delayMs = CLIENT_STREAM_RETRY_DELAYS_MS[attempt] ?? 5000;
        onEvent({
          type: 'retry',
          attempt: nextAttempt,
          maxRetries,
          delayMs,
          message: `网络连接波动（状态码 ${candidate.status}），正在第 ${nextAttempt}/${maxRetries} 次重连…`,
        });
        const okToContinue = await waitWithSignal(delayMs, signal);
        if (!okToContinue) {
          return { receivedDone: false, saved: false, aborted: true, hadError: false };
        }
        continue;
      }

      const errBody = (await candidate.json().catch(() => ({}))) as Record<string, unknown>;
      throw new ApiError(
        (typeof errBody.error === 'string' && errBody.error) || `发送失败（状态码 ${candidate.status}）`,
        candidate.status,
        typeof errBody.code === 'string' ? errBody.code : undefined,
        errBody,
      );
    } catch (err) {
      if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return { receivedDone: false, saved: false, aborted: true, hadError: false };
      }
      if (err instanceof ApiError) {
        throw err;
      }
      lastFetchError = err;
      if (attempt < maxRetries) {
        const nextAttempt = attempt + 1;
        const delayMs = CLIENT_STREAM_RETRY_DELAYS_MS[attempt] ?? 5000;
        onEvent({
          type: 'retry',
          attempt: nextAttempt,
          maxRetries,
          delayMs,
          message: `网络连接不稳定，正在第 ${nextAttempt}/${maxRetries} 次重新连接服务器…`,
        });
        const okToContinue = await waitWithSignal(delayMs, signal);
        if (!okToContinue) {
          return { receivedDone: false, saved: false, aborted: true, hadError: false };
        }
        continue;
      }
    }
  }

  if (!resp) {
    throw new ApiError(
      maxRetries <= 0
        ? '网络连接失败，本次未自动重发，请稍后刷新查看历史消息'
        : lastFetchError instanceof Error && lastFetchError.message
          ? `连续重连 ${maxRetries} 次仍无法连接服务器，请检查网络后重试`
          : '网络连接失败，请稍后重试',
      0,
    );
  }

  if (!resp.body) {
    throw new ApiError('服务端未返回流式响应', 500);
  }

  return consumeSseResponse(resp.body, onEvent, signal, {
    emitErrorOnUnexpectedClose: options?.emitErrorOnUnexpectedClose ?? true,
    unexpectedCloseMessage:
      options?.unexpectedCloseMessage ??
      '与服务器的流式连接意外中断（可能因网络抖动或服务更新），已保留收到的内容，可点「接着续写」继续完成',
  });
}

async function consumeSseResponse(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: StreamChatEvent) => void,
  signal: AbortSignal | undefined,
  options: { emitErrorOnUnexpectedClose: boolean; unexpectedCloseMessage: string },
): Promise<StreamChatSummary> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let receivedDone = false;
  let saved = false;
  let aborted = false;
  let hadError = false;
  let completed: boolean | undefined;
  let truncated: boolean | undefined;
  let finishReason: string | undefined;
  let errorMessage: string | undefined;

  const consumeChunk = (chunk: string) => {
    const line = chunk
      .split('\n')
      .find((l) => l.startsWith('data: '));
    if (!line) return;
    const rawJson = line.slice(6).trim();
    if (!rawJson) return;
    try {
      const parsed = JSON.parse(rawJson) as StreamChatEvent;
      if (parsed.type === 'done') {
        receivedDone = true;
        saved = Boolean(parsed.saved);
        aborted = Boolean(parsed.aborted);
        if (parsed.completed !== undefined) completed = Boolean(parsed.completed);
        if (parsed.truncated !== undefined) truncated = Boolean(parsed.truncated);
        if (parsed.finishReason) finishReason = parsed.finishReason;
        if (parsed.hadError) {
          hadError = true;
          errorMessage = parsed.errorMessage || errorMessage;
        }
      } else if (parsed.type === 'error') {
        hadError = true;
        errorMessage = parsed.message || errorMessage;
      }
      onEvent(parsed);
    } catch {
      // 忽略损坏单帧
    }
  };

  let readErrorMessage: string | undefined;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const chunks = buffer.split('\n\n');
      buffer = chunks.pop() ?? '';

      for (const chunk of chunks) {
        consumeChunk(chunk);
      }
    }
    if (buffer.trim()) {
      consumeChunk(buffer);
    }
  } catch (err) {
    if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      aborted = true;
    } else {
      readErrorMessage = options.unexpectedCloseMessage;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 忽略释放锁异常
    }
  }

  // 严禁把未收到 done 终止事件的异常断流当作正常结束
  if (!receivedDone && !aborted && !signal?.aborted) {
    const msg = readErrorMessage || errorMessage || options.unexpectedCloseMessage;
    hadError = true;
    errorMessage = msg;
    if (options.emitErrorOnUnexpectedClose) {
      onEvent({ type: 'error', message: msg });
    }
  }

  return {
    receivedDone,
    saved,
    aborted: aborted || Boolean(signal?.aborted),
    hadError,
    completed: completed ?? (receivedDone && !hadError && !aborted && !signal?.aborted),
    truncated: Boolean(truncated),
    finishReason,
    errorMessage,
  };
}

/** 附着/重连至正在服务端后台运行的小豹任务 SSE（若连接因代理超时或网络抖动意外关闭，自动无缝重连并重放最新快照） */
export async function streamXiaobaoRun(
  runId: string,
  onEvent: (event: StreamChatEvent) => void,
  signal?: AbortSignal,
): Promise<StreamChatSummary> {
  const url = `/api/chat/runs/${encodeURIComponent(runId)}/stream`;
  let lastErrorMsg = '与后台小豹任务的连接中断，请稍后刷新查看进度';

  for (let attempt = 0; attempt <= CLIENT_STREAM_MAX_RETRIES; attempt++) {
    if (signal?.aborted) {
      return { receivedDone: false, saved: false, aborted: true, hadError: false };
    }
    try {
      const reqToken = getViewCacheToken();
      const resp = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        signal,
      });

      if (!resp.ok) {
        if (resp.status === 401) {
          notifyUnauthorizedIfCurrentSession(url, reqToken);
        }
        if (RETRYABLE_CLIENT_HTTP.has(resp.status) && attempt < CLIENT_STREAM_MAX_RETRIES) {
          const delayMs = CLIENT_STREAM_RETRY_DELAYS_MS[attempt] ?? 3500;
          onEvent({
            type: 'retry',
            attempt: attempt + 1,
            maxRetries: CLIENT_STREAM_MAX_RETRIES,
            delayMs,
            message: `正在重新接回小豹后台进度（第 ${attempt + 1}/${CLIENT_STREAM_MAX_RETRIES} 次）…`,
          });
          const ok = await waitWithSignal(delayMs, signal);
          if (!ok) {
            return { receivedDone: false, saved: false, aborted: true, hadError: false };
          }
          continue;
        }
        const errBody = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
        throw new ApiError(
          (typeof errBody.error === 'string' && errBody.error) || `重连小豹失败（状态码 ${resp.status}）`,
          resp.status,
          typeof errBody.code === 'string' ? errBody.code : undefined,
          errBody,
        );
      }

      notifyServerBuildHeader(resp);
      if (!resp.body) {
        throw new ApiError('服务端未返回流式响应', 500);
      }

      const summary = await consumeSseResponse(resp.body, onEvent, signal, {
        emitErrorOnUnexpectedClose: false,
        unexpectedCloseMessage: '与后台小豹任务的连接临时中断，正在重新接回进度…',
      });

      // 已收到终止帧或前端主动解绑（离开页面/切会话）则直接结束
      if (summary.receivedDone || summary.aborted || signal?.aborted) {
        return summary;
      }

      // 未收到 done 的意外断流（例如反代读超时）：自动退避重连，后端会重发最新 snapshot 无缝续看
      lastErrorMsg = summary.errorMessage || lastErrorMsg;
      if (attempt < CLIENT_STREAM_MAX_RETRIES) {
        const delayMs = CLIENT_STREAM_RETRY_DELAYS_MS[attempt] ?? 3500;
        onEvent({
          type: 'retry',
          attempt: attempt + 1,
          maxRetries: CLIENT_STREAM_MAX_RETRIES,
          delayMs,
          message: `连接临时断开，正在重新接回小豹后台进度（第 ${attempt + 1}/${CLIENT_STREAM_MAX_RETRIES} 次）…`,
        });
        const ok = await waitWithSignal(delayMs, signal);
        if (!ok) {
          return { receivedDone: false, saved: false, aborted: true, hadError: false };
        }
        continue;
      }
    } catch (err) {
      if (signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return { receivedDone: false, saved: false, aborted: true, hadError: false };
      }
      if (err instanceof ApiError) {
        throw err;
      }
      if (attempt < CLIENT_STREAM_MAX_RETRIES) {
        const delayMs = CLIENT_STREAM_RETRY_DELAYS_MS[attempt] ?? 3500;
        onEvent({
          type: 'retry',
          attempt: attempt + 1,
          maxRetries: CLIENT_STREAM_MAX_RETRIES,
          delayMs,
          message: `网络波动，正在重新接回小豹后台进度（第 ${attempt + 1}/${CLIENT_STREAM_MAX_RETRIES} 次）…`,
        });
        const ok = await waitWithSignal(delayMs, signal);
        if (!ok) {
          return { receivedDone: false, saved: false, aborted: true, hadError: false };
        }
        continue;
      }
    }
  }

  onEvent({ type: 'error', message: lastErrorMsg });
  return {
    receivedDone: false,
    saved: false,
    aborted: false,
    hadError: true,
    errorMessage: lastErrorMsg,
  };
}

/** 显式停止服务端正在后台运行的小豹任务（按任务 ID） */
export function stopXiaobaoRun(runId: string): Promise<ChatStopResponseDTO> {
  return apiFetch<ChatStopResponseDTO>(`/api/chat/runs/${encodeURIComponent(runId)}/stop`, {
    method: 'POST',
  });
}

/** 显式停止服务端正在后台运行的小豹任务（按会话 ID，支持附带 clientRequestId 精确匹配本轮提交，绝不误停别处任务） */
export function stopXiaobaoSession(
  sessionId: string,
  options?: { clientRequestId?: string },
): Promise<ChatStopResponseDTO> {
  return apiFetch<ChatStopResponseDTO>(
    `/api/chat/sessions/${encodeURIComponent(sessionId)}/stop`,
    {
      method: 'POST',
      ...(options?.clientRequestId
        ? { body: JSON.stringify({ clientRequestId: options.clientRequestId }) }
        : {}),
    },
  );
}

export function generateClientRequestId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // 回退时间戳随机串
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function streamXiaobaoChat(
  sessionId: string,
  payload: Record<string, unknown>,
  onEvent: (event: StreamChatEvent) => void,
  signal?: AbortSignal,
): Promise<StreamChatSummary> {
  // 普通发送与重新生成统一附带单次稳定 clientRequestId，确保断流重连跨请求幂等、绝不重复建章或双写
  const enrichedPayload = !payload.clientRequestId
    ? { ...payload, clientRequestId: generateClientRequestId() }
    : payload;

  let capturedRunId: string | null = null;
  const wrappedOnEvent = (ev: StreamChatEvent) => {
    if ((ev.type === 'meta' || ev.type === 'snapshot') && ev.runId) {
      capturedRunId = ev.runId;
    }
    onEvent(ev);
  };

  let lastSummary: StreamChatSummary = {
    receivedDone: false,
    saved: false,
    aborted: false,
    hadError: false,
  };

  for (let attempt = 0; attempt <= CLIENT_STREAM_MAX_RETRIES; attempt++) {
    if (signal?.aborted) {
      return { receivedDone: false, saved: false, aborted: true, hadError: false };
    }
    lastSummary = await streamSsePost(
      `/api/chat/sessions/${sessionId}/send`,
      enrichedPayload,
      wrappedOnEvent,
      signal,
      { emitErrorOnUnexpectedClose: false },
    );

    if (lastSummary.receivedDone || lastSummary.aborted || signal?.aborted) {
      return lastSummary;
    }

    // 已经拿到服务端任务 ID 后发生非主动断流：直接无缝切换按 runId 重连（由后端下发完整 snapshot 覆盖恢复）
    if (capturedRunId) {
      onEvent({
        type: 'retry',
        attempt: 1,
        maxRetries: CLIENT_STREAM_MAX_RETRIES,
        message: '连接临时断开，正在自动接回小豹后台进度…',
      });
      return streamXiaobaoRun(capturedRunId, onEvent, signal);
    }

    // 尚未拿到 runId 前连接中断：复用同一 clientRequestId 重发，由服务端幂等附着在途任务或回放成品
    if (attempt < CLIENT_STREAM_MAX_RETRIES) {
      const nextAttempt = attempt + 1;
      const delayMs = CLIENT_STREAM_RETRY_DELAYS_MS[attempt] ?? 3500;
      onEvent({
        type: 'retry',
        attempt: nextAttempt,
        maxRetries: CLIENT_STREAM_MAX_RETRIES,
        delayMs,
        message: `网络连接中断，正在第 ${nextAttempt}/${CLIENT_STREAM_MAX_RETRIES} 次自动重连…`,
      });
      const ok = await waitWithSignal(delayMs, signal);
      if (!ok) {
        return { receivedDone: false, saved: false, aborted: true, hadError: false };
      }
      continue;
    }
  }

  const finalError =
    lastSummary.errorMessage ||
    '与服务器的流式连接意外中断，小豹可能仍在后台继续创作，请稍后刷新查看结果';
  onEvent({ type: 'error', message: finalError });
  return {
    ...lastSummary,
    hadError: true,
    errorMessage: finalError,
  };
}

/** 一键撤销某条小豹消息产生的工作台修改 */
export function undoXiaobaoMessageActions(messageId: string): Promise<AgentUndoResponseDTO> {
  return apiFetch<AgentUndoResponseDTO>(`/api/chat/messages/${messageId}/undo`, {
    method: 'POST',
  });
}

/** 确认或取消小豹提出的删除请求 */
export function decideXiaobaoDeleteAction(
  actionId: string,
  decision: 'confirm' | 'cancel',
): Promise<AgentDeleteDecisionResponseDTO> {
  return apiFetch<AgentDeleteDecisionResponseDTO>(`/api/chat/actions/${actionId}/decide`, {
    method: 'POST',
    body: JSON.stringify({ decision }),
  });
}

/** 独立正文工具流式调用（与右侧小豹会话完全隔离） */
export function streamEditorAiRun(
  workId: string,
  payload: Record<string, unknown>,
  onEvent: (event: StreamChatEvent) => void,
  signal?: AbortSignal,
): Promise<StreamChatSummary> {
  return streamSsePost(`/api/editor-ai/works/${workId}/run`, payload, onEvent, signal);
}

// ===== 作品单章 / 多章 / 整本直接导出（.docx / .txt / .zip） =====

function parseDownloadFilename(contentDisposition: string | null, fallbackName: string): string {
  if (!contentDisposition) return fallbackName;
  const starMatch = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(contentDisposition);
  if (starMatch && starMatch[1]) {
    try {
      return decodeURIComponent(starMatch[1].trim().replace(/^"|"$/g, ''));
    } catch {
      // 回退解析普通 filename
    }
  }
  const plainMatch = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(contentDisposition);
  if (plainMatch && plainMatch[1]) {
    return plainMatch[1].trim();
  }
  return fallbackName;
}

/** 触发单章、勾选多章或整本书导出并由浏览器直接下载 */
export async function downloadWorkExport(
  workId: string,
  payload: WorkExportRequestDTO,
  fallbackBaseName = '作品导出',
): Promise<{ fileName: string; byteSize: number }> {
  const exportPath = `/api/works/${encodeURIComponent(workId)}/export`;
  const reqToken = getViewCacheToken();
  const resp = await fetch(exportPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(payload),
  });
  notifyServerBuildHeader(resp);
  if (!resp.ok) {
    if (resp.status === 401) {
      notifyUnauthorizedIfCurrentSession(exportPath, reqToken);
    }
    let message = `导出失败（HTTP ${resp.status}）`;
    try {
      const errData = (await resp.json()) as { error?: string };
      if (errData?.error) message = errData.error;
    } catch {
      // 忽略非 JSON 错误体
    }
    throw new ApiError(message, resp.status);
  }
  const blob = await resp.blob();
  const contentType = (resp.headers.get('Content-Type') || '').toLowerCase();
  const ext = contentType.includes('zip')
    ? 'zip'
    : contentType.includes('wordprocessingml')
      ? 'docx'
      : contentType.includes('text/plain')
        ? 'txt'
        : payload.bundleMode === 'per_chapter_zip' && payload.scope !== 'single'
          ? 'zip'
          : payload.format;
  const fileName = parseDownloadFilename(
    resp.headers.get('Content-Disposition'),
    `${fallbackBaseName}.${ext}`,
  );
  const blobUrl = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = fileName;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(blobUrl), 3000);
  }
  return { fileName, byteSize: blob.size };
}

// ===== 独立自由对话 & 联网搜索 =====

export function getFreeWebSearchStatus(signal?: AbortSignal): Promise<WebSearchStatusDTO> {
  return apiFetch<WebSearchStatusDTO>('/api/chat/free/web-search-status', { signal });
}

export function listFreeChatSessions(
  signal?: AbortSignal,
  options?: { includeLatestMessages?: boolean },
): Promise<{
  sessions: FreeChatSessionDTO[];
  latestSessionId?: string;
  latestMessages?: FreeChatMessageDTO[];
}> {
  const qs = options?.includeLatestMessages ? '?includeLatestMessages=1' : '';
  return apiFetch<{
    sessions: FreeChatSessionDTO[];
    latestSessionId?: string;
    latestMessages?: FreeChatMessageDTO[];
  }>(`/api/chat/free/sessions${qs}`, { signal });
}

export function createFreeChatSession(payload: {
  title?: string;
  modelConfigId?: string | null;
  webSearchEnabled?: boolean;
  contextTurns?: number;
  temperature?: number | null;
} = {}): Promise<{ session: FreeChatSessionDTO }> {
  return apiFetch<{ session: FreeChatSessionDTO }>('/api/chat/free/sessions', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateFreeChatSession(
  sessionId: string,
  payload: {
    title?: string;
    modelConfigId?: string | null;
    webSearchEnabled?: boolean;
    contextTurns?: number;
    temperature?: number | null;
  },
): Promise<{ session: FreeChatSessionDTO }> {
  return apiFetch<{ session: FreeChatSessionDTO }>(
    `/api/chat/free/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
  );
}

export function deleteFreeChatSession(sessionId: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/chat/free/sessions/${encodeURIComponent(sessionId)}`,
    { method: 'DELETE' },
  );
}

export function listFreeChatMessages(
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ messages: FreeChatMessageDTO[] }> {
  return apiFetch<{ messages: FreeChatMessageDTO[] }>(
    `/api/chat/free/sessions/${encodeURIComponent(sessionId)}/messages`,
    { signal },
  );
}

export function uploadFreeChatAttachment(
  sessionId: string,
  file: File,
): Promise<{ attachment: AttachmentRef }> {
  const form = new FormData();
  form.append('file', file);
  return apiFetch<{ attachment: AttachmentRef }>(
    `/api/chat/free/sessions/${encodeURIComponent(sessionId)}/attachments`,
    {
      method: 'POST',
      body: form,
    },
  );
}

export function deleteFreeChatAttachment(attachmentId: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/chat/free/attachments/${encodeURIComponent(attachmentId)}`,
    { method: 'DELETE' },
  );
}

export function setFreeChatFeedback(
  messageId: string,
  feedback: 'up' | 'down' | null,
): Promise<{ ok: boolean; feedback: 'up' | 'down' | null }> {
  return apiFetch<{ ok: boolean; feedback: 'up' | 'down' | null }>(
    `/api/chat/free/messages/${encodeURIComponent(messageId)}/feedback`,
    {
      method: 'POST',
      body: JSON.stringify({ feedback }),
    },
  );
}

export function streamFreeChat(
  sessionId: string,
  payload: Record<string, unknown>,
  onEvent: (event: StreamChatEvent) => void,
  signal?: AbortSignal,
): Promise<StreamChatSummary> {
  return streamSsePost(
    `/api/chat/free/sessions/${encodeURIComponent(sessionId)}/send`,
    payload,
    onEvent,
    signal,
    {
      // 自由对话无幂等重放键，禁止网络抖动时自动重复提交提问
      maxRetries: 0,
      unexpectedCloseMessage: '与服务器的流式连接意外中断，请刷新对话记录确认后重试',
    },
  );
}

// ===== 管理员后台：联网搜索配置 =====

export function getAdminWebSearchConfig(): Promise<{ config: WebSearchConfigDTO }> {
  return apiFetch<{ config: WebSearchConfigDTO }>('/api/admin/web-search');
}

export function updateAdminWebSearchConfig(payload: {
  enabled: boolean;
  provider: WebSearchProvider;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
}): Promise<{ config: WebSearchConfigDTO }> {
  return apiFetch<{ config: WebSearchConfigDTO }>('/api/admin/web-search', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function testAdminWebSearch(payload?: {
  query?: string;
  provider?: WebSearchProvider;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
}): Promise<WebSearchTestResultDTO> {
  return apiFetch<WebSearchTestResultDTO>('/api/admin/web-search/test', {
    method: 'POST',
    body: JSON.stringify(payload ?? {}),
  });
}
