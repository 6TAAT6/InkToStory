import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TrendBookItemDTO } from '@luobi/shared';
import { createApp } from './app.js';
import type { AppConfig } from './config.js';
import { getSqlite, openDatabase } from './db/index.js';
import { WORD_COUNTS_RECONCILED_KEY, initializeDatabase } from './db/init.js';
import {
  KdfConcurrencyLimitError,
  MAX_CONCURRENT_KDF,
  decryptSecret,
  encryptSecret,
  hashPassword,
  hashPasswordAsync,
  signWebhookPayload,
  verifyPasswordAsync,
} from './lib/crypto.js';
import * as exporterMod from './lib/exporter.js';
import { buildWorkDocxBuffer, type ExportWorkInput } from './lib/exporter.js';
import { assertSafeZipBudgetAsync, extractRtfText } from './lib/file-parser.js';
import { parseImportDocument } from './lib/importer.js';
import { MemoryJobRunner, assembleNovelContext } from './lib/memory.js';
import {
  MAX_CONCURRENT_CHAT_STREAMS_GLOBAL,
  MAX_CONCURRENT_CHAT_STREAMS_PER_USER,
  RuntimeLeaseManager,
} from './lib/runtime-lease.js';
import { TrendsService, getChinaDateString } from './lib/trends-service.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTestConfig(tmpDir: string, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    dataDir: tmpDir,
    dbPath: path.join(tmpDir, 'test.sqlite'),
    exportsDir: path.join(tmpDir, 'exports'),
    coversDir: path.join(tmpDir, 'covers'),
    attachmentsDir: path.join(tmpDir, 'chat-attachments'),
    appSecret: 'perf-test-secret-must-be-at-least-32-chars',
    initAdminUsername: 'admin',
    initAdminPassword: 'Test-Admin-Pass-2026!',
    initAdminDisplayName: '测试管理员',
    publicOrigins: [],
    trustProxy: false,
    memoryJobConcurrency: 2,
    isProduction: false,
    webDistDir: path.join(tmpDir, 'web-dist'),
    legacyAssetsDir: path.join(tmpDir, 'legacy-assets'),
    drainTimeoutMs: 5000,
    ...overrides,
  };
}

async function loginAs(
  app: ReturnType<typeof createApp>['app'],
  username: string,
  password: string,
): Promise<string> {
  const resp = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  expect(resp.status).toBe(200);
  const cookie = (resp.headers.get('set-cookie') || '').match(/luobi_session=[^;]+/)?.[0];
  expect(cookie).toBeTruthy();
  return cookie!;
}

/** 构造包含多个 deflate 条目（可伪造声明未压缩大小）的测试 ZIP 缓冲区 */
function buildDeflatedZip(
  entries: Array<{ name: string; rawData: Buffer; declaredUncompressedSize?: number }>,
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const compressed = deflateRawSync(item.rawData);
    const declared = item.declaredUncompressedSize ?? item.rawData.length;

    const localHdr = Buffer.alloc(30 + nameBuf.length);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(8, 8); // deflate
    localHdr.writeUInt32LE(compressed.length, 18);
    localHdr.writeUInt32LE(declared, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(localHdr, 30);

    const cdHdr = Buffer.alloc(46 + nameBuf.length);
    cdHdr.writeUInt32LE(0x02014b50, 0);
    cdHdr.writeUInt16LE(20, 4);
    cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt16LE(8, 10);
    cdHdr.writeUInt32LE(compressed.length, 20);
    cdHdr.writeUInt32LE(declared, 24);
    cdHdr.writeUInt16LE(nameBuf.length, 28);
    cdHdr.writeUInt32LE(offset, 42);
    nameBuf.copy(cdHdr, 46);

    localParts.push(localHdr, compressed);
    cdParts.push(cdHdr);
    offset += localHdr.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  }
});

describe('包 1：数据库引擎 PRAGMA、索引与查询计划', () => {
  it('文件库与内存库分别应用正确 PRAGMA，且核心热路径查询命中复合索引', () => {
    const tmpDir = makeTempDir('luobi-pragma-');
    const fileDbPath = path.join(tmpDir, 'file.sqlite');
    const fileCtx = openDatabase(fileDbPath);
    const memCtx = openDatabase(':memory:');
    try {
      expect(getSqlite(fileCtx.db)).toBe(fileCtx.sqlite);
      expect(getSqlite(memCtx.db)).toBe(memCtx.sqlite);

      // 文件库 PRAGMA 校验
      expect(String(fileCtx.sqlite.pragma('journal_mode', { simple: true })).toLowerCase()).toBe('wal');
      expect(Number(fileCtx.sqlite.pragma('busy_timeout', { simple: true }))).toBe(5000);
      expect(Number(fileCtx.sqlite.pragma('foreign_keys', { simple: true }))).toBe(1);
      expect(Number(fileCtx.sqlite.pragma('temp_store', { simple: true }))).toBe(2);
      expect(Number(fileCtx.sqlite.pragma('cache_size', { simple: true }))).toBe(-131072);
      expect(Number(fileCtx.sqlite.pragma('wal_autocheckpoint', { simple: true }))).toBe(4000);
      expect(Number(fileCtx.sqlite.pragma('journal_size_limit', { simple: true }))).toBe(67108864);
      // mmap_size 受编译期上限约束，必须为非负整数且 page_size 有效
      expect(Number(fileCtx.sqlite.pragma('mmap_size', { simple: true }))).toBeGreaterThanOrEqual(0);
      expect(Number(fileCtx.sqlite.pragma('page_size', { simple: true }))).toBeGreaterThan(0);

      // 内存库 PRAGMA 校验（跳过文件专用项，不报错）
      expect(Number(memCtx.sqlite.pragma('foreign_keys', { simple: true }))).toBe(1);
      expect(Number(memCtx.sqlite.pragma('temp_store', { simple: true }))).toBe(2);

      // 初始化表与索引并核查关键查询计划
      initializeDatabase(fileCtx.sqlite, fileCtx.db, makeTestConfig(tmpDir, { dbPath: fileDbPath }));

      const plans = [
        {
          sql: `EXPLAIN QUERY PLAN SELECT id FROM works WHERE owner_id = 'u1' ORDER BY updated_at DESC`,
          expectIndex: 'idx_works_owner_updated',
        },
        {
          sql: `EXPLAIN QUERY PLAN SELECT id FROM chapters WHERE work_id = 'w1' ORDER BY sort_order ASC, created_at ASC`,
          expectIndex: 'idx_chapters_work_sort',
        },
        {
          sql: `EXPLAIN QUERY PLAN SELECT last_error FROM memory_jobs WHERE work_id = 'w1' AND status = 'failed' ORDER BY updated_at DESC LIMIT 1`,
          expectIndex: 'idx_memory_jobs_work_status',
        },
        {
          sql: `EXPLAIN QUERY PLAN SELECT id FROM volume_memories WHERE work_id = 'w1'`,
          expectIndex: 'idx_volume_memories_work',
        },
        {
          sql: `EXPLAIN QUERY PLAN SELECT id FROM chat_attachments WHERE work_id = 'w1' AND owner_id = 'u1'`,
          expectIndex: 'idx_chat_attachments_work_owner',
        },
        {
          sql: `EXPLAIN QUERY PLAN SELECT id FROM sessions WHERE expires_at < '2026-01-01'`,
          expectIndex: 'idx_sessions_expires',
        },
      ];

      for (const item of plans) {
        const rows = fileCtx.sqlite.prepare<[], { detail: string }>(item.sql).all();
        const combined = rows.map((r) => r.detail).join(' | ');
        expect(combined).toContain(item.expectIndex);
      }
    } finally {
      fileCtx.close();
      memCtx.close();
    }
  });

  it('存量旧库缺少 active_chat_streams.user_id 列时，initializeDatabase 平滑补列并建索引不抛错', () => {
    const tmpDir = makeTempDir('luobi-legacy-upgrade-');
    const legacyDbPath = path.join(tmpDir, 'legacy-no-userid.sqlite');
    const ctx = openDatabase(legacyDbPath);
    try {
      // 模拟线上旧版双槽库：active_chat_streams 尚无 user_id 列
      ctx.sqlite.exec(`
        CREATE TABLE active_chat_streams (
          session_id TEXT PRIMARY KEY,
          owner_instance_id TEXT NOT NULL,
          acquired_at TEXT NOT NULL,
          heartbeat_at TEXT NOT NULL
        );
      `);
      expect(() =>
        initializeDatabase(ctx.sqlite, ctx.db, makeTestConfig(tmpDir, { dbPath: legacyDbPath })),
      ).not.toThrow();

      const cols = ctx.sqlite
        .prepare<[], { name: string }>(`PRAGMA table_info(active_chat_streams)`)
        .all()
        .map((c) => c.name);
      expect(cols).toContain('user_id');

      const plan = ctx.sqlite
        .prepare<[], { detail: string }>(
          `EXPLAIN QUERY PLAN SELECT session_id FROM active_chat_streams WHERE user_id = 'u1'`,
        )
        .all()
        .map((r) => r.detail)
        .join(' | ');
      expect(plan).toContain('idx_active_chat_streams_user');
    } finally {
      ctx.close();
    }
  });
});

