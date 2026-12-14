import { Hono } from 'hono';
import type Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import { streamText } from 'ai';
import { z } from 'zod';
import {
  QuickAiActionSchema,
  UpdateEditorAiSettingsSchema,
  estimateTokens,
  extractStrictProofreadDraft,
} from '@luobi/shared';
import type { AppConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { chapters, works } from '../db/schema.js';
import { requireAuth, type AuthVariables } from '../lib/auth.js';
import { generateId } from '../lib/crypto.js';
import type { GracefulDrainController } from '../lib/drain.js';
import {
  EDITOR_AI_ACTION_TRIGGERS,
  getEffectiveEditorAiSettings,
  resetUserEditorAiSettings,
  resolveEditorAiRuntime,
  saveUserEditorAiSettings,
} from '../lib/editor-ai.js';
import { assembleNovelContext } from '../lib/memory.js';
import {
  createLanguageModelFromTarget,
  formatUpstreamErrorMessage,
  isRetryableUpstreamError,
  resolveSafeTemperature,
} from '../lib/relay.js';
import {
  EDITOR_AI_LEASE_PREFIX,
  MAX_CONCURRENT_CHAT_STREAMS_GLOBAL,
  MAX_CONCURRENT_EDITOR_AI_STREAMS_PER_USER,
  type AcquireChatStreamOutcome,
  type RuntimeLeaseManager,
} from '../lib/runtime-lease.js';

const MAX_UPSTREAM_RETRIES = 5;
const UPSTREAM_RETRY_DELAYS_MS = process.env.VITEST
  ? [10, 10, 10, 10, 10]
  : [1000, 2000, 3500, 5000, 8000];

export interface EditorAiTimeoutOptions {
  /** 首包响应超时（毫秒），超时中止本次尝试并可触发重连 */
  firstChunkTimeoutMs?: number;
  /** 流式块间空闲超时（毫秒），超时中止本次尝试并可触发断点续连 */
  idleChunkTimeoutMs?: number;
  /** 单次请求总运行硬上限（毫秒），超时强制终止并释放租约 */
  totalTimeoutMs?: number;
}

const DEFAULT_FIRST_CHUNK_TIMEOUT_MS = 60_000;
const DEFAULT_IDLE_CHUNK_TIMEOUT_MS = 45_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 300_000;

function waitWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const ResetSettingsSchema = z.object({
  action: QuickAiActionSchema.optional(),
});

const RunEditorAiSchema = z.object({
  action: QuickAiActionSchema,
  currentChapterId: z.string().min(1, '请先打开需要处理的章节'),
  expectedChapterVersion: z.number().int().positive().optional(),
  selectedText: z.string().max(40000).nullable().optional(),
  extraInstruction: z.string().trim().max(4000).optional(),
  modelConfigId: z.string().min(1).nullable().optional(),
});

export function createEditorAiRoutes(
  db: AppDb,
  sqlite: Database.Database,
  config: AppConfig,
  drainController?: GracefulDrainController,
  leaseManager?: RuntimeLeaseManager,
  timeoutOptions?: EditorAiTimeoutOptions,
): Hono<{ Variables: AuthVariables }> {
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', requireAuth(db));

  const firstChunkTimeoutMs = Math.max(
    50,
    timeoutOptions?.firstChunkTimeoutMs ?? DEFAULT_FIRST_CHUNK_TIMEOUT_MS,
  );
  const idleChunkTimeoutMs = Math.max(
    50,
    timeoutOptions?.idleChunkTimeoutMs ?? DEFAULT_IDLE_CHUNK_TIMEOUT_MS,
  );
  const totalTimeoutMs = Math.max(
    100,
    timeoutOptions?.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS,
  );

  const localActiveStreams = new Map<string, { userId: string; leaseToken: string }>();

  // ===== 获取当前作者生效的正文工具配置（含 Gemini4hy 自动匹配结果与继承来源） =====
  app.get('/settings', async (c) => {
    const user = c.get('currentUser');
    const settings = getEffectiveEditorAiSettings(db, user.id);
    return c.json({ settings });
  });

  // ===== 保存当前作者个人正文工具配置（仅提交实际改动，保留未覆盖项对全站的继承） =====
  app.put('/settings', async (c) => {
    const user = c.get('currentUser');
    const body = await c.req.json().catch(() => null);
    const parsed = UpdateEditorAiSettingsSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '正文工具配置参数有误' }, 400);
    }
    const settings = saveUserEditorAiSettings(db, user.id, parsed.data);
    return c.json({ settings });
  });

  // ===== 恢复个人正文工具默认配置（严格拒绝损坏 JSON，防止误触发全量重置） =====
  app.post('/settings/reset', async (c) => {
    const user = c.get('currentUser');
    const rawText = await c.req.text();
    let body: unknown = {};
    if (rawText.trim()) {
      try {
        body = JSON.parse(rawText);
      } catch {
        return c.json({ error: '请求体不是合法的 JSON，已取消恢复默认操作' }, 400);
      }
    }
    const parsed = ResetSettingsSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: '恢复默认参数有误' }, 400);
    }
    const settings = resetUserEditorAiSettings(db, user.id, parsed.data.action);
    return c.json({ settings });
  });

  // ===== 独立流式运行正文 5 项工具（按章节独立并行，单人最多 3 路并发，不读写小豹聊天记录） =====
  app.post('/works/:workId/run', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');

    const ownedWork = db
      .select({ id: works.id })
      .from(works)
      .where(and(eq(works.id, workId), eq(works.ownerId, user.id)))
      .get();
    if (!ownedWork) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = RunEditorAiSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '请求参数有误' }, 400);
    }

    const {
      action,
      currentChapterId,
      expectedChapterVersion,
      selectedText,
      extraInstruction,
      modelConfigId,
    } = parsed.data;
    const chapterRow = db
      .select({
        id: chapters.id,
        title: chapters.title,
        contentText: chapters.contentText,
        version: chapters.version,
      })
      .from(chapters)
      .where(and(eq(chapters.id, currentChapterId), eq(chapters.workId, workId)))
      .get();
    if (!chapterRow) {
      return c.json({ error: '当前章节不存在或不属于该作品' }, 404);
    }

    // 按章节粒度加锁 + 唯一 leaseToken，同一作品下允许多个章节并行运行（独立于右侧小豹对话，单人最多 5 路并行）
    const leaseKey = `${EDITOR_AI_LEASE_PREFIX}${user.id}:${workId}:${chapterRow.id}`;
    const streamLeaseToken = generateId();
    const acquireOutcome: AcquireChatStreamOutcome = leaseManager
      ? leaseManager.tryAcquireChatStreamWithLimits(leaseKey, user.id, {
          maxPerUser: MAX_CONCURRENT_EDITOR_AI_STREAMS_PER_USER,
          leaseToken: streamLeaseToken,
        })
      : (() => {
          if (localActiveStreams.has(leaseKey)) return 'session_busy';
          if (localActiveStreams.size >= MAX_CONCURRENT_CHAT_STREAMS_GLOBAL) return 'global_limit';
          let userActive = 0;
          for (const entry of localActiveStreams.values()) {
            if (entry.userId === user.id) userActive += 1;
          }
          if (userActive >= MAX_CONCURRENT_EDITOR_AI_STREAMS_PER_USER) return 'user_limit';
          localActiveStreams.set(leaseKey, { userId: user.id, leaseToken: streamLeaseToken });
          return 'acquired';
        })();

    if (acquireOutcome === 'session_busy') {
      return c.json({ error: '当前章节的正文工具正在处理中，请等待完成或先点击停止后再试' }, 409);
    }
    if (acquireOutcome === 'user_limit') {
      return c.json(
        {
          error: `你同时进行中的正文 AI 任务已达上限（最多 ${MAX_CONCURRENT_EDITOR_AI_STREAMS_PER_USER} 个），请等待其中一个完成后再试`,
          code: 'CONCURRENCY_LIMIT',
        },
        429,
      );
    }
    if (acquireOutcome === 'global_limit') {
      return c.json(
        { error: '当前 AI 并发繁忙，请稍后再试', code: 'CONCURRENCY_LIMIT' },
        429,
      );
    }

    drainController?.trackStreamStart();
    let streamReleased = false;
    const releaseStream = () => {
      if (streamReleased) return;
      streamReleased = true;
      if (leaseManager) {
        leaseManager.releaseChatStream(leaseKey, streamLeaseToken);
      } else if (localActiveStreams.get(leaseKey)?.leaseToken === streamLeaseToken) {
        localActiveStreams.delete(leaseKey);
      }
      drainController?.trackStreamEnd();
    };

    let handoffToStream = false;
    try {
      if (expectedChapterVersion !== undefined && chapterRow.version !== expectedChapterVersion) {
        return c.json(
          {
            error: '当前章节刚刚更新，请待保存同步完成后重试',
            code: 'CHAPTER_VERSION_MISMATCH',
            currentVersion: chapterRow.version,
          },
          409,
        );
      }

      const trimmedSelection = selectedText?.trim() || '';
      if (action === 'replace' && !trimmedSelection) {
        return c.json({ error: '请先在正文中选中需要润色的段落' }, 400);
      }
      if ((action === 'proofread' || action === 'review') && !chapterRow.contentText.trim()) {
        return c.json({ error: '当前章节还没有正文内容，请先写正文或续写后再使用此功能' }, 400);
      }

      const runtime = resolveEditorAiRuntime(db, config, user.id, action, modelConfigId);
      if (!runtime) {
        return c.json(
          { error: '当前还没有可用的写作模型，请联系管理员在后台添加模型后再试' },
          400,
        );
      }

      const { target, actionConfig, temperature, temperatureEnabled } = runtime;
      const baseTrigger = EDITOR_AI_ACTION_TRIGGERS[action];
      const userPrompt = extraInstruction
        ? `${baseTrigger}\n\n【作者本次补充要求】\n${extraInstruction}`
        : baseTrigger;

      // 整章纠错润色与防吃书审稿必保完整当前章输入（绝不允许截断后返回残缺稿覆盖原稿）
      const needFullCurrentChapter = action === 'proofread' || action === 'review';
      // 仅润色选段与审稿携带选区；续写与推进剧情固定锚定真实章尾，防止残留选区拉偏上下文
      const effectiveSelection =
        action === 'replace' || action === 'review' ? trimmedSelection || null : null;

      // 尊重后台配置的 maxOutputTokens（允许低至 256），不再硬性抬升 512 下限越过模型上限
      const effectiveMaxOutput = Math.max(
        1,
        Math.min(target.maxOutputTokens, Math.floor(target.contextLimit * 0.45)),
      );
      const maxInputTokens = Math.min(
        Math.max(256, target.contextLimit - effectiveMaxOutput),
        48000,
      );

      let assembled: ReturnType<typeof assembleNovelContext>;
      try {
        assembled = assembleNovelContext({
          db,
          sqlite,
          workId,
          ownerId: user.id,
          mode: 'novel_assistant',
          userPrompt,
          skillSystemPrompt: actionConfig.prompt,
          systemIdentityOverride:
            '你是落笔成章内置的独立正文精修与续写助手（完全独立于右侧小豹对话）。严守【作品档案】题材基调、【当前章最新正文】及【前序最新定稿正文】，直接按下方功能指令输出高质量成品，不要添加多余闲聊客套。',
          fullCurrentChapter: needFullCurrentChapter,
          currentChapterId: chapterRow.id,
          selectedText: effectiveSelection,
          mentions: [],
          attachmentIds: [],
          history: [],
          contextTurns: 0,
          maxInputTokens,
        });
      } catch (err) {
        return c.json(
          {
            error:
              err instanceof Error
                ? err.message
                : '当前章节正文与设定超出模型上下文预算，请改用「润色选段」分段处理或切换更大上下文的模型',
          },
          400,
        );
      }

      const requestId = generateId().slice(0, 8);
      const safeTemp = temperatureEnabled
        ? resolveSafeTemperature(temperature, target.supportsTemperature, target.maxTemperature)
        : undefined;
      const languageModel = createLanguageModelFromTarget(target);

      const encoder = new TextEncoder();
      const streamAbortController = new AbortController();
      const onRawAbort = () => streamAbortController.abort();
      if (c.req.raw.signal.aborted) {
        streamAbortController.abort();
      } else {
        c.req.raw.signal.addEventListener('abort', onRawAbort, { once: true });
      }
      const abortSignal = streamAbortController.signal;

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          let clientClosed = false;
          let totalTimedOut = false;
          const sendEvent = (payload: Record<string, unknown>) => {
            if (clientClosed) return;
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
            } catch {
              clientClosed = true;
            }
          };

          // 单次运行总超时硬边界：防止上游永久悬挂占死共享并发额度与排空计数
          const totalTimer = setTimeout(() => {
            totalTimedOut = true;
            streamAbortController.abort();
          }, totalTimeoutMs);
          totalTimer.unref?.();

          const heartbeatTimer = setInterval(() => {
            if (leaseManager) {
              const renewStatus = leaseManager.renewChatStream(leaseKey, streamLeaseToken);
              if (renewStatus === 'lost') {
                clearInterval(heartbeatTimer);
                streamAbortController.abort();
                return;
              }
            }
            if (!clientClosed) {
              try {
                controller.enqueue(encoder.encode(': ping\n\n'));
              } catch {
                clientClosed = true;
              }
            }
          }, 10_000);
          heartbeatTimer.unref?.();

          let accText = '';
          let accReasoning = '';
          let hadError = false;
          let errorMessage = '';
          let streamAborted = false;
          let completedNormally = false;
          let truncated = false;
          let finishReason = 'unknown';

          sendEvent({
            type: 'meta',
            action,
            modelConfigId: target.modelConfigId,
            modelDisplayName: target.displayName,
            contextPreview: assembled.contextPreview,
            estimatedInputTokens: assembled.estimatedInputTokens,
          });

          try {
            for (let attempt = 0; attempt <= MAX_UPSTREAM_RETRIES; attempt++) {
              if (abortSignal.aborted) {
                if (!totalTimedOut) streamAborted = true;
                break;
              }

              let attemptError: unknown = null;
              let attemptFinished = false;
              let attemptFinishReason = 'unknown';
              let attemptTimedOut = false;
              const isResumeContinuation = attempt > 0 && accText.length > 0;
              const resumeInstruction =
                '刚才网络意外中断，请从上面最后一个字之后无缝续写剩余内容；严禁重复前面已经输出的文字，也不要加任何解释或过渡语。';
              let requestMessages = assembled.messages;
              if (isResumeContinuation) {
                const baseMsgTokens =
                  estimateTokens(assembled.system) +
                  assembled.messages.reduce(
                    (sum, m) => sum + estimateTokens(typeof m.content === 'string' ? m.content : ''),
                    0,
                  ) +
                  estimateTokens(resumeInstruction) +
                  256;
                const availForAccTokens =
                  target.contextLimit - effectiveMaxOutput - baseMsgTokens;
                if (availForAccTokens < 64) {
                  // 剩余上下文不足以安全续写：明确推送错误事件标记未完整生成，避免静默装作完成
                  hadError = true;
                  errorMessage =
                    '当前正文与已生成片段已接近模型上下文上限，无法自动续接，已为你保留已生成内容';
                  sendEvent({ type: 'error', message: errorMessage });
                  break;
                }
                // 按 estimateTokens 二分精确取尾部锚点，避免中文估算偏小导致超窗 400
                let resumeAnchor = accText;
                if (estimateTokens(accText) > availForAccTokens) {
                  const prefix = '…（前文已省略）\n';
                  const budget = Math.max(32, availForAccTokens - estimateTokens(prefix));
                  let lo = 0;
                  let hi = accText.length;
                  while (lo < hi) {
                    const mid = Math.ceil((lo + hi) / 2);
                    if (estimateTokens(accText.slice(-mid)) <= budget) {
                      lo = mid;
                    } else {
                      hi = mid - 1;
                    }
                  }
                  resumeAnchor = `${prefix}${accText.slice(-Math.max(1, lo))}`;
                }
                requestMessages = [
                  ...assembled.messages,
                  { role: 'assistant' as const, content: resumeAnchor },
                  {
                    role: 'user' as const,
                    content: resumeInstruction,
                  },
                ];
              }

              const attemptController = new AbortController();
              const onParentAbort = () => attemptController.abort();
              abortSignal.addEventListener('abort', onParentAbort, { once: true });

              let chunkTimer: ReturnType<typeof setTimeout> | null = null;
              const armChunkTimer = (ms: number) => {
                if (chunkTimer) clearTimeout(chunkTimer);
                chunkTimer = setTimeout(() => {
                  attemptTimedOut = true;
                  attemptController.abort();
                }, ms);
                chunkTimer.unref?.();
              };
              armChunkTimer(firstChunkTimeoutMs);

              try {
                const result = streamText({
                  model: languageModel,
                  system: assembled.system,
                  messages: requestMessages,
                  temperature: safeTemp,
                  maxOutputTokens: effectiveMaxOutput,
                  maxRetries: 0,
                  abortSignal: attemptController.signal,
                  onError: ({ error }) => {
                    console.warn(
                      `[正文工具流式异常] req=${requestId} action=${action} attempt=${attempt + 1}/${MAX_UPSTREAM_RETRIES + 1} provider=${target.providerId} model=${target.modelConfigId} msg=${formatUpstreamErrorMessage(error)}`,
                    );
                  },
                });

                for await (const part of result.fullStream) {
                  armChunkTimer(idleChunkTimeoutMs);
                  if (part.type === 'reasoning-delta' && part.text && target.supportsReasoning) {
                    accReasoning += part.text;
                    sendEvent({ type: 'reasoning', delta: part.text });
                  } else if (part.type === 'text-delta' && part.text) {
                    accText += part.text;
                    sendEvent({ type: 'text', delta: part.text });
                  } else if (part.type === 'finish') {
                    attemptFinished = true;
                    attemptFinishReason = part.finishReason || 'stop';
                  } else if (part.type === 'abort') {
                    if (!attemptTimedOut && !totalTimedOut) {
                      streamAborted = true;
                    }
                  } else if (part.type === 'error') {
                    attemptError = part.error;
                  }
                }
              } catch (err) {
                if (totalTimedOut) {
                  attemptError = new Error('model stream total timeout exceeded');
                } else if (attemptTimedOut) {
                  attemptError = new Error('upstream response timeout');
                } else if (abortSignal.aborted) {
                  streamAborted = true;
                } else {
                  attemptError = err;
                }
              } finally {
                if (chunkTimer) clearTimeout(chunkTimer);
                abortSignal.removeEventListener('abort', onParentAbort);
              }

              if (totalTimedOut) {
                hadError = true;
                errorMessage = '模型响应总时长超出上限，已自动中止并释放资源，请稍后重试或切换更快的模型';
                sendEvent({ type: 'error', message: errorMessage });
                break;
              }

              if (streamAborted || abortSignal.aborted) {
                streamAborted = true;
                break;
              }

              if (!attemptError && attemptFinished) {
                finishReason = attemptFinishReason;
                if (attemptFinishReason === 'length') {
                  truncated = true;
                  completedNormally = false;
                  errorMessage =
                    action === 'proofread'
                      ? '模型输出已达单次长度上限被截断，为防止覆盖丢失后半段正文已禁用整章直接替换；请改用「润色选段」分段处理或切换输出上限更大的模型。'
                      : '模型输出已达单次长度上限被截断，请检查末尾内容后再决定是否使用。';
                  sendEvent({ type: 'error', message: errorMessage });
                } else if (attemptFinishReason === 'content-filter') {
                  truncated = true;
                  completedNormally = false;
                  errorMessage = '模型输出因内容策略提前终止，未完整生成。';
                  sendEvent({ type: 'error', message: errorMessage });
                } else if (action === 'proofread') {
                  // 整章纠错润色即使收到 stop 结束帧，也必须严格校验恰有 1 个完整闭合且非空的精修稿块
                  const strictCheck = extractStrictProofreadDraft(accText);
                  if (!strictCheck.ok) {
                    truncated = true;
                    completedNormally = false;
                    errorMessage = strictCheck.reason;
                    sendEvent({ type: 'error', message: errorMessage });
                  } else {
                    completedNormally = true;
                  }
                } else {
                  completedNormally = true;
                }
                break;
              }

              const effectiveErr =
                attemptError ?? new Error('network premature close before stream finish');
              const retryable = attemptTimedOut || isRetryableUpstreamError(effectiveErr);

              if (retryable && attempt < MAX_UPSTREAM_RETRIES) {
                const nextAttempt = attempt + 1;
                const delayMs = UPSTREAM_RETRY_DELAYS_MS[attempt] ?? 5000;
                const resuming = accText.length > 0;
                const resetReasoning = !resuming && accReasoning.length > 0;
                if (resetReasoning) {
                  accReasoning = '';
                }
                sendEvent({
                  type: 'retry',
                  attempt: nextAttempt,
                  maxRetries: MAX_UPSTREAM_RETRIES,
                  delayMs,
                  resuming,
                  resetReasoning,
                  message: resuming
                    ? `网络延迟或响应超时，正在第 ${nextAttempt}/${MAX_UPSTREAM_RETRIES} 次断点续连…`
                    : `网络波动或响应超时，正在第 ${nextAttempt}/${MAX_UPSTREAM_RETRIES} 次重连…`,
                });
                const stillAlive = await waitWithAbort(delayMs, abortSignal);
                if (!stillAlive) {
                  if (totalTimedOut) {
                    hadError = true;
                    errorMessage =
                      '模型响应总时长超出上限，已自动中止并释放资源，请稍后重试或切换更快的模型';
                    sendEvent({ type: 'error', message: errorMessage });
                  } else {
                    streamAborted = true;
                  }
                  break;
                }
                continue;
              }

              hadError = true;
              errorMessage = formatUpstreamErrorMessage(effectiveErr);
              console.warn(
                `[正文工具流式失败] req=${requestId} action=${action} attempts=${attempt + 1} provider=${target.providerId} model=${target.modelConfigId} msg=${errorMessage}`,
              );
              sendEvent({ type: 'error', message: errorMessage });
              break;
            }
          } catch (err) {
            if (totalTimedOut) {
              hadError = true;
              errorMessage = '模型响应总时长超出上限，已自动中止并释放资源，请稍后重试';
              sendEvent({ type: 'error', message: errorMessage });
            } else if (abortSignal.aborted) {
              streamAborted = true;
            } else {
              hadError = true;
              errorMessage = formatUpstreamErrorMessage(err);
              sendEvent({ type: 'error', message: errorMessage });
            }
          } finally {
            const isAborted = !totalTimedOut && (streamAborted || abortSignal.aborted);
            const isCompleted = completedNormally && !truncated && !hadError && !isAborted;
            c.req.raw.signal.removeEventListener('abort', onRawAbort);
            clearTimeout(totalTimer);
            clearInterval(heartbeatTimer);
            releaseStream();
            sendEvent({
              type: 'done',
              saved: false,
              aborted: isAborted,
              hadError: hadError || truncated,
              completed: isCompleted,
              truncated,
              finishReason,
              errorMessage: hadError || truncated ? errorMessage : undefined,
            });
            try {
              controller.close();
            } catch {
              // 已关闭
            }
          }
        },
        cancel() {
          streamAbortController.abort();
        },
      });

      handoffToStream = true;
      return new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      });
    } finally {
      if (!handoffToStream) {
        releaseStream();
      }
    }
  });

  return app;
}
