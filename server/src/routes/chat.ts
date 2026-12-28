import { Hono } from 'hono';
import type Database from 'better-sqlite3';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { stepCountIs, streamText, type ModelMessage } from 'ai';
import { z } from 'zod';
import {
  ChatModeSchema,
  MentionRefSchema,
  QuickAiActionSchema,
  countNovelWords,
  estimateTokens,
  stripLeakedWorkspaceActionLog,
  type AgentActionItemDTO,
  type AgentWorkChangeScope,
  type AttachmentRef,
  type ChatMessageDTO,
  type ChatSessionDTO,
  type MentionRef,
  type QuickAiAction,
} from '@luobi/shared';
import type { AppConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { ChatRunManager } from '../lib/chat-runs.js';
import {
  evaluateChapterWordCount,
  isSkipUnderlengthChapterIntent,
  resolveSessionChapterWordTarget,
} from '../lib/chapter-word-target.js';
import type { GracefulDrainController } from '../lib/drain.js';
import type { RuntimeLeaseManager } from '../lib/runtime-lease.js';
import {
  agentActionLogs,
  chapters,
  chatAttachments,
  chatMessages,
  chatSessions,
  modelConfigs,
  modelProviders,
  skills,
  works,
} from '../db/schema.js';
import { decryptSecret, generateId } from '../lib/crypto.js';
import { requireAuth, type AuthVariables } from '../lib/auth.js';
import { BodyTooLargeError, readBoundedFormData } from '../lib/body-limit.js';
import { parseChatAttachment } from '../lib/file-parser.js';
import {
  MAX_IMAGE_ATTACHMENTS_PER_MESSAGE,
  MAX_IMAGE_ATTACHMENT_BYTES,
  deleteImageAttachmentFile,
  estimateImageTokens,
  isLikelyImageUpload,
  parseImageAttachmentVariant,
  readImageAttachmentFile,
  readImageAttachmentVariant,
  sanitizeImageFileName,
  saveImageAttachmentFile,
  toAttachmentRefDTO,
  validateAndInspectImageAttachment,
  warmImageAttachmentThumbInBackground,
} from '../lib/image-attachment.js';
import {
  assembleNovelContext,
  buildXiaobaoDocAttachmentGuide,
  buildXiaobaoVisionGuide,
  type HistoryTurnInput,
  type MemoryJobRunner,
} from '../lib/memory.js';
import type { TrendsService } from '../lib/trends-service.js';
import {
  StaleDeleteConfirmError,
  UndoBusyError,
  XIAOBAO_READONLY_TOOL_SYSTEM_GUIDE,
  XIAOBAO_TOOL_SYSTEM_GUIDE,
  createXiaobaoWorkspaceTools,
  decideAgentDeleteAction,
  estimateToolSetTokens,
  getAgentActionsBySession,
  undoMessageAgentActions,
} from '../lib/agent-tools.js';
import {
  createLanguageModelFromTarget,
  decryptCustomHeaders,
  formatUpstreamErrorMessage,
  isExplicitToolUnsupportedError,
  isRetryableUpstreamError,
  isUnsupportedVisionError,
  isUpstreamImageContentError,
  resolveSafeTemperature,
  type ResolvedModelTarget,
} from '../lib/relay.js';

const MAX_ATTACHMENT_UPLOAD_BYTES = 22 * 1024 * 1024;
const MAX_ATTACHMENT_FILE_BYTES = 20 * 1024 * 1024;
const MAX_PROMPT_WORDS = 50000;
const MAX_UPSTREAM_RETRIES = 5;
const UPSTREAM_RETRY_DELAYS_MS = process.env.VITEST
  ? [10, 10, 10, 10, 10]
  : [1000, 2000, 3500, 5000, 8000];
/** 纯图未输入文字时的默认安全提问（仅识图并询问意图，不擅自写书） */
const DEFAULT_IMAGE_ONLY_PROMPT = '请先识别并描述我发送的截图内容，并询问我接下来希望怎么处理。';
const DEFAULT_DOC_ONLY_PROMPT = '请结合我上传的参考文档进行分析与创作建议。';
const SMALL_WINDOW_NO_TOOLS_GUIDE =
  '【窗口限制提示】当前所选模型上下文窗口较小，本轮仅提供对话与识图解答，暂不启用直接写入工作台的工具；切勿声称已修改或新建作品内容。';

let cachedToolDefTokensFull: number | null = null;
let cachedToolDefTokensReadOnly: number | null = null;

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

const CreateSessionSchema = z.object({
  title: z.string().trim().min(1).max(80).default('新对话'),
  mode: ChatModeSchema.default('novel_assistant'),
  modelConfigId: z.string().nullable().optional(),
  skillId: z.string().nullable().optional(),
  styleSkillId: z.string().nullable().optional(),
  temperature: z.number().min(0).max(2).default(0.7),
  temperatureEnabled: z.boolean().default(true),
  contextTurns: z.number().int().min(0).max(100).default(50),
});

const UpdateSessionSchema = z.object({
  title: z.string().trim().min(1).max(80).optional(),
  modelConfigId: z.string().nullable().optional(),
  skillId: z.string().nullable().optional(),
  styleSkillId: z.string().nullable().optional(),
  temperature: z.number().min(0).max(2).optional(),
  temperatureEnabled: z.boolean().optional(),
  contextTurns: z.number().int().min(0).max(100).optional(),
});

const SendChatSchema = z.object({
  prompt: z.string().trim().max(150000).default(''),
  mentions: z.array(MentionRefSchema).max(30).default([]),
  attachmentIds: z.array(z.string().min(1)).max(10).default([]),
  currentChapterId: z.string().nullable().optional(),
  /** 可选：前端预保存后确认的当前章节版本号，服务端在组装上下文前核验防保存竞态 */
  expectedChapterVersion: z.number().int().positive().optional(),
  selectedText: z.string().max(40000).nullable().optional(),
  quickAction: QuickAiActionSchema.optional(),
  regenerateFromMessageId: z.string().optional(),
  /** 可选：前端单次发送的稳定幂等键，防止代理超时或链路波动自动重试导致重复创建/双写 */
  clientRequestId: z.string().trim().min(1).max(80).optional(),
  mode: ChatModeSchema.optional(),
  modelConfigId: z.string().nullable().optional(),
  skillId: z.string().nullable().optional(),
  styleSkillId: z.string().nullable().optional(),
  temperature: z.number().min(0).max(2).optional(),
  temperatureEnabled: z.boolean().optional(),
  contextTurns: z.number().int().min(0).max(100).optional(),
});

const FeedbackSchema = z.object({
  feedback: z.enum(['up', 'down']).nullable(),
});

const DecideDeleteActionSchema = z.object({
  decision: z.enum(['confirm', 'cancel']),
});

/** 检测上游模型是否明确不支持工具调用（含 4xx 及部分中转站 500 包装的明确提示），用于自动无感降级 */
export function isUnsupportedToolsError(err: unknown, hasImages = false): boolean {
  if (isExplicitToolUnsupportedError(err)) return true;
  if (isUnsupportedVisionError(err, { hasImages }) || isUpstreamImageContentError(err, { hasImages })) {
    return false;
  }
  let current = err;
  let description = '';
  let statusCode = 0;
  for (let depth = 0; current && depth < 6; depth++) {
    if (typeof current !== 'object') {
      if (typeof current === 'string') description += ' ' + current;
      break;
    }
    const entry = current as Record<string, unknown>;
    const st = Number(entry.statusCode ?? entry.status);
    if (!statusCode && Number.isFinite(st) && st > 0) statusCode = st;
    description +=
      ' ' +
      [entry.name, entry.message, entry.responseBody]
        .filter((v) => typeof v === 'string')
        .join(' ');
    current = entry.lastError ?? entry.cause;
  }
  const hasExplicitUnsupportedPhrase =
    /(tool|function|tool_choice|tool_use|function_call).*(not\s+support|unsupported|not\s+allowed|not\s+enabled|disabled|unrecognized)|does\s+not\s+support\s+(tools|function|tool_use)|unsupported.*(tool|function)|不支持.*(工具|函数|function|tool)/i.test(
      description,
    );
  if (hasExplicitUnsupportedPhrase && (!statusCode || [400, 404, 422, 500, 501].includes(statusCode))) {
    return true;
  }
  if (statusCode && ![400, 404, 422, 501].includes(statusCode)) return false;
  return /(tool|function).*(invalid|unknown)|tool_choice/i.test(description);
}

const QUICK_ACTION_PROMPTS: Record<QuickAiAction, string> = {
  continue_text: '请紧密衔接当前章节末尾续写接下来的正文内容',
  continue_plot: '请结合当前剧情、章纲与未回收伏笔推进下一段核心情节',
  proofread: '请对当前内容进行细致纠错与去 AI 味润色，并给出可直接替换的修正稿',
  review: '请以主编标准对照总纲、人物设定与前文记忆对当前内容进行防吃书与合规审稿',
  replace: '请按要求精准重写我选中的段落，确保与前后文无缝衔接',
};

/** 编辑器快捷 AI 操作的执行指令：始终随 quickAction 注入，不影响对话气泡的简洁展示 */
export const QUICK_ACTION_GUIDES: Record<QuickAiAction, string> = {
  continue_text: `【快捷指令·续写正文】
1. 紧接当前章节末尾最后的动作、对话反应或未落地场景自然续写，严禁重复叙述上文已写过的剧情。若作者未指定字数：空白章直接写出 2400–2600 字完整章节正文；已有正文时顺畅补足本章至约 2400–2600 字（若本章已接近或达到该篇幅，则自然写完当前完整场景）。若作者指定了字数，则按作者要求执行。
2. 严格对齐人称、时代基调、人物当前状态与前文伏笔；用具体动作、细节与潜台词演出来，少写空洞心理总结。
3. 禁用陈腐 AI 模板词与章末强行升华总结；直接输出可入稿的纯净正文，不要加章节标题或开场白。`,
  continue_plot: `【快捷指令·推进剧情】
1. 基于当前章节进展、章纲与未回收伏笔，推动下一段核心矛盾升级或信息差反转。
2. 人物行为与动机前后自洽，反派与配角智商在线，冲突靠博弈而非无脑巧合解决；每段推进须落到局势实质变化。
3. 自然承接前文状态，章尾停在悬念、变故或抉择卡点，直接输出高质量正文。`,
  proofread: `【快捷指令·纠错润色】
1. 先排查错别字、病句、标点误用、人称跳切与称谓细节矛盾，再执行网文去 AI 味精修：
   - 优先清理明显的 AI 套话：无靶子的“不是 A，而是 B / 是 A，不是 B”与三段式否定、英文腔否定对偶、报告推导词、虚胖动词（进行讨论→讨论）、句间堆砌连词、模板比喻与油腻套词（空气仿佛凝固/喉结轻滚/眸色一暗）、流水账动作清单、全知路人点名册、章末感悟升华与预告腔；
   - 严防误杀网文手感：单用贴合节拍的网文常用词（轻笑、脸色一变、合理情绪直写与利害算账）不要删；破除全靠生理微动作演情绪，以行动推进为主、关键处允许直白点破，砍掉不改局的环境摆设。
2. 严守原剧情事实、设定、事件顺序、伏笔与各角色不同声口，不擅自改写关键情节，不把网文改成慢热严肃文学；以替换和精简为主，不灌水拉长字数。
3. 先简明列出【问题清单（原句 → 改法）】（不超过 5 条），再将可直接替换原文的完整精修稿放在 <<<DRAFT:精修稿>>> 与 <<<END_DRAFT>>> 之间（全文只用一对标记，问题清单放在块外）。`,
  review: `【快捷指令·主编审稿与防吃书】
请对照本书总纲、人物卡、世界观、前文记忆与未回收伏笔执行分层审稿：
1. 【阻断级 · 合规与硬吃书】：排查平台内容合规风险，以及时间线、空间位置、视角越界、境界战力、伤势与持有物件的前后矛盾；
2. 【体验级 · 人设与节奏】：检查人物是否 OOC、开篇抓力、注水段落与章尾钩子力度；
3. 【润色级 · 文风与可读性】：指出过长文字墙、对话混段、高频套词与错别字。
每条问题须给出原句定位与可直接替换的改写示范（可直接入稿的修改段落请放在 <<<DRAFT:修改示范>>> 与 <<<END_DRAFT>>> 之间），文末给出综合过审结论（可直接发布 / 建议修改后发布 / 拦截必改）。`,
  replace: `【快捷指令·局部无缝重写】
1. 仅重写与精修【作者选中段落】，严格执行作者本轮修改要求，严守原剧情意图、人物关系与角色声口：清理无靶子“不是……而是……”、否定对偶、报告推导词、虚胖动词、模板比喻、流水账动作清单与无功能环境摆设，不误杀贴合语境的网文常用词（如轻笑、脸色一变），也不把直白情绪硬改成生硬微动作。
2. 除非作者要求扩写，以替换和精简为主，不无故拉长选段；确保与选区前后的场景、语气、人称和剧情因果无缝衔接，绝对禁止重复选区前后已有的文句。
3. 直接输出可直接替换原文的精修版本，不要输出“重写后：”等前缀、解释说明或引号包裹。`,
};

function safeJson<T>(str: string | null | undefined, fallback: T): T {
  if (!str) return fallback;
  try {
    return JSON.parse(str) as T;
  } catch {
    return fallback;
  }
}

function toSessionDTO(row: typeof chatSessions.$inferSelect): ChatSessionDTO {
  return {
    id: row.id,
    workId: row.workId,
    ownerId: row.ownerId,
    title: row.title,
    mode: row.mode === 'free' ? 'free' : 'novel_assistant',
    modelConfigId: row.modelConfigId,
    skillId: row.skillId,
    styleSkillId: row.styleSkillId ?? null,
    temperature: row.temperature,
    temperatureEnabled: Boolean(row.temperatureEnabled),
    contextTurns: row.contextTurns,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** 校验当前用户有权使用且已启用的技能，避免无效/越权 ID 写入外键或注入提示词 */
function resolveAccessibleSkill(
  db: AppDb,
  userId: string,
  skillId: string | null | undefined,
): typeof skills.$inferSelect | null {
  if (!skillId) return null;
  const sk = db.select().from(skills).where(eq(skills.id, skillId)).get();
  if (!sk || !sk.enabled) return null;
  if (sk.scope !== 'public' && sk.ownerId !== userId) return null;
  return sk;
}

/** 组合「正文写作要求」与「写作风格」两套技能提示词，单选时保持精简，双选时明确主骨架与叠加质感分工 */
function buildCombinedSkillSystemPrompt(
  writingSkill: typeof skills.$inferSelect | null,
  styleSkill: typeof skills.$inferSelect | null,
): string | null {
  if (writingSkill && styleSkill) {
    return [
      '【组合写作技能：请同时执行以下两项要求——以「正文写作要求」为叙事与结构主骨架，叠加落实「写作风格」的文风、去 AI 味、情绪或节奏质感】',
      `【一、正文写作要求：${writingSkill.name}】\n${writingSkill.systemPrompt}`,
      `【二、叠加写作风格：${styleSkill.name}】\n（请将以下风格、精修或情绪要求直接融入本轮创作与修改输出中；若任务形态侧重不同，以作者本轮具体指令和正文写作要求为主骨架，完整落实本项的表达质感与禁忌规则）\n${styleSkill.systemPrompt}`,
    ].join('\n\n');
  }
  if (writingSkill) return writingSkill.systemPrompt;
  if (styleSkill) return styleSkill.systemPrompt;
  return null;
}

function toMessageDTO(
  row: typeof chatMessages.$inferSelect,
  agentActions?: AgentActionItemDTO[],
): ChatMessageDTO {
  return {
    id: row.id,
    sessionId: row.sessionId,
    role: row.role === 'assistant' ? 'assistant' : 'user',
    contentText: row.contentText,
    reasoningText: row.reasoningText,
    modelDisplayName: row.modelDisplayName,
    mentions: safeJson<MentionRef[]>(row.mentionsJson, []),
    attachments: safeJson<AttachmentRef[]>(row.attachmentsJson, []),
    contextPreview: safeJson<string[]>(row.contextPreviewJson, []),
    ...(agentActions && agentActions.length > 0 ? { agentActions } : {}),
    feedback: row.feedback === 'up' || row.feedback === 'down' ? row.feedback : null,
    createdAt: row.createdAt,
  };
}

export function resolveChatModelTarget(
  db: AppDb,
  config: AppConfig,
  requestedModelId?: string | null,
): ResolvedModelTarget | null {
  const allProviders = db
    .select()
    .from(modelProviders)
    .where(eq(modelProviders.enabled, true))
    .all();
  const providerMap = new Map(allProviders.map((p) => [p.id, p]));

  const enabledModels = db
    .select()
    .from(modelConfigs)
    .where(eq(modelConfigs.enabled, true))
    .orderBy(desc(modelConfigs.isDefaultChat), asc(modelConfigs.sortOrder), asc(modelConfigs.id))
    .all()
    .filter((m) => providerMap.has(m.providerId));

  const picked =
    (requestedModelId ? enabledModels.find((m) => m.id === requestedModelId) : undefined) ??
    enabledModels[0];

  if (!picked) return null;
  const provider = providerMap.get(picked.providerId);
  if (!provider) return null;

  return {
    providerId: provider.id,
    providerName: provider.name,
    protocol: provider.protocol as ResolvedModelTarget['protocol'],
    baseUrl: provider.baseUrl,
    apiKey: decryptSecret(provider.apiKeyEncrypted, config.appSecret),
    customHeaders: decryptCustomHeaders(provider.customHeadersEncrypted, config.appSecret),
    modelConfigId: picked.id,
    modelId: picked.modelId,
    displayName: picked.displayName,
    contextLimit: picked.contextLimit,
    maxOutputTokens: picked.maxOutputTokens,
    supportsReasoning: Boolean(picked.supportsReasoning),
    reasoningFormat: picked.reasoningFormat as ResolvedModelTarget['reasoningFormat'],
    supportsTemperature: Boolean(picked.supportsTemperature),
    maxTemperature: picked.maxTemperature,
  };
}

/** 严格校验显式指定的模型 ID 是否精确对应一个已启用模型及其已启用通道 */
function findEnabledChatModelConfigId(
  sqlite: Database.Database,
  modelConfigId: string,
): string | null {
  if (!modelConfigId || modelConfigId.trim() !== modelConfigId) return null;
  const exact = sqlite
    .prepare<[string], { id: string }>(
      `SELECT m.id
       FROM model_configs m
       JOIN model_providers p ON p.id = m.provider_id
       WHERE m.id = ? AND m.enabled = 1 AND p.enabled = 1
       LIMIT 1`,
    )
    .get(modelConfigId);
  return exact && exact.id === modelConfigId ? exact.id : null;
}

/** 仅解析可用默认模型 ID，不解密供应商密钥（供新建会话等无需发起上游调用的场景使用） */
export function resolveDefaultChatModelConfigId(
  sqlite: Database.Database,
  requestedModelId?: string | null,
): string | null {
  if (requestedModelId) {
    const exact = sqlite
      .prepare<[string], { id: string }>(
        `SELECT m.id
         FROM model_configs m
         JOIN model_providers p ON p.id = m.provider_id
         WHERE m.id = ? AND m.enabled = 1 AND p.enabled = 1
         LIMIT 1`,
      )
      .get(requestedModelId);
    if (exact) return exact.id;
  }
  const fallback = sqlite
    .prepare<[], { id: string }>(
      `SELECT m.id
       FROM model_configs m
       JOIN model_providers p ON p.id = m.provider_id
       WHERE m.enabled = 1 AND p.enabled = 1
       ORDER BY m.is_default_chat DESC, m.sort_order ASC, m.id ASC
       LIMIT 1`,
    )
    .get();
  return fallback?.id ?? null;
}

export function createChatRoutes(
  db: AppDb,
  sqlite: Database.Database,
  config: AppConfig,
  drainController?: GracefulDrainController,
  leaseManager?: RuntimeLeaseManager,
  memoryRunner?: MemoryJobRunner,
  trendsService?: TrendsService,
  chatRunManager = new ChatRunManager(db, sqlite, leaseManager, drainController),
): Hono<{ Variables: AuthVariables }> {
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', requireAuth(db));

  const checkWorkOwner = (workId: string, userId: string) =>
    db
      .select({ id: works.id })
      .from(works)
      .where(and(eq(works.id, workId), eq(works.ownerId, userId)))
      .get();

  // ===== 会话列表 =====
  app.get('/works/:workId/sessions', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!checkWorkOwner(workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const modeFilter = c.req.query('mode');
    const rows = db
      .select()
      .from(chatSessions)
      .where(and(eq(chatSessions.workId, workId), eq(chatSessions.ownerId, user.id)))
      .orderBy(desc(chatSessions.updatedAt))
      .all()
      .filter((r) => (modeFilter === 'free' || modeFilter === 'novel_assistant' ? r.mode === modeFilter : true));

    chatRunManager.reconcileStaleRuns();
    const activeRun = chatRunManager.activeForWork(workId);
    const lastRun = chatRunManager.lastForWork(workId);
    const counts = sqlite.prepare<[string], { sessionId: string; count: number }>(
      `SELECT session_id AS sessionId, COUNT(*) AS count FROM agent_action_logs
       WHERE work_id = ? AND kind = 'delete_request' AND status = 'pending_confirm'
       GROUP BY session_id`,
    ).all(workId);
    const pending = new Map(counts.map((r) => [r.sessionId, r.count]));
    return c.json({
      sessions: rows.map((row) => ({
        ...toSessionDTO(row),
        isRunning: row.id === activeRun?.sessionId,
        activeRunId: row.id === activeRun?.sessionId ? activeRun.runId : null,
        pendingDeleteCount: pending.get(row.id) ?? 0,
      })),
      activeRun,
      lastRun,
      pendingDeleteCount: counts.reduce((sum, r) => sum + r.count, 0),
    });
  });

  // ===== 新建会话 =====
  app.post('/works/:workId/sessions', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!checkWorkOwner(workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const body = await c.req.json().catch(() => ({}));
    const parsed = CreateSessionSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '会话参数有误' }, 400);
    }

    const now = new Date().toISOString();
    const id = generateId();

    const resolvedWritingSkill = resolveAccessibleSkill(db, user.id, parsed.data.skillId);
    const resolvedRawStyleSkill = resolveAccessibleSkill(db, user.id, parsed.data.styleSkillId);
    const resolvedStyleSkill =
      resolvedRawStyleSkill && resolvedRawStyleSkill.id !== resolvedWritingSkill?.id
        ? resolvedRawStyleSkill
        : null;

    const createResult = sqlite
      .transaction(() => {
        let chosenModelConfigId: string | null;
        if (parsed.data.modelConfigId !== undefined && parsed.data.modelConfigId !== null) {
          const validId = findEnabledChatModelConfigId(sqlite, parsed.data.modelConfigId);
          if (!validId) {
            return { kind: 'invalid_model' as const };
          }
          chosenModelConfigId = validId;
        } else {
          chosenModelConfigId = resolveDefaultChatModelConfigId(sqlite, null);
        }

        db.insert(chatSessions)
          .values({
            id,
            workId,
            ownerId: user.id,
            title: parsed.data.title,
            mode: parsed.data.mode,
            modelConfigId: chosenModelConfigId,
            skillId: resolvedWritingSkill?.id ?? null,
            styleSkillId: resolvedStyleSkill?.id ?? null,
            temperature: parsed.data.temperature,
            temperatureEnabled: parsed.data.temperatureEnabled,
            contextTurns: parsed.data.contextTurns,
            createdAt: now,
            updatedAt: now,
          })
          .run();
        const created = db.select().from(chatSessions).where(eq(chatSessions.id, id)).get();
        return { kind: 'ok' as const, created };
      })
      .immediate();

    if (createResult.kind === 'invalid_model') {
      return c.json({ error: '所选模型不存在或已停用，请重新选择可用模型' }, 400);
    }

    return c.json({ session: createResult.created ? toSessionDTO(createResult.created) : null }, 201);
  });

  // ===== 更新会话配置 =====
  app.patch('/sessions/:sessionId', async (c) => {
    const user = c.get('currentUser');
    const sessionId = c.req.param('sessionId');
    const existing = db
      .select()
      .from(chatSessions)
      .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.ownerId, user.id)))
      .get();
    if (!existing) return c.json({ error: '对话不存在或无访问权限' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = UpdateSessionSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '更新参数无效' }, 400);
    }

    const updateResult = sqlite
      .transaction(() => {
        const latest = db
          .select()
          .from(chatSessions)
          .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.ownerId, user.id)))
          .get();
        if (!latest) return { kind: 'not_found' as const };

        const patchData: Partial<typeof chatSessions.$inferInsert> = {
          ...parsed.data,
          updatedAt: new Date().toISOString(),
        };
        if (parsed.data.modelConfigId !== undefined) {
          if (parsed.data.modelConfigId === null) {
            patchData.modelConfigId = null;
          } else {
            const validId = findEnabledChatModelConfigId(sqlite, parsed.data.modelConfigId);
            if (!validId) return { kind: 'invalid_model' as const };
            patchData.modelConfigId = validId;
          }
        }
        if (parsed.data.skillId !== undefined) {
          patchData.skillId = resolveAccessibleSkill(db, user.id, parsed.data.skillId)?.id ?? null;
        }
        if (parsed.data.styleSkillId !== undefined) {
          patchData.styleSkillId =
            resolveAccessibleSkill(db, user.id, parsed.data.styleSkillId)?.id ?? null;
        }
        const effectiveSkillId =
          patchData.skillId !== undefined ? patchData.skillId : latest.skillId;
        const effectiveStyleSkillId =
          patchData.styleSkillId !== undefined ? patchData.styleSkillId : latest.styleSkillId;
        if (effectiveSkillId && effectiveSkillId === effectiveStyleSkillId) {
          patchData.styleSkillId = null;
        }

        db.update(chatSessions)
          .set(patchData)
          .where(eq(chatSessions.id, sessionId))
          .run();

        const updated = db.select().from(chatSessions).where(eq(chatSessions.id, sessionId)).get();
        return { kind: 'ok' as const, updated };
      })
      .immediate();

    if (updateResult.kind === 'not_found') {
      return c.json({ error: '对话不存在或无访问权限' }, 404);
    }
    if (updateResult.kind === 'invalid_model') {
      return c.json({ error: '所选模型不存在或已停用，请重新选择可用模型' }, 400);
    }
    return c.json({ session: updateResult.updated ? toSessionDTO(updateResult.updated) : null });
  });

  app.delete('/sessions/:sessionId', async (c) => {
    const user = c.get('currentUser');
    const sessionId = c.req.param('sessionId');
    const existing = db
      .select()
      .from(chatSessions)
      .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.ownerId, user.id)))
      .get();
    if (!existing) return c.json({ error: '对话不存在或无访问权限' }, 404);

    // 删除会话同时回收仅被本会话引用、在同作品其他会话已无任何引用的图片附件（保留跨会话复用与仍在其他消息里的图）
    const orphanImageFiles = sqlite
      .transaction(() => {
        chatRunManager.reconcileStaleRuns();
        if (chatRunManager.sessionBusy(sessionId)) return null;
        const sessionMsgRows = db
          .select({ attachmentsJson: chatMessages.attachmentsJson })
          .from(chatMessages)
          .where(eq(chatMessages.sessionId, sessionId))
          .all();
        const candidateIds = new Set<string>();
        for (const row of sessionMsgRows) {
          for (const att of safeJson<AttachmentRef[]>(row.attachmentsJson, [])) {
            if (att.kind === 'image' && att.id) candidateIds.add(att.id);
          }
        }
        db.delete(chatSessions).where(eq(chatSessions.id, sessionId)).run();
        if (candidateIds.size === 0) return [] as string[];

        const remainingMsgRows = sqlite
          .prepare<[string], { attachmentsJson: string }>(
            `SELECT m.attachments_json AS attachmentsJson
             FROM chat_messages m
             JOIN chat_sessions s ON s.id = m.session_id
             WHERE s.work_id = ?`,
          )
          .all(existing.workId);
        const stillReferenced = new Set<string>();
        for (const row of remainingMsgRows) {
          for (const att of safeJson<AttachmentRef[]>(row.attachmentsJson, [])) {
            if (att.id) stillReferenced.add(att.id);
          }
        }

        const filesToRemove: string[] = [];
        for (const attId of candidateIds) {
          if (stillReferenced.has(attId)) continue;
          const attRow = db
            .select({ id: chatAttachments.id, kind: chatAttachments.kind, filePath: chatAttachments.filePath })
            .from(chatAttachments)
            .where(
              and(
                eq(chatAttachments.id, attId),
                eq(chatAttachments.workId, existing.workId),
                eq(chatAttachments.ownerId, user.id),
              ),
            )
            .get();
          if (attRow && attRow.kind === 'image') {
            db.delete(chatAttachments).where(eq(chatAttachments.id, attRow.id)).run();
            if (attRow.filePath) filesToRemove.push(attRow.filePath);
          }
        }
        return filesToRemove;
      })
      .immediate();

    if (!orphanImageFiles) {
      return c.json({ error: '小豹正在该对话中后台创作，请先停止后再删除' }, 409);
    }
    for (const relPath of orphanImageFiles) {
      deleteImageAttachmentFile(config.attachmentsDir, relPath);
    }
    return c.json({ ok: true });
  });

  // ===== 获取会话消息 =====
  app.get('/sessions/:sessionId/messages', async (c) => {
    const user = c.get('currentUser');
    const sessionId = c.req.param('sessionId');
    const existing = db
      .select()
      .from(chatSessions)
      .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.ownerId, user.id)))
      .get();
    if (!existing) return c.json({ error: '对话不存在或无访问权限' }, 404);

    const rows = db
      .select()
      .from(chatMessages)
      .where(eq(chatMessages.sessionId, sessionId))
      .orderBy(asc(chatMessages.createdAt), sql`rowid ASC`)
      .all();

    const actionsByMsg = getAgentActionsBySession(db, sessionId);
    return c.json({
      messages: rows.map((row) =>
        toMessageDTO(row, row.role === 'assistant' ? actionsByMsg.get(row.id) : undefined),
      ),
    });
  });

  // ===== 上传聊天参考文档、表格与截图/图片附件（流式硬字节上限拦截 413） =====
  app.post('/works/:workId/attachments', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!checkWorkOwner(workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    let formData: FormData;
    try {
      formData = await readBoundedFormData(
        c.req.raw,
        MAX_ATTACHMENT_UPLOAD_BYTES,
        '单个附件不能超过 20 MB',
      );
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return c.json({ error: err.message }, 413);
      }
      return c.json({ error: '请选择要上传的截图、图片或参考文档' }, 400);
    }
    const file = formData.get('file');
    if (!(file instanceof File)) {
      return c.json({ error: '请选择要上传的截图、图片或参考文档' }, 400);
    }
    if (file.size > MAX_ATTACHMENT_FILE_BYTES) {
      return c.json({ error: '单个参考附件不能超过 20 MB' }, 413);
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const nowIso = new Date().toISOString();

    // 图片/截图分支：按文件头魔数严格校验位图格式，落盘到隔离附件目录
    if (isLikelyImageUpload(file.name, file.type, buffer)) {
      if (buffer.length > MAX_IMAGE_ATTACHMENT_BYTES) {
        return c.json({ error: '单张图片不能超过 10 MB，请压缩或裁剪后再上传' }, 413);
      }
      let inspected: ReturnType<typeof validateAndInspectImageAttachment>;
      try {
        inspected = validateAndInspectImageAttachment(file.name, buffer);
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : '图片格式不受支持或文件已损坏' },
          400,
        );
      }

      const id = generateId();
      const safeDisplayName = sanitizeImageFileName(file.name, inspected.ext);
      let storedRelPath = '';
      try {
        storedRelPath = saveImageAttachmentFile(config.attachmentsDir, id, inspected.ext, buffer);
        db.insert(chatAttachments)
          .values({
            id,
            workId,
            ownerId: user.id,
            kind: 'image',
            fileName: safeDisplayName,
            mimeType: inspected.mimeType,
            filePath: storedRelPath,
            fileSize: inspected.fileSize,
            width: inspected.width,
            height: inspected.height,
            contentText: '',
            wordCount: 0,
            createdAt: nowIso,
          })
          .run();
      } catch (err) {
        if (storedRelPath) {
          deleteImageAttachmentFile(config.attachmentsDir, storedRelPath);
        }
        return c.json(
          { error: err instanceof Error ? err.message : '保存截图失败，请重试' },
          500,
        );
      }

      const ref = toAttachmentRefDTO({
        id,
        kind: 'image',
        fileName: safeDisplayName,
        wordCount: 0,
        mimeType: inspected.mimeType,
        fileSize: inspected.fileSize,
        width: inspected.width,
        height: inspected.height,
      });
      warmImageAttachmentThumbInBackground(config.attachmentsDir, storedRelPath, inspected.mimeType);
      return c.json({ attachment: ref }, 201);
    }

    let parsed: { text: string; formatLabel: string };
    try {
      parsed = await parseChatAttachment(file.name, buffer);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : '文档解析失败，请检查文件是否完整或未加密' },
        400,
      );
    }
    const contentText = parsed.text.trim();
    if (!contentText) {
      return c.json({ error: '附件内容为空' }, 400);
    }

    const wordCount = countNovelWords(contentText);
    const id = generateId();
    db.insert(chatAttachments)
      .values({
        id,
        workId,
        ownerId: user.id,
        kind: 'document',
        fileName: file.name,
        mimeType: '',
        filePath: '',
        fileSize: buffer.length,
        width: 0,
        height: 0,
        contentText,
        wordCount,
        createdAt: nowIso,
      })
      .run();

    const ref = toAttachmentRefDTO({ id, kind: 'document', fileName: file.name, wordCount });
    return c.json({ attachment: ref }, 201);
  });

  // ===== 鉴权读取小豹截图/图片附件内容（严格校验当前登录用户归属） =====
  app.get('/attachments/:attachmentId/content', async (c) => {
    const user = c.get('currentUser');
    const attachmentId = c.req.param('attachmentId');
    const row = db
      .select({
        id: chatAttachments.id,
        kind: chatAttachments.kind,
        mimeType: chatAttachments.mimeType,
        filePath: chatAttachments.filePath,
      })
      .from(chatAttachments)
      .where(and(eq(chatAttachments.id, attachmentId), eq(chatAttachments.ownerId, user.id)))
      .get();
    if (!row || row.kind !== 'image' || !row.filePath) {
      return c.json({ error: '图片不存在或无访问权限' }, 404);
    }
    const variant = parseImageAttachmentVariant(c.req.query('size'));
    const img = await readImageAttachmentVariant(
      config.attachmentsDir,
      row.filePath,
      row.mimeType || 'image/png',
      variant,
    );
    if (!img) {
      return c.json({ error: '图片文件已失效或已被清理' }, 404);
    }
    return new Response(new Uint8Array(img.bytes), {
      status: 200,
      headers: {
        'Content-Type': img.mime,
        'Content-Length': String(img.bytes.length),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'",
      },
    });
  });

  // ===== 赞 / 踩反馈 =====
  app.post('/messages/:messageId/feedback', async (c) => {
    const user = c.get('currentUser');
    const messageId = c.req.param('messageId');
    const msg = db.select().from(chatMessages).where(eq(chatMessages.id, messageId)).get();
    if (!msg) return c.json({ error: '消息不存在' }, 404);

    const sess = db
      .select()
      .from(chatSessions)
      .where(and(eq(chatSessions.id, msg.sessionId), eq(chatSessions.ownerId, user.id)))
      .get();
    if (!sess) return c.json({ error: '无权操作该消息' }, 403);

    const body = await c.req.json().catch(() => null);
    const parsed = FeedbackSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: '反馈值不合法' }, 400);

    db.update(chatMessages)
      .set({ feedback: parsed.data.feedback })
      .where(eq(chatMessages.id, messageId))
      .run();

    return c.json({ ok: true });
  });

  // ===== 一键撤销某条小豹消息产生的工作台修改 =====
  app.post('/messages/:messageId/undo', async (c) => {
    const user = c.get('currentUser');
    const messageId = c.req.param('messageId');
    const msg = db.select().from(chatMessages).where(eq(chatMessages.id, messageId)).get();
    if (!msg) return c.json({ error: '消息不存在' }, 404);

    const sess = db
      .select()
      .from(chatSessions)
      .where(and(eq(chatSessions.id, msg.sessionId), eq(chatSessions.ownerId, user.id)))
      .get();
    if (!sess) return c.json({ error: '无权操作该消息' }, 403);

    try {
      const result = undoMessageAgentActions({
        db,
        sqlite,
        memoryRunner,
        workId: sess.workId,
        ownerId: user.id,
        sessionId: sess.id,
        messageId: msg.id,
        // 在同一 .immediate() 写事务内校验整部作品是否正有活跃小豹任务，杜绝跨会话撤销干扰写作
        isSessionBusyInTx: () => chatRunManager.workBusy(sess.workId),
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof UndoBusyError) {
        return c.json({ error: err.message }, 409);
      }
      return c.json(
        { error: err instanceof Error ? err.message : '撤销本次修改失败，请重试' },
        400,
      );
    }
  });

  // ===== 确认或取消小豹提出的删除请求 =====
  app.post('/actions/:actionId/decide', async (c) => {
    const user = c.get('currentUser');
    const actionId = c.req.param('actionId');
    const body = await c.req.json().catch(() => null);
    const parsed = DecideDeleteActionSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: '请明确选择确认或取消删除' }, 400);
    }

    const row = db
      .select({ id: agentActionLogs.id, workId: agentActionLogs.workId })
      .from(agentActionLogs)
      .where(eq(agentActionLogs.id, actionId))
      .get();
    if (!row) return c.json({ error: '未找到对应的删除确认请求' }, 404);
    if (!checkWorkOwner(row.workId, user.id)) {
      return c.json({ error: '无权操作该删除请求' }, 403);
    }

    try {
      const result = decideAgentDeleteAction({
        db,
        sqlite,
        workId: row.workId,
        ownerId: user.id,
        actionId: row.id,
        decision: parsed.data.decision,
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof StaleDeleteConfirmError) {
        return c.json(
          {
            error: err.message,
            code: 'STALE_DELETE_CONFIRM',
            action: err.staleAction,
            refreshedAction: err.refreshedAction,
          },
          409,
        );
      }
      return c.json(
        { error: err instanceof Error ? err.message : '处理删除请求失败，请重试' },
        400,
      );
    }
  });

  // ===== 核心流式对话接口（并发锁 + 无损重新生成 + 脱敏日志 + 必达终止帧） =====
  app.get('/runs/:runId/stream', (c) => {
    const response = chatRunManager.streamById(c.req.param('runId'), c.get('currentUser').id, c.req.raw.signal);
    return response ?? c.json({ error: '创作任务不存在或无访问权限' }, 404);
  });

  app.post('/runs/:runId/stop', (c) => {
    const runId = c.req.param('runId');
    const result = chatRunManager.requestStopByRunId(runId, c.get('currentUser').id);
    if (!result.found) return c.json({ error: '创作任务不存在或无访问权限' }, 404);
    return c.json({ ok: true, runId, status: result.status, accepted: result.accepted });
  });

  app.post('/sessions/:sessionId/stop', async (c) => {
    const sessionId = c.req.param('sessionId');
    const userId = c.get('currentUser').id;
    if (!sqlite.prepare('SELECT 1 FROM chat_sessions WHERE id = ? AND owner_id = ?').get(sessionId, userId)) {
      return c.json({ error: '对话不存在或无访问权限' }, 404);
    }
    const body = (await c.req.json().catch(() => null)) as { clientRequestId?: unknown } | null;
    const clientRequestId =
      typeof body?.clientRequestId === 'string' && body.clientRequestId.trim()
        ? body.clientRequestId.trim()
        : undefined;
    const { runId, status, accepted } = chatRunManager.requestStopBySessionId(
      sessionId,
      userId,
      clientRequestId,
    );
    return c.json({ ok: true, runId, status, accepted });
  });

  app.post('/sessions/:sessionId/send', async (c) => {
    const user = c.get('currentUser');
    const sessionId = c.req.param('sessionId');
    const session = db
      .select()
      .from(chatSessions)
      .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.ownerId, user.id)))
      .get();
    if (!session) return c.json({ error: '对话不存在或无访问权限' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = SendChatSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '发送参数有误' }, 400);
    }

    const sessionMode = session.mode === 'free' ? 'free' : 'novel_assistant';
    if (parsed.data.mode && parsed.data.mode !== sessionMode) {
      return c.json({ error: '自由对话与小豹长篇会话相互独立，请切换对应模式后发送' }, 400);
    }
    const mode = sessionMode;
    const modelConfigId =
      parsed.data.modelConfigId !== undefined ? parsed.data.modelConfigId : session.modelConfigId;
    const rawSkillId = parsed.data.skillId !== undefined ? parsed.data.skillId : session.skillId;
    const rawStyleSkillId =
      parsed.data.styleSkillId !== undefined ? parsed.data.styleSkillId : session.styleSkillId;
    const temperature = parsed.data.temperature ?? session.temperature;
    const temperatureEnabled = parsed.data.temperatureEnabled ?? Boolean(session.temperatureEnabled);
    const contextTurns = parsed.data.contextTurns ?? session.contextTurns;

    const target = resolveChatModelTarget(db, config, modelConfigId);
    if (!target) {
      return c.json(
        { error: '当前还没有可用的写作模型，请联系管理员在后台添加后再使用小豹' },
        400,
      );
    }

    // 跨请求幂等校验前置：在会话归属与参数解析后、章节版本检查前优先判断是否重放已接收请求，
    // 防止首轮工具修改当前章节后前端重试被 CHAPTER_VERSION_MISMATCH 误拒，且严格按 clientRequestId 精确关联同轮助手回复
    chatRunManager.reconcileStaleRuns();
    const clientRequestId = parsed.data.clientRequestId;
    // 在同一读快照中判断任务与消息，避免另一槽在两次查询之间刚好提交提问。
    const replayRequest = (clientRequestId: string) => sqlite.transaction(() => {
      const prior = chatRunManager.findRequest(sessionId, clientRequestId);
      if (prior?.status === 'running') return chatRunManager.subscribe(prior, c.req.raw.signal);
      const dupUserRow = prior ? { id: prior.userMessageId } : sqlite
        .prepare<[string, string], { id: string }>(
          `SELECT id
           FROM chat_messages
           WHERE session_id = ? AND role = 'user' AND client_request_id = ?
           LIMIT 1`,
        )
        .get(sessionId, clientRequestId);
      if (!dupUserRow) return null;
      const savedAssistant = sqlite
        .prepare<
          [string, string],
          {
            id: string;
            contentText: string;
            reasoningText: string;
            modelDisplayName: string;
            contextPreviewJson: string;
          }
        >(
          `SELECT id, content_text AS contentText, reasoning_text AS reasoningText,
                  model_display_name AS modelDisplayName, context_preview_json AS contextPreviewJson
           FROM chat_messages
           WHERE session_id = ? AND role = 'assistant' AND ${prior ? 'id' : 'client_request_id'} = ?
           LIMIT 1`,
        )
        .get(sessionId, prior?.assistantMessageId ?? clientRequestId);
      const existingAssistant = savedAssistant ?? (prior && {
        id: prior.assistantMessageId,
        contentText: prior.accText,
        reasoningText: prior.accReasoning,
        modelDisplayName: prior.modelDisplayName,
        contextPreviewJson: prior.contextPreviewJson,
      });
      const replayActions = existingAssistant
        ? (getAgentActionsBySession(db, sessionId, existingAssistant.id).get(existingAssistant.id) ?? [])
        : [];
      const replayScopes = new Set(safeJson<AgentWorkChangeScope[]>(prior?.changedScopesJson, []));
      const replayChapterIds = new Set(safeJson<string[]>(prior?.changedChapterIdsJson, []));
      const replayEntityIds = new Set(safeJson<string[]>(prior?.changedEntityIdsJson, []));
      const replayUndoRows = existingAssistant && !prior
        ? db
            .select({ id: agentActionLogs.id, undoPayloadJson: agentActionLogs.undoPayloadJson })
            .from(agentActionLogs)
            .where(
              and(
                eq(agentActionLogs.sessionId, sessionId),
                eq(agentActionLogs.messageId, existingAssistant.id),
              ),
            )
            .all()
        : [];
      const replayUndoMap = new Map(replayUndoRows.map((r) => [r.id, r.undoPayloadJson]));

      // 存量消息没有运行快照，按原有操作日志推导刷新范围。
      for (const act of prior ? [] : replayActions) {
        const hasWorkEffect =
          (act.kind === 'write' && (act.status === 'applied' || act.status === 'undone')) ||
          (act.kind === 'delete_request' && act.status === 'confirmed') ||
          (act.toolName === 'generate_work_cover' && act.status === 'applied');
        if (!hasWorkEffect) continue;
        // 从完整 undo_payload_json 恢复全部受影响章节 ID（避免 affectedTargets 展示截断 12 条导致回放漏刷新邻章）
        const undoEntries = safeJson<Array<{ entityType?: string; entityId?: string }>>(
          replayUndoMap.get(act.id),
          [],
        );
        for (const ue of undoEntries) {
          if (ue.entityType === 'chapter' && ue.entityId) {
            replayScopes.add('catalog');
            replayScopes.add('chapter');
            replayChapterIds.add(ue.entityId);
          } else if (ue.entityType === 'volume' && ue.entityId) {
            replayScopes.add('catalog');
            replayEntityIds.add(ue.entityId);
          }
        }
        for (const t of act.affectedTargets ?? []) {
          if (t.kind === 'work_outline' || t.kind === 'work_detail') {
            replayScopes.add('work');
            replayEntityIds.add(t.kind);
          } else if (t.kind === 'volume_outline') {
            replayScopes.add('catalog');
            if (t.id) replayEntityIds.add(t.id);
          } else if (t.kind === 'chapter_outline' || t.kind === 'chapter_content') {
            replayScopes.add('catalog');
            replayScopes.add('chapter');
            if (t.id) replayChapterIds.add(t.id);
          } else if (t.kind === 'character') {
            replayScopes.add('characters');
            if (t.id) replayEntityIds.add(t.id);
          } else if (t.kind === 'world_setting') {
            replayScopes.add('world_settings');
            if (t.id) replayEntityIds.add(t.id);
          } else if (t.kind === 'inspiration') {
            replayScopes.add('inspirations');
            if (t.id) replayEntityIds.add(t.id);
          } else if (t.kind === 'foreshadowing') {
            replayScopes.add('foreshadowings');
          } else if (t.kind === 'chapter_memory' || t.kind === 'volume_memory') {
            replayScopes.add('memories');
          }
        }
        for (const dt of act.deleteTargets ?? []) {
          if (dt.entityType === 'volume') {
            replayScopes.add('catalog');
            replayScopes.add('chapter');
          } else if (dt.entityType === 'chapter') {
            replayScopes.add('catalog');
            replayScopes.add('chapter');
            replayChapterIds.add(dt.entityId);
          } else if (dt.entityType === 'character') replayScopes.add('characters');
          else if (dt.entityType === 'world_setting') replayScopes.add('world_settings');
          else if (dt.entityType === 'inspiration') replayScopes.add('inspirations');
          else if (dt.entityType === 'foreshadowing') replayScopes.add('foreshadowings');
        }
        if (act.toolName === 'update_work_outline' || act.toolName === 'generate_work_cover') {
          replayScopes.add('work');
        } else if (
          act.toolName === 'create_volume' ||
          act.toolName === 'update_volume' ||
          act.toolName === 'reorder_catalog'
        ) {
          replayScopes.add('catalog');
        } else if (
          act.toolName === 'batch_upsert_chapter_outlines' ||
          act.toolName === 'create_chapter' ||
          act.toolName === 'batch_create_chapters' ||
          act.toolName === 'update_chapter'
        ) {
          replayScopes.add('catalog');
          replayScopes.add('chapter');
        } else if (act.toolName === 'upsert_character') replayScopes.add('characters');
        else if (act.toolName === 'upsert_world_setting') replayScopes.add('world_settings');
        else if (act.toolName === 'upsert_inspiration') replayScopes.add('inspirations');
        else if (act.toolName === 'upsert_foreshadowing') replayScopes.add('foreshadowings');
        else if (act.toolName === 'upsert_memory') replayScopes.add('memories');
      }
      const replayHadIncompleteFailure = prior ? prior.status === 'failed' : !existingAssistant;
      const replayErrorMessage = prior?.errorMessage ?? '上一轮请求未能完成，请重试或重新发送。';
      const enc = new TextEncoder();
      const frames: Array<Record<string, unknown>> = [
        {
          type: 'meta',
          runId: prior?.id,
          userMessageId: dupUserRow.id,
          assistantMessageId: existingAssistant?.id ?? '',
          modelDisplayName: existingAssistant?.modelDisplayName || target.displayName,
          contextPreview: safeJson<string[]>(existingAssistant?.contextPreviewJson, []),
        },
        ...(existingAssistant?.reasoningText
          ? [{ type: 'reasoning', delta: existingAssistant.reasoningText }]
          : []),
        ...replayActions.map((act) => ({ type: 'tool_end', action: act })),
        ...(replayScopes.size > 0
          ? [
              {
                type: 'work_changed',
                scopes: [...replayScopes],
                chapterIds: [...replayChapterIds],
                entityIds: [...replayEntityIds],
              },
            ]
          : []),
        ...(existingAssistant?.contentText
          ? [{ type: 'text', delta: existingAssistant.contentText }]
          : []),
        ...(replayHadIncompleteFailure
          ? [{ type: 'error', message: replayErrorMessage }]
          : []),
        {
          type: 'done',
          assistantMessageId: existingAssistant?.id ?? '',
          saved: Boolean(savedAssistant || prior?.saved),
          aborted: prior?.status === 'stopped',
          hadError: replayHadIncompleteFailure,
          ...(replayHadIncompleteFailure ? { errorMessage: replayErrorMessage } : {}),
        },
      ];
      const bodyBytes = enc.encode(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(''));
      return new Response(bodyBytes, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
        },
      });
    }).deferred();
    const replay = clientRequestId && replayRequest(clientRequestId);
    if (replay) return replay;

    interface HistoryQueryRow {
      id: string;
      role: string;
      contentText: string;
      mentionsJson: string;
      attachmentsJson: string;
      chapterVersionsJson: string;
      createdAt: string;
    }

    let effectivePrompt = parsed.data.prompt;
    let effectiveMentions: MentionRef[] = parsed.data.mentions;
    let effectiveAttachmentIds: string[] = parsed.data.attachmentIds;
    let historyRows: HistoryQueryRow[] = [];
    let hasExistingMessages = false;
    let userMessageId = '';
    let regenerateDeleteIds: string[] = [];
    let isRegenerate = false;

    if (parsed.data.regenerateFromMessageId) {
      // 统一按 created_at ASC, rowid ASC 稳定排序，杜绝同毫秒随机 UUID 颠倒 user/assistant 顺序
      const existingMessages = sqlite
        .prepare<[string], HistoryQueryRow>(
          `SELECT id, role, content_text AS contentText, mentions_json AS mentionsJson, attachments_json AS attachmentsJson, chapter_versions_json AS chapterVersionsJson, created_at AS createdAt
           FROM chat_messages
           WHERE session_id = ?
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(sessionId);
      hasExistingMessages = existingMessages.length > 0;
      const targetIdx = existingMessages.findIndex(
        (m) => m.id === parsed.data.regenerateFromMessageId && m.role === 'assistant',
      );
      if (targetIdx <= 0) {
        return c.json({ error: '未找到可重新生成的历史回复' }, 404);
      }
      const prevUserMsg = existingMessages[targetIdx - 1];
      if (!prevUserMsg || prevUserMsg.role !== 'user') {
        return c.json({ error: '缺少对应的提问记录，无法重新生成' }, 400);
      }

      // 关键保护：若待替换的消息范围内包含尚未撤销的已应用写入，拒绝重生成，防止留下无入口孤儿操作
      isRegenerate = true;
      regenerateDeleteIds = existingMessages.slice(targetIdx).map((m) => m.id);
      if (regenerateDeleteIds.length > 0) {
        const placeholders = regenerateDeleteIds.map(() => '?').join(',');
        const appliedWriteHit = sqlite
          .prepare<unknown[], { ok: number }>(
            `SELECT 1 AS ok
             FROM agent_action_logs
             WHERE session_id = ? AND kind = 'write' AND status = 'applied'
               AND message_id IN (${placeholders})
             LIMIT 1`,
          )
          .get(sessionId, ...regenerateDeleteIds);
        if (appliedWriteHit) {
          return c.json(
            {
              error:
                '要替换的对话范围内包含小豹已写入作品的修改记录，请先对相关回复点击「一键撤销本次修改」后再重新生成。',
            },
            409,
          );
        }
      }
      historyRows = existingMessages.slice(0, targetIdx - 1);
      userMessageId = prevUserMsg.id;
      effectivePrompt = prevUserMsg.contentText;
      effectiveMentions = safeJson<MentionRef[]>(prevUserMsg.mentionsJson, []);
      effectiveAttachmentIds = safeJson<AttachmentRef[]>(prevUserMsg.attachmentsJson, []).map(
        (a) => a.id,
      );
    } else {
      if (!effectivePrompt && parsed.data.quickAction) {
        effectivePrompt = QUICK_ACTION_PROMPTS[parsed.data.quickAction];
      }
      if (!effectivePrompt && effectiveAttachmentIds.length === 0) {
        return c.json({ error: '请输入你想对小豹说的内容' }, 400);
      }
      if (effectivePrompt && countNovelWords(effectivePrompt) > MAX_PROMPT_WORDS) {
        return c.json({ error: `单次输入内容不能超过 ${MAX_PROMPT_WORDS} 字` }, 400);
      }

      hasExistingMessages = Boolean(
        sqlite
          .prepare<[string], { ok: number }>(
            `SELECT 1 AS ok FROM chat_messages WHERE session_id = ? LIMIT 1`,
          )
          .get(sessionId),
      );

      if (hasExistingMessages && contextTurns > 0) {
        // 按最近 contextTurns 条 user 消息定位截断起点，仅读取所需轮次历史并按 created_at ASC, rowid ASC 稳定排序
        const anchor = sqlite
          .prepare<[string, number], { createdAt: string; rowId: number }>(
            `SELECT created_at AS createdAt, rowid AS rowId
             FROM chat_messages
             WHERE session_id = ? AND role = 'user'
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1 OFFSET ?`,
          )
          .get(sessionId, Math.max(0, Math.floor(contextTurns) - 1));

        historyRows = anchor
          ? sqlite
              .prepare<[string, string, string, number], HistoryQueryRow>(
                `SELECT id, role, content_text AS contentText, mentions_json AS mentionsJson, attachments_json AS attachmentsJson, chapter_versions_json AS chapterVersionsJson, created_at AS createdAt
                 FROM chat_messages
                 WHERE session_id = ?
                   AND (created_at > ? OR (created_at = ? AND rowid >= ?))
                 ORDER BY created_at ASC, rowid ASC`,
              )
              .all(sessionId, anchor.createdAt, anchor.createdAt, anchor.rowId)
          : sqlite
              .prepare<[string], HistoryQueryRow>(
                `SELECT id, role, content_text AS contentText, mentions_json AS mentionsJson, attachments_json AS attachmentsJson, chapter_versions_json AS chapterVersionsJson, created_at AS createdAt
                 FROM chat_messages
                 WHERE session_id = ?
                 ORDER BY created_at ASC, rowid ASC`,
              )
              .all(sessionId);
      }
    }

    // 只读取作者的文字要求。重生成已按时间与 rowid 截到目标提问之前，不能带入后续轮次。
    const wantsWorkspaceTools = mode === 'novel_assistant' && !parsed.data.quickAction;
    const chapterWordTarget = wantsWorkspaceTools ? resolveSessionChapterWordTarget({
      workType: db.select({ type: works.workType }).from(works).where(eq(works.id, session.workId))
        .get()?.type === 'short' ? 'short' : 'long',
      currentPrompt: effectivePrompt,
      historyUserPrompts: isRegenerate
        ? historyRows.filter((m) => m.role === 'user').map((m) => m.contentText)
        : sqlite.prepare<[string], { content_text: string }>(
            `SELECT content_text FROM chat_messages WHERE session_id = ? AND role = 'user'
             ORDER BY created_at ASC, rowid ASC`,
          ).all(sessionId).map((row) => row.content_text),
    }) : undefined;
    const wordBoundsDesc = chapterWordTarget?.enforce
      ? [
          chapterWordTarget.minWords > 0 ? `最低 ${chapterWordTarget.minWords} 字` : '',
          chapterWordTarget.maxWords !== null ? `最高 ${chapterWordTarget.maxWords} 字` : '',
        ]
          .filter(Boolean)
          .join('，')
      : '';
    const chapterGuide = chapterWordTarget?.enforce
      ? `【单章字数硬要求（高于技能建议）】单章正文须严格控制在 ${chapterWordTarget.label}（实测${wordBoundsDesc}）。单次调用只写 1 章，禁并行多章；返回 too_short 立即 append 补足，too_long 立即保剧情精简回区间，达标前禁跳章。多章任务同轮逐章连续写，每章达标即续下一章，勿写完 1 章即停等。`
      : '';

    // 加载选中的「正文写作要求」与「写作风格」双技能（验证归属或公共启用，同 ID 自动去重），并按需叠加编辑器快捷指令执行规范
    const writingSkill = resolveAccessibleSkill(db, user.id, rawSkillId);
    const rawStyleSkill = resolveAccessibleSkill(db, user.id, rawStyleSkillId);
    const styleSkill =
      rawStyleSkill && rawStyleSkill.id !== writingSkill?.id ? rawStyleSkill : null;
    const skillId = writingSkill?.id ?? null;
    const styleSkillId = styleSkill?.id ?? null;
    const skillSystemPrompt = buildCombinedSkillSystemPrompt(writingSkill, styleSkill);
    const quickActionGuide =
      !isRegenerate && parsed.data.quickAction
        ? QUICK_ACTION_GUIDES[parsed.data.quickAction]
        : null;
    const effectiveSkillPrompt =
      [skillSystemPrompt, quickActionGuide].filter(Boolean).join('\n\n') || null;

    // 统一按当前作品 + 当前作者全量校验附件归属（非重生成时发现任一失效/跨书 ID 直接拒发，绝不悄悄丢图）
    const requestedAttachIds = [...new Set(effectiveAttachmentIds)];
    const validAttachRefs: AttachmentRef[] = [];
    const missingAttachIds: string[] = [];
    for (const attId of requestedAttachIds) {
      const row = db
        .select()
        .from(chatAttachments)
        .where(
          and(
            eq(chatAttachments.id, attId),
            eq(chatAttachments.workId, session.workId),
            eq(chatAttachments.ownerId, user.id),
          ),
        )
        .get();
      if (row) {
        validAttachRefs.push(toAttachmentRefDTO(row));
      } else {
        missingAttachIds.push(attId);
      }
    }
    if (!isRegenerate && missingAttachIds.length > 0) {
      return c.json(
        { error: '部分附件已失效或不属于当前作品，请移除后重新上传再发送' },
        400,
      );
    }

    const imageAttachCount = validAttachRefs.filter((a) => a.kind === 'image').length;
    const docAttachCount = validAttachRefs.filter((a) => a.kind !== 'image').length;
    if (imageAttachCount > MAX_IMAGE_ATTACHMENTS_PER_MESSAGE) {
      return c.json(
        { error: `单条消息最多发送 ${MAX_IMAGE_ATTACHMENTS_PER_MESSAGE} 张图片或截图，请先移除部分图片后再发送` },
        400,
      );
    }
    const isImageOnlyIntent =
      imageAttachCount > 0 &&
      ((!isRegenerate && !effectivePrompt) ||
        (isRegenerate && effectivePrompt === DEFAULT_IMAGE_ONLY_PROMPT));
    if (!isRegenerate && !effectivePrompt) {
      if (validAttachRefs.length === 0) {
        return c.json({ error: '请输入你想对小豹说的内容' }, 400);
      }
      effectivePrompt = imageAttachCount > 0 ? DEFAULT_IMAGE_ONLY_PROMPT : DEFAULT_DOC_ONLY_PROMPT;
    }

    // 若客户端显式指定当前章节，先核验归属当前作品及预期版本号（防保存竞态导致读旧稿）
    if (parsed.data.currentChapterId) {
      const chRow = db
        .select({ id: chapters.id, version: chapters.version })
        .from(chapters)
        .where(
          and(eq(chapters.id, parsed.data.currentChapterId), eq(chapters.workId, session.workId)),
        )
        .get();
      if (!chRow) {
        return c.json({ error: '指定的当前章节不存在或不属于当前作品' }, 404);
      }
      if (
        parsed.data.expectedChapterVersion !== undefined &&
        chRow.version !== parsed.data.expectedChapterVersion
      ) {
        return c.json(
          {
            error: '当前章节内容刚刚发生变化，请等待保存同步完成后重新发送',
            code: 'CHAPTER_VERSION_MISMATCH',
            currentVersion: chRow.version,
          },
          409,
        );
      }
    }

    const historyActionsByMsg =
      historyRows.length > 0
        ? getAgentActionsBySession(db, sessionId)
        : new Map<string, AgentActionItemDTO[]>();
    const actionStatusLabel: Record<string, string> = {
      applied: '已写入',
      undone: '已被作者撤销',
      pending_confirm: '待作者确认删除',
      confirmed: '已确认删除',
      cancelled: '作者已取消删除',
      failed: '失败',
    };
    const recentWorkspaceActionLines: string[] = [];
    const historyTurns: HistoryTurnInput[] = historyRows.map((m) => {
      let contentText = m.contentText;
      if (m.role === 'assistant') {
        // 清洗老会话历史回复中模型可能已仿写落库的「[工作台操作记录：...]」，切断多轮上下文传染
        contentText = stripLeakedWorkspaceActionLog(contentText);
        const msgActions = (historyActionsByMsg.get(m.id) ?? []).filter((a) => a.kind !== 'read');
        for (const a of msgActions) {
          recentWorkspaceActionLines.push(
            `- ${a.summary}（${actionStatusLabel[a.status] ?? a.status}）`,
          );
        }
      }
      return {
        role: m.role === 'assistant' ? 'assistant' : 'user',
        contentText,
        mentions: safeJson<MentionRef[]>(m.mentionsJson, []),
        attachments: safeJson<AttachmentRef[]>(m.attachmentsJson, []),
        chapterVersions: safeJson<Record<string, number>>(m.chapterVersionsJson, {}),
        createdAt: m.createdAt,
      };
    });

    // 统一全量输入输出预算核算：先按真实工具定义、指引与工具回传预留判断是否装得下工具；装不下时自动切纯对话/识图再重算，严守 contextLimit
    const effectiveMaxOutput = Math.max(
      256,
      Math.min(target.maxOutputTokens, Math.floor(target.contextLimit * 0.4)),
    );
    const rawAvailableInput = Math.max(512, target.contextLimit - effectiveMaxOutput);

    // 近期工作台写操作仅通过系统背景区提供给模型核对状态，绝不拼入 assistant 历史消息以防模型照抄复读
    const recentWorkspaceActionsGuide = (() => {
      if (mode !== 'novel_assistant' || recentWorkspaceActionLines.length === 0) return '';
      const maxActionGuideTokens = Math.min(600, Math.floor(rawAvailableInput * 0.1));
      if (maxActionGuideTokens < 80) return '';
      const header =
        '【本会话近期工作台已执行操作（仅系统状态参考，前端卡片已展示；回复正文中严禁仿写或输出“[工作台操作记录：...]”）】';
      const picked: string[] = [];
      let used = estimateTokens(header);
      for (const line of recentWorkspaceActionLines.slice(-20).reverse()) {
        const cost = estimateTokens(line) + 2;
        if (used + cost > maxActionGuideTokens) break;
        picked.push(line);
        used += cost;
      }
      if (picked.length === 0) return '';
      picked.reverse();
      return [header, ...picked].join('\n');
    })();

    const getToolDefOverhead = (readOnlyOnly: boolean): number => {
      if (readOnlyOnly && cachedToolDefTokensReadOnly !== null) return cachedToolDefTokensReadOnly;
      if (!readOnlyOnly && cachedToolDefTokensFull !== null) return cachedToolDefTokensFull;
      const probe = createXiaobaoWorkspaceTools({
        db,
        sqlite,
        config,
        workId: session.workId,
        ownerId: user.id,
        sessionId,
        messageId: 'probe',
        modelDisplayName: target.displayName,
        contextPreview: [],
        readOnlyOnly,
        assertLeaseInTx: () => {},
      });
      const cost = estimateToolSetTokens(probe.tools);
      if (readOnlyOnly) cachedToolDefTokensReadOnly = cost;
      else cachedToolDefTokensFull = cost;
      return cost;
    };

    const currentImagesTokenEstimate = validAttachRefs
      .filter((a) => a.kind === 'image')
      .reduce((sum, img) => sum + estimateImageTokens(img.width ?? 1024, img.height ?? 1024), 0);

    let toolsEnabledBase = false;
    let toolsDisabledForSmallWindow = false;
    let activeToolDefTokens = 0;

    // 为工具结果回传与多步调用预留安全余量，避免首步刚好卡满窗口、工具一返回就超限
    const toolResultHeadroom = Math.min(2048, Math.max(800, Math.floor(target.contextLimit * 0.12)));

    if (wantsWorkspaceTools) {
      const candidateToolDefs = getToolDefOverhead(isImageOnlyIntent);
      const candidateToolGuide = isImageOnlyIntent
        ? XIAOBAO_READONLY_TOOL_SYSTEM_GUIDE
        : XIAOBAO_TOOL_SYSTEM_GUIDE;
      const candidateVisionGuide =
        imageAttachCount > 0
          ? buildXiaobaoVisionGuide({
              mode,
              toolsActive: true,
              readOnlyOnly: isImageOnlyIntent,
            })
          : '';
      const candidateDocGuide =
        docAttachCount > 0 ? buildXiaobaoDocAttachmentGuide(true) : '';
      const candidateSystemExtras =
        estimateTokens(candidateToolGuide) +
        estimateTokens(candidateVisionGuide) +
        estimateTokens(candidateDocGuide) +
        estimateTokens(chapterGuide) +
        estimateTokens(recentWorkspaceActionsGuide);
      const remainingForConversation =
        rawAvailableInput -
        candidateToolDefs -
        toolResultHeadroom -
        candidateSystemExtras -
        currentImagesTokenEstimate;
      if (remainingForConversation >= 1024) {
        toolsEnabledBase = true;
        activeToolDefTokens = candidateToolDefs;
      } else {
        toolsDisabledForSmallWindow = true;
      }
    }

    const buildDynamicSystemExtras = (toolsOn: boolean, smallWindowNotice: boolean, core = ''): string => {
      const pieces = [chapterGuide, recentWorkspaceActionsGuide, core].filter(Boolean);
      if (toolsOn) {
        pieces.push(
          isImageOnlyIntent ? XIAOBAO_READONLY_TOOL_SYSTEM_GUIDE : XIAOBAO_TOOL_SYSTEM_GUIDE,
        );
      } else if (smallWindowNotice) {
        pieces.push(SMALL_WINDOW_NO_TOOLS_GUIDE);
      }
      if (imageAttachCount > 0) {
        pieces.push(
          buildXiaobaoVisionGuide({
            mode,
            toolsActive: toolsOn,
            readOnlyOnly: isImageOnlyIntent,
          }),
        );
      }
      if (mode === 'novel_assistant' && docAttachCount > 0) {
        pieces.push(buildXiaobaoDocAttachmentGuide(toolsOn));
      }
      return pieces.join('\n\n');
    };

    const runAssemble = (toolsOn: boolean, smallWindowNotice: boolean, toolDefsCost: number) => {
      const extrasText = buildDynamicSystemExtras(toolsOn, smallWindowNotice);
      const stepReserve = toolsOn ? toolResultHeadroom : 0;
      // 显式输入（含长篇大纲/集纲附件）按模型真实可用窗口核算，避免 128k+ 模型被 28k 误判并关闭工作台写入工具；自动背景与历史仍收口在 28k 常规档位内
      const maxIn = Math.max(256, rawAvailableInput - toolDefsCost - stepReserve);
      return {
        extrasText,
        result: assembleNovelContext({
          db,
          sqlite,
          workId: session.workId,
          ownerId: user.id,
          mode,
          userPrompt: effectivePrompt,
          skillSystemPrompt: effectiveSkillPrompt,
          extraSystemPrompt: extrasText || null,
          skipVisionGuide: true,
          skipDocGuide: true,
          currentChapterId: parsed.data.currentChapterId ?? null,
          selectedText: parsed.data.selectedText ?? null,
          mentions: effectiveMentions,
          attachmentIds: validAttachRefs.map((a) => a.id),
          history: historyTurns,
          contextTurns,
          maxInputTokens: maxIn,
          maxAutoContextTokens: 28000,
        }),
      };
    };

    let assembled: ReturnType<typeof assembleNovelContext>;
    let initialSystemExtrasText = '';
    try {
      const attempt1 = runAssemble(toolsEnabledBase, toolsDisabledForSmallWindow, activeToolDefTokens);
      assembled = attempt1.result;
      initialSystemExtrasText = attempt1.extrasText;
    } catch (firstErr) {
      // 若本轮因挂载工具定义导致当前输入放不下，自动退回关闭工具再重新组装；只有连纯对话/识图都放不下才返回 400
      if (toolsEnabledBase) {
        toolsEnabledBase = false;
        toolsDisabledForSmallWindow = true;
        activeToolDefTokens = 0;
        try {
          const attempt2 = runAssemble(false, true, 0);
          assembled = attempt2.result;
          initialSystemExtrasText = attempt2.extrasText;
        } catch (secondErr) {
          return c.json(
            {
              error:
                secondErr instanceof Error
                  ? secondErr.message
                  : '本轮引用的资料超出当前模型上下文上限，请减少部分 @ 引用后重试',
            },
            400,
          );
        }
      } else {
        return c.json(
          {
            error:
              firstErr instanceof Error
                ? firstErr.message
                : '本轮引用的资料超出当前模型上下文上限，请减少部分 @ 引用后重试',
          },
          400,
        );
      }
    }

    // 提取不含尾部动态指引的系统基底文本，便于工具降级或写后续连时无拼接误差地重建完整 system
    const assembledSystemCore =
      initialSystemExtrasText && assembled.system.endsWith(`\n\n${initialSystemExtrasText}`)
        ? assembled.system.slice(0, -(initialSystemExtrasText.length + 2))
        : assembled.system === initialSystemExtrasText
          ? ''
          : assembled.system;

    // 通用组装器的第二段是旧默认字数指引。工作台统一使用本会话目标，保留身份、技能和其他模式的原文。
    const systemCore = wantsWorkspaceTools
      ? assembledSystemCore.replace(/^([^\n]+)\n\n【永久默认正文字数】[^\n]+/, '$1')
      : assembledSystemCore;
    const initialSystem = buildDynamicSystemExtras(toolsEnabledBase, toolsDisabledForSmallWindow, systemCore);

    // 加载本轮图片附件的真实二进制内容，使用 AI SDK v7 标准 file part 组装多模态消息数组
    const loadedImageParts: Array<{ type: 'file'; data: Buffer; mediaType: string }> = [];
    for (const img of assembled.currentImages) {
      const buf = readImageAttachmentFile(config.attachmentsDir, img.filePath);
      if (!buf) {
        return c.json(
          { error: `截图「${img.fileName}」文件已失效或被清理，请重新上传后再发送` },
          400,
        );
      }
      loadedImageParts.push({
        type: 'file',
        data: buf,
        mediaType: img.mimeType || 'image/png',
      });
    }
    const hasCurrentImages = loadedImageParts.length > 0;
    const baseMessagesTextTokens = assembled.messages.reduce(
      (sum, m) => sum + estimateTokens(m.content),
      0,
    );
    const currentImagesActualTokens = assembled.currentImages.reduce(
      (sum, img) => sum + img.estimatedTokens,
      0,
    );
    const totalEstimatedRequestInputTokens =
      estimateTokens(initialSystem) + baseMessagesTextTokens + currentImagesActualTokens + activeToolDefTokens;
    const baseModelMessages: ModelMessage[] = assembled.messages.map((msg, idx) => {
      if (
        idx === assembled.messages.length - 1 &&
        msg.role === 'user' &&
        hasCurrentImages
      ) {
        return {
          role: 'user',
          content: [{ type: 'text', text: msg.content }, ...loadedImageParts],
        };
      }
      return { role: msg.role, content: msg.content };
    });

    const requestId = generateId().slice(0, 8);
    const assistantMessageId = generateId();
    const safeTemp = temperatureEnabled
      ? resolveSafeTemperature(temperature, target.supportsTemperature, target.maxTemperature)
      : undefined;
    const languageModel = createLanguageModelFromTarget(target);

    const nowIso = new Date().toISOString();
    if (!isRegenerate) userMessageId = generateId();
    const admission = chatRunManager.admit({
      workId: session.workId, sessionId, ownerId: user.id, clientRequestId,
      userMessageId, assistantMessageId, mode, modelDisplayName: target.displayName,
      contextPreviewJson: JSON.stringify(assembled.contextPreview),
      startedAt: nowIso, updatedAt: nowIso,
    }, () => {
      db.update(chatSessions)
        .set({
          mode,
          modelConfigId: target.modelConfigId,
          skillId,
          styleSkillId,
          temperature,
          temperatureEnabled,
          contextTurns,
          updatedAt: nowIso,
        })
        .where(eq(chatSessions.id, sessionId))
        .run();

      // 非重新生成：通过预算校验后再将用户提问落库（采用实时解析后的最新引用标签与幂等键）
      if (!isRegenerate) {
        db.insert(chatMessages)
          .values({
            id: userMessageId,
            sessionId,
            role: 'user',
            contentText: effectivePrompt,
            reasoningText: '',
            modelDisplayName: '',
            mentionsJson: JSON.stringify(assembled.resolvedMentions),
            attachmentsJson: JSON.stringify(validAttachRefs),
            contextPreviewJson: '[]',
            clientRequestId: clientRequestId ?? null,
            feedback: null,
            createdAt: nowIso,
          })
          .run();

        if (!hasExistingMessages || session.title === '新对话') {
          const autoTitle = effectivePrompt.replace(/\s+/g, ' ').slice(0, 24);
          if (autoTitle) {
            db.update(chatSessions)
              .set({ title: autoTitle, updatedAt: nowIso })
              .where(eq(chatSessions.id, sessionId))
              .run();
          }
        }
      }
    });

    if (admission.kind === 'duplicate') {
      return replayRequest(clientRequestId!) ?? chatRunManager.subscribe(admission.row, c.req.raw.signal);
    }
    if (admission.kind === 'missing') return c.json({ error: '对话不存在或无访问权限' }, 404);
    if (admission.kind === 'user_limit') {
      return c.json({
        error: '同时进行中的小豹创作已达上限（最多 3 本作品），请等待其中一个完成或停止后再发送',
        code: 'CONCURRENCY_LIMIT',
      }, 429);
    }
    if (admission.kind === 'global_limit') {
      return c.json({ error: '当前小豹对话并发繁忙，请稍后再试', code: 'CONCURRENCY_LIMIT' }, 429);
    }
    if (admission.kind !== 'acquired') {
      const active = chatRunManager.activeForWork(session.workId);
      return c.json({
        error: '当前作品小豹正在创作中，请等待本轮完成或先停止后再发送',
        code: 'WORK_BUSY',
        activeRunId: active?.runId ?? null,
        activeSessionId: active?.sessionId ?? leaseManager?.activeSessionForWork(session.workId) ?? null,
      }, 409);
    }

    return chatRunManager.start(admission.row, c.req.raw.signal, async (run) => {
      const { signal: abortSignal, emit: sendEvent, state } = run;
      let placeholderPersisted = false;

      let toolsActive = toolsEnabledBase;
      let downgradedTools = false;
      let stepCountExecuted = 0;
      let abnormalRegenerateFinish = false;
      const endedToolCallIds = new Set<string>();
      const MAX_TOOL_STEPS = 120;
      const chapterVersionsJsonStr = JSON.stringify(assembled.chapterVersions);

      // 跨轮短章延续复核：直接读取本会话持久化记录的 underlength_chapter_id（仅由触发字数核验的整章写入设置，
      // 豁免操作如局部改写/改章纲绝不写入），按当前库内实测字数复核其存在/清空/撤销/达标状态
      let initialUnderlengthChapter: { id: string; title: string; wordCount: number } | null = null;
      if (
        toolsEnabledBase &&
        chapterWordTarget?.enforce &&
        !isSkipUnderlengthChapterIntent(effectivePrompt)
      ) {
        const storedChapterId = sqlite
          .prepare<[string], { id: string | null }>(
            `SELECT underlength_chapter_id AS id FROM chat_sessions WHERE id = ?`,
          )
          .get(sessionId)?.id;
        if (storedChapterId) {
          const ch = db
            .select({ id: chapters.id, title: chapters.title, wordCount: chapters.wordCount })
            .from(chapters)
            .where(and(eq(chapters.id, storedChapterId), eq(chapters.workId, session.workId)))
            .get();
          if (ch && ch.wordCount > 0 && evaluateChapterWordCount(ch.wordCount, chapterWordTarget) !== 'ok') {
            initialUnderlengthChapter = { id: ch.id, title: ch.title, wordCount: ch.wordCount };
          } else {
            sqlite
              .prepare(`UPDATE chat_sessions SET underlength_chapter_id = NULL WHERE id = ?`)
              .run(sessionId);
          }
        }
      }

      const cleanupRegenerateMessagesInTx = (nowIsoForClean: string) => {
        for (const delId of regenerateDeleteIds) {
          db.update(agentActionLogs)
            .set({ status: 'cancelled', updatedAt: nowIsoForClean })
            .where(
              and(
                eq(agentActionLogs.sessionId, sessionId),
                eq(agentActionLogs.messageId, delId),
                eq(agentActionLogs.status, 'pending_confirm'),
              ),
            )
            .run();
          db.delete(chatMessages).where(eq(chatMessages.id, delId)).run();
        }
      };

      const agentTools = toolsEnabledBase
        ? createXiaobaoWorkspaceTools({
            db,
            sqlite,
            config,
            memoryRunner,
            trendsService,
            workId: session.workId,
            ownerId: user.id,
            sessionId,
            messageId: assistantMessageId,
            clientRequestId,
            modelDisplayName: target.displayName,
            contextPreview: assembled.contextPreview,
            chapterVersionsJson: chapterVersionsJsonStr,
            readOnlyOnly: isImageOnlyIntent,
            chapterWordTarget,
            initialUnderlengthChapter,
            assertLeaseInTx: () => run.assertLeaseInTx(),
            onPlaceholderPersisted: () => {
              placeholderPersisted = true;
              run.saved = true;
            },
            onToolStart: ({ toolCallId, toolName, label }) => {
              sendEvent({ type: 'tool_start', toolCallId, toolName, label });
            },
            onToolEnd: ({ action, changedScopes, changedChapterIds, changedEntityIds }) => {
              endedToolCallIds.add(action.toolCallId);
              sendEvent({ type: 'tool_end', action });
              if (changedScopes.length > 0) {
                sendEvent({
                  type: 'work_changed',
                  scopes: changedScopes,
                  chapterIds: changedChapterIds,
                  entityIds: changedEntityIds ?? [],
                });
              }
            },
          })
        : null;

      run.persist = (completed, owned) => {
        // 失权执行者严禁更新消息或会话，避免覆盖新槽撤销或崩溃对账后的记录
        if (!owned) return false;
        const hasActions = Boolean(agentTools?.getExecutedActionCount());
        const sanitizedModelText = stripLeakedWorkspaceActionLog(state.contentText);
        const hitStepCapWithoutSummary =
          stepCountExecuted >= MAX_TOOL_STEPS && !sanitizedModelText.trim() && hasActions;
        const finalContentText = sanitizedModelText.trim()
          ? sanitizedModelText
          : hitStepCapWithoutSummary
            ? '本轮已连续完成多步工作台操作并全部安全保存；如果还有剩余项未处理，直接回复「继续」即可接着完成。'
            : hasActions
              ? '已完成上述工作台操作，你可以直接在左侧目录或中间编辑区查看结果。'
              : '';
        const regenerateCompleteSuccess =
          completed && !abnormalRegenerateFinish && !hitStepCapWithoutSummary && Boolean(finalContentText);
        if (
          !placeholderPersisted &&
          ((isRegenerate && !regenerateCompleteSuccess) ||
            (!finalContentText && !state.reasoningText.trim() && !hasActions))
        ) {
          return false;
        }

        const assistantNow = new Date().toISOString();
        if (isRegenerate && regenerateCompleteSuccess) {
          cleanupRegenerateMessagesInTx(assistantNow);
        }
        const content = {
          contentText: finalContentText,
          reasoningText: target.supportsReasoning ? state.reasoningText : '',
        };
        if (placeholderPersisted) {
          // 工具已提交后保留新消息的撤销入口，中断或截断时不删除旧历史。
          db.update(chatMessages).set(content).where(eq(chatMessages.id, assistantMessageId)).run();
        } else {
          db.insert(chatMessages).values({
            id: assistantMessageId, sessionId, role: 'assistant', ...content,
            modelDisplayName: target.displayName,
            contextPreviewJson: JSON.stringify(assembled.contextPreview),
            chapterVersionsJson: chapterVersionsJsonStr,
            clientRequestId: clientRequestId ?? null,
            createdAt: assistantNow,
          }).run();
        }
        db.update(chatSessions).set({ updatedAt: assistantNow })
          .where(eq(chatSessions.id, sessionId)).run();
        // 工具轮可能没有模型总结，终态快照与实际保存的助手消息保持一致。
        state.contentText = finalContentText;
        return true;
      };

      sendEvent({
        type: 'meta',
        userMessageId,
        assistantMessageId,
        modelDisplayName: target.displayName,
        contextPreview: assembled.contextPreview,
        estimatedInputTokens: totalEstimatedRequestInputTokens,
      });

      if (toolsDisabledForSmallWindow) {
        sendEvent({
          type: 'tool_fallback',
          message: '当前所选模型上下文窗口较小，本轮已自动切回纯对话与识图模式（如需直接建章或改稿请切换更大上下文模型）',
        });
      }

      try {
        for (let attempt = 0; attempt <= MAX_UPSTREAM_RETRIES; attempt++) {
          if (abortSignal.aborted) break;

          let attemptError: unknown = null;
          let attemptFinished = false;
          let attemptFinishReason: string | undefined;
          let lastStepFinishReason: string | undefined;
          const executedCount = agentTools?.getExecutedActionCount() ?? 0;
          const executedSideEffectCount = agentTools?.getExecutedSideEffectCount() ?? 0;
          // 若此前已执行过任意写操作或删除确认单，后续断点续连强制关闭工具以防重复提交，只续写结果总结
          if (attempt > 0 && executedSideEffectCount > 0) {
            toolsActive = false;
          }

          const effectiveSystem = toolsActive === toolsEnabledBase
            ? initialSystem
            : buildDynamicSystemExtras(toolsActive, toolsDisabledForSmallWindow, systemCore);

          const isResumeContinuation =
            attempt > 0 && (state.contentText.length > 0 || executedSideEffectCount > 0);
          const completedActionsSummary =
            executedSideEffectCount > 0
              ? (agentTools?.getActions() ?? [])
                  .filter((a) => a.kind !== 'read')
                  .map((a) => `- ${a.summary}`)
                  .join('\n')
              : '';

          let attemptMaxOutput = effectiveMaxOutput;
          let requestMessages: ModelMessage[] = baseModelMessages;
          let resumeBudgetExhausted = false;

          if (isResumeContinuation) {
            const truncPrefix = '……（前文已生成，以下为末尾衔接段落）\n';
            const resumePrompt = state.contentText
              ? '刚才网络意外中断，请从上面最后一个字之后无缝续写剩余内容；严禁重复前面已经输出的文字，也不要加任何解释或过渡语。'
              : `刚才网络意外中断，前面已成功落库以下工作台操作（切勿重复执行）：\n${completedActionsSummary}\n请直接向作者简明总结已完成的操作结果；如果原任务还有未完成部分，请顺便提醒作者回复“继续”即可接着处理剩余内容。`;

            const fixedResumeCost =
              estimateTokens(effectiveSystem) +
              baseMessagesTextTokens +
              currentImagesActualTokens +
              (toolsActive ? activeToolDefTokens : 0) +
              estimateTokens(resumePrompt);

            // 如固定开销加上最小衔接段已接近上下文上限，按需在 >= 256 范围内收缩输出预留释放空间
            const minNeededForResume = state.contentText ? estimateTokens(truncPrefix) + 24 : 0;
            const maxAllowedInputWithFullOut = target.contextLimit - attemptMaxOutput;
            if (fixedResumeCost + minNeededForResume > maxAllowedInputWithFullOut) {
              const maxPossibleInput = target.contextLimit - 256;
              if (fixedResumeCost + minNeededForResume > maxPossibleInput) {
                resumeBudgetExhausted = true;
              } else {
                attemptMaxOutput = Math.max(
                  256,
                  target.contextLimit - (fixedResumeCost + minNeededForResume + 64),
                );
              }
            }

            if (!resumeBudgetExhausted) {
              const budgetForAcc = Math.max(
                0,
                target.contextLimit - attemptMaxOutput - fixedResumeCost,
              );
              let resumeAssistantText = state.contentText;
              if (resumeAssistantText && estimateTokens(resumeAssistantText) > budgetForAcc) {
                // 二分精确裁剪尾部字符，确保 estimateTokens(truncPrefix + tail) 严守 budgetForAcc
                let lo = 0;
                let hi = resumeAssistantText.length;
                let best = '';
                while (lo <= hi) {
                  const mid = (lo + hi) >> 1;
                  const cand = mid === 0 ? '' : `${truncPrefix}${resumeAssistantText.slice(-mid)}`;
                  if (estimateTokens(cand) <= budgetForAcc) {
                    best = cand;
                    lo = mid + 1;
                  } else {
                    hi = mid - 1;
                  }
                }
                if (!best) {
                  resumeBudgetExhausted = true;
                } else {
                  resumeAssistantText = best;
                }
              }
              if (!resumeBudgetExhausted) {
                requestMessages = [
                  ...baseModelMessages,
                  ...(resumeAssistantText
                    ? [{ role: 'assistant' as const, content: resumeAssistantText }]
                    : []),
                  {
                    role: 'user' as const,
                    content: resumePrompt,
                  },
                ];
              }
            }
          }

          if (resumeBudgetExhausted) {
            const errorMessage =
              '当前所选模型上下文窗口已满，无法继续自动断点续连；已为你保留刚才生成的内容，请切换上下文更大的模型后继续。';
            sendEvent({ type: 'error', message: errorMessage });
            break;
          }

          try {
            const result = streamText({
              model: languageModel,
              system: effectiveSystem,
              messages: requestMessages,
              ...(toolsActive && agentTools
                ? { tools: agentTools.tools, stopWhen: stepCountIs(MAX_TOOL_STEPS) }
                : {}),
              temperature: safeTemp,
              maxOutputTokens: attemptMaxOutput,
              maxRetries: 0,
              abortSignal,
              // 禁止 AI SDK 默认打印含上游请求体/认证信息的原始错误对象，改由下方脱敏记录
              onError: ({ error }) => {
                console.warn(
                  `[小豹流式异常] req=${requestId} attempt=${attempt + 1}/${MAX_UPSTREAM_RETRIES + 1} provider=${target.providerId} model=${target.modelConfigId} msg=${formatUpstreamErrorMessage(error, { hasImages: hasCurrentImages })}`,
                );
              },
            });

            for await (const part of result.fullStream) {
              if (abortSignal.aborted) break;
              run.touch();
              if (part.type === 'reasoning-delta' && part.text && target.supportsReasoning) {
                sendEvent({ type: 'reasoning', delta: part.text });
              } else if (part.type === 'text-delta' && part.text) {
                sendEvent({ type: 'text', delta: part.text });
              } else if (part.type === 'finish-step') {
                stepCountExecuted += 1;
                lastStepFinishReason =
                  'finishReason' in part && typeof part.finishReason === 'string'
                    ? part.finishReason
                    : undefined;
              } else if (part.type === 'tool-error') {
                // 按 toolCallId 去重：若工具内部已发出 tool_end 则不再重复发；区分参数校验与执行异常
                const errToolId =
                  'toolCallId' in part && typeof part.toolCallId === 'string'
                    ? part.toolCallId
                    : `err-${Date.now()}`;
                if (!endedToolCallIds.has(errToolId)) {
                  endedToolCallIds.add(errToolId);
                  const errToolName =
                    'toolName' in part && typeof part.toolName === 'string'
                      ? part.toolName
                      : 'unknown';
                  const rawErr = 'error' in part ? part.error : null;
                  const errName =
                    rawErr && typeof rawErr === 'object' && 'name' in rawErr
                      ? String((rawErr as { name?: unknown }).name ?? '')
                      : '';
                  const errMsg = rawErr instanceof Error ? rawErr.message : String(rawErr ?? '');
                  const isInputValidationErr =
                    /InvalidToolInput|NoSuchTool|TypeValidation|ZodError/i.test(errName) ||
                    /invalid\s+input|schema|validation/i.test(errMsg);
                  const nowErr = new Date().toISOString();
                  sendEvent({
                    type: 'tool_end',
                    action: {
                      id: `failed-${errToolId}`,
                      toolCallId: errToolId,
                      toolName: errToolName,
                      kind: 'read',
                      status: 'failed',
                      summary: isInputValidationErr
                        ? '工具参数校验未通过，小豹正在自动调整重试'
                        : '工具执行遇到异常，小豹正在自动调整处理',
                      createdAt: nowErr,
                      updatedAt: nowErr,
                    },
                  });
                }
              } else if (part.type === 'finish') {
                attemptFinished = true;
                attemptFinishReason =
                  'finishReason' in part && typeof part.finishReason === 'string'
                    ? part.finishReason
                    : undefined;
              } else if (part.type === 'abort') {
                if (!abortSignal.aborted) run.fail('上游意外中止生成，请重试');
                break;
              } else if (part.type === 'error') {
                attemptError = part.error;
              }
            }
          } catch (err) {
            attemptError = err;
          }

          if (abortSignal.aborted) break;

          if (!attemptError && attemptFinished) {
            const exhaustedToolSteps =
              stepCountExecuted >= MAX_TOOL_STEPS &&
              (lastStepFinishReason === 'tool-calls' ||
                attemptFinishReason === 'tool-calls' ||
                !state.contentText.trim());
            if (
              isRegenerate &&
              (attemptFinishReason === 'length' ||
                attemptFinishReason === 'content-filter' ||
                attemptFinishReason === 'error' ||
                attemptFinishReason === 'other')
            ) {
              abnormalRegenerateFinish = true;
              const reasonMsg =
                attemptFinishReason === 'length'
                  ? '本次重新生成因输出达到长度上限未能写完，原有对话记录已完整保留；请分段生成或切换更大输出模型后重试。'
                  : attemptFinishReason === 'content-filter'
                    ? '本次重新生成触发模型内容安全限制未能完成，原有对话记录已完整保留。'
                    : '本次重新生成未能完整结束，原有对话记录已完整保留，请重试。';
              run.fail(reasonMsg);
            } else if (isRegenerate && exhaustedToolSteps) {
              abnormalRegenerateFinish = true;
              run.fail('本次重新生成达到最大工具步数尚未完成总结，原有对话记录与已提交工具的撤销入口均已保留。');
            }
            break;
          }

          // 模型不支持工具调用且尚未执行任何动作/输出正文：立即无感降级为普通纯文本对话，不消耗重试等待
          if (
            attemptError &&
            toolsActive &&
            !downgradedTools &&
            executedCount === 0 &&
            state.contentText.length === 0 &&
            isUnsupportedToolsError(attemptError, hasCurrentImages)
          ) {
            toolsActive = false;
            downgradedTools = true;
            sendEvent({
              type: 'tool_fallback',
              message: '当前所选模型暂不支持直接操作工作台，已自动切回纯对话模式',
            });
            attempt -= 1;
            continue;
          }

          // 既没有 finish 也没有显式 error 时视为上游连接意外提前关闭（可重试）
          const effectiveErr =
            attemptError ?? new Error('network premature close before stream finish');
          const retryable = isRetryableUpstreamError(effectiveErr, {
            hasImages: hasCurrentImages,
          });

          if (retryable && attempt < MAX_UPSTREAM_RETRIES) {
            const nextAttempt = attempt + 1;
            const delayMs = UPSTREAM_RETRY_DELAYS_MS[attempt] ?? 5000;
            const resuming =
              state.contentText.length > 0 || (agentTools?.getExecutedSideEffectCount() ?? 0) > 0;
            const resetReasoning = !resuming && state.reasoningText.length > 0;
            const retryMsg = resuming
              ? `网络延迟导致连接中断，正在第 ${nextAttempt}/${MAX_UPSTREAM_RETRIES} 次断点续连…`
              : `网络波动或响应超时，正在第 ${nextAttempt}/${MAX_UPSTREAM_RETRIES} 次重连…`;
            sendEvent({
              type: 'retry',
              attempt: nextAttempt,
              maxRetries: MAX_UPSTREAM_RETRIES,
              delayMs,
              resuming,
              resetReasoning,
              message: retryMsg,
            });
            const stillAlive = await waitWithAbort(delayMs, abortSignal);
            if (!stillAlive) break;
            continue;
          }

          const errorMessage = formatUpstreamErrorMessage(effectiveErr, {
            hasImages: hasCurrentImages,
          });
          console.warn(
            `[小豹流式失败] req=${requestId} attempts=${attempt + 1} provider=${target.providerId} model=${target.modelConfigId} msg=${errorMessage}`,
          );
          sendEvent({ type: 'error', message: errorMessage });
          break;
        }
      } catch (err) {
        if (!abortSignal.aborted) {
          const errorMessage = formatUpstreamErrorMessage(err, {
            hasImages: hasCurrentImages,
          });
          console.warn(
            `[小豹流式失败] req=${requestId} provider=${target.providerId} model=${target.modelConfigId} msg=${errorMessage}`,
          );
          sendEvent({ type: 'error', message: errorMessage });
        }
      }
    });
  });

  return app;
}