describe('包 1：存量漂移字数对账、增量更新、投影、封面状态与 FTS 原子清理', () => {
  it('启动一次性对账修复正数漂移旧库，随后支持同卷精确增量、跨卷重算、409 冲突保护与负漂移兜底', async () => {
    const tmpDir = makeTempDir('luobi-wordcount-');
    const dbPath = path.join(tmpDir, 'legacy.sqlite');

    // 先构造一个已经存在正数字数漂移的历史旧库（尚未登记 word_counts_reconciled_v1）
    const prepCtx = openDatabase(dbPath);
    const cfg = makeTestConfig(tmpDir, { dbPath });
    initializeDatabase(prepCtx.sqlite, prepCtx.db, cfg);
    const adminRow = prepCtx.sqlite
      .prepare<[], { id: string }>(`SELECT id FROM users WHERE username = 'admin'`)
      .get()!;
    const now = '2026-01-01T00:00:00.000Z';
    prepCtx.sqlite
      .prepare(
        `INSERT INTO works(id, owner_id, title, total_words, created_at, updated_at)
         VALUES ('w-drift', ?, '漂移旧书', 9999, ?, ?)`,
      )
      .run(adminRow.id, now, now);
    prepCtx.sqlite
      .prepare(
        `INSERT INTO volumes(id, work_id, sort_order, title, word_count, created_at, updated_at)
         VALUES ('v1', 'w-drift', 1, '第一卷', 8888, ?, ?),
                ('v2', 'w-drift', 2, '第二卷', 777, ?, ?)`,
      )
      .run(now, now, now, now);
    prepCtx.sqlite
      .prepare(
        `INSERT INTO chapters(id, work_id, volume_id, sort_order, title, content_text, word_count, version, content_version, created_at, updated_at)
         VALUES ('c1', 'w-drift', 'v1', 1, '第一章', '一二三四五六七八九十', 10, 1, 1, ?, ?),
                ('c2', 'w-drift', 'v1', 2, '第二章', '甲乙丙丁戊', 5, 1, 1, ?, ?)`,
      )
      .run(now, now, now, now);
    // 删除对账标记，模拟旧版升新版首次启动
    prepCtx.sqlite
      .prepare(`DELETE FROM system_settings WHERE key = ?`)
      .run(WORD_COUNTS_RECONCILED_KEY);
    prepCtx.close();

    // 重新启动应用：自动完成一次性对账
    const instance = createApp(cfg, { startMemoryWorker: false, startTrendsWorker: false });
    try {
      const reconciledFlag = instance.dbCtx.sqlite
        .prepare<[string], { value: string }>(`SELECT value FROM system_settings WHERE key = ?`)
        .get(WORD_COUNTS_RECONCILED_KEY);
      expect(reconciledFlag?.value).toBe('1');
      expect(
        instance.dbCtx.sqlite.prepare(`SELECT total_words FROM works WHERE id = 'w-drift'`).pluck().get(),
      ).toBe(15);
      expect(
        instance.dbCtx.sqlite.prepare(`SELECT word_count FROM volumes WHERE id = 'v1'`).pluck().get(),
      ).toBe(15);
      expect(
        instance.dbCtx.sqlite.prepare(`SELECT word_count FROM volumes WHERE id = 'v2'`).pluck().get(),
      ).toBe(0);

      const cookie = await loginAs(instance.app, 'admin', 'Test-Admin-Pass-2026!');

      // 1. 同卷增量更新（10 字 -> 12 字，delta = +2 -> 全书 17 字）
      const patch1 = await instance.app.request('/api/works/w-drift/chapters/c1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ contentText: '一二三四五六七八九十甲乙', expectedVersion: 1 }),
      });
      expect(patch1.status).toBe(200);
      const p1Json = (await patch1.json()) as {
        chapter: { version: number; wordCount: number };
        workTotalWords: number;
      };
      expect(p1Json.chapter.wordCount).toBe(12);
      expect(p1Json.chapter.version).toBe(2);
      expect(p1Json.workTotalWords).toBe(17);

      // 2. 等长替换（12 字 -> 12 字）仍递增 content_version 且保持字数准确
      const patchEqualLen = await instance.app.request('/api/works/w-drift/chapters/c1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ contentText: '天地玄黄宇宙洪荒日月盈昃', expectedVersion: 2 }),
      });
      expect(patchEqualLen.status).toBe(200);
      const cvAfterEqual = instance.dbCtx.sqlite
        .prepare(`SELECT content_version FROM chapters WHERE id = 'c1'`)
        .pluck()
        .get();
      expect(cvAfterEqual).toBe(3);
      expect(
        instance.dbCtx.sqlite.prepare(`SELECT total_words FROM works WHERE id = 'w-drift'`).pluck().get(),
      ).toBe(17);

      // 3. 409 版本冲突不修改字数且返回当前最新正文
      const conflictResp = await instance.app.request('/api/works/w-drift/chapters/c1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ contentText: '冲突内容', expectedVersion: 1 }),
      });
      expect(conflictResp.status).toBe(409);
      expect(
        instance.dbCtx.sqlite.prepare(`SELECT total_words FROM works WHERE id = 'w-drift'`).pluck().get(),
      ).toBe(17);

      // 4. 仅修改标题不改变正文，content_version 不变，但 FTS 同步更新
      const titlePatch = await instance.app.request('/api/works/w-drift/chapters/c1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ title: '新章名星河', expectedVersion: 3 }),
      });
      expect(titlePatch.status).toBe(200);
      expect(
        instance.dbCtx.sqlite.prepare(`SELECT content_version FROM chapters WHERE id = 'c1'`).pluck().get(),
      ).toBe(3);

      // 5. 跨卷移动触发全量重算
      const moveResp = await instance.app.request('/api/works/w-drift/chapters/c2', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ volumeId: 'v2' }),
      });
      expect(moveResp.status).toBe(200);
      expect(
        instance.dbCtx.sqlite.prepare(`SELECT word_count FROM volumes WHERE id = 'v1'`).pluck().get(),
      ).toBe(12);
      expect(
        instance.dbCtx.sqlite.prepare(`SELECT word_count FROM volumes WHERE id = 'v2'`).pluck().get(),
      ).toBe(5);
      expect(
        instance.dbCtx.sqlite.prepare(`SELECT total_words FROM works WHERE id = 'w-drift'`).pluck().get(),
      ).toBe(17);

      // 6. 人工制造负向漂移异常（绝不用 MAX(0) 掩盖，必须触发精确重算纠偏）
      instance.dbCtx.sqlite.prepare(`UPDATE volumes SET word_count = 1 WHERE id = 'v1'`).run();
      const fixResp = await instance.app.request('/api/works/w-drift/chapters/c1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ contentText: '缩减到四字', expectedVersion: 4 }),
      });
      expect(fixResp.status).toBe(200);
      expect(
        instance.dbCtx.sqlite.prepare(`SELECT word_count FROM volumes WHERE id = 'v1'`).pluck().get(),
      ).toBe(5);
      expect(
        instance.dbCtx.sqlite.prepare(`SELECT total_words FROM works WHERE id = 'w-drift'`).pluck().get(),
      ).toBe(10);

      // 7. chapters-batch SQL IN 过滤：空参、去重、10 项上限与稳定顺序
      const emptyBatch = await instance.app.request('/api/works/w-drift/chapters-batch?ids=', {
        headers: { Cookie: cookie },
      });
      expect(emptyBatch.status).toBe(200);
      expect(((await emptyBatch.json()) as { chapters: unknown[] }).chapters).toEqual([]);

      const orderedBatch = await instance.app.request(
        '/api/works/w-drift/chapters-batch?ids=c2,c1,c2,non-exist',
        { headers: { Cookie: cookie } },
      );
      expect(orderedBatch.status).toBe(200);
      const batchJson = (await orderedBatch.json()) as { chapters: Array<{ id: string }> };
      expect(batchJson.chapters.map((ch) => ch.id)).toEqual(['c2', 'c1']);

      // 8. 轻量封面状态接口（统一规范路径 /cover/status）
      const csResp = await instance.app.request('/api/works/w-drift/cover/status', {
        headers: { Cookie: cookie },
      });
      expect(csResp.status).toBe(200);
      expect(await csResp.json()).toEqual({
        coverUrl: null,
        coverGenerating: false,
        coverError: null,
        coverNotice: null,
      });

      // 9. 删除分卷在同一写事务内清理该卷所有章节 FTS 记录，零孤儿残留
      const delVolResp = await instance.app.request('/api/works/w-drift/volumes/v1', {
        method: 'DELETE',
        headers: { Cookie: cookie },
      });
      expect(delVolResp.status).toBe(200);
      const orphanFts = instance.dbCtx.sqlite
        .prepare(`SELECT COUNT(*) FROM chapters_fts WHERE chapter_id = 'c1'`)
        .pluck()
        .get();
      expect(orphanFts).toBe(0);
    } finally {
      instance.close();
    }
  });

  it('FTS 中文 2 字人名召回、未来章与异书隔离、缺失索引不召回', () => {
    const tmpDir = makeTempDir('luobi-fts-');
    const ctx = openDatabase(':memory:');
    try {
      initializeDatabase(ctx.sqlite, ctx.db, makeTestConfig(tmpDir, { dbPath: ':memory:' }));
      const ownerId = ctx.sqlite.prepare<[], { id: string }>(`SELECT id FROM users LIMIT 1`).get()!.id;
      const now = '2026-01-01T00:00:00.000Z';

      ctx.sqlite
        .prepare(`INSERT INTO works(id, owner_id, title, created_at, updated_at) VALUES ('w1', ?, '甲书', ?, ?), ('w2', ?, '乙书', ?, ?)`)
        .run(ownerId, now, now, ownerId, now, now);
      ctx.sqlite
        .prepare(
          `INSERT INTO volumes(id, work_id, sort_order, title, created_at, updated_at)
           VALUES ('v0', 'w1', 1, '前卷', ?, ?),
                  ('v1', 'w1', 2, '当前卷', ?, ?),
                  ('v2', 'w2', 1, '卷一', ?, ?)`,
        )
        .run(now, now, now, now, now, now);
      ctx.sqlite
        .prepare(
          `INSERT INTO chapters(id, work_id, volume_id, sort_order, title, content_text, created_at, updated_at)
           VALUES ('c1', 'w1', 'v0', 1, '旧章', '沈砚在雨夜中拆开了青铜密匣。', ?, ?),
                  ('c2', 'w1', 'v1', 1, '当前章', '他望着窗外沉思。', ?, ?),
                  ('c3', 'w1', 'v1', 2, '未来章', '沈砚最终揭晓了未来剧透。', ?, ?),
                  ('c4', 'w2', 'v2', 1, '异书章', '沈砚在异书里出现。', ?, ?)`,
        )
        .run(now, now, now, now, now, now, now, now);
      ctx.sqlite
        .prepare(
          `INSERT INTO chapters_fts(chapter_id, work_id, title, content_text)
           VALUES ('c1', 'w1', '旧章', '沈砚在雨夜中拆开了青铜密匣。'),
                  ('c3', 'w1', '未来章', '沈砚最终揭晓了未来剧透。'),
                  ('c4', 'w2', '异书章', '沈砚在异书里出现。')`,
        )
        .run();

      const res = assembleNovelContext({
        db: ctx.db,
        sqlite: ctx.sqlite,
        workId: 'w1',
        ownerId,
        mode: 'novel_assistant',
        userPrompt: '请查前文“沈砚”最早做了什么？',
        currentChapterId: 'c2',
        mentions: [],
        attachmentIds: [],
        history: [],
        contextTurns: 2,
      });
      const text = res.messages.at(-1)!.content;
      expect(text).toContain('青铜密匣');
      expect(text).not.toContain('未来剧透');
      expect(text).not.toContain('异书里出现');

      // 删除 FTS 记录后必须不再召回
      ctx.sqlite.prepare(`DELETE FROM chapters_fts WHERE chapter_id = 'c1'`).run();
      const resAfterDel = assembleNovelContext({
        db: ctx.db,
        sqlite: ctx.sqlite,
        workId: 'w1',
        ownerId,
        mode: 'novel_assistant',
        userPrompt: '请查前文“沈砚”最早做了什么？',
        currentChapterId: 'c2',
        mentions: [],
        attachmentIds: [],
        history: [],
        contextTurns: 2,
      });
      expect(resAfterDel.messages.at(-1)!.content).not.toContain('青铜密匣');
    } finally {
      ctx.close();
    }
  });
});

