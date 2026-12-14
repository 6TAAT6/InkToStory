import { Hono } from 'hono';
import type Database from 'better-sqlite3';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { ChapterMemoryDTO, ForeshadowingDTO, VolumeMemoryDTO } from '@luobi/shared';
import type { AppDb } from '../db/index.js';
import {
  chapterMemories,
  chapters,
  foreshadowings,
  volumeMemories,
  volumes,
  works,
} from '../db/schema.js';
import { generateId } from '../lib/crypto.js';
import { requireAuth, type AuthVariables } from '../lib/auth.js';
import { enqueueChaptersBatchInTx, type MemoryJobRunner } from '../lib/memory.js';

const UpdateChapterMemorySchema = z.object({
  summaryText: z.string().max(4000).optional(),
  keyFacts: z.array(z.string().trim().min(1).max(300)).max(20).optional(),
  characterChanges: z
    .array(z.object({ name: z.string().trim().min(1), change: z.string().trim().min(1) }))
    .max(20)
    .optional(),
  newHooks: z.array(z.string().trim().min(1).max(300)).max(20).optional(),
  resolvedHooks: z.array(z.string().trim().min(1).max(300)).max(20).optional(),
  isLocked: z.boolean().optional(),
});

const UpdateVolumeMemorySchema = z.object({
  summaryText: z.string().max(6000).optional(),
  isLocked: z.boolean().optional(),
});

const CreateForeshadowingSchema = z.object({
  title: z.string().trim().min(1, '请输入伏笔标题').max(160),
  detail: z.string().max(2000).default(''),
  plantedChapterId: z.string().nullable().optional(),
  resolvedChapterId: z.string().nullable().optional(),
  status: z.enum(['open', 'resolved']).default('open'),
});

const UpdateForeshadowingSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  detail: z.string().max(2000).optional(),
  plantedChapterId: z.string().nullable().optional(),
  resolvedChapterId: z.string().nullable().optional(),
  status: z.enum(['open', 'resolved']).optional(),
});

function safeJsonParse<T>(str: string, fallback: T): T {
  try {
    return JSON.parse(str) as T;
  } catch {
    return fallback;
  }
}

