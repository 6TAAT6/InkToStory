import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { and, asc, desc, eq, ne } from 'drizzle-orm';
import { z } from 'zod';
import type { SubmissionDTO, SubmissionStatus } from '@luobi/shared';
import { countNovelWords } from '@luobi/shared';
import type { AppConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import {
  chapters,
  submissions,
  systemSettings,
  users,
  volumes,
  works,
} from '../db/schema.js';
import {
  decryptSecret,
  generateId,
  signWebhookPayload,
  verifyWebhookSignature,
} from '../lib/crypto.js';
import { requireAuth, type AuthVariables } from '../lib/auth.js';
import {
  BodyTooLargeError,
  SUBMISSION_CALLBACK_LIMIT_BYTES,
  readBoundedRawBody,
} from '../lib/body-limit.js';
import type { GracefulDrainController } from '../lib/drain.js';
import {
  ExportQueueBusyError,
  writeSubmissionSnapshots,
  type ExportChapterInput,
  type ExportWorkInput,
} from '../lib/exporter.js';

const CreateSubmissionSchema = z.object({
  versionLabel: z.string().trim().min(1).max(60).optional(),
  note: z.string().trim().max(500).default(''),
});

const WebhookCallbackSchema = z.object({
  submissionId: z.string().min(1),
  status: z.enum(['submitted', 'approved', 'rejected', 'failed']),
  externalRef: z.string().max(160).optional(),
  message: z.string().max(500).optional(),
});

const TERMINAL_STATUSES = new Set<SubmissionStatus>(['approved', 'rejected']);

function toSubmissionDTO(
  row: typeof submissions.$inferSelect,
  workTitle?: string,
): SubmissionDTO {
  return {
    id: row.id,
    workId: row.workId,
    workTitle,
    versionLabel: row.versionLabel,
    wordCount: row.wordCount,
    chapterCount: row.chapterCount,
    status: row.status as SubmissionStatus,
    note: row.note,
    externalRef: row.externalRef,
    externalMessage: row.externalMessage,
    hasTxtExport: Boolean(row.txtFilePath && fs.existsSync(row.txtFilePath)),
    hasDocxExport: Boolean(row.docxFilePath && fs.existsSync(row.docxFilePath)),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function nextAutoVersionLabel(sqlite: Database.Database, workId: string): string {
  const rows = sqlite
    .prepare<[string], { version_label: string }>(
      'SELECT version_label FROM submissions WHERE work_id = ?',
    )
    .all(workId);
  let maxNum = 0;
  for (const r of rows) {
    const m = /^v(\d+)\.0$/i.exec(r.version_label);
    if (m) maxNum = Math.max(maxNum, Number(m[1]));
  }
  return `v${Math.max(maxNum, rows.length) + 1}.0`;
}

export function createSubmissionsRoutes(
  db: AppDb,
  sqlite: Database.Database,
  config: AppConfig,
  ownerInstanceId = '',
  drainController?: GracefulDrainController,
): Hono<{ Variables: AuthVariables }> {
  const app = new Hono<{ Variables: AuthVariables }>();

  // 预留的外部交稿中心状态回传接口（原始字节有界读取 + 常量时间 HMAC 验签 + 终态不可回退保护）
  app.post('/callback', async (c) => {
    let rawBytes: Buffer;
    try {
      rawBytes = await readBoundedRawBody(
        c.req.raw,
        SUBMISSION_CALLBACK_LIMIT_BYTES,
        '回调报文体积超过 1 MiB 上限',
      );
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return c.json({ error: err.message }, 413);
      }
      return c.json({ error: '读取回调报文失败' }, 400);
    }

    const secretRow = db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, 'submission_webhook_secret'))
      .get();

    if (!secretRow?.value) {
      return c.json({ error: '尚未配置交稿回调验签密钥，已拒绝回调' }, 403);
    }

    const signature = c.req.header('x-luobi-signature') || '';
    const secret = decryptSecret(secretRow.value, config.appSecret);
    // 严格对原始字节计算 HMAC（兼容含 UTF-8 BOM 等原始载荷，严禁先解码再重编码验签）
    if (!verifyWebhookSignature(rawBytes, secret, signature)) {
      return c.json({ error: '回调签名校验失败' }, 401);
    }

    let jsonBody: unknown;
    try {
      const decodedText = new TextDecoder('utf-8').decode(rawBytes);
      jsonBody = JSON.parse(decodedText);
    } catch {
      return c.json({ error: '回调报文不是合法 JSON' }, 400);
    }

    const parsed = WebhookCallbackSchema.safeParse(jsonBody);
    if (!parsed.success) {
      return c.json({ error: '回调字段格式不合法' }, 400);
    }

    const outcome = sqlite.transaction(() => {
      const existing = db
        .select()
        .from(submissions)
        .where(eq(submissions.id, parsed.data.submissionId))
        .get();
      if (!existing) return { kind: 'not_found' as const };

      // 正在生成快照文件期间禁止外部回调抢占，避免留下无导出文件的孤儿已审记录
      if (existing.status === 'preparing') {
        return { kind: 'preparing' as const };
      }
      const currentStatus = existing.status as SubmissionStatus;
      // 终态（approved / rejected）不可变更或回退为其他状态（相同终态幂等返回 200 且不重复改写）
      if (TERMINAL_STATUSES.has(currentStatus)) {
        if (parsed.data.status !== currentStatus) {
          return { kind: 'invalid_transition' as const };
        }
        return { kind: 'ok' as const };
      }

      db.update(submissions)
        .set({
          status: parsed.data.status,
          externalRef: parsed.data.externalRef ?? existing.externalRef,
          externalMessage: parsed.data.message ?? existing.externalMessage,
          ownerInstanceId: '',
          updatedAt: new Date().toISOString(),
        })
        .where(eq(submissions.id, existing.id))
        .run();

      return { kind: 'ok' as const };
    }).immediate();

    if (outcome.kind === 'not_found') {
      return c.json({ error: '交稿记录不存在' }, 404);
    }
    if (outcome.kind === 'preparing') {
      return c.json({ error: '交稿存档尚未生成完毕，请稍后再试' }, 409);
    }
    if (outcome.kind === 'invalid_transition') {
      return c.json({ error: '交稿已进入终审状态，拒绝非法回退' }, 409);
    }
    return c.json({ ok: true });
  });

  // 以下接口全部要求作者登录
  app.use('*', requireAuth(db));

  app.get('/', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.query('workId');

    const myWorks = db
      .select({ id: works.id, title: works.title })
      .from(works)
      .where(eq(works.ownerId, user.id))
      .all();
    const workTitleMap = new Map(myWorks.map((w) => [w.id, w.title]));

    const rows = workId
      ? db
          .select()
          .from(submissions)
          .where(
            and(
              eq(submissions.ownerId, user.id),
              eq(submissions.workId, workId),
              ne(submissions.status, 'preparing'),
            ),
          )
          .orderBy(desc(submissions.createdAt))
          .all()
      : db
          .select()
          .from(submissions)
          .where(and(eq(submissions.ownerId, user.id), ne(submissions.status, 'preparing')))
          .orderBy(desc(submissions.createdAt))
          .all();

    return c.json({
      submissions: rows.map((r) => toSubmissionDTO(r, workTitleMap.get(r.workId) || '已删除作品')),
    });
  });

  // 创建交稿记录：一致性事务读 + 唯一版本号登记 + 先发布双快照再外部推送 + 原子条件更新状态
  app.post('/works/:workId', async (c) => {
    const user = c.get('currentUser');
    const workId = c.req.param('workId');
    const body = await c.req.json().catch(() => ({}));
    const parsed = CreateSubmissionSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '交稿参数有误' }, 400);
    }

    const now = new Date().toISOString();
    const submissionId = generateId();

    // 步骤 1：在写事务内一致性读取全书快照输入（精确列投影排除 content_json/outline_json + O(V+C) 分组）、分配唯一版本号并先登记记录
    const prep = sqlite.transaction(() => {
      const work = db
        .select({
          id: works.id,
          title: works.title,
          synopsis: works.synopsis,
        })
        .from(works)
        .where(and(eq(works.id, workId), eq(works.ownerId, user.id)))
        .get();
      if (!work) return { kind: 'not_found' as const };

      const volRows = db
        .select({
          id: volumes.id,
          title: volumes.title,
          outlineText: volumes.outlineText,
        })
        .from(volumes)
        .where(eq(volumes.workId, workId))
        .orderBy(asc(volumes.sortOrder), asc(volumes.createdAt))
        .all();
      const chRows = db
        .select({
          volumeId: chapters.volumeId,
          title: chapters.title,
          contentText: chapters.contentText,
        })
        .from(chapters)
        .where(eq(chapters.workId, workId))
        .orderBy(asc(chapters.sortOrder), asc(chapters.createdAt))
        .all();

      const chaptersByVol = new Map<string, ExportChapterInput[]>();
      for (const ch of chRows) {
        let list = chaptersByVol.get(ch.volumeId);
        if (!list) {
          list = [];
          chaptersByVol.set(ch.volumeId, list);
        }
        list.push({ title: ch.title, contentText: ch.contentText });
      }

      const authorRow = db
        .select({ displayName: users.displayName })
        .from(users)
        .where(eq(users.id, user.id))
        .get();
      const exportInput: ExportWorkInput = {
        title: work.title,
        authorName: authorRow?.displayName || user.displayName,
        synopsis: work.synopsis,
        volumes: volRows.map((v) => ({
          title: v.title,
          outlineText: v.outlineText,
          chapters: chaptersByVol.get(v.id) ?? [],
        })),
      };

      const versionLabel = parsed.data.versionLabel || nextAutoVersionLabel(sqlite, workId);
      const webhookEnabled =
        db
          .select()
          .from(systemSettings)
          .where(eq(systemSettings.key, 'submission_webhook_enabled'))
          .get()?.value === 'true';
      const webhookUrl =
        db
          .select()
          .from(systemSettings)
          .where(eq(systemSettings.key, 'submission_webhook_url'))
          .get()?.value || '';
      const webhookSecretEnc =
        db
          .select()
          .from(systemSettings)
          .where(eq(systemSettings.key, 'submission_webhook_secret'))
          .get()?.value || '';

      const willPush = Boolean(webhookEnabled && webhookUrl);
      const snapshotChapterCount = exportInput.volumes.reduce((sum, v) => sum + v.chapters.length, 0);
      const snapshotWordCount = exportInput.volumes.reduce(
        (sum, v) =>
          sum + v.chapters.reduce((cSum, ch) => cSum + countNovelWords(ch.contentText), 0),
        0,
      );

      try {
        // 先写入 preparing 占位阶段并提前持久化快照章数与字数（确保双文件发布前绝不会被误读为已存档，且异常恢复时仍保留准确统计）
        db.insert(submissions)
          .values({
            id: submissionId,
            workId,
            ownerId: user.id,
            versionLabel,
            wordCount: snapshotWordCount,
            chapterCount: snapshotChapterCount,
            status: 'preparing',
            note: parsed.data.note,
            txtFilePath: null,
            docxFilePath: null,
            externalRef: null,
            externalMessage: '正在生成整书存档文件',
            ownerInstanceId,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      } catch (err) {
        if (err instanceof Error && /UNIQUE/i.test(err.message)) {
          return { kind: 'dup_version' as const };
        }
        throw err;
      }

      return {
        kind: 'ready' as const,
        workTitle: work.title,
        versionLabel,
        exportInput,
        willPush,
        webhookUrl,
        webhookSecretEnc,
      };
    }).immediate();

    if (prep.kind === 'not_found') {
      return c.json({ error: '作品不存在或无访问权限' }, 404);
    }
    if (prep.kind === 'dup_version') {
      return c.json({ error: '该交稿版本号已存在，请更换版本号后重试' }, 409);
    }

    // 步骤 2：固化只读双文件快照；若失败仅按 (id, status='preparing', owner_instance_id) 清理归属本实例的占位行与目录
    const archiveDir = path.join(
      path.resolve(config.exportsDir),
      crypto.createHash('sha256').update(submissionId).digest('hex'),
    );
    let snapshot: Awaited<ReturnType<typeof writeSubmissionSnapshots>>;
    try {
      snapshot = await writeSubmissionSnapshots(config.exportsDir, submissionId, prep.exportInput);
    } catch (err) {
      const delInfo = sqlite
        .prepare(
          `DELETE FROM submissions
           WHERE id = ? AND status = 'preparing' AND owner_instance_id = ?`,
        )
        .run(submissionId, ownerInstanceId);
      if (delInfo.changes === 1) {
        await fsPromises.rm(archiveDir, { recursive: true, force: true }).catch(() => {});
      }
      if (err instanceof ExportQueueBusyError) {
        return c.json({ error: err.message }, 503);
      }
      console.error(`[交稿生成失败] submission=${submissionId}`, err);
      return c.json({ error: '生成整书导出文件失败，请稍后重试' }, 500);
    }

    // 双快照已安全发布：必须在短写事务内按 (id, status='preparing', owner_instance_id) 条件提交状态转换，
    // pushing 阶段保留 owner_instance_id 直至外部推送完成或回调终结，便于重启精准对账
    const commitOutcome = sqlite
      .transaction(() => {
        const upd = sqlite
          .prepare(
            `UPDATE submissions
             SET status = ?, word_count = ?, chapter_count = ?, txt_file_path = ?, docx_file_path = ?,
                 external_message = ?, owner_instance_id = ?, updated_at = ?
             WHERE id = ? AND status = 'preparing' AND owner_instance_id = ?`,
          )
          .run(
            prep.willPush ? 'pushing' : 'local_archived',
            snapshot.wordCount,
            snapshot.chapterCount,
            snapshot.txtFilePath,
            snapshot.docxFilePath,
            prep.willPush
              ? '正在推送至外部审稿系统'
              : '已完成本地交稿存档，可随时下载 TXT 或 Word',
            prep.willPush ? ownerInstanceId : '',
            new Date().toISOString(),
            submissionId,
            ownerInstanceId,
          );
        if (upd.changes === 1) {
          return { kind: 'committed' as const };
        }
        const liveRow = sqlite
          .prepare<[string], { id: string; status: string }>(
            `SELECT id, status FROM submissions WHERE id = ?`,
          )
          .get(submissionId);
        return liveRow
          ? { kind: 'superseded' as const, status: liveRow.status }
          : { kind: 'deleted' as const };
      })
      .immediate();

    if (commitOutcome.kind === 'deleted') {
      await fsPromises.rm(archiveDir, { recursive: true, force: true }).catch(() => {});
      return c.json({ error: '交稿生成期间作品已被删除或任务已取消，已自动清理临时快照' }, 409);
    }
    if (commitOutcome.kind === 'superseded') {
      return c.json({ error: '交稿记录已被其他实例接管处理，请刷新查看最新状态' }, 409);
    }

    // 步骤 3：若启用外部交稿推送，在双快照已落盘后推送，且按状态条件更新避免覆盖抢先到达的回调终态
    if (prep.willPush) {
      const payload = JSON.stringify({
        submissionId,
        workId,
        workTitle: prep.workTitle,
        authorName: prep.exportInput.authorName,
        versionLabel: prep.versionLabel,
        wordCount: snapshot.wordCount,
        chapterCount: snapshot.chapterCount,
        note: parsed.data.note,
        submittedAt: now,
      });
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (prep.webhookSecretEnc) {
        const secret = decryptSecret(prep.webhookSecretEnc, config.appSecret);
        headers['x-luobi-signature'] = signWebhookPayload(payload, secret);
      }

      let nextStatus: SubmissionStatus = 'failed';
      let externalRef: string | null = null;
      let externalMessage = '本地稿件已保存，但连接外部审稿系统超时或失败';

      try {
        const resp = await fetch(prep.webhookUrl, {
          method: 'POST',
          headers,
          body: payload,
          signal: AbortSignal.timeout(15000),
        });
        if (resp.ok) {
          const respData = (await resp.json().catch(() => ({}))) as {
            externalRef?: string;
            message?: string;
          };
          nextStatus = 'submitted';
          externalRef = respData.externalRef ?? null;
          externalMessage = respData.message || '已同步提交至外部审稿系统';
        } else {
          externalMessage = `本地稿件已保存，但同步外部审稿系统失败（状态码 ${resp.status}）`;
        }
      } catch {
        // 保留超时失败文案，本地快照已安全落盘
      }

      // 仅当记录仍处于 pushing 时才写入推送结果，防止覆盖外部已抢先发来的 approved/rejected 回调
      sqlite
        .prepare(
          `UPDATE submissions
           SET status = ?, external_ref = COALESCE(external_ref, ?), external_message = ?, owner_instance_id = '', updated_at = ?
           WHERE id = ? AND status = 'pushing'`,
        )
        .run(nextStatus, externalRef, externalMessage, new Date().toISOString(), submissionId);
    }

    const created = db.select().from(submissions).where(eq(submissions.id, submissionId)).get();
    return c.json(
      { submission: created ? toSubmissionDTO(created, prep.workTitle) : null },
      201,
    );
  });

  // 下载已固化的交稿整书快照（按交稿编号重建固定路径 + realpath + 普通文件校验，防链接穿越）
  app.get('/:submissionId/download/:format', async (c) => {
    const user = c.get('currentUser');
    const submissionId = c.req.param('submissionId');
    const format = c.req.param('format');
    if (format !== 'txt' && format !== 'docx') {
      return c.json({ error: '仅支持下载 txt 或 docx 格式' }, 400);
    }

    const sub = db
      .select()
      .from(submissions)
      .where(and(eq(submissions.id, submissionId), eq(submissions.ownerId, user.id)))
      .get();
    if (!sub) return c.json({ error: '交稿记录不存在或无下载权限' }, 404);

    const archiveHash = crypto.createHash('sha256').update(sub.id).digest('hex');
    const expectedPath = path.join(
      path.resolve(config.exportsDir),
      archiveHash,
      format === 'txt' ? 'manuscript.txt' : 'manuscript.docx',
    );
    let realRoot: string;
    let realTarget: string;
    try {
      realRoot = fs.realpathSync(config.exportsDir);
      const lstat = fs.lstatSync(expectedPath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        return c.json({ error: '非法文件类型' }, 403);
      }
      realTarget = fs.realpathSync(expectedPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return c.json({ error: '快照文件不存在' }, 404);
      }
      return c.json({ error: '读取快照文件失败' }, 500);
    }
    if (!realTarget.startsWith(realRoot + path.sep)) {
      return c.json({ error: '非法文件路径' }, 403);
    }

    // 先安全打开目标文件描述符（O_NOFOLLOW 杜绝打开瞬间符号链接替换），并对同一句柄执行 fstat 校验长度与类型
    let fileHandle: FileHandle;
    let fileSize: number;
    try {
      const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
      fileHandle = await fsPromises.open(realTarget, openFlags);
      try {
        const fstat = await fileHandle.stat();
        if (!fstat.isFile()) {
          await fileHandle.close().catch(() => {});
          return c.json({ error: '非法文件类型' }, 403);
        }
        fileSize = fstat.size;
      } catch (err) {
        await fileHandle.close().catch(() => {});
        throw err;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        return c.json({ error: '快照文件不存在' }, 404);
      }
      if (code === 'ELOOP') {
        return c.json({ error: '非法文件类型' }, 403);
      }
      return c.json({ error: '读取快照文件失败' }, 500);
    }

    let workTitle = '落笔成章作品';
    try {
      const work = db
        .select({ title: works.title })
        .from(works)
        .where(eq(works.id, sub.workId))
        .get();
      if (work?.title) {
        workTitle = work.title;
      }
    } catch (err) {
      await fileHandle.close().catch(() => {});
      throw err;
    }
    const safeName = workTitle.replace(/[\\/:*?"<>|]/g, '_');
    const downloadName = encodeURIComponent(`${safeName}-${sub.versionLabel}.${format}`);
    const responseHeaders: Record<string, string> = {
      'Content-Type':
        format === 'txt'
          ? 'text/plain; charset=utf-8'
          : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Length': String(fileSize),
      'Content-Disposition': `attachment; filename*=UTF-8''${downloadName}`,
      'X-Content-Type-Options': 'nosniff',
    };

    // Hono 用 GET 路由处理 HEAD 时会直接丢弃响应体而不消费/cancel 流；
    // 识别原始 HEAD 请求并在同 fd fstat 后立即关闭 FileHandle，彻底杜绝大文件 HEAD 句柄泄漏
    if (c.req.method.toUpperCase() === 'HEAD') {
      await fileHandle.close().catch(() => {});
      return new Response(null, { status: 200, headers: responseHeaders });
    }

    // 基于已打开 FileHandle 的 pull 驱动 Web 流：具备原生反压并纳入优雅排空追踪（EOF/取消/异常均只结算一次）
    const CHUNK_SIZE = 64 * 1024;
    let offset = 0;
    let closed = false;
    drainController?.trackStreamStart();
    const closeHandle = async () => {
      if (closed) return;
      closed = true;
      try {
        await fileHandle.close().catch(() => {});
      } finally {
        drainController?.trackStreamEnd();
      }
    };

    const bodyStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (closed) return;
        const remaining = fileSize - offset;
        if (remaining <= 0) {
          await closeHandle();
          controller.close();
          return;
        }
        const toRead = Math.min(CHUNK_SIZE, remaining);
        const buf = Buffer.allocUnsafe(toRead);
        try {
          const { bytesRead } = await fileHandle.read(buf, 0, toRead, offset);
          if (bytesRead === 0) {
            await closeHandle();
            controller.error(new Error('快照文件在下载过程中发生截断'));
            return;
          }
          offset += bytesRead;
          controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, bytesRead));
          if (offset >= fileSize) {
            await closeHandle();
            controller.close();
          }
        } catch (err) {
          await closeHandle();
          controller.error(err);
        }
      },
      async cancel() {
        await closeHandle();
      },
    });

    return new Response(bodyStream, {
      headers: responseHeaders,
    });
  });

  return app;
}