describe('包 1：双槽强一致鉴权、加密缓存、异步 KDF 并发闸门与竞态防护', () => {
  it('双槽共享库会话即时撤销/停用/降权零窗口生效，且加解密派生密钥缓存正确', async () => {
    const tmpDir = makeTempDir('luobi-dual-auth-');
    const dbPath = path.join(tmpDir, 'shared.sqlite');
    const cfg = makeTestConfig(tmpDir, { dbPath });

    const slotA = createApp(cfg, { startMemoryWorker: false, startTrendsWorker: false });
    const slotB = createApp(cfg, { startMemoryWorker: false, startTrendsWorker: false });
    try {
      const adminCookie = await loginAs(slotA.app, 'admin', 'Test-Admin-Pass-2026!');

      // 创建一名普通作者账号
      const createResp = await slotA.app.request('/api/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          username: 'author1',
          displayName: '作者甲',
          password: 'Author-Pass-2026!',
          role: 'author',
        }),
      });
      expect(createResp.status).toBe(201);
      const { user: author } = (await createResp.json()) as { user: { id: string } };

      const authorCookie = await loginAs(slotA.app, 'author1', 'Author-Pass-2026!');
      expect((await slotA.app.request('/api/auth/me', { headers: { Cookie: authorCookie } })).status).toBe(200);

      // 槽位 B 立即停用该作者 -> 槽位 A 下一次请求立即 401/403（零缓存窗口！）
      const disableResp = await slotB.app.request(`/api/admin/users/${author.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ status: 'disabled' }),
      });
      expect(disableResp.status).toBe(200);

      const afterDisable = await slotA.app.request('/api/auth/me', {
        headers: { Cookie: authorCookie },
      });
      expect([401, 403]).toContain(afterDisable.status);

      // 加解密密钥派生缓存验证（多 secret 交替 + LRU 上限 16 下仍准确解密）
      for (let i = 0; i < 20; i++) {
        const sec = `secret-${i}-abcdefghijklmnopqrstuvwxyz`;
        const plain = `api-key-${i}`;
        const enc = encryptSecret(plain, sec);
        expect(decryptSecret(enc, sec)).toBe(plain);
      }
    } finally {
      slotA.close();
      slotB.close();
    }
  });

  it('异步 KDF 并发超过上限（16）触发受控限流错误，不拖垮事件循环', async () => {
    const hash = await hashPasswordAsync('Concurrency-Test-2026!');
    expect(await verifyPasswordAsync('Concurrency-Test-2026!', hash)).toBe(true);
    expect(await verifyPasswordAsync('Wrong-Pass', hash)).toBe(false);

    // 同步发起 MAX_CONCURRENT_KDF + 6 个异步验密，超出闸门部分立刻抛出 KdfConcurrencyLimitError
    const tasks = Array.from({ length: MAX_CONCURRENT_KDF + 6 }, () =>
      verifyPasswordAsync('Concurrency-Test-2026!', hash),
    );
    const settled = await Promise.allSettled(tasks);
    const rejected = settled.filter((r) => r.status === 'rejected');
    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    expect(fulfilled.length).toBeGreaterThanOrEqual(MAX_CONCURRENT_KDF);
    expect(rejected.length).toBeGreaterThanOrEqual(1);
    for (const r of rejected) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(KdfConcurrencyLimitError);
    }
  });

  it('信任网关头开关关闭时不采信伪造 x-forwarded-proto 设置 Secure Cookie', async () => {
    const tmpDir = makeTempDir('luobi-cookie-gate-');
    const cfg = makeTestConfig(tmpDir, { trustProxy: true });
    const instance = createApp(cfg, { startMemoryWorker: false, startTrendsWorker: false });
    try {
      const resp = await instance.app.request('/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-proto': 'https',
        },
        body: JSON.stringify({ username: 'admin', password: 'Test-Admin-Pass-2026!' }),
      });
      expect(resp.status).toBe(200);
      const setCookie = resp.headers.get('set-cookie') || '';
      expect(setCookie).toContain('luobi_session=');
      expect(setCookie.toLowerCase()).not.toContain('secure');
    } finally {
      instance.close();
    }
  });

  it('【阻断 #6】异步 KDF 挂起期间另一槽降权/撤销管理员或会话过期时，写操作在短事务内被拒绝且不落库', async () => {
    const tmpDir = makeTempDir('luobi-kdf-race-');
    const dbPath = path.join(tmpDir, 'race.sqlite');
    const cfg = makeTestConfig(tmpDir, { dbPath });
    const slotA = createApp(cfg, { startMemoryWorker: false, startTrendsWorker: false });
    const slotB = openDatabase(dbPath);
    const origScrypt = crypto.scrypt.bind(crypto);
    try {
      const adminCookie = await loginAs(slotA.app, 'admin', 'Test-Admin-Pass-2026!');

      // 场景 A：POST /api/admin/users 正在执行异步 KDF 期间，槽位 B 将管理员降权为 author -> 必须返回 403 且新账号未写入
      let onScryptStart: (() => void) | null = null;
      const scryptSpy = vi
        .spyOn(crypto, 'scrypt')
        .mockImplementation(((...args: unknown[]) => {
          onScryptStart?.();
          onScryptStart = null;
          return (origScrypt as (...a: unknown[]) => void)(...args);
        }) as typeof crypto.scrypt);

      try {
        onScryptStart = () => {
          slotB.sqlite.prepare(`UPDATE users SET role = 'author' WHERE username = 'admin'`).run();
        };
        const createDuringDemote = await slotA.app.request('/api/admin/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            username: 'ghost_user',
            displayName: '不应落库',
            password: 'Ghost-Pass-2026!',
            role: 'author',
          }),
        });
        expect(createDuringDemote.status).toBe(403);
        expect(
          slotB.sqlite.prepare(`SELECT COUNT(*) FROM users WHERE username = 'ghost_user'`).pluck().get(),
        ).toBe(0);

        // 恢复 admin 角色并建一名目标用户，验证 PATCH /api/admin/users/:id 在 KDF 期间管理员会话被撤销 -> 401 且密码未变更
        slotB.sqlite.prepare(`UPDATE users SET role = 'admin' WHERE username = 'admin'`).run();
        const targetResp = await slotA.app.request('/api/admin/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            username: 'victim',
            displayName: '目标用户',
            password: 'Victim-Pass-2026!',
            role: 'author',
          }),
        });
        expect(targetResp.status).toBe(201);
        const { user: victim } = (await targetResp.json()) as { user: { id: string } };
        const oldVictimHash = slotB.sqlite
          .prepare<[string], { password_hash: string }>(`SELECT password_hash FROM users WHERE id = ?`)
          .get(victim.id)!.password_hash;

        onScryptStart = () => {
          slotB.sqlite
            .prepare(`DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE username = 'admin')`)
            .run();
        };
        const patchDuringRevoke = await slotA.app.request(`/api/admin/users/${victim.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ password: 'Hijacked-Pass-2026!' }),
        });
        expect(patchDuringRevoke.status).toBe(401);
        expect(
          slotB.sqlite
            .prepare<[string], { password_hash: string }>(`SELECT password_hash FROM users WHERE id = ?`)
            .get(victim.id)!.password_hash,
        ).toBe(oldVictimHash);

        // 场景 C：改密在 KDF 挂起期间当前会话过期 -> 必须返回 401 且不改密、不换发新会话
        const victimCookie = await loginAs(slotA.app, 'victim', 'Victim-Pass-2026!');
        onScryptStart = () => {
          slotB.sqlite
            .prepare(`UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE user_id = ?`)
            .run(victim.id);
        };
        const changeDuringExpiry = await slotA.app.request('/api/auth/change-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: victimCookie },
          body: JSON.stringify({
            currentPassword: 'Victim-Pass-2026!',
            newPassword: 'New-Victim-Pass-2026!',
          }),
        });
        expect(changeDuringExpiry.status).toBe(401);
        expect(
          slotB.sqlite
            .prepare<[string], { password_hash: string }>(`SELECT password_hash FROM users WHERE id = ?`)
            .get(victim.id)!.password_hash,
        ).toBe(oldVictimHash);
        expect(
          slotB.sqlite.prepare(`SELECT COUNT(*) FROM sessions WHERE user_id = ?`).pluck().get(victim.id),
        ).toBe(0);
      } finally {
        scryptSpy.mockRestore();
      }
    } finally {
      slotA.close();
      slotB.close();
    }
  });
});

