import { ChatRunManager } from '../lib/chat-runs.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import type Database from 'better-sqlite3';
import { and, asc, desc, eq, inArray, ne } from 'drizzle-orm';
import { z } from 'zod';
import {
  ChapterStatusSchema,
  WorkAudienceSchema,
  WorkExportRequestSchema,
  WorkPovSchema,
  WorkStatusSchema,
  WorkTypeSchema,
  countNovelWords,
  extractPlainTextFromTiptap,
  mergeCharacterAliases,
  mergeCharacterCurrentState,
  mergeCharacterManualStatePatch,
  mergeSettingBodyText,
  plainTextToTiptapDoc,
  type BatchApplySettingsResponseDTO,
  type ChapterDTO,
  type ChapterRevisionDTO,
  type ChapterSummaryDTO,
  type CharacterDTO,
  type InspirationDTO,
  type VolumeDTO,
  type WorkCoverStatusDTO,
  type WorkDetailDTO,
  type WorkSummaryDTO,
  type WorldSettingDTO,
} from '@luobi/shared';
import type { AppConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import {
  WORD_COUNTS_RECONCILED_KEY,
  deleteChapterFts,
  deleteWorkFts,
  syncChapterFts,
} from '../db/init.js';
import {
  chapterMemories,
  chapterRevisions,
  chapters,
  characters,
  chatAttachments,
  inspirations,
  submissions,
  volumes,
  works,
  worldSettings,
} from '../db/schema.js';
import { generateId } from '../lib/crypto.js';
import { requireAuth, type AuthVariables } from '../lib/auth.js';
import { BodyTooLargeError, readBoundedFormData, readBoundedText } from '../lib/body-limit.js';
import { parseImportDocument } from '../lib/importer.js';
import {
  ExportQueueBusyError,
  buildPerChapterZipBuffer, buildSingleChapterDocxBuffer, buildSingleChapterTxt, buildWorkDocxBuffer, buildWorkTxt,
  type ExportChapterInput, type ExportVolumeInput,
} from '../lib/exporter.js';
import { safeExportFileName } from '../lib/zip-writer.js';
import {
  enqueueChapterInTx,
  enqueueChaptersBatchInTx,
  type MemoryJobRunner,
} from '../lib/memory.js';
import { deleteImageAttachmentFile } from '../lib/image-attachment.js';
import type { GracefulDrainController } from '../lib/drain.js';
import {
  buildCoverUrl,
  clearWorkCoverFeedback,
  deleteCoverImageFile,
  generateCoverForWork,
  getWorkCoverFeedback,
  isWorkCoverGenerating,
  parseCoverVariant,
  readCoverImageVariant,
  readImageGenRuntimePlan,
  startCoverGenerationBackground,
  warmCoverVariantsInBackground,
} from '../lib/cover-gen.js';
import { formatUpstreamErrorMessage } from '../lib/relay.js';
import {
  extractWorkSettingsWithAi,
  resolveExtractModelTarget,
} from '../lib/setting-extract.js';

const EMPTY_DOC_JSON = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] });
const MAX_IMPORT_UPLOAD_BYTES = 32 * 1024 * 1024; // multipart 含少量表单开销
const MAX_IMPORT_FILE_BYTES = 30 * 1024 * 1024;
const MAX_IMPORT_CONFIRM_BYTES = 40 * 1024 * 1024;
const MAX_IMPORT_VOLUMES = 200;
const MAX_IMPORT_CHAPTERS = 5000;
const MAX_IMPORT_CHAPTER_CHARS = 200_000;
const MAX_IMPORT_TOTAL_CHARS = 15_000_000;
const ZIP_LIMIT_ERROR = '单次分章打包最多支持 500 章，请分批勾选或改用合并导出';

function downloadExport(data: Buffer | string, name: string, ext: 'txt' | 'docx' | 'zip'): Response {
  const bytes = typeof data === 'string' ? Buffer.from(data) : data;
  const mime = {
    txt: 'text/plain; charset=utf-8',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    zip: 'application/zip',
  };
  const encoded = encodeURIComponent(safeExportFileName(`${name}.${ext}`)).replaceAll("'", '%27');
  return new Response(new Uint8Array(bytes), {
    headers: {
      'Content-Type': mime[ext],
      'Content-Disposition': `attachment; filename="export.${ext}"; filename*=UTF-8''${encoded}`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': String(bytes.length),
    },
  });
}

const CreateWorkSchema = z.object({
  title: z.string().trim().min(1, '请输入作品名称').max(120),
  workType: WorkTypeSchema.default('long'),
  pov: WorkPovSchema.default('third_person'),
  audience: WorkAudienceSchema.default('female'),
  tags: z.array(z.string().trim().min(1).max(20)).max(2, '标签最多选 2 个').default([]),
  synopsis: z.string().max(2000).default(''),
});

const UpdateWorkSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  workType: WorkTypeSchema.optional(),
  pov: WorkPovSchema.optional(),
  audience: WorkAudienceSchema.optional(),
  tags: z.array(z.string().trim().min(1).max(20)).max(2, '标签最多选 2 个').optional(),
  synopsis: z.string().max(5000).optional(),
  outlineJson: z.string().optional(),
  outlineText: z.string().optional(),
  status: WorkStatusSchema.optional(),
  expectedOutlineJson: z.string().optional(),
});

const CreateVolumeSchema = z.object({
  title: z.string().trim().min(1, '请输入卷名').max(120),
  outlineJson: z.string().optional(),
  outlineText: z.string().optional(),
});

const UpdateVolumeSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  outlineJson: z.string().optional(),
  outlineText: z.string().optional(),
  sortOrder: z.number().int().optional(),
  expectedUpdatedAt: z.string().min(1).optional(),
});

const CreateChapterSchema = z.object({
  volumeId: z.string().min(1, '请选择所属卷'),
  title: z.string().trim().min(1, '请输入章节名称').max(160),
  outlineJson: z.string().optional(),
  outlineText: z.string().optional(),
  contentJson: z.string().optional(),
  contentText: z.string().optional(),
});

const UpdateChapterSchema = z.object({
  volumeId: z.string().min(1).optional(),
  title: z.string().trim().min(1).max(160).optional(),
  outlineJson: z.string().optional(),
  outlineText: z.string().optional(),
  contentJson: z.string().optional(),
  contentText: z.string().optional(),
  status: ChapterStatusSchema.optional(),
  sortOrder: z.number().int().optional(),
  expectedVersion: z.number().int().positive().optional(),
  saveRevisionReason: z.string().trim().max(80).optional(),
  triggerMemory: z.boolean().optional(),
});

const RestoreRevisionSchema = z.object({
  expectedVersion: z.number().int().positive().optional(),
});

// Zod 4 下对带 .default() 的 Schema 调用 .partial() 仍会为缺席字段填默认值，因此抽取无默认值基础规则供 PATCH 使用
const CharacterFieldsBaseSchema = z.object({
  name: z.string().trim().min(1, '请输入人物姓名').max(80),
  aliases: z.array(z.string().trim().min(1).max(40)).max(12),
  roleType: z.string().trim().min(1).max(40),
  profileJson: z.string().optional(),
  profileText: z.string().optional(),
  currentStateText: z.string().max(4000),
});

const CreateCharacterSchema = CharacterFieldsBaseSchema.extend({
  aliases: CharacterFieldsBaseSchema.shape.aliases.default([]),
  roleType: CharacterFieldsBaseSchema.shape.roleType.default('主要角色'),
  currentStateText: CharacterFieldsBaseSchema.shape.currentStateText.default(''),
});

const UpdateCharacterSchema = CharacterFieldsBaseSchema.partial().extend({
  expectedUpdatedAt: z.string().min(1).optional(),
});

const WorldSettingFieldsBaseSchema = z.object({
  category: z.string().trim().min(1).max(40),
  title: z.string().trim().min(1, '请输入设定标题').max(120),
  contentJson: z.string().optional(),
  contentText: z.string().optional(),
});

const CreateWorldSettingSchema = WorldSettingFieldsBaseSchema.extend({
  category: WorldSettingFieldsBaseSchema.shape.category.default('世界规则'),
});

const UpdateWorldSettingSchema = WorldSettingFieldsBaseSchema.partial().extend({
  expectedUpdatedAt: z.string().min(1).optional(),
});

const ExtractSettingsBodySchema = z.object({
  source: z.enum(['chat_reply', 'outline']),
  scope: z.enum(['both', 'characters', 'world_settings']).default('both'),
  sourceText: z.string().max(60000).optional(),
  modelConfigId: z.string().trim().min(1).nullable().optional(),
});

const ApplyCharacterItemSchema = z.object({
  mode: z.enum(['create', 'append', 'overwrite']).default('create'),
  existingId: z.string().trim().min(1).nullable().optional(),
  name: z.string().trim().min(1, '请输入人物姓名').max(80),
  aliases: z.array(z.string().trim().min(1).max(40)).max(12).default([]),
  roleType: z.string().trim().min(1).max(40).default('主要角色'),
  profileText: z.string().max(12000).default(''),
  currentStateText: z.string().max(4000).default(''),
});

const ApplyWorldSettingItemSchema = z.object({
  mode: z.enum(['create', 'append', 'overwrite']).default('create'),
  existingId: z.string().trim().min(1).nullable().optional(),
  category: z.string().trim().min(1).max(40).default('世界规则'),
  title: z.string().trim().min(1, '请输入设定标题').max(120),
  contentText: z.string().max(20000).default(''),
});

const BatchApplySettingsBodySchema = z.object({
  characters: z.array(ApplyCharacterItemSchema).max(30).default([]),
  worldSettings: z.array(ApplyWorldSettingItemSchema).max(30).default([]),
});

const InspirationFieldsBaseSchema = z.object({
  title: z.string().trim().min(1, '请输入灵感标题').max(120),
  contentJson: z.string().optional(),
  contentText: z.string().optional(),
});

const CreateInspirationSchema = InspirationFieldsBaseSchema;

const UpdateInspirationSchema = InspirationFieldsBaseSchema.partial().extend({
  expectedUpdatedAt: z.string().min(1).optional(),
});

/** 生成严格大于原 updatedAt 的 ISO 时间戳，防止同毫秒连写导致非章节乐观锁误放行 */
export function nextMonotonicIso(prevIso?: string | null): string {
  const nowMs = Date.now();
  const prevMs = prevIso ? Date.parse(prevIso) : Number.NaN;
  if (Number.isFinite(prevMs) && nowMs <= prevMs) {
    return new Date(prevMs + 1).toISOString();
  }
  return new Date(nowMs).toISOString();
}

const ConfirmImportSchema = z.object({
  title: z.string().trim().min(1, '请输入作品名称').max(120),
  workType: WorkTypeSchema.default('long'),
  pov: WorkPovSchema.default('third_person'),
  audience: WorkAudienceSchema.default('female'),
  tags: z.array(z.string().trim().min(1).max(20)).max(2).default([]),
  synopsis: z.string().max(2000).default(''),
  enqueueMemory: z.boolean().default(true),
  volumes: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(120),
        chapters: z.array(
          z.object({
            title: z.string().trim().min(1).max(160),
            contentText: z.string().max(MAX_IMPORT_CHAPTER_CHARS, '单章字符数超出系统上限'),
          }),
        ),
      }),
    )
    .min(1, '至少需要包含 1 卷内容')
    .max(MAX_IMPORT_VOLUMES, `单次导入最多支持 ${MAX_IMPORT_VOLUMES} 卷`),
});

