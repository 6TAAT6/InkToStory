import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTO_CHARACTER_STATE_MARKER } from '@luobi/shared';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import {
  backfillChaptersFtsMap,
  deleteChapterFts,
  deleteWorkFts,
  reconcileInterruptedSubmissions,
  syncChapterFts,
} from './db/init.js';
import { startGatewayServer } from './gateway.js';
import { requestImageBytes } from './lib/cover-gen.js';
import { parseExtractedSettingsJson } from './lib/setting-extract.js';
import { replaceSegmentInTiptapDoc } from './lib/tiptap-rich.js';
import { decodeHtmlEntities, parseQimaoRankRows } from './lib/trends-fetchers.js';
import { getWebSearchStatus } from './lib/web-search.js';
import { encryptSecret, signWebhookPayload } from './lib/crypto.js';

const tempDirs: string[] = [];

function createTestEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-sec-reg-'));
  tempDirs.push(dir);
  const config = loadConfig({
    dataDir: dir,
    appSecret: 'sec-regression-test-secret-key-9876543210',
    initAdminUsername: 'admin',
    initAdminPassword: 'AdminTestPassword!2026',
    initAdminDisplayName: '系统管理员',
  });
  const instance = createApp(config, { startTrendsWorker: false, startMemoryWorker: false });
  return { dir, config, instance };
}

