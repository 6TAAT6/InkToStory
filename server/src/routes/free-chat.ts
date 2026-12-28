import { setTimeout as delay } from 'node:timers/promises';
import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { stepCountIs, streamText, tool, type ModelMessage, type ToolSet } from 'ai';
import { z } from 'zod';
import {
  countNovelWords, estimateTokens, MentionRefSchema, TrendPlatformSchema,
  type AttachmentRef, type FreeChatMessageDTO, type FreeChatSessionDTO,
  type MentionRef, type WebSearchSourceDTO,
} from '@luobi/shared';
import type { AppConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import {
  freeChatAttachments as attachments, freeChatMessages as messages, freeChatSessions as sessions, works,
} from '../db/schema.js';
import { requireAuth, type AuthVariables } from '../lib/auth.js';
import { BodyTooLargeError, CHAT_ATTACHMENT_LIMIT_BYTES, readBoundedFormData } from '../lib/body-limit.js';
import { generateId } from '../lib/crypto.js';
import type { GracefulDrainController } from '../lib/drain.js';
import { parseChatAttachment } from '../lib/file-parser.js';
import {
  MAX_IMAGE_ATTACHMENTS_PER_MESSAGE, MAX_IMAGE_ATTACHMENT_BYTES, deleteImageAttachmentFile,
  isLikelyImageUpload, parseImageAttachmentVariant, readImageAttachmentFile, readImageAttachmentVariant, sanitizeImageFileName, saveImageAttachmentFile,
  validateAndInspectImageAttachment, estimateImageTokens, warmImageAttachmentThumbInBackground,
} from '../lib/image-attachment.js';
import { resolveMentionEntry } from '../lib/memory.js';
import {
  createLanguageModelFromTarget, formatUpstreamErrorMessage, isRetryableUpstreamError,
  resolveSafeTemperature, type ResolvedModelTarget,
} from '../lib/relay.js';
import {
  FREE_CHAT_LEASE_PREFIX, LEASE_HEARTBEAT_INTERVAL_MS, type RuntimeLeaseManager,
} from '../lib/runtime-lease.js';
import type { TrendsService } from '../lib/trends-service.js';
import {
  canPresearch, executeWebSearch, formatWebSearchSourcesForPrompt, getWebSearchStatus,
  sanitizeSearchQuery, type WebSearchOptions,
} from '../lib/web-search.js';
import { isUnsupportedToolsError, resolveChatModelTarget, resolveDefaultChatModelConfigId } from './chat.js';

const SYSTEM = '你是「落笔成章」的自由对话助手，专注灵感碰撞、资料检索与通用问答。回答清晰、直接、灵活，不主动替作者撰写完整小说章节正文，也无法直接修改任何作品内容（如作者需要你直接写章或修改书库，请提醒其使用右侧「小豹创作」）。严禁编造事实或虚假链接。';
const SEARCH_GUIDE = '本轮已开启联网搜索。当问题涉及最新资讯、历史考据、专业常识、事实核对或外部资料时，请先调用 web_search 工具检索（每次提炼简短泛化的公开关键词，≤ 40 字，绝不把作者未发布书稿段落直接当作搜索词）。引用检索结果时用 [1]、[2] 标注来源编号，不要伪造未检索到的链接。';
const FALLBACK_MESSAGE = '当前模型不支持工具调用且提问包含引用资料，已自动转为离线回答以保护稿件隐私';
const PRIVATE_REF_FALLBACK_MESSAGE = '本轮附带作品引用或文档，为保护未发布稿件隐私已改为离线回答（若需结合公开资料，请先用简短公开提问检索）';
const RETRY_DELAYS = [1000, 2000, 3500, 5000, 8000];

const settingsSchema = z.object({
  modelConfigId: z.string().min(1).nullable().optional(),
  webSearchEnabled: z.boolean().optional(),
  contextTurns: z.number().int().min(0).max(100).optional(),
  temperature: z.number().min(0).max(2).nullable().optional(),
});
const sessionSchema = settingsSchema.extend({ title: z.string().trim().max(80).optional() });
const sendSchema = settingsSchema.extend({
  prompt: z.string().trim().max(150000).default(''),
  modelConfigId: z.string().min(1).optional(),
  mentions: z.array(MentionRefSchema).max(30).default([]),
  contextWorkId: z.string().min(1).nullable().optional(),
  attachmentIds: z.array(z.string().min(1)).max(10).default([]),
  regenerateFromMessageId: z.string().min(1).nullable().optional(),
});
const feedbackSchema = z.object({ feedback: z.enum(['up', 'down']).nullable() });

const activeStreams = new Map<string, Set<AbortController>>();

export function abortUserFreeChats(ownerId: string): void {
  for (const controller of activeStreams.get(ownerId) ?? []) controller.abort();
}

function attachmentRef(row: typeof attachments.$inferSelect): AttachmentRef {
  return {
    id: row.id, kind: row.kind, fileName: row.fileName, mimeType: row.mimeType,
    wordCount: countNovelWords(row.contentText), fileSize: row.byteSize,
    ...(row.kind === 'image' ? {
      width: row.width, height: row.height, url: '/api/chat/free/attachments/' + row.id + '/file',
    } : {}),
  };
}

function messageDTO(row: typeof messages.$inferSelect): FreeChatMessageDTO {
  const { mentionsJson, attachmentsJson, sourcesJson, contextWorkId: _ignoredWorkId, ...rest } = row;
  return {
    ...rest, mentions: JSON.parse(mentionsJson), attachments: JSON.parse(attachmentsJson),
    sources: JSON.parse(sourcesJson),
  };
}

function localTrends(sqlite: Database.Database, trends: TrendsService) {
  return tool({
    description: '查询本地已同步的网文热榜快照，不联网刷新。省略平台时返回各平台概览。',
    inputSchema: z.object({
      platform: TrendPlatformSchema.optional(), boardSlug: z.string().optional(),
      limit: z.number().int().min(1).max(20).optional(),
    }),
    execute: async ({ platform, boardSlug, limit = 10 }) => {
      const summaries = trends.getPlatformsSummary();
      if (!platform) return summaries.map(({ platform, name, defaultBoardSlug, cachedBookCount, lastSyncedAt }) =>
        ({ platform, name, defaultBoardSlug, cachedBookCount, lastSyncedAt }));
      const board = boardSlug || summaries.find(p => p.platform === platform)?.defaultBoardSlug;
      const row = sqlite.prepare<[string, string], { date: string; books: string }>(
        "SELECT snapshot_date AS date, books_json AS books FROM trend_snapshots " +
        "WHERE platform = ? AND board_slug = ? AND category_key = 'all' ORDER BY snapshot_date DESC LIMIT 1",
      ).get(platform, board ?? '');
      if (!row) return { message: '本地暂无该榜单快照' };
      return { date: row.date, books: JSON.parse(row.books).slice(0, limit) };
    },
  });
}

interface Turn {
  target: ResolvedModelTarget;
  temperature?: number;
  modelMessages: ModelMessage[];
  hasImages: boolean;
  webSearchActive: boolean;
  /** 本轮是否附带作品引用或文档原文（隐私保护：绝不同时向模型暴露原文与外部搜索工具） */
  hasPrivateMaterial: boolean;
  /** 脱离引用与附件的原始纯文本提问，仅在短小公开提问时可用于隔离式预检索 */
  publicPrompt: string;
  allowPresearch: boolean;
  prompt: string;
  sources: WebSearchSourceDTO[];
  content: string;
  reasoning: string;
}

type Emit = (event: Record<string, unknown>) => void;

async function generate(
  turn: Turn, db: AppDb, sqlite: Database.Database, config: AppConfig,
  trends: TrendsService | undefined, options: WebSearchOptions, signal: AbortSignal, emit: Emit,
): Promise<void> {
  const { target, hasImages, sources } = turn;
  const model = createLanguageModelFromTarget(target);
  let calls = 0;
  const search = async (query: string) => {
    if (signal.aborted || ++calls > 3) return { message: '本轮检索次数已用完，请直接回答。' };
    if (!query) return { message: '请提供公开检索关键词。' };
    emit({ type: 'search_status', query, status: 'searching' });
    try {
      const results = await executeWebSearch(db, config, query, { ...options, signal });
      if (signal.aborted) return { message: '已停止检索' };
      const numbered = results.map(item => {
        let index = sources.findIndex(known => known.url === item.url);
        if (index < 0) index = sources.push(item) - 1;
        return { number: index + 1, ...item };
      });
      emit({ type: 'sources', sources });
      emit({ type: 'search_status', query, status: 'done', count: results.length });
      return {
        results: numbered,
        formatted: formatWebSearchSourcesForPrompt(numbered),
      };
    } catch {
      const message = '联网检索暂时失败，请根据已有信息回答并注明未能核实。';
      emit({ type: 'search_status', query, status: 'error', message });
      return { message };
    }
  };
  // 服务端硬性原文防泄稿：凡本轮附带作品引用或文档附件，无论模型是否支持工具调用，
  // 均禁止向外部搜索引擎发送任何请求且不挂载 web_search 工具，直接安全降级为离线回答。
  let useTools = turn.webSearchActive && !turn.hasPrivateMaterial;
  if (turn.webSearchActive && turn.hasPrivateMaterial) {
    emit({ type: 'search_status', status: 'fallback', query: '', message: PRIVATE_REF_FALLBACK_MESSAGE });
  }
  const tools: ToolSet = {
    web_search: tool({
      description: '用简短的公开关键词检索资料，严禁传入未发布书稿、附件原文和隐私信息。最多检索三次。',
      inputSchema: z.object({ query: z.string().min(1).max(40) }),
      execute: async ({ query }) => {
        const res = await search(sanitizeSearchQuery(query));
        return 'formatted' in res ? { summary: res.formatted || '未检索到相关公开结果' } : res;
      },
    }),
    ...(trends ? { query_market_trends: localTrends(sqlite, trends) } : {}),
  };
  let retry = 0;
  while (!signal.aborted) {
    let finish = '';
    let error: unknown;
    try {
      const stream = streamText({
        model, system: useTools ? SYSTEM + '\n' + SEARCH_GUIDE : SYSTEM,
        messages: turn.modelMessages,
        ...(useTools ? { tools, stopWhen: stepCountIs(5),
          prepareStep: ({ stepNumber }: { stepNumber: number }) =>
            stepNumber >= 4 || calls >= 3 ? { toolChoice: 'none' as const } : {},
        } : {}),
        temperature: turn.temperature, maxOutputTokens: target.maxOutputTokens,
        maxRetries: 0, abortSignal: signal,
        onError: event => { error = event.error; },
      });
      for await (const part of stream.fullStream) {
        if (signal.aborted) return;
        if (part.type === 'text-delta') {
          turn.content += part.text;
          emit({ type: 'text', delta: part.text });
        } else if (part.type === 'reasoning-delta' && target.supportsReasoning) {
          turn.reasoning += part.text;
          emit({ type: 'reasoning', delta: part.text });
        } else if (part.type === 'error') {
          error = part.error;
        } else if (part.type === 'finish') {
          finish = part.finishReason;
        }
      }
    } catch (cause) {
      error = cause;
    }
    if (signal.aborted) return;
    if (!error && finish) {
      if (finish === 'stop' && turn.content.trim()) return;
      throw new Error('模型未完整返回回复');
    }
    if (useTools && !calls && !turn.content && isUnsupportedToolsError(error, hasImages)) {
      useTools = false;
      if (turn.allowPresearch) {
        const result = await search(sanitizeSearchQuery(turn.publicPrompt));
        const current = turn.modelMessages.at(-1)!;
        const formatted = 'formatted' in result && result.formatted ? result.formatted : JSON.stringify(result);
        const extra = '\n\n【公开检索资料，仅供参考，请按 [1] 等编号标注来源】\n' + formatted;
        if (typeof current.content === 'string') current.content += extra;
        else if (current.role === 'user') current.content.push({ type: 'text', text: extra });
      } else {
        emit({ type: 'search_status', status: 'fallback', query: '', message: FALLBACK_MESSAGE });
      }
      continue;
    }
    const cause = error ?? new Error('network premature close before stream finish');
    const delayMs = RETRY_DELAYS[retry];
    if (delayMs === undefined || turn.content || turn.reasoning || calls ||
        !isRetryableUpstreamError(cause, { hasImages })) throw cause;
    emit({
      type: 'retry', attempt: ++retry, maxRetries: RETRY_DELAYS.length, delayMs,
      message: '模型连接中断，正在重试…',
    });
    await delay(delayMs, undefined, { signal });
  }
}

export function createFreeChatRoutes(
  db: AppDb, sqlite: Database.Database, config: AppConfig, drain: GracefulDrainController,
  leases: RuntimeLeaseManager, trends?: TrendsService, options: WebSearchOptions = {},
): Hono<{ Variables: AuthVariables }> {
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', requireAuth(db));

  const owned = (id: string, ownerId: string) => and(eq(sessions.id, id), eq(sessions.ownerId, ownerId));
  const getSession = (id: string, ownerId: string): FreeChatSessionDTO | undefined =>
    db.select().from(sessions).where(owned(id, ownerId)).get();
  const missing = { error: '对话不存在或无访问权限' };

  app.get('/web-search-status', c => c.json(getWebSearchStatus(db)));

  app.get('/sessions', c => {
    const rows: FreeChatSessionDTO[] = db.select().from(sessions)
      .where(eq(sessions.ownerId, c.get('currentUser').id)).orderBy(desc(sessions.updatedAt), sql`rowid DESC`).all();
    if (c.req.query('includeLatestMessages') === '1' && rows[0]) {
      const latestRows = db.select().from(messages).where(eq(messages.sessionId, rows[0].id))
        .orderBy(asc(messages.createdAt), sql`rowid ASC`).all();
      return c.json({
        sessions: rows,
        latestSessionId: rows[0].id,
        latestMessages: latestRows.map(messageDTO),
      });
    }
    return c.json({ sessions: rows });
  });

  app.post('/sessions', async c => {
    const raw = await c.req.text();
    const parsed = sessionSchema.safeParse(raw ? await c.req.json().catch(() => null) : {});
    if (!parsed.success) return c.json({ error: '对话设置有误' }, 400);
    const { title, modelConfigId, ...settings } = parsed.data;
    const now = new Date().toISOString();
    const session = db.insert(sessions).values({
      id: generateId(), ownerId: c.get('currentUser').id, title: title || '新对话',
      modelConfigId: resolveDefaultChatModelConfigId(sqlite, modelConfigId),
      ...settings, createdAt: now, updatedAt: now,
    }).returning().get();
    return c.json({ session }, 201);
  });

  app.patch('/sessions/:sessionId', async c => {
    const parsed = sessionSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: '对话设置有误' }, 400);
    const { modelConfigId } = parsed.data;
    if (modelConfigId && resolveDefaultChatModelConfigId(sqlite, modelConfigId) !== modelConfigId) {
      return c.json({ error: '所选模型不可用' }, 400);
    }
    const session = db.update(sessions).set({ ...parsed.data, updatedAt: new Date().toISOString() })
      .where(owned(c.req.param('sessionId'), c.get('currentUser').id)).returning().get();
    return session ? c.json({ session }) : c.json(missing, 404);
  });

  app.delete('/sessions/:sessionId', c => {
    const ownerId = c.get('currentUser').id;
    const id = c.req.param('sessionId');
    const result = sqlite.transaction(() => {
      if (!getSession(id, ownerId)) return 'missing';
      if (leases.hasActiveChatStreamInTx(FREE_CHAT_LEASE_PREFIX + id)) return 'busy';
      const files = db.select({ path: attachments.filePath }).from(attachments)
        .where(and(eq(attachments.sessionId, id), eq(attachments.ownerId, ownerId), eq(attachments.kind, 'image'))).all();
      db.delete(sessions).where(owned(id, ownerId)).run();
      return files;
    }).immediate();
    if (result === 'missing') return c.json(missing, 404);
    if (result === 'busy') return c.json({ error: '该对话正在生成，请先停止再删除' }, 409);
    for (const file of result) deleteImageAttachmentFile(config.attachmentsDir, file.path);
    return c.json({ ok: true });
  });

  app.get('/sessions/:sessionId/messages', c => {
    const sessionId = c.req.param('sessionId');
    if (!getSession(sessionId, c.get('currentUser').id)) return c.json(missing, 404);
    const rows = db.select().from(messages).where(eq(messages.sessionId, sessionId))
      .orderBy(asc(messages.createdAt), sql`rowid ASC`).all();
    return c.json({ messages: rows.map(messageDTO) });
  });

  app.post('/messages/:messageId/feedback', async c => {
    const parsed = feedbackSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: '反馈参数有误' }, 400);
    const mine = db.select({ id: sessions.id }).from(sessions).where(eq(sessions.ownerId, c.get('currentUser').id));
    const result = db.update(messages).set(parsed.data)
      .where(and(eq(messages.id, c.req.param('messageId')), inArray(messages.sessionId, mine))).run();
    return result.changes ? c.json({ ok: true, ...parsed.data }) : c.json({ error: '消息不存在或无访问权限' }, 404);
  });

  app.post('/sessions/:sessionId/attachments', async c => {
    const sessionId = c.req.param('sessionId');
    const ownerId = c.get('currentUser').id;
    if (!getSession(sessionId, ownerId)) return c.json(missing, 404);
    let file: FormDataEntryValue | null;
    try {
      file = (await readBoundedFormData(c.req.raw, CHAT_ATTACHMENT_LIMIT_BYTES, '单个附件不能超过 20 MB')).get('file');
    } catch (err) {
      if (err instanceof BodyTooLargeError) throw err;
      return c.json({ error: '请选择图片或参考文档' }, 400);
    }
    if (!(file instanceof File)) return c.json({ error: '请选择图片或参考文档' }, 400);
    if (file.size > 20 * 1024 * 1024) return c.json({ error: '单个附件不能超过 20 MB' }, 413);
    const data = Buffer.from(await file.arrayBuffer());
    const row: typeof attachments.$inferSelect = {
      id: generateId(), ownerId, sessionId, kind: 'document', fileName: file.name, mimeType: file.type,
      byteSize: data.length, width: 0, height: 0, filePath: '', contentText: '', createdAt: new Date().toISOString(),
    };
    let ext: ReturnType<typeof validateAndInspectImageAttachment>['ext'] | undefined;
    try {
      if (isLikelyImageUpload(file.name, file.type, data)) {
        if (data.length > MAX_IMAGE_ATTACHMENT_BYTES) return c.json({ error: '单张图片不能超过 10 MB' }, 413);
        const image = validateAndInspectImageAttachment(file.name, data);
        row.kind = 'image';
        row.mimeType = image.mimeType;
        row.width = image.width;
        row.height = image.height;
        ext = image.ext;
        row.fileName = sanitizeImageFileName(file.name, ext);
      } else {
        row.contentText = (await parseChatAttachment(file.name, data)).text.trim();
        if (!row.contentText) return c.json({ error: '附件内容为空' }, 400);
      }
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '附件解析失败' }, 400);
    }
    try {
      if (ext) row.filePath = saveImageAttachmentFile(config.attachmentsDir, row.id, ext, data);
      const saved = sqlite.transaction(() => {
        if (!getSession(sessionId, ownerId)) return false;
        db.insert(attachments).values(row).run();
        return true;
      }).immediate();
      if (!saved) {
        if (row.filePath) deleteImageAttachmentFile(config.attachmentsDir, row.filePath);
        return c.json(missing, 404);
      }
    } catch {
      if (row.filePath) deleteImageAttachmentFile(config.attachmentsDir, row.filePath);
      return c.json({ error: '附件保存失败，请重试' }, 500);
    }
    if (row.kind === 'image' && row.filePath) {
      warmImageAttachmentThumbInBackground(config.attachmentsDir, row.filePath, row.mimeType || 'image/png');
    }
    return c.json({ attachment: attachmentRef(row) }, 201);
  });

  app.get('/attachments/:attachmentId/file', async c => {
    const row = db.select().from(attachments).where(and(
      eq(attachments.id, c.req.param('attachmentId')), eq(attachments.ownerId, c.get('currentUser').id),
      eq(attachments.kind, 'image'),
    )).get();
    if (!row) return c.json({ error: '图片不存在或无访问权限' }, 404);
    const variant = parseImageAttachmentVariant(c.req.query('size'));
    const img = await readImageAttachmentVariant(config.attachmentsDir, row.filePath, row.mimeType, variant);
    if (!img) return c.json({ error: '图片不存在或无访问权限' }, 404);
    return new Response(new Uint8Array(img.bytes), { headers: {
      'Content-Type': img.mime, 'Content-Length': String(img.bytes.length), 'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'",
    } });
  });

  app.delete('/attachments/:attachmentId', c => {
    const ownerId = c.get('currentUser').id;
    const attachmentId = c.req.param('attachmentId');
    const result = sqlite.transaction(() => {
      const row = db.select().from(attachments).where(and(
        eq(attachments.id, attachmentId), eq(attachments.ownerId, ownerId),
      )).get();
      if (!row) return 'missing' as const;
      if (leases.hasActiveChatStreamInTx(FREE_CHAT_LEASE_PREFIX + row.sessionId)) return 'busy' as const;
      const used = sqlite.prepare<[string, string], { hit: number }>(
        `SELECT 1 AS hit FROM free_chat_messages WHERE session_id = ? AND instr(attachments_json, ?) > 0 LIMIT 1`,
      ).get(row.sessionId, `"id":"${attachmentId}"`);
      if (used) return 'in_use' as const;
      db.delete(attachments).where(and(eq(attachments.id, attachmentId), eq(attachments.ownerId, ownerId))).run();
      return row.kind === 'image' ? row.filePath : '';
    }).immediate();
    if (result === 'missing') return c.json({ error: '附件不存在或无访问权限' }, 404);
    if (result === 'busy') return c.json({ error: '该对话正在生成，暂不可删除附件' }, 409);
    if (result === 'in_use') return c.json({ error: '该附件已用于历史消息，无法删除' }, 409);
    if (result) deleteImageAttachmentFile(config.attachmentsDir, result);
    return c.json({ ok: true });
  });

  app.post('/sessions/:sessionId/send', async c => {
    const parsed = sendSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: '提问或对话参数有误' }, 400);
    const input = parsed.data;
    const ownerId = c.get('currentUser').id;
    const sessionId = c.req.param('sessionId');
    const leaseKey = FREE_CHAT_LEASE_PREFIX + sessionId;
    const leaseToken = generateId();
    const admission = sqlite.transaction(() => {
      const session = getSession(sessionId, ownerId);
      if (!session) return 'missing';
      if (!sqlite.prepare("SELECT 1 FROM users WHERE id = ? AND status = 'active'").get(ownerId)) return 'disabled';
      const outcome = leases.tryAcquireChatStreamWithLimits(leaseKey, ownerId, { leaseToken });
      return outcome === 'acquired' ? session : outcome;
    }).immediate();
    if (admission === 'missing') return c.json(missing, 404);
    if (admission === 'disabled') return c.json({ error: '账号已停用' }, 403);
    if (admission === 'session_busy') return c.json({ error: '该对话正在生成，请稍后再试' }, 409);
    if (typeof admission === 'string') return c.json({
      code: 'CONCURRENCY_LIMIT',
      error: admission === 'user_limit' ? '最多同时生成 5 个自由对话，请稍后再试' : '当前生成任务已满，请稍后再试',
    }, 429);

    let started = false;
    try {
      const session = admission;
      const target = resolveChatModelTarget(db, config, input.modelConfigId ?? session.modelConfigId);
      if (!target || (input.modelConfigId && target.modelConfigId !== input.modelConfigId)) {
        return c.json({ error: '所选模型不可用，请选择已启用的模型' }, 400);
      }
      const regenerateId = input.regenerateFromMessageId;
      let userMessageId = generateId();
      const assistantMessageId = generateId();
      let prompt = input.prompt;
      let mentions: MentionRef[] = input.mentions;
      let resolvedContextWorkId: string | null = mentions.length ? (input.contextWorkId ?? null) : null;
      let attachmentIds = input.attachmentIds;
      let beforeRow: number | undefined;
      if (regenerateId) {
        const original = sqlite.prepare<[string, string, string], {
          rowid: number; id: string; role: string; content_text: string;
          mentions_json: string; context_work_id: string | null; attachments_json: string;
        }>(
          "SELECT rowid, id, role, content_text, mentions_json, context_work_id, attachments_json FROM free_chat_messages " +
          "WHERE session_id = ? AND rowid < (SELECT rowid FROM free_chat_messages " +
          "WHERE id = ? AND session_id = ? AND role = 'assistant') ORDER BY rowid DESC LIMIT 1",
        ).get(sessionId, regenerateId, sessionId);
        if (!original || original.role !== 'user') return c.json({ error: '未找到对应的提问与回复' }, 404);
        beforeRow = original.rowid;
        userMessageId = original.id;
        prompt = original.content_text;
        mentions = JSON.parse(original.mentions_json);
        // 重生成严格沿用原提问绑定的作品标识，绝不信任当前抽屉所属作品
        resolvedContextWorkId = original.context_work_id;
        attachmentIds = (JSON.parse(original.attachments_json) as AttachmentRef[]).map(ref => ref.id);
      }
      if (!prompt && !attachmentIds.length) return c.json({ error: '请输入问题或上传附件' }, 400);
      const references: string[] = [];
      if (mentions.length) {
        if (!resolvedContextWorkId) {
          return c.json(
            {
              error: regenerateId
                ? '该条历史提问缺少原作品引用信息，已保留原回复，请重新提问'
                : '使用 @ 引用作品资料时缺少作品标识',
            },
            regenerateId ? 409 : 400,
          );
        }
        const work = db.select({ id: works.id, tagsJson: works.tagsJson, outlineText: works.outlineText })
          .from(works).where(and(eq(works.id, resolvedContextWorkId), eq(works.ownerId, ownerId))).get();
        if (!work) {
          return c.json(
            {
              error: regenerateId
                ? '原引用的作品已删除或无访问权限，已保留原回复'
                : '作品不存在或无访问权限',
            },
            regenerateId ? 409 : 404,
          );
        }
        for (const mention of mentions) {
          const entry = resolveMentionEntry({ sqlite }, work, mention);
          if (regenerateId && !entry.found) {
            return c.json({ error: `原引用的「${mention.label}」已删除或失效，已保留原回复` }, 409);
          }
          references.push('【引用：' + entry.label + '】\n' + entry.text);
        }
      }
      const files = attachmentIds.length ? db.select().from(attachments).where(and(
        eq(attachments.sessionId, sessionId), eq(attachments.ownerId, ownerId), inArray(attachments.id, attachmentIds),
      )).all() : [];
      if (files.length !== attachmentIds.length) return c.json({ error: '附件不存在或不属于当前对话' }, 400);
      files.sort((a, b) => attachmentIds.indexOf(a.id) - attachmentIds.indexOf(b.id));
      const images: { type: 'file'; data: Buffer; mediaType: string }[] = [];
      let imageTokens = 0;
      const hasDocuments = files.some(file => file.kind === 'document');
      for (const file of files) {
        if (file.kind === 'document') {
          references.push('【参考文档：' + file.fileName + '】\n' + file.contentText);
        } else {
          if (images.length >= MAX_IMAGE_ATTACHMENTS_PER_MESSAGE) return c.json({ error: '单次图片数量过多' }, 400);
          const data = readImageAttachmentFile(config.attachmentsDir, file.filePath);
          if (!data) return c.json({ error: '图片已失效，请重新上传' }, 400);
          images.push({ type: 'file', data, mediaType: file.mimeType });
          imageTokens += estimateImageTokens(file.width, file.height);
        }
      }
      const status = getWebSearchStatus(db);
      const effectiveWebSearch = input.webSearchEnabled ?? session.webSearchEnabled;
      const webSearchActive = effectiveWebSearch && status.enabled && status.configured;
      const hasPrivateMaterial = mentions.length > 0 || hasDocuments;
      const publicPrompt = prompt;
      const allowPresearch = !hasPrivateMaterial && canPresearch(publicPrompt);
      prompt ||= '请分析我上传的附件。';
      const text = [prompt, ...references].join('\n\n');
      const contextTurns = input.contextTurns ?? session.contextTurns;
      const history = db.select({ role: messages.role, content: messages.contentText }).from(messages)
        .where(and(eq(messages.sessionId, sessionId), beforeRow ? sql`rowid < ${beforeRow}` : undefined))
        .orderBy(desc(messages.createdAt), sql`rowid DESC`).limit(contextTurns * 2).all();
      const modelMessages: ModelMessage[] = [];
      let available = target.contextLimit - Math.min(target.maxOutputTokens, Math.floor(target.contextLimit / 2)) -
        estimateTokens(SYSTEM + (webSearchActive && !hasPrivateMaterial ? SEARCH_GUIDE : '') + text) - imageTokens;
      if (available < 0) return c.json({ error: '提问或引用资料过长，请精简后重试或切换更大上下文的模型' }, 400);
      for (const item of history) {
        available -= estimateTokens(item.content);
        if (available < 0) break;
        modelMessages.unshift(item);
      }
      if (modelMessages[0]?.role === 'assistant') modelMessages.shift();
      modelMessages.push({
        role: 'user', content: images.length ? [{ type: 'text', text }, ...images] : text,
      });
      const temp = input.temperature === undefined ? session.temperature : input.temperature;
      const turn: Turn = {
        target, modelMessages, hasImages: !!images.length, prompt, publicPrompt,
        webSearchActive, hasPrivateMaterial, allowPresearch,
        temperature: resolveSafeTemperature(temp ?? undefined, target.supportsTemperature, target.maxTemperature),
        sources: [], content: '', reasoning: '',
      };
      // 接纳发送时立即持久化本轮显式携带的会话偏好，避免流式完成时回写覆盖期间的新 PATCH 设置
      const initialPrefUpdates: Partial<typeof sessions.$inferInsert> = {};
      if (input.modelConfigId !== undefined) initialPrefUpdates.modelConfigId = target.modelConfigId;
      if (input.webSearchEnabled !== undefined) initialPrefUpdates.webSearchEnabled = input.webSearchEnabled;
      if (input.contextTurns !== undefined) initialPrefUpdates.contextTurns = input.contextTurns;
      if (input.temperature !== undefined) initialPrefUpdates.temperature = input.temperature;
      if (Object.keys(initialPrefUpdates).length > 0) {
        db.update(sessions)
          .set({ ...initialPrefUpdates, updatedAt: new Date().toISOString() })
          .where(owned(sessionId, ownerId))
          .run();
      }
      const refs = files.map(attachmentRef);
      const save = sqlite.transaction(() => {
        // 同一事务内复核租约，旧槽失权、账号停用后均不得覆盖新回复。
        if (!leases.isChatStreamOwned(leaseKey, leaseToken)) return false;
        const current = getSession(sessionId, ownerId);
        if (!current) return false;
        const now = new Date().toISOString();
        const reply = {
          id: assistantMessageId, contentText: turn.content, reasoningText: turn.reasoning,
          modelDisplayName: target.displayName, sourcesJson: JSON.stringify(turn.sources),
        };
        const first = !sqlite.prepare('SELECT 1 FROM free_chat_messages WHERE session_id = ? LIMIT 1').get(sessionId);
        if (regenerateId) {
          // 原位原子替换，保留原始顺序及其后的其他对话。
          const updated = db.update(messages).set({ ...reply, feedback: null }).where(and(
            eq(messages.id, regenerateId), eq(messages.sessionId, sessionId), eq(messages.role, 'assistant'),
          )).run();
          if (!updated.changes) return false;
        } else {
          db.insert(messages).values({
            id: userMessageId, sessionId, role: 'user', contentText: prompt,
            mentionsJson: JSON.stringify(mentions), contextWorkId: resolvedContextWorkId,
            attachmentsJson: JSON.stringify(refs), createdAt: now,
          }).run();
          db.insert(messages).values({ ...reply, sessionId, role: 'assistant', createdAt: now }).run();
        }
        const autoTitle = first && (!current.title || current.title === '新对话');
        db.update(sessions).set({
          updatedAt: now,
          ...(autoTitle ? { title: Array.from(prompt.replace(/\s+/gu, ' ')).slice(0, 24).join('') } : {}),
        }).where(owned(sessionId, ownerId)).run();
        return true;
      });

      const abort = new AbortController();
      const controllers = activeStreams.get(ownerId) ?? new Set<AbortController>();
      activeStreams.set(ownerId, controllers);
      controllers.add(abort);
      const timeout = AbortSignal.timeout(720_000);
      const signal = AbortSignal.any([abort.signal, c.req.raw.signal, timeout]);
      const encoder = new TextEncoder();
      let cancelled = false;
      let streamClosed = false;
      let leaseLost = false;
      let settled = false;
      const releaseResources = () => {
        if (settled) return;
        settled = true;
        controllers.delete(abort);
        if (!controllers.size) activeStreams.delete(ownerId);
        leases.releaseChatStream(leaseKey, leaseToken);
        drain.trackStreamEnd();
      };
      drain.trackStreamStart();
      started = true;
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          let heartbeat: ReturnType<typeof setInterval> | null = null;
          const safeEnqueue = (chunk: Uint8Array) => {
            if (cancelled || streamClosed) return false;
            try {
              controller.enqueue(chunk);
              return true;
            } catch {
              streamClosed = true;
              cancelled = true;
              if (heartbeat) {
                clearInterval(heartbeat);
                heartbeat = null;
              }
              abort.abort();
              return false;
            }
          };
          const safeClose = () => {
            if (streamClosed) return;
            streamClosed = true;
            try {
              controller.close();
            } catch {
              // 流已关闭或客户端断开时忽略重复关闭异常
            }
          };
          const emit: Emit = event => {
            safeEnqueue(encoder.encode('data: ' + JSON.stringify(event) + '\n\n'));
          };
          heartbeat = setInterval(() => {
            const renewStatus = leases.renewChatStream(leaseKey, leaseToken);
            if (renewStatus === 'lost') {
              // 租约失权仅中止模型生成，保持下游可写连接以向客户端发送明确错误
              leaseLost = true;
              abort.abort();
              return;
            }
            safeEnqueue(encoder.encode(': ping\n\n'));
          }, LEASE_HEARTBEAT_INTERVAL_MS).unref();
          let errorMessage: string | null = null;
          let saved = false;
          try {
            emit({
              type: 'meta',
              userMessageId,
              assistantMessageId,
              modelDisplayName: target.displayName,
              webSearchActive: webSearchActive && !hasPrivateMaterial,
            });
            try {
              await generate(turn, db, sqlite, config, trends, options, signal, emit);
            } catch (err) {
              if (!signal.aborted) errorMessage = formatUpstreamErrorMessage(err, { hasImages: turn.hasImages });
            }
            if (timeout.aborted) {
              errorMessage = '等待模型回复超时，请稍后重试。';
            } else if (leaseLost) {
              errorMessage = '当前对话连接已失效，回复未保存，请重新发送。';
            }
            if (
              !leaseLost &&
              turn.content.trim() &&
              (!regenerateId || (!signal.aborted && !errorMessage))
            ) {
              saved = save.immediate();
              if (!saved && !signal.aborted) errorMessage = '对话已失效，回复未保存';
            }
          } catch {
            errorMessage = '保存回复失败，请稍后重试';
          } finally {
            if (heartbeat) {
              clearInterval(heartbeat);
              heartbeat = null;
            }
            releaseResources();
            if (!cancelled && !streamClosed) {
              if (errorMessage) emit({ type: 'error', message: errorMessage });
              emit({ type: 'done', saved, assistantMessageId, hadError: !!errorMessage, errorMessage, sources: turn.sources });
              safeClose();
            }
          }
        },
        cancel() {
          cancelled = true;
          streamClosed = true;
          abort.abort();
        },
      });
      return new Response(body, { headers: {
        'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-store, no-transform',
        'X-Accel-Buffering': 'no', 'X-Content-Type-Options': 'nosniff',
      } });
    } finally {
      if (!started) leases.releaseChatStream(leaseKey, leaseToken);
    }
  });

  return app;
}