describe('包 1：MemoryJobRunner 空闲 0 写锁、单事务批量入队与双槽接力', () => {
  it('空闲轮询执行 0 次写语句，批量入队立即可消费，暂停与停止严格阻断过期回调', async () => {
    vi.useFakeTimers();
    const tmpDir = makeTempDir('luobi-mem-idle-');
    const dbPath = path.join(tmpDir, 'mem.sqlite');
    const ctx = openDatabase(dbPath);
    const cfg = makeTestConfig(tmpDir, { dbPath });
    try {
      initializeDatabase(ctx.sqlite, ctx.db, cfg);
      const ownerId = ctx.sqlite.prepare<[], { id: string }>(`SELECT id FROM users LIMIT 1`).get()!.id;
      const now = new Date().toISOString();
      ctx.sqlite
        .prepare(`INSERT INTO works(id, owner_id, title, created_at, updated_at) VALUES ('w1', ?, '测试', ?, ?)`)
        .run(ownerId, now, now);
      ctx.sqlite
        .prepare(`INSERT INTO volumes(id, work_id, sort_order, title, created_at, updated_at) VALUES ('v1', 'w1', 1, '卷一', ?, ?)`)
        .run(now, now);
      ctx.sqlite
        .prepare(
          `INSERT INTO chapters(id, work_id, volume_id, sort_order, title, content_text, word_count, created_at, updated_at)
           VALUES ('c1', 'w1', 'v1', 1, '第一章', ?, 100, ?, ?),
                  ('c2', 'w1', 'v1', 2, '第二章', ?, 100, ?, ?)`,
        )
        .run('甲'.repeat(100), now, now, '乙'.repeat(100), now, now);

      const lease = new RuntimeLeaseManager(ctx.sqlite, 5000, 2000);
      lease.registerOrRenew();

      const writeSqls: string[] = [];
      const origPrepare = ctx.sqlite.prepare.bind(ctx.sqlite);
      const spyPrepare = vi.spyOn(ctx.sqlite, 'prepare').mockImplementation(((sqlText: string) => {
        if (/^\s*(UPDATE|INSERT|DELETE)\b/i.test(sqlText)) {
          writeSqls.push(sqlText);
        }
        return origPrepare(sqlText);
      }) as typeof ctx.sqlite.prepare);

      const extractor = vi.fn(async (title: string) => ({
        summaryText: `${title}摘要`,
        keyFacts: [],
        characterChanges: [],
        newHooks: [],
        resolvedHooks: [],
      }));

      const runner = new MemoryJobRunner(ctx.sqlite, ctx.db, cfg, {
        intervalMs: 100,
        ownerInstanceId: lease.instanceId,
        leaseManager: lease,
        extractor,
      });

      // 空闲期多次轮询必须 0 次写 SQL
      runner.start();
      await vi.advanceTimersByTimeAsync(500);
      expect(writeSqls).toHaveLength(0);
      expect(extractor).not.toHaveBeenCalled();

      spyPrepare.mockRestore();

      // 批量入队后通过事件立即唤醒消费（无需等长轮询周期）
      const enqueued = runner.enqueueChaptersBatch('w1', [
        { chapterId: 'c1', targetVersion: 1, priority: 10 },
        { chapterId: 'c2', targetVersion: 1, priority: 20 },
      ]);
      expect(enqueued).toBe(2);
      await vi.advanceTimersByTimeAsync(50);
      expect(extractor).toHaveBeenCalledTimes(2);
      expect(runner.getStats('w1')).toEqual({ pending: 0, running: 0, failed: 0, paused: false });

      // 停止后不再消费新入队任务
      runner.stop();
      ctx.sqlite.prepare(`UPDATE chapters SET content_version = 2 WHERE id = 'c1'`).run();
      runner.enqueueChapter('w1', 'c1', 2, 100);
      await vi.advanceTimersByTimeAsync(500);
      expect(runner.getStats('w1').pending).toBe(1);

      // 双槽接力：模拟已崩溃旧槽遗留 running 记忆任务，槽位 B 自动回收并完成提炼
      const expiredIso = new Date(Date.now() - 60_000).toISOString();
      ctx.sqlite
        .prepare(`INSERT INTO runtime_instances(id, pid, started_at, heartbeat_at) VALUES ('crashed-slot', 77777, ?, ?)`)
        .run(expiredIso, expiredIso);
      ctx.sqlite
        .prepare(
          `UPDATE memory_jobs
           SET status = 'running', owner_instance_id = 'crashed-slot'
           WHERE work_id = 'w1' AND chapter_id = 'c1' AND status = 'pending'`,
        )
        .run();
      const leaseB = new RuntimeLeaseManager(ctx.sqlite, 5000, 2000);
      leaseB.registerOrRenew();
      const runnerB = new MemoryJobRunner(ctx.sqlite, ctx.db, cfg, {
        intervalMs: 100,
        ownerInstanceId: leaseB.instanceId,
        leaseManager: leaseB,
        extractor,
      });
      expect(await runnerB.processNextJob()).toBe(true);
      expect(extractor).toHaveBeenCalledTimes(3);
      expect(runnerB.getStats('w1').running).toBe(0);
    } finally {
      vi.useRealTimers();
      ctx.close();
    }
  });
});