export function createMemoryRoutes(
  db: AppDb,
  sqlite: Database.Database,
  memoryRunner: MemoryJobRunner,
): Hono<{ Variables: AuthVariables }> {
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', requireAuth(db));

  const checkWorkOwner = (workId: string, userId: string) =>
    db
      .select({ id: works.id })
      .from(works)
      .where(and(eq(works.id, workId), eq(works.ownerId, userId)))
      .get();

  const checkChapterInWork = (workId: string, chapterId: string | null | undefined) => {
    if (!chapterId) return true;
    const ch = db
      .select({ id: chapters.id })
      .from(chapters)
      .where(and(eq(chapters.id, chapterId), eq(chapters.workId, workId)))
      .get();
    return Boolean(ch);
  };

  app.get('/:workId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!checkWorkOwner(workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const chRows = db
      .select({ id: chapters.id, title: chapters.title })
      .from(chapters)
      .where(eq(chapters.workId, workId))
      .all();
    const chMap = new Map(chRows.map((ch) => [ch.id, ch.title]));

    const volRows = db
      .select({ id: volumes.id, title: volumes.title })
      .from(volumes)
      .where(eq(volumes.workId, workId))
      .all();
    const volMap = new Map(volRows.map((v) => [v.id, v.title]));

    const chMemRows = db
      .select()
      .from(chapterMemories)
      .where(eq(chapterMemories.workId, workId))
      .orderBy(desc(chapterMemories.updatedAt))
      .all();

    const volMemRows = db
      .select()
      .from(volumeMemories)
      .where(eq(volumeMemories.workId, workId))
      .all();

    const hookRows = db
      .select()
      .from(foreshadowings)
      .where(eq(foreshadowings.workId, workId))
      .orderBy(desc(foreshadowings.updatedAt))
      .all();

    const failureSummary = memoryRunner.getActiveFailureSummary(workId);

    return c.json({
      chapterMemories: chMemRows.map(
        (m): ChapterMemoryDTO => ({
          id: m.id,
          workId: m.workId,
          chapterId: m.chapterId,
          chapterTitle: chMap.get(m.chapterId) || '已删除章节',
          sourceVersion: m.sourceVersion,
          summaryText: m.summaryText,
          keyFacts: safeJsonParse<string[]>(m.keyFactsJson, []),
          characterChanges: safeJsonParse<Array<{ name: string; change: string }>>(
            m.characterChangesJson,
            [],
          ),
          newHooks: safeJsonParse<string[]>(m.newHooksJson, []),
          resolvedHooks: safeJsonParse<string[]>(m.resolvedHooksJson, []),
          isLocked: Boolean(m.isLocked),
          updatedAt: m.updatedAt,
        }),
      ),
      volumeMemories: volMemRows.map(
        (m): VolumeMemoryDTO => ({
          id: m.id,
          workId: m.workId,
          volumeId: m.volumeId,
          volumeTitle: volMap.get(m.volumeId) || '已删除分卷',
          summaryText: m.summaryText,
          isLocked: Boolean(m.isLocked),
          updatedAt: m.updatedAt,
        }),
      ),
      foreshadowings: hookRows.map(
        (h): ForeshadowingDTO => ({
          id: h.id,
          workId: h.workId,
          title: h.title,
          detail: h.detail,
          plantedChapterId: h.plantedChapterId,
          plantedChapterTitle: h.plantedChapterId ? chMap.get(h.plantedChapterId) ?? null : null,
          resolvedChapterId: h.resolvedChapterId,
          resolvedChapterTitle: h.resolvedChapterId ? chMap.get(h.resolvedChapterId) ?? null : null,
          status: h.status === 'resolved' ? 'resolved' : 'open',
          createdAt: h.createdAt,
          updatedAt: h.updatedAt,
        }),
      ),
      queue: memoryRunner.getStats(workId),
      lastError: failureSummary.lastError,
      failedChapterTitles: failureSummary.failedChapterTitles,
    });
  });

  // 手动编辑或锁定章节记忆（作者锁定后后台不再覆盖）
  app.put('/:workId/chapters/:chapterId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const chapterId = c.req.param('chapterId');
    if (!checkWorkOwner(workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const ch = db
      .select()
      .from(chapters)
      .where(and(eq(chapters.id, chapterId), eq(chapters.workId, workId)))
      .get();
    if (!ch) return c.json({ error: '章节不存在' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = UpdateChapterMemorySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '记忆参数无效' }, 400);
    }

    const existing = db
      .select()
      .from(chapterMemories)
      .where(eq(chapterMemories.chapterId, chapterId))
      .get();
    const now = new Date().toISOString();

    if (existing) {
      db.update(chapterMemories)
        .set({
          summaryText: parsed.data.summaryText ?? existing.summaryText,
          keyFactsJson:
            parsed.data.keyFacts !== undefined
              ? JSON.stringify(parsed.data.keyFacts)
              : existing.keyFactsJson,
          characterChangesJson:
            parsed.data.characterChanges !== undefined
              ? JSON.stringify(parsed.data.characterChanges)
              : existing.characterChangesJson,
          newHooksJson:
            parsed.data.newHooks !== undefined
              ? JSON.stringify(parsed.data.newHooks)
              : existing.newHooksJson,
          resolvedHooksJson:
            parsed.data.resolvedHooks !== undefined
              ? JSON.stringify(parsed.data.resolvedHooks)
              : existing.resolvedHooksJson,
          isLocked: parsed.data.isLocked ?? existing.isLocked,
          sourceVersion: ch.contentVersion,
          updatedAt: now,
        })
        .where(eq(chapterMemories.id, existing.id))
        .run();
    } else {
      db.insert(chapterMemories)
        .values({
          id: generateId(),
          workId,
          chapterId,
          sourceVersion: ch.contentVersion,
          summaryText: parsed.data.summaryText ?? '',
          keyFactsJson: JSON.stringify(parsed.data.keyFacts ?? []),
          characterChangesJson: JSON.stringify(parsed.data.characterChanges ?? []),
          newHooksJson: JSON.stringify(parsed.data.newHooks ?? []),
          resolvedHooksJson: JSON.stringify(parsed.data.resolvedHooks ?? []),
          isLocked: parsed.data.isLocked ?? true,
          updatedAt: now,
        })
        .run();
    }

    // 作者手动编辑或锁定摘要后，同章此前的失败整理记录自动归档，不再冒出过时报错
    sqlite
      .prepare(
        `UPDATE memory_jobs
         SET status = 'done', last_error = NULL, updated_at = ?
         WHERE work_id = ? AND chapter_id = ? AND status = 'failed'`,
      )
      .run(now, workId, chapterId);

    return c.json({ ok: true });
  });

  app.put('/:workId/volumes/:volumeId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const volumeId = c.req.param('volumeId');
    if (!checkWorkOwner(workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const vol = db
      .select()
      .from(volumes)
      .where(and(eq(volumes.id, volumeId), eq(volumes.workId, workId)))
      .get();
    if (!vol) return c.json({ error: '分卷不存在' }, 404);

    const body = await c.req.json().catch(() => null);
    const parsed = UpdateVolumeMemorySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '卷摘要参数无效' }, 400);
    }

    const existing = db
      .select()
      .from(volumeMemories)
      .where(and(eq(volumeMemories.volumeId, volumeId), eq(volumeMemories.workId, workId)))
      .get();
    const now = new Date().toISOString();

    if (existing) {
      db.update(volumeMemories)
        .set({
          summaryText: parsed.data.summaryText ?? existing.summaryText,
          isLocked: parsed.data.isLocked ?? existing.isLocked,
          updatedAt: now,
        })
        .where(eq(volumeMemories.id, existing.id))
        .run();
    } else {
      db.insert(volumeMemories)
        .values({
          id: generateId(),
          workId,
          volumeId,
          summaryText: parsed.data.summaryText ?? '',
          isLocked: parsed.data.isLocked ?? true,
          updatedAt: now,
        })
        .run();
    }
    return c.json({ ok: true });
  });

  // 手动触发单章记忆提取（统一门槛 50 字）
  app.post('/:workId/chapters/:chapterId/extract', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const chapterId = c.req.param('chapterId');
    if (!checkWorkOwner(workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const ch = db
      .select()
      .from(chapters)
      .where(and(eq(chapters.id, chapterId), eq(chapters.workId, workId)))
      .get();
    if (!ch) return c.json({ error: '章节不存在' }, 404);
    if (ch.wordCount < 50) {
      return c.json({ error: '本章正文不足 50 字，暂无需整理记忆' }, 400);
    }

    memoryRunner.enqueueChapter(workId, chapterId, ch.contentVersion, 2000);
    return c.json({ ok: true, queue: memoryRunner.getStats(workId) });
  });

  // 仅切换当前作品自己的记忆整理暂停状态（绝不影响其他作者或作品！）
  app.post('/:workId/queue/toggle', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!checkWorkOwner(workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }
    const currentPaused = memoryRunner.isWorkPaused(workId);
    memoryRunner.setWorkPaused(workId, !currentPaused);
    return c.json({ queue: memoryRunner.getStats(workId) });
  });

  // 一键补全本作品所有满 50 字且尚未有最新摘要（且未锁定）的章节
  app.post('/:workId/extract-all', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!checkWorkOwner(workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const enqueuedCount = sqlite
      .transaction(() => {
        const candidates = sqlite
          .prepare<[string], { id: string; contentVersion: number; sortOrder: number }>(
            `SELECT c.id, c.content_version AS contentVersion, c.sort_order AS sortOrder
             FROM chapters c
             JOIN volumes v ON v.id = c.volume_id AND v.work_id = c.work_id
             LEFT JOIN chapter_memories m ON m.chapter_id = c.id
             WHERE c.work_id = ?
               AND c.word_count >= 50
               AND coalesce(m.is_locked, 0) = 0
               AND (m.id IS NULL OR m.source_version <> c.content_version)
             ORDER BY v.sort_order ASC, v.id ASC, c.sort_order ASC, c.id ASC`,
          )
          .all(workId);

        // 同步清理已经过期的失败任务记录，避免错误横幅长期残留
        sqlite
          .prepare(`DELETE FROM memory_jobs WHERE work_id = ? AND status = 'failed'`)
          .run(workId);

        let priority = 2000 + candidates.length;
        enqueueChaptersBatchInTx(
          sqlite,
          workId,
          candidates.map((ch) => ({
            chapterId: ch.id,
            targetVersion: ch.contentVersion,
            priority: priority--,
          })),
        );
        return candidates.length;
      })
      .immediate();

    if (enqueuedCount > 0) {
      memoryRunner.notifyEnqueued();
    }
    return c.json({ ok: true, enqueuedCount, queue: memoryRunner.getStats(workId) });
  });

  // 重试当前作品失败的记忆任务（按章节当前最新 content_version 在单事务内批量重新入队，避免重试已过期的旧版本号）
  app.post('/:workId/queue/retry-failed', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!checkWorkOwner(workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const retried = sqlite
      .transaction(() => {
        // 仅重试当前正文版本确实仍失败且未锁定、且尚未同步到最新摘要（或卷摘要单独失败）的章节，不浪费额度重跑已过期的历史失败
        const failedChapters = sqlite
          .prepare<
            [string],
            {
              chapterId: string;
              targetVersion: number;
              contentVersion: number;
              wordCount: number;
              locked: number;
              memVersion: number | null;
            }
          >(
            `SELECT q.chapter_id AS chapterId, max(q.target_version) AS targetVersion,
                    c.content_version AS contentVersion, c.word_count AS wordCount,
                    coalesce(m.is_locked, 0) AS locked, m.source_version AS memVersion
             FROM memory_jobs q
             JOIN chapters c ON c.id = q.chapter_id AND c.work_id = q.work_id
             LEFT JOIN chapter_memories m ON m.chapter_id = c.id
             WHERE q.work_id = ? AND q.status = 'failed'
             GROUP BY q.chapter_id`,
          )
          .all(workId);

        sqlite
          .prepare(`DELETE FROM memory_jobs WHERE work_id = ? AND status = 'failed'`)
          .run(workId);

        const eligible: Array<{ chapterId: string; targetVersion: number; priority: number }> = [];
        for (const ch of failedChapters) {
          if (ch.wordCount < 50 || ch.locked) continue;
          // 仅跳过「旧版本失败且当前正文早已同步到最新摘要」的历史幽灵记录
          if (ch.targetVersion < ch.contentVersion && ch.memVersion === ch.contentVersion) {
            continue;
          }
          eligible.push({
            chapterId: ch.chapterId,
            targetVersion: ch.contentVersion,
            priority: 2000,
          });
        }

        return enqueueChaptersBatchInTx(sqlite, workId, eligible);
      })
      .immediate();

    if (retried > 0) {
      memoryRunner.notifyEnqueued();
    }
    return c.json({ queue: memoryRunner.getStats(workId) });
  });

  // ===== 伏笔清单 CRUD（强制校验章节归属本作品） =====
  app.post('/:workId/foreshadowings', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    if (!checkWorkOwner(workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = CreateForeshadowingSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '伏笔信息有误' }, 400);
    }

    if (
      !checkChapterInWork(workId, parsed.data.plantedChapterId) ||
      !checkChapterInWork(workId, parsed.data.resolvedChapterId)
    ) {
      return c.json({ error: '所选关联章节不属于当前作品' }, 400);
    }

    const now = new Date().toISOString();
    const id = generateId();
    db.insert(foreshadowings)
      .values({
        id,
        workId,
        title: parsed.data.title,
        detail: parsed.data.detail,
        plantedChapterId: parsed.data.plantedChapterId ?? null,
        resolvedChapterId: parsed.data.resolvedChapterId ?? null,
        status: parsed.data.status,
        sourceType: 'manual',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    return c.json({ id }, 201);
  });

  app.patch('/:workId/foreshadowings/:hookId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const hookId = c.req.param('hookId');
    if (!checkWorkOwner(workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = UpdateForeshadowingSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '更新参数有误' }, 400);
    }

    if (
      !checkChapterInWork(workId, parsed.data.plantedChapterId) ||
      !checkChapterInWork(workId, parsed.data.resolvedChapterId)
    ) {
      return c.json({ error: '所选关联章节不属于当前作品' }, 400);
    }

    db.update(foreshadowings)
      .set({
        ...parsed.data,
        sourceType: 'manual',
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(foreshadowings.id, hookId), eq(foreshadowings.workId, workId)))
      .run();

    return c.json({ ok: true });
  });

  app.delete('/:workId/foreshadowings/:hookId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const hookId = c.req.param('hookId');
    if (!checkWorkOwner(workId, user.id)) {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }
    db.delete(foreshadowings)
      .where(and(eq(foreshadowings.id, hookId), eq(foreshadowings.workId, workId)))
      .run();
    return c.json({ ok: true });
  });

  return app;
}
