import { evaluateChapterWordCount, type ChapterWordTarget } from './chapter-word-target.js';
import type Database from 'better-sqlite3';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { asSchema, tool, type ToolSet } from 'ai';
import { z } from 'zod';
import {
  ChapterStatusSchema,
  TrendPlatformSchema,
  WorkAudienceSchema,
  WorkPovSchema,
  WorkStatusSchema,
  WorkTypeSchema,
  countNovelWords,
  estimateTokens,
  formatWordCount,
  mergeCharacterAliases,
  mergeCharacterCurrentState,
  type AgentActionItemDTO,
  type AgentActionKind,
  type AgentActionStatus,
  type AgentAffectedTargetDTO,
  type AgentDeleteDecisionResponseDTO,
  type AgentDeleteTargetDTO,
  type AgentUndoResponseDTO,
  type AgentWorkChangeScope,
  type TrendBookItemDTO,
  type TrendPlatform,
} from '@luobi/shared';
import type { AppConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { deleteChapterFts, syncChapterFts } from '../db/init.js';
import {
  agentActionLogs,
  chapterMemories,
  chapterRevisions,
  chapters,
  characters,
  chatMessages,
  chatSessions,
  foreshadowings,
  inspirations,
  volumeMemories,
  volumes,
  works,
  worldSettings,
} from '../db/schema.js';
import {
  isWorkCoverGenerating,
  readImageGenRuntimePlan,
  startCoverGenerationBackground,
} from './cover-gen.js';
import { generateId } from './crypto.js';
import { enqueueChapterInTx, enqueueChapterWithJobIdInTx, type MemoryJobRunner } from './memory.js';
import { appendPlainTextToTiptapDoc, replaceSegmentInTiptapDoc } from './tiptap-rich.js';
import {
  buildMacroCategories,
  extractHotTags,
  type TrendsService,
} from './trends-service.js';
import { TREND_PLATFORM_META } from './trends-fetchers.js';
import {
  nextMonotonicIso,
  normalizeRichInput,
  recalculateWorkWordCounts,
  reconcileDeletedChapterMemory,
} from '../routes/works.js';

const MAX_READ_TEXT_CHARS = 16000;
const MAX_BATCH_OUTLINE_ITEMS = 30;
const MAX_BATCH_CREATE_CHAPTERS = 35;
const MAX_IMPLICIT_BLANK_FILLER_CHAPTERS = 5;
const MAX_CHAPTER_NUMBER_TARGET = 5000;
const MAX_DELETE_REQUEST_ITEMS = 20;

const UUID_REGEX = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * 将工具校验/容错拒绝时的原始错误转换为面向作者展示的简洁中文摘要：
 * - 原始技术细节仍原样返回给模型用于自动纠错重试；
 * - 界面操作记录中绝不泄露 targetSegment、read_chapter 等内部字段/工具名或 36 位 UUID。
 */
export function formatUserFacingToolFailureSummary(toolName: string, rawError: string): string {
  const msg = rawError.trim();
  if (!msg) return '本次操作未执行，小豹将核对后重试';

  if (msg.includes('targetSegment') || msg.includes('replace_segment')) {
    if (msg.includes('多处')) {
      return '待改写段落存在多处相同内容，需要补充前后文后再精准定位';
    }
    if (msg.includes('必须提供')) {
      return '缺少待替换的原文片段，暂未改写正文';
    }
    if (msg.includes('嵌套') || msg.includes('排版')) {
      return '目标范围跨越了复杂排版结构，已暂缓改写以保护原有格式';
    }
    return '未在当前章节原文中找到对应段落，小豹将核对原文后重试';
  }

  if (msg.includes('伏笔 ID') || (toolName === 'upsert_foreshadowing' && msg.includes('伏笔'))) {
    return '未找到对应的伏笔记录，小豹将核对伏笔列表后重试';
  }
  if (msg.includes('人物卡 ID') || msg.includes('人物 ID')) {
    return '未找到对应的人物卡片，小豹将核对人物列表后重试';
  }
  if (msg.includes('世界观设定 ID') || msg.includes('设定 ID')) {
    return '未找到对应的世界观设定，小豹将核对设定列表后重试';
  }
  if (msg.includes('灵感笔记 ID') || msg.includes('灵感 ID')) {
    return '未找到对应的灵感笔记，小豹将核对灵感列表后重试';
  }
  if (msg.includes('章节 ID') || msg.includes('埋设章节 ID') || msg.includes('回收章节 ID')) {
    return '未找到对应的章节，小豹将核对目录后重试';
  }
  if (msg.includes('分卷 ID')) {
    return '未找到对应的分卷，小豹将核对目录后重试';
  }

  if (msg.includes('batch_create_chapters') && msg.includes('正文')) {
    return '请先建好章纲，再逐章写正文';
  }
  const shortChapterMatch = /《([^》]+)》.*还差\s*(\d+)\s*字/.exec(msg);
  if (shortChapterMatch && msg.includes('严禁跳章')) {
    return `《${shortChapterMatch[1]}》还差 ${shortChapterMatch[2]} 字，补足后再写下一章`;
  }

  const sanitized = msg
    .replace(UUID_REGEX, '')
    .replace(/ID\s*[「《"']?\s*[」》"']?/g, '编号')
    .replace(/\(contentMode\s*=\s*['"][^'"]+['"]\)/gi, '')
    .replace(
      /\b(read_chapter|get_work_overview|read_work_settings|list_memories|update_chapter|create_chapter|batch_create_chapters|upsert_foreshadowing|upsert_character|upsert_world_setting|upsert_inspiration|batch_upsert_settings|targetSegment|replace_segment|contentMode|foreshadowingId|characterId|settingId|inspirationId|chapterId|volumeId)\b/g,
      '',
    )
    .replace(/请先调用\s*核对/g, '小豹将先核对')
    .replace(/请先调用\s*确认/g, '小豹将先确认')
    .replace(/\s{2,}/g, ' ')
    .replace(/「\s*」/g, '')
    .trim();

  return (sanitized || '本次操作未执行，小豹将核对后重试').slice(0, 120);
}

function normalizeEntityLookupTitle(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  return trimmed.replace(/^[《「『"“'‘]+|[》」』"”'’]+$/g, '').trim();
}

export class ToolValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolValidationError';
  }
}

export class StreamLeaseLostError extends Error {
  constructor(message = '当前对话已中止或失去执行权限，已自动取消本次写入') {
    super(message);
    this.name = 'StreamLeaseLostError';
  }
}

export class StaleDeleteConfirmError extends Error {
  readonly staleAction: AgentActionItemDTO;
  readonly refreshedAction?: AgentActionItemDTO;
  constructor(
    message: string,
    staleAction: AgentActionItemDTO,
    refreshedAction?: AgentActionItemDTO,
  ) {
    super(message);
    this.name = 'StaleDeleteConfirmError';
    this.staleAction = staleAction;
    this.refreshedAction = refreshedAction;
  }
}

export class UndoBusyError extends Error {
  constructor(message = '当前作品小豹正在创作中，请待本轮完成或停止后再撤销修改') {
    super(message);
    this.name = 'UndoBusyError';
  }
}

type FieldDiff = { before: unknown; after: unknown };

/** 精确字段级撤销条目：仅触及实际修改字段，支持新建快照校验与同轮逆序基线还原 */
type UndoEntry =
  | {
      entityType:
        | 'volume'
        | 'chapter'
        | 'character'
        | 'world_setting'
        | 'inspiration'
        | 'foreshadowing'
        | 'chapter_memory'
        | 'volume_memory';
      entityId: string;
      op: 'created';
      label: string;
      /** 创建完成瞬间的所有业务字段基线，撤销时核验无作者手改才删除 */
      createdFields: Record<string, unknown>;
    }
  | {
      entityType:
        | 'work'
        | 'volume'
        | 'chapter'
        | 'character'
        | 'world_setting'
        | 'inspiration'
        | 'foreshadowing'
        | 'chapter_memory'
        | 'volume_memory';
      entityId: string;
      op: 'updated';
      label: string;
      /** 仅记录本步实际修改过的字段的前后值 */
      fields: Record<string, FieldDiff>;
      /** 强制解锁并入队章节记忆重新提炼时的附加元信息，用于撤销时精准取消本次新建任务并核验是否已被后台写回 */
      reextractMeta?: {
        chapterId: string;
        createdJobId: string | null;
        beforeUpdatedAt: string;
        beforeSummaryText: string;
      };
    };

/** 带版本指纹的持久化删除确认记录（防止确认前新增章或写入正文被旧清单误删） */
interface StoredDeleteItem extends AgentDeleteTargetDTO {
  expected?: {
    updatedAt?: string;
    version?: number;
    wordCount?: number;
    volumeChapters?: Array<{ id: string; version: number }>;
  };
}

export interface AgentToolRuntime {
  chapterWordTarget?: ChapterWordTarget;
  /** 同会话上一轮遗留的未达标短章（由调用方按库内最新实测字数复核后传入） */
  initialUnderlengthChapter?: { id: string; title: string; wordCount: number } | null;
  db: AppDb;
  sqlite: Database.Database;
  config: AppConfig;
  memoryRunner?: MemoryJobRunner;
  trendsService?: TrendsService;
  /** 可选覆盖后台封面生成函数（仅测试注入用，生产默认使用 startCoverGenerationBackground） */
  startCoverGeneration?: typeof startCoverGenerationBackground;
  workId: string;
  ownerId: string;
  sessionId: string;
  messageId: string;
  modelDisplayName: string;
  contextPreview: string[];
  chapterVersionsJson?: string;
  clientRequestId?: string;
  /** 可选：仅开放纯只读无副作用工具（供纯截图未附带明确操作指令时使用，排除所有写/删/封面生成） */
  readOnlyOnly?: boolean;
  /** 每个有副作用工具在 .immediate() 事务最开头调用，校验未中止且仍持有本轮流租约 */
  assertLeaseInTx: () => void;
  /** 首个有副作用的写入创建助手占位前，在同一事务中调用。 */
  onBeforeFirstSideEffectInTx?: (nowIso: string) => void;
  onPlaceholderPersisted?: () => void;
  onToolStart?: (ev: { toolCallId: string; toolName: string; label: string }) => void;
  onToolEnd?: (ev: {
    action: AgentActionItemDTO;
    changedScopes: AgentWorkChangeScope[];
    changedChapterIds: string[];
    changedEntityIds?: string[];
  }) => void;
}

export interface AgentToolsSessionState {
  tools: ToolSet;
  getExecutedWriteCount: () => number;
  getExecutedSideEffectCount: () => number;
  getExecutedActionCount: () => number;
  getActions: () => AgentActionItemDTO[];
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function safeParseStringArray(raw: string | null | undefined): string[] {
  const arr = safeParseJson<unknown[]>(raw, []);
  return Array.isArray(arr) ? arr.filter((item): item is string => typeof item === 'string') : [];
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: text.slice(0, maxChars) + `\n……（已截断，全文共 ${text.length} 字）`,
    truncated: true,
  };
}

function sliceTextWithOffset(
  text: string,
  offset = 0,
  maxChars = MAX_READ_TEXT_CHARS,
): {
  text: string;
  totalChars: number;
  charOffset: number;
  truncated: boolean;
  hasMore: boolean;
  nextCharOffset: number | null;
} {
  const safeOffset = Math.max(0, Math.min(Math.floor(offset), text.length));
  const safeLimit = Math.max(200, Math.min(Math.floor(maxChars), 20000));
  const slice = text.slice(safeOffset, safeOffset + safeLimit);
  const nextOffset = safeOffset + slice.length;
  const hasMore = nextOffset < text.length;
  return {
    text: hasMore
      ? `${slice}\n……（已展示第 ${safeOffset}–${nextOffset} 字符，全文共 ${text.length} 字符，可传 charOffset=${nextOffset} 继续读取后续内容）`
      : slice,
    totalChars: text.length,
    charOffset: safeOffset,
    truncated: hasMore || safeOffset > 0,
    hasMore,
    nextCharOffset: hasMore ? nextOffset : null,
  };
}

function stripStoredDeleteTarget(item: StoredDeleteItem): AgentDeleteTargetDTO {
  return {
    entityType: item.entityType,
    entityId: item.entityId,
    title: item.title,
    impactText: item.impactText,
    ...(item.reason ? { reason: item.reason } : {}),
  };
}

function toActionDTO(row: {
  id: string;
  toolCallId: string;
  toolName: string;
  kind: string;
  status: string;
  summary: string;
  hadOverwrite: boolean | number;
  affectedTargetsJson: string;
  confirmPayloadJson: string;
  createdAt: string;
  updatedAt: string;
}): AgentActionItemDTO {
  const storedDeletes = safeParseJson<StoredDeleteItem[]>(row.confirmPayloadJson, []);
  return {
    id: row.id,
    toolCallId: row.toolCallId,
    toolName: row.toolName,
    kind: row.kind as AgentActionKind,
    status: row.status as AgentActionStatus,
    summary: row.summary,
    hadOverwrite: Boolean(row.hadOverwrite),
    affectedTargets: safeParseJson<AgentAffectedTargetDTO[]>(row.affectedTargetsJson, []),
    deleteTargets: storedDeletes.map(stripStoredDeleteTarget),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** 批量读取会话下全部工具执行记录，按 messageId 分组（精确列投影，严禁读取大体积 undo_payload_json） */
export function getAgentActionsBySession(
  db: AppDb,
  sessionId: string,
  messageId?: string,
): Map<string, AgentActionItemDTO[]> {
  const rows = db
    .select({
      id: agentActionLogs.id,
      toolCallId: agentActionLogs.toolCallId,
      toolName: agentActionLogs.toolName,
      kind: agentActionLogs.kind,
      status: agentActionLogs.status,
      summary: agentActionLogs.summary,
      hadOverwrite: agentActionLogs.hadOverwrite,
      affectedTargetsJson: agentActionLogs.affectedTargetsJson,
      confirmPayloadJson: agentActionLogs.confirmPayloadJson,
      messageId: agentActionLogs.messageId,
      seq: agentActionLogs.seq,
      createdAt: agentActionLogs.createdAt,
      updatedAt: agentActionLogs.updatedAt,
    })
    .from(agentActionLogs)
    .where(and(
      eq(agentActionLogs.sessionId, sessionId),
      messageId !== undefined ? eq(agentActionLogs.messageId, messageId) : undefined,
    ))
    .orderBy(asc(agentActionLogs.seq), asc(agentActionLogs.createdAt), sql`rowid ASC`)
    .all();

  const byMsg = new Map<string, AgentActionItemDTO[]>();
  for (const row of rows) {
    const list = byMsg.get(row.messageId) ?? [];
    list.push(toActionDTO(row));
    byMsg.set(row.messageId, list);
  }
  return byMsg;
}

/** 获取面向作者展示的工具启动提示文案 */
export function getToolRunningLabel(toolName: string): string {
  switch (toolName) {
    case 'get_work_overview':
      return '正在查看作品目录与设定现状…';
    case 'read_chapter':
      return '正在查阅指定章节内容…';
    case 'read_entity_detail':
      return '正在查阅设定、大纲或历史版本详情…';
    case 'search_work_content':
      return '正在全书检索正文、设定与记忆…';
    case 'query_market_trends':
      return '正在查阅网文风向标热榜数据…';
    case 'update_work_outline':
      return '正在更新作品档案与总纲…';
    case 'create_volume':
      return '正在新建分卷…';
    case 'update_volume':
      return '正在更新分卷与卷纲…';
    case 'batch_upsert_chapter_outlines':
      return '正在批量创建章节并写入章纲…';
    case 'create_chapter':
      return '正在新建章节…';
    case 'batch_create_chapters':
      return '正在批量新建章节…';
    case 'update_chapter':
      return '正在更新章节内容…';
    case 'reorder_catalog':
      return '正在整理分卷与章节顺序…';
    case 'upsert_character':
      return '正在整理并保存人物卡…';
    case 'upsert_world_setting':
      return '正在整理并保存世界观设定…';
    case 'upsert_inspiration':
      return '正在保存灵感笔记…';
    case 'upsert_foreshadowing':
      return '正在登记或更新伏笔…';
    case 'batch_upsert_settings':
      return '正在批量整理并录入人物、设定与伏笔…';
    case 'upsert_memory':
      return '正在更新长篇记忆与摘要…';
    case 'generate_work_cover':
      return '正在启动后台作品封面绘制…';
    case 'request_delete_items':
      return '正在整理待确认删除清单…';
    default:
      return '正在操作工作台…';
  }
}

function formatDefaultChapterTitle(num: number): string {
  return `第${num}章`;
}

function isGenericChapterTitle(title: string): boolean {
  const t = title.trim();
  if (!t) return true;
  if (/^未命名/.test(t)) return true;
  return /^第\s*[0-9一二三四五六七八九十百千万零两]+\s*[章回节话幕]$/.test(t);
}

/** 轻量有序目录投影（不读取大体积正文与 Tiptap JSON，专供总览/定位/序号解析使用） */
function loadOrderedWorkCatalogSummary(db: AppDb, workId: string) {
  const volRows = db
    .select({
      id: volumes.id,
      sortOrder: volumes.sortOrder,
      title: volumes.title,
      outlineText: volumes.outlineText,
      wordCount: volumes.wordCount,
      createdAt: volumes.createdAt,
      updatedAt: volumes.updatedAt,
    })
    .from(volumes)
    .where(eq(volumes.workId, workId))
    .orderBy(asc(volumes.sortOrder), asc(volumes.createdAt), asc(volumes.id))
    .all();

  const chRows = db
    .select({
      id: chapters.id,
      volumeId: chapters.volumeId,
      sortOrder: chapters.sortOrder,
      title: chapters.title,
      outlineText: chapters.outlineText,
      wordCount: chapters.wordCount,
      status: chapters.status,
      version: chapters.version,
      contentVersion: chapters.contentVersion,
      createdAt: chapters.createdAt,
    })
    .from(chapters)
    .where(eq(chapters.workId, workId))
    .orderBy(asc(chapters.sortOrder), asc(chapters.createdAt), asc(chapters.id))
    .all();

  const chaptersByVol = new Map<string, typeof chRows>();
  for (const ch of chRows) {
    const list = chaptersByVol.get(ch.volumeId) ?? [];
    list.push(ch);
    chaptersByVol.set(ch.volumeId, list);
  }

  const orderedChapters: Array<
    (typeof chRows)[number] & {
      globalIndex: number;
      volumeIndex: number;
      volumeTitle: string;
      volumeChapterIndex: number;
    }
  > = [];

  volRows.forEach((vol, vIdx) => {
    const list = chaptersByVol.get(vol.id) ?? [];
    list.forEach((ch, cIdx) => {
      orderedChapters.push({
        ...ch,
        globalIndex: orderedChapters.length + 1,
        volumeIndex: vIdx + 1,
        volumeTitle: vol.title,
        volumeChapterIndex: cIdx + 1,
      });
    });
  });

  return { volRows, chaptersByVol, orderedChapters };
}

/** 有序分卷基础行（不含正文大字段，供分卷更新定位） */
function loadOrderedWorkVolumes(db: AppDb, workId: string) {
  return db
    .select()
    .from(volumes)
    .where(eq(volumes.workId, workId))
    .orderBy(asc(volumes.sortOrder), asc(volumes.createdAt), asc(volumes.id))
    .all();
}

function saveChapterRevisionInTx(
  db: AppDb,
  sqlite: Database.Database,
  chapter: typeof chapters.$inferSelect,
  reason: string,
  nowIso: string,
): void {
  db.insert(chapterRevisions)
    .values({
      id: generateId(),
      chapterId: chapter.id,
      version: chapter.version,
      reason,
      contentJson: chapter.contentJson,
      contentText: chapter.contentText,
      wordCount: chapter.wordCount,
      createdAt: nowIso,
    })
    .run();

  sqlite
    .prepare(
      `DELETE FROM chapter_revisions
       WHERE chapter_id = ? AND id NOT IN (
         SELECT id FROM chapter_revisions WHERE chapter_id = ? ORDER BY created_at DESC LIMIT 25
       )`,
    )
    .run(chapter.id, chapter.id);
}

/** 根据请求构建带最新状态指纹的待删除清单（供首次发起与 409 刷新复用） */
function buildStoredDeleteItemsInTx(
  db: AppDb,
  workId: string,
  items: ReadonlyArray<{
    entityType: AgentDeleteTargetDTO['entityType'];
    entityId: string;
    reason?: string;
  }>,
): StoredDeleteItem[] {
  const deleteTargets: StoredDeleteItem[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    const dedupeKey = `${item.entityType}:${item.entityId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    if (item.entityType === 'volume') {
      const vol = db
        .select()
        .from(volumes)
        .where(and(eq(volumes.id, item.entityId), eq(volumes.workId, workId)))
        .get();
      if (!vol) continue;
      const volChapters = db
        .select({ id: chapters.id, version: chapters.version, wordCount: chapters.wordCount })
        .from(chapters)
        .where(and(eq(chapters.volumeId, vol.id), eq(chapters.workId, workId)))
        .orderBy(asc(chapters.id))
        .all();
      const words = volChapters.reduce((sum, c) => sum + c.wordCount, 0);
      deleteTargets.push({
        entityType: 'volume',
        entityId: vol.id,
        title: vol.title,
        impactText: `分卷 · 含 ${volChapters.length} 章，共 ${formatWordCount(words)}`,
        ...(item.reason ? { reason: item.reason } : {}),
        expected: {
          updatedAt: vol.updatedAt,
          volumeChapters: volChapters.map((c) => ({ id: c.id, version: c.version })),
        },
      });
    } else if (item.entityType === 'chapter') {
      const ch = db
        .select()
        .from(chapters)
        .where(and(eq(chapters.id, item.entityId), eq(chapters.workId, workId)))
        .get();
      if (!ch) continue;
      const impactParts = [ch.wordCount > 0 ? `正文 ${formatWordCount(ch.wordCount)}` : '暂无正文'];
      if (ch.outlineText.trim()) impactParts.push('含章纲');
      deleteTargets.push({
        entityType: 'chapter',
        entityId: ch.id,
        title: ch.title,
        impactText: `章节 · ${impactParts.join('，')}`,
        ...(item.reason ? { reason: item.reason } : {}),
        expected: {
          version: ch.version,
          wordCount: ch.wordCount,
        },
      });
    } else if (item.entityType === 'character') {
      const ch = db
        .select()
        .from(characters)
        .where(and(eq(characters.id, item.entityId), eq(characters.workId, workId)))
        .get();
      if (!ch) continue;
      deleteTargets.push({
        entityType: 'character',
        entityId: ch.id,
        title: ch.name,
        impactText: `人物卡 · ${ch.roleType}`,
        ...(item.reason ? { reason: item.reason } : {}),
        expected: { updatedAt: ch.updatedAt },
      });
    } else if (item.entityType === 'world_setting') {
      const ws = db
        .select()
        .from(worldSettings)
        .where(and(eq(worldSettings.id, item.entityId), eq(worldSettings.workId, workId)))
        .get();
      if (!ws) continue;
      deleteTargets.push({
        entityType: 'world_setting',
        entityId: ws.id,
        title: ws.title,
        impactText: `世界观设定 · ${ws.category}`,
        ...(item.reason ? { reason: item.reason } : {}),
        expected: { updatedAt: ws.updatedAt },
      });
    } else if (item.entityType === 'inspiration') {
      const ins = db
        .select()
        .from(inspirations)
        .where(and(eq(inspirations.id, item.entityId), eq(inspirations.workId, workId)))
        .get();
      if (!ins) continue;
      deleteTargets.push({
        entityType: 'inspiration',
        entityId: ins.id,
        title: ins.title,
        impactText: '灵感笔记',
        ...(item.reason ? { reason: item.reason } : {}),
        expected: { updatedAt: ins.updatedAt },
      });
    } else if (item.entityType === 'foreshadowing') {
      const h = db
        .select()
        .from(foreshadowings)
        .where(and(eq(foreshadowings.id, item.entityId), eq(foreshadowings.workId, workId)))
        .get();
      if (!h) continue;
      deleteTargets.push({
        entityType: 'foreshadowing',
        entityId: h.id,
        title: h.title,
        impactText: `伏笔 · ${h.status === 'resolved' ? '已回收' : '未回收'}`,
        ...(item.reason ? { reason: item.reason } : {}),
        expected: { updatedAt: h.updatedAt },
      });
    }
  }
  return deleteTargets;
}

/** 校验待确认删除清单是否仍与当前数据库现状一致（防旧清单误删新建章或新写正文） */
function isDeleteTargetStaleInTx(
  db: AppDb,
  workId: string,
  item: StoredDeleteItem,
): boolean {
  const exp = item.expected;
  if (!exp) return false;
  if (item.entityType === 'volume') {
    const vol = db
      .select({ updatedAt: volumes.updatedAt })
      .from(volumes)
      .where(and(eq(volumes.id, item.entityId), eq(volumes.workId, workId)))
      .get();
    if (!vol) return true;
    if (exp.updatedAt && vol.updatedAt !== exp.updatedAt) return true;
    if (exp.volumeChapters) {
      const curChs = db
        .select({ id: chapters.id, version: chapters.version })
        .from(chapters)
        .where(and(eq(chapters.volumeId, item.entityId), eq(chapters.workId, workId)))
        .orderBy(asc(chapters.id))
        .all();
      if (curChs.length !== exp.volumeChapters.length) return true;
      for (let i = 0; i < curChs.length; i += 1) {
        if (
          curChs[i]!.id !== exp.volumeChapters[i]!.id ||
          curChs[i]!.version !== exp.volumeChapters[i]!.version
        ) {
          return true;
        }
      }
    }
    return false;
  }
  if (item.entityType === 'chapter') {
    const ch = db
      .select({ version: chapters.version, wordCount: chapters.wordCount })
      .from(chapters)
      .where(and(eq(chapters.id, item.entityId), eq(chapters.workId, workId)))
      .get();
    if (!ch) return true;
    if (exp.version !== undefined && ch.version !== exp.version) return true;
    if (exp.wordCount !== undefined && ch.wordCount !== exp.wordCount) return true;
    return false;
  }
  if (item.entityType === 'character') {
    const row = db
      .select({ updatedAt: characters.updatedAt })
      .from(characters)
      .where(and(eq(characters.id, item.entityId), eq(characters.workId, workId)))
      .get();
    return !row || (Boolean(exp.updatedAt) && row.updatedAt !== exp.updatedAt);
  }
  if (item.entityType === 'world_setting') {
    const row = db
      .select({ updatedAt: worldSettings.updatedAt })
      .from(worldSettings)
      .where(and(eq(worldSettings.id, item.entityId), eq(worldSettings.workId, workId)))
      .get();
    return !row || (Boolean(exp.updatedAt) && row.updatedAt !== exp.updatedAt);
  }
  if (item.entityType === 'inspiration') {
    const row = db
      .select({ updatedAt: inspirations.updatedAt })
      .from(inspirations)
      .where(and(eq(inspirations.id, item.entityId), eq(inspirations.workId, workId)))
      .get();
    return !row || (Boolean(exp.updatedAt) && row.updatedAt !== exp.updatedAt);
  }
  const row = db
    .select({ updatedAt: foreshadowings.updatedAt })
    .from(foreshadowings)
    .where(and(eq(foreshadowings.id, item.entityId), eq(foreshadowings.workId, workId)))
    .get();
  return !row || (Boolean(exp.updatedAt) && row.updatedAt !== exp.updatedAt);
}

/** 纯只读工具白名单（绝不含任何写库、删除确认或封面生成等有副作用工具） */
export const XIAOBAO_READONLY_TOOL_NAMES = new Set<string>([
  'get_work_overview',
  'read_chapter',
  'read_entity_detail',
  'search_work_content',
  'query_market_trends',
]);

/** 仅开放只读查询工具时的精简系统指引（纯图未附带明确写操作指令时使用） */
export const XIAOBAO_READONLY_TOOL_SYSTEM_GUIDE = `【工作台只读查阅能力】
你当前仅拥有只读查阅工具（查看作品目录与现状、阅读章节、查看设定与大纲、全书检索、查询热门榜单），本轮没有写入或修改权限。
请先客观识别作者的截图或问题，必要时可调用只读工具核对本书真实目录与设定，直接解答操作步骤或询问作者接下来希望如何处理；切勿声称已修改或新建了任何内容。`;

/** 估算工作台工具定义（含真实 JSON Schema 与描述）发给上游模型时占用的输入 token 成本 */
export function estimateToolSetTokens(tools: ToolSet): number {
  const serialized = Object.entries(tools).map(([name, def]) => {
    const rec = def as { description?: string; inputSchema?: unknown };
    let jsonSchema: unknown = undefined;
    try {
      if (rec.inputSchema) {
        jsonSchema = asSchema(rec.inputSchema as never).jsonSchema;
      }
    } catch {
      jsonSchema = undefined;
    }
    return {
      type: 'function',
      function: {
        name,
        description: rec.description ?? '',
        parameters: jsonSchema ?? {},
      },
    };
  });
  return estimateTokens(JSON.stringify(serialized));
}

/** 构造小豹长篇写作助手的系统工具指引（仅在 novel_assistant 模式启用工具时注入） */
export const XIAOBAO_TOOL_SYSTEM_GUIDE = `【工作台深度操作能力】
你已直接连接作者当前作品的工作台，可以直接查询并写入本书的档案信息、目录顺序、总纲、卷纲、章纲、正文、人物卡、世界观设定、灵感笔记、伏笔、长篇记忆与历史版本，也可以查阅本地网文风向标热榜。请严格遵循以下工作规范：
1. 凡是作者让你“补齐/写入/填入/导入/创建/新建/修改/更新/整理/登记/移动/调整顺序/锁定记忆”作品内的任何内容，必须直接调用对应工具落库，绝不能只在回复里贴纯文本让作者自己复制粘贴。
2. 动手修改、跨卷移动或批量建章前，若上下文【当前创作坐标】已给出当前章的精确 ID 则可直接操作当前章；涉及其他章节、批量补章、填卷章纲或整理目录时，务必先调用 get_work_overview 查看现有分卷、章节数、章纲与设定现状，做到不重复建章、不猜错 ID。
3. 按栏目准确选用工具并优先使用批量工具以节省步数、杜绝漏填：
   - 作品详情（书名、标签、视角、受众、简介、状态）与本书总纲用 update_work_outline；
   - 分卷与分卷卷纲：已有分卷用 update_volume 写入 outlineText（可同时改卷名），缺少分卷用 create_volume（同时传入 outlineText）；
   - 批量补章纲或按大纲批量建章并填章纲用 batch_upsert_chapter_outlines（可自动补建缺失章节并填入标题与章纲；超过 10 章按每批 5～10 章连续分批调用直到写完；默认 fill_empty 保留作者已有章纲与非通用标题，仅作者明确要求覆盖或导入替换时传 replace）；
   - 一次性新建或向指定位置批量插入多章（含空白章）用 batch_create_chapters；单章新建或插章用 create_chapter；
   - 一次性整理多个人物、世界观设定、灵感或伏笔时，优先使用 batch_upsert_settings 一次落库；
   - 跨卷移动章节、调换章节或分卷顺序使用 reorder_catalog。
4. 修改已有内容前系统会自动留存字段级快照并支持作者一键撤销，你可以放心按作者要求执行；但任何【删除】操作（删卷、删章、删人物、删设定、删灵感、删伏笔）绝不能自行声称已删除，必须调用 request_delete_items 提交删除清单，等待作者在弹窗中点击确认。
5. generate_work_cover（后台生成/重绘封面）仅在作者明确要求生成或重绘封面时调用，切勿擅自触发。
6. 【单章字数与连写】严守本会话单章字数上下限。单次调用仅写 1 章正文，禁并行多章；返回 too_short 立即 append 补足，too_long 立即保剧情精简压缩，实测达标后同轮继续写下一章，多章任务勿写完 1 章即停等。批量建章仅用于空白章或章纲。
7. 如果作者只是聊天讨论、构思方案、问意见，或明确说“先出个方案给我看看别改原稿”，或上传文档与当前【作品档案】题材明显冲突、尚未确认是原样导入还是参考改编，则先对话回复或向作者确认，不要擅自写入。
8. 【全套填栏收尾自检】若作者一次要求填写多个栏目（如作品详情、总纲、分卷卷纲、每章章纲、人物卡片、世界观设定），最终汇报前必须逐项核对每类是否均已通过工具实际写入，严禁漏掉卷纲、章纲或只贴纯文本交差；若章数极多（如 50～80 章）逼近单轮步数上限，须连续写完能落库的全部批次，并在末尾明确列出已完成范围与剩余未写范围，提醒作者回复「继续」接着补完。
9. 所有工具执行完毕后，请用简明清晰的中文向作者汇报本次实际新建、更新或提交确认了哪些具体位置；工作台操作记录已由界面卡片自动展示，回复正文中严禁自行仿写或输出“[工作台操作记录：...]”。`;

/**
 * 为单轮小豹长篇对话构造深度绑定的工作台工具集。
 * - 所有有副作用工具在 `.immediate()` 事务开头强制校验本轮流租约与作品归属；
 * - 首个持久动作在同事务内原子写入消息占位，彻底杜绝断流/崩溃遗留无入口孤儿操作；
 * - 所有修改均按字段级记录前后值与单调执行序号 seq，支持同轮建改精准撤销与冲突保留。
 */
export function createXiaobaoWorkspaceTools(runtime: AgentToolRuntime): AgentToolsSessionState {
  const { db, sqlite, config, memoryRunner, trendsService, workId, ownerId, sessionId, messageId } =
    runtime;
  const actions: AgentActionItemDTO[] = [];
  let executedWriteCount = 0;
  let executedSideEffectCount = 0;
  let nextActionSeq = 0;
  let txPendingMaxSeq = 0;
  let txPendingPlaceholderCommitted = false;

  const target = runtime.chapterWordTarget;
  let underlengthChapter: { id: string; title: string; wordCount: number } | null =
    target?.enforce && runtime.initialUnderlengthChapter
      ? { ...runtime.initialUnderlengthChapter }
      : null;

  const persistUnderlengthChapterId = (chapterId: string | null) => {
    try {
      sqlite
        .prepare(`UPDATE chat_sessions SET underlength_chapter_id = ? WHERE id = ?`)
        .run(chapterId, sessionId);
    } catch {
      // 忽略外部独立单测未建会话行等边缘情况
    }
  };

  const chapterBlockReason = (id?: string) => {
    const chapter = underlengthChapter;
    if (!target?.enforce || !chapter || chapter.id === id) return null;
    // 拦截前复核数据库最新状态：若作者已手动修正达标、清空、撤销或删除该章，立即自动解除拦截并同步清理会话标记
    const latest = db
      .select({ id: chapters.id, title: chapters.title, wordCount: chapters.wordCount })
      .from(chapters)
      .where(and(eq(chapters.id, chapter.id), eq(chapters.workId, workId)))
      .get();
    const status = latest ? evaluateChapterWordCount(latest.wordCount, target) : 'ok';
    if (!latest || latest.wordCount === 0 || status === 'ok') {
      underlengthChapter = null;
      persistUnderlengthChapterId(null);
      return null;
    }
    underlengthChapter = { id: latest.id, title: latest.title, wordCount: latest.wordCount };
    if (status === 'too_long' && target.maxWords !== null) {
      const overage = latest.wordCount - target.maxWords;
      return `《${latest.title}》当前实测 ${latest.wordCount} 字，已超出单章字数上限（${target.label}，超出 ${overage} 字）。严禁跳章，请先对《${latest.title}》调用 update_chapter(contentMode='replace' 或 'replace_segment') 在保留剧情与钩子的前提下精简压缩至目标区间，达标后再写下一章。`;
    }
    return `《${latest.title}》当前实测仅 ${latest.wordCount} 字，未达到要求（${target.label}，还差 ${target.minWords - latest.wordCount} 字）。严禁跳章，请先对《${latest.title}》调用 update_chapter(contentMode='append') 补足字数，达标后再写下一章。`;
  };

  // 仅在写事务提交后推进本轮字数状态并持久化到会话，豁免操作绝不触发此函数、绝不误改记录。
  const verifyChapter = (id: string, title: string, wordCount: number) => {
    if (!target?.enforce) return;
    if (wordCount === 0) {
      if (underlengthChapter?.id === id) {
        underlengthChapter = null;
        persistUnderlengthChapterId(null);
      }
      return;
    }
    const status = evaluateChapterWordCount(wordCount, target);
    if (status === 'ok') {
      if (underlengthChapter?.id === id) {
        underlengthChapter = null;
        persistUnderlengthChapterId(null);
      }
      return { wordCountStatus: 'ok' };
    }
    underlengthChapter = { id, title, wordCount };
    persistUnderlengthChapterId(id);
    if (status === 'too_long' && target.maxWords !== null) {
      const overage = wordCount - target.maxWords;
      return {
        wordCountStatus: 'too_long',
        ...(target.minWords > 0 ? { targetMinWords: target.minWords } : {}),
        targetMaxWords: target.maxWords,
        targetLabel: target.label,
        overage,
        nextStepRequired: `《${title}》实测 ${wordCount} 字，超出上限 ${overage} 字（目标：${target.label}）。必须立即调用 update_chapter(chapterId='${id}', contentMode='replace' 或 'replace_segment') 精简冗余描写与水分、完整保留核心剧情/伏笔/章尾钩子，压缩至目标区间内；达标前严禁结束回复或跳章。`,
      };
    }
    const shortage = target.minWords - wordCount;
    return {
      wordCountStatus: 'too_short',
      targetMinWords: target.minWords,
      ...(target.maxWords !== null ? { targetMaxWords: target.maxWords } : {}),
      targetLabel: target.label,
      shortage,
      nextStepRequired: `《${title}》实测 ${wordCount} 字，还差 ${shortage} 字${target.maxWords !== null ? `（目标：${target.label}，补足时注意不要超过 ${target.maxWords} 字）` : ''}。必须立即调用 update_chapter(chapterId='${id}', contentMode='append') 续写补足，达标前严禁结束回复或跳章。`,
    };
  };

  const ensureOwnedWork = () => {
    const w = db
      .select()
      .from(works)
      .where(and(eq(works.id, workId), eq(works.ownerId, ownerId)))
      .get();
    if (!w) throw new ToolValidationError('当前作品不存在或无操作权限');
    return w;
  };

  /**
   * 在产生首个有副作用动作的同一事务内创建可访问的助手消息占位，防中断/失权遗留孤儿日志。
   * 关键不变式：每次以事务内真实数据库行是否存在为准，绝不在事务提交前推进外部内存标记，
   * 彻底杜绝首次写事务回滚后下一次成功写入跳过占位导致动作日志指向不存在消息。
   */
  const ensureAssistantPlaceholderInTx = (nowIso: string) => {
    const exists = sqlite
      .prepare<[string], { id: string }>(`SELECT id FROM chat_messages WHERE id = ? LIMIT 1`)
      .get(messageId);
    if (exists) return;
    runtime.onBeforeFirstSideEffectInTx?.(nowIso);
    const ins = sqlite
      .prepare(
        `INSERT OR IGNORE INTO chat_messages (
          id, session_id, role, content_text, reasoning_text, model_display_name,
          mentions_json, attachments_json, context_preview_json, chapter_versions_json,
          client_request_id, feedback, created_at
        ) VALUES (?, ?, 'assistant', ?, '', ?, '[]', '[]', ?, ?, ?, NULL, ?)`,
      )
      .run(
        messageId,
        sessionId,
        '小豹正在执行工作台操作…',
        runtime.modelDisplayName,
        JSON.stringify(runtime.contextPreview),
        runtime.chapterVersionsJson ?? '{}',
        runtime.clientRequestId ?? null,
        nowIso,
      );
    if (ins.changes !== 1) {
      const verify = sqlite
        .prepare<[string], { id: string }>(`SELECT id FROM chat_messages WHERE id = ? LIMIT 1`)
        .get(messageId);
      if (!verify) {
        throw new Error('无法在事务内创建助手消息占位记录');
      }
    }
    db.update(chatSessions).set({ updatedAt: nowIso }).where(eq(chatSessions.id, sessionId)).run();
    txPendingPlaceholderCommitted = true;
  };

  const persistActionLogInTx = (params: {
    toolCallId: string;
    toolName: string;
    kind: AgentActionKind;
    status: AgentActionStatus;
    summary: string;
    hasSideEffect?: boolean;
    hadOverwrite?: boolean;
    affectedTargets?: AgentAffectedTargetDTO[];
    undoEntries?: UndoEntry[];
    deleteTargets?: StoredDeleteItem[];
    nowIso?: string;
  }): AgentActionItemDTO => {
    const now = params.nowIso ?? new Date().toISOString();
    const shouldPersistPlaceholder = params.hasSideEffect ?? params.kind !== 'read';
    if (shouldPersistPlaceholder) {
      ensureAssistantPlaceholderInTx(now);
    }
    const seq = (sqlite.inTransaction ? txPendingMaxSeq : nextActionSeq) + 1;
    if (sqlite.inTransaction) txPendingMaxSeq = seq;
    const id = generateId();
    const row: typeof agentActionLogs.$inferInsert = {
      id,
      workId,
      sessionId,
      messageId,
      seq,
      toolCallId: params.toolCallId,
      toolName: params.toolName,
      kind: params.kind,
      status: params.status,
      summary: params.summary,
      hadOverwrite: Boolean(params.hadOverwrite),
      affectedTargetsJson: JSON.stringify(params.affectedTargets ?? []),
      undoPayloadJson: JSON.stringify(params.undoEntries ?? []),
      confirmPayloadJson: JSON.stringify(params.deleteTargets ?? []),
      createdAt: now,
      updatedAt: now,
    };
    if (sqlite.inTransaction) {
      db.insert(agentActionLogs).values(row).run();
    } else {
      // 只读工具也会写操作日志，和工作台写入一样在提交前复核跨槽停止。
      sqlite.transaction(() => {
        runtime.assertLeaseInTx();
        db.insert(agentActionLogs).values(row).run();
      }).immediate();
      nextActionSeq = seq;
    }
    return {
      id,
      toolCallId: params.toolCallId,
      toolName: params.toolName,
      kind: params.kind,
      status: params.status,
      summary: params.summary,
      hadOverwrite: Boolean(params.hadOverwrite),
      affectedTargets: params.affectedTargets ?? [],
      deleteTargets: (params.deleteTargets ?? []).map(stripStoredDeleteTarget),
      createdAt: now,
      updatedAt: now,
    };
  };

  const emitStart = (toolCallId: string, toolName: string, customLabel?: string) => {
    runtime.onToolStart?.({
      toolCallId,
      toolName,
      label: customLabel || getToolRunningLabel(toolName),
    });
  };

  const recordAndEmitEnd = (
    action: AgentActionItemDTO,
    changedScopes: AgentWorkChangeScope[] = [],
    changedChapterIds: string[] = [],
    changedEntityIds: string[] = [],
    options?: { hasSideEffect?: boolean },
  ) => {
    actions.push(action);
    if (action.kind === 'write' && action.status === 'applied') {
      executedWriteCount += 1;
      executedSideEffectCount += 1;
    } else if (action.kind === 'delete_request' && action.status === 'pending_confirm') {
      executedSideEffectCount += 1;
    } else if (options?.hasSideEffect && action.status === 'applied') {
      executedSideEffectCount += 1;
    }
    runtime.onToolEnd?.({
      action,
      changedScopes,
      changedChapterIds,
      changedEntityIds,
    });
  };

  /** 工具校验失败或受保护拒绝时统一发出瞬时 tool_end，立即解除前端转圈状态且不污染可撤销写日志 */
  const emitFailedTool = (
    toolCallId: string,
    toolName: string,
    kind: AgentActionKind,
    errorMsg: string,
  ) => {
    const now = new Date().toISOString();
    const action: AgentActionItemDTO = {
      id: `failed-${toolCallId}`,
      toolCallId,
      toolName,
      kind,
      status: 'failed',
      summary: formatUserFacingToolFailureSummary(toolName, errorMsg),
      createdAt: now,
      updatedAt: now,
    };
    runtime.onToolEnd?.({
      action,
      changedScopes: [],
      changedChapterIds: [],
      changedEntityIds: [],
    });
    return { ok: false as const, error: errorMsg };
  };

  const runReadOp = <T extends Record<string, unknown>>(
    toolCallId: string,
    toolName: string,
    fn: () => T,
  ): T | { ok: false; error: string } => {
    try {
      return fn();
    } catch (err) {
      const msg =
        err instanceof ToolValidationError
          ? err.message
          : err instanceof Error && err.message
            ? err.message
            : '读取工作台数据失败，请重试';
      return emitFailedTool(toolCallId, toolName, 'read', msg);
    }
  };

  const runSideEffectTx = <T>(fn: () => T): { ok: true; data: T } | { ok: false; error: string } => {
    txPendingMaxSeq = nextActionSeq;
    txPendingPlaceholderCommitted = false;
    try {
      const data = sqlite
        .transaction(() => {
          runtime.assertLeaseInTx();
          ensureOwnedWork();
          return fn();
        })
        .immediate();
      // 仅在 SQLite 事务实际提交成功后推进内存序号与占位回调，回滚绝不污染内存态
      nextActionSeq = txPendingMaxSeq;
      if (txPendingPlaceholderCommitted) {
        runtime.onPlaceholderPersisted?.();
      }
      return { ok: true, data };
    } catch (err) {
      txPendingMaxSeq = nextActionSeq;
      txPendingPlaceholderCommitted = false;
      if (err instanceof ToolValidationError || err instanceof StreamLeaseLostError) {
        return { ok: false, error: err.message };
      }
      throw err;
    }
  };

  /** 先按 ID 精确匹配人物；若 ID 未命中（如抄错或过期）则安全回退按精确姓名或唯一别名匹配，避免无谓报错或重复建卡 */
  const findCharacterByRefInTx = (
    characterId: string | undefined,
    name: string,
  ): { row: typeof characters.$inferSelect; matchedById: boolean } | undefined => {
    if (characterId) {
      const byId = db
        .select()
        .from(characters)
        .where(and(eq(characters.id, characterId), eq(characters.workId, workId)))
        .get();
      if (byId) return { row: byId, matchedById: true };
    }
    const exact = db
      .select()
      .from(characters)
      .where(and(eq(characters.workId, workId), eq(characters.name, name)))
      .get();
    if (exact) return { row: exact, matchedById: false };
    const allChars = db.select().from(characters).where(eq(characters.workId, workId)).all();
    const aliasMatches = allChars.filter((c) => safeParseStringArray(c.aliasesJson).includes(name));
    if (aliasMatches.length === 1) return { row: aliasMatches[0]!, matchedById: false };
    const normTarget = normalizeEntityLookupTitle(name);
    if (normTarget) {
      const normMatches = allChars.filter(
        (c) =>
          normalizeEntityLookupTitle(c.name) === normTarget ||
          safeParseStringArray(c.aliasesJson).some((a) => normalizeEntityLookupTitle(a) === normTarget),
      );
      if (normMatches.length === 1) return { row: normMatches[0]!, matchedById: false };
    }
    return undefined;
  };

  /** 先按 ID 查找世界观设定；ID 未命中时安全回退按精确标题或去引号/空白后的唯一标题匹配 */
  const findWorldSettingByRefInTx = (
    settingId: string | undefined,
    title: string,
  ): typeof worldSettings.$inferSelect | undefined => {
    if (settingId) {
      const byId = db
        .select()
        .from(worldSettings)
        .where(and(eq(worldSettings.id, settingId), eq(worldSettings.workId, workId)))
        .get();
      if (byId) return byId;
    }
    const exact = db
      .select()
      .from(worldSettings)
      .where(and(eq(worldSettings.workId, workId), eq(worldSettings.title, title)))
      .get();
    if (exact) return exact;
    const normTarget = normalizeEntityLookupTitle(title);
    if (!normTarget) return undefined;
    const allRows = db.select().from(worldSettings).where(eq(worldSettings.workId, workId)).all();
    const matches = allRows.filter((r) => normalizeEntityLookupTitle(r.title) === normTarget);
    return matches.length === 1 ? matches[0] : undefined;
  };

  /** 先按 ID 查找灵感笔记；ID 未命中时安全回退按精确标题或唯一规范化标题匹配 */
  const findInspirationByRefInTx = (
    inspirationId: string | undefined,
    title: string,
  ): typeof inspirations.$inferSelect | undefined => {
    if (inspirationId) {
      const byId = db
        .select()
        .from(inspirations)
        .where(and(eq(inspirations.id, inspirationId), eq(inspirations.workId, workId)))
        .get();
      if (byId) return byId;
    }
    const exact = db
      .select()
      .from(inspirations)
      .where(and(eq(inspirations.workId, workId), eq(inspirations.title, title)))
      .get();
    if (exact) return exact;
    const normTarget = normalizeEntityLookupTitle(title);
    if (!normTarget) return undefined;
    const allRows = db.select().from(inspirations).where(eq(inspirations.workId, workId)).all();
    const matches = allRows.filter((r) => normalizeEntityLookupTitle(r.title) === normTarget);
    return matches.length === 1 ? matches[0] : undefined;
  };

  /** 先按 ID 查找伏笔；若 ID 抄错或已被后台记忆重提炼刷新，自动回退按精确标题或唯一规范化标题匹配 */
  const findForeshadowingByRefInTx = (
    foreshadowingId: string | undefined,
    title: string,
  ): typeof foreshadowings.$inferSelect | undefined => {
    if (foreshadowingId) {
      const byId = db
        .select()
        .from(foreshadowings)
        .where(and(eq(foreshadowings.id, foreshadowingId), eq(foreshadowings.workId, workId)))
        .get();
      if (byId) return byId;
    }
    const exact = db
      .select()
      .from(foreshadowings)
      .where(and(eq(foreshadowings.workId, workId), eq(foreshadowings.title, title)))
      .get();
    if (exact) return exact;
    const normTarget = normalizeEntityLookupTitle(title);
    if (!normTarget) return undefined;
    const allRows = db.select().from(foreshadowings).where(eq(foreshadowings.workId, workId)).all();
    const matches = allRows.filter((r) => normalizeEntityLookupTitle(r.title) === normTarget);
    return matches.length === 1 ? matches[0] : undefined;
  };

  const resolveChapterRef = (
    chapterId?: string,
    chapterNumber?: number,
  ): {
    id: string;
    volumeId: string;
    title: string;
    globalIndex: number;
    volumeIndex: number;
    volumeTitle: string;
    volumeChapterIndex: number;
  } | null => {
    const { orderedChapters } = loadOrderedWorkCatalogSummary(db, workId);
    if (chapterId) {
      const byId = orderedChapters.find((c) => c.id === chapterId);
      if (byId) return byId;
    }
    if (chapterNumber !== undefined && chapterNumber >= 1) {
      return orderedChapters[chapterNumber - 1] ?? null;
    }
    return null;
  };

  const resolveVolumeRefInTx = (volumeId?: string, volumeNumber?: number) => {
    const { volRows } = loadOrderedWorkCatalogSummary(db, workId);
    if (volumeId) {
      const byId = volRows.find((v) => v.id === volumeId);
      if (byId) return byId;
    }
    if (volumeNumber !== undefined && volumeNumber >= 1) {
      return volRows[volumeNumber - 1] ?? null;
    }
    return null;
  };

  /**
   * 严格校验新建/批量插章的目标定位参数，拒绝互斥、无效/空白 ID、ID 与序号不一致或显式分卷与参考章跨卷冲突：
   * - 绝不在显式 ID 失效时静默回退到序号，也绝不悄悄把章节落到与作者指定分卷不同的卷里。
   */
  const resolveChapterInsertTargetInTx = (params: {
    volumeId?: string;
    volumeNumber?: number;
    insertAtStart?: boolean;
    insertAfterChapterId?: string;
    insertAfterChapterNumber?: number;
    now: string;
    undoEntries: UndoEntry[];
  }): {
    resolvedVolId: string;
    targetVolTitle: string;
    anchorAfterChapterId: string | null;
    anchorTitle: string;
    totalExistingChapters: number;
  } => {
    const {
      volumeId,
      volumeNumber,
      insertAtStart,
      insertAfterChapterId,
      insertAfterChapterNumber,
      now,
      undoEntries,
    } = params;

    if (volumeId !== undefined && !volumeId.trim()) {
      throw new ToolValidationError('指定的分卷 ID 不能为空白，请先调用 get_work_overview 确认。');
    }
    if (insertAfterChapterId !== undefined && !insertAfterChapterId.trim()) {
      throw new ToolValidationError('指定的插入参考章节 ID 不能为空白，请先调用 get_work_overview 确认。');
    }

    const hasAnchor = insertAfterChapterId !== undefined || insertAfterChapterNumber !== undefined;
    if (insertAtStart && hasAnchor) {
      throw new ToolValidationError('insertAtStart（插入卷首）与 insertAfterChapterId/insertAfterChapterNumber（插入指定章后）不能同时指定。');
    }

    const catalogSummary = loadOrderedWorkCatalogSummary(db, workId);
    const { volRows, orderedChapters } = catalogSummary;

    // 1. 若给了显式分卷，先严格核对 volumeId 与 volumeNumber 各自有效且指向同一分卷
    let explicitVol: (typeof volRows)[number] | null = null;
    if (volumeId !== undefined || volumeNumber !== undefined) {
      const byId = volumeId !== undefined ? volRows.find((v) => v.id === volumeId.trim()) ?? null : null;
      if (volumeId !== undefined && !byId) {
        throw new ToolValidationError('指定的分卷 ID 不存在或不属于当前作品，请先调用 get_work_overview 核对目录。');
      }
      const byNum =
        volumeNumber !== undefined && volumeNumber >= 1
          ? volRows[volumeNumber - 1] ?? null
          : null;
      if (volumeNumber !== undefined && !byNum) {
        throw new ToolValidationError(`第 ${volumeNumber} 卷不存在，请先调用 get_work_overview 确认分卷序号。`);
      }
      if (byId && byNum && byId.id !== byNum.id) {
        throw new ToolValidationError(
          `指定的分卷 ID（《${byId.title}》）与第 ${volumeNumber} 卷（《${byNum.title}》）指向不同分卷，请核对后重试。`,
        );
      }
      explicitVol = byId ?? byNum;
    }

    // 2. 若给了插入参考章，严格核对 insertAfterChapterId 与 insertAfterChapterNumber 各自有效且指向同一章节
    let anchorChapter: (typeof orderedChapters)[number] | null = null;
    if (hasAnchor) {
      const byId =
        insertAfterChapterId !== undefined
          ? orderedChapters.find((c) => c.id === insertAfterChapterId.trim()) ?? null
          : null;
      if (insertAfterChapterId !== undefined && !byId) {
        throw new ToolValidationError(
          '指定的插入参考章节 ID 不存在或不属于当前作品，请先调用 get_work_overview 核对目录。',
        );
      }
      const byNum =
        insertAfterChapterNumber !== undefined && insertAfterChapterNumber >= 1
          ? orderedChapters[insertAfterChapterNumber - 1] ?? null
          : null;
      if (insertAfterChapterNumber !== undefined && !byNum) {
        throw new ToolValidationError(
          `第 ${insertAfterChapterNumber} 章不存在，请先调用 get_work_overview 确认章节序号。`,
        );
      }
      if (byId && byNum && byId.id !== byNum.id) {
        throw new ToolValidationError(
          `指定的参考章节 ID（《${byId.title}》）与第 ${insertAfterChapterNumber} 章（《${byNum.title}》）不是同一章节，请核对后重试。`,
        );
      }
      anchorChapter = byId ?? byNum;
      if (explicitVol && anchorChapter && anchorChapter.volumeId !== explicitVol.id) {
        throw new ToolValidationError(
          `指定的参考章节《${anchorChapter.title}》不属于分卷《${explicitVol.title}》，请确认目标位置后重试。`,
        );
      }
    }

    if (anchorChapter) {
      const vol = volRows.find((v) => v.id === anchorChapter.volumeId);
      return {
        resolvedVolId: anchorChapter.volumeId,
        targetVolTitle: vol?.title ?? anchorChapter.volumeTitle,
        anchorAfterChapterId: anchorChapter.id,
        anchorTitle: anchorChapter.title,
        totalExistingChapters: orderedChapters.length,
      };
    }

    if (explicitVol) {
      return {
        resolvedVolId: explicitVol.id,
        targetVolTitle: explicitVol.title,
        anchorAfterChapterId: null,
        anchorTitle: '',
        totalExistingChapters: orderedChapters.length,
      };
    }

    if (volRows.length > 0) {
      const lastVol = volRows[volRows.length - 1]!;
      return {
        resolvedVolId: lastVol.id,
        targetVolTitle: lastVol.title,
        anchorAfterChapterId: null,
        anchorTitle: '',
        totalExistingChapters: orderedChapters.length,
      };
    }

    // 作品尚无分卷时自动新建第一卷
    const newVolId = generateId();
    const emptyVolOutline = normalizeRichInput(undefined, '');
    db.insert(volumes)
      .values({
        id: newVolId,
        workId,
        sortOrder: 1,
        title: '第一卷',
        outlineJson: emptyVolOutline.docJson,
        outlineText: '',
        wordCount: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    undoEntries.push({
      entityType: 'volume',
      entityId: newVolId,
      op: 'created',
      label: '第一卷',
      createdFields: {
        title: '第一卷',
        outlineJson: emptyVolOutline.docJson,
        outlineText: '',
      },
    });
    return {
      resolvedVolId: newVolId,
      targetVolTitle: '第一卷',
      anchorAfterChapterId: null,
      anchorTitle: '',
      totalExistingChapters: orderedChapters.length,
    };
  };

  /**
   * 建章/批量插章后统一完成同卷重排、旧章版本号递增、成对位置撤销快照、新章最终位置快照与未锁定卷摘要失效。
   */
  const reindexVolumeChaptersAfterInsertInTx = (params: {
    resolvedVolId: string;
    volChapters: Array<{ id: string; title: string; sortOrder: number; version: number }>;
    insertIndex: number;
    createdItems: Array<{
      id: string;
      title: string;
      initialSortOrder: number;
      undoEntry: Extract<UndoEntry, { op: 'created' }>;
    }>;
    now: string;
    undoEntries: UndoEntry[];
    touchedChapterIds: string[];
  }): { invalidatedVolumeMemory: boolean } => {
    const {
      resolvedVolId,
      volChapters,
      insertIndex,
      createdItems,
      now,
      undoEntries,
      touchedChapterIds,
    } = params;
    const needReindex = insertIndex < volChapters.length;

    if (needReindex) {
      const finalOrder = [
        ...volChapters.slice(0, insertIndex).map((c) => ({ ...c, isNew: false as const })),
        ...createdItems.map((c) => ({
          id: c.id,
          title: c.title,
          sortOrder: c.initialSortOrder,
          undoEntry: c.undoEntry,
          isNew: true as const,
        })),
        ...volChapters.slice(insertIndex).map((c) => ({ ...c, isNew: false as const })),
      ];
      finalOrder.forEach((entry, idx) => {
        const targetSort = idx + 1;
        if (entry.isNew) {
          if (entry.sortOrder !== targetSort) {
            db.update(chapters)
              .set({ sortOrder: targetSort })
              .where(eq(chapters.id, entry.id))
              .run();
          }
          entry.undoEntry.createdFields.volumeId = resolvedVolId;
          entry.undoEntry.createdFields.sortOrder = targetSort;
          return;
        }
        if (entry.sortOrder !== targetSort) {
          db.update(chapters)
            .set({
              sortOrder: targetSort,
              version: entry.version + 1,
              updatedAt: now,
            })
            .where(eq(chapters.id, entry.id))
            .run();
          undoEntries.push({
            entityType: 'chapter',
            entityId: entry.id,
            op: 'updated',
            label: entry.title,
            // 成对记录 volumeId 与 sortOrder，防止旧章被手动移到他卷后撤销误改他卷章序
            fields: {
              volumeId: { before: resolvedVolId, after: resolvedVolId },
              sortOrder: { before: entry.sortOrder, after: targetSort },
            },
          });
          touchedChapterIds.push(entry.id);
        }
      });
    } else {
      for (const item of createdItems) {
        item.undoEntry.createdFields.volumeId = resolvedVolId;
        item.undoEntry.createdFields.sortOrder = item.initialSortOrder;
      }
    }

    // 目标卷新增章节或章序变动后，失效该卷未锁定的自动卷摘要（人工锁定卷摘要保留不动）
    const delMem = sqlite
      .prepare(`DELETE FROM volume_memories WHERE work_id = ? AND volume_id = ? AND is_locked = 0`)
      .run(workId, resolvedVolId);
    return { invalidatedVolumeMemory: delMem.changes > 0 };
  };

  /** 校验并解析伏笔关联章节；ID 未命中但同时给了有效序号时自动回退序号，两者皆无效则明确报错，绝不静默吞成 null */
  const resolveForeshadowingChapterInTx = (
    label: string,
    chapterId: string | null | undefined,
    chapterNumber: number | undefined,
  ): string | null | undefined => {
    if (chapterId === null) return null;
    if (chapterId !== undefined) {
      const valid = resolveChapterRef(chapterId, chapterNumber);
      if (!valid) {
        throw new ToolValidationError(`${label}章节 ID「${chapterId}」不存在，请先核对目录。`);
      }
      return valid.id;
    }
    if (chapterNumber !== undefined) {
      const valid = resolveChapterRef(undefined, chapterNumber);
      if (!valid) {
        throw new ToolValidationError(`${label}章节（第 ${chapterNumber} 章）不存在，请先核对目录。`);
      }
      return valid.id;
    }
    return undefined;
  };

  const tools = {
    // ===== 1. 只读：获取全书结构与现状总览 =====
    get_work_overview: tool({
      description:
        '查看当前作品的完整结构现状：包括书名/标签/视角/受众/简介/状态、总纲摘要、全部分卷与章节目录（每章编号、ID、标题、是否已有章纲、是否已有记忆、字数）、人物列表、世界观设定列表、灵感列表、伏笔列表及记忆概览。每次准备批量补章纲、建章、整理目录、修改设定或查找具体 ID 前都应先调用此工具。',
      inputSchema: z.object({
        includeOutlinePreviews: z
          .boolean()
          .optional()
          .describe('是否附带每章已有章纲的前 80 字预览，默认 true'),
        chapterOffset: z.number().int().min(0).optional().describe('超长作品可选：章节分页起始偏移，默认 0'),
        chapterLimit: z.number().int().min(1).max(200).optional().describe('单次最多返回章节数，默认 120'),
      }),
      execute: async (
        { includeOutlinePreviews = true, chapterOffset = 0, chapterLimit = 120 },
        { toolCallId },
      ) => {
        emitStart(toolCallId, 'get_work_overview');
        return runReadOp(toolCallId, 'get_work_overview', () => {
          const work = ensureOwnedWork();
          const { volRows, chaptersByVol, orderedChapters } = loadOrderedWorkCatalogSummary(db, workId);
          const charRows = db
            .select({
              id: characters.id,
              name: characters.name,
              aliasesJson: characters.aliasesJson,
              roleType: characters.roleType,
              currentStateText: characters.currentStateText,
            })
            .from(characters)
            .where(eq(characters.workId, workId))
            .orderBy(asc(characters.sortOrder), asc(characters.createdAt))
            .all();
          const worldRows = db
            .select({
              id: worldSettings.id,
              category: worldSettings.category,
              title: worldSettings.title,
            })
            .from(worldSettings)
            .where(eq(worldSettings.workId, workId))
            .orderBy(asc(worldSettings.sortOrder), asc(worldSettings.createdAt))
            .all();
          const inspRows = db
            .select({ id: inspirations.id, title: inspirations.title })
            .from(inspirations)
            .where(eq(inspirations.workId, workId))
            .orderBy(asc(inspirations.createdAt))
            .all();
          const hookRows = db
            .select({
              id: foreshadowings.id,
              title: foreshadowings.title,
              status: foreshadowings.status,
              plantedChapterId: foreshadowings.plantedChapterId,
              resolvedChapterId: foreshadowings.resolvedChapterId,
            })
            .from(foreshadowings)
            .where(eq(foreshadowings.workId, workId))
            .orderBy(asc(foreshadowings.createdAt))
            .all();
          const chMemRows = db
            .select({ chapterId: chapterMemories.chapterId, isLocked: chapterMemories.isLocked })
            .from(chapterMemories)
            .where(eq(chapterMemories.workId, workId))
            .all();
          const volMemRows = db
            .select({ volumeId: volumeMemories.volumeId, isLocked: volumeMemories.isLocked })
            .from(volumeMemories)
            .where(eq(volumeMemories.workId, workId))
            .all();
          const chMemSet = new Set(chMemRows.map((m) => m.chapterId));
          const volMemSet = new Set(volMemRows.map((m) => m.volumeId));

          const filledOutlineCount = orderedChapters.filter((c) => c.outlineText.trim().length > 0).length;
          const summary = `已查看全书现状：共 ${volRows.length} 卷、${orderedChapters.length} 章（已写章纲 ${filledOutlineCount} 章）、${charRows.length} 个人物、${worldRows.length} 条设定`;
          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'get_work_overview',
            kind: 'read',
            status: 'applied',
            summary,
          });
          recordAndEmitEnd(action);

          const outlineExcerpt = truncateText(work.outlineText, 2200);
          const pageChapters = orderedChapters.slice(chapterOffset, chapterOffset + chapterLimit);
          const previewLimit = pageChapters.length > 60 ? 0 : 80;
          return {
            work: {
              id: work.id,
              title: work.title,
              workType: work.workType,
              pov: work.pov,
              audience: work.audience,
              status: work.status,
              tags: safeParseStringArray(work.tagsJson),
              synopsis: work.synopsis,
              totalWords: work.totalWords,
              totalVolumes: volRows.length,
              totalChapters: orderedChapters.length,
              hasOutline: Boolean(work.outlineText.trim()),
              outlineText: outlineExcerpt.text,
              outlineTruncated: outlineExcerpt.truncated,
              chapterMemoryCount: chMemRows.length,
              volumeMemoryCount: volMemRows.length,
              openForeshadowingCount: hookRows.filter((h) => h.status === 'open').length,
            },
            volumes: volRows.map((v, idx) => ({
              volumeNumber: idx + 1,
              id: v.id,
              title: v.title,
              chapterCount: (chaptersByVol.get(v.id) ?? []).length,
              hasOutline: Boolean(v.outlineText.trim()),
              hasMemory: volMemSet.has(v.id),
              outlinePreview: v.outlineText.trim().slice(0, 140),
              wordCount: v.wordCount,
            })),
            chaptersPage: {
              offset: chapterOffset,
              returned: pageChapters.length,
              total: orderedChapters.length,
              hasMore: chapterOffset + pageChapters.length < orderedChapters.length,
            },
            chapters: pageChapters.map((c) => ({
              chapterNumber: c.globalIndex,
              volumeNumber: c.volumeIndex,
              volumeChapterIndex: c.volumeChapterIndex,
              id: c.id,
              volumeId: c.volumeId,
              title: c.title,
              hasOutline: Boolean(c.outlineText.trim()),
              hasMemory: chMemSet.has(c.id),
              ...(includeOutlinePreviews && previewLimit > 0 && c.outlineText.trim()
                ? { outlinePreview: c.outlineText.trim().slice(0, previewLimit) }
                : {}),
              wordCount: c.wordCount,
              status: c.status,
            })),
            characters: charRows.map((ch) => ({
              id: ch.id,
              name: ch.name,
              aliases: safeParseStringArray(ch.aliasesJson),
              roleType: ch.roleType,
              currentStateText: ch.currentStateText.slice(0, 120),
            })),
            worldSettings: worldRows.map((ws) => ({
              id: ws.id,
              category: ws.category,
              title: ws.title,
            })),
            inspirations: inspRows.map((ins) => ({
              id: ins.id,
              title: ins.title,
            })),
            foreshadowings: hookRows.map((h) => ({
              id: h.id,
              title: h.title,
              status: h.status,
              plantedChapterId: h.plantedChapterId,
              resolvedChapterId: h.resolvedChapterId,
            })),
          };
        });
      },
    }),

    // ===== 2. 只读：查阅指定章节的完整章纲/正文（支持超长章节分页读取与历史修订列表） =====
    read_chapter: tool({
      description:
        '读取指定章节的完整章纲和/或正文内容（支持传 chapterId 或全书 chapterNumber；超长章节可传 charOffset 分页读取，也支持 includeRevisions 查看历史修订快照列表）。',
      inputSchema: z.object({
        chapterId: z.string().optional().describe('章节 ID'),
        chapterNumber: z.number().int().min(1).optional().describe('全书章节序号（从 1 开始）'),
        includeOutline: z.boolean().optional().describe('是否返回完整章纲，默认 true'),
        includeContent: z.boolean().optional().describe('是否返回章节正文，默认 true'),
        charOffset: z.number().int().min(0).optional().describe('超长正文分页读取起始字符偏移，默认 0'),
        maxChars: z.number().int().min(200).max(20000).optional().describe('单次最多返回正文字符数，默认 16000'),
        includeRevisions: z
          .boolean()
          .optional()
          .describe('是否附带该章最近 10 条历史修订版本列表（可配合 read_entity_detail 读取旧稿），默认 false'),
      }),
      execute: async (
        {
          chapterId,
          chapterNumber,
          includeOutline = true,
          includeContent = true,
          charOffset = 0,
          maxChars = MAX_READ_TEXT_CHARS,
          includeRevisions = false,
        },
        { toolCallId },
      ) => {
        emitStart(toolCallId, 'read_chapter');
        return runReadOp(toolCallId, 'read_chapter', () => {
          ensureOwnedWork();
          const ref = resolveChapterRef(chapterId, chapterNumber);
          if (!ref) {
            throw new ToolValidationError('未找到指定章节，请先调用 get_work_overview 确认章节列表。');
          }
          const ch = db
            .select({
              id: chapters.id,
              volumeId: chapters.volumeId,
              title: chapters.title,
              status: chapters.status,
              wordCount: chapters.wordCount,
              version: chapters.version,
              outlineText: chapters.outlineText,
              contentText: chapters.contentText,
            })
            .from(chapters)
            .where(and(eq(chapters.id, ref.id), eq(chapters.workId, workId)))
            .get();
          if (!ch) {
            throw new ToolValidationError('未找到指定章节，请先调用 get_work_overview 确认章节列表。');
          }

          const revisionsList = includeRevisions
            ? db
                .select({
                  id: chapterRevisions.id,
                  version: chapterRevisions.version,
                  reason: chapterRevisions.reason,
                  wordCount: chapterRevisions.wordCount,
                  createdAt: chapterRevisions.createdAt,
                })
                .from(chapterRevisions)
                .where(eq(chapterRevisions.chapterId, ch.id))
                .orderBy(desc(chapterRevisions.createdAt))
                .limit(10)
                .all()
            : undefined;

          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'read_chapter',
            kind: 'read',
            status: 'applied',
            summary: `已查阅《${ch.title}》`,
            affectedTargets: [{ kind: 'chapter_content', id: ch.id, label: ch.title }],
          });
          recordAndEmitEnd(action);

          const contentSlice = includeContent
            ? sliceTextWithOffset(ch.contentText, charOffset, maxChars)
            : null;
          return {
            ok: true,
            chapter: {
              id: ch.id,
              volumeId: ch.volumeId,
              volumeNumber: ref.volumeIndex,
              volumeTitle: ref.volumeTitle,
              chapterNumber: ref.globalIndex,
              volumeChapterIndex: ref.volumeChapterIndex,
              title: ch.title,
              status: ch.status,
              version: ch.version,
              wordCount: ch.wordCount,
              ...(includeOutline ? { outlineText: ch.outlineText } : {}),
              ...(contentSlice
                ? {
                    contentText: contentSlice.text,
                    contentTruncated: contentSlice.truncated,
                    totalContentChars: contentSlice.totalChars,
                    charOffset: contentSlice.charOffset,
                    hasMoreContent: contentSlice.hasMore,
                    nextCharOffset: contentSlice.nextCharOffset,
                  }
                : {}),
              ...(revisionsList ? { revisions: revisionsList } : {}),
            },
          };
        });
      },
    }),

    // ===== 3. 只读：查阅总纲、卷纲、人物卡、世界观设定、灵感、伏笔、记忆或历史修订详情 =====
    read_entity_detail: tool({
      description:
        '读取本书总纲、指定分卷卷纲、人物卡、世界观设定、灵感笔记、伏笔、章节记忆（entityId 传 chapterId）、卷摘要（entityId 传 volumeId）或章节历史修订旧稿（entityId 传 revisionId）的完整内容。超长文本支持 charOffset 分页读取。',
      inputSchema: z.object({
        entityType: z.enum([
          'work_outline',
          'volume_outline',
          'character',
          'world_setting',
          'inspiration',
          'foreshadowing',
          'chapter_memory',
          'volume_memory',
          'chapter_revision',
        ]),
        entityId: z.string().optional().describe('实体 ID（读取 work_outline 时无需传；chapter_memory 传 chapterId；volume_memory 传 volumeId；chapter_revision 传 revisionId）'),
        charOffset: z.number().int().min(0).optional().describe('超长正文/总纲分页起始字符偏移，默认 0'),
      }),
      execute: async ({ entityType, entityId, charOffset = 0 }, { toolCallId }) => {
        emitStart(toolCallId, 'read_entity_detail');
        return runReadOp(toolCallId, 'read_entity_detail', () => {
          const work = ensureOwnedWork();

          if (entityType === 'work_outline') {
            const slice = sliceTextWithOffset(work.outlineText, charOffset, MAX_READ_TEXT_CHARS);
            const action = persistActionLogInTx({
              toolCallId,
              toolName: 'read_entity_detail',
              kind: 'read',
              status: 'applied',
              summary: '已查阅本书总纲',
              affectedTargets: [{ kind: 'work_outline', label: '本书总纲' }],
            });
            recordAndEmitEnd(action);
            return {
              ok: true,
              title: work.title,
              synopsis: work.synopsis,
              outlineText: slice.text,
              truncated: slice.truncated,
              hasMore: slice.hasMore,
              nextCharOffset: slice.nextCharOffset,
            };
          }

          if (!entityId) {
            throw new ToolValidationError('请提供 entityId（可先调用 get_work_overview 获取）。');
          }

          if (entityType === 'volume_outline') {
            const vol = db
              .select()
              .from(volumes)
              .where(and(eq(volumes.id, entityId), eq(volumes.workId, workId)))
              .get();
            if (!vol) throw new ToolValidationError('未找到指定分卷');
            const slice = sliceTextWithOffset(vol.outlineText, charOffset, MAX_READ_TEXT_CHARS);
            const action = persistActionLogInTx({
              toolCallId,
              toolName: 'read_entity_detail',
              kind: 'read',
              status: 'applied',
              summary: `已查阅分卷《${vol.title}》卷纲`,
              affectedTargets: [{ kind: 'volume_outline', id: vol.id, label: vol.title }],
            });
            recordAndEmitEnd(action);
            return {
              ok: true,
              id: vol.id,
              title: vol.title,
              outlineText: slice.text,
              hasMore: slice.hasMore,
              nextCharOffset: slice.nextCharOffset,
            };
          }

          if (entityType === 'character') {
            const ch = db
              .select()
              .from(characters)
              .where(and(eq(characters.id, entityId), eq(characters.workId, workId)))
              .get();
            if (!ch) throw new ToolValidationError('未找到指定人物卡');
            const action = persistActionLogInTx({
              toolCallId,
              toolName: 'read_entity_detail',
              kind: 'read',
              status: 'applied',
              summary: `已查阅人物卡「${ch.name}」`,
              affectedTargets: [{ kind: 'character', id: ch.id, label: ch.name }],
            });
            recordAndEmitEnd(action);
            return {
              ok: true,
              id: ch.id,
              name: ch.name,
              aliases: safeParseStringArray(ch.aliasesJson),
              roleType: ch.roleType,
              profileText: ch.profileText,
              currentStateText: ch.currentStateText,
            };
          }

          if (entityType === 'world_setting') {
            const ws = db
              .select()
              .from(worldSettings)
              .where(and(eq(worldSettings.id, entityId), eq(worldSettings.workId, workId)))
              .get();
            if (!ws) throw new ToolValidationError('未找到指定世界观设定');
            const slice = sliceTextWithOffset(ws.contentText, charOffset, MAX_READ_TEXT_CHARS);
            const action = persistActionLogInTx({
              toolCallId,
              toolName: 'read_entity_detail',
              kind: 'read',
              status: 'applied',
              summary: `已查阅设定「${ws.title}」`,
              affectedTargets: [{ kind: 'world_setting', id: ws.id, label: ws.title }],
            });
            recordAndEmitEnd(action);
            return {
              ok: true,
              id: ws.id,
              category: ws.category,
              title: ws.title,
              contentText: slice.text,
              hasMore: slice.hasMore,
              nextCharOffset: slice.nextCharOffset,
            };
          }

          if (entityType === 'inspiration') {
            const ins = db
              .select()
              .from(inspirations)
              .where(and(eq(inspirations.id, entityId), eq(inspirations.workId, workId)))
              .get();
            if (!ins) throw new ToolValidationError('未找到指定灵感笔记');
            const slice = sliceTextWithOffset(ins.contentText, charOffset, MAX_READ_TEXT_CHARS);
            const action = persistActionLogInTx({
              toolCallId,
              toolName: 'read_entity_detail',
              kind: 'read',
              status: 'applied',
              summary: `已查阅灵感「${ins.title}」`,
              affectedTargets: [{ kind: 'inspiration', id: ins.id, label: ins.title }],
            });
            recordAndEmitEnd(action);
            return {
              ok: true,
              id: ins.id,
              title: ins.title,
              contentText: slice.text,
              hasMore: slice.hasMore,
              nextCharOffset: slice.nextCharOffset,
            };
          }

          if (entityType === 'chapter_memory') {
            const ch = db
              .select({ id: chapters.id, title: chapters.title })
              .from(chapters)
              .where(and(eq(chapters.id, entityId), eq(chapters.workId, workId)))
              .get();
            if (!ch) throw new ToolValidationError('未找到指定章节');
            const mem = db
              .select()
              .from(chapterMemories)
              .where(and(eq(chapterMemories.chapterId, ch.id), eq(chapterMemories.workId, workId)))
              .get();
            const action = persistActionLogInTx({
              toolCallId,
              toolName: 'read_entity_detail',
              kind: 'read',
              status: 'applied',
              summary: `已查阅《${ch.title}》章节记忆`,
              affectedTargets: [{ kind: 'chapter_memory', id: ch.id, label: `${ch.title}·记忆` }],
            });
            recordAndEmitEnd(action);
            if (!mem) {
              return { ok: true, chapterId: ch.id, chapterTitle: ch.title, exists: false };
            }
            return {
              ok: true,
              exists: true,
              id: mem.id,
              chapterId: ch.id,
              chapterTitle: ch.title,
              summaryText: mem.summaryText,
              keyFacts: safeParseStringArray(mem.keyFactsJson),
              characterChanges: safeParseJson<Array<{ name: string; change: string }>>(
                mem.characterChangesJson,
                [],
              ),
              newHooks: safeParseStringArray(mem.newHooksJson),
              resolvedHooks: safeParseStringArray(mem.resolvedHooksJson),
              isLocked: Boolean(mem.isLocked),
              updatedAt: mem.updatedAt,
            };
          }

          if (entityType === 'volume_memory') {
            const vol = db
              .select({ id: volumes.id, title: volumes.title })
              .from(volumes)
              .where(and(eq(volumes.id, entityId), eq(volumes.workId, workId)))
              .get();
            if (!vol) throw new ToolValidationError('未找到指定分卷');
            const mem = db
              .select()
              .from(volumeMemories)
              .where(and(eq(volumeMemories.volumeId, vol.id), eq(volumeMemories.workId, workId)))
              .get();
            const action = persistActionLogInTx({
              toolCallId,
              toolName: 'read_entity_detail',
              kind: 'read',
              status: 'applied',
              summary: `已查阅分卷《${vol.title}》卷摘要`,
              affectedTargets: [{ kind: 'volume_memory', id: vol.id, label: `${vol.title}·卷摘要` }],
            });
            recordAndEmitEnd(action);
            if (!mem) {
              return { ok: true, volumeId: vol.id, volumeTitle: vol.title, exists: false };
            }
            return {
              ok: true,
              exists: true,
              id: mem.id,
              volumeId: vol.id,
              volumeTitle: vol.title,
              summaryText: mem.summaryText,
              isLocked: Boolean(mem.isLocked),
              updatedAt: mem.updatedAt,
            };
          }

          if (entityType === 'chapter_revision') {
            const rev = sqlite
              .prepare<
                [string, string],
                {
                  id: string;
                  chapterId: string;
                  chapterTitle: string;
                  version: number;
                  reason: string;
                  contentText: string;
                  wordCount: number;
                  createdAt: string;
                }
              >(
                `SELECT r.id, r.chapter_id AS chapterId, c.title AS chapterTitle,
                        r.version, r.reason, r.content_text AS contentText,
                        r.word_count AS wordCount, r.created_at AS createdAt
                 FROM chapter_revisions r
                 JOIN chapters c ON c.id = r.chapter_id
                 WHERE r.id = ? AND c.work_id = ?`,
              )
              .get(entityId, workId);
            if (!rev) throw new ToolValidationError('未找到指定的章节历史修订版本');
            const slice = sliceTextWithOffset(rev.contentText, charOffset, MAX_READ_TEXT_CHARS);
            const action = persistActionLogInTx({
              toolCallId,
              toolName: 'read_entity_detail',
              kind: 'read',
              status: 'applied',
              summary: `已查阅《${rev.chapterTitle}》历史快照（v${rev.version}）`,
              affectedTargets: [{ kind: 'chapter_content', id: rev.chapterId, label: rev.chapterTitle }],
            });
            recordAndEmitEnd(action);
            return {
              ok: true,
              id: rev.id,
              chapterId: rev.chapterId,
              chapterTitle: rev.chapterTitle,
              version: rev.version,
              reason: rev.reason,
              wordCount: rev.wordCount,
              createdAt: rev.createdAt,
              contentText: slice.text,
              hasMore: slice.hasMore,
              nextCharOffset: slice.nextCharOffset,
            };
          }

          const hook = db
            .select()
            .from(foreshadowings)
            .where(and(eq(foreshadowings.id, entityId), eq(foreshadowings.workId, workId)))
            .get();
          if (!hook) throw new ToolValidationError('未找到指定伏笔');
          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'read_entity_detail',
            kind: 'read',
            status: 'applied',
            summary: `已查阅伏笔「${hook.title}」`,
            affectedTargets: [{ kind: 'foreshadowing', id: hook.id, label: hook.title }],
          });
          recordAndEmitEnd(action);
          return {
            ok: true,
            id: hook.id,
            title: hook.title,
            detail: hook.detail,
            status: hook.status,
            plantedChapterId: hook.plantedChapterId,
            resolvedChapterId: hook.resolvedChapterId,
          };
        });
      },
    }),

    // ===== 3.5 只读：全书多范围轻量检索（正文/章纲/总纲/卷纲/人物/世界观/灵感/伏笔/长篇记忆） =====
    search_work_content: tool({
      description:
        '在当前作品的全部章节（标题/章纲/正文）、设定与大纲（总纲/卷纲/人物/世界观/灵感/伏笔）以及长篇记忆（章节记忆/卷摘要）中按关键词检索相关片段，支持空格分隔多关键词。',
      inputSchema: z.object({
        query: z.string().trim().min(1).max(80).describe('要搜索的关键词，支持空格分隔多个词'),
        scope: z
          .enum(['all', 'chapters', 'settings', 'memories'])
          .optional()
          .describe('检索范围：all 全书（默认）、chapters 仅章节、settings 仅大纲与设定、memories 仅长篇记忆'),
        limit: z.number().int().min(1).max(15).optional().describe('最多返回几条命中，默认 8'),
      }),
      execute: async ({ query, scope = 'all', limit = 8 }, { toolCallId }) => {
        emitStart(toolCallId, 'search_work_content', `正在检索「${query}」…`);
        return runReadOp(toolCallId, 'search_work_content', () => {
          const work = ensureOwnedWork();
          const terms = query
            .toLowerCase()
            .split(/\s+/)
            .map((t) => t.trim())
            .filter(Boolean);
          const needles = terms.length > 0 ? terms : [query.toLowerCase()];

          const scoreAndSnippet = (text: string): { score: number; snippet: string } | null => {
            if (!text) return null;
            const lower = text.toLowerCase();
            let hitCount = 0;
            let firstIdx = -1;
            let matchedTermLen = 0;
            for (const term of needles) {
              const idx = lower.indexOf(term);
              if (idx >= 0) {
                hitCount += 1;
                if (firstIdx === -1 || idx < firstIdx) {
                  firstIdx = idx;
                  matchedTermLen = term.length;
                }
              }
            }
            if (hitCount === 0) return null;
            const start = Math.max(0, firstIdx - 50);
            const end = Math.min(text.length, firstIdx + matchedTermLen + 140);
            return {
              score: hitCount === needles.length ? hitCount * 10 : hitCount,
              snippet: text.slice(start, end),
            };
          };

          interface SearchHit {
            sourceType:
              | 'chapter'
              | 'work_outline'
              | 'volume_outline'
              | 'character'
              | 'world_setting'
              | 'inspiration'
              | 'foreshadowing'
              | 'chapter_memory'
              | 'volume_memory';
            entityId: string;
            chapterId?: string;
            chapterNumber?: number;
            title: string;
            matchedIn: string;
            snippet: string;
            _score: number;
          }
          const rawHits: SearchHit[] = [];

          // 1. 章节检索：以 SQLite 游标逐行流式扫描纯文本列（不读大体积 Tiptap JSON，不 .all() 全量加载进内存），
          //    在 JS 层按完整 Unicode 大小写语义与全局相关性实时维护有界 Top-K，杜绝过早截断高分后章或丢失非 ASCII 大小写匹配
          if (scope === 'all' || scope === 'chapters') {
            const topChapterHits: SearchHit[] = [];
            const chapterIter = sqlite
              .prepare<
                [string],
                {
                  id: string;
                  title: string;
                  outlineText: string;
                  contentText: string;
                }
              >(
                `SELECT
                   c.id,
                   c.title,
                   c.outline_text AS outlineText,
                   c.content_text AS contentText
                 FROM chapters c
                 JOIN volumes v ON v.id = c.volume_id AND v.work_id = c.work_id
                 WHERE c.work_id = ?
                 ORDER BY v.sort_order ASC, v.created_at ASC, v.id ASC,
                          c.sort_order ASC, c.created_at ASC, c.id ASC`,
              )
              .iterate(workId);

            let chapterNum = 0;
            for (const ch of chapterIter) {
              chapterNum += 1;
              const contentMatch = scoreAndSnippet(ch.contentText);
              const outlineMatch = scoreAndSnippet(ch.outlineText);
              const titleMatch = scoreAndSnippet(ch.title);
              const best = [
                contentMatch ? { ...contentMatch, matchedIn: 'content' } : null,
                outlineMatch ? { ...outlineMatch, matchedIn: 'outline' } : null,
                titleMatch ? { ...titleMatch, matchedIn: 'title' } : null,
              ]
                .filter((x): x is { score: number; snippet: string; matchedIn: string } => Boolean(x))
                .sort((a, b) => b.score - a.score)[0];
              if (!best) continue;

              const hit: SearchHit = {
                sourceType: 'chapter',
                entityId: ch.id,
                chapterId: ch.id,
                chapterNumber: chapterNum,
                title: ch.title,
                matchedIn: best.matchedIn,
                snippet: best.snippet,
                _score: best.score,
              };
              if (topChapterHits.length < limit) {
                topChapterHits.push(hit);
                if (topChapterHits.length === limit) {
                  topChapterHits.sort((a, b) => b._score - a._score);
                }
              } else if (hit._score > topChapterHits[topChapterHits.length - 1]!._score) {
                topChapterHits[topChapterHits.length - 1] = hit;
                topChapterHits.sort((a, b) => b._score - a._score);
              }
            }
            rawHits.push(...topChapterHits);
          }

          // 2. 总纲、卷纲与设定库检索
          if (scope === 'all' || scope === 'settings') {
            const workOutlineHit = scoreAndSnippet(`${work.synopsis}\n${work.outlineText}`);
            if (workOutlineHit) {
              rawHits.push({
                sourceType: 'work_outline',
                entityId: work.id,
                title: '本书总纲与简介',
                matchedIn: 'work_outline',
                snippet: workOutlineHit.snippet,
                _score: workOutlineHit.score,
              });
            }

            const volRows = db
              .select({ id: volumes.id, title: volumes.title, outlineText: volumes.outlineText })
              .from(volumes)
              .where(eq(volumes.workId, workId))
              .orderBy(asc(volumes.sortOrder), asc(volumes.createdAt))
              .all();
            for (const v of volRows) {
              const m = scoreAndSnippet(`${v.title}\n${v.outlineText}`);
              if (m) {
                rawHits.push({
                  sourceType: 'volume_outline',
                  entityId: v.id,
                  title: v.title,
                  matchedIn: 'volume_outline',
                  snippet: m.snippet,
                  _score: m.score,
                });
              }
            }

            const charRows = db
              .select({
                id: characters.id,
                name: characters.name,
                aliasesJson: characters.aliasesJson,
                profileText: characters.profileText,
                currentStateText: characters.currentStateText,
              })
              .from(characters)
              .where(eq(characters.workId, workId))
              .all();
            for (const ch of charRows) {
              const combined = [
                ch.name,
                ...safeParseStringArray(ch.aliasesJson),
                ch.profileText,
                ch.currentStateText,
              ].join('\n');
              const m = scoreAndSnippet(combined);
              if (m) {
                rawHits.push({
                  sourceType: 'character',
                  entityId: ch.id,
                  title: ch.name,
                  matchedIn: 'character',
                  snippet: m.snippet,
                  _score: m.score,
                });
              }
            }

            const wsRows = db
              .select({
                id: worldSettings.id,
                category: worldSettings.category,
                title: worldSettings.title,
                contentText: worldSettings.contentText,
              })
              .from(worldSettings)
              .where(eq(worldSettings.workId, workId))
              .all();
            for (const ws of wsRows) {
              const m = scoreAndSnippet(`${ws.category} ${ws.title}\n${ws.contentText}`);
              if (m) {
                rawHits.push({
                  sourceType: 'world_setting',
                  entityId: ws.id,
                  title: ws.title,
                  matchedIn: 'world_setting',
                  snippet: m.snippet,
                  _score: m.score,
                });
              }
            }

            const inspRows = db
              .select({
                id: inspirations.id,
                title: inspirations.title,
                contentText: inspirations.contentText,
              })
              .from(inspirations)
              .where(eq(inspirations.workId, workId))
              .all();
            for (const ins of inspRows) {
              const m = scoreAndSnippet(`${ins.title}\n${ins.contentText}`);
              if (m) {
                rawHits.push({
                  sourceType: 'inspiration',
                  entityId: ins.id,
                  title: ins.title,
                  matchedIn: 'inspiration',
                  snippet: m.snippet,
                  _score: m.score,
                });
              }
            }

            const hookRows = db
              .select({
                id: foreshadowings.id,
                title: foreshadowings.title,
                detail: foreshadowings.detail,
              })
              .from(foreshadowings)
              .where(eq(foreshadowings.workId, workId))
              .all();
            for (const h of hookRows) {
              const m = scoreAndSnippet(`${h.title}\n${h.detail}`);
              if (m) {
                rawHits.push({
                  sourceType: 'foreshadowing',
                  entityId: h.id,
                  title: h.title,
                  matchedIn: 'foreshadowing',
                  snippet: m.snippet,
                  _score: m.score,
                });
              }
            }
          }

          // 3. 长篇记忆（章节记忆与卷摘要）检索
          if (scope === 'all' || scope === 'memories') {
            const memRows = sqlite
              .prepare<
                [string],
                {
                  chapterId: string;
                  title: string;
                  summaryText: string;
                  keyFactsJson: string;
                  characterChangesJson: string;
                }
              >(
                `SELECT m.chapter_id AS chapterId, c.title, m.summary_text AS summaryText,
                        m.key_facts_json AS keyFactsJson, m.character_changes_json AS characterChangesJson
                 FROM chapter_memories m
                 JOIN chapters c ON c.id = m.chapter_id
                 WHERE m.work_id = ?`,
              )
              .all(workId);
            for (const mem of memRows) {
              const m = scoreAndSnippet(
                `${mem.summaryText}\n${mem.keyFactsJson}\n${mem.characterChangesJson}`,
              );
              if (m) {
                rawHits.push({
                  sourceType: 'chapter_memory',
                  entityId: mem.chapterId,
                  chapterId: mem.chapterId,
                  title: `${mem.title}·章节记忆`,
                  matchedIn: 'chapter_memory',
                  snippet: m.snippet,
                  _score: m.score,
                });
              }
            }

            const volMemRows = sqlite
              .prepare<[string], { volumeId: string; title: string; summaryText: string }>(
                `SELECT m.volume_id AS volumeId, v.title, m.summary_text AS summaryText
                 FROM volume_memories m
                 JOIN volumes v ON v.id = m.volume_id
                 WHERE m.work_id = ?`,
              )
              .all(workId);
            for (const vm of volMemRows) {
              const m = scoreAndSnippet(vm.summaryText);
              if (m) {
                rawHits.push({
                  sourceType: 'volume_memory',
                  entityId: vm.volumeId,
                  title: `${vm.title}·卷摘要`,
                  matchedIn: 'volume_memory',
                  snippet: m.snippet,
                  _score: m.score,
                });
              }
            }
          }

          const hits = rawHits
            .sort((a, b) => b._score - a._score)
            .slice(0, limit)
            .map(({ _score: _unused, ...rest }) => rest);

          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'search_work_content',
            kind: 'read',
            status: 'applied',
            summary: `全书检索「${query}」命中 ${hits.length} 处`,
          });
          recordAndEmitEnd(action);
          return { ok: true, query, scope, totalHits: hits.length, hits };
        });
      },
    }),

    // ===== 3.8 只读：查阅本地网文风向标热榜与爆款标签 =====
    query_market_trends: tool({
      description:
        '查阅本地已同步的五大网文平台（fanqie 番茄、qidian 起点、qimao 七猫、zongheng 纵横、shuqi 书旗）热门榜单、题材大类热度、爆款高频标签与头部热书简介。适合在开书立项、调题材方向、找爆款切入点时调用。',
      inputSchema: z.object({
        platform: TrendPlatformSchema.optional().describe(
          '指定平台：fanqie | qidian | qimao | zongheng | shuqi；不传则返回五大平台缓存概览',
        ),
        boardSlug: z.string().optional().describe('可选：指定榜单标识，不传默认查该平台默认榜'),
        limit: z.number().int().min(1).max(20).optional().describe('最多返回几本头部热书，默认 10'),
      }),
      execute: async ({ platform, boardSlug, limit = 10 }, { toolCallId }) => {
        emitStart(
          toolCallId,
          'query_market_trends',
          platform
            ? `正在查阅${TREND_PLATFORM_META[platform].name}热榜风向…`
            : '正在查阅五大平台网文风向标…',
        );
        return runReadOp(toolCallId, 'query_market_trends', () => {
          ensureOwnedWork();
          if (!platform) {
            const summaries = trendsService ? trendsService.getPlatformsSummary() : [];
            const action = persistActionLogInTx({
              toolCallId,
              toolName: 'query_market_trends',
              kind: 'read',
              status: 'applied',
              summary: '已查阅五大网文平台风向标概览',
            });
            recordAndEmitEnd(action);
            return {
              ok: true,
              platforms: summaries.map((p) => ({
                platform: p.platform,
                name: p.name,
                tagline: p.tagline,
                defaultBoardSlug: p.defaultBoardSlug,
                boards: p.boards.map((b) => ({ slug: b.slug, name: b.name, channel: b.channel })),
                cachedBookCount: p.cachedBookCount,
                hotQualifiedCount: p.hotQualifiedCount,
                newBookCount: p.newBookCount,
                lastSyncedAt: p.lastSyncedAt,
                syncStatus: p.syncStatus,
              })),
            };
          }

          const meta = TREND_PLATFORM_META[platform as TrendPlatform];
          const targetBoard = boardSlug || meta.defaultBoardSlug;
          const snap = sqlite
            .prepare<
              [string, string],
              {
                boardSlug: string;
                snapshotDate: string;
                sourceLabel: string;
                booksJson: string;
                fetchedAt: string;
              }
            >(
              `SELECT board_slug AS boardSlug, snapshot_date AS snapshotDate,
                      source_label AS sourceLabel, books_json AS booksJson, fetched_at AS fetchedAt
               FROM trend_snapshots
               WHERE platform = ? AND board_slug = ? AND category_key = 'all'
               ORDER BY snapshot_date DESC
               LIMIT 1`,
            )
            .get(platform, targetBoard);

          if (!snap) {
            const anySnap = sqlite
              .prepare<
                [string],
                {
                  boardSlug: string;
                  snapshotDate: string;
                  sourceLabel: string;
                  booksJson: string;
                  fetchedAt: string;
                }
              >(
                `SELECT board_slug AS boardSlug, snapshot_date AS snapshotDate,
                        source_label AS sourceLabel, books_json AS booksJson, fetched_at AS fetchedAt
                 FROM trend_snapshots
                 WHERE platform = ? AND category_key = 'all'
                 ORDER BY snapshot_date DESC
                 LIMIT 1`,
              )
              .get(platform);
            if (!anySnap) {
              const action = persistActionLogInTx({
                toolCallId,
                toolName: 'query_market_trends',
                kind: 'read',
                status: 'applied',
                summary: `${meta.name}暂未同步本地热榜快照`,
              });
              recordAndEmitEnd(action);
              return {
                ok: true,
                hasData: false,
                platform,
                platformName: meta.name,
                message: `${meta.name}当前尚无本地热榜缓存，请作者先打开「风向标」页面同步一次数据。`,
              };
            }
            const books = safeParseJson<TrendBookItemDTO[]>(anySnap.booksJson, []);
            const action = persistActionLogInTx({
              toolCallId,
              toolName: 'query_market_trends',
              kind: 'read',
              status: 'applied',
              summary: `已查阅${meta.name}热榜（${books.length} 本书）`,
            });
            recordAndEmitEnd(action);
            return {
              ok: true,
              hasData: true,
              platform,
              platformName: meta.name,
              boardSlug: anySnap.boardSlug,
              snapshotDate: anySnap.snapshotDate,
              fetchedAt: anySnap.fetchedAt,
              totalBooks: books.length,
              macroCategories: buildMacroCategories(books).slice(0, 8),
              hotTags: extractHotTags(books).slice(0, 15),
              topBooks: books.slice(0, limit).map((b) => ({
                rank: b.rank,
                title: b.title,
                author: b.author,
                category: b.category,
                tags: b.tags.slice(0, 5),
                metricText: b.metricText,
                wordDisplay: b.wordDisplay,
                statusText: b.statusText,
                intro: b.intro.slice(0, 120),
              })),
            };
          }

          const books = safeParseJson<TrendBookItemDTO[]>(snap.booksJson, []);
          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'query_market_trends',
            kind: 'read',
            status: 'applied',
            summary: `已查阅${meta.name}热榜（${books.length} 本书）`,
          });
          recordAndEmitEnd(action);
          return {
            ok: true,
            hasData: true,
            platform,
            platformName: meta.name,
            boardSlug: snap.boardSlug,
            snapshotDate: snap.snapshotDate,
            fetchedAt: snap.fetchedAt,
            totalBooks: books.length,
            macroCategories: buildMacroCategories(books).slice(0, 8),
            hotTags: extractHotTags(books).slice(0, 15),
            topBooks: books.slice(0, limit).map((b) => ({
              rank: b.rank,
              title: b.title,
              author: b.author,
              category: b.category,
              tags: b.tags.slice(0, 5),
              metricText: b.metricText,
              wordDisplay: b.wordDisplay,
              statusText: b.statusText,
              intro: b.intro.slice(0, 120),
            })),
          };
        });
      },
    }),

    // ===== 4. 写入：更新作品档案与本书总纲（字段级精确快照 + 富文本保真追加） =====
    update_work_outline: tool({
      description:
        '更新本书总纲与作品基础档案：支持写入/追加/修订总纲、更新作品简介，以及修改书名、题材标签（最多 2 个）、叙事视角、目标受众、篇幅类型或连载状态。修改已有内容前会自动留存字段级快照以便一键撤销。',
      inputSchema: z.object({
        outlineText: z.string().max(120000).optional().describe('本书总纲正文内容'),
        mode: z.enum(['replace', 'append']).optional().describe('总纲写入方式：replace 覆盖修订，append 追加在末尾，默认 replace'),
        synopsis: z.string().max(5000).optional().describe('可选：更新作品简介'),
        title: z.string().trim().min(1).max(120).optional().describe('可选：修改书名'),
        workType: WorkTypeSchema.optional().describe('可选：作品篇幅类型 long 长篇 / short 短篇'),
        pov: WorkPovSchema.optional().describe('可选：叙事视角 first_person 第一人称 / third_person 第三人称'),
        audience: WorkAudienceSchema.optional().describe('可选：目标读者 male 男频 / female 女频 / all 全频'),
        tags: z.array(z.string().trim().min(1).max(20)).max(2).optional().describe('可选：作品题材标签（最多 2 个）'),
        status: WorkStatusSchema.optional().describe('可选：连载状态 writing 连载中 / completed 已完结'),
      }),
      execute: async (
        { outlineText, mode = 'replace', synopsis, title, workType, pov, audience, tags, status },
        { toolCallId },
      ) => {
        emitStart(toolCallId, 'update_work_outline');
        if (
          outlineText === undefined &&
          synopsis === undefined &&
          title === undefined &&
          workType === undefined &&
          pov === undefined &&
          audience === undefined &&
          tags === undefined &&
          status === undefined
        ) {
          return emitFailedTool(
            toolCallId,
            'update_work_outline',
            'write',
            '请至少提供总纲或作品档案中的一项修改内容。',
          );
        }
        const now = new Date().toISOString();
        const tx = runSideEffectTx(() => {
          const work = ensureOwnedWork();
          const fields: Record<string, FieldDiff> = {};
          const setValues: Partial<typeof works.$inferInsert> = { updatedAt: now };
          let hadOverwrite = false;
          let outlineTouched = false;
          let detailTouched = false;

          if (outlineText !== undefined) {
            if (work.outlineText.trim().length > 0) hadOverwrite = true;
            const norm =
              mode === 'append' && work.outlineText.trim()
                ? appendPlainTextToTiptapDoc(work.outlineJson, work.outlineText, outlineText)
                : normalizeRichInput(undefined, outlineText);
            setValues.outlineJson = norm.docJson;
            setValues.outlineText = norm.text;
            fields.outlineJson = { before: work.outlineJson, after: norm.docJson };
            fields.outlineText = { before: work.outlineText, after: norm.text };
            outlineTouched = true;
          }
          if (synopsis !== undefined && synopsis !== work.synopsis) {
            if (work.synopsis.trim().length > 0) hadOverwrite = true;
            setValues.synopsis = synopsis;
            fields.synopsis = { before: work.synopsis, after: synopsis };
            detailTouched = true;
          }
          if (title !== undefined && title !== work.title) {
            if (work.title.trim().length > 0) hadOverwrite = true;
            setValues.title = title;
            fields.title = { before: work.title, after: title };
            detailTouched = true;
          }
          if (workType !== undefined && workType !== work.workType) {
            setValues.workType = workType;
            fields.workType = { before: work.workType, after: workType };
            detailTouched = true;
          }
          if (pov !== undefined && pov !== work.pov) {
            setValues.pov = pov;
            fields.pov = { before: work.pov, after: pov };
            detailTouched = true;
          }
          if (audience !== undefined && audience !== work.audience) {
            setValues.audience = audience;
            fields.audience = { before: work.audience, after: audience };
            detailTouched = true;
          }
          if (tags !== undefined) {
            const nextTagsJson = JSON.stringify(tags);
            if (nextTagsJson !== work.tagsJson) {
              if (safeParseStringArray(work.tagsJson).length > 0) hadOverwrite = true;
              setValues.tagsJson = nextTagsJson;
              fields.tagsJson = { before: work.tagsJson, after: nextTagsJson };
              detailTouched = true;
            }
          }
          if (status !== undefined && status !== work.status) {
            setValues.status = status;
            fields.status = { before: work.status, after: status };
            detailTouched = true;
          }

          if (Object.keys(fields).length === 0) {
            throw new ToolValidationError('传入的内容与当前作品档案和总纲一致，无需重复更新。');
          }

          db.update(works).set(setValues).where(eq(works.id, workId)).run();

          const parts: string[] = [];
          if (outlineTouched) {
            parts.push(
              mode === 'append' && work.outlineText.trim()
                ? '追加更新了本书总纲'
                : work.outlineText.trim()
                  ? '修订了本书总纲'
                  : '写入了本书总纲',
            );
          }
          if (fields.title) parts.push(`将书名改为《${title}》`);
          if (fields.synopsis) parts.push('更新了作品简介');
          if (fields.tagsJson) parts.push('更新了题材标签');
          if (fields.workType || fields.pov || fields.audience || fields.status) {
            parts.push('更新了作品定位与状态');
          }

          const affectedTargets: AgentAffectedTargetDTO[] = [];
          const changedEntityIds: string[] = [];
          if (outlineTouched) {
            affectedTargets.push({ kind: 'work_outline', label: '本书总纲' });
            changedEntityIds.push('work_outline');
          }
          if (detailTouched) {
            affectedTargets.push({ kind: 'work_detail', label: '作品档案' });
            changedEntityIds.push('work_detail');
          }

          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'update_work_outline',
            kind: 'write',
            status: 'applied',
            summary: parts.join('，'),
            hadOverwrite,
            affectedTargets,
            undoEntries: [
              {
                entityType: 'work',
                entityId: workId,
                op: 'updated',
                label: '本书档案与总纲',
                fields,
              },
            ],
            nowIso: now,
          });
          return { action, changedEntityIds };
        });

        if (!tx.ok) {
          return emitFailedTool(toolCallId, 'update_work_outline', 'write', tx.error);
        }
        recordAndEmitEnd(tx.data.action, ['work'], [], tx.data.changedEntityIds);
        return { ok: true, summary: tx.data.action.summary, hadOverwrite: tx.data.action.hadOverwrite };
      },
    }),

    // ===== 5. 写入：新建分卷 =====
    create_volume: tool({
      description: '在当前作品末尾新建一个分卷，可同时填入该卷卷纲。',
      inputSchema: z.object({
        title: z.string().trim().min(1).max(120).describe('分卷名称，例如“第二卷 青云试剑”'),
        outlineText: z.string().max(60000).optional().describe('可选：该卷卷纲'),
      }),
      execute: async ({ title, outlineText }, { toolCallId }) => {
        emitStart(toolCallId, 'create_volume', `正在新建分卷「${title}」…`);
        const now = new Date().toISOString();
        const tx = runSideEffectTx(() => {
          const maxRow = sqlite
            .prepare<[string], { maxOrder: number }>(
              `SELECT COALESCE(MAX(sort_order), 0) AS maxOrder FROM volumes WHERE work_id = ?`,
            )
            .get(workId);
          const norm = normalizeRichInput(undefined, outlineText ?? '');
          const id = generateId();
          db.insert(volumes)
            .values({
              id,
              workId,
              sortOrder: (maxRow?.maxOrder ?? 0) + 1,
              title,
              outlineJson: norm.docJson,
              outlineText: norm.text,
              wordCount: 0,
              createdAt: now,
              updatedAt: now,
            })
            .run();

          const summary = norm.text.trim()
            ? `新建分卷「${title}」并写入了卷纲`
            : `新建分卷「${title}」`;
          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'create_volume',
            kind: 'write',
            status: 'applied',
            summary,
            hadOverwrite: false,
            affectedTargets: [{ kind: 'volume_outline', id, label: title }],
            undoEntries: [
              {
                entityType: 'volume',
                entityId: id,
                op: 'created',
                label: title,
                createdFields: {
                  title,
                  outlineJson: norm.docJson,
                  outlineText: norm.text,
                },
              },
            ],
            nowIso: now,
          });
          return { id, action };
        });

        if (!tx.ok) return emitFailedTool(toolCallId, 'create_volume', 'write', tx.error);
        recordAndEmitEnd(tx.data.action, ['catalog'], [], [tx.data.id]);
        return { ok: true, volumeId: tx.data.id, title, summary: tx.data.action.summary };
      },
    }),

    // ===== 6. 写入：更新分卷名称或卷纲 =====
    update_volume: tool({
      description: '重命名分卷，或写入/追加/修订分卷卷纲（支持传 volumeId 或 volumeNumber 第 N 卷）。',
      inputSchema: z.object({
        volumeId: z.string().optional().describe('分卷 ID'),
        volumeNumber: z.number().int().min(1).optional().describe('分卷序号（从 1 开始）'),
        title: z.string().trim().min(1).max(120).optional().describe('新的分卷名称'),
        outlineText: z.string().max(60000).optional().describe('分卷卷纲内容'),
        mode: z.enum(['replace', 'append']).optional().describe('卷纲写入模式，默认 replace'),
      }),
      execute: async ({ volumeId, volumeNumber, title, outlineText, mode = 'replace' }, { toolCallId }) => {
        emitStart(toolCallId, 'update_volume');
        if (title === undefined && outlineText === undefined) {
          return emitFailedTool(toolCallId, 'update_volume', 'write', '请至少提供 title 或 outlineText 之一。');
        }
        const now = new Date().toISOString();
        const tx = runSideEffectTx(() => {
          const volRows = loadOrderedWorkVolumes(db, workId);
          const target = volumeId
            ? volRows.find((v) => v.id === volumeId)
            : volumeNumber !== undefined
              ? volRows[volumeNumber - 1]
              : volRows[0];
          if (!target) {
            throw new ToolValidationError('未找到指定分卷，请先调用 get_work_overview 确认。');
          }

          const fields: Record<string, FieldDiff> = {};
          const setValues: Partial<typeof volumes.$inferInsert> = {
            updatedAt: nextMonotonicIso(target.updatedAt),
          };
          let hadOverwrite = false;

          const nextTitle = title ?? target.title;
          if (title !== undefined) {
            if (title !== target.title) hadOverwrite = true;
            setValues.title = title;
            fields.title = { before: target.title, after: title };
          }
          if (outlineText !== undefined) {
            if (target.outlineText.trim().length > 0) hadOverwrite = true;
            const norm =
              mode === 'append' && target.outlineText.trim()
                ? appendPlainTextToTiptapDoc(target.outlineJson, target.outlineText, outlineText)
                : normalizeRichInput(undefined, outlineText);
            setValues.outlineJson = norm.docJson;
            setValues.outlineText = norm.text;
            fields.outlineJson = { before: target.outlineJson, after: norm.docJson };
            fields.outlineText = { before: target.outlineText, after: norm.text };
          }

          db.update(volumes).set(setValues).where(eq(volumes.id, target.id)).run();

          const summary =
            title !== undefined && outlineText !== undefined
              ? `更新分卷「${nextTitle}」标题与卷纲`
              : title !== undefined
                ? `将分卷重命名为「${nextTitle}」`
                : `更新分卷「${nextTitle}」卷纲`;

          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'update_volume',
            kind: 'write',
            status: 'applied',
            summary,
            hadOverwrite,
            affectedTargets: [{ kind: 'volume_outline', id: target.id, label: nextTitle }],
            undoEntries: [
              {
                entityType: 'volume',
                entityId: target.id,
                op: 'updated',
                label: nextTitle,
                fields,
              },
            ],
            nowIso: now,
          });
          return { action, id: target.id, title: nextTitle };
        });

        if (!tx.ok) return emitFailedTool(toolCallId, 'update_volume', 'write', tx.error);
        recordAndEmitEnd(tx.data.action, ['catalog'], [], [tx.data.id]);
        return { ok: true, volumeId: tx.data.id, title: tx.data.title, summary: tx.data.action.summary };
      },
    }),

    // ===== 7. 写入（核心王牌）：批量补齐/自动建章并填入章纲（全校验前置 + 多卷连续章号智能对齐 + 全事务原子回滚） =====
    batch_upsert_chapter_outlines: tool({
      description:
        '批量写入章节纲：若目标章节已存在则填入/更新章纲（保留正文不动，覆盖旧章纲前自动留快照）；若尚未创建或章数不足，则自动按顺序创建缺失章节并填入标题与章纲。支持单次最多 30 章，大批量（如 20 章以上）建议分批每批 5～10 章调用以保证质量。',
      inputSchema: z.object({
        volumeId: z
          .string()
          .optional()
          .describe('可选：指定目标分卷 ID。若指定则自动按该卷内序号或全书连续章号对齐；不传则按全书顺序对齐，超出部分自动建在最后一卷（无卷时自动新建第一卷）'),
        volumeNumber: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('可选：按第 N 卷定位（从 1 开始，与 volumeId 二选一）'),
        items: z
          .array(
            z.object({
              chapterId: z.string().optional().describe('可选：直接指定已有章节 ID'),
              chapterNumber: z
                .number()
                .int()
                .min(1)
                .max(MAX_CHAPTER_NUMBER_TARGET)
                .optional()
                .describe('全书章节序号（从 1 开始，与 get_work_overview 返回的 chapterNumber 一致；不传则在目标卷末尾顺序追加）'),
              volumeChapterIndex: z
                .number()
                .int()
                .min(1)
                .max(MAX_CHAPTER_NUMBER_TARGET)
                .optional()
                .describe('目标分卷内的章节序号（从 1 开始，与 get_work_overview 返回的 volumeChapterIndex 一致；仅在指定了 volumeId 或 volumeNumber 时使用）'),
              title: z.string().trim().min(1).max(160).optional().describe('章节标题，例如“第一章 残阳如血”'),
              outlineText: z.string().min(1).max(20000).describe('本章详细章纲内容'),
              mode: z
                .enum(['fill_empty', 'replace', 'append'])
                .optional()
                .describe(
                  '已有章纲时的写入策略：fill_empty 仅在章纲为空时填入（默认，自动保留作者已有非通用标题）、replace 覆盖修订（覆盖前自动留快照）、append 追加在末尾',
                ),
              overwriteTitle: z
                .boolean()
                .optional()
                .describe('在 fill_empty 模式下是否允许覆盖作者已起好的非通用章节标题，默认 false'),
            }),
          )
          .min(1)
          .max(MAX_BATCH_OUTLINE_ITEMS),
      }),
      execute: async ({ volumeId, volumeNumber, items }, { toolCallId }) => {
        const nums = items
          .map((it) => it.chapterNumber ?? it.volumeChapterIndex)
          .filter((n): n is number => typeof n === 'number')
          .sort((a, b) => a - b);
        const rangeHint =
          nums.length > 1
            ? `第 ${nums[0]}–${nums[nums.length - 1]} 章`
            : nums.length === 1
              ? `第 ${nums[0]} 章`
              : `${items.length} 个章节`;
        emitStart(toolCallId, 'batch_upsert_chapter_outlines', `正在写入${rangeHint}章纲…`);

        const now = new Date().toISOString();
        const tx = runSideEffectTx(() => {
          // 仅读取轻量目录摘要，绝不在写事务内把全书正文大字段载入内存；命中目标章再按 ID 读取完整行
          const catalog = loadOrderedWorkCatalogSummary(db, workId);
          const volRows = catalog.volRows;

          // ==== 第一阶段：在任何写入之前完成全部目标校验与新建总量检查（失败直接抛错回滚） ====
          let targetVol: (typeof volRows)[number] | undefined;
          let targetVolIdx = -1;
          const scopedByVolume = Boolean(volumeId || volumeNumber !== undefined);
          if (volumeId) {
            targetVolIdx = volRows.findIndex((v) => v.id === volumeId);
            targetVol = targetVolIdx >= 0 ? volRows[targetVolIdx] : undefined;
            if (!targetVol) {
              throw new ToolValidationError('指定的分卷不存在或不属于当前作品。');
            }
          } else if (volumeNumber !== undefined) {
            targetVolIdx = volumeNumber - 1;
            targetVol = volRows[targetVolIdx];
            if (!targetVol) {
              throw new ToolValidationError(`第 ${volumeNumber} 卷不存在，请先创建该分卷或确认卷号。`);
            }
          } else if (volRows.length > 0) {
            targetVolIdx = volRows.length - 1;
            targetVol = volRows[targetVolIdx];
          }

          type CatalogChapterLite = {
            id: string;
            volumeId: string;
            sortOrder: number;
            title: string;
          };
          const byIdMap = new Map<string, CatalogChapterLite>();
          for (const c of catalog.orderedChapters) {
            byIdMap.set(c.id, c);
          }

          const baseList: CatalogChapterLite[] =
            scopedByVolume && targetVol
              ? [...(catalog.chaptersByVol.get(targetVol.id) ?? [])]
              : [...catalog.orderedChapters];

          // 显式区分全书 chapterNumber 与卷内 volumeChapterIndex，严防多卷章号重叠时误写错章
          let prevVolumesChapterCount = 0;
          let laterVolumesChapterCount = 0;
          if (scopedByVolume && targetVolIdx >= 0) {
            for (let i = 0; i < targetVolIdx; i += 1) {
              prevVolumesChapterCount += (catalog.chaptersByVol.get(volRows[i]!.id) ?? []).length;
            }
            for (let i = targetVolIdx + 1; i < volRows.length; i += 1) {
              laterVolumesChapterCount += (catalog.chaptersByVol.get(volRows[i]!.id) ?? []).length;
            }
          }

          const normalizedItems = items.map((it) => {
            if (it.volumeChapterIndex !== undefined && !scopedByVolume) {
              throw new ToolValidationError(
                '使用 volumeChapterIndex（卷内序号）时必须同时指定 volumeId 或 volumeNumber。',
              );
            }
            if (it.chapterNumber !== undefined && it.volumeChapterIndex !== undefined) {
              throw new ToolValidationError(
                '同一条目请不要同时传 chapterNumber 和 volumeChapterIndex，请二选一（修改已有章节优先传 chapterId）。',
              );
            }
            if (it.chapterId) {
              return { ...it, targetIndex: undefined as number | undefined, displayChapterNumber: it.chapterNumber };
            }
            if (it.volumeChapterIndex !== undefined) {
              return {
                ...it,
                targetIndex: it.volumeChapterIndex,
                displayChapterNumber: prevVolumesChapterCount + it.volumeChapterIndex,
              };
            }
            if (it.chapterNumber !== undefined) {
              if (!scopedByVolume) {
                return {
                  ...it,
                  targetIndex: it.chapterNumber,
                  displayChapterNumber: it.chapterNumber,
                };
              }
              // 指定分卷时（无论前序卷是否为空），统一按全书章号校验真实归属，防止跨前卷/跨后卷建章或双义错写
              const n = it.chapterNumber;
              const volLen = baseList.length;
              if (n <= prevVolumesChapterCount) {
                throw new ToolValidationError(
                  `指定分卷「${targetVol!.title}」前序分卷已有 ${prevVolumesChapterCount} 章，全书第 ${n} 章属于前序分卷而非本卷；若想按卷内第 ${n} 章定位，请改传 volumeChapterIndex: ${n} 或直接传 chapterId。`,
                );
              }
              if (prevVolumesChapterCount > 0 && n <= volLen) {
                throw new ToolValidationError(
                  `指定分卷「${targetVol!.title}」已有 ${volLen} 章且前序分卷有 ${prevVolumesChapterCount} 章，chapterNumber=${n} 同时可能是“全书第 ${n} 章（卷内第 ${n - prevVolumesChapterCount} 章）”或“卷内第 ${n} 章（全书第 ${prevVolumesChapterCount + n} 章）”。为防写错已有章节，请改传 chapterId，或按卷内序号传 volumeChapterIndex。`,
                );
              }
              const volRelativeIndex = n - prevVolumesChapterCount;
              if (volRelativeIndex > volLen && laterVolumesChapterCount > 0) {
                throw new ToolValidationError(
                  `全书第 ${n} 章已超出分卷「${targetVol!.title}」当前范围并落入后续分卷（直接追加会改变后续分卷已有章节的全书编号），请改传 chapterId、使用 volumeChapterIndex，或省略序号在目标卷末尾追加。`,
                );
              }
              return {
                ...it,
                targetIndex: volRelativeIndex,
                displayChapterNumber: n,
              };
            }
            return { ...it, targetIndex: undefined as number | undefined, displayChapterNumber: undefined };
          });

          // 同批内按 chapterId / 目标序号 去重并按序号升序排列
          const dedupedMap = new Map<string, (typeof normalizedItems)[number]>();
          normalizedItems.forEach((it, idx) => {
            const key = it.chapterId
              ? `id:${it.chapterId}`
              : it.targetIndex !== undefined
                ? `num:${it.targetIndex}`
                : `append:${idx}`;
            dedupedMap.set(key, it);
          });
          const sortedItems = [...dedupedMap.values()].sort((a, b) => {
            const na = a.targetIndex ?? Number.MAX_SAFE_INTEGER;
            const nb = b.targetIndex ?? Number.MAX_SAFE_INTEGER;
            return na - nb;
          });

          // 预检：所有 chapterId 必须存在且在指定卷作用域内；统计新建章节数与隐式空白占位章数
          let simulatedLen = baseList.length;
          let plannedCreateCount = 0;
          let plannedBlankFillerCount = 0;
          for (const item of sortedItems) {
            if (item.chapterId) {
              const found = byIdMap.get(item.chapterId);
              if (!found) {
                throw new ToolValidationError(`章节 ID ${item.chapterId} 不存在或不属于当前作品。`);
              }
              if (scopedByVolume && targetVol && found.volumeId !== targetVol.id) {
                throw new ToolValidationError(`章节「${found.title}」不属于指定的分卷。`);
              }
            } else if (item.targetIndex !== undefined) {
              if (item.targetIndex > simulatedLen) {
                const gap = item.targetIndex - simulatedLen - 1;
                if (gap > 0) plannedBlankFillerCount += gap;
                plannedCreateCount += item.targetIndex - simulatedLen;
                simulatedLen = item.targetIndex;
              }
            } else {
              plannedCreateCount += 1;
              simulatedLen += 1;
            }
            if (plannedBlankFillerCount > MAX_IMPLICIT_BLANK_FILLER_CHAPTERS) {
              throw new ToolValidationError(
                `目标章号与当前已有章节跨度过大（将凭空多建 ${plannedBlankFillerCount} 个空白占位章），请先调用 get_work_overview 核对当前章节数，或省略 chapterNumber 直接顺序追加。`,
              );
            }
            if (plannedCreateCount > MAX_BATCH_CREATE_CHAPTERS) {
              throw new ToolValidationError(
                `单次批量操作最多允许自动新建 ${MAX_BATCH_CREATE_CHAPTERS} 章（含跳号补空章），请分批调用。`,
              );
            }
          }

          // ==== 第二阶段：全部校验通过，原子执行建卷/建章/更新 ====
          const undoEntries: UndoEntry[] = [];
          const affectedTargets: AgentAffectedTargetDTO[] = [];
          const changedChapterIds: string[] = [];
          let createdCount = 0;
          let updatedCount = 0;
          let skippedCount = 0;
          let hadOverwrite = false;

          if (!targetVol) {
            const newVolId = generateId();
            const emptyVolOutline = normalizeRichInput(undefined, '');
            db.insert(volumes)
              .values({
                id: newVolId,
                workId,
                sortOrder: 1,
                title: '第一卷',
                outlineJson: emptyVolOutline.docJson,
                outlineText: '',
                wordCount: 0,
                createdAt: now,
                updatedAt: now,
              })
              .run();
            targetVol = db.select().from(volumes).where(eq(volumes.id, newVolId)).get()!;
            undoEntries.push({
              entityType: 'volume',
              entityId: newVolId,
              op: 'created',
              label: '第一卷',
              createdFields: {
                title: '第一卷',
                outlineJson: emptyVolOutline.docJson,
                outlineText: '',
              },
            });
          }

          const resolvedTargetVol = targetVol;
          const workingList = [...baseList];

          const getNextSortOrder = (volId: string): number => {
            const row = sqlite
              .prepare<[string], { maxOrder: number }>(
                `SELECT COALESCE(MAX(sort_order), 0) AS maxOrder FROM chapters WHERE volume_id = ?`,
              )
              .get(volId);
            return (row?.maxOrder ?? 0) + 1;
          };

          const createBlankChapterInTargetVol = (chTitle: string, outlineTextRaw: string) => {
            const normOutline = normalizeRichInput(undefined, outlineTextRaw);
            const emptyContent = normalizeRichInput(undefined, '');
            const id = generateId();
            const sortOrder = getNextSortOrder(resolvedTargetVol.id);
            db.insert(chapters)
              .values({
                id,
                workId,
                volumeId: resolvedTargetVol.id,
                sortOrder,
                title: chTitle,
                outlineJson: normOutline.docJson,
                outlineText: normOutline.text,
                contentJson: emptyContent.docJson,
                contentText: '',
                wordCount: 0,
                status: 'not_started',
                version: 1,
                contentVersion: 1,
                createdAt: now,
                updatedAt: now,
              })
              .run();
            syncChapterFts(sqlite, id, workId, chTitle, '');
            const inserted = db.select().from(chapters).where(eq(chapters.id, id)).get()!;
            workingList.push(inserted);
            byIdMap.set(inserted.id, inserted);
            undoEntries.push({
              entityType: 'chapter',
              entityId: inserted.id,
              op: 'created',
              label: chTitle,
              createdFields: {
                title: chTitle,
                outlineJson: normOutline.docJson,
                outlineText: normOutline.text,
                contentJson: emptyContent.docJson,
                contentText: '',
                status: 'not_started',
              },
            });
            createdCount += 1;
            changedChapterIds.push(inserted.id);
            return inserted;
          };

          const results: Array<{
            chapterId: string;
            chapterNumber: number;
            title: string;
            op: 'created' | 'updated' | 'skipped_non_empty';
          }> = [];

          for (const item of sortedItems) {
            let existing: CatalogChapterLite | undefined;
            let resolvedNum =
              item.displayChapterNumber ??
              (scopedByVolume ? prevVolumesChapterCount + workingList.length + 1 : workingList.length + 1);

            if (item.chapterId) {
              existing = byIdMap.get(item.chapterId);
              const foundIdx = workingList.findIndex((c) => c.id === existing!.id);
              resolvedNum =
                foundIdx >= 0
                  ? (scopedByVolume ? prevVolumesChapterCount + foundIdx + 1 : foundIdx + 1)
                  : resolvedNum;
            } else if (item.targetIndex !== undefined) {
              if (item.targetIndex <= workingList.length) {
                existing = workingList[item.targetIndex - 1];
              } else {
                while (workingList.length < item.targetIndex - 1) {
                  const fillerNum = scopedByVolume
                    ? prevVolumesChapterCount + workingList.length + 1
                    : workingList.length + 1;
                  createBlankChapterInTargetVol(formatDefaultChapterTitle(fillerNum), '');
                }
                const defaultNum = item.displayChapterNumber ?? item.targetIndex;
                const chTitle = item.title || formatDefaultChapterTitle(defaultNum);
                const created = createBlankChapterInTargetVol(chTitle, item.outlineText);
                affectedTargets.push({
                  kind: 'chapter_outline',
                  id: created.id,
                  label: created.title,
                });
                results.push({
                  chapterId: created.id,
                  chapterNumber: defaultNum,
                  title: created.title,
                  op: 'created',
                });
                continue;
              }
            } else {
              const nextNum = scopedByVolume
                ? prevVolumesChapterCount + workingList.length + 1
                : workingList.length + 1;
              const chTitle = item.title || formatDefaultChapterTitle(nextNum);
              const created = createBlankChapterInTargetVol(chTitle, item.outlineText);
              affectedTargets.push({
                kind: 'chapter_outline',
                id: created.id,
                label: created.title,
              });
              results.push({
                chapterId: created.id,
                chapterNumber: nextNum,
                title: created.title,
                op: 'created',
              });
              continue;
            }

            if (!existing) continue;
            const latest = db.select().from(chapters).where(eq(chapters.id, existing.id)).get()!;
            const itemMode = item.mode ?? 'fill_empty';
            if (itemMode === 'fill_empty' && latest.outlineText.trim().length > 0) {
              skippedCount += 1;
              results.push({
                chapterId: latest.id,
                chapterNumber: resolvedNum,
                title: latest.title,
                op: 'skipped_non_empty',
              });
              continue;
            }

            const fields: Record<string, FieldDiff> = {};
            if (latest.outlineText.trim().length > 0) {
              hadOverwrite = true;
            }
            const normOutline =
              itemMode === 'append' && latest.outlineText.trim()
                ? appendPlainTextToTiptapDoc(latest.outlineJson, latest.outlineText, item.outlineText)
                : normalizeRichInput(undefined, item.outlineText);

            fields.outlineJson = { before: latest.outlineJson, after: normOutline.docJson };
            fields.outlineText = { before: latest.outlineText, after: normOutline.text };

            const allowTitleUpdate =
              Boolean(item.title) &&
              item.title !== latest.title &&
              (isGenericChapterTitle(latest.title) ||
                itemMode === 'replace' ||
                Boolean(item.overwriteTitle));
            const nextTitle = allowTitleUpdate && item.title ? item.title : latest.title;
            if (nextTitle !== latest.title) {
              if (!isGenericChapterTitle(latest.title)) hadOverwrite = true;
              fields.title = { before: latest.title, after: nextTitle };
            }

            const nextVersion = latest.version + 1;
            db.update(chapters)
              .set({
                title: nextTitle,
                outlineJson: normOutline.docJson,
                outlineText: normOutline.text,
                version: nextVersion,
                updatedAt: now,
              })
              .where(eq(chapters.id, latest.id))
              .run();

            if (nextTitle !== latest.title) {
              syncChapterFts(sqlite, latest.id, workId, nextTitle, latest.contentText);
            }

            const refreshed = db.select().from(chapters).where(eq(chapters.id, latest.id)).get()!;
            byIdMap.set(refreshed.id, refreshed);
            const wlIdx = workingList.findIndex((c) => c.id === refreshed.id);
            if (wlIdx >= 0) workingList[wlIdx] = refreshed;

            undoEntries.push({
              entityType: 'chapter',
              entityId: latest.id,
              op: 'updated',
              label: nextTitle,
              fields,
            });
            updatedCount += 1;
            changedChapterIds.push(latest.id);
            affectedTargets.push({
              kind: 'chapter_outline',
              id: latest.id,
              label: nextTitle,
            });
            results.push({
              chapterId: latest.id,
              chapterNumber: resolvedNum,
              title: nextTitle,
              op: 'updated',
            });
          }

          if (updatedCount > 0 || createdCount > 0) {
            db.update(works).set({ updatedAt: now }).where(eq(works.id, workId)).run();
          }

          const summaryParts: string[] = [];
          if (updatedCount > 0) summaryParts.push(`更新 ${updatedCount} 章章纲`);
          if (createdCount > 0) summaryParts.push(`新建并填入 ${createdCount} 章章纲`);
          if (skippedCount > 0) summaryParts.push(`保留已有章纲 ${skippedCount} 章`);
          const summary = `${rangeHint}：${summaryParts.join('，') || '已完成章纲核对'}`;

          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'batch_upsert_chapter_outlines',
            kind: updatedCount > 0 || createdCount > 0 ? 'write' : 'read',
            status: 'applied',
            summary,
            hadOverwrite,
            affectedTargets,
            undoEntries,
            nowIso: now,
          });
          return { action, results, changedChapterIds, createdCount, updatedCount, skippedCount };
        });

        if (!tx.ok) {
          return emitFailedTool(toolCallId, 'batch_upsert_chapter_outlines', 'write', tx.error);
        }
        recordAndEmitEnd(
          tx.data.action,
          tx.data.changedChapterIds.length > 0 ? ['catalog', 'chapter'] : [],
          tx.data.changedChapterIds,
        );
        return {
          ok: true,
          summary: tx.data.action.summary,
          createdCount: tx.data.createdCount,
          updatedCount: tx.data.updatedCount,
          skippedCount: tx.data.skippedCount,
          hadOverwrite: tx.data.action.hadOverwrite,
          chapters: tx.data.results,
        };
      },
    }),

    // ===== 8. 写入：新建单章（支持指定分卷序号与插入到指定章节后/卷首，可同时填章纲与正文） =====
    create_chapter: tool({
      description:
        '在指定分卷（支持传 volumeId 或 volumeNumber；不传则自动放入最后一卷，无卷自动建第一卷）新建一个章节，可同时填写章纲与正文，也支持插入到卷首或指定章节之后。单次调用只写 1 章完整正文，不并行写多章，实测字数在上下限区间达标后在同一轮内继续写下一章。',
      inputSchema: z.object({
        volumeId: z.string().optional().describe('所属分卷 ID'),
        volumeNumber: z.number().int().min(1).optional().describe('所属分卷序号（从 1 开始，与 volumeId 二选一）'),
        title: z.string().trim().min(1).max(160).describe('章节标题'),
        outlineText: z.string().max(20000).optional().describe('可选：章纲内容'),
        contentText: z.string().max(150000).optional().describe('可选：章节正文内容'),
        status: ChapterStatusSchema.optional().describe('章节状态：not_started | writing | done'),
        insertAtStart: z.boolean().optional().describe('可选：设为 true 时插入到目标分卷最前面（如新建序章）'),
        insertAfterChapterId: z.string().optional().describe('可选：插入到指定章节 ID 之后（自动落在该章所在分卷）'),
        insertAfterChapterNumber: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('可选：插入到全书第 N 章之后（自动落在该章所在分卷）'),
      }),
      execute: async (
        {
          volumeId,
          volumeNumber,
          title,
          outlineText,
          contentText,
          status,
          insertAtStart,
          insertAfterChapterId,
          insertAfterChapterNumber,
        },
        { toolCallId },
      ) => {
        const blocked = contentText?.trim() && chapterBlockReason();
        if (blocked) return emitFailedTool(toolCallId, 'create_chapter', 'write', blocked);
        emitStart(toolCallId, 'create_chapter', `正在新建章节《${title}》…`);
        const now = new Date().toISOString();
        const tx = runSideEffectTx(() => {
          const undoEntries: UndoEntry[] = [];
          const { resolvedVolId, anchorAfterChapterId } = resolveChapterInsertTargetInTx({
            volumeId,
            volumeNumber,
            insertAtStart,
            insertAfterChapterId,
            insertAfterChapterNumber,
            now,
            undoEntries,
          });
          const volChapters = db
            .select({
              id: chapters.id,
              title: chapters.title,
              sortOrder: chapters.sortOrder,
              version: chapters.version,
            })
            .from(chapters)
            .where(and(eq(chapters.workId, workId), eq(chapters.volumeId, resolvedVolId)))
            .orderBy(asc(chapters.sortOrder), asc(chapters.createdAt), asc(chapters.id))
            .all();

          let insertIndex = volChapters.length;
          if (anchorAfterChapterId) {
            const anchorIdx = volChapters.findIndex((c) => c.id === anchorAfterChapterId);
            if (anchorIdx < 0) {
              throw new ToolValidationError('指定的插入参考章节不在目标分卷中，请重新核对目录。');
            }
            insertIndex = anchorIdx + 1;
          } else if (insertAtStart) {
            insertIndex = 0;
          }
          const needReindex = insertIndex < volChapters.length;

          const outline = normalizeRichInput(undefined, outlineText ?? '');
          const content = normalizeRichInput(undefined, contentText ?? '');
          const wordCount = countNovelWords(content.text);
          const chStatus = status ?? (wordCount > 0 ? 'writing' : 'not_started');

          const id = generateId();
          const initialSortOrder = needReindex
            ? insertIndex + 1
            : (volChapters.reduce((m, c) => Math.max(m, c.sortOrder), 0) || 0) + 1;

          db.insert(chapters)
            .values({
              id,
              workId,
              volumeId: resolvedVolId,
              sortOrder: initialSortOrder,
              title,
              outlineJson: outline.docJson,
              outlineText: outline.text,
              contentJson: content.docJson,
              contentText: content.text,
              wordCount,
              status: chStatus,
              version: 1,
              contentVersion: 1,
              createdAt: now,
              updatedAt: now,
            })
            .run();

          const createdUndoEntry: Extract<UndoEntry, { op: 'created' }> = {
            entityType: 'chapter',
            entityId: id,
            op: 'created',
            label: title,
            createdFields: {
              volumeId: resolvedVolId,
              sortOrder: initialSortOrder,
              title,
              outlineJson: outline.docJson,
              outlineText: outline.text,
              contentJson: content.docJson,
              contentText: content.text,
              status: chStatus,
            },
          };
          undoEntries.push(createdUndoEntry);

          const touchedChapterIds = [id];
          const { invalidatedVolumeMemory } = reindexVolumeChaptersAfterInsertInTx({
            resolvedVolId,
            volChapters,
            insertIndex,
            createdItems: [{ id, title, initialSortOrder, undoEntry: createdUndoEntry }],
            now,
            undoEntries,
            touchedChapterIds,
          });

          syncChapterFts(sqlite, id, workId, title, content.text);
          if (wordCount > 0) {
            recalculateWorkWordCounts(sqlite, workId);
          } else {
            db.update(works).set({ updatedAt: now }).where(eq(works.id, workId)).run();
          }

          let memoryEnqueued = false;
          if (memoryRunner && wordCount >= 50) {
            memoryEnqueued = enqueueChapterInTx(sqlite, workId, id, 1, 1000);
          }

          const posHint = anchorAfterChapterId
            ? '（已插入指定章节后）'
            : insertAtStart
              ? '（已插入卷首）'
              : '';
          const summary =
            wordCount > 0
              ? `新建章节《${title}》${posHint}并写入正文（${formatWordCount(wordCount)}）`
              : outline.text.trim()
                ? `新建章节《${title}》${posHint}并写入章纲`
                : `新建章节《${title}》${posHint}`;

          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'create_chapter',
            kind: 'write',
            status: 'applied',
            summary,
            hadOverwrite: false,
            affectedTargets: [
              {
                kind: wordCount > 0 ? 'chapter_content' : 'chapter_outline',
                id,
                label: title,
              },
            ],
            undoEntries,
            nowIso: now,
          });
          return {
            id,
            volumeId: resolvedVolId,
            wordCount,
            memoryEnqueued,
            invalidatedVolumeMemory,
            touchedChapterIds,
            action,
          };
        });

        if (!tx.ok) return emitFailedTool(toolCallId, 'create_chapter', 'write', tx.error);
        if (tx.data.memoryEnqueued && memoryRunner) memoryRunner.notifyEnqueued();
        const scopes: AgentWorkChangeScope[] = tx.data.invalidatedVolumeMemory
          ? ['catalog', 'chapter', 'memories']
          : ['catalog', 'chapter'];
        recordAndEmitEnd(tx.data.action, scopes, tx.data.touchedChapterIds);
        return {
          ok: true,
          chapterId: tx.data.id,
          volumeId: tx.data.volumeId,
          wordCount: tx.data.wordCount,
          ...(tx.data.wordCount > 0 ? verifyChapter(tx.data.id, title, tx.data.wordCount) : {}),
          summary: tx.data.action.summary,
        };
      },
    }),

    // ===== 8b. 写入：批量新建或按指定位置插入多章（支持空白章、带章纲或带正文，单事务原子落库并支持一键撤销） =====
    batch_create_chapters: tool({
      description:
        '在指定分卷（volumeId / volumeNumber）、卷首（insertAtStart）或指定章节之后（insertAfterChapterId / insertAfterChapterNumber）一次性批量新建或插入多个章节（单次最多 35 章）。请批量建空白章或仅填章纲，再用 update_chapter 单次调用写 1 章正文，禁止并行写多章，实测达标后在同一轮内继续写下一章。',
      inputSchema: z.object({
        volumeId: z.string().optional().describe('所属分卷 ID'),
        volumeNumber: z.number().int().min(1).optional().describe('所属分卷序号（从 1 开始，与 volumeId 二选一）'),
        insertAtStart: z.boolean().optional().describe('可选：设为 true 时批量插入到目标分卷最前面'),
        insertAfterChapterId: z
          .string()
          .optional()
          .describe('可选：批量插入到指定章节 ID 之后（自动落在该章所在分卷）'),
        insertAfterChapterNumber: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('可选：批量插入到全书第 N 章之后（自动落在该章所在分卷）'),
        count: z
          .number()
          .int()
          .min(1)
          .max(MAX_BATCH_CREATE_CHAPTERS)
          .optional()
          .describe('批量新建空白章数量（1–35，未提供 chapters 列表时必填）'),
        startNumber: z
          .number()
          .int()
          .min(1)
          .max(MAX_CHAPTER_NUMBER_TARGET)
          .optional()
          .describe('配合 count 使用的起始章号（不传则自动从当前全书总章数 + 1 起编）'),
        titlePrefix: z.string().max(40).optional().describe('配合 count 使用的标题前缀，默认“第”'),
        titleSuffix: z.string().max(40).optional().describe('配合 count 使用的标题后缀，默认“章”'),
        chapters: z
          .array(
            z.object({
              title: z.string().trim().min(1).max(160).describe('章节标题'),
              outlineText: z.string().max(20000).optional().describe('可选：章纲内容'),
              contentText: z.string().max(150000).optional().describe('可选：章节正文内容'),
              status: ChapterStatusSchema.optional().describe('章节状态：not_started | writing | done'),
            }),
          )
          .min(1)
          .max(MAX_BATCH_CREATE_CHAPTERS)
          .optional()
          .describe('可选：显式指定待批量创建的章节列表（最多 35 章，优先于 count）'),
      }),
      execute: async (
        {
          volumeId,
          volumeNumber,
          insertAtStart,
          insertAfterChapterId,
          insertAfterChapterNumber,
          count,
          startNumber,
          titlePrefix,
          titleSuffix,
          chapters: chapterSpecs,
        },
        { toolCallId },
      ) => {
        const plannedCount = chapterSpecs?.length ?? count ?? 0;
        if (plannedCount <= 0) {
          return emitFailedTool(
            toolCallId,
            'batch_create_chapters',
            'write',
            '请提供要批量新建的 chapters 列表或 count 数量（1–35）。',
          );
        }
        if (target?.enforce && chapterSpecs) {
          const bodies = chapterSpecs.filter((item) => countNovelWords(item.contentText) > 0);
          if (bodies.length > 1) {
            return emitFailedTool(toolCallId, 'batch_create_chapters', 'write',
              '为避免多章平摊单步输出上限导致每章字数缩水，禁止通过 batch_create_chapters 一次性写入多章正文。请先批量创建空白章或仅含章纲的章节，再逐章调用 update_chapter 一步写 1 章完整正文。');
          }
          const blocked = bodies.length && chapterBlockReason();
          if (blocked) return emitFailedTool(toolCallId, 'batch_create_chapters', 'write', blocked);
        }
        emitStart(toolCallId, 'batch_create_chapters', `正在批量新建 ${plannedCount} 个章节…`);
        const now = new Date().toISOString();
        const tx = runSideEffectTx(() => {
          const undoEntries: UndoEntry[] = [];
          const {
            resolvedVolId,
            targetVolTitle,
            anchorAfterChapterId,
            anchorTitle,
            totalExistingChapters,
          } = resolveChapterInsertTargetInTx({
            volumeId,
            volumeNumber,
            insertAtStart,
            insertAfterChapterId,
            insertAfterChapterNumber,
            now,
            undoEntries,
          });

          const volChapters = db
            .select({
              id: chapters.id,
              title: chapters.title,
              sortOrder: chapters.sortOrder,
              version: chapters.version,
            })
            .from(chapters)
            .where(and(eq(chapters.workId, workId), eq(chapters.volumeId, resolvedVolId)))
            .orderBy(asc(chapters.sortOrder), asc(chapters.createdAt), asc(chapters.id))
            .all();

          let insertIndex = volChapters.length;
          if (anchorAfterChapterId) {
            const anchorIdx = volChapters.findIndex((c) => c.id === anchorAfterChapterId);
            if (anchorIdx < 0) {
              throw new ToolValidationError('指定的插入参考章节不在目标分卷中，请重新核对目录。');
            }
            insertIndex = anchorIdx + 1;
          } else if (insertAtStart) {
            insertIndex = 0;
          }
          const needReindex = insertIndex < volChapters.length;

          const baseNumber = startNumber ?? totalExistingChapters + 1;
          if (!chapterSpecs?.length && baseNumber + count! - 1 > MAX_CHAPTER_NUMBER_TARGET) {
            throw new ToolValidationError(
              `目标章号范围（${baseNumber}–${baseNumber + count! - 1}）超出系统上限（${MAX_CHAPTER_NUMBER_TARGET}），请调整起始章号或分批新建。`,
            );
          }
          const prefix = titlePrefix ?? '第';
          const suffix = titleSuffix ?? '章';
          const normalizedSpecs: Array<{
            title: string;
            outlineText: string;
            contentText: string;
            status?: 'not_started' | 'writing' | 'done';
          }> =
            chapterSpecs && chapterSpecs.length > 0
              ? chapterSpecs.map((item) => ({
                  title: item.title,
                  outlineText: item.outlineText ?? '',
                  contentText: item.contentText ?? '',
                  status: item.status,
                }))
              : Array.from({ length: count! }, (_, idx) => ({
                  title: `${prefix}${baseNumber + idx}${suffix}`,
                  outlineText: '',
                  contentText: '',
                }));

          const baseAppendSort =
            (volChapters.reduce((m, c) => Math.max(m, c.sortOrder), 0) || 0) + 1;

          const createdList: Array<{
            id: string;
            title: string;
            wordCount: number;
            initialSortOrder: number;
            hasContent: boolean;
            undoEntry: Extract<UndoEntry, { op: 'created' }>;
          }> = [];
          const touchedChapterIds: string[] = [];
          let totalAddedWords = 0;
          let memoryEnqueued = false;

          normalizedSpecs.forEach((spec, idx) => {
            const id = generateId();
            const outline = normalizeRichInput(undefined, spec.outlineText);
            const content = normalizeRichInput(undefined, spec.contentText);
            const wordCount = countNovelWords(content.text);
            const chStatus = spec.status ?? (wordCount > 0 ? 'writing' : 'not_started');
            const initialSortOrder = needReindex ? insertIndex + 1 + idx : baseAppendSort + idx;

            db.insert(chapters)
              .values({
                id,
                workId,
                volumeId: resolvedVolId,
                sortOrder: initialSortOrder,
                title: spec.title,
                outlineJson: outline.docJson,
                outlineText: outline.text,
                contentJson: content.docJson,
                contentText: content.text,
                wordCount,
                status: chStatus,
                version: 1,
                contentVersion: 1,
                createdAt: now,
                updatedAt: now,
              })
              .run();

            const createdUndoEntry: Extract<UndoEntry, { op: 'created' }> = {
              entityType: 'chapter',
              entityId: id,
              op: 'created',
              label: spec.title,
              createdFields: {
                volumeId: resolvedVolId,
                sortOrder: initialSortOrder,
                title: spec.title,
                outlineJson: outline.docJson,
                outlineText: outline.text,
                contentJson: content.docJson,
                contentText: content.text,
                status: chStatus,
              },
            };
            undoEntries.push(createdUndoEntry);

            syncChapterFts(sqlite, id, workId, spec.title, content.text);
            if (memoryRunner && wordCount >= 50) {
              if (enqueueChapterInTx(sqlite, workId, id, 1, 1000)) {
                memoryEnqueued = true;
              }
            }

            totalAddedWords += wordCount;
            createdList.push({
              id,
              title: spec.title,
              wordCount,
              initialSortOrder,
              hasContent: wordCount > 0,
              undoEntry: createdUndoEntry,
            });
            touchedChapterIds.push(id);
          });

          const { invalidatedVolumeMemory } = reindexVolumeChaptersAfterInsertInTx({
            resolvedVolId,
            volChapters,
            insertIndex,
            createdItems: createdList,
            now,
            undoEntries,
            touchedChapterIds,
          });

          if (totalAddedWords > 0) {
            recalculateWorkWordCounts(sqlite, workId);
          } else {
            db.update(works).set({ updatedAt: now }).where(eq(works.id, workId)).run();
          }

          const posHint = anchorAfterChapterId
            ? `（已插入《${anchorTitle}》后）`
            : insertAtStart
              ? `（已插入《${targetVolTitle || '目标卷'}》卷首）`
              : targetVolTitle
                ? `（已放入《${targetVolTitle}》）`
                : '';
          const firstTitle = createdList[0]?.title ?? '';
          const lastTitle = createdList[createdList.length - 1]?.title ?? '';
          const titleSpan =
            createdList.length === 1
              ? `《${firstTitle}》`
              : `《${firstTitle}》至《${lastTitle}》`;
          const summary = `批量新建 ${createdList.length} 章${posHint}：${titleSpan}`;

          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'batch_create_chapters',
            kind: 'write',
            status: 'applied',
            summary,
            hadOverwrite: false,
            affectedTargets: createdList.slice(0, 12).map((item) => ({
              kind: item.hasContent ? 'chapter_content' : 'chapter_outline',
              id: item.id,
              label: item.title,
            })),
            undoEntries,
            nowIso: now,
          });

          return {
            volumeId: resolvedVolId,
            volumeTitle: targetVolTitle,
            createdChapters: createdList.map((c) => ({
              chapterId: c.id,
              title: c.title,
              wordCount: c.wordCount,
            })),
            memoryEnqueued,
            invalidatedVolumeMemory,
            touchedChapterIds,
            action,
          };
        });

        if (!tx.ok) return emitFailedTool(toolCallId, 'batch_create_chapters', 'write', tx.error);
        if (tx.data.memoryEnqueued && memoryRunner) memoryRunner.notifyEnqueued();
        const scopes: AgentWorkChangeScope[] = tx.data.invalidatedVolumeMemory
          ? ['catalog', 'chapter', 'memories']
          : ['catalog', 'chapter'];
        recordAndEmitEnd(tx.data.action, scopes, tx.data.touchedChapterIds);
        const written = tx.data.createdChapters.find((item) => item.wordCount > 0);
        return {
          ok: true,
          ...(written ? verifyChapter(written.chapterId, written.title, written.wordCount) : {}),
          volumeId: tx.data.volumeId,
          volumeTitle: tx.data.volumeTitle,
          createdCount: tx.data.createdChapters.length,
          chapters: tx.data.createdChapters,
          summary: tx.data.action.summary,
        };
      },
    }),

    // ===== 9. 写入：更新已有章节（富文本无损追加/唯一局部替换 + 跨卷移动 + 字段级快照 + 历史版本备份） =====
    update_chapter: tool({
      description:
        '更新已有章节的标题、章纲、正文、状态或所属分卷。正文支持 replace（全文写入/覆盖）、append（保留原富文本格式末尾续写）与 replace_segment（保留原富文本格式精准唯一替换 targetSegment）。改动已有非空正文前会自动存历史版本快照，并支持一键撤销。单次调用只写 1 章完整正文，禁止并行写多章；字数不足立即 append 补足，字数超标立即精简压缩，实测达标后在同一轮内继续写下一章。',
      inputSchema: z.object({
        chapterId: z.string().optional().describe('章节 ID'),
        chapterNumber: z.number().int().min(1).optional().describe('全书第 N 章（从 1 开始）'),
        title: z.string().trim().min(1).max(160).optional().describe('新章节标题'),
        outlineText: z.string().max(20000).optional().describe('章纲文本'),
        outlineMode: z.enum(['replace', 'append']).optional().describe('章纲写入方式，默认 replace'),
        contentText: z.string().max(150000).optional().describe('正文文本（replace_segment 模式下为替换后的新段落）'),
        contentMode: z
          .enum(['replace', 'append', 'replace_segment'])
          .optional()
          .describe('正文写入方式：replace 全文替换、append 末尾续写、replace_segment 精准替换 targetSegment，默认 replace'),
        targetSegment: z
          .string()
          .max(40000)
          .optional()
          .describe('当 contentMode 为 replace_segment 时必填：原文中需要被替换的精确唯一片段'),
        status: ChapterStatusSchema.optional().describe('章节状态'),
        targetVolumeId: z.string().optional().describe('可选：将该章移动到指定分卷 ID'),
        targetVolumeNumber: z.number().int().min(1).optional().describe('可选：将该章移动到第 N 卷（从 1 开始）'),
      }),
      execute: async (
        {
          chapterId,
          chapterNumber,
          title,
          outlineText,
          outlineMode = 'replace',
          contentText,
          contentMode = 'replace',
          targetSegment,
          status,
          targetVolumeId,
          targetVolumeNumber,
        },
        { toolCallId },
      ) => {
        emitStart(toolCallId, 'update_chapter');
        if (
          title === undefined &&
          outlineText === undefined &&
          contentText === undefined &&
          status === undefined &&
          targetVolumeId === undefined &&
          targetVolumeNumber === undefined
        ) {
          return emitFailedTool(
            toolCallId,
            'update_chapter',
            'write',
            '请至少提供一个需要更新的字段（标题、章纲、正文、状态或目标分卷）。',
          );
        }
        const now = new Date().toISOString();
        const tx = runSideEffectTx(() => {
          const found = resolveChapterRef(chapterId, chapterNumber);
          if (!found) {
            throw new ToolValidationError('未找到指定章节，请先调用 get_work_overview 确认。');
          }

          const existing = db.select().from(chapters).where(eq(chapters.id, found.id)).get()!;
          const writingBody = Boolean(contentText?.trim()) && contentMode !== 'replace_segment';
          if (writingBody) {
            const blocked = chapterBlockReason(found.id);
            if (blocked) throw new ToolValidationError(blocked);
          }
          // 首次向空白章写正文（无论 replace 还是 append）、全文覆盖重写、或正在补足的短章，一律核验最终字数；
          // 已有非空正文上的常规小幅 append 与 replace_segment 保持豁免。
          const checkWords =
            writingBody &&
            (contentMode === 'replace' ||
              existing.wordCount === 0 ||
              underlengthChapter?.id === found.id);
          const fields: Record<string, FieldDiff> = {};
          let hadOverwrite = false;

          let nextVolumeId = existing.volumeId;
          let nextSortOrder = existing.sortOrder;
          let movedVolumeTitle: string | null = null;
          if (targetVolumeId !== undefined || targetVolumeNumber !== undefined) {
            const destVol = resolveVolumeRefInTx(targetVolumeId, targetVolumeNumber);
            if (!destVol) {
              throw new ToolValidationError('目标分卷不存在或不属于当前作品，请先核对分卷列表。');
            }
            if (destVol.id !== existing.volumeId) {
              const maxRow = sqlite
                .prepare<[string], { maxOrder: number }>(
                  `SELECT COALESCE(MAX(sort_order), 0) AS maxOrder FROM chapters WHERE volume_id = ?`,
                )
                .get(destVol.id);
              nextVolumeId = destVol.id;
              nextSortOrder = (maxRow?.maxOrder ?? 0) + 1;
              movedVolumeTitle = destVol.title;
              fields.volumeId = { before: existing.volumeId, after: nextVolumeId };
              fields.sortOrder = { before: existing.sortOrder, after: nextSortOrder };
            }
          }
          const volumeChanged = nextVolumeId !== existing.volumeId;

          const nextTitle = title ?? existing.title;
          if (title !== undefined && title !== existing.title) {
            if (!isGenericChapterTitle(existing.title)) hadOverwrite = true;
            fields.title = { before: existing.title, after: title };
          }

          let nextOutlineJson = existing.outlineJson;
          let nextOutlineText = existing.outlineText;
          if (outlineText !== undefined) {
            if (existing.outlineText.trim().length > 0) hadOverwrite = true;
            const norm =
              outlineMode === 'append' && existing.outlineText.trim()
                ? appendPlainTextToTiptapDoc(existing.outlineJson, existing.outlineText, outlineText)
                : normalizeRichInput(undefined, outlineText);
            nextOutlineJson = norm.docJson;
            nextOutlineText = norm.text;
            fields.outlineJson = { before: existing.outlineJson, after: nextOutlineJson };
            fields.outlineText = { before: existing.outlineText, after: nextOutlineText };
          }

          let nextContentJson = existing.contentJson;
          let nextContentText = existing.contentText;
          let nextWordCount = existing.wordCount;
          let contentChanged = false;

          if (contentText !== undefined) {
            let norm: { docJson: string; text: string };
            if (contentMode === 'append') {
              norm = appendPlainTextToTiptapDoc(
                existing.contentJson,
                existing.contentText,
                contentText,
              );
            } else if (contentMode === 'replace_segment') {
              try {
                norm = replaceSegmentInTiptapDoc(
                  existing.contentJson,
                  existing.contentText,
                  targetSegment ?? '',
                  contentText,
                );
              } catch (err) {
                throw new ToolValidationError(
                  err instanceof Error ? err.message : '局部替换失败，请核对原文后重试',
                );
              }
            } else {
              norm = normalizeRichInput(undefined, contentText);
            }
            nextContentJson = norm.docJson;
            nextContentText = norm.text;
            nextWordCount = countNovelWords(nextContentText);
            contentChanged =
              nextContentText !== existing.contentText || nextContentJson !== existing.contentJson;
            if (existing.contentText.trim().length > 0 && contentChanged) {
              hadOverwrite = true;
            }
            fields.contentJson = { before: existing.contentJson, after: nextContentJson };
            fields.contentText = { before: existing.contentText, after: nextContentText };
          }

          const nextStatus =
            status ??
            (nextWordCount > 0 && existing.status === 'not_started' ? 'writing' : existing.status);
          if (nextStatus !== existing.status) {
            fields.status = { before: existing.status, after: nextStatus };
          }

          const nextVersion = existing.version + 1;
          const nextContentVersion = contentChanged
            ? existing.contentVersion + 1
            : existing.contentVersion;

          // 修改非空正文前自动写入章节历史版本快照
          if (contentChanged && existing.contentText.trim().length > 0) {
            saveChapterRevisionInTx(db, sqlite, existing, '小豹自动修改前快照', now);
          }

          db.update(chapters)
            .set({
              volumeId: nextVolumeId,
              sortOrder: nextSortOrder,
              title: nextTitle,
              outlineJson: nextOutlineJson,
              outlineText: nextOutlineText,
              contentJson: nextContentJson,
              contentText: nextContentText,
              wordCount: nextWordCount,
              status: nextStatus,
              version: nextVersion,
              contentVersion: nextContentVersion,
              updatedAt: now,
            })
            .where(eq(chapters.id, existing.id))
            .run();

          if (contentChanged || volumeChanged) {
            sqlite
              .prepare(`DELETE FROM volume_memories WHERE work_id = ? AND volume_id = ? AND is_locked = 0`)
              .run(workId, existing.volumeId);
            if (volumeChanged) {
              sqlite
                .prepare(`DELETE FROM volume_memories WHERE work_id = ? AND volume_id = ? AND is_locked = 0`)
                .run(workId, nextVolumeId);
            }
          }

          if (nextTitle !== existing.title || contentChanged) {
            syncChapterFts(sqlite, existing.id, workId, nextTitle, nextContentText);
          }
          if (nextWordCount !== existing.wordCount || volumeChanged) {
            recalculateWorkWordCounts(sqlite, workId);
          } else {
            db.update(works).set({ updatedAt: now }).where(eq(works.id, workId)).run();
          }

          let memoryEnqueued = false;
          if (memoryRunner && contentChanged && nextWordCount >= 50) {
            memoryEnqueued = enqueueChapterInTx(sqlite, workId, existing.id, nextContentVersion, 1000);
          }

          const ops: string[] = [];
          if (title !== undefined && title !== existing.title) ops.push('重命名');
          if (movedVolumeTitle) ops.push(`移入分卷「${movedVolumeTitle}」`);
          if (outlineText !== undefined) ops.push('更新章纲');
          if (contentText !== undefined) {
            ops.push(
              contentMode === 'append'
                ? `续写正文（现 ${formatWordCount(nextWordCount)}）`
                : contentMode === 'replace_segment'
                  ? `改写局部段落（现 ${formatWordCount(nextWordCount)}）`
                  : `写入正文（${formatWordCount(nextWordCount)}）`,
            );
          }
          if (status !== undefined && status !== existing.status) ops.push('更新状态');
          const summary = `《${nextTitle}》：${ops.join('、') || '已更新'}`;

          const targetKind: AgentAffectedTargetDTO['kind'] =
            contentText !== undefined ? 'chapter_content' : 'chapter_outline';
          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'update_chapter',
            kind: 'write',
            status: 'applied',
            summary,
            hadOverwrite,
            affectedTargets: [{ kind: targetKind, id: existing.id, label: nextTitle }],
            undoEntries: [
              {
                entityType: 'chapter',
                entityId: existing.id,
                op: 'updated',
                label: nextTitle,
                fields,
              },
            ],
            nowIso: now,
          });
          return {
            id: existing.id,
            title: nextTitle,
            volumeId: nextVolumeId,
            wordCount: nextWordCount,
            checkWords,
            memoryEnqueued,
            action,
          };
        });

        if (!tx.ok) return emitFailedTool(toolCallId, 'update_chapter', 'write', tx.error);
        // 仅改标题或无关章的局部段落不触发字数检查，但正在修正中的未达标章（过短/超标）做任何正文改动（含 replace_segment 精简）都实时回传最新字数核验结果。
        const isTrackedUnmetBodyEdit =
          underlengthChapter?.id === tx.data.id &&
          (Boolean(contentText?.trim()) || Boolean(targetSegment));
        const wordResult = tx.data.checkWords || underlengthChapter?.id === tx.data.id
          ? verifyChapter(tx.data.id, tx.data.title, tx.data.wordCount)
          : undefined;
        if (tx.data.memoryEnqueued && memoryRunner) memoryRunner.notifyEnqueued();
        recordAndEmitEnd(tx.data.action, ['catalog', 'chapter'], [tx.data.id]);
        return {
          ok: true,
          chapterId: tx.data.id,
          volumeId: tx.data.volumeId,
          title: tx.data.title,
          wordCount: tx.data.wordCount,
          ...(tx.data.checkWords || isTrackedUnmetBodyEdit ? wordResult : {}),
          hadOverwrite: tx.data.action.hadOverwrite,
          summary: tx.data.action.summary,
        };
      },
    }),

    // ===== 9.5 写入：整理目录结构（跨卷移动章节、重排卷内章节顺序、重排分卷顺序） =====
    reorder_catalog: tool({
      description:
        '整理本书目录顺序：支持批量跨卷移动章节（可指定目标卷内位置）、重排指定分卷内的章节顺序，或重排全书分卷顺序。所有变动均支持一键撤销恢复原顺序。',
      inputSchema: z.object({
        moveChapters: z
          .array(
            z.object({
              chapterId: z.string().optional().describe('要移动的章节 ID'),
              chapterNumber: z.number().int().min(1).optional().describe('要移动的全书第 N 章（与 chapterId 二选一）'),
              targetVolumeId: z.string().optional().describe('目标分卷 ID'),
              targetVolumeNumber: z.number().int().min(1).optional().describe('目标分卷序号（从 1 开始）'),
              position: z
                .number()
                .int()
                .min(1)
                .optional()
                .describe('可选：插入到目标卷内的第几个位置（从 1 开始）；不传则放到目标卷末尾'),
            }),
          )
          .max(40)
          .optional()
          .describe('批量移动章节到指定分卷或指定位置'),
        reorderVolumeChapters: z
          .object({
            volumeId: z.string().optional().describe('目标分卷 ID'),
            volumeNumber: z.number().int().min(1).optional().describe('目标分卷序号（从 1 开始）'),
            orderedChapterIds: z
              .array(z.string().min(1))
              .min(1)
              .max(300)
              .describe('排好序的章节 ID 列表（同卷未列出的章节将顺延在后）'),
          })
          .optional()
          .describe('重排某个分卷内的章节顺序'),
        reorderVolumes: z
          .array(z.string().min(1))
          .min(1)
          .max(100)
          .optional()
          .describe('重排全书分卷顺序的分卷 ID 列表（未列出的分卷顺延在后）'),
      }),
      execute: async ({ moveChapters, reorderVolumeChapters, reorderVolumes }, { toolCallId }) => {
        emitStart(toolCallId, 'reorder_catalog');
        if (
          (!moveChapters || moveChapters.length === 0) &&
          !reorderVolumeChapters &&
          (!reorderVolumes || reorderVolumes.length === 0)
        ) {
          return emitFailedTool(
            toolCallId,
            'reorder_catalog',
            'write',
            '请至少提供 moveChapters、reorderVolumeChapters 或 reorderVolumes 之一。',
          );
        }

        const now = new Date().toISOString();
        const tx = runSideEffectTx(() => {
          const initialCatalog = loadOrderedWorkCatalogSummary(db, workId);
          const volMap = new Map(initialCatalog.volRows.map((v) => [v.id, v]));
          const chMap = new Map(initialCatalog.orderedChapters.map((c) => [c.id, c]));

          // 记录每个实体的初始状态（便于单步多操作后按最终状态生成精确单条 FieldDiff）
          const origVolOrder = new Map(initialCatalog.volRows.map((v) => [v.id, v.sortOrder]));
          const origChState = new Map(
            initialCatalog.orderedChapters.map((c) => [
              c.id,
              { volumeId: c.volumeId, sortOrder: c.sortOrder, title: c.title, version: c.version },
            ]),
          );

          const volOrderList = initialCatalog.volRows.map((v) => v.id);
          const volChapterLists = new Map<string, string[]>();
          for (const v of initialCatalog.volRows) {
            volChapterLists.set(
              v.id,
              (initialCatalog.chaptersByVol.get(v.id) ?? []).map((c) => c.id),
            );
          }

          // 1. 校验并应用分卷重排
          if (reorderVolumes && reorderVolumes.length > 0) {
            const seen = new Set<string>();
            const nextVolIds: string[] = [];
            for (const vid of reorderVolumes) {
              if (!volMap.has(vid)) {
                throw new ToolValidationError(`分卷 ID「${vid}」不存在或不属于当前作品。`);
              }
              if (!seen.has(vid)) {
                seen.add(vid);
                nextVolIds.push(vid);
              }
            }
            for (const vid of volOrderList) {
              if (!seen.has(vid)) nextVolIds.push(vid);
            }
            volOrderList.splice(0, volOrderList.length, ...nextVolIds);
          }

          // 2. 校验并应用章节跨卷/同卷移动
          let movedCount = 0;
          if (moveChapters && moveChapters.length > 0) {
            for (const move of moveChapters) {
              const srcRef = move.chapterId
                ? chMap.get(move.chapterId)
                : move.chapterNumber !== undefined
                  ? initialCatalog.orderedChapters[move.chapterNumber - 1]
                  : undefined;
              if (!srcRef) {
                throw new ToolValidationError('moveChapters 中存在无效的章节引用，请先核对目录。');
              }
              const destVol =
                move.targetVolumeId !== undefined
                  ? volMap.get(move.targetVolumeId)
                  : move.targetVolumeNumber !== undefined
                    ? volMap.get(volOrderList[move.targetVolumeNumber - 1] ?? '')
                    : volMap.get(srcRef.volumeId);
              if (!destVol) {
                throw new ToolValidationError('moveChapters 中指定的目标分卷不存在。');
              }

              // 从当前所在卷移除
              for (const list of volChapterLists.values()) {
                const idx = list.indexOf(srcRef.id);
                if (idx >= 0) {
                  list.splice(idx, 1);
                  break;
                }
              }
              const destList = volChapterLists.get(destVol.id) ?? [];
              const insertAt =
                move.position !== undefined
                  ? Math.max(0, Math.min(move.position - 1, destList.length))
                  : destList.length;
              destList.splice(insertAt, 0, srcRef.id);
              volChapterLists.set(destVol.id, destList);
              movedCount += 1;
            }
          }

          // 3. 校验并应用指定卷内章节重排
          if (reorderVolumeChapters) {
            const targetVol =
              reorderVolumeChapters.volumeId !== undefined
                ? volMap.get(reorderVolumeChapters.volumeId)
                : reorderVolumeChapters.volumeNumber !== undefined
                  ? volMap.get(volOrderList[reorderVolumeChapters.volumeNumber - 1] ?? '')
                  : volMap.get(volOrderList[0] ?? '');
            if (!targetVol) {
              throw new ToolValidationError('reorderVolumeChapters 指定的分卷不存在。');
            }
            const curList = volChapterLists.get(targetVol.id) ?? [];
            const curSet = new Set(curList);
            const seen = new Set<string>();
            const nextList: string[] = [];
            for (const cid of reorderVolumeChapters.orderedChapterIds) {
              if (!curSet.has(cid)) {
                throw new ToolValidationError(
                  `章节 ID「${cid}」不在目标分卷「${targetVol.title}」中（如需跨卷请使用 moveChapters）。`,
                );
              }
              if (!seen.has(cid)) {
                seen.add(cid);
                nextList.push(cid);
              }
            }
            for (const cid of curList) {
              if (!seen.has(cid)) nextList.push(cid);
            }
            volChapterLists.set(targetVol.id, nextList);
          }

          // 4. 统一落库真正发生变化的 sortOrder / volumeId 并记录字段级撤销
          const undoEntries: UndoEntry[] = [];
          const changedChapterIds: string[] = [];
          const affectedTargets: AgentAffectedTargetDTO[] = [];
          const invalidatedVolumeIds = new Set<string>();
          let anyVolumeMoved = false;
          let changedVolCount = 0;

          volOrderList.forEach((vid, idx) => {
            const targetSort = idx + 1;
            const prevSort = origVolOrder.get(vid)!;
            if (prevSort !== targetSort) {
              const volObj = volMap.get(vid)!;
              db.update(volumes)
                .set({ sortOrder: targetSort, updatedAt: nextMonotonicIso(volObj.updatedAt) })
                .where(eq(volumes.id, vid))
                .run();
              const vTitle = volObj.title;
              undoEntries.push({
                entityType: 'volume',
                entityId: vid,
                op: 'updated',
                label: vTitle,
                fields: { sortOrder: { before: prevSort, after: targetSort } },
              });
              affectedTargets.push({ kind: 'volume_outline', id: vid, label: vTitle });
              changedVolCount += 1;
            }
          });

          for (const [vid, chIds] of volChapterLists.entries()) {
            chIds.forEach((cid, idx) => {
              const targetSort = idx + 1;
              const orig = origChState.get(cid)!;
              const fields: Record<string, FieldDiff> = {};
              const setValues: Partial<typeof chapters.$inferInsert> = {};
              if (orig.volumeId !== vid) {
                // 跨卷移动时始终成对记录 (volumeId, sortOrder) 基线，确保撤销时整组校验不拆开
                fields.volumeId = { before: orig.volumeId, after: vid };
                fields.sortOrder = { before: orig.sortOrder, after: targetSort };
                setValues.volumeId = vid;
                setValues.sortOrder = targetSort;
                invalidatedVolumeIds.add(orig.volumeId);
                invalidatedVolumeIds.add(vid);
                anyVolumeMoved = true;
              } else if (orig.sortOrder !== targetSort) {
                fields.sortOrder = { before: orig.sortOrder, after: targetSort };
                setValues.sortOrder = targetSort;
                // 同卷章序变化同样使该卷未锁定的自动卷摘要失效
                invalidatedVolumeIds.add(vid);
              }
              if (Object.keys(fields).length > 0) {
                db.update(chapters)
                  .set({
                    ...setValues,
                    version: orig.version + 1,
                    updatedAt: now,
                  })
                  .where(eq(chapters.id, cid))
                  .run();
                undoEntries.push({
                  entityType: 'chapter',
                  entityId: cid,
                  op: 'updated',
                  label: orig.title,
                  fields,
                });
                changedChapterIds.push(cid);
                if (affectedTargets.length < 12) {
                  affectedTargets.push({ kind: 'chapter_outline', id: cid, label: orig.title });
                }
              }
            });
          }

          if (undoEntries.length === 0) {
            throw new ToolValidationError('目录顺序与当前一致，未产生变动。');
          }

          for (const vid of invalidatedVolumeIds) {
            sqlite
              .prepare(`DELETE FROM volume_memories WHERE work_id = ? AND volume_id = ? AND is_locked = 0`)
              .run(workId, vid);
          }
          if (anyVolumeMoved) {
            recalculateWorkWordCounts(sqlite, workId);
          } else {
            db.update(works).set({ updatedAt: now }).where(eq(works.id, workId)).run();
          }

          const parts: string[] = [];
          if (changedVolCount > 0) parts.push(`重排 ${changedVolCount} 个分卷顺序`);
          if (movedCount > 0) parts.push(`移动 ${movedCount} 章`);
          if (changedChapterIds.length > 0 && movedCount === 0) {
            parts.push(`重排 ${changedChapterIds.length} 章顺序`);
          }
          const summary = `整理目录：${parts.join('，')}`;

          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'reorder_catalog',
            kind: 'write',
            status: 'applied',
            summary,
            hadOverwrite: true,
            affectedTargets,
            undoEntries,
            nowIso: now,
          });
          return { action, changedChapterIds, invalidatedMemory: invalidatedVolumeIds.size > 0 };
        });

        if (!tx.ok) return emitFailedTool(toolCallId, 'reorder_catalog', 'write', tx.error);
        const reorderScopes: AgentWorkChangeScope[] =
          tx.data.changedChapterIds.length > 0 ? ['catalog', 'chapter'] : ['catalog'];
        if (tx.data.invalidatedMemory) reorderScopes.push('memories');
        recordAndEmitEnd(tx.data.action, reorderScopes, tx.data.changedChapterIds);
        return {
          ok: true,
          summary: tx.data.action.summary,
          changedChapterCount: tx.data.changedChapterIds.length,
        };
      },
    }),

    // ===== 10. 写入：新建或更新人物卡（支持 ID、主名或唯一别名防重匹配） =====
    upsert_character: tool({
      description: '新建人物卡，或更新已有的人物档案、别名、角色定位和当前状态（支持按 characterId、name 或已有别名自动匹配防重）。',
      inputSchema: z.object({
        characterId: z.string().optional().describe('可选：已有的人物卡 ID'),
        name: z.string().trim().min(1).max(80).describe('人物姓名'),
        aliases: z.array(z.string().trim().min(1).max(40)).max(12).optional().describe('人物别名/外号'),
        roleType: z.string().trim().min(1).max(40).optional().describe('角色定位，如主角、反派、关键配角'),
        profileText: z.string().max(16000).optional().describe('人物背景、性格、能力与动机档案'),
        profileMode: z.enum(['replace', 'append']).optional().describe('档案写入方式，默认 append（已有档案时追加合并）'),
        currentStateText: z.string().max(4000).optional().describe('人物当前所处状态（伤势、境界、阵营、最新经历）'),
        stateMode: z.enum(['replace', 'append']).optional().describe('当前状态写入方式，默认 replace'),
      }),
      execute: async (
        {
          characterId,
          name,
          aliases,
          roleType,
          profileText,
          profileMode = 'append',
          currentStateText,
          stateMode = 'replace',
        },
        { toolCallId },
      ) => {
        emitStart(toolCallId, 'upsert_character', `正在整理人物「${name}」…`);
        const now = new Date().toISOString();
        const tx = runSideEffectTx(() => {
          const found = findCharacterByRefInTx(characterId, name);
          const existing = found?.row;
          if (characterId && !existing) {
            throw new ToolValidationError(`未找到人物卡 ID「${characterId}」，请先调用 get_work_overview 核对或直接省略 ID 按准确姓名匹配。`);
          }

          if (!existing) {
            const id = generateId();
            const norm = normalizeRichInput(undefined, profileText ?? '');
            const aliasesJson = JSON.stringify(aliases ?? []);
            const finalRole = roleType ?? '主要角色';
            const finalState = currentStateText ?? '';
            db.insert(characters)
              .values({
                id,
                workId,
                name,
                aliasesJson,
                roleType: finalRole,
                profileJson: norm.docJson,
                profileText: norm.text,
                currentStateText: finalState,
                sortOrder: 0,
                createdAt: now,
                updatedAt: now,
              })
              .run();

            const action = persistActionLogInTx({
              toolCallId,
              toolName: 'upsert_character',
              kind: 'write',
              status: 'applied',
              summary: `新建人物卡「${name}」`,
              hadOverwrite: false,
              affectedTargets: [{ kind: 'character', id, label: name }],
              undoEntries: [
                {
                  entityType: 'character',
                  entityId: id,
                  op: 'created',
                  label: name,
                  createdFields: {
                    name,
                    aliasesJson,
                    roleType: finalRole,
                    profileJson: norm.docJson,
                    profileText: norm.text,
                    currentStateText: finalState,
                  },
                },
              ],
              nowIso: now,
            });
            return { id, op: 'created' as const, action };
          }

          const fields: Record<string, FieldDiff> = {};
          const setValues: Partial<typeof characters.$inferInsert> = {
            updatedAt: nextMonotonicIso(existing.updatedAt),
          };
          let hadOverwrite = false;

          // 仅当通过精确 characterId 命中时允许改名；按姓名/别名回退命中时保留原主名，避免把主名误改为外号
          const nextName = found?.matchedById ? name : existing.name;
          if (nextName !== existing.name) {
            setValues.name = nextName;
            fields.name = { before: existing.name, after: nextName };
          }
          if (aliases !== undefined) {
            const existingAliases = safeParseStringArray(existing.aliasesJson);
            const nextAliasesJson = JSON.stringify(mergeCharacterAliases(nextName, existingAliases, aliases));
            if (nextAliasesJson !== existing.aliasesJson) {
              setValues.aliasesJson = nextAliasesJson;
              fields.aliasesJson = { before: existing.aliasesJson, after: nextAliasesJson };
            }
          }
          if (roleType !== undefined && roleType !== existing.roleType) {
            setValues.roleType = roleType;
            fields.roleType = { before: existing.roleType, after: roleType };
          }
          if (profileText !== undefined) {
            if (existing.profileText.trim().length > 0 && profileMode === 'replace') {
              hadOverwrite = true;
            }
            const norm =
              profileMode === 'append' && existing.profileText.trim()
                ? appendPlainTextToTiptapDoc(existing.profileJson, existing.profileText, profileText)
                : normalizeRichInput(undefined, profileText);
            setValues.profileJson = norm.docJson;
            setValues.profileText = norm.text;
            fields.profileJson = { before: existing.profileJson, after: norm.docJson };
            fields.profileText = { before: existing.profileText, after: norm.text };
          }
          if (currentStateText !== undefined) {
            if (existing.currentStateText.trim().length > 0 && stateMode === 'replace') {
              hadOverwrite = true;
            }
            const nextState = mergeCharacterCurrentState(
              existing.currentStateText,
              currentStateText,
              stateMode === 'append' ? 'append' : 'overwrite',
            );
            setValues.currentStateText = nextState;
            fields.currentStateText = { before: existing.currentStateText, after: nextState };
          }

          db.update(characters).set(setValues).where(eq(characters.id, existing.id)).run();

          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'upsert_character',
            kind: 'write',
            status: 'applied',
            summary: `更新人物卡「${nextName}」`,
            hadOverwrite,
            affectedTargets: [{ kind: 'character', id: existing.id, label: nextName }],
            undoEntries: [
              {
                entityType: 'character',
                entityId: existing.id,
                op: 'updated',
                label: nextName,
                fields,
              },
            ],
            nowIso: now,
          });
          return { id: existing.id, op: 'updated' as const, action };
        });

        if (!tx.ok) return emitFailedTool(toolCallId, 'upsert_character', 'write', tx.error);
        recordAndEmitEnd(tx.data.action, ['characters'], [], [tx.data.id]);
        return { ok: true, characterId: tx.data.id, op: tx.data.op, summary: tx.data.action.summary };
      },
    }),

    // ===== 11. 写入：新建或更新世界观设定 =====
    upsert_world_setting: tool({
      description: '新建或更新世界观设定词条（优先直接按 title 精确匹配，无需猜测长 ID）。',
      inputSchema: z.object({
        settingId: z.string().optional().describe('可选：已有的设定词条 ID（不确定时直接省略，按 title 自动匹配）'),
        category: z.string().trim().min(1).max(40).optional().describe('设定分类，如境界体系、地理势力、宝物规则'),
        title: z.string().trim().min(1).max(120).describe('设定词条标题'),
        contentText: z.string().max(24000).describe('设定详细内容'),
        mode: z.enum(['replace', 'append']).optional().describe('已有词条时的写入模式，默认 append'),
      }),
      execute: async ({ settingId, category, title, contentText, mode = 'append' }, { toolCallId }) => {
        emitStart(toolCallId, 'upsert_world_setting', `正在保存设定「${title}」…`);
        const now = new Date().toISOString();
        const tx = runSideEffectTx(() => {
          const existing = findWorldSettingByRefInTx(settingId, title);
          if (settingId && !existing) {
            throw new ToolValidationError(`未找到世界观设定 ID「${settingId}」，请先核对或省略 ID 直接按准确标题匹配。`);
          }

          if (!existing) {
            const id = generateId();
            const norm = normalizeRichInput(undefined, contentText);
            const finalCat = category ?? '世界规则';
            db.insert(worldSettings)
              .values({
                id,
                workId,
                category: finalCat,
                title,
                contentJson: norm.docJson,
                contentText: norm.text,
                sortOrder: 0,
                createdAt: now,
                updatedAt: now,
              })
              .run();

            const action = persistActionLogInTx({
              toolCallId,
              toolName: 'upsert_world_setting',
              kind: 'write',
              status: 'applied',
              summary: `新建世界观设定「${title}」`,
              hadOverwrite: false,
              affectedTargets: [{ kind: 'world_setting', id, label: title }],
              undoEntries: [
                {
                  entityType: 'world_setting',
                  entityId: id,
                  op: 'created',
                  label: title,
                  createdFields: {
                    category: finalCat,
                    title,
                    contentJson: norm.docJson,
                    contentText: norm.text,
                  },
                },
              ],
              nowIso: now,
            });
            return { id, op: 'created' as const, action };
          }

          const fields: Record<string, FieldDiff> = {};
          const setValues: Partial<typeof worldSettings.$inferInsert> = {
            updatedAt: nextMonotonicIso(existing.updatedAt),
          };
          if (category !== undefined && category !== existing.category) {
            setValues.category = category;
            fields.category = { before: existing.category, after: category };
          }
          if (title !== existing.title) {
            setValues.title = title;
            fields.title = { before: existing.title, after: title };
          }
          const hadOverwrite = existing.contentText.trim().length > 0 && mode === 'replace';
          const norm =
            mode === 'append' && existing.contentText.trim()
              ? appendPlainTextToTiptapDoc(existing.contentJson, existing.contentText, contentText)
              : normalizeRichInput(undefined, contentText);
          setValues.contentJson = norm.docJson;
          setValues.contentText = norm.text;
          fields.contentJson = { before: existing.contentJson, after: norm.docJson };
          fields.contentText = { before: existing.contentText, after: norm.text };

          db.update(worldSettings).set(setValues).where(eq(worldSettings.id, existing.id)).run();

          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'upsert_world_setting',
            kind: 'write',
            status: 'applied',
            summary: `更新世界观设定「${title}」`,
            hadOverwrite,
            affectedTargets: [{ kind: 'world_setting', id: existing.id, label: title }],
            undoEntries: [
              {
                entityType: 'world_setting',
                entityId: existing.id,
                op: 'updated',
                label: title,
                fields,
              },
            ],
            nowIso: now,
          });
          return { id: existing.id, op: 'updated' as const, action };
        });

        if (!tx.ok) return emitFailedTool(toolCallId, 'upsert_world_setting', 'write', tx.error);
        recordAndEmitEnd(tx.data.action, ['world_settings'], [], [tx.data.id]);
        return { ok: true, settingId: tx.data.id, op: tx.data.op, summary: tx.data.action.summary };
      },
    }),

    // ===== 12. 写入：新建或更新灵感笔记 =====
    upsert_inspiration: tool({
      description: '新建或更新一条灵感笔记（优先直接按 title 精确匹配，无需猜测长 ID）。',
      inputSchema: z.object({
        inspirationId: z.string().optional().describe('可选：已有的灵感笔记 ID（不确定时直接省略，按 title 自动匹配）'),
        title: z.string().trim().min(1).max(120).describe('灵感标题'),
        contentText: z.string().max(24000).describe('灵感内容'),
        mode: z.enum(['replace', 'append']).optional().describe('已有灵感时的写入模式，默认 append'),
      }),
      execute: async ({ inspirationId, title, contentText, mode = 'append' }, { toolCallId }) => {
        emitStart(toolCallId, 'upsert_inspiration', `正在记录灵感「${title}」…`);
        const now = new Date().toISOString();
        const tx = runSideEffectTx(() => {
          const existing = findInspirationByRefInTx(inspirationId, title);
          if (inspirationId && !existing) {
            throw new ToolValidationError(`未找到灵感笔记 ID「${inspirationId}」，请先核对或省略 ID 直接按准确标题匹配。`);
          }

          if (!existing) {
            const id = generateId();
            const norm = normalizeRichInput(undefined, contentText);
            db.insert(inspirations)
              .values({
                id,
                workId,
                title,
                contentJson: norm.docJson,
                contentText: norm.text,
                createdAt: now,
                updatedAt: now,
              })
              .run();

            const action = persistActionLogInTx({
              toolCallId,
              toolName: 'upsert_inspiration',
              kind: 'write',
              status: 'applied',
              summary: `新建灵感笔记「${title}」`,
              hadOverwrite: false,
              affectedTargets: [{ kind: 'inspiration', id, label: title }],
              undoEntries: [
                {
                  entityType: 'inspiration',
                  entityId: id,
                  op: 'created',
                  label: title,
                  createdFields: {
                    title,
                    contentJson: norm.docJson,
                    contentText: norm.text,
                  },
                },
              ],
              nowIso: now,
            });
            return { id, op: 'created' as const, action };
          }

          const fields: Record<string, FieldDiff> = {};
          const setValues: Partial<typeof inspirations.$inferInsert> = {
            updatedAt: nextMonotonicIso(existing.updatedAt),
          };
          if (title !== existing.title) {
            setValues.title = title;
            fields.title = { before: existing.title, after: title };
          }
          const hadOverwrite = existing.contentText.trim().length > 0 && mode === 'replace';
          const norm =
            mode === 'append' && existing.contentText.trim()
              ? appendPlainTextToTiptapDoc(existing.contentJson, existing.contentText, contentText)
              : normalizeRichInput(undefined, contentText);
          setValues.contentJson = norm.docJson;
          setValues.contentText = norm.text;
          fields.contentJson = { before: existing.contentJson, after: norm.docJson };
          fields.contentText = { before: existing.contentText, after: norm.text };

          db.update(inspirations).set(setValues).where(eq(inspirations.id, existing.id)).run();

          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'upsert_inspiration',
            kind: 'write',
            status: 'applied',
            summary: `更新灵感笔记「${title}」`,
            hadOverwrite,
            affectedTargets: [{ kind: 'inspiration', id: existing.id, label: title }],
            undoEntries: [
              {
                entityType: 'inspiration',
                entityId: existing.id,
                op: 'updated',
                label: title,
                fields,
              },
            ],
            nowIso: now,
          });
          return { id: existing.id, op: 'updated' as const, action };
        });

        if (!tx.ok) return emitFailedTool(toolCallId, 'upsert_inspiration', 'write', tx.error);
        recordAndEmitEnd(tx.data.action, ['inspirations'], [], [tx.data.id]);
        return { ok: true, inspirationId: tx.data.id, op: tx.data.op, summary: tx.data.action.summary };
      },
    }),

    // ===== 13. 写入：登记新伏笔或更新伏笔状态 =====
    upsert_foreshadowing: tool({
      description:
        '登记新伏笔，或更新已有伏笔的详情与回收状态（open 未回收 / resolved 已回收），支持关联埋设章节与回收章节。优先直接传准确 title 匹配，无需记忆或猜测长 ID。',
      inputSchema: z.object({
        foreshadowingId: z
          .string()
          .optional()
          .describe('可选：已有的伏笔 ID（仅在原样复制自刚读取列表时填写，否则请直接省略并按准确 title 匹配）'),
        title: z.string().trim().min(1).max(160).describe('伏笔标题'),
        detail: z.string().max(2000).optional().describe('伏笔说明与线索细节'),
        status: z.enum(['open', 'resolved']).optional().describe('状态：open 未回收，resolved 已回收'),
        plantedChapterId: z.string().nullable().optional().describe('埋设章节 ID'),
        plantedChapterNumber: z.number().int().min(1).optional().describe('埋设章节全书序号（从 1 开始）'),
        resolvedChapterId: z.string().nullable().optional().describe('回收章节 ID'),
        resolvedChapterNumber: z.number().int().min(1).optional().describe('回收章节全书序号（从 1 开始）'),
      }),
      execute: async (
        {
          foreshadowingId,
          title,
          detail,
          status,
          plantedChapterId,
          plantedChapterNumber,
          resolvedChapterId,
          resolvedChapterNumber,
        },
        { toolCallId },
      ) => {
        emitStart(toolCallId, 'upsert_foreshadowing', `正在处理伏笔「${title}」…`);
        const now = new Date().toISOString();
        const tx = runSideEffectTx(() => {
          const resolvedPlantedId = resolveForeshadowingChapterInTx(
            '埋设',
            plantedChapterId,
            plantedChapterNumber,
          );
          const resolvedFinishId = resolveForeshadowingChapterInTx(
            '回收',
            resolvedChapterId,
            resolvedChapterNumber,
          );

          const existing = findForeshadowingByRefInTx(foreshadowingId, title);
          if (foreshadowingId && !existing) {
            throw new ToolValidationError(
              `未找到伏笔 ID「${foreshadowingId}」，且未命中同名伏笔「${title}」；请先核对最新伏笔列表，或省略 foreshadowingId 按标题登记。`,
            );
          }

          if (!existing) {
            const id = generateId();
            const nextStatus = status ?? (resolvedFinishId ? 'resolved' : 'open');
            const finalDetail = detail ?? '';
            const finalPlanted = resolvedPlantedId ?? null;
            const finalResolved = resolvedFinishId ?? null;
            db.insert(foreshadowings)
              .values({
                id,
                workId,
                title,
                detail: finalDetail,
                plantedChapterId: finalPlanted,
                resolvedChapterId: finalResolved,
                status: nextStatus,
                sourceType: 'manual',
                createdAt: now,
                updatedAt: now,
              })
              .run();

            const action = persistActionLogInTx({
              toolCallId,
              toolName: 'upsert_foreshadowing',
              kind: 'write',
              status: 'applied',
              summary: `登记新伏笔「${title}」`,
              hadOverwrite: false,
              affectedTargets: [{ kind: 'foreshadowing', id, label: title }],
              undoEntries: [
                {
                  entityType: 'foreshadowing',
                  entityId: id,
                  op: 'created',
                  label: title,
                  createdFields: {
                    title,
                    detail: finalDetail,
                    plantedChapterId: finalPlanted,
                    resolvedChapterId: finalResolved,
                    status: nextStatus,
                  },
                },
              ],
              nowIso: now,
            });
            return { id, op: 'created' as const, action };
          }

          const fields: Record<string, FieldDiff> = {};
          const setValues: Partial<typeof foreshadowings.$inferInsert> = { updatedAt: now };
          if (title !== existing.title) {
            setValues.title = title;
            fields.title = { before: existing.title, after: title };
          }
          if (detail !== undefined && detail !== existing.detail) {
            setValues.detail = detail;
            fields.detail = { before: existing.detail, after: detail };
          }
          // 关联了新的回收章节且未显式指定状态时自动推进为已回收
          const nextStatus = status ?? (resolvedFinishId ? 'resolved' : existing.status);
          if (nextStatus !== existing.status) {
            setValues.status = nextStatus;
            fields.status = { before: existing.status, after: nextStatus };
          }
          if (resolvedPlantedId !== undefined && resolvedPlantedId !== existing.plantedChapterId) {
            setValues.plantedChapterId = resolvedPlantedId;
            fields.plantedChapterId = { before: existing.plantedChapterId, after: resolvedPlantedId };
          }
          if (resolvedFinishId !== undefined && resolvedFinishId !== existing.resolvedChapterId) {
            setValues.resolvedChapterId = resolvedFinishId;
            fields.resolvedChapterId = { before: existing.resolvedChapterId, after: resolvedFinishId };
          }
          // 经小豹显式维护/标记后的伏笔升为受保护手动来源，避免后续后台记忆重提炼时当作废弃 auto 伏笔误删
          if (existing.sourceType !== 'manual') {
            setValues.sourceType = 'manual';
            fields.sourceType = { before: existing.sourceType, after: 'manual' };
          }

          db.update(foreshadowings).set(setValues).where(eq(foreshadowings.id, existing.id)).run();

          const summary =
            nextStatus === 'resolved' && existing.status !== 'resolved'
              ? `将伏笔「${title}」标记为已回收`
              : `更新伏笔「${title}」`;

          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'upsert_foreshadowing',
            kind: 'write',
            status: 'applied',
            summary,
            hadOverwrite: true,
            affectedTargets: [{ kind: 'foreshadowing', id: existing.id, label: title }],
            undoEntries: [
              {
                entityType: 'foreshadowing',
                entityId: existing.id,
                op: 'updated',
                label: title,
                fields,
              },
            ],
            nowIso: now,
          });
          return { id: existing.id, op: 'updated' as const, action };
        });

        if (!tx.ok) return emitFailedTool(toolCallId, 'upsert_foreshadowing', 'write', tx.error);
        recordAndEmitEnd(tx.data.action, ['foreshadowings']);
        return { ok: true, foreshadowingId: tx.data.id, op: tx.data.op, summary: tx.data.action.summary };
      },
    }),

    // ===== 13.5 写入：单步批量整理并录入多个人物卡、世界观设定、灵感笔记与伏笔 =====
    batch_upsert_settings: tool({
      description:
        '一次性批量新建或更新多个人物卡、世界观设定、灵感笔记与伏笔（支持按 ID、名称或人物别名自动匹配防重），单事务原子落库且支持一键全部撤销。适合建书立项、批量整理设定时使用，避免逐条调用浪费步数。',
      inputSchema: z.object({
        characters: z
          .array(
            z.object({
              characterId: z.string().optional(),
              name: z.string().trim().min(1).max(80),
              aliases: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
              roleType: z.string().trim().min(1).max(40).optional(),
              profileText: z.string().max(16000).optional(),
              profileMode: z.enum(['replace', 'append']).optional(),
              currentStateText: z.string().max(4000).optional(),
              stateMode: z.enum(['replace', 'append']).optional(),
            }),
          )
          .max(20)
          .optional()
          .describe('待新建或更新的人物卡列表（最多 20 人）'),
        worldSettings: z
          .array(
            z.object({
              settingId: z.string().optional(),
              category: z.string().trim().min(1).max(40).optional(),
              title: z.string().trim().min(1).max(120),
              contentText: z.string().max(24000),
              mode: z.enum(['replace', 'append']).optional(),
            }),
          )
          .max(20)
          .optional()
          .describe('待新建或更新的世界观设定列表（最多 20 条）'),
        inspirations: z
          .array(
            z.object({
              inspirationId: z.string().optional(),
              title: z.string().trim().min(1).max(120),
              contentText: z.string().max(24000),
              mode: z.enum(['replace', 'append']).optional(),
            }),
          )
          .max(15)
          .optional()
          .describe('待新建或更新的灵感笔记列表（最多 15 条）'),
        foreshadowings: z
          .array(
            z.object({
              foreshadowingId: z.string().optional(),
              title: z.string().trim().min(1).max(160),
              detail: z.string().max(2000).optional(),
              status: z.enum(['open', 'resolved']).optional(),
              plantedChapterId: z.string().nullable().optional(),
              plantedChapterNumber: z.number().int().min(1).optional(),
              resolvedChapterId: z.string().nullable().optional(),
              resolvedChapterNumber: z.number().int().min(1).optional(),
            }),
          )
          .max(20)
          .optional()
          .describe('待登记或更新的伏笔列表（最多 20 条）'),
      }),
      execute: async (
        {
          characters: charItems = [],
          worldSettings: wsItems = [],
          inspirations: inspItems = [],
          foreshadowings: hookItems = [],
        },
        { toolCallId },
      ) => {
        const totalReq = charItems.length + wsItems.length + inspItems.length + hookItems.length;
        emitStart(toolCallId, 'batch_upsert_settings', `正在批量录入 ${totalReq} 项设定与伏笔…`);
        if (totalReq === 0) {
          return emitFailedTool(
            toolCallId,
            'batch_upsert_settings',
            'write',
            '请至少提供人物、世界观设定、灵感或伏笔中的一项。',
          );
        }

        const now = new Date().toISOString();
        const tx = runSideEffectTx(() => {
          const undoEntries: UndoEntry[] = [];
          const affectedTargets: AgentAffectedTargetDTO[] = [];
          const scopes = new Set<AgentWorkChangeScope>();
          const changedEntityIds: string[] = [];
          let hadOverwrite = false;

          let charCount = 0;
          let wsCount = 0;
          let inspCount = 0;
          let hookCount = 0;

          for (const item of charItems) {
            const found = findCharacterByRefInTx(item.characterId, item.name);
            const existing = found?.row;
            if (item.characterId && !existing) {
              throw new ToolValidationError(`人物卡 ID「${item.characterId}」不存在，请先核对或省略 ID 按准确姓名匹配。`);
            }
            if (!existing) {
              const id = generateId();
              const norm = normalizeRichInput(undefined, item.profileText ?? '');
              const aliasesJson = JSON.stringify(item.aliases ?? []);
              const finalRole = item.roleType ?? '主要角色';
              const finalState = item.currentStateText ?? '';
              db.insert(characters)
                .values({
                  id,
                  workId,
                  name: item.name,
                  aliasesJson,
                  roleType: finalRole,
                  profileJson: norm.docJson,
                  profileText: norm.text,
                  currentStateText: finalState,
                  sortOrder: 0,
                  createdAt: now,
                  updatedAt: now,
                })
                .run();
              undoEntries.push({
                entityType: 'character',
                entityId: id,
                op: 'created',
                label: item.name,
                createdFields: {
                  name: item.name,
                  aliasesJson,
                  roleType: finalRole,
                  profileJson: norm.docJson,
                  profileText: norm.text,
                  currentStateText: finalState,
                },
              });
              affectedTargets.push({ kind: 'character', id, label: item.name });
              changedEntityIds.push(id);
            } else {
              const fields: Record<string, FieldDiff> = {};
              const setValues: Partial<typeof characters.$inferInsert> = {
                updatedAt: nextMonotonicIso(existing.updatedAt),
              };
              const nextName = found?.matchedById ? item.name : existing.name;
              if (nextName !== existing.name) {
                setValues.name = nextName;
                fields.name = { before: existing.name, after: nextName };
              }
              if (item.aliases !== undefined) {
                const nextAliasesJson = JSON.stringify(
                  mergeCharacterAliases(nextName, safeParseStringArray(existing.aliasesJson), item.aliases),
                );
                if (nextAliasesJson !== existing.aliasesJson) {
                  setValues.aliasesJson = nextAliasesJson;
                  fields.aliasesJson = { before: existing.aliasesJson, after: nextAliasesJson };
                }
              }
              if (item.roleType !== undefined && item.roleType !== existing.roleType) {
                setValues.roleType = item.roleType;
                fields.roleType = { before: existing.roleType, after: item.roleType };
              }
              if (item.profileText !== undefined) {
                const pMode = item.profileMode ?? 'append';
                if (existing.profileText.trim() && pMode === 'replace') hadOverwrite = true;
                const norm =
                  pMode === 'append' && existing.profileText.trim()
                    ? appendPlainTextToTiptapDoc(existing.profileJson, existing.profileText, item.profileText)
                    : normalizeRichInput(undefined, item.profileText);
                setValues.profileJson = norm.docJson;
                setValues.profileText = norm.text;
                fields.profileJson = { before: existing.profileJson, after: norm.docJson };
                fields.profileText = { before: existing.profileText, after: norm.text };
              }
              if (item.currentStateText !== undefined) {
                const sMode = item.stateMode ?? 'replace';
                if (existing.currentStateText.trim() && sMode === 'replace') hadOverwrite = true;
                const nextState = mergeCharacterCurrentState(
                  existing.currentStateText,
                  item.currentStateText,
                  sMode === 'append' ? 'append' : 'overwrite',
                );
                setValues.currentStateText = nextState;
                fields.currentStateText = { before: existing.currentStateText, after: nextState };
              }
              db.update(characters).set(setValues).where(eq(characters.id, existing.id)).run();
              undoEntries.push({
                entityType: 'character',
                entityId: existing.id,
                op: 'updated',
                label: nextName,
                fields,
              });
              affectedTargets.push({ kind: 'character', id: existing.id, label: nextName });
              changedEntityIds.push(existing.id);
            }
            scopes.add('characters');
            charCount += 1;
          }

          for (const item of wsItems) {
            const existing = findWorldSettingByRefInTx(item.settingId, item.title);
            if (item.settingId && !existing) {
              throw new ToolValidationError(`世界观设定 ID「${item.settingId}」不存在，请先核对或省略 ID 按准确标题匹配。`);
            }
            if (!existing) {
              const id = generateId();
              const norm = normalizeRichInput(undefined, item.contentText);
              const finalCat = item.category ?? '世界规则';
              db.insert(worldSettings)
                .values({
                  id,
                  workId,
                  category: finalCat,
                  title: item.title,
                  contentJson: norm.docJson,
                  contentText: norm.text,
                  sortOrder: 0,
                  createdAt: now,
                  updatedAt: now,
                })
                .run();
              undoEntries.push({
                entityType: 'world_setting',
                entityId: id,
                op: 'created',
                label: item.title,
                createdFields: {
                  category: finalCat,
                  title: item.title,
                  contentJson: norm.docJson,
                  contentText: norm.text,
                },
              });
              affectedTargets.push({ kind: 'world_setting', id, label: item.title });
              changedEntityIds.push(id);
            } else {
              const fields: Record<string, FieldDiff> = {};
              const setValues: Partial<typeof worldSettings.$inferInsert> = {
                updatedAt: nextMonotonicIso(existing.updatedAt),
              };
              if (item.category !== undefined && item.category !== existing.category) {
                setValues.category = item.category;
                fields.category = { before: existing.category, after: item.category };
              }
              if (item.title !== existing.title) {
                setValues.title = item.title;
                fields.title = { before: existing.title, after: item.title };
              }
              const wMode = item.mode ?? 'append';
              if (existing.contentText.trim() && wMode === 'replace') hadOverwrite = true;
              const norm =
                wMode === 'append' && existing.contentText.trim()
                  ? appendPlainTextToTiptapDoc(existing.contentJson, existing.contentText, item.contentText)
                  : normalizeRichInput(undefined, item.contentText);
              setValues.contentJson = norm.docJson;
              setValues.contentText = norm.text;
              fields.contentJson = { before: existing.contentJson, after: norm.docJson };
              fields.contentText = { before: existing.contentText, after: norm.text };
              db.update(worldSettings).set(setValues).where(eq(worldSettings.id, existing.id)).run();
              undoEntries.push({
                entityType: 'world_setting',
                entityId: existing.id,
                op: 'updated',
                label: item.title,
                fields,
              });
              affectedTargets.push({ kind: 'world_setting', id: existing.id, label: item.title });
              changedEntityIds.push(existing.id);
            }
            scopes.add('world_settings');
            wsCount += 1;
          }

          for (const item of inspItems) {
            const existing = findInspirationByRefInTx(item.inspirationId, item.title);
            if (item.inspirationId && !existing) {
              throw new ToolValidationError(`灵感笔记 ID「${item.inspirationId}」不存在，请先核对或省略 ID 按准确标题匹配。`);
            }
            if (!existing) {
              const id = generateId();
              const norm = normalizeRichInput(undefined, item.contentText);
              db.insert(inspirations)
                .values({
                  id,
                  workId,
                  title: item.title,
                  contentJson: norm.docJson,
                  contentText: norm.text,
                  createdAt: now,
                  updatedAt: now,
                })
                .run();
              undoEntries.push({
                entityType: 'inspiration',
                entityId: id,
                op: 'created',
                label: item.title,
                createdFields: {
                  title: item.title,
                  contentJson: norm.docJson,
                  contentText: norm.text,
                },
              });
              affectedTargets.push({ kind: 'inspiration', id, label: item.title });
              changedEntityIds.push(id);
            } else {
              const fields: Record<string, FieldDiff> = {};
              const setValues: Partial<typeof inspirations.$inferInsert> = {
                updatedAt: nextMonotonicIso(existing.updatedAt),
              };
              if (item.title !== existing.title) {
                setValues.title = item.title;
                fields.title = { before: existing.title, after: item.title };
              }
              const iMode = item.mode ?? 'append';
              if (existing.contentText.trim() && iMode === 'replace') hadOverwrite = true;
              const norm =
                iMode === 'append' && existing.contentText.trim()
                  ? appendPlainTextToTiptapDoc(existing.contentJson, existing.contentText, item.contentText)
                  : normalizeRichInput(undefined, item.contentText);
              setValues.contentJson = norm.docJson;
              setValues.contentText = norm.text;
              fields.contentJson = { before: existing.contentJson, after: norm.docJson };
              fields.contentText = { before: existing.contentText, after: norm.text };
              db.update(inspirations).set(setValues).where(eq(inspirations.id, existing.id)).run();
              undoEntries.push({
                entityType: 'inspiration',
                entityId: existing.id,
                op: 'updated',
                label: item.title,
                fields,
              });
              affectedTargets.push({ kind: 'inspiration', id: existing.id, label: item.title });
              changedEntityIds.push(existing.id);
            }
            scopes.add('inspirations');
            inspCount += 1;
          }

          for (const item of hookItems) {
            const resolvedPlantedId = resolveForeshadowingChapterInTx(
              '埋设',
              item.plantedChapterId,
              item.plantedChapterNumber,
            );
            const resolvedFinishId = resolveForeshadowingChapterInTx(
              '回收',
              item.resolvedChapterId,
              item.resolvedChapterNumber,
            );
            const existing = findForeshadowingByRefInTx(item.foreshadowingId, item.title);
            if (item.foreshadowingId && !existing) {
              throw new ToolValidationError(
                `伏笔 ID「${item.foreshadowingId}」不存在，且未命中同名伏笔「${item.title}」；请先核对或省略 ID。`,
              );
            }
            if (!existing) {
              const id = generateId();
              const nextStatus = item.status ?? (resolvedFinishId ? 'resolved' : 'open');
              const finalDetail = item.detail ?? '';
              const finalPlanted = resolvedPlantedId ?? null;
              const finalResolved = resolvedFinishId ?? null;
              db.insert(foreshadowings)
                .values({
                  id,
                  workId,
                  title: item.title,
                  detail: finalDetail,
                  plantedChapterId: finalPlanted,
                  resolvedChapterId: finalResolved,
                  status: nextStatus,
                  sourceType: 'manual',
                  createdAt: now,
                  updatedAt: now,
                })
                .run();
              undoEntries.push({
                entityType: 'foreshadowing',
                entityId: id,
                op: 'created',
                label: item.title,
                createdFields: {
                  title: item.title,
                  detail: finalDetail,
                  plantedChapterId: finalPlanted,
                  resolvedChapterId: finalResolved,
                  status: nextStatus,
                },
              });
              affectedTargets.push({ kind: 'foreshadowing', id, label: item.title });
            } else {
              hadOverwrite = true;
              const fields: Record<string, FieldDiff> = {};
              const setValues: Partial<typeof foreshadowings.$inferInsert> = { updatedAt: now };
              if (item.title !== existing.title) {
                setValues.title = item.title;
                fields.title = { before: existing.title, after: item.title };
              }
              if (item.detail !== undefined && item.detail !== existing.detail) {
                setValues.detail = item.detail;
                fields.detail = { before: existing.detail, after: item.detail };
              }
              const nextStatus = item.status ?? (resolvedFinishId ? 'resolved' : existing.status);
              if (nextStatus !== existing.status) {
                setValues.status = nextStatus;
                fields.status = { before: existing.status, after: nextStatus };
              }
              if (resolvedPlantedId !== undefined && resolvedPlantedId !== existing.plantedChapterId) {
                setValues.plantedChapterId = resolvedPlantedId;
                fields.plantedChapterId = { before: existing.plantedChapterId, after: resolvedPlantedId };
              }
              if (resolvedFinishId !== undefined && resolvedFinishId !== existing.resolvedChapterId) {
                setValues.resolvedChapterId = resolvedFinishId;
                fields.resolvedChapterId = { before: existing.resolvedChapterId, after: resolvedFinishId };
              }
              if (existing.sourceType !== 'manual') {
                setValues.sourceType = 'manual';
                fields.sourceType = { before: existing.sourceType, after: 'manual' };
              }
              db.update(foreshadowings).set(setValues).where(eq(foreshadowings.id, existing.id)).run();
              undoEntries.push({
                entityType: 'foreshadowing',
                entityId: existing.id,
                op: 'updated',
                label: item.title,
                fields,
              });
              affectedTargets.push({ kind: 'foreshadowing', id: existing.id, label: item.title });
            }
            scopes.add('foreshadowings');
            hookCount += 1;
          }

          const parts: string[] = [];
          if (charCount > 0) parts.push(`${charCount} 个人物`);
          if (wsCount > 0) parts.push(`${wsCount} 条世界观`);
          if (inspCount > 0) parts.push(`${inspCount} 条灵感`);
          if (hookCount > 0) parts.push(`${hookCount} 条伏笔`);
          const summary = `批量整理入库：${parts.join('、')}`;

          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'batch_upsert_settings',
            kind: 'write',
            status: 'applied',
            summary,
            hadOverwrite,
            affectedTargets,
            undoEntries,
            nowIso: now,
          });
          return { action, scopes: [...scopes], changedEntityIds, charCount, wsCount, inspCount, hookCount };
        });

        if (!tx.ok) return emitFailedTool(toolCallId, 'batch_upsert_settings', 'write', tx.error);
        recordAndEmitEnd(tx.data.action, tx.data.scopes, [], tx.data.changedEntityIds);
        return {
          ok: true,
          summary: tx.data.action.summary,
          charactersProcessed: tx.data.charCount,
          worldSettingsProcessed: tx.data.wsCount,
          inspirationsProcessed: tx.data.inspCount,
          foreshadowingsProcessed: tx.data.hookCount,
        };
      },
    }),

    // ===== 13.8 写入：管理长篇记忆（更新/锁定章节记忆、卷摘要，或触发重新提炼） =====
    upsert_memory: tool({
      description:
        '更新或锁定指定章节的长篇记忆摘要、关键事实与人物变化，更新或锁定分卷摘要，或将某章重新加入后台记忆提炼队列。修改记忆默认加锁以防被后台自动提炼覆盖，且支持一键撤销。',
      inputSchema: z.object({
        action: z
          .enum(['update_chapter_memory', 'update_volume_memory', 'reextract_chapter'])
          .describe('操作类型：update_chapter_memory 更新章节记忆、update_volume_memory 更新卷摘要、reextract_chapter 重新提炼该章记忆'),
        chapterId: z.string().optional().describe('章节 ID（操作章节记忆时用）'),
        chapterNumber: z.number().int().min(1).optional().describe('全书第 N 章（与 chapterId 二选一）'),
        volumeId: z.string().optional().describe('分卷 ID（操作卷摘要时用）'),
        volumeNumber: z.number().int().min(1).optional().describe('分卷序号（从 1 开始，与 volumeId 二选一）'),
        summaryText: z.string().max(4000).optional().describe('章节记忆摘要或分卷摘要正文'),
        keyFacts: z.array(z.string().trim().min(1).max(200)).max(20).optional().describe('章节关键事实列表'),
        characterChanges: z
          .array(z.object({ name: z.string().trim().min(1).max(60), change: z.string().trim().min(1).max(240) }))
          .max(20)
          .optional()
          .describe('本章人物状态变化列表'),
        newHooks: z.array(z.string().trim().min(1).max(200)).max(15).optional().describe('本章新埋伏笔线索'),
        resolvedHooks: z.array(z.string().trim().min(1).max(200)).max(15).optional().describe('本章回收伏笔线索'),
        isLocked: z.boolean().optional().describe('是否锁定该记忆防止后台自动覆盖（更新时默认 true）'),
        forceUnlock: z.boolean().optional().describe('reextract_chapter 时若原记忆已锁定，传 true 可先解锁再重新提炼'),
      }),
      execute: async (
        {
          action: opAction,
          chapterId,
          chapterNumber,
          volumeId,
          volumeNumber,
          summaryText,
          keyFacts,
          characterChanges,
          newHooks,
          resolvedHooks,
          isLocked,
          forceUnlock = false,
        },
        { toolCallId },
      ) => {
        emitStart(toolCallId, 'upsert_memory');
        const now = new Date().toISOString();

        if (opAction === 'reextract_chapter') {
          const tx = runSideEffectTx(() => {
            const ref = resolveChapterRef(chapterId, chapterNumber);
            if (!ref) throw new ToolValidationError('未找到指定章节，请先核对目录。');
            const ch = db
              .select({
                id: chapters.id,
                title: chapters.title,
                wordCount: chapters.wordCount,
                contentVersion: chapters.contentVersion,
              })
              .from(chapters)
              .where(and(eq(chapters.id, ref.id), eq(chapters.workId, workId)))
              .get();
            if (!ch) throw new ToolValidationError('未找到指定章节。');
            if (ch.wordCount < 50) {
              throw new ToolValidationError(`《${ch.title}》当前正文不足 50 字，无法提炼章节记忆。`);
            }
            const existingMem = db
              .select()
              .from(chapterMemories)
              .where(and(eq(chapterMemories.chapterId, ch.id), eq(chapterMemories.workId, workId)))
              .get();
            const undoEntries: UndoEntry[] = [];
            let forceUnlockedMemInfo: {
              id: string;
              beforeUpdatedAt: string;
              beforeSummaryText: string;
            } | null = null;
            if (existingMem && existingMem.isLocked) {
              if (!forceUnlock) {
                throw new ToolValidationError(
                  `《${ch.title}》的章节记忆已人工锁定；如需重新自动提炼请传入 forceUnlock: true。`,
                );
              }
              const nextMemUpdatedAt = nextMonotonicIso(existingMem.updatedAt);
              db.update(chapterMemories)
                .set({ isLocked: false, updatedAt: nextMemUpdatedAt })
                .where(eq(chapterMemories.id, existingMem.id))
                .run();
              forceUnlockedMemInfo = {
                id: existingMem.id,
                beforeUpdatedAt: nextMemUpdatedAt,
                beforeSummaryText: existingMem.summaryText,
              };
            }
            const enqueueRes = enqueueChapterWithJobIdInTx(sqlite, workId, ch.id, ch.contentVersion, 1200);
            if (forceUnlockedMemInfo) {
              undoEntries.push({
                entityType: 'chapter_memory',
                entityId: forceUnlockedMemInfo.id,
                op: 'updated',
                label: `${ch.title}·章节记忆`,
                fields: { isLocked: { before: true, after: false } },
                reextractMeta: {
                  chapterId: ch.id,
                  createdJobId: enqueueRes.createdJobId,
                  beforeUpdatedAt: forceUnlockedMemInfo.beforeUpdatedAt,
                  beforeSummaryText: forceUnlockedMemInfo.beforeSummaryText,
                },
              });
            }
            const act = persistActionLogInTx({
              toolCallId,
              toolName: 'upsert_memory',
              kind: undoEntries.length > 0 ? 'write' : 'read',
              hasSideEffect: true,
              status: 'applied',
              summary: `已将《${ch.title}》加入后台记忆重新提炼队列`,
              affectedTargets: [{ kind: 'chapter_memory', id: ch.id, label: `${ch.title}·记忆` }],
              undoEntries,
              nowIso: now,
            });
            return { act, enqueued: enqueueRes.enqueued, chapterId: ch.id };
          });
          if (!tx.ok) return emitFailedTool(toolCallId, 'upsert_memory', 'write', tx.error);
          if (tx.data.enqueued && memoryRunner) memoryRunner.notifyEnqueued();
          recordAndEmitEnd(tx.data.act, ['memories'], [tx.data.chapterId], [], {
            hasSideEffect: true,
          });
          return { ok: true, summary: tx.data.act.summary, enqueued: tx.data.enqueued };
        }

        if (opAction === 'update_volume_memory') {
          if (summaryText === undefined && isLocked === undefined) {
            return emitFailedTool(
              toolCallId,
              'upsert_memory',
              'write',
              '更新卷摘要时请提供 summaryText 或 isLocked。',
            );
          }
          const tx = runSideEffectTx(() => {
            const vol = resolveVolumeRefInTx(volumeId, volumeNumber);
            if (!vol) throw new ToolValidationError('未找到指定分卷，请先核对目录。');
            const existing = db
              .select()
              .from(volumeMemories)
              .where(and(eq(volumeMemories.volumeId, vol.id), eq(volumeMemories.workId, workId)))
              .get();

            if (!existing) {
              const id = generateId();
              const finalSummary = summaryText ?? '';
              const finalLocked = isLocked ?? true;
              db.insert(volumeMemories)
                .values({
                  id,
                  workId,
                  volumeId: vol.id,
                  summaryText: finalSummary,
                  isLocked: finalLocked,
                  updatedAt: now,
                })
                .run();
              const act = persistActionLogInTx({
                toolCallId,
                toolName: 'upsert_memory',
                kind: 'write',
                status: 'applied',
                summary: `写入分卷「${vol.title}」卷摘要${finalLocked ? '（已锁定）' : ''}`,
                hadOverwrite: false,
                affectedTargets: [{ kind: 'volume_memory', id: vol.id, label: `${vol.title}·卷摘要` }],
                undoEntries: [
                  {
                    entityType: 'volume_memory',
                    entityId: id,
                    op: 'created',
                    label: `${vol.title}·卷摘要`,
                    createdFields: { summaryText: finalSummary, isLocked: finalLocked },
                  },
                ],
                nowIso: now,
              });
              return { act, id };
            }

            const fields: Record<string, FieldDiff> = {};
            const setValues: Partial<typeof volumeMemories.$inferInsert> = { updatedAt: now };
            if (summaryText !== undefined && summaryText !== existing.summaryText) {
              setValues.summaryText = summaryText;
              fields.summaryText = { before: existing.summaryText, after: summaryText };
            }
            const nextLocked = isLocked ?? existing.isLocked;
            if (nextLocked !== existing.isLocked) {
              setValues.isLocked = nextLocked;
              fields.isLocked = { before: Boolean(existing.isLocked), after: nextLocked };
            }
            db.update(volumeMemories).set(setValues).where(eq(volumeMemories.id, existing.id)).run();
            const act = persistActionLogInTx({
              toolCallId,
              toolName: 'upsert_memory',
              kind: 'write',
              status: 'applied',
              summary: `更新分卷「${vol.title}」卷摘要${nextLocked ? '（已锁定）' : ''}`,
              hadOverwrite: Boolean(fields.summaryText),
              affectedTargets: [{ kind: 'volume_memory', id: vol.id, label: `${vol.title}·卷摘要` }],
              undoEntries: [
                {
                  entityType: 'volume_memory',
                  entityId: existing.id,
                  op: 'updated',
                  label: `${vol.title}·卷摘要`,
                  fields,
                },
              ],
              nowIso: now,
            });
            return { act, id: existing.id };
          });
          if (!tx.ok) return emitFailedTool(toolCallId, 'upsert_memory', 'write', tx.error);
          recordAndEmitEnd(tx.data.act, ['memories']);
          return { ok: true, memoryId: tx.data.id, summary: tx.data.act.summary };
        }

        // update_chapter_memory
        if (
          summaryText === undefined &&
          keyFacts === undefined &&
          characterChanges === undefined &&
          newHooks === undefined &&
          resolvedHooks === undefined &&
          isLocked === undefined
        ) {
          return emitFailedTool(
            toolCallId,
            'upsert_memory',
            'write',
            '更新章节记忆时请至少提供一项需要更新的字段。',
          );
        }
        const tx = runSideEffectTx(() => {
          const ref = resolveChapterRef(chapterId, chapterNumber);
          if (!ref) throw new ToolValidationError('未找到指定章节，请先核对目录。');
          const ch = db
            .select({ id: chapters.id, title: chapters.title, contentVersion: chapters.contentVersion })
            .from(chapters)
            .where(and(eq(chapters.id, ref.id), eq(chapters.workId, workId)))
            .get();
          if (!ch) throw new ToolValidationError('未找到指定章节。');
          const existing = db
            .select()
            .from(chapterMemories)
            .where(and(eq(chapterMemories.chapterId, ch.id), eq(chapterMemories.workId, workId)))
            .get();

          if (!existing) {
            const id = generateId();
            const finalSummary = summaryText ?? '';
            const finalFacts = JSON.stringify(keyFacts ?? []);
            const finalChanges = JSON.stringify(characterChanges ?? []);
            const finalNewHooks = JSON.stringify(newHooks ?? []);
            const finalResolvedHooks = JSON.stringify(resolvedHooks ?? []);
            const finalLocked = isLocked ?? true;
            db.insert(chapterMemories)
              .values({
                id,
                workId,
                chapterId: ch.id,
                sourceVersion: ch.contentVersion,
                summaryText: finalSummary,
                keyFactsJson: finalFacts,
                characterChangesJson: finalChanges,
                newHooksJson: finalNewHooks,
                resolvedHooksJson: finalResolvedHooks,
                isLocked: finalLocked,
                updatedAt: now,
              })
              .run();
            const act = persistActionLogInTx({
              toolCallId,
              toolName: 'upsert_memory',
              kind: 'write',
              status: 'applied',
              summary: `写入《${ch.title}》章节记忆${finalLocked ? '（已锁定）' : ''}`,
              hadOverwrite: false,
              affectedTargets: [{ kind: 'chapter_memory', id: ch.id, label: `${ch.title}·记忆` }],
              undoEntries: [
                {
                  entityType: 'chapter_memory',
                  entityId: id,
                  op: 'created',
                  label: `${ch.title}·章节记忆`,
                  createdFields: {
                    summaryText: finalSummary,
                    keyFactsJson: finalFacts,
                    characterChangesJson: finalChanges,
                    newHooksJson: finalNewHooks,
                    resolvedHooksJson: finalResolvedHooks,
                    isLocked: finalLocked,
                  },
                },
              ],
              nowIso: now,
            });
            return { act, id, chapterId: ch.id };
          }

          const fields: Record<string, FieldDiff> = {};
          const setValues: Partial<typeof chapterMemories.$inferInsert> = {
            updatedAt: nextMonotonicIso(existing.updatedAt),
          };
          if (summaryText !== undefined && summaryText !== existing.summaryText) {
            setValues.summaryText = summaryText;
            fields.summaryText = { before: existing.summaryText, after: summaryText };
          }
          if (keyFacts !== undefined) {
            const nextJson = JSON.stringify(keyFacts);
            if (nextJson !== existing.keyFactsJson) {
              setValues.keyFactsJson = nextJson;
              fields.keyFactsJson = { before: existing.keyFactsJson, after: nextJson };
            }
          }
          if (characterChanges !== undefined) {
            const nextJson = JSON.stringify(characterChanges);
            if (nextJson !== existing.characterChangesJson) {
              setValues.characterChangesJson = nextJson;
              fields.characterChangesJson = { before: existing.characterChangesJson, after: nextJson };
            }
          }
          if (newHooks !== undefined) {
            const nextJson = JSON.stringify(newHooks);
            if (nextJson !== existing.newHooksJson) {
              setValues.newHooksJson = nextJson;
              fields.newHooksJson = { before: existing.newHooksJson, after: nextJson };
            }
          }
          if (resolvedHooks !== undefined) {
            const nextJson = JSON.stringify(resolvedHooks);
            if (nextJson !== existing.resolvedHooksJson) {
              setValues.resolvedHooksJson = nextJson;
              fields.resolvedHooksJson = { before: existing.resolvedHooksJson, after: nextJson };
            }
          }
          const hasMemoryContentUpdate = Boolean(
            fields.summaryText ||
              fields.keyFactsJson ||
              fields.characterChangesJson ||
              fields.newHooksJson ||
              fields.resolvedHooksJson,
          );
          // 仅在实际修改记忆内容时推进 sourceVersion 并记录前后值；单独切换锁状态绝不把旧摘要标成新正文版本
          if (hasMemoryContentUpdate && existing.sourceVersion !== ch.contentVersion) {
            setValues.sourceVersion = ch.contentVersion;
            fields.sourceVersion = { before: existing.sourceVersion, after: ch.contentVersion };
          }
          const nextLocked = isLocked ?? existing.isLocked;
          if (nextLocked !== existing.isLocked) {
            setValues.isLocked = nextLocked;
            fields.isLocked = { before: Boolean(existing.isLocked), after: nextLocked };
          }

          if (Object.keys(fields).length === 0) {
            throw new ToolValidationError(`《${ch.title}》的章节记忆与当前一致，未产生变动。`);
          }

          db.update(chapterMemories).set(setValues).where(eq(chapterMemories.id, existing.id)).run();
          const act = persistActionLogInTx({
            toolCallId,
            toolName: 'upsert_memory',
            kind: 'write',
            status: 'applied',
            summary: `更新《${ch.title}》章节记忆${nextLocked ? '（已锁定）' : ''}`,
            hadOverwrite: Boolean(fields.summaryText),
            affectedTargets: [{ kind: 'chapter_memory', id: ch.id, label: `${ch.title}·记忆` }],
            undoEntries: [
              {
                entityType: 'chapter_memory',
                entityId: existing.id,
                op: 'updated',
                label: `${ch.title}·章节记忆`,
                fields,
              },
            ],
            nowIso: now,
          });
          return { act, id: existing.id, chapterId: ch.id };
        });

        if (!tx.ok) return emitFailedTool(toolCallId, 'upsert_memory', 'write', tx.error);
        recordAndEmitEnd(tx.data.act, ['memories'], [tx.data.chapterId]);
        return { ok: true, memoryId: tx.data.id, summary: tx.data.act.summary };
      },
    }),

    // ===== 13.9 任务触发：按需启动后台作品封面绘制（严禁擅自触发） =====
    generate_work_cover: tool({
      description:
        '在后台为当前作品生成或重新绘制封面图片。仅在作者明确要求生成或重绘封面时调用，绝不可在作者未要求时擅自调用。',
      inputSchema: z.object({}),
      execute: async (_args, { toolCallId }) => {
        emitStart(toolCallId, 'generate_work_cover');
        const tx = runSideEffectTx(() => {
          const work = ensureOwnedWork();
          const plan = readImageGenRuntimePlan(db, config);
          if (!plan || !plan.enabled || plan.slots.length === 0) {
            throw new ToolValidationError('当前站点尚未开启封面生图功能，请联系管理员在后台配置生图通道。');
          }
          if (isWorkCoverGenerating(config.coversDir, workId)) {
            throw new ToolValidationError('当前作品封面正在后台绘制中，请稍候查看结果。');
          }
          if (!work.outlineText.trim() && !work.synopsis.trim() && work.totalWords <= 0) {
            throw new ToolValidationError('请先填写作品简介、总纲或正文后，再生成作品封面。');
          }
          // 严格在事务内持久化动作日志与消息占位，待事务提交成功后再派发外部生图，避免日志回滚仍触发外部生图
          const act = persistActionLogInTx({
            toolCallId,
            toolName: 'generate_work_cover',
            kind: 'read',
            hasSideEffect: true,
            status: 'applied',
            summary: `已启动《${work.title}》后台封面绘制任务`,
            affectedTargets: [{ kind: 'work_detail', label: '作品封面' }],
          });
          return { act, title: work.title };
        });

        if (!tx.ok) return emitFailedTool(toolCallId, 'generate_work_cover', 'read', tx.error);
        const startCoverFn = runtime.startCoverGeneration ?? startCoverGenerationBackground;
        startCoverFn({ db, config, workId });
        recordAndEmitEnd(tx.data.act, ['work'], [], ['work_detail'], { hasSideEffect: true });
        return {
          ok: true,
          coverGenerating: true,
          summary: tx.data.act.summary,
          message: '封面正在后台绘制中，完成后会自动出现在作品详情与书架封面位置。',
        };
      },
    }),

    // ===== 14. 高风险删除确认：绝不直接删除，固化精确指纹并创建待确认删除单 =====
    request_delete_items: tool({
      description:
        '提交删除确认请求（不会立即删除）。任何删除分卷、章节、人物卡、世界观设定、灵感笔记或伏笔的动作都必须调用此工具，由作者在弹窗确认后再真正执行删除。',
      inputSchema: z.object({
        items: z
          .array(
            z.object({
              entityType: z.enum([
                'volume',
                'chapter',
                'character',
                'world_setting',
                'inspiration',
                'foreshadowing',
              ]),
              entityId: z.string().min(1).describe('待删除对象的 ID'),
              reason: z.string().max(200).optional().describe('删除原因简述'),
            }),
          )
          .min(1)
          .max(MAX_DELETE_REQUEST_ITEMS),
      }),
      execute: async ({ items }, { toolCallId }) => {
        emitStart(toolCallId, 'request_delete_items');
        const now = new Date().toISOString();
        const tx = runSideEffectTx(() => {
          const deleteTargets = buildStoredDeleteItemsInTx(db, workId, items);
          if (deleteTargets.length === 0) {
            throw new ToolValidationError('未找到任何可删除的有效目标，请先调用 get_work_overview 核对 ID。');
          }

          const namesPreview = deleteTargets
            .slice(0, 3)
            .map((t) => `「${t.title}」`)
            .join('、');
          const summary =
            deleteTargets.length > 3
              ? `请求删除 ${namesPreview} 等 ${deleteTargets.length} 项内容（等待作者确认）`
              : `请求删除 ${namesPreview}（等待作者确认）`;

          const action = persistActionLogInTx({
            toolCallId,
            toolName: 'request_delete_items',
            kind: 'delete_request',
            status: 'pending_confirm',
            summary,
            deleteTargets,
            nowIso: now,
          });
          return { action, deleteTargets };
        });

        if (!tx.ok) return emitFailedTool(toolCallId, 'request_delete_items', 'delete_request', tx.error);
        recordAndEmitEnd(tx.data.action);
        return {
          ok: true,
          pendingConfirmation: true,
          actionId: tx.data.action.id,
          count: tx.data.deleteTargets.length,
          message: '已向作者弹出删除确认请求，尚未执行实际删除，请明确告知作者可在弹窗或操作卡片中确认或取消。',
        };
      },
    }),
  } satisfies ToolSet;

  const exposedTools: ToolSet = runtime.readOnlyOnly
    ? Object.fromEntries(
        Object.entries(tools).filter(([name]) => XIAOBAO_READONLY_TOOL_NAMES.has(name)),
      )
    : tools;

  return {
    tools: exposedTools,
    getExecutedWriteCount: () => executedWriteCount,
    getExecutedSideEffectCount: () => executedSideEffectCount,
    getExecutedActionCount: () => actions.length,
    getActions: () => [...actions],
  };
}

/** 通用字段级冲突核对：仅把当前值 === after 的字段还原回 before，冲突字段安全保留并记预警 */
function computeFieldReverts(
  currentRow: Record<string, unknown>,
  fields: Record<string, FieldDiff>,
): { toRestore: Record<string, unknown>; conflictKeys: string[] } {
  const toRestore: Record<string, unknown> = {};
  const conflictKeys: string[] = [];
  for (const [key, diff] of Object.entries(fields)) {
    if (currentRow[key] === diff.after) {
      toRestore[key] = diff.before;
    } else {
      conflictKeys.push(key);
    }
  }
  return { toRestore, conflictKeys };
}

/** 核验新建实体全部业务字段是否仍等于创建基线（支持同轮后步撤销还原回基线后的精确识别） */
function matchesCreatedBaseline(
  currentRow: Record<string, unknown>,
  createdFields: Record<string, unknown>,
): boolean {
  for (const [key, expected] of Object.entries(createdFields)) {
    if (currentRow[key] !== expected) {
      return false;
    }
  }
  return true;
}

/**
 * 一键撤销某条小豹消息产生的所有工作台写入操作：
 * - 在同一 `.immediate()` 事务开头强制核验会话无活跃流锁；
 * - 严格按持久化单调序号 `seq DESC` 逆序回放；
 * - 按字段级比对当前值与写后值：未改动字段精确还原，作者后续编辑过的冲突字段绝不覆盖并逐项预警；
 * - 同轮先建后改的场景：后步撤销将业务字段还原回新建基线，前步删除新建实体时精准通过基线核验，零残留、零误报。
 */
export function undoMessageAgentActions(params: {
  db: AppDb;
  sqlite: Database.Database;
  memoryRunner?: MemoryJobRunner;
  workId: string;
  ownerId: string;
  sessionId: string;
  messageId: string;
  isSessionBusyInTx?: () => boolean;
}): AgentUndoResponseDTO {
  const {
    db,
    sqlite,
    memoryRunner,
    workId,
    ownerId,
    sessionId,
    messageId,
    isSessionBusyInTx,
  } = params;
  const now = new Date().toISOString();

  const txResult = sqlite
    .transaction(() => {
      if (isSessionBusyInTx?.()) {
        throw new UndoBusyError();
      }

      const work = db
        .select({ id: works.id })
        .from(works)
        .where(and(eq(works.id, workId), eq(works.ownerId, ownerId)))
        .get();
      if (!work) {
        throw new Error('作品不存在或无访问权限');
      }

      const actionRows = db
        .select()
        .from(agentActionLogs)
        .where(
          and(
            eq(agentActionLogs.workId, workId),
            eq(agentActionLogs.sessionId, sessionId),
            eq(agentActionLogs.messageId, messageId),
            eq(agentActionLogs.kind, 'write'),
            eq(agentActionLogs.status, 'applied'),
          ),
        )
        .orderBy(desc(agentActionLogs.seq), desc(agentActionLogs.createdAt), sql`rowid DESC`)
        .all();

      if (actionRows.length === 0) {
        throw new Error('该条消息没有可撤销的修改记录，或已经撤销过了');
      }

      const scopes = new Set<AgentWorkChangeScope>();
      const changedChapterIds = new Set<string>();
      const changedEntityIds = new Set<string>();
      const deletedChapterIds = new Set<string>();
      const deletedVolumeIds = new Set<string>();
      const warnings: string[] = [];
      const actionStatuses: Array<{ id: string; status: AgentActionStatus }> = [];
      let needRecalcWords = false;
      let undoneActionCount = 0;
      const memoryEnqueueChapters: Array<{ chapterId: string; contentVersion: number }> = [];

      for (const actionRow of actionRows) {
        const entries = safeParseJson<UndoEntry[]>(actionRow.undoPayloadJson, []);
        let revertedEntries = 0;
        let conflictedEntries = 0;

        // 卷组级位置碰撞预演：当同条动作修改了多个章节的 volumeId/sortOrder（如跨卷插队重排）时，
        // 若部分章节因原卷已删或手改保留在当前位，预演检查受影响分卷是否产生重复 sortOrder，碰撞卷组整体保留位置、继续恢复独立内容字段
        const skipLocationChapterIds = new Set<string>();
        const chPosEntries = entries.filter(
          (e): e is Extract<UndoEntry, { op: 'updated' }> =>
            e.entityType === 'chapter' &&
            e.op === 'updated' &&
            ('volumeId' in e.fields || 'sortOrder' in e.fields),
        );
        if (chPosEntries.length > 0) {
          const involvedVolumeIds = new Set<string>();
          const currentPosMap = new Map<string, { volumeId: string; sortOrder: number }>();
          const plannedPosMap = new Map<string, { volumeId: string; sortOrder: number }>();
          const volExistsCache = new Map<string, boolean>();
          const checkVolExists = (vid: string): boolean => {
            const cached = volExistsCache.get(vid);
            if (cached !== undefined) return cached;
            const found = Boolean(
              db
                .select({ id: volumes.id })
                .from(volumes)
                .where(and(eq(volumes.id, vid), eq(volumes.workId, workId)))
                .get(),
            );
            volExistsCache.set(vid, found);
            return found;
          };

          for (const pe of chPosEntries) {
            const chRow = db
              .select()
              .from(chapters)
              .where(and(eq(chapters.id, pe.entityId), eq(chapters.workId, workId)))
              .get();
            if (!chRow) continue;
            involvedVolumeIds.add(chRow.volumeId);
            currentPosMap.set(chRow.id, { volumeId: chRow.volumeId, sortOrder: chRow.sortOrder });
            const { toRestore, conflictKeys } = computeFieldReverts(
              chRow as unknown as Record<string, unknown>,
              pe.fields,
            );
            let nextVol = chRow.volumeId;
            let nextSort = chRow.sortOrder;
            const hadVolMove = 'volumeId' in pe.fields;
            const posConflict =
              (hadVolMove && (conflictKeys.includes('volumeId') || conflictKeys.includes('sortOrder'))) ||
              (!hadVolMove && conflictKeys.includes('sortOrder'));
            if (!posConflict) {
              if (typeof toRestore.volumeId === 'string' && toRestore.volumeId !== chRow.volumeId) {
                if (checkVolExists(toRestore.volumeId)) {
                  nextVol = toRestore.volumeId;
                  if (typeof toRestore.sortOrder === 'number') nextSort = toRestore.sortOrder;
                }
              } else if (typeof toRestore.sortOrder === 'number') {
                nextSort = toRestore.sortOrder;
              }
            }
            involvedVolumeIds.add(nextVol);
            plannedPosMap.set(chRow.id, { volumeId: nextVol, sortOrder: nextSort });
          }

          if (involvedVolumeIds.size > 0) {
            // 同步排除同条动作中满足基线、将在本次撤销中被删除的 created 章节（如 insertAtStart 建章撤销）
            const plannedDeletedChapterIds = new Set<string>();
            for (const ce of entries) {
              if (ce.entityType === 'chapter' && ce.op === 'created') {
                const createdRow = db
                  .select()
                  .from(chapters)
                  .where(and(eq(chapters.id, ce.entityId), eq(chapters.workId, workId)))
                  .get();
                if (
                  createdRow &&
                  matchesCreatedBaseline(
                    createdRow as unknown as Record<string, unknown>,
                    ce.createdFields,
                  )
                ) {
                  plannedDeletedChapterIds.add(createdRow.id);
                }
              }
            }

            const existingVolChapters = db
              .select({ id: chapters.id, volumeId: chapters.volumeId, sortOrder: chapters.sortOrder })
              .from(chapters)
              .where(eq(chapters.workId, workId))
              .all()
              .filter((c) => involvedVolumeIds.has(c.volumeId) && !plannedDeletedChapterIds.has(c.id));

            const finalSlotsByVol = new Map<string, Map<number, string[]>>();
            for (const c of existingVolChapters) {
              const finalPos = plannedPosMap.get(c.id) ?? { volumeId: c.volumeId, sortOrder: c.sortOrder };
              let slots = finalSlotsByVol.get(finalPos.volumeId);
              if (!slots) {
                slots = new Map();
                finalSlotsByVol.set(finalPos.volumeId, slots);
              }
              const list = slots.get(finalPos.sortOrder) ?? [];
              list.push(c.id);
              slots.set(finalPos.sortOrder, list);
            }

            const collidedVolumes = new Set<string>();
            for (const [vid, slots] of finalSlotsByVol.entries()) {
              for (const ids of slots.values()) {
                if (ids.length > 1) {
                  collidedVolumes.add(vid);
                  break;
                }
              }
            }

            if (collidedVolumes.size > 0) {
              let skippedCollisionCount = 0;
              for (const pe of chPosEntries) {
                const cur = currentPosMap.get(pe.entityId);
                const planned = plannedPosMap.get(pe.entityId);
                if (
                  (cur && collidedVolumes.has(cur.volumeId)) ||
                  (planned && collidedVolumes.has(planned.volumeId))
                ) {
                  skipLocationChapterIds.add(pe.entityId);
                  skippedCollisionCount += 1;
                }
              }
              if (skippedCollisionCount > 0) {
                conflictedEntries += 1;
                warnings.push('部分分卷因原分卷已删除或后续调序导致排序位冲突，已保留受影响分卷当前的章节位置与顺序');
              }
            }
          }
        }

        for (const entry of [...entries].reverse()) {
          if (entry.entityType === 'work' && entry.op === 'updated') {
            const cur = db.select().from(works).where(eq(works.id, workId)).get();
            if (!cur) continue;
            const { toRestore, conflictKeys } = computeFieldReverts(
              cur as unknown as Record<string, unknown>,
              entry.fields,
            );
            // 成对富文本表示保护：outlineJson 与 outlineText 任一冲突即保留整组，杜绝表示分裂
            if (conflictKeys.includes('outlineJson') || conflictKeys.includes('outlineText')) {
              delete toRestore.outlineJson;
              delete toRestore.outlineText;
            }
            if (conflictKeys.length > 0) {
              conflictedEntries += 1;
              warnings.push(`作品档案/总纲部分内容在你之后有过手动修改，已为你保留最新编辑`);
            }
            if (Object.keys(toRestore).length > 0) {
              db.update(works)
                .set({ ...toRestore, updatedAt: now } as Partial<typeof works.$inferInsert>)
                .where(eq(works.id, workId))
                .run();
              scopes.add('work');
              if ('outlineJson' in toRestore || 'outlineText' in toRestore) {
                changedEntityIds.add('work_outline');
              }
              if (
                'title' in toRestore ||
                'synopsis' in toRestore ||
                'tagsJson' in toRestore ||
                'workType' in toRestore ||
                'pov' in toRestore ||
                'audience' in toRestore ||
                'status' in toRestore
              ) {
                changedEntityIds.add('work_detail');
              }
              revertedEntries += 1;
            }
          } else if (entry.entityType === 'volume') {
            const vol = db
              .select()
              .from(volumes)
              .where(and(eq(volumes.id, entry.entityId), eq(volumes.workId, workId)))
              .get();
            if (!vol) continue;

            if (entry.op === 'created') {
              const remainingChs = db
                .select({ id: chapters.id })
                .from(chapters)
                .where(and(eq(chapters.volumeId, vol.id), eq(chapters.workId, workId)))
                .all();
              if (remainingChs.length > 0) {
                conflictedEntries += 1;
                warnings.push(`分卷「${vol.title}」下仍有你保留或新建的章节，为防误删已为你保留该分卷`);
                continue;
              }
              if (!matchesCreatedBaseline(vol as unknown as Record<string, unknown>, entry.createdFields)) {
                conflictedEntries += 1;
                warnings.push(`分卷「${vol.title}」在小豹创建后你已手动编辑过，为防丢稿已为你保留`);
                continue;
              }
              db.delete(volumes).where(eq(volumes.id, vol.id)).run();
              deletedVolumeIds.add(vol.id);
              scopes.add('catalog');
              needRecalcWords = true;
              revertedEntries += 1;
            } else {
              const { toRestore, conflictKeys } = computeFieldReverts(
                vol as unknown as Record<string, unknown>,
                entry.fields,
              );
              // 成对富文本表示保护：卷纲 outlineJson 与 outlineText 任一冲突即保留整组
              if (conflictKeys.includes('outlineJson') || conflictKeys.includes('outlineText')) {
                delete toRestore.outlineJson;
                delete toRestore.outlineText;
              }
              if (conflictKeys.length > 0) {
                conflictedEntries += 1;
                warnings.push(`分卷「${vol.title}」部分内容在你之后有过手动修改，已保留你的修改`);
              }
              if (Object.keys(toRestore).length > 0) {
                db.update(volumes)
                  .set({
                    ...toRestore,
                    updatedAt: nextMonotonicIso(vol.updatedAt),
                  } as Partial<typeof volumes.$inferInsert>)
                  .where(eq(volumes.id, vol.id))
                  .run();
                scopes.add('catalog');
                if ('title' in toRestore || 'outlineJson' in toRestore || 'outlineText' in toRestore) {
                  changedEntityIds.add(vol.id);
                }
                revertedEntries += 1;
              }
            }
          } else if (entry.entityType === 'chapter') {
            const ch = db
              .select()
              .from(chapters)
              .where(and(eq(chapters.id, entry.entityId), eq(chapters.workId, workId)))
              .get();
            if (!ch) {
              if (entry.op === 'updated') {
                conflictedEntries += 1;
                warnings.push(`原章节《${entry.label}》已不存在，已跳过恢复`);
              }
              continue;
            }

            if (entry.op === 'created') {
              if (!matchesCreatedBaseline(ch as unknown as Record<string, unknown>, entry.createdFields)) {
                conflictedEntries += 1;
                warnings.push(`章节《${ch.title}》在小豹创建后你已手动修改过，为防丢稿已为你保留`);
                continue;
              }
              reconcileDeletedChapterMemory(sqlite, workId, ch.id, ch.volumeId);
              deleteChapterFts(sqlite, ch.id);
              db.delete(chapters).where(eq(chapters.id, ch.id)).run();
              deletedChapterIds.add(ch.id);
              scopes.add('catalog');
              scopes.add('chapter');
              needRecalcWords = true;
              revertedEntries += 1;
            } else {
              const { toRestore, conflictKeys } = computeFieldReverts(
                ch as unknown as Record<string, unknown>,
                entry.fields,
              );
              // 成对一致性：若 contentJson 或 contentText 任一冲突，两个都跳过不拆半边
              if (conflictKeys.includes('contentJson') || conflictKeys.includes('contentText')) {
                delete toRestore.contentJson;
                delete toRestore.contentText;
              }
              if (conflictKeys.includes('outlineJson') || conflictKeys.includes('outlineText')) {
                delete toRestore.outlineJson;
                delete toRestore.outlineText;
              }
              // 跨卷位置成对保护与卷组碰撞保护：若当前章节落入碰撞卷组、或原卷已删、或位置字段被手改，均整组跳过 (volumeId, sortOrder)
              const hadVolumeMove = 'volumeId' in entry.fields;
              let locationSkippedDueToDeletedVol = false;
              if (skipLocationChapterIds.has(ch.id)) {
                delete toRestore.volumeId;
                delete toRestore.sortOrder;
                locationSkippedDueToDeletedVol = true;
              } else if (hadVolumeMove) {
                if (conflictKeys.includes('volumeId') || conflictKeys.includes('sortOrder')) {
                  delete toRestore.volumeId;
                  delete toRestore.sortOrder;
                } else if (typeof toRestore.volumeId === 'string' && toRestore.volumeId !== ch.volumeId) {
                  const origVolExists = db
                    .select({ id: volumes.id })
                    .from(volumes)
                    .where(and(eq(volumes.id, toRestore.volumeId), eq(volumes.workId, workId)))
                    .get();
                  if (!origVolExists) {
                    delete toRestore.volumeId;
                    delete toRestore.sortOrder;
                    locationSkippedDueToDeletedVol = true;
                    conflictedEntries += 1;
                    warnings.push(`章节《${ch.title}》原所属分卷已不存在，已保留在当前分卷与当前排序位置`);
                  }
                }
              }
              if (conflictKeys.length > 0) {
                conflictedEntries += 1;
                warnings.push(`章节《${ch.title}》部分内容在你之后有过手动修改，已为你保留最新手稿`);
              }
              if (Object.keys(toRestore).length > 0) {
                const nextTitle =
                  typeof toRestore.title === 'string' ? toRestore.title : ch.title;
                const nextVolumeId =
                  typeof toRestore.volumeId === 'string' ? toRestore.volumeId : ch.volumeId;
                const volumeChanged = nextVolumeId !== ch.volumeId;
                const nextSortOrder =
                  typeof toRestore.sortOrder === 'number' ? toRestore.sortOrder : ch.sortOrder;
                const sortOrderChanged = nextSortOrder !== ch.sortOrder;
                const nextContentText =
                  typeof toRestore.contentText === 'string' ? toRestore.contentText : ch.contentText;
                const nextContentJson =
                  typeof toRestore.contentJson === 'string' ? toRestore.contentJson : ch.contentJson;
                const contentChanged =
                  nextContentText !== ch.contentText || nextContentJson !== ch.contentJson;
                const nextWordCount = contentChanged ? countNovelWords(nextContentText) : ch.wordCount;
                const nextVersion = ch.version + 1;
                const nextContentVersion = contentChanged
                  ? ch.contentVersion + 1
                  : ch.contentVersion;

                db.update(chapters)
                  .set({
                    ...(toRestore as Partial<typeof chapters.$inferInsert>),
                    wordCount: nextWordCount,
                    version: nextVersion,
                    contentVersion: nextContentVersion,
                    updatedAt: now,
                  })
                  .where(eq(chapters.id, ch.id))
                  .run();

                if (nextTitle !== ch.title || contentChanged) {
                  syncChapterFts(sqlite, ch.id, workId, nextTitle, nextContentText);
                }
                // 正文改动、跨卷还原或同卷章序还原均需失效受影响分卷的未锁定卷摘要，保留锁定卷摘要
                if (contentChanged || volumeChanged || sortOrderChanged) {
                  sqlite
                    .prepare(
                      `DELETE FROM volume_memories WHERE work_id = ? AND volume_id = ? AND is_locked = 0`,
                    )
                    .run(workId, ch.volumeId);
                  if (volumeChanged) {
                    sqlite
                      .prepare(
                        `DELETE FROM volume_memories WHERE work_id = ? AND volume_id = ? AND is_locked = 0`,
                      )
                      .run(workId, nextVolumeId);
                  }
                  scopes.add('memories');
                  if (contentChanged && nextWordCount >= 50) {
                    memoryEnqueueChapters.push({
                      chapterId: ch.id,
                      contentVersion: nextContentVersion,
                    });
                  }
                }
                if (nextWordCount !== ch.wordCount || volumeChanged) {
                  needRecalcWords = true;
                }
                changedChapterIds.add(ch.id);
                scopes.add('catalog');
                scopes.add('chapter');
                revertedEntries += 1;
              } else if (!locationSkippedDueToDeletedVol && conflictKeys.length === 0) {
                // 无实质变动且无冲突时不计错误
              }
            }
          } else if (entry.entityType === 'character') {
            const row = db
              .select()
              .from(characters)
              .where(and(eq(characters.id, entry.entityId), eq(characters.workId, workId)))
              .get();
            if (!row) continue;

            if (entry.op === 'created') {
              if (!matchesCreatedBaseline(row as unknown as Record<string, unknown>, entry.createdFields)) {
                conflictedEntries += 1;
                warnings.push(`人物卡「${row.name}」在你之后有过手动修改，已为你保留`);
                continue;
              }
              db.delete(characters).where(eq(characters.id, row.id)).run();
              scopes.add('characters');
              changedEntityIds.add(row.id);
              revertedEntries += 1;
            } else {
              const { toRestore, conflictKeys } = computeFieldReverts(
                row as unknown as Record<string, unknown>,
                entry.fields,
              );
              if (conflictKeys.includes('profileJson') || conflictKeys.includes('profileText')) {
                delete toRestore.profileJson;
                delete toRestore.profileText;
              }
              if (conflictKeys.length > 0) {
                conflictedEntries += 1;
                warnings.push(`人物卡「${row.name}」部分字段在你之后有过手动修改，已为你保留`);
              }
              if (Object.keys(toRestore).length > 0) {
                db.update(characters)
                  .set({
                    ...toRestore,
                    updatedAt: nextMonotonicIso(row.updatedAt),
                  } as Partial<typeof characters.$inferInsert>)
                  .where(eq(characters.id, row.id))
                  .run();
                scopes.add('characters');
                changedEntityIds.add(row.id);
                revertedEntries += 1;
              }
            }
          } else if (entry.entityType === 'world_setting') {
            const row = db
              .select()
              .from(worldSettings)
              .where(and(eq(worldSettings.id, entry.entityId), eq(worldSettings.workId, workId)))
              .get();
            if (!row) continue;

            if (entry.op === 'created') {
              if (!matchesCreatedBaseline(row as unknown as Record<string, unknown>, entry.createdFields)) {
                conflictedEntries += 1;
                warnings.push(`世界观设定「${row.title}」在你之后有过手动修改，已为你保留`);
                continue;
              }
              db.delete(worldSettings).where(eq(worldSettings.id, row.id)).run();
              scopes.add('world_settings');
              changedEntityIds.add(row.id);
              revertedEntries += 1;
            } else {
              const { toRestore, conflictKeys } = computeFieldReverts(
                row as unknown as Record<string, unknown>,
                entry.fields,
              );
              if (conflictKeys.includes('contentJson') || conflictKeys.includes('contentText')) {
                delete toRestore.contentJson;
                delete toRestore.contentText;
              }
              if (conflictKeys.length > 0) {
                conflictedEntries += 1;
                warnings.push(`世界观设定「${row.title}」部分内容在你之后有过手动修改，已为你保留`);
              }
              if (Object.keys(toRestore).length > 0) {
                db.update(worldSettings)
                  .set({
                    ...toRestore,
                    updatedAt: nextMonotonicIso(row.updatedAt),
                  } as Partial<typeof worldSettings.$inferInsert>)
                  .where(eq(worldSettings.id, row.id))
                  .run();
                scopes.add('world_settings');
                changedEntityIds.add(row.id);
                revertedEntries += 1;
              }
            }
          } else if (entry.entityType === 'inspiration') {
            const row = db
              .select()
              .from(inspirations)
              .where(and(eq(inspirations.id, entry.entityId), eq(inspirations.workId, workId)))
              .get();
            if (!row) continue;

            if (entry.op === 'created') {
              if (!matchesCreatedBaseline(row as unknown as Record<string, unknown>, entry.createdFields)) {
                conflictedEntries += 1;
                warnings.push(`灵感笔记「${row.title}」在你之后有过手动修改，已为你保留`);
                continue;
              }
              db.delete(inspirations).where(eq(inspirations.id, row.id)).run();
              scopes.add('inspirations');
              changedEntityIds.add(row.id);
              revertedEntries += 1;
            } else {
              const { toRestore, conflictKeys } = computeFieldReverts(
                row as unknown as Record<string, unknown>,
                entry.fields,
              );
              if (conflictKeys.includes('contentJson') || conflictKeys.includes('contentText')) {
                delete toRestore.contentJson;
                delete toRestore.contentText;
              }
              if (conflictKeys.length > 0) {
                conflictedEntries += 1;
                warnings.push(`灵感笔记「${row.title}」部分内容在你之后有过手动修改，已为你保留`);
              }
              if (Object.keys(toRestore).length > 0) {
                db.update(inspirations)
                  .set({
                    ...toRestore,
                    updatedAt: nextMonotonicIso(row.updatedAt),
                  } as Partial<typeof inspirations.$inferInsert>)
                  .where(eq(inspirations.id, row.id))
                  .run();
                scopes.add('inspirations');
                changedEntityIds.add(row.id);
                revertedEntries += 1;
              }
            }
          } else if (entry.entityType === 'foreshadowing') {
            const row = db
              .select()
              .from(foreshadowings)
              .where(and(eq(foreshadowings.id, entry.entityId), eq(foreshadowings.workId, workId)))
              .get();
            if (!row) continue;

            if (entry.op === 'created') {
              if (!matchesCreatedBaseline(row as unknown as Record<string, unknown>, entry.createdFields)) {
                conflictedEntries += 1;
                warnings.push(`伏笔「${row.title}」在你之后有过手动修改，已为你保留`);
                continue;
              }
              db.delete(foreshadowings).where(eq(foreshadowings.id, row.id)).run();
              scopes.add('foreshadowings');
              revertedEntries += 1;
            } else {
              const { toRestore, conflictKeys } = computeFieldReverts(
                row as unknown as Record<string, unknown>,
                entry.fields,
              );
              // 核对待恢复的埋设/回收章节仍属于本作品，跳过已删章节引用以防触发 CROSS_WORK_CHAPTER_REF 回滚整条消息撤销
              if (typeof toRestore.plantedChapterId === 'string') {
                const plantedExists = db
                  .select({ id: chapters.id })
                  .from(chapters)
                  .where(and(eq(chapters.id, toRestore.plantedChapterId), eq(chapters.workId, workId)))
                  .get();
                if (!plantedExists) {
                  delete toRestore.plantedChapterId;
                  conflictedEntries += 1;
                  warnings.push(`伏笔「${row.title}」原埋设章节已不存在，已跳过埋设章节恢复`);
                }
              }
              if (typeof toRestore.resolvedChapterId === 'string') {
                const resolvedExists = db
                  .select({ id: chapters.id })
                  .from(chapters)
                  .where(and(eq(chapters.id, toRestore.resolvedChapterId), eq(chapters.workId, workId)))
                  .get();
                if (!resolvedExists) {
                  delete toRestore.resolvedChapterId;
                  conflictedEntries += 1;
                  warnings.push(`伏笔「${row.title}」原回收章节已不存在，已跳过回收章节恢复`);
                  // 若依赖已删回收章把状态还原为 resolved 且当前无有效回收章，一并跳过 status 恢复防止状态与引用矛盾
                  if (toRestore.status === 'resolved' && !row.resolvedChapterId) {
                    delete toRestore.status;
                    warnings.push(`伏笔「${row.title}」因原回收章节已删，已保留当前状态`);
                  }
                }
              }
              if (conflictKeys.length > 0) {
                conflictedEntries += 1;
                warnings.push(`伏笔「${row.title}」部分内容在你之后有过手动修改，已为你保留`);
              }
              if (Object.keys(toRestore).length > 0) {
                db.update(foreshadowings)
                  .set({
                    ...toRestore,
                    updatedAt: nextMonotonicIso(row.updatedAt),
                  } as Partial<typeof foreshadowings.$inferInsert>)
                  .where(eq(foreshadowings.id, row.id))
                  .run();
                scopes.add('foreshadowings');
                changedEntityIds.add(row.id);
                revertedEntries += 1;
              }
            }
          } else if (entry.entityType === 'chapter_memory') {
            const row = db
              .select()
              .from(chapterMemories)
              .where(and(eq(chapterMemories.id, entry.entityId), eq(chapterMemories.workId, workId)))
              .get();
            if (!row) continue;

            if (entry.op === 'created') {
              if (!matchesCreatedBaseline(row as unknown as Record<string, unknown>, entry.createdFields)) {
                conflictedEntries += 1;
                warnings.push(`章节记忆「${entry.label}」在你之后有过手动修改，已为你保留`);
                continue;
              }
              db.delete(chapterMemories).where(eq(chapterMemories.id, row.id)).run();
              scopes.add('memories');
              revertedEntries += 1;
            } else {
              const { toRestore, conflictKeys } = computeFieldReverts(
                row as unknown as Record<string, unknown>,
                entry.fields,
              );
              // 跨版本内容组原子保护：当本次更新推进了 sourceVersion 时，全部内容字段与 sourceVersion 作为整组恢复，
              // 任一关联字段冲突均整组保留（杜绝旧摘要留在新正文版本），仅允许独立锁位 isLocked 按其前后值恢复
              const contentMemKeys = [
                'summaryText',
                'keyFactsJson',
                'characterChangesJson',
                'newHooksJson',
                'resolvedHooksJson',
              ] as const;
              const anyContentConflict = contentMemKeys.some((k) => conflictKeys.includes(k));
              const sourceVerConflict = conflictKeys.includes('sourceVersion');
              const hadVersionBump = 'sourceVersion' in entry.fields;
              if (sourceVerConflict || (hadVersionBump && anyContentConflict)) {
                for (const k of contentMemKeys) delete toRestore[k];
                delete toRestore.sourceVersion;
              }
              if (conflictKeys.length > 0) {
                conflictedEntries += 1;
                warnings.push(`章节记忆「${entry.label}」部分字段在你之后已有新写入，已为你保留最新内容`);
              }
              // 若为强制解锁重提炼的撤销：仅取消本次工具实际创建的 pending 任务 ID（绝不误杀复用任务或更新正文产生的新版本任务）
              if (entry.reextractMeta) {
                if (entry.reextractMeta.createdJobId) {
                  sqlite
                    .prepare(
                      `UPDATE memory_jobs SET status = 'done', updated_at = ?
                       WHERE id = ? AND status = 'pending'`,
                    )
                    .run(now, entry.reextractMeta.createdJobId);
                }
                if (
                  row.updatedAt !== entry.reextractMeta.beforeUpdatedAt ||
                  row.summaryText !== entry.reextractMeta.beforeSummaryText
                ) {
                  conflictedEntries += 1;
                  warnings.push(
                    `章节记忆「${entry.label}」已恢复锁定，但此前入队的后台提炼已完成并更新了摘要，已保留最新提炼结果请按需核对`,
                  );
                }
              }
              if (Object.keys(toRestore).length > 0) {
                db.update(chapterMemories)
                  .set({
                    ...toRestore,
                    updatedAt: nextMonotonicIso(row.updatedAt),
                  } as Partial<typeof chapterMemories.$inferInsert>)
                  .where(eq(chapterMemories.id, row.id))
                  .run();
                scopes.add('memories');
                revertedEntries += 1;
              }
            }
          } else if (entry.entityType === 'volume_memory') {
            const row = db
              .select()
              .from(volumeMemories)
              .where(and(eq(volumeMemories.id, entry.entityId), eq(volumeMemories.workId, workId)))
              .get();
            if (!row) continue;

            if (entry.op === 'created') {
              if (!matchesCreatedBaseline(row as unknown as Record<string, unknown>, entry.createdFields)) {
                conflictedEntries += 1;
                warnings.push(`卷摘要「${entry.label}」在你之后有过手动修改，已为你保留`);
                continue;
              }
              db.delete(volumeMemories).where(eq(volumeMemories.id, row.id)).run();
              scopes.add('memories');
              revertedEntries += 1;
            } else {
              const { toRestore, conflictKeys } = computeFieldReverts(
                row as unknown as Record<string, unknown>,
                entry.fields,
              );
              if (conflictKeys.length > 0) {
                conflictedEntries += 1;
                warnings.push(`卷摘要「${entry.label}」部分内容在你之后有过手动修改，已为你保留`);
              }
              if (Object.keys(toRestore).length > 0) {
                db.update(volumeMemories)
                  .set({ ...toRestore, updatedAt: now } as Partial<typeof volumeMemories.$inferInsert>)
                  .where(eq(volumeMemories.id, row.id))
                  .run();
                scopes.add('memories');
                revertedEntries += 1;
              }
            }
          }
        }

        // 仅当本条动作全部回滚或仅有无冲突恢复时标为 undone；存在部分冲突时同步在 summary 标明实际保留情况
        if (revertedEntries > 0 || (entries.length === 0 && conflictedEntries === 0)) {
          const nextSummary =
            conflictedEntries > 0 && !actionRow.summary.includes('（部分手改项已保留）')
              ? `${actionRow.summary}（部分手改项已保留）`
              : actionRow.summary;
          db.update(agentActionLogs)
            .set({ status: 'undone', summary: nextSummary, updatedAt: now })
            .where(eq(agentActionLogs.id, actionRow.id))
            .run();
          undoneActionCount += 1;
          actionStatuses.push({ id: actionRow.id, status: 'undone' });
        } else {
          actionStatuses.push({ id: actionRow.id, status: 'applied' });
        }
      }

      if (needRecalcWords) {
        recalculateWorkWordCounts(sqlite, workId);
      } else if (undoneActionCount > 0) {
        db.update(works).set({ updatedAt: now }).where(eq(works.id, workId)).run();
      }

      let memoryEnqueued = false;
      if (memoryRunner) {
        for (const item of memoryEnqueueChapters) {
          if (enqueueChapterInTx(sqlite, workId, item.chapterId, item.contentVersion, 1000)) {
            memoryEnqueued = true;
          }
        }
      }

      return {
        undoneActionCount,
        actionStatuses,
        warnings,
        changedScopes: [...scopes],
        changedChapterIds: [...changedChapterIds],
        changedEntityIds: [...changedEntityIds],
        deletedChapterIds: [...deletedChapterIds],
        deletedVolumeIds: [...deletedVolumeIds],
        memoryEnqueued,
      };
    })
    .immediate();

  if (txResult.memoryEnqueued && memoryRunner) {
    memoryRunner.notifyEnqueued();
  }

  return {
    ok: true,
    messageId,
    undoneActionCount: txResult.undoneActionCount,
    actionStatuses: txResult.actionStatuses,
    summary:
      txResult.undoneActionCount === 0
        ? '本次修改涉及的内容在你之后均已手动编辑过，为防丢稿已全部为你保留'
        : txResult.warnings.length > 0
          ? `已撤销本次 ${txResult.undoneActionCount} 项修改（其中 ${txResult.warnings.length} 处因你后续手改已保留）`
          : `已一键撤销本次小豹执行的 ${txResult.undoneActionCount} 项修改`,
    warnings: txResult.warnings,
    changedScopes: txResult.changedScopes,
    changedChapterIds: txResult.changedChapterIds,
    changedEntityIds: txResult.changedEntityIds,
    deletedChapterIds: txResult.deletedChapterIds,
    deletedVolumeIds: txResult.deletedVolumeIds,
  };
}

/**
 * 确认或取消小豹提交的删除请求（唯一执行删除的入口）：
 * - CAS 状态抢占防并发双点重入；
 * - 确认前逐项核对目标与卷内章节集合版本指纹：若期间新增章节或改动正文，绝不删稿，
 *   标记旧请求过期并原子生成最新影响的待确认新单，抛出 StaleDeleteConfirmError（路由返回 409）。
 */
export function decideAgentDeleteAction(params: {
  db: AppDb;
  sqlite: Database.Database;
  workId: string;
  ownerId: string;
  actionId: string;
  decision: 'confirm' | 'cancel';
}): AgentDeleteDecisionResponseDTO {
  const { db, sqlite, workId, ownerId, actionId, decision } = params;
  const now = new Date().toISOString();

  const txOutcome = sqlite
    .transaction(():
      | {
          kind: 'stale';
          message: string;
          staleAction: AgentActionItemDTO;
          refreshedAction?: AgentActionItemDTO;
        }
      | { kind: 'ok'; result: AgentDeleteDecisionResponseDTO } => {
      const work = db
        .select({ id: works.id })
        .from(works)
        .where(and(eq(works.id, workId), eq(works.ownerId, ownerId)))
        .get();
      if (!work) {
        throw new Error('作品不存在或无访问权限');
      }

      const row = db
        .select()
        .from(agentActionLogs)
        .where(and(eq(agentActionLogs.id, actionId), eq(agentActionLogs.workId, workId)))
        .get();
      if (!row || row.kind !== 'delete_request') {
        throw new Error('未找到对应的删除确认请求');
      }
      if (row.status !== 'pending_confirm') {
        throw new Error('该删除请求已处理过，无需重复操作');
      }

      const targets = safeParseJson<StoredDeleteItem[]>(row.confirmPayloadJson, []);
      if (decision === 'cancel') {
        const nextSummary = `已取消删除（${targets.length} 项均已保留）`;
        const cas = sqlite
          .prepare(
            `UPDATE agent_action_logs SET status = 'cancelled', summary = ?, updated_at = ?
             WHERE id = ? AND status = 'pending_confirm'`,
          )
          .run(nextSummary, now, row.id);
        if (cas.changes !== 1) {
          throw new Error('该删除请求已处理过，无需重复操作');
        }
        const updated = db.select().from(agentActionLogs).where(eq(agentActionLogs.id, row.id)).get()!;
        return {
          kind: 'ok',
          result: {
            ok: true,
            action: toActionDTO(updated),
            summary: nextSummary,
            changedScopes: [],
            deletedChapterIds: [],
            deletedVolumeIds: [],
          },
        };
      }

      // 核验清单指纹：任一目标发生变化则拒绝按旧清单删稿，在事务内正常提交旧单过期与新单创建，再于事务外抛出 409
      const hasStaleTarget = targets.some((t) => isDeleteTargetStaleInTx(db, workId, t));
      if (hasStaleTarget) {
        const expiredSummary = '原删除清单已过期（期间内容有更新，已重新核对）';
        const casExpire = sqlite
          .prepare(
            `UPDATE agent_action_logs SET status = 'cancelled', summary = ?, updated_at = ?
             WHERE id = ? AND status = 'pending_confirm'`,
          )
          .run(expiredSummary, now, row.id);
        if (casExpire.changes !== 1) {
          throw new Error('该删除请求已处理过，无需重复操作');
        }
        const staleRow = db.select().from(agentActionLogs).where(eq(agentActionLogs.id, row.id)).get()!;
        const refreshedTargets = buildStoredDeleteItemsInTx(
          db,
          workId,
          targets.map((t) => ({
            entityType: t.entityType,
            entityId: t.entityId,
            reason: t.reason,
          })),
        );

        let refreshedAction: AgentActionItemDTO | undefined;
        if (refreshedTargets.length > 0) {
          const maxSeqRow = sqlite
            .prepare<[string, string], { maxSeq: number }>(
              `SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM agent_action_logs WHERE session_id = ? AND message_id = ?`,
            )
            .get(row.sessionId, row.messageId);
          const newId = generateId();
          const namesPreview = refreshedTargets
            .slice(0, 3)
            .map((t) => `「${t.title}」`)
            .join('、');
          const refreshedSummary = `最新核对 · 请求删除 ${namesPreview}（等待作者重新确认）`;
          db.insert(agentActionLogs)
            .values({
              id: newId,
              workId,
              sessionId: row.sessionId,
              messageId: row.messageId,
              seq: (maxSeqRow?.maxSeq ?? 0) + 1,
              toolCallId: `${row.toolCallId}:refresh`,
              toolName: row.toolName,
              kind: 'delete_request',
              status: 'pending_confirm',
              summary: refreshedSummary,
              hadOverwrite: false,
              affectedTargetsJson: '[]',
              undoPayloadJson: '[]',
              confirmPayloadJson: JSON.stringify(refreshedTargets),
              createdAt: now,
              updatedAt: now,
            })
            .run();
          const newRow = db.select().from(agentActionLogs).where(eq(agentActionLogs.id, newId)).get()!;
          refreshedAction = toActionDTO(newRow);
        }

        return {
          kind: 'stale',
          message: refreshedAction
            ? '待删除内容在确认前已发生变化（例如卷内新增了章节或正文已修改），已为你生成最新影响清单，请重新核对确认。'
            : '待删除内容已不存在或已被手动移除，原删除请求已自动失效。',
          staleAction: toActionDTO(staleRow),
          refreshedAction,
        };
      }

      // CAS 抢占状态，彻底杜绝并发双点重复执行删除
      const casConfirm = sqlite
        .prepare(
          `UPDATE agent_action_logs SET status = 'confirmed', updated_at = ?
           WHERE id = ? AND status = 'pending_confirm'`,
        )
        .run(now, row.id);
      if (casConfirm.changes !== 1) {
        throw new Error('该删除请求已处理过，无需重复操作');
      }

      const scopes = new Set<AgentWorkChangeScope>();
      const deletedChapterIds = new Set<string>();
      const deletedVolumeIds = new Set<string>();
      const changedEntityIds = new Set<string>();
      let deletedCount = 0;
      let needRecalcWords = false;

      for (const t of targets) {
        if (t.entityType === 'volume') {
          const vol = db
            .select({ id: volumes.id })
            .from(volumes)
            .where(and(eq(volumes.id, t.entityId), eq(volumes.workId, workId)))
            .get();
          if (!vol) continue;
          const chList = db
            .select({ id: chapters.id })
            .from(chapters)
            .where(and(eq(chapters.workId, workId), eq(chapters.volumeId, vol.id)))
            .all();
          for (const ch of chList) {
            reconcileDeletedChapterMemory(sqlite, workId, ch.id, vol.id);
            deleteChapterFts(sqlite, ch.id);
            deletedChapterIds.add(ch.id);
          }
          db.delete(volumes).where(and(eq(volumes.id, vol.id), eq(volumes.workId, workId))).run();
          deletedVolumeIds.add(vol.id);
          scopes.add('catalog');
          scopes.add('chapter');
          needRecalcWords = true;
          deletedCount += 1;
        } else if (t.entityType === 'chapter') {
          const ch = db
            .select({ id: chapters.id, volumeId: chapters.volumeId })
            .from(chapters)
            .where(and(eq(chapters.id, t.entityId), eq(chapters.workId, workId)))
            .get();
          if (!ch) continue;
          reconcileDeletedChapterMemory(sqlite, workId, ch.id, ch.volumeId);
          deleteChapterFts(sqlite, ch.id);
          db.delete(chapters).where(and(eq(chapters.id, ch.id), eq(chapters.workId, workId))).run();
          deletedChapterIds.add(ch.id);
          scopes.add('catalog');
          scopes.add('chapter');
          needRecalcWords = true;
          deletedCount += 1;
        } else if (t.entityType === 'character') {
          const del = db
            .delete(characters)
            .where(and(eq(characters.id, t.entityId), eq(characters.workId, workId)))
            .run();
          if (del.changes > 0) {
            scopes.add('characters');
            changedEntityIds.add(t.entityId);
            deletedCount += 1;
          }
        } else if (t.entityType === 'world_setting') {
          const del = db
            .delete(worldSettings)
            .where(and(eq(worldSettings.id, t.entityId), eq(worldSettings.workId, workId)))
            .run();
          if (del.changes > 0) {
            scopes.add('world_settings');
            changedEntityIds.add(t.entityId);
            deletedCount += 1;
          }
        } else if (t.entityType === 'inspiration') {
          const del = db
            .delete(inspirations)
            .where(and(eq(inspirations.id, t.entityId), eq(inspirations.workId, workId)))
            .run();
          if (del.changes > 0) {
            scopes.add('inspirations');
            changedEntityIds.add(t.entityId);
            deletedCount += 1;
          }
        } else if (t.entityType === 'foreshadowing') {
          const del = db
            .delete(foreshadowings)
            .where(and(eq(foreshadowings.id, t.entityId), eq(foreshadowings.workId, workId)))
            .run();
          if (del.changes > 0) {
            scopes.add('foreshadowings');
            changedEntityIds.add(t.entityId);
            deletedCount += 1;
          }
        }
      }

      if (needRecalcWords) {
        recalculateWorkWordCounts(sqlite, workId);
      } else if (deletedCount > 0) {
        db.update(works).set({ updatedAt: now }).where(eq(works.id, workId)).run();
      }

      const nextSummary = `已确认并删除 ${deletedCount} 项内容`;
      db.update(agentActionLogs)
        .set({ status: 'confirmed', summary: nextSummary, updatedAt: now })
        .where(eq(agentActionLogs.id, row.id))
        .run();
      const updated = db.select().from(agentActionLogs).where(eq(agentActionLogs.id, row.id)).get()!;

      return {
        kind: 'ok',
        result: {
          ok: true,
          action: toActionDTO(updated),
          summary: nextSummary,
          changedScopes: [...scopes],
          deletedChapterIds: [...deletedChapterIds],
          deletedVolumeIds: [...deletedVolumeIds],
          changedEntityIds: [...changedEntityIds],
        },
      };
    })
    .immediate();

  if (txOutcome.kind === 'stale') {
    throw new StaleDeleteConfirmError(
      txOutcome.message,
      txOutcome.staleAction,
      txOutcome.refreshedAction,
    );
  }
  return txOutcome.result;
}