async function loginAs(
  app: ReturnType<typeof createApp>['app'],
  username: string,
  password: string,
): Promise<string> {
  const res = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('set-cookie') || '';
  const tokenMatch = setCookie.match(/luobi_session=([^;]+)/);
  expect(tokenMatch?.[1]).toBeTruthy();
  return `luobi_session=${tokenMatch![1]}`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('深度体检修复防回归守卫测试', () => {
  it('[A2/A3/A4/A6] 章节历史越权返回 404、人物手动状态保留自动动态、通道协议校验与小豹无效模型返回 400', async () => {
    const { instance } = createTestEnv();
    const { app, dbCtx } = instance;
    try {
      const adminCookie = await loginAs(app, 'admin', 'AdminTestPassword!2026');

      // 创建普通作者 B
      const createUserRes = await app.request('/api/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          username: 'author_b',
          displayName: '作者B',
          password: 'AuthorBPassword!2026',
          role: 'author',
        }),
      });
      expect(createUserRes.status).toBe(201);
      const authorBCookie = await loginAs(app, 'author_b', 'AuthorBPassword!2026');

      // 管理员创建两部作品 + 章节
      const w1Res = await app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ title: '作品一' }),
      });
      const w1 = (await w1Res.json()) as { workId: string; defaultChapterId: string };
      const w1ChapId = w1.defaultChapterId;

      const w2Res = await app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ title: '作品二' }),
      });
      const w2 = (await w2Res.json()) as { workId: string };

      // 作者 B 创建自己的作品
      const wbRes = await app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authorBCookie },
        body: JSON.stringify({ title: '作者B的作品' }),
      });
      const wb = (await wbRes.json()) as { workId: string };

      // [A2] 合法章节无历史仍返回 200 空数组
      const okRev = await app.request(`/api/works/${w1.workId}/chapters/${w1ChapId}/revisions`, {
        headers: { Cookie: adminCookie },
      });
      expect(okRev.status).toBe(200);
      expect(((await okRev.json()) as { revisions: unknown[] }).revisions).toEqual([]);

      // [A2] 跨用户越权读取（作者 B 用自己的 wb.workId + 管理员的 w1ChapId）必须返回 404
      const crossUserRev = await app.request(`/api/works/${wb.workId}/chapters/${w1ChapId}/revisions`, {
        headers: { Cookie: authorBCookie },
      });
      expect(crossUserRev.status).toBe(404);

      // [A2] 同账号跨作品错配（管理员用 w2.workId + w1ChapId）必须返回 404
      const crossWorkRev = await app.request(`/api/works/${w2.workId}/chapters/${w1ChapId}/revisions`, {
        headers: { Cookie: adminCookie },
      });
      expect(crossWorkRev.status).toBe(404);

      // [A3] 人物卡含旧标记【章节动态】，PATCH 仅改手动状态后必须保留动态并统一为【近期剧情动态】
      const charRes = await app.request(`/api/works/${w1.workId}/characters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ name: '沈清河', roleType: '主角' }),
      });
      const charId = ((await charRes.json()) as { character: { id: string } }).character.id;
      dbCtx.sqlite
        .prepare(`UPDATE characters SET current_state_text = ? WHERE id = ?`)
        .run('旧手动状态\n【章节动态】\n第1章：夺回玉佩', charId);

      const patchCharRes = await app.request(`/api/works/${w1.workId}/characters/${charId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ currentStateText: '新手动状态：准备赴约' }),
      });
      expect(patchCharRes.status).toBe(200);
      const patchCharJson = (await patchCharRes.json()) as { currentStateText: string };
      expect(patchCharJson.currentStateText).toBe(
        `新手动状态：准备赴约${AUTO_CHARACTER_STATE_MARKER}第1章：夺回玉佩`,
      );

      // [A4] 管理端模型通道拒绝非 http/https 协议，同时允许内网局域网中转站地址
      const badProtoRes = await app.request('/api/admin/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: '非法协议',
          protocol: 'openai_compatible',
          baseUrl: 'file:///etc/passwd',
          apiKey: 'sk-test',
        }),
      });
      expect(badProtoRes.status).toBe(400);

      const lanProviderRes = await app.request('/api/admin/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: '内网中转',
          protocol: 'openai_compatible',
          baseUrl: 'http://192.168.10.88:8080/v1',
          apiKey: 'sk-lan-test',
        }),
      });
      expect(lanProviderRes.status).toBe(201);
      const lanProviderId = ((await lanProviderRes.json()) as { provider: { id: string } }).provider.id;

      // 添加一个停用模型用于验证 A6
      const disabledModelRes = await app.request('/api/admin/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          providerId: lanProviderId,
          modelId: 'disabled-test-model',
          displayName: '停用测试模型',
          enabled: false,
        }),
      });
      expect(disabledModelRes.status).toBe(201);
      const disabledModelId = ((await disabledModelRes.json()) as { model: { id: string } }).model.id;

      // [A6] 小豹创建/更新会话传入不存在、空串或停用 modelConfigId 返回 400（不抛外键 500）
      const badCreate1 = await app.request(`/api/chat/works/${w1.workId}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ modelConfigId: 'non-existent-model-id' }),
      });
      expect(badCreate1.status).toBe(400);

      const badCreate2 = await app.request(`/api/chat/works/${w1.workId}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ modelConfigId: disabledModelId }),
      });
      expect(badCreate2.status).toBe(400);

      const badCreate3 = await app.request(`/api/chat/works/${w1.workId}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ modelConfigId: '' }),
      });
      expect(badCreate3.status).toBe(400);

      const okCreate = await app.request(`/api/chat/works/${w1.workId}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({}),
      });
      expect(okCreate.status).toBe(201);
      const sessionId = ((await okCreate.json()) as { session: { id: string } }).session.id;

      const badPatch = await app.request(`/api/chat/sessions/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ modelConfigId: 'missing-model' }),
      });
      expect(badPatch.status).toBe(400);

      const clearPatch = await app.request(`/api/chat/sessions/${sessionId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ modelConfigId: null }),
      });
      expect(clearPatch.status).toBe(200);
    } finally {
      instance.close();
    }
  });

  it('[A4] 封面生图拦截指向非授权回环/元数据地址的下载请求，并流式拒绝真实无长度超 15 MiB 响应', async () => {
    // 启一个本地伪造上游生图服务：同时测试非同源元数据地址拦截，以及同源 chunked 无 Content-Length 超 15 MiB 流式截断
    let mode: 'ssrf' | 'oversize' = 'ssrf';
    const fakeApiServer = http.createServer((req, res) => {
      if (req.url === '/v1/images/generations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        const imgUrl =
          mode === 'ssrf'
            ? 'http://169.254.169.254/latest/meta-data/cover.png'
            : `http://${req.headers.host}/oversize.png`;
        res.end(JSON.stringify({ data: [{ url: imgUrl }] }));
        return;
      }
      if (req.url === '/oversize.png') {
        // 刻意不写 Content-Length，采用 chunked 分块吐出超过 15 MiB 数据验证流式早停
        res.writeHead(200, { 'Content-Type': 'image/png' });
        const chunk = Buffer.alloc(1024 * 1024, 0x41);
        let sent = 0;
        const pump = () => {
          while (sent < 17) {
            sent += 1;
            if (!res.write(chunk)) {
              res.once('drain', pump);
              return;
            }
          }
          res.end();
        };
        pump();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => fakeApiServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = fakeApiServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const slot = {
        slot: 'primary' as const,
        label: '测试',
        protocol: 'openai_images' as const,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test',
        modelId: 'test-img',
        size: 'auto',
        customHeaders: {},
      };
      await expect(requestImageBytes(slot, '测试封面')).rejects.toThrow(/内网|本机/);

      mode = 'oversize';
      await expect(requestImageBytes(slot, '测试超大封面')).rejects.toThrow(/15MB|上限/);
    } finally {
      fakeApiServer.close();
    }
  });

  it('[B1] chapters_fts_map 精准同步、旧库重复回填、过期指针兜底与整书清理不误删别章', () => {
    const { instance } = createTestEnv();
    const { sqlite } = instance.dbCtx;
    try {
      syncChapterFts(sqlite, 'c1', 'w1', '第一章', '风云起沧澜');
      syncChapterFts(sqlite, 'c2', 'w1', '第二章', '剑鸣寒江雪');
      syncChapterFts(sqlite, 'c3', 'w2', '别书一章', '星辰入梦来');

      const mapRows = sqlite
        .prepare<[], { chapter_id: string; fts_rowid: number }>(
          `SELECT chapter_id, fts_rowid FROM chapters_fts_map ORDER BY chapter_id`,
        )
        .all();
      expect(mapRows).toHaveLength(3);

      // 模拟旧槽/外部直写导致 c1 映射过期，再次 syncChapterFts 不得误删 c2/c3 且应恢复唯一行
      sqlite.prepare(`UPDATE chapters_fts_map SET fts_rowid = 999999 WHERE chapter_id = 'c1'`).run();
      syncChapterFts(sqlite, 'c1', 'w1', '第一章改', '风云再起');

      const c1Count = sqlite
        .prepare<[], { cnt: number }>(`SELECT COUNT(*) AS cnt FROM chapters_fts WHERE chapter_id = 'c1'`)
        .get()!.cnt;
      const c2Count = sqlite
        .prepare<[], { cnt: number }>(`SELECT COUNT(*) AS cnt FROM chapters_fts WHERE chapter_id = 'c2'`)
        .get()!.cnt;
      const c3Count = sqlite
        .prepare<[], { cnt: number }>(`SELECT COUNT(*) AS cnt FROM chapters_fts WHERE chapter_id = 'c3'`)
        .get()!.cnt;
      expect(c1Count).toBe(1);
      expect(c2Count).toBe(1);
      expect(c3Count).toBe(1);

      // 模拟老库同一章存在旧重复 FTS 行且已有映射指向更新行，backfillChaptersFtsMap 必须保留新行、正文检索正常命中
      const prevRowid = sqlite
        .prepare<[], { fts_rowid: number }>(`SELECT fts_rowid FROM chapters_fts_map WHERE chapter_id = 'c2'`)
        .get()!.fts_rowid;
      sqlite
        .prepare(`INSERT INTO chapters_fts (chapter_id, work_id, title, content_text) VALUES ('c2', 'w1', '第二章最新', '独一无二紫微剑诀')`)
        .run();
      backfillChaptersFtsMap(sqlite);
      expect(
        sqlite
          .prepare<[], { cnt: number }>(`SELECT COUNT(*) AS cnt FROM chapters_fts WHERE chapter_id = 'c2'`)
          .get()!.cnt,
      ).toBe(1);
      const afterRowid = sqlite
        .prepare<[], { fts_rowid: number }>(`SELECT fts_rowid FROM chapters_fts_map WHERE chapter_id = 'c2'`)
        .get()!.fts_rowid;
      expect(afterRowid).toBeGreaterThan(prevRowid);
      expect(
        sqlite
          .prepare<[], { title: string }>(`SELECT title FROM chapters_fts WHERE chapter_id = 'c2'`)
          .get()!.title,
      ).toBe('第二章最新');

      // 再次模拟已有映射指向更新行（例如批间并发同步后），旧行在前被扫描到时绝不得误删新行，且全文 MATCH 命中最新正文
      sqlite
        .prepare(`INSERT INTO chapters_fts (rowid, chapter_id, work_id, title, content_text) VALUES (1, 'c2', 'w1', '过期旧行', '陈旧正文')`)
        .run();
      // 批间通过 syncChapterFts 再次保存 c2，再以小批次（batchSize=1）重复回填，确认绝不误删新行且 MATCH 命中新词
      syncChapterFts(sqlite, 'c2', 'w1', '第二章并发定稿', '沧溟孤鸿，剑气纵横千里');
      backfillChaptersFtsMap(sqlite, 1);
      backfillChaptersFtsMap(sqlite, 1);
      expect(
        sqlite
          .prepare<[], { title: string }>(`SELECT title FROM chapters_fts WHERE chapter_id = 'c2'`)
          .get()!.title,
      ).toBe('第二章并发定稿');
      const matched = sqlite
        .prepare<[], { chapter_id: string }>(
          `SELECT chapter_id FROM chapters_fts WHERE chapters_fts MATCH '沧溟孤鸿'`,
        )
        .all();
      expect(matched.map((r) => r.chapter_id)).toEqual(['c2']);

      // 删除单章与整书，不影响别书 c3
      deleteChapterFts(sqlite, 'c1');
      deleteWorkFts(sqlite, 'w1');
      expect(
        sqlite.prepare<[], { cnt: number }>(`SELECT COUNT(*) AS cnt FROM chapters_fts WHERE work_id = 'w1'`).get()!.cnt,
      ).toBe(0);
      expect(
        sqlite.prepare<[], { cnt: number }>(`SELECT COUNT(*) AS cnt FROM chapters_fts WHERE chapter_id = 'c3'`).get()!.cnt,
      ).toBe(1);
    } finally {
      instance.close();
    }
  });

  it('[B3] 网关右到左剥除可信代理防 XFF 伪造、带查询串绕过缓存且字节级 LRU 淘汰正常生效', async () => {
    let seenHeaders: http.IncomingHttpHeaders = {};
    let assetHits = 0;
    const upstream = http.createServer((req, res) => {
      seenHeaders = req.headers;
      if (req.url?.startsWith('/assets/')) {
        assetHits += 1;
        const payload = Buffer.alloc(600, req.url.includes('b.js') ? 'b' : 'a');
        res.writeHead(200, {
          'Content-Type': 'application/javascript',
          'Content-Length': String(payload.byteLength),
          'Cache-Control': 'public, max-age=31536000, immutable',
          Vary: 'Accept-Encoding',
        });
        res.end(payload);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    const upAddr = upstream.address();
    const upPort = typeof upAddr === 'object' && upAddr ? upAddr.port : 0;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-gw-sec-'));
    tempDirs.push(dir);
    const upstreamFile = path.join(dir, 'active-upstream.json');
    fs.writeFileSync(
      upstreamFile,
      JSON.stringify({ slot: 'a', host: '127.0.0.1', port: upPort, updatedAt: new Date().toISOString() }),
    );

    const gw = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      upstreamFile,
      defaultUpstream: { slot: 'a', host: '127.0.0.1', port: upPort },
      trustUpstreamProxy: true,
      trustedProxyIps: ['127.0.0.1', '10.0.0.2'],
      assetCacheMaxBytes: 1000, // 仅能容纳 1 个 600B 资产，写入第 2 个必须触发 LRU 驱逐
      assetCacheMaxEntries: 10,
      assetCacheMaxItemBytes: 900,
    });
    const gwPort = gw.port;

    try {
      // 客户端伪造 XFF 最左端 1.1.1.1 和伪造 x-real-ip，真实前端 IP 203.0.113.9 在白名单代理 10.0.0.2 左侧
      await fetch(`http://127.0.0.1:${gwPort}/api/health`, {
        headers: {
          'x-forwarded-for': '1.1.1.1, 203.0.113.9, 10.0.0.2',
          'x-real-ip': '9.9.9.9',
        },
      });
      expect(seenHeaders['x-real-ip']).toBe('203.0.113.9');

      // 带查询串的静态资源不入缓存（两次请求都穿透上游）
      await fetch(`http://127.0.0.1:${gwPort}/assets/a.js?bust=1`);
      await fetch(`http://127.0.0.1:${gwPort}/assets/a.js?bust=1`);
      expect(assetHits).toBe(2);

      // 无查询串资产入缓存并验证 LRU 字节驱逐生效（显式指定 identity 匹配上游无压缩编码桶）
      await fetch(`http://127.0.0.1:${gwPort}/assets/a.js`, { headers: { 'Accept-Encoding': 'identity' } });
      await fetch(`http://127.0.0.1:${gwPort}/assets/a.js`, { headers: { 'Accept-Encoding': 'identity' } });
      expect(assetHits).toBe(3); // 第 2 次命中缓存

      await fetch(`http://127.0.0.1:${gwPort}/assets/b.js`, { headers: { 'Accept-Encoding': 'identity' } }); // 600B > 剩余 400B，应驱逐 a.js 并缓存 b.js
      await fetch(`http://127.0.0.1:${gwPort}/assets/b.js`, { headers: { 'Accept-Encoding': 'identity' } }); // 命中 b.js 缓存，不增加 upstream hit
      expect(assetHits).toBe(4);
    } finally {
      await gw.close();
      upstream.close();
    }
  });

  it('[B4] 交稿回调拒绝 preparing 抢占，崩溃对账修复失主 pushing 但不碰活跃实例', async () => {
    const { instance, config } = createTestEnv();
    const { app, dbCtx } = instance;
    try {
      const adminCookie = await loginAs(app, 'admin', 'AdminTestPassword!2026');
      // 写入交稿回调验签密钥
      const secret = 'sub-callback-secret-123456';
      const setupNow = new Date().toISOString();
      dbCtx.sqlite
        .prepare(
          `INSERT INTO system_settings (key, value, updated_at) VALUES ('submission_webhook_secret', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(encryptSecret(secret, config.appSecret), setupNow);

      const wRes = await app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ title: '交稿测试书' }),
      });
      const workId = ((await wRes.json()) as { workId: string }).workId;
      const adminRow = dbCtx.sqlite
        .prepare<[], { id: string }>(`SELECT id FROM users WHERE username = 'admin'`)
        .get()!;
      const now = new Date().toISOString();

      // 插入一条 preparing 记录，回调必须返回 409 拒绝抢占
      dbCtx.sqlite
        .prepare(
          `INSERT INTO submissions (id, work_id, owner_id, version_label, word_count, chapter_count, status, note, owner_instance_id, created_at, updated_at)
           VALUES ('sub-prep', ?, ?, 'v1.0', 1200, 2, 'preparing', '', 'dead-inst', ?, ?)`,
        )
        .run(workId, adminRow.id, now, now);

      const cbBody = JSON.stringify({ submissionId: 'sub-prep', status: 'approved' });
      const cbRes = await app.request('/api/submissions/callback', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-luobi-signature': signWebhookPayload(cbBody, secret),
        },
        body: cbBody,
      });
      expect(cbRes.status).toBe(409);

      // 插入一条死实例 pushing 和一条活跃实例 pushing，验证对账精准处理
      dbCtx.sqlite
        .prepare(
          `INSERT INTO submissions (id, work_id, owner_id, version_label, word_count, chapter_count, status, note, owner_instance_id, created_at, updated_at)
           VALUES ('sub-push-dead', ?, ?, 'v2.0', 1200, 2, 'pushing', '', 'dead-inst', ?, ?)`,
        )
        .run(workId, adminRow.id, now, now);
      dbCtx.sqlite
        .prepare(
          `INSERT INTO submissions (id, work_id, owner_id, version_label, word_count, chapter_count, status, note, owner_instance_id, created_at, updated_at)
           VALUES ('sub-push-live', ?, ?, 'v3.0', 1200, 2, 'pushing', '', ?, ?, ?)`,
        )
        .run(workId, adminRow.id, instance.leaseManager.instanceId, now, now);

      reconcileInterruptedSubmissions(dbCtx.sqlite, config.exportsDir);
      const deadRow = dbCtx.sqlite
        .prepare<[], { status: string }>(`SELECT status FROM submissions WHERE id = 'sub-push-dead'`)
        .get()!;
      const liveRow = dbCtx.sqlite
        .prepare<[], { status: string }>(`SELECT status FROM submissions WHERE id = 'sub-push-live'`)
        .get()!;
      expect(deadRow.status).toBe('failed');
      expect(liveRow.status).toBe('pushing');

      // 快速重启延迟对账验证：启动初筛时旧实例心跳仍新鲜（30s 租约未过期）保持 pushing，心跳失效后延迟对账自动转 failed
      const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-reconcile-delay-'));
      tempDirs.push(dir2);
      const cfg2 = loadConfig({
        dataDir: dir2,
        appSecret: 'sec-regression-delay-test-secret-123456',
        initAdminUsername: 'admin',
        initAdminPassword: 'AdminTestPassword!2026',
        initAdminDisplayName: '系统管理员',
      });
      // 先用预备实例写入旧崩溃实例（新鲜心跳）与一条 pushing 交稿记录
      const seedInst = createApp(cfg2, {
        startTrendsWorker: false,
        startMemoryWorker: false,
        submissionReconcileDelayMs: 60_000,
      });
      const freshNowIso = new Date().toISOString();
      const seedUser = seedInst.dbCtx.sqlite
        .prepare<[], { id: string }>(`SELECT id FROM users WHERE username = 'admin'`)
        .get()!;
      seedInst.dbCtx.sqlite
        .prepare(
          `INSERT INTO works (id, owner_id, title, created_at, updated_at) VALUES ('w-delay', ?, '快启书', ?, ?)`,
        )
        .run(seedUser.id, freshNowIso, freshNowIso);
      seedInst.dbCtx.sqlite
        .prepare(
          `INSERT INTO runtime_instances (id, pid, started_at, heartbeat_at) VALUES ('crashed-inst', 99999, ?, ?)`,
        )
        .run(freshNowIso, freshNowIso);
      seedInst.dbCtx.sqlite
        .prepare(
          `INSERT INTO submissions (id, work_id, owner_id, version_label, word_count, chapter_count, status, note, owner_instance_id, created_at, updated_at)
           VALUES ('sub-delay', 'w-delay', ?, 'v1.0', 500, 1, 'pushing', '', 'crashed-inst', ?, ?)`,
        )
        .run(seedUser.id, freshNowIso, freshNowIso);
      seedInst.close();

      // 模拟 3 秒内快速重启：启动初筛见 crashed-inst 心跳仍新鲜不得误判，随后心跳超时由延迟对账精准收尾
      const inst2 = createApp(cfg2, {
        startTrendsWorker: false,
        startMemoryWorker: false,
        submissionReconcileDelayMs: 160,
      });
      try {
        const rightAfterStart = inst2.dbCtx.sqlite
          .prepare<[], { status: string }>(`SELECT status FROM submissions WHERE id = 'sub-delay'`)
          .get()!;
        expect(rightAfterStart.status).toBe('pushing');

        const expiredIso = new Date(Date.now() - 120_000).toISOString();
        inst2.dbCtx.sqlite
          .prepare(`UPDATE runtime_instances SET heartbeat_at = ? WHERE id = 'crashed-inst'`)
          .run(expiredIso);

        await new Promise((r) => setTimeout(r, 260));
        const reconciled = inst2.dbCtx.sqlite
          .prepare<[], { status: string }>(`SELECT status FROM submissions WHERE id = 'sub-delay'`)
          .get()!;
        expect(reconciled.status).toBe('failed');
      } finally {
        inst2.close();
      }
    } finally {
      instance.close();
    }
  });

  it('[B5] 设定提取超 30 条安全截断、趋势外链与越界实体解码、Tiptap 分割线兼容与损坏搜索配置安全降级', () => {
    // 35 条人物不报 ZodError，自动取前 30 条
    const payload = JSON.stringify({
      characters: Array.from({ length: 35 }, (_, i) => ({
        name: `角色${i + 1}`,
        aliases: [],
        roleType: '配角',
        profileText: `简介${i + 1}`,
      })),
      worldSettings: [],
    });
    const parsed = parseExtractedSettingsJson(payload);
    expect(parsed.characters).toHaveLength(30);

    // 越界数字实体不抛 RangeError，恶意 javascript: 外链被清洗回退
    expect(decodeHtmlEntities('正常&#9999999;文&#x110000;本&#55296;')).toBe('正常文本');
    const qimaoBooks = parseQimaoRankRows(
      [
        {
          book_id: '10001',
          title: '测试书',
          book_url: 'javascript:alert(1)',
        },
      ],
      '测试榜',
    );
    expect(qimaoBooks[0]?.url).toBe('https://www.qimao.com/shuku/10001/');

    // Tiptap 含 horizontalRule 时不跨线替换成功，跨线替换被拒绝
    const docWithHr = JSON.stringify({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '第一段原文' }] },
        { type: 'horizontalRule' },
        { type: 'paragraph', content: [{ type: 'text', text: '第二段原文' }] },
      ],
    });
    const okReplaced = replaceSegmentInTiptapDoc(docWithHr, '', '第一段原文', '第一段新文');
    expect(okReplaced.text).toBe('第一段新文\n第二段原文');
    expect(() =>
      replaceSegmentInTiptapDoc(docWithHr, '', '第一段原文\n第二段原文', '合并'),
    ).toThrow(/非连续容器|保护原有排版/);

    // 损坏联网搜索配置 JSON 时安全关闭搜索而不抛出 500
    const { instance } = createTestEnv();
    try {
      instance.dbCtx.sqlite
        .prepare(
          `INSERT INTO system_settings(key, value, updated_at) VALUES ('web_search_config', '{broken-json', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(new Date().toISOString());
      const status = getWebSearchStatus(instance.dbCtx.db);
      expect(status.enabled).toBe(false);
    } finally {
      instance.close();
    }
  });
});