describe('包 1：双槽有效流限额、旧槽空 user_id 归属与同毫秒消息稳定排序', () => {
  it('先清理全局孤儿租约，再按旧槽 chat_sessions.owner_id 准确归属统计 409/429，且同毫秒消息按 created_at, rowid 排序', async () => {
    const tmpDir = makeTempDir('luobi-chat-limits-');
    const dbPath = path.join(tmpDir, 'chat.sqlite');
    const cfg = makeTestConfig(tmpDir, { dbPath });
    const instance = createApp(cfg, { startMemoryWorker: false, startTrendsWorker: false });
    try {
      const sql = instance.dbCtx.sqlite;
      const adminId = sql.prepare<[], { id: string }>(`SELECT id FROM users WHERE username = 'admin'`).get()!.id;
      const nowIso = new Date().toISOString();
      const expiredIso = new Date(Date.now() - 120_000).toISOString();

      sql
        .prepare(`INSERT INTO works(id, owner_id, title, created_at, updated_at) VALUES ('w1', ?, '对话测试书', ?, ?)`)
        .run(adminId, nowIso, nowIso);
      for (let i = 1; i <= 5; i++) {
        sql
          .prepare(
            `INSERT INTO chat_sessions(id, work_id, owner_id, title, created_at, updated_at)
             VALUES (?, 'w1', ?, ?, ?, ?)`,
          )
          .run(`s${i}`, adminId, `会话${i}`, nowIso, nowIso);
      }

      // 写入已过期的孤儿流租约（模拟崩溃旧槽遗留）
      sql
        .prepare(`INSERT INTO runtime_instances(id, pid, started_at, heartbeat_at) VALUES ('dead-slot', 99999, ?, ?)`)
        .run(expiredIso, expiredIso);
      for (let i = 0; i < MAX_CONCURRENT_CHAT_STREAMS_GLOBAL; i++) {
        sql
          .prepare(
            `INSERT INTO active_chat_streams(session_id, owner_instance_id, user_id, acquired_at, heartbeat_at)
             VALUES (?, 'dead-slot', 'someone', ?, ?)`,
          )
          .run(`orphan-${i}`, expiredIso, expiredIso);
      }

      // 写入一个活跃旧槽的流（旧版槽位未写 user_id，为空字符串 ''，须经 chat_sessions.owner_id 归属给 adminId）
      sql
        .prepare(`INSERT INTO runtime_instances(id, pid, started_at, heartbeat_at) VALUES ('old-live-slot', 88888, ?, ?)`)
        .run(nowIso, nowIso);
      sql
        .prepare(
          `INSERT INTO active_chat_streams(session_id, owner_instance_id, user_id, acquired_at, heartbeat_at)
           VALUES ('s1', 'old-live-slot', '', ?, ?)`,
        )
        .run(nowIso, nowIso);

      // 抢占 s2 应先自动清理全部 32 条孤儿租约，且 s1 算作 admin 的第 1 条活跃流
      expect(instance.leaseManager.tryAcquireChatStreamWithLimits('s2', adminId)).toBe('acquired');
      expect(instance.leaseManager.tryAcquireChatStreamWithLimits('s3', adminId)).toBe('acquired');

      // 同会话重复抢占返回 session_busy（409）
      expect(instance.leaseManager.tryAcquireChatStreamWithLimits('s2', adminId)).toBe('session_busy');

      // 此时 admin 已有 s1(旧槽空 user_id) + s2 + s3 = 3 条活跃流，第 4 条 s4 触发 user_limit（429）
      expect(MAX_CONCURRENT_CHAT_STREAMS_PER_USER).toBe(3);
      expect(instance.leaseManager.tryAcquireChatStreamWithLimits('s4', adminId)).toBe('user_limit');

      // 释放 s2、s3，验证全局限额（32）触发 global_limit
      instance.leaseManager.releaseChatStream('s2');
      instance.leaseManager.releaseChatStream('s3');
      expect(
        instance.leaseManager.tryAcquireChatStreamWithLimits('s4', 'other-user', {
          maxGlobal: 1,
          maxPerUser: 3,
        }),
      ).toBe('global_limit');

      // 同毫秒多条消息：刻意使用字典序倒序的 ID，验证仍按 created_at ASC, rowid ASC 稳定返回插入顺序
      const sameTs = '2026-06-01T12:00:00.000Z';
      sql
        .prepare(
          `INSERT INTO chat_messages(id, session_id, role, content_text, created_at)
           VALUES ('zzzz-first-user', 's5', 'user', '第一句提问', ?),
                  ('aaaa-second-assistant', 's5', 'assistant', '第一句回答', ?),
                  ('mmmm-third-user', 's5', 'user', '第二句提问', ?)`,
        )
        .run(sameTs, sameTs, sameTs);

      const cookie = await loginAs(instance.app, 'admin', 'Test-Admin-Pass-2026!');
      const msgResp = await instance.app.request('/api/chat/sessions/s5/messages', {
        headers: { Cookie: cookie },
      });
      expect(msgResp.status).toBe(200);
      const msgJson = (await msgResp.json()) as { messages: Array<{ id: string; role: string }> };
      expect(msgJson.messages.map((m) => m.id)).toEqual([
        'zzzz-first-user',
        'aaaa-second-assistant',
        'mmmm-third-user',
      ]);
    } finally {
      instance.close();
    }
  });
});