function safeParseStringArray(jsonStr: string | null | undefined): string[] {
  if (!jsonStr) return [];
  try {
    const parsed = JSON.parse(jsonStr);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/** 统一从规范 Tiptap 文档产出 contentJson 与 contentText，保证导入后首次编辑前后文本形态一致 */
export function normalizeRichInput(
  jsonStr?: string,
  plainText?: string,
): { docJson: string; text: string } {
  if (jsonStr) {
    try {
      const parsed = JSON.parse(jsonStr);
      if (parsed && typeof parsed === 'object' && parsed.type === 'doc') {
        const extracted = extractPlainTextFromTiptap(parsed);
        return { docJson: jsonStr, text: extracted };
      }
    } catch {
      // 回退到纯文本构造
    }
  }
  const doc = plainTextToTiptapDoc(plainText ?? '');
  const extracted = extractPlainTextFromTiptap(doc);
  return {
    docJson: JSON.stringify(doc),
    text: extracted,
  };
}

/** 精确重算卷字数与全书总字数，保证全站口径绝对一致 */
export function recalculateWorkWordCounts(sqlite: Database.Database, workId: string): number {
  const volumeTotals = sqlite
    .prepare(
      `SELECT v.id as volume_id, COALESCE(SUM(c.word_count), 0) as total_words
       FROM volumes v
       LEFT JOIN chapters c ON c.volume_id = v.id AND c.work_id = v.work_id
       WHERE v.work_id = ?
       GROUP BY v.id`,
    )
    .all(workId) as Array<{ volume_id: string; total_words: number }>;

  const updateVolStmt = sqlite.prepare(`UPDATE volumes SET word_count = ? WHERE id = ?`);
  let bookTotal = 0;
  for (const row of volumeTotals) {
    updateVolStmt.run(row.total_words, row.volume_id);
    bookTotal += row.total_words;
  }

  sqlite
    .prepare(`UPDATE works SET total_words = ?, updated_at = ? WHERE id = ?`)
    .run(bookTotal, new Date().toISOString(), workId);

  return bookTotal;
}

/** 章节删除后同步清理孤立的自动埋设伏笔，并重置受影响且未锁定的卷汇总 */
export function reconcileDeletedChapterMemory(
  sqlite: Database.Database,
  workId: string,
  chapterId: string,
  volumeId: string,
): void {
  sqlite
    .prepare(
      `DELETE FROM foreshadowings
       WHERE work_id = ? AND planted_chapter_id = ? AND detail = '' AND status = 'open'`,
    )
    .run(workId, chapterId);
  sqlite
    .prepare(
      `UPDATE foreshadowings
       SET status = 'open', resolved_chapter_id = NULL, updated_at = ?
       WHERE work_id = ? AND resolved_chapter_id = ?`,
    )
    .run(new Date().toISOString(), workId, chapterId);
  sqlite
    .prepare(`DELETE FROM volume_memories WHERE work_id = ? AND volume_id = ? AND is_locked = 0`)
    .run(workId, volumeId);
}

function ensureOwnedWork(db: AppDb, workId: string, userId: string) {
  return db
    .select()
    .from(works)
    .where(and(eq(works.id, workId), eq(works.ownerId, userId)))
    .get();
}

/** 轻量归属校验：仅投影 works.id，避免误读大体积 outline_json / outline_text */
function ensureOwnedWorkId(db: AppDb, workId: string, userId: string): boolean {
  const row = db
    .select({ id: works.id })
    .from(works)
    .where(and(eq(works.id, workId), eq(works.ownerId, userId)))
    .get();
  return Boolean(row);
}

/** 判断存量库是否已完成首次字数对账，未完成时回退全量重算绝不盲目增量 */
function isWordCountsReconciled(sqlite: Database.Database): boolean {
  const row = sqlite
    .prepare<[string], { value: string }>(`SELECT value FROM system_settings WHERE key = ?`)
    .get(WORD_COUNTS_RECONCILED_KEY);
  return row?.value === '1';
}

/**
 * 同卷编辑时的精确增量字数更新：
 * - 严禁使用 MAX(0, ...) 掩盖漂移；一旦检测到未对账或任意负值异常，立即回退全量重算；
 * - 跨卷移动/增删章/导入/修订恢复一律直接调用 recalculateWorkWordCounts。
 */
function updateSameVolumeWordCountsIncremental(
  sqlite: Database.Database,
  workId: string,
  volumeId: string,
  delta: number,
  nowIso: string,
): number {
  if (!isWordCountsReconciled(sqlite)) {
    return recalculateWorkWordCounts(sqlite, workId);
  }

  const volRow = sqlite
    .prepare<[string, string], { wordCount: number }>(
      `SELECT word_count AS wordCount FROM volumes WHERE id = ? AND work_id = ?`,
    )
    .get(volumeId, workId);
  const workRow = sqlite
    .prepare<[string], { totalWords: number }>(
      `SELECT total_words AS totalWords FROM works WHERE id = ?`,
    )
    .get(workId);

  if (!volRow || !workRow) {
    return recalculateWorkWordCounts(sqlite, workId);
  }

  const nextVolWords = volRow.wordCount + delta;
  const nextWorkWords = workRow.totalWords + delta;
  if (volRow.wordCount < 0 || workRow.totalWords < 0 || nextVolWords < 0 || nextWorkWords < 0) {
    return recalculateWorkWordCounts(sqlite, workId);
  }

  if (delta !== 0) {
    sqlite
      .prepare(`UPDATE volumes SET word_count = ? WHERE id = ? AND work_id = ?`)
      .run(nextVolWords, volumeId, workId);
    sqlite
      .prepare(`UPDATE works SET total_words = ?, updated_at = ? WHERE id = ?`)
      .run(nextWorkWords, nowIso, workId);
  } else {
    sqlite.prepare(`UPDATE works SET updated_at = ? WHERE id = ?`).run(nowIso, workId);
  }

  return nextWorkWords;
}

function toChapterDTO(
  row: typeof chapters.$inferSelect,
  mem?: { isLocked: boolean },
): ChapterDTO {
  return {
    id: row.id,
    workId: row.workId,
    volumeId: row.volumeId,
    sortOrder: row.sortOrder,
    title: row.title,
    outlineJson: row.outlineJson,
    outlineText: row.outlineText,
    contentJson: row.contentJson,
    contentText: row.contentText,
    wordCount: row.wordCount,
    status: row.status as ChapterDTO['status'],
    version: row.version,
    hasMemory: Boolean(mem),
    memoryLocked: Boolean(mem?.isLocked),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function createWorksRoutes(
  db: AppDb,
  sqlite: Database.Database,
  config: AppConfig,
  memoryRunner?: MemoryJobRunner,
  chatRunManager = new ChatRunManager(db, sqlite),
  drainController?: GracefulDrainController,
): Hono<{ Variables: AuthVariables }> {
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', requireAuth(db));

  // 一次聚合作者的在途任务、最近任务终态与待确认删除清单，不载入正文、对话或撤销快照。
  const loadChatActivity = (ownerId: string, workId?: string) => {
    chatRunManager.reconcileStaleRuns();
    const rows = sqlite.prepare<string[], {
      workId: string;
      runId: string | null;
      sessionId: string | null;
      pending: number;
      lastRunId: string | null;
      lastRunStatus: WorkSummaryDTO['xiaobaoLastRunStatus'];
    }>(
      `SELECT w.id AS workId, r.id AS runId, r.session_id AS sessionId, COUNT(a.id) AS pending,
         (SELECT lr.id FROM chat_runs lr WHERE lr.work_id = w.id ORDER BY lr.started_at DESC, lr.rowid DESC LIMIT 1) AS lastRunId,
         (SELECT lr.status FROM chat_runs lr WHERE lr.work_id = w.id ORDER BY lr.started_at DESC, lr.rowid DESC LIMIT 1) AS lastRunStatus
       FROM works w
       LEFT JOIN chat_runs r ON r.work_id = w.id AND r.status = 'running'
       LEFT JOIN agent_action_logs a ON a.work_id = w.id AND a.kind = 'delete_request'
         AND a.status = 'pending_confirm'
       WHERE w.owner_id = ? ${workId ? 'AND w.id = ?' : ''}
       GROUP BY w.id`,
    ).all(ownerId, ...(workId ? [workId] : []));
    return new Map(rows.map((row) => [row.workId, {
      xiaobaoRunning: Boolean(row.runId),
      xiaobaoRunningSessionId: row.sessionId,
      xiaobaoRunningRunId: row.runId,
      xiaobaoPendingDeleteCount: row.pending,
      xiaobaoLastRunId: row.lastRunId,
      xiaobaoLastRunStatus: row.lastRunStatus ?? null,
    }]));
  };

  // ===== 作品列表（首页：单条聚合消 N+1、排除大字段 outline_json） =====
  app.get('/', async (c) => {
    const user = c.get('currentUser');
    const q = (c.req.query('q') || '').trim().toLowerCase();
    const statusFilter = c.req.query('status') || '';
    const workTypeFilter = c.req.query('workType') || '';

    interface WorkListRow {
      id: string;
      ownerId: string;
      title: string;
      workType: string;
      pov: string;
      audience: string;
      tagsJson: string;
      synopsis: string;
      outlineText: string;
      status: string;
      totalWords: number;
      coverImageFile: string;
      coverUpdatedAt: string;
      createdAt: string;
      updatedAt: string;
      chapterCount: number;
      volumeCount: number;
      latestSubmissionStatus: string | null;
    }

    const workRows = sqlite
      .prepare<[string], WorkListRow>(
        `SELECT
           w.id,
           w.owner_id AS ownerId,
           w.title,
           w.work_type AS workType,
           w.pov,
           w.audience,
           w.tags_json AS tagsJson,
           w.synopsis,
           w.outline_text AS outlineText,
           w.status,
           w.total_words AS totalWords,
           w.cover_image_file AS coverImageFile,
           w.cover_updated_at AS coverUpdatedAt,
           w.created_at AS createdAt,
           w.updated_at AS updatedAt,
           (SELECT COUNT(*) FROM chapters c WHERE c.work_id = w.id) AS chapterCount,
           (SELECT COUNT(*) FROM volumes v WHERE v.work_id = w.id) AS volumeCount,
           (
             SELECT s.status
             FROM submissions s
             WHERE s.work_id = w.id AND s.status <> 'preparing'
             ORDER BY s.created_at DESC, s.rowid DESC
             LIMIT 1
           ) AS latestSubmissionStatus
         FROM works w
         WHERE w.owner_id = ?
         ORDER BY w.updated_at DESC`,
      )
      .all(user.id);

    const filtered = workRows.filter((w) => {
      if (statusFilter && statusFilter !== 'all' && w.status !== statusFilter) return false;
      if (workTypeFilter && workTypeFilter !== 'all' && w.workType !== workTypeFilter) return false;
      if (q) {
        const hay = `${w.title} ${w.synopsis} ${w.tagsJson}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const activity = loadChatActivity(user.id);
    let runningXiaobaoTotal = 0;
    for (const item of activity.values()) {
      if (item.xiaobaoRunning) runningXiaobaoTotal += 1;
    }
    const summaries: WorkSummaryDTO[] = filtered.map((w) => {
      const coverFb = getWorkCoverFeedback(config.coversDir, w.id);
      return {
        id: w.id,
        ...activity.get(w.id),
        ownerId: w.ownerId,
        title: w.title,
        workType: w.workType === 'short' ? 'short' : 'long',
        pov: w.pov as WorkSummaryDTO['pov'],
        audience: w.audience as WorkSummaryDTO['audience'],
        tags: safeParseStringArray(w.tagsJson),
        synopsis: w.synopsis,
        status: w.status as WorkSummaryDTO['status'],
        totalWords: w.totalWords,
        chapterCount: w.chapterCount,
        volumeCount: w.volumeCount,
        hasOutline: Boolean(w.outlineText.trim()),
        coverUrl: buildCoverUrl(w.id, w.coverImageFile, w.coverUpdatedAt),
        coverGenerating: isWorkCoverGenerating(config.coversDir, w.id),
        coverError: coverFb.error,
        coverNotice: coverFb.notice,
        latestSubmissionStatus:
          (w.latestSubmissionStatus as WorkSummaryDTO['latestSubmissionStatus']) ?? null,
        createdAt: w.createdAt,
        updatedAt: w.updatedAt,
      };
    });

    const coverGenEnabled = Boolean(readImageGenRuntimePlan(db, config));
    // 响应发回后在下一事件循环非阻塞预热前 12 本缩略图与前 4 本预览图，避免与当前 JSON 序列化抢占 CPU
    const topCoverFiles = filtered
      .slice(0, 12)
      .map((w) => w.coverImageFile)
      .filter((f): f is string => Boolean(f));
    if (topCoverFiles.length > 0) {
      setImmediate(() => {
        warmCoverVariantsInBackground(config.coversDir, topCoverFiles, ['thumb']);
      });
      // 较重的 preview 预览图延后 300ms 预热，避免与首屏 12 张 thumb 缩略图冷解码争抢 CPU
      const previewTimer = setTimeout(() => {
        warmCoverVariantsInBackground(config.coversDir, topCoverFiles.slice(0, 4), ['preview']);
      }, 300);
      previewTimer.unref?.();
    }
    return c.json({ works: summaries, coverGenEnabled, runningXiaobaoTotal });
  });

  // ===== 新建长篇作品（自动创建 第一卷 / 第一章） =====
  app.post('/', async (c) => {
    const user = c.get('currentUser');
    const body = await c.req.json().catch(() => null);
    const parsed = CreateWorkSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '创建作品参数有误' }, 400);
    }

    const now = new Date().toISOString();
    const workId = generateId();
    const volumeId = generateId();
    const chapterId = generateId();
    const isShort = parsed.data.workType === 'short';
    const initVolumeTitle = isShort ? '正文' : '第一卷';
    const initChapterTitle = isShort ? '正文' : '第一章';

    sqlite.transaction(() => {
      db.insert(works)
        .values({
          id: workId,
          ownerId: user.id,
          title: parsed.data.title,
          workType: parsed.data.workType,
          pov: parsed.data.pov,
          audience: parsed.data.audience,
          tagsJson: JSON.stringify(parsed.data.tags),
          synopsis: parsed.data.synopsis,
          outlineJson: EMPTY_DOC_JSON,
          outlineText: '',
          status: 'writing',
          totalWords: 0,
          memoryPaused: false,
          createdAt: now,
          updatedAt: now,
        })
        .run();

      db.insert(volumes)
        .values({
          id: volumeId,
          workId,
          sortOrder: 1,
          title: initVolumeTitle,
          outlineJson: EMPTY_DOC_JSON,
          outlineText: '',
          wordCount: 0,
          createdAt: now,
          updatedAt: now,
        })
        .run();

      db.insert(chapters)
        .values({
          id: chapterId,
          workId,
          volumeId,
          sortOrder: 1,
          title: initChapterTitle,
          outlineJson: EMPTY_DOC_JSON,
          outlineText: '',
          contentJson: EMPTY_DOC_JSON,
          contentText: '',
          wordCount: 0,
          status: 'not_started',
          version: 1,
          createdAt: now,
          updatedAt: now,
        })
        .run();

      syncChapterFts(sqlite, chapterId, workId, initChapterTitle, '');
    }).immediate();

    return c.json({ workId, defaultVolumeId: volumeId, defaultChapterId: chapterId }, 201);
  });

  // ===== 导入已有文档（按实际接收字节硬上限读取，防范省略 Content-Length 的大包） =====
  app.post('/import/preview', async (c) => {
    let formData: FormData;
    try {
      formData = await readBoundedFormData(
        c.req.raw,
        MAX_IMPORT_UPLOAD_BYTES,
        '导入请求体超过 30 MB 上限，请拆分后分批导入',
      );
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return c.json({ error: err.message }, 413);
      }
      return c.json(
        { error: '请通过表单上传 TXT、Markdown、Word（.docx/.doc）、WPS（.wps）、PDF 或 RTF 文档' },
        400,
      );
    }
    const file = formData.get('file');
    if (!(file instanceof File)) {
      return c.json({ error: '未检测到上传文件' }, 400);
    }
    if (file.size > MAX_IMPORT_FILE_BYTES) {
      return c.json({ error: '单个导入文档不能超过 30 MB' }, 413);
    }
    const customChapterRegex =
      typeof formData.get('customChapterRegex') === 'string'
        ? (formData.get('customChapterRegex') as string).trim()
        : undefined;

    try {
      const buffer = Buffer.from(await file.arrayBuffer());
      const preview = await parseImportDocument({
        fileName: file.name,
        buffer,
        customChapterRegex: customChapterRegex || undefined,
      });
      return c.json({ preview });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '文档解析失败' }, 400);
    }
  });

  // ===== 导入已有文档（流式硬字节上限 + 卷章总量限制，规范文档统一生成正文与索引） =====
  app.post('/import/confirm', async (c) => {
    const user = c.get('currentUser');
    let rawText: string;
    try {
      rawText = await readBoundedText(
        c.req.raw,
        MAX_IMPORT_CONFIRM_BYTES,
        '导入数据总量过大，请拆分为多本或精简后再导入',
      );
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return c.json({ error: err.message }, 413);
      }
      return c.json({ error: '读取导入数据失败' }, 400);
    }

    let body: unknown;
    try {
      body = JSON.parse(rawText);
    } catch {
      return c.json({ error: '导入数据格式无效' }, 400);
    }

    const parsed = ConfirmImportSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '导入数据有误' }, 400);
    }

    let totalChapters = 0;
    let totalChars = 0;
    for (const v of parsed.data.volumes) {
      totalChapters += v.chapters.length;
      for (const ch of v.chapters) {
        totalChars += ch.contentText.length;
      }
    }
    if (totalChapters === 0) {
      return c.json({ error: '导入文档至少需要包含 1 个有效章节' }, 400);
    }
    if (totalChapters > MAX_IMPORT_CHAPTERS) {
      return c.json({ error: `单次导入最多支持 ${MAX_IMPORT_CHAPTERS} 章` }, 400);
    }
    if (totalChars > MAX_IMPORT_TOTAL_CHARS) {
      return c.json({ error: '导入总字符数超出系统单本上限，请拆分后导入' }, 400);
    }

    const now = new Date().toISOString();
    const workId = generateId();
    const insertedChapterIds: Array<{ id: string; order: number; wordCount: number }> = [];

    sqlite.transaction(() => {
      db.insert(works)
        .values({
          id: workId,
          ownerId: user.id,
          title: parsed.data.title,
          workType: parsed.data.workType,
          pov: parsed.data.pov,
          audience: parsed.data.audience,
          tagsJson: JSON.stringify(parsed.data.tags),
          synopsis: parsed.data.synopsis,
          outlineJson: EMPTY_DOC_JSON,
          outlineText: '',
          status: 'writing',
          totalWords: 0,
          memoryPaused: false,
          createdAt: now,
          updatedAt: now,
        })
        .run();

      let globalChapterIdx = 0;
      parsed.data.volumes.forEach((vol, vIdx) => {
        const volumeId = generateId();
        db.insert(volumes)
          .values({
            id: volumeId,
            workId,
            sortOrder: vIdx + 1,
            title: vol.title,
            outlineJson: EMPTY_DOC_JSON,
            outlineText: '',
            wordCount: 0,
            createdAt: now,
            updatedAt: now,
          })
          .run();

        vol.chapters.forEach((ch, cIdx) => {
          globalChapterIdx += 1;
          const chapterId = generateId();
          // 统一经由规范 Tiptap 文档产出纯文本，确保首次编辑前后空段和缩进完全一致
          const normalized = normalizeRichInput(undefined, ch.contentText);
          const wordCount = countNovelWords(normalized.text);
          const isEarlierCompletedVolume = vIdx < parsed.data.volumes.length - 1;

          db.insert(chapters)
            .values({
              id: chapterId,
              workId,
              volumeId,
              sortOrder: cIdx + 1,
              title: ch.title,
              outlineJson: EMPTY_DOC_JSON,
              outlineText: '',
              contentJson: normalized.docJson,
              contentText: normalized.text,
              wordCount,
              status:
                wordCount > 0
                  ? isEarlierCompletedVolume
                    ? 'done'
                    : 'writing'
                  : 'not_started',
              version: 1,
              createdAt: now,
              updatedAt: now,
            })
            .run();

          syncChapterFts(sqlite, chapterId, workId, ch.title, normalized.text);
          insertedChapterIds.push({ id: chapterId, order: globalChapterIdx, wordCount });
        });
      });

      recalculateWorkWordCounts(sqlite, workId);

      // 导入后在同一个写事务内批量入队记忆任务：近期（靠后）章节优先级更高
      if (parsed.data.enqueueMemory && memoryRunner) {
        enqueueChaptersBatchInTx(
          sqlite,
          workId,
          insertedChapterIds
            .filter((ch) => ch.wordCount >= 50)
            .map((ch) => ({
              chapterId: ch.id,
              targetVersion: 1,
              priority: ch.order,
            })),
        );
      }
    }).immediate();

    if (parsed.data.enqueueMemory && memoryRunner) {
      memoryRunner.notifyEnqueued();
    }

    return c.json({ workId, chapterCount: insertedChapterIds.length }, 201);
  });

  app.post('/:workId/export', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const body = await c.req.json().catch(() => null);
    const parsed = WorkExportRequestSchema.safeParse(body);
    if (!parsed.success) {
      const tooMany = body?.bundleMode === 'per_chapter_zip' &&
        parsed.error.issues.some(issue => issue.path[0] === 'chapterIds' && issue.code === 'too_big');
      return c.json({ error: tooMany ? ZIP_LIMIT_ERROR : '导出参数有误，请检查格式和章节范围' }, 400);
    }
    const { scope, chapterIds = [], format, bundleMode, includeMetadata = scope === 'all' } = parsed.data;
    const requested = new Set(chapterIds);
    if ((scope === 'single' && chapterIds.length !== 1) || (scope === 'selected' && !requested.size)) {
      return c.json({ error: '请选择要导出的章节' }, 400);
    }
    // 在同一读事务内取得作品和目录快照，单章/选章在 SQL 层直接按 chapterIds 过滤避免载入全书正文，排序严格对齐目录（sortOrder -> createdAt -> id）。
    const requestedList = [...requested];
    const snapshot = sqlite.transaction(() => {
      const work = db.select({ title: works.title, synopsis: works.synopsis }).from(works)
        .where(and(eq(works.id, workId), eq(works.ownerId, user.id))).get();
      if (!work) return null;
      const grouped = new Map<string, ExportVolumeInput>();
      const rows = db.select({
        volumeId: volumes.id, volumeTitle: volumes.title, outlineText: volumes.outlineText,
      }).from(volumes).where(eq(volumes.workId, workId))
        .orderBy(asc(volumes.sortOrder), asc(volumes.createdAt), asc(volumes.id)).all();
      for (const row of rows) {
        grouped.set(row.volumeId, {
          title: row.volumeTitle, outlineText: includeMetadata ? row.outlineText : '', chapters: [],
        });
      }
      const chapterWhere =
        scope === 'all'
          ? eq(chapters.workId, workId)
          : and(eq(chapters.workId, workId), inArray(chapters.id, requestedList));
      const chapterRows = db.select({
        id: chapters.id, volumeId: chapters.volumeId, title: chapters.title, contentText: chapters.contentText,
      }).from(chapters).where(chapterWhere)
        .orderBy(asc(chapters.sortOrder), asc(chapters.createdAt), asc(chapters.id)).all();
      for (const row of chapterRows) {
        grouped.get(row.volumeId)?.chapters.push({ title: row.title, contentText: row.contentText });
      }
      return {
        title: work.title, authorName: includeMetadata ? user.displayName : '',
        synopsis: includeMetadata ? work.synopsis : '',
        volumes: [...grouped.values()].filter(volume => volume.chapters.length),
      };
    })();
    if (!snapshot) return c.json({ error: '作品不存在或无访问权限' }, 404);
    const selected = snapshot.volumes.flatMap(volume => volume.chapters);
    if (scope !== 'all' && selected.length !== requested.size) {
      return c.json({ error: '部分章节不存在或不属于当前作品' }, 404);
    }
    if (!selected.length) return c.json({ error: '该作品暂无可导出的章节' }, 400);
    const name = `《${snapshot.title}》`;
    const selection = `-精选${selected.length}章`;
    const singleFile = (chapter: ExportChapterInput) =>
      format === 'txt'
        ? buildSingleChapterTxt(chapter)
        : buildSingleChapterDocxBuffer(
            chapter,
            { creator: user.displayName },
            { signal: c.req.raw.signal },
          );
    try {
      if (scope === 'single') {
        const chapter = selected[0]!;
        return downloadExport(await singleFile(chapter), `${name}-${chapter.title}`, format);
      }
      if (bundleMode === 'per_chapter_zip') {
        if (selected.length > 500) return c.json({ error: ZIP_LIMIT_ERROR }, 400);
        const zipBuffer = await buildPerChapterZipBuffer(
          selected,
          format,
          { creator: user.displayName },
          { signal: c.req.raw.signal },
        );
        return downloadExport(zipBuffer, name + (scope === 'all' ? '-全书分章' : selection), 'zip');
      }
      if (selected.length === 1 && !includeMetadata) {
        const chapter = selected[0]!;
        return downloadExport(await singleFile(chapter), `${name}-${chapter.title}`, format);
      }
      const file =
        format === 'txt'
          ? buildWorkTxt(snapshot)
          : await buildWorkDocxBuffer(snapshot, { signal: c.req.raw.signal });
      return downloadExport(file, name + (scope === 'all' ? '' : selection), format);
    } catch (err) {
      if (err instanceof ExportQueueBusyError) {
        return c.json({ error: err.message }, 503);
      }
      throw err;
    }
  });

  // ===== 作品完整详情（工作台初始加载） =====
  app.get('/:workId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const work = ensureOwnedWork(db, workId, user.id);
    if (!work) return c.json({ error: '作品不存在或无访问权限' }, 404);

    const volumeRows = db
      .select()
      .from(volumes)
      .where(eq(volumes.workId, workId))
      .orderBy(asc(volumes.sortOrder), asc(volumes.createdAt), asc(volumes.id))
      .all();

    // 严格列投影：排除 content_json / content_text / outline_json，杜绝将 18MB 整书正文读入 V8 再丢弃
    const chapterRows = db
      .select({
        id: chapters.id,
        workId: chapters.workId,
        volumeId: chapters.volumeId,
        sortOrder: chapters.sortOrder,
        title: chapters.title,
        outlineText: chapters.outlineText,
        wordCount: chapters.wordCount,
        status: chapters.status,
        version: chapters.version,
        contentVersion: chapters.contentVersion,
        updatedAt: chapters.updatedAt,
      })
      .from(chapters)
      .where(eq(chapters.workId, workId))
      .orderBy(asc(chapters.sortOrder), asc(chapters.createdAt), asc(chapters.id))
      .all();

    const memRows = db
      .select({
        chapterId: chapterMemories.chapterId,
        isLocked: chapterMemories.isLocked,
        sourceVersion: chapterMemories.sourceVersion,
      })
      .from(chapterMemories)
      .where(eq(chapterMemories.workId, workId))
      .all();
    const memMap = new Map(
      memRows.map((m) => [
        m.chapterId,
        { isLocked: Boolean(m.isLocked), sourceVersion: m.sourceVersion },
      ]),
    );

    const charRows = db
      .select()
      .from(characters)
      .where(eq(characters.workId, workId))
      .orderBy(asc(characters.sortOrder), asc(characters.createdAt))
      .all();

    const worldRows = db
      .select()
      .from(worldSettings)
      .where(eq(worldSettings.workId, workId))
      .orderBy(asc(worldSettings.sortOrder), asc(worldSettings.createdAt))
      .all();

    const inspRows = db
      .select()
      .from(inspirations)
      .where(eq(inspirations.workId, workId))
      .orderBy(desc(inspirations.updatedAt))
      .all();

    const latestSub = db
      .select({ status: submissions.status })
      .from(submissions)
      .where(and(eq(submissions.workId, workId), ne(submissions.status, 'preparing')))
      .orderBy(desc(submissions.createdAt))
      .limit(1)
      .get();

    const chapterCountByVol = new Map<string, number>();
    for (const ch of chapterRows) {
      chapterCountByVol.set(ch.volumeId, (chapterCountByVol.get(ch.volumeId) ?? 0) + 1);
    }

    const detailCoverFb = getWorkCoverFeedback(config.coversDir, work.id);
    const detail: WorkDetailDTO = {
      id: work.id,
      ...loadChatActivity(user.id, work.id).get(work.id),
      ownerId: work.ownerId,
      title: work.title,
      workType: work.workType === 'short' ? 'short' : 'long',
      pov: work.pov as WorkDetailDTO['pov'],
      audience: work.audience as WorkDetailDTO['audience'],
      tags: safeParseStringArray(work.tagsJson),
      synopsis: work.synopsis,
      outlineJson: work.outlineJson,
      outlineText: work.outlineText,
      status: work.status as WorkDetailDTO['status'],
      totalWords: work.totalWords,
      chapterCount: chapterRows.length,
      volumeCount: volumeRows.length,
      hasOutline: Boolean(work.outlineText.trim()),
      coverUrl: buildCoverUrl(work.id, work.coverImageFile, work.coverUpdatedAt),
      coverGenerating: isWorkCoverGenerating(config.coversDir, work.id),
      coverError: detailCoverFb.error,
      coverNotice: detailCoverFb.notice,
      latestSubmissionStatus: (latestSub?.status as WorkDetailDTO['latestSubmissionStatus']) ?? null,
      createdAt: work.createdAt,
      updatedAt: work.updatedAt,
      volumes: volumeRows.map(
        (v): VolumeDTO => ({
          id: v.id,
          workId: v.workId,
          sortOrder: v.sortOrder,
          title: v.title,
          outlineJson: v.outlineJson,
          outlineText: v.outlineText,
          wordCount: v.wordCount,
          chapterCount: chapterCountByVol.get(v.id) ?? 0,
          createdAt: v.createdAt,
          updatedAt: v.updatedAt,
        }),
      ),
      chapters: chapterRows.map((ch): ChapterSummaryDTO => {
        const mem = memMap.get(ch.id);
        const freshMemory = Boolean(mem && (mem.isLocked || mem.sourceVersion === ch.contentVersion));
        return {
          id: ch.id,
          workId: ch.workId,
          volumeId: ch.volumeId,
          sortOrder: ch.sortOrder,
          title: ch.title,
          outlineText: ch.outlineText,
          wordCount: ch.wordCount,
          status: ch.status as ChapterSummaryDTO['status'],
          version: ch.version,
          hasMemory: freshMemory,
          memoryLocked: Boolean(mem?.isLocked),
          updatedAt: ch.updatedAt,
        };
      }),
      characters: charRows.map(
        (ch): CharacterDTO => ({
          id: ch.id,
          workId: ch.workId,
          name: ch.name,
          aliases: safeParseStringArray(ch.aliasesJson),
          roleType: ch.roleType,
          profileJson: ch.profileJson,
          profileText: ch.profileText,
          currentStateText: ch.currentStateText,
          sortOrder: ch.sortOrder,
          createdAt: ch.createdAt,
          updatedAt: ch.updatedAt,
        }),
      ),
      worldSettings: worldRows.map(
        (ws): WorldSettingDTO => ({
          id: ws.id,
          workId: ws.workId,
          category: ws.category,
          title: ws.title,
          contentJson: ws.contentJson,
          contentText: ws.contentText,
          sortOrder: ws.sortOrder,
          createdAt: ws.createdAt,
          updatedAt: ws.updatedAt,
        }),
      ),
      inspirations: inspRows.map(
        (ins): InspirationDTO => ({
          id: ins.id,
          workId: ins.workId,
          title: ins.title,
          contentJson: ins.contentJson,
          contentText: ins.contentText,
          createdAt: ins.createdAt,
          updatedAt: ins.updatedAt,
        }),
      ),
    };

    const coverGenEnabled = Boolean(readImageGenRuntimePlan(db, config));
    let initialChapter: ChapterDTO | null = null;
    if (c.req.query('includeInitialChapter') === '1') {
      const requestedId = c.req.query('initialChapterId')?.trim();
      const targetId =
        (requestedId && chapterRows.some((ch) => ch.id === requestedId) ? requestedId : null) ??
        chapterRows[0]?.id ??
        null;
      if (targetId) {
        const chRow = db
          .select()
          .from(chapters)
          .where(and(eq(chapters.id, targetId), eq(chapters.workId, workId)))
          .get();
        if (chRow) {
          const mem = memMap.get(chRow.id);
          const freshMemory = Boolean(mem && (mem.isLocked || mem.sourceVersion === chRow.contentVersion));
          initialChapter = toChapterDTO(
            chRow,
            freshMemory ? { isLocked: Boolean(mem?.isLocked) } : undefined,
          );
        }
      }
    }
    return c.json(
      initialChapter ? { work: detail, coverGenEnabled, initialChapter } : { work: detail, coverGenEnabled },
    );
  });

  // ===== 轻量封面状态轮询接口（仅投影封面列，不读正文/大纲/卷章；统一规范路径 /cover/status） =====
  app.get('/:workId/cover/status', (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const work = db
      .select({
        id: works.id,
        coverImageFile: works.coverImageFile,
        coverUpdatedAt: works.coverUpdatedAt,
      })
      .from(works)
      .where(and(eq(works.id, workId), eq(works.ownerId, user.id)))
      .get();
    if (!work) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    // 注：coverGenerating / coverError / coverNotice 沿用当前进程内状态表，反映本槽位生图进度
    const fb = getWorkCoverFeedback(config.coversDir, work.id);
    const statusDto: WorkCoverStatusDTO = {
      coverUrl: buildCoverUrl(work.id, work.coverImageFile, work.coverUpdatedAt),
      coverGenerating: isWorkCoverGenerating(config.coversDir, work.id),
      coverError: fb.error,
      coverNotice: fb.notice,
    };
    return c.json(statusDto);
  });

  // ===== 读取/下载作品封面图 =====
  app.get('/:workId/cover', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const work = db
      .select({
        id: works.id,
        title: works.title,
        coverImageFile: works.coverImageFile,
      })
      .from(works)
      .where(and(eq(works.id, workId), eq(works.ownerId, user.id)))
      .get();
    if (!work || !work.coverImageFile) {
      return c.json({ error: '该作品尚未生成封面' }, 404);
    }

    const isDownload = c.req.query('download') === '1';
    const variant = isDownload ? 'original' : parseCoverVariant(c.req.query('size'));
    const file = await readCoverImageVariant(config.coversDir, work.coverImageFile, variant);
    if (!file) {
      return c.json({ error: '封面文件不存在' }, 404);
    }

    const lastModified = new Date(Math.floor(file.mtimeMs / 1000) * 1000).toUTCString();
    const ifNoneMatch = c.req.header('if-none-match');
    const ifModifiedSince = c.req.header('if-modified-since');
    const etagMatched = Boolean(
      ifNoneMatch &&
        ifNoneMatch
          .split(',')
          .some((tag) => tag.trim().replace(/^W\//, '') === file.etag),
    );
    const modifiedSinceMatched =
      !ifNoneMatch &&
      Boolean(ifModifiedSince) &&
      Number.isFinite(Date.parse(ifModifiedSince!)) &&
      Math.floor(file.mtimeMs / 1000) * 1000 <= Date.parse(ifModifiedSince!);

    if (!isDownload && (etagMatched || modifiedSinceMatched)) {
      return new Response(null, {
        status: 304,
        headers: {
          ETag: file.etag,
          'Last-Modified': lastModified,
          'Cache-Control': 'private, max-age=31536000, immutable',
        },
      });
    }

    const headers: Record<string, string> = {
      'Content-Type': file.mime,
      'Content-Length': String(file.bytes.length),
      ETag: file.etag,
      'Last-Modified': lastModified,
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    };
    if (isDownload) {
      const safeTitle = work.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'novel';
      headers['Content-Disposition'] =
        `attachment; filename="cover.${file.ext}"; filename*=UTF-8''${encodeURIComponent(`${safeTitle}-封面.${file.ext}`)}`;
    }
    return new Response(new Uint8Array(file.bytes), { status: 200, headers });
  });

  // ===== 专门根据作品大纲与设定生成封面（默认后台异步执行，关闭弹窗不中断） =====
  app.post('/:workId/cover/generate', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    if (!readImageGenRuntimePlan(db, config)) {
      return c.json(
        {
          error: '尚未启用封面生图接口，请先由管理员在「后台配置 → 封面生图」填入生图接口与模型',
        },
        400,
      );
    }

    if (c.req.query('wait') === '1') {
      try {
        const result = await generateCoverForWork({ db, config, workId, drainController });
        return c.json({
          coverUrl: result.coverUrl,
          coverUpdatedAt: result.coverUpdatedAt,
          usedSlot: result.usedSlot,
          usedModel: result.usedModel,
          fallbackNotice: result.fallbackNotice,
        });
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : '';
        const friendly =
          rawMsg && /[\u4e00-\u9fa5]/.test(rawMsg) ? rawMsg : formatUpstreamErrorMessage(err);
        return c.json({ error: friendly }, 502);
      }
    }

    try {
      const started = startCoverGenerationBackground({ db, config, workId, drainController });
      return c.json(
        {
          ok: true,
          coverGenerating: started.coverGenerating,
          alreadyRunning: started.alreadyRunning,
        },
        202,
      );
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : '';
      return c.json({ error: rawMsg || '启动封面生成失败' }, 400);
    }
  });

  // ===== 更新作品详情与总纲 =====
  app.patch('/:workId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = UpdateWorkSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '作品信息不合法' }, 400);
    }

    const tx = sqlite
      .transaction(() => {
        const existing = db
          .select()
          .from(works)
          .where(and(eq(works.id, workId), eq(works.ownerId, user.id)))
          .get();
        if (!existing) return { kind: 'not_found' as const };
        if (
          parsed.data.expectedOutlineJson !== undefined &&
          existing.outlineJson !== parsed.data.expectedOutlineJson
        ) {
          return { kind: 'conflict' as const, updatedAt: existing.updatedAt };
        }
        const nextUpdatedAt = nextMonotonicIso(existing.updatedAt);
        const updates: Partial<typeof works.$inferInsert> = {
          updatedAt: nextUpdatedAt,
        };
        if (parsed.data.title !== undefined) updates.title = parsed.data.title;
        if (parsed.data.workType !== undefined) updates.workType = parsed.data.workType;
        if (parsed.data.pov !== undefined) updates.pov = parsed.data.pov;
        if (parsed.data.audience !== undefined) updates.audience = parsed.data.audience;
        if (parsed.data.tags !== undefined) updates.tagsJson = JSON.stringify(parsed.data.tags);
        if (parsed.data.synopsis !== undefined) updates.synopsis = parsed.data.synopsis;
        if (parsed.data.status !== undefined) updates.status = parsed.data.status;
        if (parsed.data.outlineJson !== undefined || parsed.data.outlineText !== undefined) {
          const normalized = normalizeRichInput(parsed.data.outlineJson, parsed.data.outlineText);
          updates.outlineJson = normalized.docJson;
          updates.outlineText = normalized.text;
        }
        db.update(works).set(updates).where(eq(works.id, workId)).run();
        return { kind: 'ok' as const, updatedAt: nextUpdatedAt };
      })
      .immediate();

    if (tx.kind === 'not_found') return c.json({ error: '作品不存在或无访问权限' }, 404);
    if (tx.kind === 'conflict') {
      return c.json(
        {
          error: '本书总纲已在其他位置更新，为避免覆盖已暂停保存，请先刷新获取最新版',
          code: 'VERSION_CONFLICT',
          updatedAt: tx.updatedAt,
        },
        409,
      );
    }

    // 封面仅由作者手动点击「生成封面」触发，保存作品信息或总纲绝不自动生图
    return c.json({ ok: true, updatedAt: tx.updatedAt, autoCoverTriggered: false });
  });

  // 删除作品时同步清理 FTS 索引及对应交稿归档文件（避免遗留无主文件）
  app.delete('/:workId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const work = db
      .select({ id: works.id, coverImageFile: works.coverImageFile })
      .from(works)
      .where(and(eq(works.id, workId), eq(works.ownerId, user.id)))
      .get();
    if (!work) return c.json({ error: '作品不存在或无访问权限' }, 404);

    const deletedFiles = sqlite
      .transaction(() => {
        chatRunManager.reconcileStaleRuns();
        if (chatRunManager.workBusy(workId)) return null;
        const ids = db
          .select({ id: submissions.id })
          .from(submissions)
          .where(eq(submissions.workId, workId))
          .all()
          .map((s) => s.id);
        const attachFiles = db
          .select({ filePath: chatAttachments.filePath })
          .from(chatAttachments)
          .where(eq(chatAttachments.workId, workId))
          .all()
          .map((a) => a.filePath)
          .filter(Boolean);
        deleteWorkFts(sqlite, workId);
        db.delete(works).where(eq(works.id, workId)).run();
        return { subIds: ids, attachFiles };
      })
      .immediate();

    if (!deletedFiles) {
      return c.json({ error: '小豹正在后台创作这部作品，请先停止后再删除' }, 409);
    }
    const root = path.resolve(config.exportsDir);
    for (const sid of deletedFiles.subIds) {
      const archiveDir = path.join(root, crypto.createHash('sha256').update(sid).digest('hex'));
      if (archiveDir.startsWith(root + path.sep) && fs.existsSync(archiveDir)) {
        fs.rmSync(archiveDir, { recursive: true, force: true });
      }
    }
    for (const relPath of deletedFiles.attachFiles) {
      deleteImageAttachmentFile(config.attachmentsDir, relPath);
    }
    clearWorkCoverFeedback(config.coversDir, workId);
    if (work.coverImageFile) {
      deleteCoverImageFile(config.coversDir, work.coverImageFile);
    }

    return c.json({ ok: true });
  });

  // ===== 卷管理 =====
  app.post('/:workId/volumes', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = CreateVolumeSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '卷参数有误' }, 400);
    }

    const maxRow = sqlite
      .prepare(`SELECT COALESCE(MAX(sort_order), 0) as maxOrder FROM volumes WHERE work_id = ?`)
      .get(workId) as { maxOrder: number };

    const normalized = normalizeRichInput(parsed.data.outlineJson, parsed.data.outlineText);
    const now = new Date().toISOString();
    const id = generateId();

    db.insert(volumes)
      .values({
        id,
        workId,
        sortOrder: maxRow.maxOrder + 1,
        title: parsed.data.title,
        outlineJson: normalized.docJson,
        outlineText: normalized.text,
        wordCount: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const created = db.select().from(volumes).where(eq(volumes.id, id)).get();
    return c.json(
      {
        volume: created
          ? ({
              ...created,
              chapterCount: 0,
            } satisfies VolumeDTO)
          : null,
      },
      201,
    );
  });

  app.patch('/:workId/volumes/:volumeId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const volumeId = c.req.param('volumeId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = UpdateVolumeSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '分卷更新参数有误' }, 400);
    }

    const tx = sqlite
      .transaction(() => {
        const existing = db
          .select()
          .from(volumes)
          .where(and(eq(volumes.id, volumeId), eq(volumes.workId, workId)))
          .get();
        if (!existing) return { kind: 'not_found' as const };
        if (
          parsed.data.expectedUpdatedAt !== undefined &&
          existing.updatedAt !== parsed.data.expectedUpdatedAt
        ) {
          return { kind: 'conflict' as const, updatedAt: existing.updatedAt };
        }
        const nextUpdatedAt = nextMonotonicIso(existing.updatedAt);
        const updates: Partial<typeof volumes.$inferInsert> = {
          updatedAt: nextUpdatedAt,
        };
        if (parsed.data.title !== undefined) updates.title = parsed.data.title;
        if (parsed.data.sortOrder !== undefined) updates.sortOrder = parsed.data.sortOrder;
        if (parsed.data.outlineJson !== undefined || parsed.data.outlineText !== undefined) {
          const normalized = normalizeRichInput(parsed.data.outlineJson, parsed.data.outlineText);
          updates.outlineJson = normalized.docJson;
          updates.outlineText = normalized.text;
        }
        db.update(volumes).set(updates).where(eq(volumes.id, volumeId)).run();
        return { kind: 'ok' as const, updatedAt: nextUpdatedAt };
      })
      .immediate();

    if (tx.kind === 'not_found') return c.json({ error: '分卷不存在' }, 404);
    if (tx.kind === 'conflict') {
      return c.json(
        {
          error: '该分卷已在其他位置更新，为避免覆盖已暂停保存，请先刷新获取最新版',
          code: 'VERSION_CONFLICT',
          updatedAt: tx.updatedAt,
        },
        409,
      );
    }
    return c.json({ ok: true, updatedAt: tx.updatedAt });
  });

  app.delete('/:workId/volumes/:volumeId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const volumeId = c.req.param('volumeId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    // 将卷内章节查询与 FTS/记忆清理全部纳入同一 .immediate() 写事务，杜绝并发建章遗留跨槽 FTS 孤儿
    sqlite
      .transaction(() => {
        const chList = db
          .select({ id: chapters.id })
          .from(chapters)
          .where(and(eq(chapters.workId, workId), eq(chapters.volumeId, volumeId)))
          .all();
        for (const ch of chList) {
          reconcileDeletedChapterMemory(sqlite, workId, ch.id, volumeId);
          deleteChapterFts(sqlite, ch.id);
        }
        db.delete(volumes)
          .where(and(eq(volumes.id, volumeId), eq(volumes.workId, workId)))
          .run();
        recalculateWorkWordCounts(sqlite, workId);
      })
      .immediate();

    return c.json({ ok: true });
  });

  // ===== 章节管理（SQL 级原子乐观锁、同作品卷校验、快照、记忆刷新） =====
  app.post('/:workId/chapters', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = CreateChapterSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '章节参数有误' }, 400);
    }

    const vol = db
      .select({ id: volumes.id })
      .from(volumes)
      .where(and(eq(volumes.id, parsed.data.volumeId), eq(volumes.workId, workId)))
      .get();
    if (!vol) return c.json({ error: '所属分卷不存在或不属于当前作品' }, 400);

    const outline = normalizeRichInput(parsed.data.outlineJson, parsed.data.outlineText);
    const content = normalizeRichInput(parsed.data.contentJson, parsed.data.contentText);
    const wordCount = countNovelWords(content.text);
    const now = new Date().toISOString();
    const id = generateId();

    const enqueued = sqlite
      .transaction(() => {
        const maxRow = sqlite
          .prepare(`SELECT COALESCE(MAX(sort_order), 0) as maxOrder FROM chapters WHERE volume_id = ?`)
          .get(parsed.data.volumeId) as { maxOrder: number };

        db.insert(chapters)
          .values({
            id,
            workId,
            volumeId: parsed.data.volumeId,
            sortOrder: maxRow.maxOrder + 1,
            title: parsed.data.title,
            outlineJson: outline.docJson,
            outlineText: outline.text,
            contentJson: content.docJson,
            contentText: content.text,
            wordCount,
            status: wordCount > 0 ? 'writing' : 'not_started',
            version: 1,
            createdAt: now,
            updatedAt: now,
          })
          .run();

        syncChapterFts(sqlite, id, workId, parsed.data.title, content.text);
        recalculateWorkWordCounts(sqlite, workId);
        if (wordCount >= 50 && memoryRunner) {
          return enqueueChapterInTx(sqlite, workId, id, 1, 1000);
        }
        return false;
      })
      .immediate();

    if (enqueued && memoryRunner) {
      memoryRunner.notifyEnqueued();
    }

    const created = db.select().from(chapters).where(eq(chapters.id, id)).get();
    return c.json({ chapter: created ? toChapterDTO(created) : null }, 201);
  });

  app.get('/:workId/chapters/:chapterId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const chapterId = c.req.param('chapterId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const ch = db
      .select()
      .from(chapters)
      .where(and(eq(chapters.id, chapterId), eq(chapters.workId, workId)))
      .get();
    if (!ch) return c.json({ error: '章节不存在' }, 404);

    const mem = db
      .select({ isLocked: chapterMemories.isLocked, sourceVersion: chapterMemories.sourceVersion })
      .from(chapterMemories)
      .where(eq(chapterMemories.chapterId, chapterId))
      .get();
    const hasFreshMem = Boolean(mem && (mem.isLocked || mem.sourceVersion === ch.contentVersion));

    return c.json({
      chapter: toChapterDTO(
        ch,
        hasFreshMem && mem ? { isLocked: Boolean(mem.isLocked) } : undefined,
      ),
    });
  });

  // 批量读取多章内容（SQL IN 精确过滤，绝不读全书；保留 10 项上限、去重与稳定响应顺序）
  app.get('/:workId/chapters-batch', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const rawIds = (c.req.query('ids') || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 10);
    if (rawIds.length === 0) return c.json({ chapters: [] });

    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const id of rawIds) {
      if (!seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }

    const matchedRows = db
      .select()
      .from(chapters)
      .where(and(eq(chapters.workId, workId), inArray(chapters.id, uniqueIds)))
      .all();

    const byId = new Map(matchedRows.map((r) => [r.id, r]));
    const ordered = uniqueIds
      .map((id) => byId.get(id))
      .filter((r): r is typeof chapters.$inferSelect => Boolean(r));

    return c.json({ chapters: ordered.map((r) => toChapterDTO(r)) });
  });

  app.patch('/:workId/chapters/:chapterId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const chapterId = c.req.param('chapterId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    // 先异步解析请求体，再进入写事务执行原子读取与条件更新
    const body = await c.req.json().catch(() => null);
    const parsed = UpdateChapterSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '章节保存参数有误' }, 400);
    }

    const now = new Date().toISOString();

    const txResult = sqlite.transaction(() => {
      const existing = db
        .select()
        .from(chapters)
        .where(and(eq(chapters.id, chapterId), eq(chapters.workId, workId)))
        .get();
      if (!existing) return { kind: 'not_found' as const };

      // 校验目标分卷归属同一作品（防止跨作品移动章节导致串书与漏稿）
      if (parsed.data.volumeId !== undefined && parsed.data.volumeId !== existing.volumeId) {
        const targetVol = db
          .select({ id: volumes.id })
          .from(volumes)
          .where(and(eq(volumes.id, parsed.data.volumeId), eq(volumes.workId, workId)))
          .get();
        if (!targetVol) {
          return { kind: 'invalid_volume' as const };
        }
      }

      if (
        parsed.data.expectedVersion !== undefined &&
        parsed.data.expectedVersion !== existing.version
      ) {
        return {
          kind: 'conflict' as const,
          currentVersion: existing.version,
          currentContentJson: existing.contentJson,
          currentContentText: existing.contentText,
        };
      }

      const nextTitle = parsed.data.title ?? existing.title;
      const nextVolumeId = parsed.data.volumeId ?? existing.volumeId;
      let nextContentJson = existing.contentJson;
      let nextContentText = existing.contentText;
      let nextWordCount = existing.wordCount;
      let contentChanged = false;

      if (parsed.data.contentJson !== undefined || parsed.data.contentText !== undefined) {
        const normalized = normalizeRichInput(parsed.data.contentJson, parsed.data.contentText);
        nextContentJson = normalized.docJson;
        nextContentText = normalized.text;
        nextWordCount = countNovelWords(nextContentText);
        contentChanged = nextContentText !== existing.contentText;
      }

      let nextOutlineJson = existing.outlineJson;
      let nextOutlineText = existing.outlineText;
      if (parsed.data.outlineJson !== undefined || parsed.data.outlineText !== undefined) {
        const normalized = normalizeRichInput(parsed.data.outlineJson, parsed.data.outlineText);
        nextOutlineJson = normalized.docJson;
        nextOutlineText = normalized.text;
      }

      const nextStatus =
        parsed.data.status ??
        (nextWordCount > 0 && existing.status === 'not_started' ? 'writing' : existing.status);
      const nextSortOrder = parsed.data.sortOrder ?? existing.sortOrder;

      const nextContentVersion = contentChanged
        ? existing.contentVersion + 1
        : existing.contentVersion;

      // 在 SQL 层按 (id, work_id, version) 原子条件更新；正文独立版本号 content_version 仅在正文实质变化时递增
      const updateInfo = sqlite
        .prepare(
          `UPDATE chapters
           SET volume_id = ?, title = ?, outline_json = ?, outline_text = ?,
               content_json = ?, content_text = ?, word_count = ?, status = ?,
               sort_order = ?, version = version + 1, content_version = ?, updated_at = ?
           WHERE id = ? AND work_id = ? AND version = ?`,
        )
        .run(
          nextVolumeId,
          nextTitle,
          nextOutlineJson,
          nextOutlineText,
          nextContentJson,
          nextContentText,
          nextWordCount,
          nextStatus,
          nextSortOrder,
          nextContentVersion,
          now,
          chapterId,
          workId,
          existing.version,
        );

      if (updateInfo.changes !== 1) {
        const fresh = db
          .select()
          .from(chapters)
          .where(and(eq(chapters.id, chapterId), eq(chapters.workId, workId)))
          .get();
        return {
          kind: 'conflict' as const,
          currentVersion: fresh?.version ?? existing.version,
          currentContentJson: fresh?.contentJson ?? existing.contentJson,
          currentContentText: fresh?.contentText ?? existing.contentText,
        };
      }

      // 若正文实质改动、跨卷移动或同卷调整章序，使受影响分卷的未锁定自动卷摘要失效（待下次提炼重算）
      if (contentChanged || nextVolumeId !== existing.volumeId || nextSortOrder !== existing.sortOrder) {
        sqlite
          .prepare(`DELETE FROM volume_memories WHERE work_id = ? AND volume_id = ? AND is_locked = 0`)
          .run(workId, existing.volumeId);
        if (nextVolumeId !== existing.volumeId) {
          sqlite
            .prepare(`DELETE FROM volume_memories WHERE work_id = ? AND volume_id = ? AND is_locked = 0`)
            .run(workId, nextVolumeId);
        }
      }

      // 仅在版本校验通过并成功更新后写入修订快照、维护索引与统计
      if (parsed.data.saveRevisionReason) {
        db.insert(chapterRevisions)
          .values({
            id: generateId(),
            chapterId,
            version: existing.version,
            reason: parsed.data.saveRevisionReason,
            contentJson: existing.contentJson,
            contentText: existing.contentText,
            wordCount: existing.wordCount,
            createdAt: now,
          })
          .run();

        sqlite
          .prepare(
            `DELETE FROM chapter_revisions
             WHERE chapter_id = ? AND id NOT IN (
               SELECT id FROM chapter_revisions WHERE chapter_id = ? ORDER BY created_at DESC LIMIT 25
             )`,
          )
          .run(chapterId, chapterId);
      }

      // 仅在标题或正文发生实质变化时同步 FTS5 索引
      if (nextTitle !== existing.title || contentChanged) {
        syncChapterFts(sqlite, chapterId, workId, nextTitle, nextContentText);
      }

      // 同卷编辑执行精确增量字数更新（已对账且无负值漂移时）；跨卷移动直接全量重算
      const totalWords =
        nextVolumeId === existing.volumeId
          ? updateSameVolumeWordCountsIncremental(
              sqlite,
              workId,
              nextVolumeId,
              nextWordCount - existing.wordCount,
              now,
            )
          : recalculateWorkWordCounts(sqlite, workId);

      // 在同一写事务内入队记忆任务（只要正文实质变化或显式触发且满 50 字）
      let memoryEnqueued = false;
      if (
        memoryRunner &&
        nextWordCount >= 50 &&
        (parsed.data.triggerMemory || contentChanged)
      ) {
        memoryEnqueued = enqueueChapterInTx(sqlite, workId, chapterId, nextContentVersion, 1000);
      }

      const updated = db.select().from(chapters).where(eq(chapters.id, chapterId)).get()!;

      return {
        kind: 'ok' as const,
        updated,
        totalWords,
        memoryEnqueued,
      };
    }).immediate();

    if (txResult.kind === 'not_found') return c.json({ error: '章节不存在' }, 404);
    if (txResult.kind === 'invalid_volume') {
      return c.json({ error: '目标分卷不存在或不属于当前作品' }, 400);
    }
    if (txResult.kind === 'conflict') {
      return c.json(
        {
          error: '本章已在其他页面更新，为避免覆盖已暂停保存，请先刷新获取最新版',
          code: 'VERSION_CONFLICT',
          currentVersion: txResult.currentVersion,
          currentContentJson: txResult.currentContentJson,
          currentContentText: txResult.currentContentText,
        },
        409,
      );
    }

    if (txResult.memoryEnqueued && memoryRunner) {
      memoryRunner.notifyEnqueued();
    }

    return c.json({
      chapter: toChapterDTO(txResult.updated),
      workTotalWords: txResult.totalWords,
    });
  });

  app.delete('/:workId/chapters/:chapterId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const chapterId = c.req.param('chapterId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    sqlite.transaction(() => {
      const existing = db
        .select({ id: chapters.id, volumeId: chapters.volumeId })
        .from(chapters)
        .where(and(eq(chapters.id, chapterId), eq(chapters.workId, workId)))
        .get();
      if (!existing) return;

      reconcileDeletedChapterMemory(sqlite, workId, chapterId, existing.volumeId);
      deleteChapterFts(sqlite, chapterId);
      db.delete(chapters)
        .where(and(eq(chapters.id, chapterId), eq(chapters.workId, workId)))
        .run();
      recalculateWorkWordCounts(sqlite, workId);
    }).immediate();

    return c.json({ ok: true });
  });

  // ===== 章节历史版本查看与原子恢复 =====
  app.get('/:workId/chapters/:chapterId/revisions', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const chapterId = c.req.param('chapterId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    // 联合校验章节归属当前作品，防止跨账号或同账号跨作品越权读取他人章节历史元数据
    const ownedChapter = db
      .select({ id: chapters.id })
      .from(chapters)
      .where(and(eq(chapters.id, chapterId), eq(chapters.workId, workId)))
      .get();
    if (!ownedChapter) {
      return c.json({ error: '章节不存在或无访问权限' }, 404);
    }

    // 精确列投影：排除大字段 content_json / content_text
    const rows = db
      .select({
        id: chapterRevisions.id,
        chapterId: chapterRevisions.chapterId,
        version: chapterRevisions.version,
        reason: chapterRevisions.reason,
        wordCount: chapterRevisions.wordCount,
        createdAt: chapterRevisions.createdAt,
      })
      .from(chapterRevisions)
      .where(eq(chapterRevisions.chapterId, chapterId))
      .orderBy(desc(chapterRevisions.createdAt))
      .all();

    const revisions: ChapterRevisionDTO[] = rows.map((r) => ({
      id: r.id,
      chapterId: r.chapterId,
      version: r.version,
      reason: r.reason,
      wordCount: r.wordCount,
      createdAt: r.createdAt,
    }));

    return c.json({ revisions });
  });

  app.post('/:workId/chapters/:chapterId/revisions/:revisionId/restore', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const chapterId = c.req.param('chapterId');
    const revisionId = c.req.param('revisionId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    // 严格校验可选请求体：有请求体但 JSON 非法或 expectedVersion 无效时必须拒绝（400），绝不静默跳过版本检查
    const rawBody = (await c.req.text()).trim();
    let expectedVersion: number | undefined;
    if (rawBody.length > 0) {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        return c.json({ error: '恢复历史版本的请求参数不是合法 JSON' }, 400);
      }
      const parsed = RestoreRevisionSchema.safeParse(parsedJson);
      if (!parsed.success) {
        return c.json({ error: parsed.error.issues[0]?.message || '恢复版本号参数无效' }, 400);
      }
      expectedVersion = parsed.data.expectedVersion;
    }
    const now = new Date().toISOString();

    const tx = sqlite.transaction(() => {
      const ch = db
        .select()
        .from(chapters)
        .where(and(eq(chapters.id, chapterId), eq(chapters.workId, workId)))
        .get();
      if (!ch) return { kind: 'not_found' as const };

      if (expectedVersion !== undefined && expectedVersion !== ch.version) {
        return { kind: 'conflict' as const, currentVersion: ch.version };
      }

      const rev = db
        .select()
        .from(chapterRevisions)
        .where(and(eq(chapterRevisions.id, revisionId), eq(chapterRevisions.chapterId, chapterId)))
        .get();
      if (!rev) return { kind: 'rev_not_found' as const };

      const contentChanged = rev.contentText !== ch.contentText;
      const nextContentVersion = contentChanged ? ch.contentVersion + 1 : ch.contentVersion;

      const upd = sqlite
        .prepare(
          `UPDATE chapters
           SET content_json = ?, content_text = ?, word_count = ?,
               version = version + 1, content_version = ?, updated_at = ?
           WHERE id = ? AND work_id = ? AND version = ?`,
        )
        .run(
          rev.contentJson,
          rev.contentText,
          rev.wordCount,
          nextContentVersion,
          now,
          chapterId,
          workId,
          ch.version,
        );
      if (upd.changes !== 1) {
        return { kind: 'conflict' as const, currentVersion: ch.version };
      }

      if (contentChanged) {
        sqlite
          .prepare(`DELETE FROM volume_memories WHERE work_id = ? AND volume_id = ? AND is_locked = 0`)
          .run(workId, ch.volumeId);
      }

      db.insert(chapterRevisions)
        .values({
          id: generateId(),
          chapterId,
          version: ch.version,
          reason: '恢复历史版本前自动备份',
          contentJson: ch.contentJson,
          contentText: ch.contentText,
          wordCount: ch.wordCount,
          createdAt: now,
        })
        .run();

      syncChapterFts(sqlite, chapterId, workId, ch.title, rev.contentText);
      const totalWords = recalculateWorkWordCounts(sqlite, workId);
      const updated = db.select().from(chapters).where(eq(chapters.id, chapterId)).get()!;
      const memoryEnqueued =
        memoryRunner && updated.wordCount >= 50
          ? enqueueChapterInTx(sqlite, workId, chapterId, nextContentVersion, 1000)
          : false;
      return { kind: 'ok' as const, updated, totalWords, memoryEnqueued };
    }).immediate();

    if (tx.kind === 'not_found') return c.json({ error: '章节不存在' }, 404);
    if (tx.kind === 'rev_not_found') return c.json({ error: '历史版本不存在' }, 404);
    if (tx.kind === 'conflict') {
      return c.json(
        {
          error: '本章已有更新，请刷新后再恢复历史版本',
          code: 'VERSION_CONFLICT',
          currentVersion: tx.currentVersion,
        },
        409,
      );
    }

    if (tx.memoryEnqueued && memoryRunner) {
      memoryRunner.notifyEnqueued();
    }

    return c.json({ chapter: toChapterDTO(tx.updated), workTotalWords: tx.totalWords });
  });

  // ===== 人物卡片 CRUD =====
  app.post('/:workId/characters', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = CreateCharacterSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '人物信息有误' }, 400);
    }

    const profile = normalizeRichInput(parsed.data.profileJson, parsed.data.profileText);
    const now = new Date().toISOString();
    const id = generateId();

    db.insert(characters)
      .values({
        id,
        workId,
        name: parsed.data.name,
        aliasesJson: JSON.stringify(parsed.data.aliases),
        roleType: parsed.data.roleType,
        profileJson: profile.docJson,
        profileText: profile.text,
        currentStateText: parsed.data.currentStateText,
        sortOrder: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const created = db.select().from(characters).where(eq(characters.id, id)).get();
    return c.json(
      {
        character: created
          ? ({
              id: created.id,
              workId: created.workId,
              name: created.name,
              aliases: safeParseStringArray(created.aliasesJson),
              roleType: created.roleType,
              profileJson: created.profileJson,
              profileText: created.profileText,
              currentStateText: created.currentStateText,
              sortOrder: created.sortOrder,
              createdAt: created.createdAt,
              updatedAt: created.updatedAt,
            } satisfies CharacterDTO)
          : null,
      },
      201,
    );
  });

  app.patch('/:workId/characters/:charId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const charId = c.req.param('charId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = UpdateCharacterSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '人物更新参数有误' }, 400);
    }

    const tx = sqlite
      .transaction(() => {
        const existing = db
          .select()
          .from(characters)
          .where(and(eq(characters.id, charId), eq(characters.workId, workId)))
          .get();
        if (!existing) return { kind: 'not_found' as const };
        if (
          parsed.data.expectedUpdatedAt !== undefined &&
          existing.updatedAt !== parsed.data.expectedUpdatedAt
        ) {
          return { kind: 'conflict' as const, updatedAt: existing.updatedAt };
        }
        const nextUpdatedAt = nextMonotonicIso(existing.updatedAt);
        const updates: Partial<typeof characters.$inferInsert> = {
          updatedAt: nextUpdatedAt,
        };
        if (parsed.data.name !== undefined) updates.name = parsed.data.name;
        if (parsed.data.aliases !== undefined) updates.aliasesJson = JSON.stringify(parsed.data.aliases);
        if (parsed.data.roleType !== undefined) updates.roleType = parsed.data.roleType;
        if (parsed.data.currentStateText !== undefined) {
          updates.currentStateText = mergeCharacterManualStatePatch(
            existing.currentStateText,
            parsed.data.currentStateText,
          );
        }
        if (parsed.data.profileJson !== undefined || parsed.data.profileText !== undefined) {
          const profile = normalizeRichInput(parsed.data.profileJson, parsed.data.profileText);
          updates.profileJson = profile.docJson;
          updates.profileText = profile.text;
        }
        db.update(characters).set(updates).where(eq(characters.id, charId)).run();
        return {
          kind: 'ok' as const,
          updatedAt: nextUpdatedAt,
          currentStateText: updates.currentStateText ?? existing.currentStateText,
        };
      })
      .immediate();

    if (tx.kind === 'not_found') return c.json({ error: '人物卡片不存在' }, 404);
    if (tx.kind === 'conflict') {
      return c.json(
        {
          error: '该人物卡已在其他位置更新，为避免覆盖已暂停保存，请先刷新获取最新版',
          code: 'VERSION_CONFLICT',
          updatedAt: tx.updatedAt,
        },
        409,
      );
    }
    return c.json({ ok: true, updatedAt: tx.updatedAt, currentStateText: tx.currentStateText });
  });

  app.delete('/:workId/characters/:charId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const charId = c.req.param('charId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }
    db.delete(characters)
      .where(and(eq(characters.id, charId), eq(characters.workId, workId)))
      .run();
    return c.json({ ok: true });
  });

  // ===== 世界观设定 CRUD =====
  app.post('/:workId/world-settings', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = CreateWorldSettingSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '世界观设定参数有误' }, 400);
    }

    const content = normalizeRichInput(parsed.data.contentJson, parsed.data.contentText);
    const now = new Date().toISOString();
    const id = generateId();

    db.insert(worldSettings)
      .values({
        id,
        workId,
        category: parsed.data.category,
        title: parsed.data.title,
        contentJson: content.docJson,
        contentText: content.text,
        sortOrder: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const created = db.select().from(worldSettings).where(eq(worldSettings.id, id)).get();
    return c.json({ worldSetting: created }, 201);
  });

  app.patch('/:workId/world-settings/:settingId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const settingId = c.req.param('settingId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = UpdateWorldSettingSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '更新参数有误' }, 400);
    }

    const tx = sqlite
      .transaction(() => {
        const existing = db
          .select()
          .from(worldSettings)
          .where(and(eq(worldSettings.id, settingId), eq(worldSettings.workId, workId)))
          .get();
        if (!existing) return { kind: 'not_found' as const };
        if (
          parsed.data.expectedUpdatedAt !== undefined &&
          existing.updatedAt !== parsed.data.expectedUpdatedAt
        ) {
          return { kind: 'conflict' as const, updatedAt: existing.updatedAt };
        }
        const nextUpdatedAt = nextMonotonicIso(existing.updatedAt);
        const updates: Partial<typeof worldSettings.$inferInsert> = {
          updatedAt: nextUpdatedAt,
        };
        if (parsed.data.category !== undefined) updates.category = parsed.data.category;
        if (parsed.data.title !== undefined) updates.title = parsed.data.title;
        if (parsed.data.contentJson !== undefined || parsed.data.contentText !== undefined) {
          const content = normalizeRichInput(parsed.data.contentJson, parsed.data.contentText);
          updates.contentJson = content.docJson;
          updates.contentText = content.text;
        }
        db.update(worldSettings).set(updates).where(eq(worldSettings.id, settingId)).run();
        return { kind: 'ok' as const, updatedAt: nextUpdatedAt };
      })
      .immediate();

    if (tx.kind === 'not_found') return c.json({ error: '世界观设定不存在' }, 404);
    if (tx.kind === 'conflict') {
      return c.json(
        {
          error: '该世界观设定已在其他位置更新，为避免覆盖已暂停保存，请先刷新获取最新版',
          code: 'VERSION_CONFLICT',
          updatedAt: tx.updatedAt,
        },
        409,
      );
    }
    return c.json({ ok: true, updatedAt: tx.updatedAt });
  });

  app.delete('/:workId/world-settings/:settingId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const settingId = c.req.param('settingId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }
    db.delete(worldSettings)
      .where(and(eq(worldSettings.id, settingId), eq(worldSettings.workId, workId)))
      .run();
    return c.json({ ok: true });
  });

  // ===== 人物卡与世界观智能提取 + 确认后批量入库 =====
  app.post('/:workId/settings/extract', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const work = ensureOwnedWork(db, workId, user.id);
    if (!work) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = ExtractSettingsBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '提取参数有误' }, 400);
    }

    const { source, scope, sourceText, modelConfigId } = parsed.data;
    if (source === 'chat_reply' && !(sourceText ?? '').trim()) {
      return c.json({ error: '缺少可提取的对话回复内容' }, 400);
    }

    const volumeRows = db
      .select({ title: volumes.title, outlineText: volumes.outlineText })
      .from(volumes)
      .where(eq(volumes.workId, workId))
      .orderBy(asc(volumes.sortOrder), asc(volumes.createdAt))
      .all();

    const chapterRows = db
      .select({ title: chapters.title, outlineText: chapters.outlineText })
      .from(chapters)
      .where(eq(chapters.workId, workId))
      .orderBy(asc(chapters.sortOrder), asc(chapters.createdAt))
      .all();

    if (source === 'outline') {
      const hasOutlineMaterial =
        Boolean(work.synopsis.trim()) ||
        Boolean(work.outlineText.trim()) ||
        volumeRows.some((v) => v.outlineText.trim()) ||
        chapterRows.some((ch) => ch.outlineText.trim());
      if (!hasOutlineMaterial) {
        return c.json(
          { error: '当前作品还没有填写简介、总纲或卷章纲，请先补充大纲内容后再提取' },
          400,
        );
      }
    }

    const target = resolveExtractModelTarget(db, config, modelConfigId);
    if (!target) {
      return c.json(
        { error: '当前还没有可用的写作模型，请联系管理员在「后台配置」启用模型通道后再试' },
        400,
      );
    }

    const existingCharacterRows = db
      .select({ id: characters.id, name: characters.name, aliasesJson: characters.aliasesJson })
      .from(characters)
      .where(eq(characters.workId, workId))
      .orderBy(asc(characters.sortOrder), asc(characters.createdAt))
      .all();

    const existingWorldRows = db
      .select({ id: worldSettings.id, title: worldSettings.title, category: worldSettings.category })
      .from(worldSettings)
      .where(eq(worldSettings.workId, workId))
      .orderBy(asc(worldSettings.sortOrder), asc(worldSettings.createdAt))
      .all();

    try {
      const extracted = await extractWorkSettingsWithAi(
        target,
        {
          source,
          scope,
          workTitle: work.title,
          synopsis: work.synopsis,
          workOutline: work.outlineText,
          volumeOutlines: volumeRows,
          chapterOutlines: chapterRows,
          existingCharacters: existingCharacterRows.map((ch) => ({
            id: ch.id,
            name: ch.name,
            aliases: safeParseStringArray(ch.aliasesJson),
          })),
          existingWorldSettings: existingWorldRows,
          sourceText,
        },
        { abortSignal: c.req.raw.signal },
      );
      return c.json(extracted);
    } catch (err) {
      const msg =
        err instanceof SyntaxError || err instanceof z.ZodError
          ? '模型返回的设定整理格式异常，请稍后重试或切换其他写作模型'
          : formatUpstreamErrorMessage(err);
      return c.json({ error: msg }, 502);
    }
  });

  app.post('/:workId/settings/apply', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = BatchApplySettingsBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '批量入库参数有误' }, 400);
    }

    if (parsed.data.characters.length === 0 && parsed.data.worldSettings.length === 0) {
      return c.json({ error: '请至少选择一条人物或世界观设定' }, 400);
    }

    const now = new Date().toISOString();
    const summary: BatchApplySettingsResponseDTO = {
      createdCharacters: 0,
      updatedCharacters: 0,
      createdWorldSettings: 0,
      updatedWorldSettings: 0,
    };

    sqlite
      .transaction(() => {
        let nextCharOrder =
          (
            sqlite
              .prepare(`SELECT COALESCE(MAX(sort_order), 0) AS maxOrder FROM characters WHERE work_id = ?`)
              .get(workId) as { maxOrder: number }
          ).maxOrder + 1;

        for (const item of parsed.data.characters) {
          const existing =
            item.mode !== 'create' && item.existingId
              ? db
                  .select()
                  .from(characters)
                  .where(and(eq(characters.id, item.existingId), eq(characters.workId, workId)))
                  .get()
              : undefined;

          if (existing && (item.mode === 'append' || item.mode === 'overwrite')) {
            const nextName = item.name;
            const prevAliases = safeParseStringArray(existing.aliasesJson);
            const nextAliases =
              item.mode === 'append'
                ? mergeCharacterAliases(nextName, prevAliases, item.aliases)
                : mergeCharacterAliases(nextName, [], item.aliases);
            const nextProfileText =
              item.mode === 'append'
                ? mergeSettingBodyText(existing.profileText, item.profileText)
                : item.profileText.trim();
            const profile = normalizeRichInput(undefined, nextProfileText);
            const nextStateText = mergeCharacterCurrentState(
              existing.currentStateText,
              item.currentStateText,
              item.mode,
            );

            db.update(characters)
              .set({
                name: nextName,
                aliasesJson: JSON.stringify(nextAliases),
                roleType: item.roleType,
                profileJson: profile.docJson,
                profileText: profile.text,
                currentStateText: nextStateText,
                updatedAt: nextMonotonicIso(existing.updatedAt),
              })
              .where(and(eq(characters.id, existing.id), eq(characters.workId, workId)))
              .run();
            summary.updatedCharacters += 1;
          } else {
            const profile = normalizeRichInput(undefined, item.profileText.trim());
            const cleanAliases = mergeCharacterAliases(item.name, [], item.aliases);
            db.insert(characters)
              .values({
                id: generateId(),
                workId,
                name: item.name,
                aliasesJson: JSON.stringify(cleanAliases),
                roleType: item.roleType,
                profileJson: profile.docJson,
                profileText: profile.text,
                currentStateText: item.currentStateText.trim(),
                sortOrder: nextCharOrder++,
                createdAt: now,
                updatedAt: now,
              })
              .run();
            summary.createdCharacters += 1;
          }
        }

        let nextWorldOrder =
          (
            sqlite
              .prepare(
                `SELECT COALESCE(MAX(sort_order), 0) AS maxOrder FROM world_settings WHERE work_id = ?`,
              )
              .get(workId) as { maxOrder: number }
          ).maxOrder + 1;

        for (const item of parsed.data.worldSettings) {
          const existing =
            item.mode !== 'create' && item.existingId
              ? db
                  .select()
                  .from(worldSettings)
                  .where(and(eq(worldSettings.id, item.existingId), eq(worldSettings.workId, workId)))
                  .get()
              : undefined;

          if (existing && (item.mode === 'append' || item.mode === 'overwrite')) {
            const nextContentText =
              item.mode === 'append'
                ? mergeSettingBodyText(existing.contentText, item.contentText)
                : item.contentText.trim();
            const content = normalizeRichInput(undefined, nextContentText);

            db.update(worldSettings)
              .set({
                category: item.category,
                title: item.title,
                contentJson: content.docJson,
                contentText: content.text,
                updatedAt: nextMonotonicIso(existing.updatedAt),
              })
              .where(and(eq(worldSettings.id, existing.id), eq(worldSettings.workId, workId)))
              .run();
            summary.updatedWorldSettings += 1;
          } else {
            const content = normalizeRichInput(undefined, item.contentText.trim());
            db.insert(worldSettings)
              .values({
                id: generateId(),
                workId,
                category: item.category,
                title: item.title,
                contentJson: content.docJson,
                contentText: content.text,
                sortOrder: nextWorldOrder++,
                createdAt: now,
                updatedAt: now,
              })
              .run();
            summary.createdWorldSettings += 1;
          }
        }
      })
      .immediate();

    return c.json(summary);
  });

  // ===== 灵感 CRUD =====
  app.post('/:workId/inspirations', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = CreateInspirationSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '灵感参数有误' }, 400);
    }

    const content = normalizeRichInput(parsed.data.contentJson, parsed.data.contentText);
    const now = new Date().toISOString();
    const id = generateId();
    db.insert(inspirations)
      .values({
        id,
        workId,
        title: parsed.data.title,
        contentJson: content.docJson,
        contentText: content.text,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const created = db.select().from(inspirations).where(eq(inspirations.id, id)).get();
    return c.json({ inspiration: created }, 201);
  });

  app.patch('/:workId/inspirations/:inspId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const inspId = c.req.param('inspId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = UpdateInspirationSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '更新参数有误' }, 400);
    }

    const tx = sqlite
      .transaction(() => {
        const existing = db
          .select()
          .from(inspirations)
          .where(and(eq(inspirations.id, inspId), eq(inspirations.workId, workId)))
          .get();
        if (!existing) return { kind: 'not_found' as const };
        if (
          parsed.data.expectedUpdatedAt !== undefined &&
          existing.updatedAt !== parsed.data.expectedUpdatedAt
        ) {
          return { kind: 'conflict' as const, updatedAt: existing.updatedAt };
        }
        const nextUpdatedAt = nextMonotonicIso(existing.updatedAt);
        const updates: Partial<typeof inspirations.$inferInsert> = {
          updatedAt: nextUpdatedAt,
        };
        if (parsed.data.title !== undefined) updates.title = parsed.data.title;
        if (parsed.data.contentJson !== undefined || parsed.data.contentText !== undefined) {
          const content = normalizeRichInput(parsed.data.contentJson, parsed.data.contentText);
          updates.contentJson = content.docJson;
          updates.contentText = content.text;
        }
        db.update(inspirations).set(updates).where(eq(inspirations.id, inspId)).run();
        return { kind: 'ok' as const, updatedAt: nextUpdatedAt };
      })
      .immediate();

    if (tx.kind === 'not_found') return c.json({ error: '灵感不存在' }, 404);
    if (tx.kind === 'conflict') {
      return c.json(
        {
          error: '该灵感笔记已在其他位置更新，为避免覆盖已暂停保存，请先刷新获取最新版',
          code: 'VERSION_CONFLICT',
          updatedAt: tx.updatedAt,
        },
        409,
      );
    }
    return c.json({ ok: true, updatedAt: tx.updatedAt });
  });

  app.delete('/:workId/inspirations/:inspId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const inspId = c.req.param('inspId');
    if (!ensureOwnedWorkId(db, workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }
    db.delete(inspirations)
      .where(and(eq(inspirations.id, inspId), eq(inspirations.workId, workId)))
      .run();
    return c.json({ ok: true });
  });

  return app;
}