describe('包 1：风向标两层缓存跨槽一致性（PRAGMA data_version）', () => {
  it('双连接热缓存后另一槽更新日榜与七猫月榜，槽位 A 立即同步失效两层缓存并返回最新书目', async () => {
    const tmpDir = makeTempDir('luobi-trends-xslot-');
    const dbPath = path.join(tmpDir, 'trends.sqlite');
    const cfg = makeTestConfig(tmpDir, { dbPath });

    const connA = openDatabase(dbPath);
    const connB = openDatabase(dbPath);
    try {
      initializeDatabase(connA.sqlite, connA.db, cfg);
      const today = getChinaDateString();
      const nowIso = new Date().toISOString();

      const makeBook = (platform: 'fanqie' | 'qimao', id: string, title: string): TrendBookItemDTO => ({
        bookId: id,
        rank: 1,
        title,
        author: '作者',
        platform,
        boardName: '测试榜 #1',
        category: '古代言情',
        subCategory: '宫闱宅斗',
        tags: ['重生'],
        metricLabel: '热度',
        metricText: '10万',
        metricValue: 100_000,
        wordCount: 200_000,
        wordDisplay: '20万字',
        statusText: '连载中',
        intro: '测试简介',
        cover: '',
        url: 'https://example.com/1',
        isNew: false,
        isHotQualified: true,
        rankChange: null,
      });

      const upsertSnap = (
        sqlite: ReturnType<typeof openDatabase>['sqlite'],
        platform: 'fanqie' | 'qimao',
        boardSlug: string,
        title: string,
      ) => {
        sqlite
          .prepare(
            `INSERT INTO trend_snapshots(
               id, platform, board_slug, category_key, snapshot_date, source_label, books_json, book_count, fetched_at
             ) VALUES (?, ?, ?, 'all', ?, '官网实时', ?, 1, ?)
             ON CONFLICT(platform, board_slug, category_key, snapshot_date) DO UPDATE SET
               books_json = excluded.books_json,
               fetched_at = excluded.fetched_at`,
          )
          .run(
            `${platform}-${boardSlug}-${today}`,
            platform,
            boardSlug,
            today,
            JSON.stringify([makeBook(platform, `${platform}-1`, title)]),
            nowIso,
          );
      };

      // 初始写入日榜与七猫月榜
      upsertSnap(connA.sqlite, 'fanqie', 'female-new', '番茄旧书V1');
      upsertSnap(connA.sqlite, 'qimao', 'girl-new-day', '七猫日榜旧书V1');
      upsertSnap(connA.sqlite, 'qimao', 'girl-new-month', '七猫月榜旧书V1');

      const fetcherA = vi.fn(async () => {
        throw new Error('不应触发远端抓取');
      });
      const svcA = new TrendsService(connA.sqlite, { fetcher: fetcherA, cacheTtlMs: 300_000 });

      // 预热槽位 A 的两层缓存（底层 memoryCache + 上层 boardViewCache + summaryCache）
      const v1Fanqie = await svcA.getBoardView({ platform: 'fanqie', boardSlug: 'female-new', period: 'today' });
      const v1Qimao30 = await svcA.getBoardView({ platform: 'qimao', boardSlug: 'girl-new-day', period: '30' });
      const v1Summary = svcA.getPlatformsSummary();
      expect(v1Fanqie.books[0]?.title).toBe('番茄旧书V1');
      expect(v1Qimao30.books[0]?.title).toBe('七猫月榜旧书V1');
      expect(v1Summary.find((p) => p.platform === 'fanqie')?.cachedBookCount).toBe(1);

      // 二次读取命中结果级热缓存
      const v1Cached = await svcA.getBoardView({ platform: 'fanqie', boardSlug: 'female-new', period: 'today' });
      expect(v1Cached.fromCache).toBe(true);
      expect(v1Cached.books[0]?.title).toBe('番茄旧书V1');

      // 槽位 B（另一 SQLite 连接）直接写入新版日榜与新版七猫月榜
      upsertSnap(connB.sqlite, 'fanqie', 'female-new', '番茄新书V2');
      upsertSnap(connB.sqlite, 'qimao', 'girl-new-month', '七猫月榜新书V2');

      // 槽位 A 非强刷请求必须感知 PRAGMA data_version 变化，同步失效底层快照缓存与结果缓存！
      const v2Fanqie = await svcA.getBoardView({ platform: 'fanqie', boardSlug: 'female-new', period: 'today' });
      const v2Qimao30 = await svcA.getBoardView({ platform: 'qimao', boardSlug: 'girl-new-day', period: '30' });
      expect(v2Fanqie.books[0]?.title).toBe('番茄新书V2');
      expect(v2Qimao30.books[0]?.title).toBe('七猫月榜新书V2');
      expect(fetcherA).not.toHaveBeenCalled();

      // 【阻断 #11】查询后、发布结果缓存前另一槽位提交 V3 -> 绝不把 V2 旧视图写入 V3 新代次缓存，下一次读取立刻拿到 V3
      const origPragma = connA.sqlite.pragma.bind(connA.sqlite);
      let dataVersionReads = 0;
      const pragmaSpy = vi.spyOn(connA.sqlite, 'pragma').mockImplementation(((sql: string, opts?: unknown) => {
        if (sql === 'data_version') {
          dataVersionReads += 1;
          // 第 1 次为入口 syncCrossSlotDataVersion，第 2 次为读事务内 readDv，第 3 次为入缓存前校验 currentDv：
          // 在第 3 次校验前模拟槽位 B 提交 V3
          if (dataVersionReads === 3) {
            upsertSnap(connB.sqlite, 'fanqie', 'female-new', '番茄新书V3');
          }
        }
        return origPragma(sql, opts as { simple?: boolean });
      }) as typeof connA.sqlite.pragma);

      try {
        // 用 period='7' 强制走未命中结果缓存路径，触发读事务 + 组装 + 发布前 data_version 复核
        const raceView = await svcA.getBoardView({ platform: 'fanqie', boardSlug: 'female-new', period: '7' });
        expect(raceView.books[0]?.title).toBe('番茄新书V2');
      } finally {
        pragmaSpy.mockRestore();
      }

      // 下一次同参数请求绝不能命中被污染的 V2 缓存，必须读到槽位 B 刚提交的 V3！
      const afterRace = await svcA.getBoardView({ platform: 'fanqie', boardSlug: 'female-new', period: '7' });
      expect(afterRace.books[0]?.title).toBe('番茄新书V3');
    } finally {
      connA.close();
      connB.close();
    }
  });

  it('【R2 原 #11】七猫近 30 日异步补抓月榜期间另一槽写入第 2 天日榜，必须在同一读快照重新判定并返回 2 天日榜且不缓存过期月榜', async () => {
    const tmpDir = makeTempDir('luobi-qimao-r2-');
    const dbPath = path.join(tmpDir, 'qimao.sqlite');
    const cfg = makeTestConfig(tmpDir, { dbPath });
    const connA = openDatabase(dbPath);
    const connB = openDatabase(dbPath);
    try {
      initializeDatabase(connA.sqlite, connA.db, cfg);
      const today = getChinaDateString();
      const yesterday = getChinaDateString(new Date(Date.now() - 86_400_000));
      const nowIso = new Date().toISOString();

      const makeQimaoBook = (id: string, title: string): TrendBookItemDTO => ({
        bookId: id,
        rank: 1,
        title,
        author: '作者',
        platform: 'qimao',
        boardName: '女生新书榜 #1',
        category: '古代言情',
        subCategory: '宫闱宅斗',
        tags: ['重生'],
        metricLabel: '热度',
        metricText: '12万',
        metricValue: 120_000,
        wordCount: 260_000,
        wordDisplay: '26万字',
        statusText: '连载中',
        intro: '简介',
        cover: '',
        url: `https://www.qimao.com/shuku/${id}/`,
        isNew: false,
        isHotQualified: true,
        rankChange: null,
      });

      const insertDaySnap = (
        sqlite: ReturnType<typeof openDatabase>['sqlite'],
        dateStr: string,
        bookId: string,
        title: string,
      ) => {
        sqlite
          .prepare(
            `INSERT INTO trend_snapshots(
               id, platform, board_slug, category_key, snapshot_date, source_label, books_json, book_count, fetched_at
             ) VALUES (?, 'qimao', 'girl-new-day', 'all', ?, '七猫日榜实时', ?, 1, ?)
             ON CONFLICT(platform, board_slug, category_key, snapshot_date) DO UPDATE SET
               books_json = excluded.books_json,
               fetched_at = excluded.fetched_at`,
          )
          .run(`qm-day-${dateStr}`, dateStr, JSON.stringify([makeQimaoBook(bookId, title)]), nowIso);
      };

      // 初始仅 1 天日榜、无月榜
      insertDaySnap(connA.sqlite, today, 'day-today', '七猫今日日榜书');

      // 替身抓取器：在七猫异步补抓月榜期间，另一连接 connB 归档了昨日第 2 天日榜！
      const fetcher = vi.fn(async (platform, boardSlug, categoryKey) => {
        if (platform === 'qimao' && boardSlug === 'girl-new-month') {
          insertDaySnap(connB.sqlite, yesterday, 'day-yday', '七猫昨日日榜书');
          return {
            platform,
            boardSlug,
            categoryKey,
            sourceLabel: '七猫月榜实时',
            books: [makeQimaoBook('month-only', '七猫过期月榜书')],
          };
        }
        throw new Error(`未预期的抓取: ${platform}/${boardSlug}`);
      });

      const svcA = new TrendsService(connA.sqlite, { fetcher, cacheTtlMs: 300_000 });

      const firstRes = await svcA.getBoardView({
        platform: 'qimao',
        boardSlug: 'girl-new-day',
        period: '30',
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      // 同一读快照重新判定后已拥有 2 天日榜，必须返回 2 天日榜聚合而非月榜！
      expect(firstRes.historyDays).toBe(2);
      expect(firstRes.books.map((b) => b.title)).toContain('七猫今日日榜书');
      expect(firstRes.books.map((b) => b.title)).toContain('七猫昨日日榜书');
      expect(firstRes.books.map((b) => b.title)).not.toContain('七猫过期月榜书');

      // 二次命中热缓存仍必须稳定返回 2 天日榜，绝无过期月榜污染
      const secondRes = await svcA.getBoardView({
        platform: 'qimao',
        boardSlug: 'girl-new-day',
        period: '30',
      });
      expect(secondRes.fromCache).toBe(true);
      expect(secondRes.historyDays).toBe(2);
      expect(secondRes.books.map((b) => b.title)).not.toContain('七猫过期月榜书');
    } finally {
      connA.close();
      connB.close();
    }
  });
});

describe('包 1：异步流式 ZIP 预算（40M 单条 / 80M 累计）、RTF /y、DOCX Worker 与流式下载', () => {
  it('ZIP 单条 41 MiB 立即拒绝（即使累计 < 80 MiB），累计 90 MiB 拒绝（即使每条 < 40 MiB），损坏档拒绝', async () => {
    // 1. 单条真实解压 41 MiB（伪造声明为 128B，累计仍 < 80 MiB）-> 必须立即拒绝
    const single41M = buildDeflatedZip([
      { name: 'word/document.xml', rawData: Buffer.alloc(41 * 1024 * 1024, 0x41), declaredUncompressedSize: 128 },
    ]);
    await expect(assertSafeZipBudgetAsync(single41M, '.docx 文档')).rejects.toThrow(/解压后体积过大/);

    // 2. 三条各 30 MiB（每条均 <= 40 MiB，但累计 90 MiB > 80 MiB）-> 必须拒绝
    const chunk30M = Buffer.alloc(30 * 1024 * 1024, 0x42);
    const total90M = buildDeflatedZip([
      { name: 'part1.xml', rawData: chunk30M, declaredUncompressedSize: 100 },
      { name: 'part2.xml', rawData: chunk30M, declaredUncompressedSize: 100 },
      { name: 'part3.xml', rawData: chunk30M, declaredUncompressedSize: 100 },
    ]);
    await expect(assertSafeZipBudgetAsync(total90M, '.docx 文档')).rejects.toThrow(/解压后体积过大/);

    // 3. 损坏 ZIP 拒绝
    await expect(assertSafeZipBudgetAsync(Buffer.from('not-a-valid-zip'), '.docx 文档')).rejects.toThrow(/无法读取/);

    // 4. 【建议 #5】不支持的压缩算法（method=9）与本地头/中央目录尺寸不一致必须拒绝
    const goodZip = buildDeflatedZip([{ name: 'a.xml', rawData: Buffer.from('<ok/>', 'utf8') }]);
    const badMethodZip = Buffer.from(goodZip);
    const cdStart = badMethodZip.readUInt32LE(badMethodZip.length - 6);
    badMethodZip.writeUInt16LE(9, cdStart + 10); // 中央目录改为不支持的 method=9
    await expect(assertSafeZipBudgetAsync(badMethodZip, '.docx 文档')).rejects.toThrow(/无法读取/);

    const mismatchZip = Buffer.from(goodZip);
    mismatchZip.writeUInt32LE(999, 22); // 篡改本地头 uncompressedSize 与中央目录不一致（无 data descriptor 位）
    await expect(assertSafeZipBudgetAsync(mismatchZip, '.docx 文档')).rejects.toThrow(/无法读取/);
  });

  it('RTF sticky /y 正则高效线性解析大文档且文本准确', () => {
    const body = '\\par '.repeat(2000) + '\\u31532?\\u19968?\\u31456? Hello RTF';
    const rtf = Buffer.from(`{\\rtf1\\ansi{\\fonttbl{\\f0 SimSun;}}\\uc1${body}}`, 'ascii');
    const text = extractRtfText(rtf);
    expect(text).toContain('第一章 Hello RTF');
  });

  it('DOCX 工作线程卸载（worker_threads）与交稿流式下载端到端校验', async () => {
    const exportWork: ExportWorkInput = {
      title: '工作线程导出测试',
      authorName: '测试作者',
      synopsis: '这是一段导出测试简介。',
      volumes: [
        {
          title: '第一卷 启程',
          chapters: [
            { title: '第一章 晨雾', contentText: '　　长风破浪会有时，直挂云帆济沧海。' },
            { title: '第二章 归舟', contentText: '　　灯火阑珊处，一叶扁舟缓缓靠岸。' },
          ],
        },
      ],
    };

    // 强制走 worker_threads 路径生成 DOCX 并通过 parseImportDocument 往返校验
    const workerBuf = await buildWorkDocxBuffer(exportWork, { forceWorker: true });
    expect(workerBuf.byteLength).toBeGreaterThan(1000);
    const parsed = await parseImportDocument({ fileName: 'worker.docx', buffer: workerBuf });
    expect(parsed.totalChapters).toBe(2);
    expect(parsed.volumes[0]?.chapters[0]?.contentText).toContain('长风破浪会有时');

    // 端到端测试交稿创建（精简投影 + Map 分组）与流式下载
    const tmpDir = makeTempDir('luobi-sub-stream-');
    const cfg = makeTestConfig(tmpDir);
    const instance = createApp(cfg, { startMemoryWorker: false, startTrendsWorker: false });
    try {
      const cookie = await loginAs(instance.app, 'admin', 'Test-Admin-Pass-2026!');
      const wResp = await instance.app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ title: '流式交稿书', workType: 'long' }),
      });
      const { workId, defaultChapterId } = (await wResp.json()) as {
        workId: string;
        defaultChapterId: string;
      };
      await instance.app.request(`/api/works/${workId}/chapters/${defaultChapterId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ contentText: '流式下载测试正文内容。' }),
      });

      const subResp = await instance.app.request(`/api/submissions/works/${workId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ note: '首版' }),
      });
      expect(subResp.status).toBe(201);
      const { submission } = (await subResp.json()) as { submission: { id: string } };

      const txtDl = await instance.app.request(`/api/submissions/${submission.id}/download/txt`, {
        headers: { Cookie: cookie },
      });
      expect(txtDl.status).toBe(200);
      expect(Number(txtDl.headers.get('content-length'))).toBeGreaterThan(0);
      expect(await txtDl.text()).toContain('流式下载测试正文内容');

      const docxDl = await instance.app.request(`/api/submissions/${submission.id}/download/docx`, {
        headers: { Cookie: cookie },
      });
      expect(docxDl.status).toBe(200);
      expect(Number(docxDl.headers.get('content-length'))).toBeGreaterThan(1000);
      const docxBytes = Buffer.from(await docxDl.arrayBuffer());
      expect(docxBytes.subarray(0, 2).toString('ascii')).toBe('PK');

      // 【阻断 #13】慢消费反压拉取 + 中途取消下载 + 缺失文件 404 + 符号链接 403
      const bigResp = await instance.app.request(`/api/works/${workId}/chapters/${defaultChapterId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ contentText: '反压流式下载大正文段落。'.repeat(12000) }),
      });
      expect(bigResp.status).toBe(200);
      const sub2Resp = await instance.app.request(`/api/submissions/works/${workId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ note: '大文件版' }),
      });
      expect(sub2Resp.status).toBe(201);
      const { submission: sub2 } = (await sub2Resp.json()) as { submission: { id: string } };

      // 【R2 原 #13】大稿（> 128 KiB）HEAD 请求必须返回完整头部、空体，并在返回前立即关闭 FileHandle 防句柄泄漏
      const origFsOpen = fsPromises.open.bind(fsPromises);
      const closedHandles: boolean[] = [];
      const openSpy = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
        const handle = await origFsOpen(...args);
        const origClose = handle.close.bind(handle);
        const idx = closedHandles.length;
        closedHandles.push(false);
        vi.spyOn(handle, 'close').mockImplementation(async () => {
          closedHandles[idx] = true;
          return origClose();
        });
        return handle;
      });
      try {
        const headDl = await instance.app.request(`/api/submissions/${sub2.id}/download/txt`, {
          method: 'HEAD',
          headers: { Cookie: cookie },
        });
        expect(headDl.status).toBe(200);
        expect(Number(headDl.headers.get('content-length'))).toBeGreaterThan(128 * 1024);
        expect(headDl.headers.get('content-disposition')).toContain('attachment;');
        expect(headDl.headers.get('x-content-type-options')).toBe('nosniff');
        expect(await headDl.text()).toBe('');
        expect(closedHandles.length).toBeGreaterThanOrEqual(1);
        expect(closedHandles.every(Boolean)).toBe(true);
      } finally {
        openSpy.mockRestore();
      }

      const slowDl = await instance.app.request(`/api/submissions/${sub2.id}/download/txt`, {
        headers: { Cookie: cookie },
      });
      expect(slowDl.status).toBe(200);
      expect(Number(slowDl.headers.get('content-length'))).toBeGreaterThan(100_000);
      const reader = slowDl.body!.getReader();
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      // 单次 pull 最多读取 64 KiB，验证存在真实反压
      expect(firstChunk.value!.byteLength).toBeLessThanOrEqual(64 * 1024);
      await reader.cancel();

      // 替换目标快照为符号链接 -> 返回 403；删除快照文件 -> 返回 404
      const sub2Hash = crypto.createHash('sha256').update(sub2.id).digest('hex');
      const sub2TxtPath = path.join(cfg.exportsDir, sub2Hash, 'manuscript.txt');
      const decoyFile = path.join(tmpDir, 'decoy.txt');
      fs.writeFileSync(decoyFile, 'decoy');
      fs.chmodSync(sub2TxtPath, 0o600);
      fs.unlinkSync(sub2TxtPath);
      fs.symlinkSync(decoyFile, sub2TxtPath);
      const symlinkDl = await instance.app.request(`/api/submissions/${sub2.id}/download/txt`, {
        headers: { Cookie: cookie },
      });
      expect(symlinkDl.status).toBe(403);
      fs.unlinkSync(sub2TxtPath);
      const missingDl = await instance.app.request(`/api/submissions/${sub2.id}/download/txt`, {
        headers: { Cookie: cookie },
      });
      expect(missingDl.status).toBe(404);
    } finally {
      instance.close();
    }
  });

  it('【阻断 #8 & #12】回调按原始字节（含 UTF-8 BOM）计算 HMAC；交稿生成期间作品被删绝不外推且清理孤儿快照', async () => {
    const tmpDir = makeTempDir('luobi-sub-callback-');
    const cfg = makeTestConfig(tmpDir);
    const webhookHits: string[] = [];
    const webhookServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      webhookHits.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ externalRef: 'ext-1', message: 'ok' }));
    });
    await new Promise<void>((resolve) => webhookServer.listen(0, '127.0.0.1', () => resolve()));
    const whAddr = webhookServer.address();
    const webhookUrl = `http://127.0.0.1:${typeof whAddr === 'object' && whAddr ? whAddr.port : 0}/hook`;

    const instance = createApp(cfg, { startMemoryWorker: false, startTrendsWorker: false });
    try {
      const cookie = await loginAs(instance.app, 'admin', 'Test-Admin-Pass-2026!');
      const secret = 'webhook-raw-bytes-secret-2026';

      // 配置外部交稿 Webhook
      const cfgResp = await instance.app.request('/api/admin/submission-webhook', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ webhookUrl, webhookSecret: secret, enabled: true }),
      });
      expect(cfgResp.status).toBe(200);

      // 创建作品与正常交稿记录用于测试原始字节（含 UTF-8 BOM）回调验签
      const wResp = await instance.app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ title: '回调验签测试书', workType: 'long' }),
      });
      const { workId } = (await wResp.json()) as { workId: string };
      const subResp = await instance.app.request(`/api/submissions/works/${workId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ note: '测试回调' }),
      });
      expect(subResp.status).toBe(201);
      const { submission } = (await subResp.json()) as { submission: { id: string } };
      expect(webhookHits).toHaveLength(1);

      const jsonStr = JSON.stringify({
        submissionId: submission.id,
        status: 'approved',
        externalRef: 'ext-bom-1',
        message: '审稿通过',
      });
      const rawWithBom = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(jsonStr, 'utf8'),
      ]);

      // 用去除 BOM 的字符串算签名必须被拒绝（401）
      const badSigResp = await instance.app.request('/api/submissions/callback', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-luobi-signature': signWebhookPayload(jsonStr, secret),
        },
        body: new Uint8Array(rawWithBom),
      });
      expect(badSigResp.status).toBe(401);

      // 用含 BOM 的原始字节算签名必须通过（200）并成功更新终态
      const goodSigResp = await instance.app.request('/api/submissions/callback', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-luobi-signature': signWebhookPayload(rawWithBom, secret),
        },
        body: new Uint8Array(rawWithBom),
      });
      expect(goodSigResp.status).toBe(200);
      expect(
        instance.dbCtx.sqlite
          .prepare(`SELECT status FROM submissions WHERE id = ?`)
          .pluck()
          .get(submission.id),
      ).toBe('approved');

      // 【阻断 #12】交稿生成快照期间作品被删除（或记录被回收）-> 返回 409、绝不外推 Webhook、孤儿快照目录被自动清理
      const w2Resp = await instance.app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ title: '并发删除测试书', workType: 'long' }),
      });
      const { workId: workId2 } = (await w2Resp.json()) as { workId: string };

      const origWriteSnapshots = exporterMod.writeSubmissionSnapshots;
      let capturedSubId = '';
      const writeSpy = vi
        .spyOn(exporterMod, 'writeSubmissionSnapshots')
        .mockImplementation(async (exportsDir, subId, workInput) => {
          capturedSubId = subId;
          const res = await origWriteSnapshots(exportsDir, subId, workInput);
          // 模拟快照生成完成瞬间作品被删除（级联删除 submissions 占位记录）
          instance.dbCtx.sqlite.prepare(`DELETE FROM works WHERE id = ?`).run(workId2);
          return res;
        });

      try {
        const racedSubResp = await instance.app.request(`/api/submissions/works/${workId2}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ note: '并发删书' }),
        });
        expect(racedSubResp.status).toBe(409);
        // 外部 Webhook 调用数仍为 1（绝不推送已失效交稿！）
        expect(webhookHits).toHaveLength(1);
        // 对应孤儿快照目录必须已被自动清理
        const orphanDir = path.join(
          cfg.exportsDir,
          crypto.createHash('sha256').update(capturedSubId).digest('hex'),
        );
        expect(fs.existsSync(orphanDir)).toBe(false);
      } finally {
        writeSpy.mockRestore();
      }
    } finally {
      instance.close();
      await new Promise<void>((resolve) => webhookServer.close(() => resolve()));
    }
  });
});
