import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Document, Packer, Paragraph } from 'docx';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { createApp, type AppInstance } from './app.js';
import { reconcileInterruptedSubmissions } from './db/init.js';
import { hashPassword, signWebhookPayload } from './lib/crypto.js';

const TEST_ADMIN_PWD = 'Adm!n_Str0ng_2026#';

function extractSessionCookie(resp: Response): string {
  const setCookie = resp.headers.get('set-cookie') || '';
  const match = setCookie.match(/luobi_session=[^;]+/);
  return match ? match[0] : '';
}

async function startMockRelayServer(options?: {
  delayMs?: number;
  failNext?: () => boolean;
  responseText?: () => string;
}) {
  const receivedBodies: Array<Record<string, unknown>> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-writer-v1' }] }));
      return;
    }
    if (raw) {
      try {
        receivedBodies.push(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        // ignore
      }
    }

    if (options?.failNext?.()) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'mock upstream failed' } }));
      return;
    }

    if (options?.delayMs) {
      await new Promise((r) => setTimeout(r, options.delayMs));
    }

    const content =
      options?.responseText?.() ||
      '第十一章 夜闯慈宁宫\n\n殿外风雪骤急，姬云裳将暗账收入袖中。';

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    const sse1 = {
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'mock-writer-v1',
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', reasoning_content: '先核对暗账与慈宁宫伏笔。' },
          finish_reason: null,
        },
      ],
    };
    const sse2 = {
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'mock-writer-v1',
      choices: [{ index: 0, delta: { content }, finish_reason: null }],
    };
    const sse3 = {
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'mock-writer-v1',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    };
    res.write(`data: ${JSON.stringify(sse1)}\n\n`);
    res.write(`data: ${JSON.stringify(sse2)}\n\n`);
    res.write(`data: ${JSON.stringify(sse3)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    receivedBodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('落笔成章端到端接口与安全守卫测试', () => {
  let tmpDir: string;
  let instance: AppInstance | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-e2e-'));
    instance = createApp(
      {
        dataDir: tmpDir,
        dbPath: path.join(tmpDir, 'test.sqlite'),
        appSecret: 'test-secret-must-be-at-least-32-chars-long',
        initAdminUsername: 'admin',
        initAdminPassword: TEST_ADMIN_PWD,
      },
      { startMemoryWorker: false },
    );
  });

  afterEach(() => {
    instance?.close();
    instance = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function loginAs(username: string, password: string): Promise<string> {
    const resp = await instance!.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(resp.status).toBe(200);
    return extractSessionCookie(resp);
  }

  it('首次初始化拒绝空口令或常见弱口令', () => {
    for (const badPwd of ['', 'admin123456', 'password123', 'short']) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-weak-'));
      try {
        expect(() =>
          createApp(
            {
              dataDir: dir,
              dbPath: path.join(dir, 'weak.sqlite'),
              appSecret: 'test-secret-must-be-at-least-32-chars-long',
              initAdminUsername: 'admin',
              initAdminPassword: badPwd,
            },
            { startMemoryWorker: false },
          ),
        ).toThrow(/INIT_ADMIN_PASSWORD/);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('权限隔离、加密附加请求头不回显、跨作品关系拒绝及作品级暂停隔离', async () => {
    const adminCookie = await loginAs('admin', TEST_ADMIN_PWD);

    const createA = await instance!.app.request('/api/admin/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'author_a',
        displayName: '作者甲',
        password: 'AuthorA_Strong_2026',
        role: 'author',
      }),
    });
    expect(createA.status).toBe(201);

    const createB = await instance!.app.request('/api/admin/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'author_b',
        displayName: '作者乙',
        password: 'AuthorB_Strong_2026',
        role: 'author',
      }),
    });
    expect(createB.status).toBe(201);

    // 通道 API Key 与自定义认证请求头均加密落库，绝不以明文返回
    const provRes = await instance!.app.request('/api/admin/providers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: '测试中转站',
        protocol: 'openai_compatible',
        baseUrl: 'https://relay.internal.example/v1',
        apiKey: 'sk-super-secret-key-99999',
        customHeadersJson: JSON.stringify({ 'X-Proxy-Auth': 'top-secret-header-token' }),
      }),
    });
    expect(provRes.status).toBe(201);
    const provText = await provRes.text();
    expect(provText).not.toContain('sk-super-secret-key-99999');
    expect(provText).not.toContain('top-secret-header-token');
    const provJson = JSON.parse(provText) as {
      provider: { id: string; hasApiKey: boolean; hasCustomHeaders: boolean; customHeaderNames: string[] };
    };
    expect(provJson.provider.hasApiKey).toBe(true);
    expect(provJson.provider.hasCustomHeaders).toBe(true);
    expect(provJson.provider.customHeaderNames).toEqual(['X-Proxy-Auth']);

    // 列表接口同样不回传自定义头明文
    const listProvText = await (
      await instance!.app.request('/api/admin/providers', { headers: { Cookie: adminCookie } })
    ).text();
    expect(listProvText).not.toContain('top-secret-header-token');

    // 更改通道地址时不重填密钥应拒绝
    const changeUrlNoKey = await instance!.app.request(`/api/admin/providers/${provJson.provider.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ baseUrl: 'https://evil-relay.example/v1' }),
    });
    expect(changeUrlNoKey.status).toBe(400);

    // 模型输出上限 >= 上下文上限应拒绝
    const badModelRes = await instance!.app.request('/api/admin/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        providerId: provJson.provider.id,
        modelId: 'bad-model',
        displayName: '非法模型',
        contextLimit: 4096,
        maxOutputTokens: 4096,
      }),
    });
    expect(badModelRes.status).toBe(400);

    const modelRes = await instance!.app.request('/api/admin/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        providerId: provJson.provider.id,
        modelId: 'mock-writer-v1',
        displayName: '写作主力模型',
        isDefaultChat: true,
      }),
    });
    expect(modelRes.status).toBe(201);

    const cookieA = await loginAs('author_a', 'AuthorA_Strong_2026');
    const cookieB = await loginAs('author_b', 'AuthorB_Strong_2026');

    expect(
      (await instance!.app.request('/api/admin/providers', { headers: { Cookie: cookieA } })).status,
    ).toBe(403);

    const pubModelsText = await (
      await instance!.app.request('/api/models', { headers: { Cookie: cookieA } })
    ).text();
    expect(pubModelsText).toContain('写作主力模型');
    expect(pubModelsText).not.toContain('relay.internal.example');
    expect(pubModelsText).not.toContain('sk-super-secret-key-99999');

    // 作者 A 创建两部作品，作者 B 创建一部作品
    const wA1 = (await (
      await instance!.app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ title: '作者甲第一书' }),
      })
    ).json()) as { workId: string; defaultVolumeId: string; defaultChapterId: string };

    const wA2 = (await (
      await instance!.app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ title: '作者甲第二书' }),
      })
    ).json()) as { workId: string; defaultVolumeId: string; defaultChapterId: string };

    const wB = (await (
      await instance!.app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieB },
        body: JSON.stringify({ title: '作者乙作品' }),
      })
    ).json()) as { workId: string; defaultVolumeId: string; defaultChapterId: string };

    // 作者 B 不能读取作者 A 的作品
    expect(
      (await instance!.app.request(`/api/works/${wA1.workId}`, { headers: { Cookie: cookieB } })).status,
    ).toBe(404);

    // 严禁把作品 1 的章节移动到作品 2 的分卷（跨作品串书防回归）
    const crossVolMove = await instance!.app.request(
      `/api/works/${wA1.workId}/chapters/${wA1.defaultChapterId}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ volumeId: wA2.defaultVolumeId }),
      },
    );
    expect(crossVolMove.status).toBe(400);

    // 严禁在作品 1 的伏笔中引用作品 2 的章节
    const crossHook = await instance!.app.request(`/api/memory/${wA1.workId}/foreshadowings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({
        title: '非法跨书伏笔',
        plantedChapterId: wA2.defaultChapterId,
      }),
    });
    expect(crossHook.status).toBe(400);

    // 作者 A 暂停自己作品的记忆整理，不影响作者 B 的作品状态
    const pauseA = await instance!.app.request(`/api/memory/${wA1.workId}/queue/toggle`, {
      method: 'POST',
      headers: { Cookie: cookieA },
    });
    expect(pauseA.status).toBe(200);
    const pauseAJson = (await pauseA.json()) as { queue: { paused: boolean } };
    expect(pauseAJson.queue.paused).toBe(true);

    const memB = (await (
      await instance!.app.request(`/api/memory/${wB.workId}`, { headers: { Cookie: cookieB } })
    ).json()) as { queue: { paused: boolean } };
    expect(memB.queue.paused).toBe(false);
  });

  it('同版本并发写入只允许一条成功、等长改稿与历史恢复触发记忆入队、并发交稿唯一版本与不可逆回调', async () => {
    const adminCookie = await loginAs('admin', TEST_ADMIN_PWD);

    const { workId, defaultChapterId } = (await (
      await instance!.app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ title: '内库风云' }),
      })
    ).json()) as { workId: string; defaultChapterId: string };

    // 两个同版本 expectedVersion=1 的并发 PATCH：严格一个 200、一个 409
    const body1 = '甲'.repeat(60);
    const body2 = '乙'.repeat(60);
    const [r1, r2] = await Promise.all([
      instance!.app.request(`/api/works/${workId}/chapters/${defaultChapterId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ contentText: body1, expectedVersion: 1 }),
      }),
      instance!.app.request(`/api/works/${workId}/chapters/${defaultChapterId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ contentText: body2, expectedVersion: 1 }),
      }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);

    // 等长替换（v2 -> v3，绝对字数差为 0 但正文已改）仍必须入队刷新记忆
    instance!.dbCtx.sqlite.prepare('DELETE FROM memory_jobs').run();
    const equalLenEdit = await instance!.app.request(
      `/api/works/${workId}/chapters/${defaultChapterId}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          contentText: '丙'.repeat(60),
          expectedVersion: 2,
          saveRevisionReason: '小豹对比确认替换段落',
        }),
      },
    );
    expect(equalLenEdit.status).toBe(200);
    expect(
      instance!.dbCtx.sqlite
        .prepare("SELECT count(*) FROM memory_jobs WHERE chapter_id=? AND status='pending'")
        .pluck()
        .get(defaultChapterId),
    ).toBe(1);

    // 并发发起两次交稿：两次都成功且版本号互不冲突（v1 与 v2）
    const [subR1, subR2] = await Promise.all([
      instance!.app.request(`/api/submissions/works/${workId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ note: '并发交稿一' }),
      }),
      instance!.app.request(`/api/submissions/works/${workId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ note: '并发交稿二' }),
      }),
    ]);
    expect(subR1.status).toBe(201);
    expect(subR2.status).toBe(201);
    const s1 = ((await subR1.json()) as { submission: { id: string; versionLabel: string } }).submission;
    const s2 = ((await subR2.json()) as { submission: { id: string; versionLabel: string } }).submission;
    expect(new Set([s1.versionLabel, s2.versionLabel]).size).toBe(2);

    // 恢复历史版本（携带乐观锁）并验证也触发记忆刷新入队
    const revListRes = await instance!.app.request(
      `/api/works/${workId}/chapters/${defaultChapterId}/revisions`,
      { headers: { Cookie: adminCookie } },
    );
    const { revisions } = (await revListRes.json()) as { revisions: Array<{ id: string }> };
    expect(revisions.length).toBe(1);

    // 旧版本号恢复必须返回 409
    const badRestore = await instance!.app.request(
      `/api/works/${workId}/chapters/${defaultChapterId}/revisions/${revisions[0]!.id}/restore`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ expectedVersion: 1 }),
      },
    );
    expect(badRestore.status).toBe(409);

    instance!.dbCtx.sqlite.prepare('DELETE FROM memory_jobs').run();
    const okRestore = await instance!.app.request(
      `/api/works/${workId}/chapters/${defaultChapterId}/revisions/${revisions[0]!.id}/restore`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ expectedVersion: 3 }),
      },
    );
    expect(okRestore.status).toBe(200);
    expect(
      instance!.dbCtx.sqlite
        .prepare("SELECT count(*) FROM memory_jobs WHERE chapter_id=? AND status='pending'")
        .pluck()
        .get(defaultChapterId),
    ).toBe(1);

    // 已固化交稿快照仍保持交稿瞬间的“丙...”正文
    const dlRes = await instance!.app.request(`/api/submissions/${s1.id}/download/txt`, {
      headers: { Cookie: adminCookie },
    });
    expect(dlRes.status).toBe(200);
    expect(await dlRes.text()).toContain('丙'.repeat(60));

    // 外部回调常量时间验签 + 终态不可回退守卫
    await instance!.app.request('/api/admin/submission-webhook', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        webhookUrl: 'https://example.internal/hook',
        webhookSecret: 'callback-hmac-secret',
        enabled: false,
      }),
    });

    const approvePayload = JSON.stringify({
      submissionId: s1.id,
      status: 'approved',
      externalRef: 'EXT-2026-001',
      message: '责编终审通过',
    });
    expect(
      (
        await instance!.app.request('/api/submissions/callback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-luobi-signature': 'wrong' },
          body: approvePayload,
        })
      ).status,
    ).toBe(401);

    expect(
      (
        await instance!.app.request('/api/submissions/callback', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-luobi-signature': signWebhookPayload(approvePayload, 'callback-hmac-secret'),
          },
          body: approvePayload,
        })
      ).status,
    ).toBe(200);

    // 已经 approved 的交稿，再收到回退状态回调必须拒绝（409）
    const rollbackPayload = JSON.stringify({
      submissionId: s1.id,
      status: 'rejected',
      message: '过期重放回调',
    });
    expect(
      (
        await instance!.app.request('/api/submissions/callback', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-luobi-signature': signWebhookPayload(rollbackPayload, 'callback-hmac-secret'),
          },
          body: rollbackPayload,
        })
      ).status,
    ).toBe(409);

    // 删除作品同步清理磁盘上的交稿归档目录
    const exportDirCountBefore = fs.readdirSync(path.join(tmpDir, 'exports')).length;
    expect(exportDirCountBefore).toBeGreaterThanOrEqual(2);
    const delWork = await instance!.app.request(`/api/works/${workId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(delWork.status).toBe(200);
    expect(fs.readdirSync(path.join(tmpDir, 'exports')).length).toBe(0);
  });

  it('小豹流式并发锁、重生成失败无损保留历史、普通模型不保存思考、超限上传前拦截 413', async () => {
    let shouldFail = false;
    let replySeq = 0;
    const relay = await startMockRelayServer({
      delayMs: 40,
      failNext: () => shouldFail,
      responseText: () => `第${++replySeq}版回答正文`,
    });

    try {
      const adminCookie = await loginAs('admin', TEST_ADMIN_PWD);
      const { provider } = (await (
        await instance!.app.request('/api/admin/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            name: '本地实测中转',
            protocol: 'openai_compatible',
            baseUrl: relay.baseUrl,
            apiKey: 'sk-local-mock',
          }),
        })
      ).json()) as { provider: { id: string } };

      const { model: reasoningModel } = (await (
        await instance!.app.request('/api/admin/models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            providerId: provider.id,
            modelId: 'mock-writer-v1',
            displayName: '思考模型',
            supportsReasoning: true,
            reasoningFormat: 'auto',
            isDefaultChat: true,
          }),
        })
      ).json()) as { model: { id: string } };

      const { model: plainModel } = (await (
        await instance!.app.request('/api/admin/models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            providerId: provider.id,
            modelId: 'mock-writer-v1',
            displayName: '普通模型',
            supportsReasoning: false,
            reasoningFormat: 'none',
          }),
        })
      ).json()) as { model: { id: string } };

      const { workId, defaultChapterId } = (await (
        await instance!.app.request('/api/works', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ title: '山河暗账' }),
        })
      ).json()) as { workId: string; defaultChapterId: string };

      const { session } = (await (
        await instance!.app.request(`/api/chat/works/${workId}/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ mode: 'novel_assistant', modelConfigId: reasoningModel.id }),
        })
      ).json()) as { session: { id: string } };

      // 同一会话并发发起两条流式请求：必须有一条返回 409
      const [sReq1, sReq2] = await Promise.all([
        instance!.app.request(`/api/chat/sessions/${session.id}/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ prompt: '第一轮提问', currentChapterId: defaultChapterId }),
        }),
        instance!.app.request(`/api/chat/sessions/${session.id}/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ prompt: '并发抢发提问', currentChapterId: defaultChapterId }),
        }),
      ]);
      expect([sReq1.status, sReq2.status].sort()).toEqual([200, 409]);
      const okStreamText = sReq1.status === 200 ? await sReq1.text() : await sReq2.text();
      expect(okStreamText).toContain('"type":"done"');

      // 发第二轮，用普通模型（supportsReasoning: false）验证不会落库上游思考字段
      const round2 = await instance!.app.request(`/api/chat/sessions/${session.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          prompt: '第二轮提问',
          modelConfigId: plainModel.id,
          currentChapterId: defaultChapterId,
        }),
      });
      expect(round2.status).toBe(200);
      const round2Sse = await round2.text();
      expect(round2Sse).not.toContain('"type":"reasoning"');

      const beforeRegen = (await (
        await instance!.app.request(`/api/chat/sessions/${session.id}/messages`, {
          headers: { Cookie: adminCookie },
        })
      ).json()) as {
        messages: Array<{ id: string; role: string; contentText: string; reasoningText: string }>;
      };
      expect(beforeRegen.messages).toHaveLength(4);
      expect(beforeRegen.messages[3]!.reasoningText).toBe('');

      // 重新生成第一轮回复时模拟上游 502 失败：原有 4 条历史消息必须完好无损！
      shouldFail = true;
      const failedRegen = await instance!.app.request(`/api/chat/sessions/${session.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          regenerateFromMessageId: beforeRegen.messages[1]!.id,
          currentChapterId: defaultChapterId,
        }),
      });
      expect(failedRegen.status).toBe(200);
      const failedSse = await failedRegen.text();
      expect(failedSse).toContain('"type":"error"');
      expect(failedSse).toContain('"type":"done"');

      const afterFailedRegen = (await (
        await instance!.app.request(`/api/chat/sessions/${session.id}/messages`, {
          headers: { Cookie: adminCookie },
        })
      ).json()) as { messages: Array<{ id: string; contentText: string }> };
      expect(afterFailedRegen.messages).toHaveLength(4);
      expect(afterFailedRegen.messages[1]!.id).toBe(beforeRegen.messages[1]!.id);
      expect(afterFailedRegen.messages[3]!.id).toBe(beforeRegen.messages[3]!.id);

      // 恢复上游后再次重新生成第一轮回复：原子替换并截断后续轮次
      shouldFail = false;
      const okRegen = await instance!.app.request(`/api/chat/sessions/${session.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          regenerateFromMessageId: beforeRegen.messages[1]!.id,
          currentChapterId: defaultChapterId,
        }),
      });
      expect(okRegen.status).toBe(200);
      await okRegen.text();

      const afterOkRegen = (await (
        await instance!.app.request(`/api/chat/sessions/${session.id}/messages`, {
          headers: { Cookie: adminCookie },
        })
      ).json()) as { messages: Array<{ id: string; contentText: string }> };
      expect(afterOkRegen.messages).toHaveLength(2);
      expect(afterOkRegen.messages[1]!.contentText).not.toBe(beforeRegen.messages[1]!.contentText);

      // 解析前拦截超限 Content-Length 上传请求（413）
      const hugeImport = await instance!.app.request('/api/works/import/preview', {
        method: 'POST',
        headers: {
          Cookie: adminCookie,
          'content-length': String(40 * 1024 * 1024),
        },
        body: 'x',
      });
      expect(hugeImport.status).toBe(413);

      const hugeAttach = await instance!.app.request(`/api/chat/works/${workId}/attachments`, {
        method: 'POST',
        headers: {
          Cookie: adminCookie,
          'content-length': String(25 * 1024 * 1024),
        },
        body: 'x',
      });
      expect(hugeAttach.status).toBe(413);

      // 无 Content-Length 的流式大请求同样按实际接收字节拦在 413（超出 22MB 上限）
      const streamBody = new ReadableStream<Uint8Array>({
        start(ctrl) {
          const chunk = new Uint8Array(1024 * 1024);
          for (let i = 0; i < 23; i++) ctrl.enqueue(chunk);
          ctrl.close();
        },
      });
      const chunkedHugeAttach = await instance!.app.request(`/api/chat/works/${workId}/attachments`, {
        method: 'POST',
        headers: {
          Cookie: adminCookie,
          'content-type': 'multipart/form-data; boundary=----test',
        },
        body: streamBody,
        // @ts-expect-error Node fetch duplex option for ReadableStream body
        duplex: 'half',
      });
      expect(chunkedHugeAttach.status).toBe(413);
    } finally {
      await relay.close();
    }
  });

  it('第二轮回归守卫：显式停止重生成保历史、仅断连时继续替换、单改章名保记忆、非法恢复拒 400、旧库平滑迁移与中断交稿对账', async () => {
    // 1. 中途停止带正文片段的重生成，严禁覆盖或删除原有历史回复与后续提问
    let chunkGate!: () => void;
    const slowRelay = http.createServer(async (req, res) => {
      for await (const _ of req) {
        // drain
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const firstChunk = {
        id: 'c1',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'mock-slow',
        choices: [{ index: 0, delta: { role: 'assistant', content: '半截新正文' }, finish_reason: null }],
      };
      res.write(`data: ${JSON.stringify(firstChunk)}\n\n`);
      await new Promise<void>((resolve) => {
        chunkGate = resolve;
        res.on('close', resolve);
      });
      if (!res.writableEnded && !res.destroyed) {
        res.write(`data: ${JSON.stringify({
          ...firstChunk, choices: [{ index: 0, delta: { content: '，后半段' }, finish_reason: 'stop' }],
        })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
    });
    await new Promise<void>((resolve) => slowRelay.listen(0, '127.0.0.1', () => resolve()));
    const slowAddr = slowRelay.address();
    const slowPort = typeof slowAddr === 'object' && slowAddr ? slowAddr.port : 0;

    try {
      const adminCookie = await loginAs('admin', TEST_ADMIN_PWD);
      const { provider } = (await (
        await instance!.app.request('/api/admin/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            name: '慢速中转',
            protocol: 'openai_compatible',
            baseUrl: `http://127.0.0.1:${slowPort}/v1`,
            apiKey: 'sk-slow',
          }),
        })
      ).json()) as { provider: { id: string } };
      const { model } = (await (
        await instance!.app.request('/api/admin/models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            providerId: provider.id,
            modelId: 'mock-slow',
            displayName: '慢速模型',
            isDefaultChat: true,
          }),
        })
      ).json()) as { model: { id: string } };

      const { workId, defaultChapterId } = (await (
        await instance!.app.request('/api/works', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ title: '停流测试书' }),
        })
      ).json()) as { workId: string; defaultChapterId: string };

      const { session } = (await (
        await instance!.app.request(`/api/chat/works/${workId}/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ mode: 'free', modelConfigId: model.id }),
        })
      ).json()) as { session: { id: string } };

      // 直接写入两轮历史（共 4 条）
      const nowIso = new Date().toISOString();
      const insertMsg = instance!.dbCtx.sqlite.prepare(
        `INSERT INTO chat_messages(id,session_id,role,content_text,created_at) VALUES(?,?,?,?,?)`,
      );
      insertMsg.run('u1', session.id, 'user', '第一问', '2026-01-01T00:00:01.000Z');
      insertMsg.run('a1', session.id, 'assistant', '原第一答', '2026-01-01T00:00:02.000Z');
      insertMsg.run('u2', session.id, 'user', '第二问', '2026-01-01T00:00:03.000Z');
      insertMsg.run('a2', session.id, 'assistant', '原第二答', '2026-01-01T00:00:04.000Z');

      const startRegeneration = async () => {
        const ac = new AbortController();
        const response = await instance!.app.request(`/api/chat/sessions/${session.id}/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ regenerateFromMessageId: 'a1' }),
          signal: ac.signal,
        });
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        const dec = new TextDecoder();
        let runId = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) throw new Error('未收到重新生成的正文');
          const frame = JSON.parse(dec.decode(value).slice(6));
          if (frame.type === 'meta') runId = frame.runId;
          if (frame.delta === '半截新正文') return { runId, ac, reader };
        }
      };

      const first = await startRegeneration();
      const stop = await instance!.app.request(`/api/chat/runs/${first.runId}/stop`, {
        method: 'POST', headers: { Cookie: adminCookie },
      });
      expect(stop.status).toBe(200);
      expect(new TextDecoder().decode((await first.reader.read()).value)).toContain('"aborted":true');
      expect((await first.reader.read()).done).toBe(true);
      const afterAbort = (await (
        await instance!.app.request(`/api/chat/sessions/${session.id}/messages`, {
          headers: { Cookie: adminCookie },
        })
      ).json()) as { messages: Array<{ id: string; contentText: string }> };
      expect(afterAbort.messages.map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
      expect(afterAbort.messages[1]!.contentText).toBe('原第一答');

      // 只断开 HTTP 订阅时后台仍应完成，成功后才替换旧回复并截断后续轮次。
      const second = await startRegeneration();
      second.ac.abort();
      expect((await second.reader.read()).done).toBe(true);
      expect(instance!.drainController.getSnapshot().activeStreams).toBe(1);
      const reconnected = await instance!.app.request(`/api/chat/runs/${second.runId}/stream`, {
        headers: { Cookie: adminCookie },
      });
      chunkGate();
      expect(await reconnected.text()).toContain('"saved":true');
      expect(instance!.dbCtx.sqlite.prepare(
        'SELECT content_text FROM chat_messages WHERE session_id = ? ORDER BY created_at, rowid',
      ).pluck().all(session.id)).toEqual(['第一问', '半截新正文，后半段']);

      // 2. 正文保存产生待处理记忆任务后仅改章名：content_version 不变，任务仍有效且不丢失
      const saveBody = await instance!.app.request(`/api/works/${workId}/chapters/${defaultChapterId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          contentText: '风雪夜归人，暗账藏于袖中。'.repeat(8),
          expectedVersion: 1,
          saveRevisionReason: '留存版本',
        }),
      });
      expect(saveBody.status).toBe(200);
      const renameOnly = await instance!.app.request(`/api/works/${workId}/chapters/${defaultChapterId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ title: '第一章 改名测试', expectedVersion: 2 }),
      });
      expect(renameOnly.status).toBe(200);
      const chRow = instance!.dbCtx.sqlite
        .prepare('SELECT version, content_version FROM chapters WHERE id = ?')
        .get(defaultChapterId) as { version: number; content_version: number };
      const jobRow = instance!.dbCtx.sqlite
        .prepare("SELECT target_version FROM memory_jobs WHERE chapter_id = ? AND status = 'pending'")
        .get(defaultChapterId) as { target_version: number } | undefined;
      expect(chRow).toEqual({ version: 3, content_version: 2 });
      expect(jobRow?.target_version).toBe(2);

      // 3. 历史恢复传入非法参数必须拒绝 400（绝不绕过乐观锁）
      const revs = (await (
        await instance!.app.request(`/api/works/${workId}/chapters/${defaultChapterId}/revisions`, {
          headers: { Cookie: adminCookie },
        })
      ).json()) as { revisions: Array<{ id: string }> };
      const invalidRestore = await instance!.app.request(
        `/api/works/${workId}/chapters/${defaultChapterId}/revisions/${revs.revisions[0]!.id}/restore`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ expectedVersion: 'bad-version' }),
        },
      );
      expect(invalidRestore.status).toBe(400);

      // 4. 启动对账：preparing 状态下有双文件的恢复为 local_archived，缺文件的清理回收
      const okSubId = 'sub-recover-ok';
      const badSubId = 'sub-recover-bad';
      const okDir = path.join(instance!.config.exportsDir, createHash('sha256').update(okSubId).digest('hex'));
      fs.mkdirSync(okDir, { recursive: true });
      fs.writeFileSync(path.join(okDir, 'manuscript.txt'), 'ok');
      fs.writeFileSync(path.join(okDir, 'manuscript.docx'), 'ok');
      const ownerId = instance!.dbCtx.sqlite
        .prepare("SELECT id FROM users WHERE username='admin'")
        .pluck()
        .get() as string;
      const insSub = instance!.dbCtx.sqlite.prepare(
        `INSERT INTO submissions(id,work_id,owner_id,version_label,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)`,
      );
      insSub.run(okSubId, workId, ownerId, 'v98.0', 'preparing', nowIso, nowIso);
      insSub.run(badSubId, workId, ownerId, 'v99.0', 'preparing', nowIso, nowIso);

      reconcileInterruptedSubmissions(instance!.dbCtx.sqlite, instance!.config.exportsDir);
      expect(
        instance!.dbCtx.sqlite.prepare('SELECT status FROM submissions WHERE id=?').pluck().get(okSubId),
      ).toBe('local_archived');
      expect(
        instance!.dbCtx.sqlite.prepare('SELECT status FROM submissions WHERE id=?').pluck().get(badSubId),
      ).toBeUndefined();
    } finally {
      chunkGate?.();
      await new Promise<void>((resolve) => slowRelay.close(() => resolve()));
    }

    // 5. 模拟第一期旧库（缺少 memory_paused、content_version、source_type、复合外键，含明文 custom_headers_json 与错绑章节）平滑升级
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-legacy-'));
    let legacyApp: AppInstance | undefined;
    try {
      const legacyDbPath = path.join(legacyDir, 'legacy.sqlite');
      const rawSql = new Database(legacyDbPath);
      const t = new Date().toISOString();
      rawSql.exec(`
        CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'author', status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE model_providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, protocol TEXT NOT NULL DEFAULT 'openai_compatible', base_url TEXT NOT NULL, api_key_encrypted TEXT NOT NULL, custom_headers_json TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE works (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, title TEXT NOT NULL, pov TEXT NOT NULL DEFAULT 'third_person', audience TEXT NOT NULL DEFAULT 'female', tags_json TEXT NOT NULL DEFAULT '[]', synopsis TEXT NOT NULL DEFAULT '', outline_json TEXT NOT NULL DEFAULT '{}', outline_text TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'writing', total_words INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE volumes (id TEXT PRIMARY KEY, work_id TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL, outline_json TEXT NOT NULL DEFAULT '{}', outline_text TEXT NOT NULL DEFAULT '', word_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE chapters (id TEXT PRIMARY KEY, work_id TEXT NOT NULL, volume_id TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL, outline_json TEXT NOT NULL DEFAULT '{}', outline_text TEXT NOT NULL DEFAULT '', content_json TEXT NOT NULL DEFAULT '{}', content_text TEXT NOT NULL DEFAULT '', word_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'not_started', version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE foreshadowings (id TEXT PRIMARY KEY, work_id TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', planted_chapter_id TEXT, resolved_chapter_id TEXT, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE submissions (id TEXT PRIMARY KEY, work_id TEXT NOT NULL, owner_id TEXT NOT NULL, version_label TEXT NOT NULL, word_count INTEGER NOT NULL DEFAULT 0, chapter_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'local_archived', note TEXT NOT NULL DEFAULT '', txt_file_path TEXT, docx_file_path TEXT, external_ref TEXT, external_message TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      `);
      rawSql
        .prepare(`INSERT INTO users VALUES('u-admin','admin','旧管理员',?,'admin','active',?,?)`)
        .run(hashPassword(TEST_ADMIN_PWD), t, t);
      rawSql
        .prepare(`INSERT INTO model_providers VALUES('p-old','旧通道','openai_compatible','https://old.example/v1','enc','{"X-Legacy-Secret":"abc123"}',1,?,?)`)
        .run(t, t);
      rawSql.prepare(`INSERT INTO works(id,owner_id,title,created_at,updated_at) VALUES('w1','u-admin','旧书一',?,?),('w2','u-admin','旧书二',?,?)`).run(t, t, t, t);
      rawSql.prepare(`INSERT INTO volumes(id,work_id,sort_order,title,created_at,updated_at) VALUES('v1','w1',1,'第一卷',?,?),('v2','w2',1,'第一卷',?,?)`).run(t, t, t, t);
      // 故意插入一条旧库跨作品错绑的章节（属于 w1 却挂在 w2 的 v2 下）
      rawSql.prepare(`INSERT INTO chapters(id,work_id,volume_id,sort_order,title,content_text,created_at,updated_at) VALUES('c-misbound','w1','v2',1,'错绑章','保全原稿内容',?,?)`).run(t, t);
      rawSql.close();

      legacyApp = createApp(
        {
          dataDir: legacyDir,
          dbPath: legacyDbPath,
          appSecret: 'test-secret-must-be-at-least-32-chars-long',
          initAdminUsername: 'admin',
          initAdminPassword: TEST_ADMIN_PWD,
        },
        { startMemoryWorker: false },
      );

      const loginResp = await legacyApp.app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
      });
      expect(loginResp.status).toBe(200);
      const legacyCookie = extractSessionCookie(loginResp);

      // 升级后 /api/works 必须正常返回 200（不再因缺 memory_paused 报 500）
      const worksResp = await legacyApp.app.request('/api/works', {
        headers: { Cookie: legacyCookie },
      });
      expect(worksResp.status).toBe(200);

      // 旧通道明文请求头已加密并移除了旧列，接口返回不含明文
      const provResp = await legacyApp.app.request('/api/admin/providers', {
        headers: { Cookie: legacyCookie },
      });
      const provBody = await provResp.text();
      expect(provBody).not.toContain('abc123');
      expect(provBody).toContain('X-Legacy-Secret');

      // 历史错绑章已被自动归位到 w1 自己的 v1 下，原稿完整保留
      const fixedVol = legacyApp.dbCtx.sqlite
        .prepare("SELECT volume_id, content_text FROM chapters WHERE id='c-misbound'")
        .get() as { volume_id: string; content_text: string };
      expect(fixedVol).toEqual({ volume_id: 'v1', content_text: '保全原稿内容' });
    } finally {
      legacyApp?.close();
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  it('长短篇作品筛选、温度开关与专门封面生图接口（仅手动点击触发与删书清理）', async () => {
    // 合法最小 1x1 PNG 字节
    const TINY_PNG = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    const TINY_PNG_B64 = TINY_PNG.toString('base64');

    const captured: {
      imagePrompt: string;
      chatBody: Record<string, unknown> | null;
      failPrimaryImages: boolean;
    } = {
      imagePrompt: '',
      chatBody: null,
      failPrimaryImages: false,
    };
    const mockUpstream = http.createServer(async (req, res) => {
      let bodyText = '';
      for await (const chunk of req) bodyText += chunk.toString('utf8');
      const parsed = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};

      if (req.url === '/mock-oss/cover.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(TINY_PNG);
        return;
      }
      if (req.url === '/v1/images/generations') {
        if (captured.failPrimaryImages) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'primary overloaded' } }));
          return;
        }
        captured.imagePrompt = String(parsed.prompt || '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ b64_json: TINY_PNG_B64 }] }));
        return;
      }
      if (req.url === '/api/v1/services/aigc/multimodal-generation/generation') {
        captured.imagePrompt = JSON.stringify(parsed.input || {});
        const host = req.headers.host || '127.0.0.1';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            output: {
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: [{ type: 'image', image: `http://${host}/mock-oss/cover.png` }],
                  },
                },
              ],
            },
          }),
        );
        return;
      }
      if (req.url === '/v1/chat/completions' && parsed.stream === false) {
        captured.imagePrompt = JSON.stringify(parsed.messages || []);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: `![cover](data:image/png;base64,${TINY_PNG_B64})`,
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.url?.includes(':generateContent')) {
        captured.imagePrompt = JSON.stringify(parsed.contents || []);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG_B64 } }],
                },
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/v1/chat/completions') {
        captured.chatBody = parsed;
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(
          `data: ${JSON.stringify({
            id: 'c-temp',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'mock-temp',
            choices: [{ index: 0, delta: { role: 'assistant', content: '温度关闭响应' }, finish_reason: 'stop' }],
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', () => resolve()));
    const addr = mockUpstream.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    try {
      const adminCookie = await loginAs('admin', TEST_ADMIN_PWD);

      // 1. 新建长篇与短篇作品，验证初始卷章名与筛选
      const longRes = (await (
        await instance!.app.request('/api/works', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ title: '星源启航', workType: 'long', tags: ['玄幻仙侠'] }),
        })
      ).json()) as { workId: string };
      const shortRes = (await (
        await instance!.app.request('/api/works', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ title: '雨夜归客', workType: 'short' }),
        })
      ).json()) as { workId: string };

      const shortDetail = (await (
        await instance!.app.request(`/api/works/${shortRes.workId}`, {
          headers: { Cookie: adminCookie },
        })
      ).json()) as { work: { workType: string; volumes: Array<{ title: string }>; chapters: Array<{ title: string }> } };
      expect(shortDetail.work.workType).toBe('short');
      expect(shortDetail.work.volumes[0]?.title).toBe('正文');
      expect(shortDetail.work.chapters[0]?.title).toBe('正文');

      const onlyShort = (await (
        await instance!.app.request('/api/works?workType=short', {
          headers: { Cookie: adminCookie },
        })
      ).json()) as { works: Array<{ id: string; workType: string }> };
      expect(onlyShort.works).toHaveLength(1);
      expect(onlyShort.works[0]?.id).toBe(shortRes.workId);

      // 2. 小豹温度开关关闭时不向上游发送 temperature 字段
      const { provider } = (await (
        await instance!.app.request('/api/admin/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            name: '本地模拟',
            protocol: 'openai_compatible',
            baseUrl,
            apiKey: 'sk-mock',
          }),
        })
      ).json()) as { provider: { id: string } };
      const { model } = (await (
        await instance!.app.request('/api/admin/models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            providerId: provider.id,
            modelId: 'mock-temp',
            displayName: '温度验证模型',
            isDefaultChat: true,
          }),
        })
      ).json()) as { model: { id: string } };

      const { session } = (await (
        await instance!.app.request(`/api/chat/works/${longRes.workId}/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            mode: 'free',
            modelConfigId: model.id,
            temperature: 0.9,
            temperatureEnabled: false,
          }),
        })
      ).json()) as { session: { id: string; temperatureEnabled: boolean } };
      expect(session.temperatureEnabled).toBe(false);

      const chatResp = await instance!.app.request(`/api/chat/sessions/${session.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ prompt: '测试关闭温度', temperature: 0.9, temperatureEnabled: false }),
      });
      expect(chatResp.status).toBe(200);
      await chatResp.text();
      expect(captured.chatBody?.temperature).toBeUndefined();

      // 2.5 自由对话与小豹长篇会话严格隔离：跨模式发送拒 400，且按 mode 筛选各自独立
      const crossModeResp = await instance!.app.request(`/api/chat/sessions/${session.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ prompt: '试图串台', mode: 'novel_assistant' }),
      });
      expect(crossModeResp.status).toBe(400);

      await instance!.app.request(`/api/chat/works/${longRes.workId}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ mode: 'novel_assistant', modelConfigId: model.id }),
      });
      const freeOnly = (await (
        await instance!.app.request(`/api/chat/works/${longRes.workId}/sessions?mode=free`, {
          headers: { Cookie: adminCookie },
        })
      ).json()) as { sessions: Array<{ mode: string }> };
      const novelOnly = (await (
        await instance!.app.request(
          `/api/chat/works/${longRes.workId}/sessions?mode=novel_assistant`,
          { headers: { Cookie: adminCookie } },
        )
      ).json()) as { sessions: Array<{ mode: string }> };
      expect(freeOnly.sessions).toHaveLength(1);
      expect(freeOnly.sessions[0]?.mode).toBe('free');
      expect(novelOnly.sessions).toHaveLength(1);
      expect(novelOnly.sessions[0]?.mode).toBe('novel_assistant');

      // 3. 未配置生图接口时生成封面返回清晰 400
      const unconfigured = await instance!.app.request(`/api/works/${longRes.workId}/cover/generate`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      expect(unconfigured.status).toBe(400);

      // 4. 配置主备双通道封面生图（主力复用已有通道，备用配阿里百炼原生协议）并实测四种协议
      const putCfg = await instance!.app.request('/api/admin/image-config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          enabled: true,
          autoGenerateOnOutline: true,
          primary: {
            providerId: provider.id,
            protocol: 'openai_images',
            baseUrl: '',
            modelId: 'gpt-image-2.6-sunburst',
            size: '1024x1536',
          },
          fallbackEnabled: true,
          fallback: {
            providerId: provider.id,
            protocol: 'dashscope_multimodal',
            baseUrl: '',
            modelId: 'wan2.7-image-pro',
            size: '1140x1472',
          },
        }),
      });
      expect(putCfg.status).toBe(200);

      for (const proto of [
        'openai_images',
        'dashscope_multimodal',
        'openai_chat_image',
        'google_gemini_image',
      ] as const) {
        const testRes = (await (
          await instance!.app.request('/api/admin/image-config/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
            body: JSON.stringify({
              slot: proto === 'dashscope_multimodal' ? 'fallback' : 'primary',
              providerId: provider.id,
              protocol: proto,
              modelId: proto === 'dashscope_multimodal' ? 'wan2.7-image-pro' : 'img-model',
            }),
          })
        ).json()) as { result: { ok: boolean; previewDataUrl?: string } };
        expect(testRes.result.ok).toBe(true);
        expect(testRes.result.previewDataUrl).toContain('data:image/png;base64,');
      }

      // 4.5 主力异常 502 时自动无缝切换至备用阿里百炼模型完成封面绘制（同步 wait=1 校验响应与主备提示）
      captured.failPrimaryImages = true;
      const failoverResp = await instance!.app.request(
        `/api/works/${shortRes.workId}/cover/generate?wait=1`,
        {
          method: 'POST',
          headers: { Cookie: adminCookie },
        },
      );
      expect(failoverResp.status).toBe(200);
      const failoverData = (await failoverResp.json()) as {
        coverUrl: string;
        usedSlot: string;
        usedModel: string;
        fallbackNotice?: string;
      };
      expect(failoverData.usedSlot).toBe('fallback');
      expect(failoverData.usedModel).toBe('wan2.7-image-pro');
      expect(failoverData.fallbackNotice).toContain('wan2.7-image-pro');
      captured.failPrimaryImages = false;

      // 4.6 默认调用立即返回 202 进入后台异步绘制，不阻塞客户端
      const asyncResp = await instance!.app.request(`/api/works/${shortRes.workId}/cover/generate`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      expect(asyncResp.status).toBe(202);
      const asyncData = (await asyncResp.json()) as { ok: boolean; coverGenerating: boolean };
      expect(asyncData.ok).toBe(true);
      expect(asyncData.coverGenerating).toBe(true);
      await new Promise((r) => setTimeout(r, 120));

      // 5. 保存长篇总纲与简介时绝不自动触发封面生成，必须由用户主动点击生成封面
      const patchOutline = (await (
        await instance!.app.request(`/api/works/${longRes.workId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            outlineText:
              '九霄界修士皆以星光入体为修行正途，顾长舟丹田沉着一颗死星，被逐出宗门那夜驾孤舟闯入星海深处。',
          }),
        })
      ).json()) as { ok: boolean; autoCoverTriggered: boolean };
      expect(patchOutline.ok).toBe(true);
      expect(patchOutline.autoCoverTriggered).toBe(false);

      await new Promise((r) => setTimeout(r, 80));
      const detailBeforeManual = (await (
        await instance!.app.request(`/api/works/${longRes.workId}`, {
          headers: { Cookie: adminCookie },
        })
      ).json()) as { work: { coverUrl: string | null; coverGenerating: boolean } };
      expect(detailBeforeManual.work.coverUrl).toBeNull();
      expect(detailBeforeManual.work.coverGenerating).toBe(false);

      // 用户主动点击生成封面后才开始生成，且生成结果含书名与总纲上下文
      const manualLongCover = await instance!.app.request(
        `/api/works/${longRes.workId}/cover/generate?wait=1`,
        {
          method: 'POST',
          headers: { Cookie: adminCookie },
        },
      );
      expect(manualLongCover.status).toBe(200);
      expect(captured.imagePrompt).toContain('星源启航');
      expect(captured.imagePrompt).toContain('九霄界修士');

      const detailAfterAuto = (await (
        await instance!.app.request(`/api/works/${longRes.workId}`, {
          headers: { Cookie: adminCookie },
        })
      ).json()) as { work: { coverUrl: string | null } };
      expect(detailAfterAuto.work.coverUrl).toContain(`/api/works/${longRes.workId}/cover`);

      // 6. 读取原图、缩略图/预览 WebP、304 条件复用与原图下载
      const coverGet = await instance!.app.request(detailAfterAuto.work.coverUrl!, {
        headers: { Cookie: adminCookie },
      });
      expect(coverGet.status).toBe(200);
      expect(coverGet.headers.get('content-type')).toBe('image/png');
      expect(Number(coverGet.headers.get('content-length'))).toBeGreaterThan(0);
      expect(coverGet.headers.get('last-modified')).toBeTruthy();

      const thumbGet = await instance!.app.request(`${detailAfterAuto.work.coverUrl!}&size=thumb`, {
        headers: { Cookie: adminCookie },
      });
      expect(thumbGet.status).toBe(200);
      expect(thumbGet.headers.get('content-type')).toBe('image/webp');
      const thumbEtag = thumbGet.headers.get('etag');
      expect(thumbEtag).toBeTruthy();

      const thumb304 = await instance!.app.request(`${detailAfterAuto.work.coverUrl!}&size=thumb`, {
        headers: { Cookie: adminCookie, 'If-None-Match': thumbEtag! },
      });
      expect(thumb304.status).toBe(304);

      const previewGet = await instance!.app.request(`${detailAfterAuto.work.coverUrl!}&size=preview`, {
        headers: { Cookie: adminCookie },
      });
      expect(previewGet.status).toBe(200);
      expect(previewGet.headers.get('content-type')).toBe('image/webp');

      const coverDl = await instance!.app.request(`${detailAfterAuto.work.coverUrl!}&download=1`, {
        headers: { Cookie: adminCookie },
      });
      expect(coverDl.status).toBe(200);
      expect(coverDl.headers.get('content-type')).toBe('image/png');
      expect(coverDl.headers.get('content-disposition')).toContain('attachment');

      // 7. 删除作品时同步清理磁盘原图及所有 WebP 派生缩略图文件
      const coverFileBefore = instance!.dbCtx.sqlite
        .prepare('SELECT cover_image_file FROM works WHERE id = ?')
        .pluck()
        .get(longRes.workId) as string;
      const coverStem = coverFileBefore.replace(/\.(png|jpe?g|webp)$/i, '');
      expect(fs.existsSync(path.join(instance!.config.coversDir, coverFileBefore))).toBe(true);
      expect(fs.existsSync(path.join(instance!.config.coversDir, `${coverStem}.thumb.webp`))).toBe(true);
      expect(fs.existsSync(path.join(instance!.config.coversDir, `${coverStem}.preview.webp`))).toBe(true);

      const delResp = await instance!.app.request(`/api/works/${longRes.workId}`, {
        method: 'DELETE',
        headers: { Cookie: adminCookie },
      });
      expect(delResp.status).toBe(200);
      expect(fs.existsSync(path.join(instance!.config.coversDir, coverFileBefore))).toBe(false);
      expect(fs.existsSync(path.join(instance!.config.coversDir, `${coverStem}.thumb.webp`))).toBe(false);
      expect(fs.existsSync(path.join(instance!.config.coversDir, `${coverStem}.preview.webp`))).toBe(false);
    } finally {
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
    }
  });

  it('内置 21 套公共写作技能完整可见，快捷指令与所选技能协同注入小豹系统提示词', async () => {
    const adminCookie = await loginAs('admin', TEST_ADMIN_PWD);
    const relay = await startMockRelayServer();

    try {
      // 1. 拉取技能库，确认 21 套内置公共技能均已生效且含核心融合技能
      const skillsResp = await instance!.app.request('/api/skills', {
        headers: { Cookie: adminCookie },
      });
      expect(skillsResp.status).toBe(200);
      const skillsJson = (await skillsResp.json()) as {
        skills: Array<{ id: string; scope: string; name: string; category: string }>;
      };
      const publicSkills = skillsJson.skills.filter((s) => s.scope === 'public');
      expect(publicSkills.length).toBe(21);
      const humanizeSkill = publicSkills.find((s) => s.name === '巨豹去 AI 味 · 叙事与网文双层精修');
      expect(humanizeSkill).toBeTruthy();

      // 2. 配置模拟模型并新建作品与对话
      const providerResp = await instance!.app.request('/api/admin/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: '本地模拟网关',
          protocol: 'openai_compatible',
          baseUrl: relay.baseUrl,
          apiKey: 'sk-test-key',
          enabled: true,
        }),
      });
      const providerJson = (await providerResp.json()) as { provider: { id: string } };
      await instance!.app.request('/api/admin/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          providerId: providerJson.provider.id,
          modelId: 'mock-writer-v1',
          displayName: '测试写作模型',
          contextLimit: 32000,
          maxOutputTokens: 2048,
          isDefaultChat: true,
          enabled: true,
        }),
      });

      const workResp = await instance!.app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ title: '技能实测录', workType: 'long', pov: 'third_person', audience: 'all' }),
      });
      const workJson = (await workResp.json()) as { workId: string };

      const sessResp = await instance!.app.request(`/api/chat/works/${workJson.workId}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ mode: 'novel_assistant', skillId: humanizeSkill!.id }),
      });
      const sessJson = (await sessResp.json()) as { session: { id: string } };

      // 3. 携带非空短文案 + quickAction='review' 发送，确认技能提示词与快捷审稿指南同时注入 system
      const chatResp = await instance!.app.request(`/api/chat/sessions/${sessJson.session.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          prompt: '请对照总纲与人物卡帮我审一下这一段',
          quickAction: 'review',
          skillId: humanizeSkill!.id,
        }),
      });
      expect(chatResp.status).toBe(200);
      await chatResp.text();

      const lastReq = relay.receivedBodies.at(-1) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const systemMsg = lastReq?.messages?.find((m) => m.role === 'system')?.content || '';
      expect(systemMsg).toContain('巨豹去 AI 味');
      expect(systemMsg).toContain('快捷指令·主编审稿与防吃书');
    } finally {
      await relay.close();
    }
  });

  it('小豹支持正文写作要求与写作风格双技能叠加注入、独立持久化、同 ID 去重及删技能置空', async () => {
    const adminCookie = await loginAs('admin', TEST_ADMIN_PWD);
    const relay = await startMockRelayServer();

    try {
      const skillsResp = await instance!.app.request('/api/skills', {
        headers: { Cookie: adminCookie },
      });
      const skillsJson = (await skillsResp.json()) as {
        skills: Array<{ id: string; scope: string; name: string; category: string }>;
      };
      const writingSkill = skillsJson.skills.find((s) => s.name === '灵墨生花 · 沉浸网文');
      const styleSkillA = skillsJson.skills.find((s) => s.name === '古典雅韵 · 古风权谋与宅斗');
      const styleSkillB = skillsJson.skills.find((s) => s.name === '巨豹去 AI 味 · 叙事与网文双层精修');
      expect(writingSkill).toBeTruthy();
      expect(styleSkillA).toBeTruthy();
      expect(styleSkillB).toBeTruthy();

      // 创建一个个人风格技能，用于验证删除后 styleSkillId 自动置空
      const personalStyleResp = await instance!.app.request('/api/skills', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          scope: 'personal',
          name: '专属情绪增强测试',
          category: '特色文风',
          description: '仅测试删除置空',
          systemPrompt: '【专属风格测试指令：每章强化一次反转情绪钩子】',
        }),
      });
      expect(personalStyleResp.status).toBe(201);
      const personalStyle = (
        (await personalStyleResp.json()) as { skill: { id: string } }
      ).skill;

      const providerResp = await instance!.app.request('/api/admin/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: '双技能测试网关',
          protocol: 'openai_compatible',
          baseUrl: relay.baseUrl,
          apiKey: 'sk-dual-skill',
          enabled: true,
        }),
      });
      const providerJson = (await providerResp.json()) as { provider: { id: string } };
      await instance!.app.request('/api/admin/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          providerId: providerJson.provider.id,
          modelId: 'mock-dual-skill-v1',
          displayName: '双技能测试模型',
          contextLimit: 32000,
          maxOutputTokens: 2048,
          isDefaultChat: true,
          enabled: true,
        }),
      });

      const workResp = await instance!.app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ title: '双技能合璧测试书', workType: 'long', pov: 'third_person', audience: 'all' }),
      });
      const workJson = (await workResp.json()) as { workId: string };

      // 1. 新建会话同时带上正文写作要求 + 写作风格
      const sessResp = await instance!.app.request(`/api/chat/works/${workJson.workId}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          mode: 'novel_assistant',
          skillId: writingSkill!.id,
          styleSkillId: styleSkillA!.id,
        }),
      });
      expect(sessResp.status).toBe(201);
      const sessJson = (await sessResp.json()) as {
        session: { id: string; skillId: string | null; styleSkillId: string | null };
      };
      expect(sessJson.session.skillId).toBe(writingSkill!.id);
      expect(sessJson.session.styleSkillId).toBe(styleSkillA!.id);

      // 2. 发送对话，不重复传技能字段时应自动沿用会话双技能并叠加注入 system
      const sendDualResp = await instance!.app.request(
        `/api/chat/sessions/${sessJson.session.id}/send`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ prompt: '请写一段深宅夜谈的开场' }),
        },
      );
      expect(sendDualResp.status).toBe(200);
      await sendDualResp.text();
      const dualSystem =
        (relay.receivedBodies.at(-1) as { messages?: Array<{ role: string; content: string }> })
          ?.messages?.find((m) => m.role === 'system')?.content || '';
      expect(dualSystem).toContain('【组合写作技能');
      expect(dualSystem).toContain(`【一、正文写作要求：${writingSkill!.name}】`);
      expect(dualSystem).toContain(`【二、叠加写作风格：${styleSkillA!.name}】`);
      expect(dualSystem).toContain('古风');

      // 3. PATCH 仅更新 styleSkillId 时不覆盖已有 skillId，且无效 ID 不会报错而是自动清为 null
      const patchResp = await instance!.app.request(`/api/chat/sessions/${sessJson.session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ styleSkillId: styleSkillB!.id }),
      });
      expect(patchResp.status).toBe(200);
      const patched = (
        (await patchResp.json()) as {
          session: { skillId: string | null; styleSkillId: string | null };
        }
      ).session;
      expect(patched.skillId).toBe(writingSkill!.id);
      expect(patched.styleSkillId).toBe(styleSkillB!.id);

      // 4. 仅选写作风格（清空正文写作要求）时单技能精简注入
      const sendStyleOnly = await instance!.app.request(
        `/api/chat/sessions/${sessJson.session.id}/send`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            prompt: '请润色这一段对话',
            skillId: null,
            styleSkillId: personalStyle.id,
          }),
        },
      );
      expect(sendStyleOnly.status).toBe(200);
      await sendStyleOnly.text();
      const styleOnlySystem =
        (relay.receivedBodies.at(-1) as { messages?: Array<{ role: string; content: string }> })
          ?.messages?.find((m) => m.role === 'system')?.content || '';
      expect(styleOnlySystem).not.toContain('【组合写作技能');
      expect(styleOnlySystem).toContain('专属风格测试指令');

      // 5. 同 ID 同时传给两个槽位自动去重，不会重复拼接两遍
      const sendDup = await instance!.app.request(
        `/api/chat/sessions/${sessJson.session.id}/send`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            prompt: '继续写下一段',
            skillId: personalStyle.id,
            styleSkillId: personalStyle.id,
          }),
        },
      );
      expect(sendDup.status).toBe(200);
      await sendDup.text();
      const dupSystem =
        (relay.receivedBodies.at(-1) as { messages?: Array<{ role: string; content: string }> })
          ?.messages?.find((m) => m.role === 'system')?.content || '';
      expect(dupSystem.split('专属风格测试指令').length - 1).toBe(1);

      // 6. 绑定回 personalStyle 到 styleSkillId 后删除该技能，验证会话 styleSkillId 自动置空
      await instance!.app.request(`/api/chat/sessions/${sessJson.session.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ skillId: writingSkill!.id, styleSkillId: personalStyle.id }),
      });
      const delResp = await instance!.app.request(`/api/skills/${personalStyle.id}`, {
        method: 'DELETE',
        headers: { Cookie: adminCookie },
      });
      expect(delResp.status).toBe(200);

      const listSessResp = await instance!.app.request(`/api/chat/works/${workJson.workId}/sessions`, {
        headers: { Cookie: adminCookie },
      });
      const listSess = (
        (await listSessResp.json()) as {
          sessions: Array<{ id: string; skillId: string | null; styleSkillId: string | null }>;
        }
      ).sessions;
      const targetSess = listSess.find((s) => s.id === sessJson.session.id);
      expect(targetSess?.skillId).toBe(writingSkill!.id);
      expect(targetSess?.styleSkillId).toBeNull();
    } finally {
      await relay.close();
    }
  });

  it('小豹对话附件支持 Excel 表格与 WPS 文档上传解析，且作品导入支持 WPS 文档', async () => {
    const loginResp = await instance!.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
    });
    const adminCookie = extractSessionCookie(loginResp);

    const workResp = await instance!.app.request('/api/works', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ title: '多格式附件测试', workType: 'long', pov: 'third_person', audience: 'all' }),
    });
    const { workId } = (await workResp.json()) as { workId: string };

    // 1. 上传 .xlsx 人物设定表到小豹聊天附件
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        ['人物', '身份'],
        ['周瘸子', '寿材铺掌柜'],
      ]),
      '人物表',
    );
    const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const fdXlsx = new FormData();
    fdXlsx.append('file', new File([new Uint8Array(xlsxBuf)], '人物关系表.xlsx'));

    const xlsxResp = await instance!.app.request(`/api/chat/works/${workId}/attachments`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: fdXlsx,
    });
    expect(xlsxResp.status).toBe(201);
    const xlsxJson = (await xlsxResp.json()) as {
      attachment: { id: string; fileName: string; wordCount: number };
    };
    expect(xlsxJson.attachment.fileName).toBe('人物关系表.xlsx');
    expect(xlsxJson.attachment.wordCount).toBeGreaterThan(0);

    const rawDb = new Database(path.join(tmpDir, 'test.sqlite'), { readonly: true });
    try {
      const storedXlsx = rawDb
        .prepare('SELECT content_text FROM chat_attachments WHERE id = ?')
        .get(xlsxJson.attachment.id) as { content_text: string };
      expect(storedXlsx.content_text).toContain('| 周瘸子 | 寿材铺掌柜 |');
    } finally {
      rawDb.close();
    }

    // 2. 上传 .wps 文档到小豹聊天附件与作品导入预览
    const wpsDoc = new Document({
      sections: [{ children: [new Paragraph('第一章 渡口惊变'), new Paragraph('暴雨倾盆而下，码头灯笼忽明忽暗。')] }],
    });
    const wpsBuf = await Packer.toBuffer(wpsDoc);
    const fdWps = new FormData();
    fdWps.append('file', new File([new Uint8Array(wpsBuf)], '外传大纲.wps'));

    const wpsAttachResp = await instance!.app.request(`/api/chat/works/${workId}/attachments`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: fdWps,
    });
    expect(wpsAttachResp.status).toBe(201);

    const fdImport = new FormData();
    fdImport.append('file', new File([new Uint8Array(wpsBuf)], '渡口风云.wps'));
    const importResp = await instance!.app.request('/api/works/import/preview', {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: fdImport,
    });
    expect(importResp.status).toBe(200);
    const importJson = (await importResp.json()) as {
      preview: { detectedEncoding: string; totalChapters: number; volumes: Array<{ chapters: Array<{ title: string }> }> };
    };
    expect(importJson.preview.detectedEncoding).toBe('WPS');
    expect(importJson.preview.totalChapters).toBe(1);
    expect(importJson.preview.volumes[0]?.chapters[0]?.title).toBe('第一章 渡口惊变');

    // 3. 不支持的二进制后缀返回 400
    const fdBad = new FormData();
    fdBad.append('file', new File([new Uint8Array([0x4d, 0x5a])], 'bad.exe'));
    const badResp = await instance!.app.request(`/api/chat/works/${workId}/attachments`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
      body: fdBad,
    });
    expect(badResp.status).toBe(400);
  });

  it('记忆接口：改章纲推高 version 后仍支持一键整理全部与重试失败任务（同步刷新最新 content_version）', async () => {
    const loginResp = await instance!.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
    });
    const adminCookie = extractSessionCookie(loginResp);

    const workResp = await instance!.app.request('/api/works', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ title: '记忆版本守卫测试', workType: 'long', pov: 'third_person', audience: 'all' }),
    });
    const { workId, defaultChapterId } = (await workResp.json()) as {
      workId: string;
      defaultChapterId: string;
    };

    // 1. 写入超 50 字正文（version=2, content_version=2）
    const saveBody = await instance!.app.request(`/api/works/${workId}/chapters/${defaultChapterId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        contentText: '雨夜里灯笼微晃，陈砚把青铜令牌塞进怀中，和周瘸子推开后门顺着小巷直奔南城渡口，准备趁天亮前找船离开落霞镇。',
        expectedVersion: 1,
      }),
    });
    expect(saveBody.status).toBe(200);

    // 2. 单独改章纲（version=3, content_version 仍为 2）
    const saveOutline = await instance!.app.request(`/api/works/${workId}/chapters/${defaultChapterId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        outlineText: '第一章细纲：雨夜封棺逃亡',
        expectedVersion: 2,
      }),
    });
    expect(saveOutline.status).toBe(200);

    // 3. 清空待处理队列并模拟一条旧版本号(target_version=1)的失败任务，调用 extract-all 必须清错并按最新 content_version=2 成功入队
    const rawDb = new Database(path.join(tmpDir, 'test.sqlite'));
    try {
      rawDb.prepare('DELETE FROM memory_jobs WHERE work_id = ?').run(workId);
      rawDb
        .prepare(
          `INSERT INTO memory_jobs(id, work_id, chapter_id, target_version, status, last_error, created_at, updated_at)
           VALUES('stale-fail', ?, ?, 1, 'failed', '旧格式错误', datetime('now'), datetime('now'))`,
        )
        .run(workId, defaultChapterId);
    } finally {
      rawDb.close();
    }

    const extractAllResp = await instance!.app.request(`/api/memory/${workId}/extract-all`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(extractAllResp.status).toBe(200);
    const extractAllJson = (await extractAllResp.json()) as {
      enqueuedCount: number;
      queue: { pending: number; failed: number };
    };
    expect(extractAllJson.enqueuedCount).toBe(1);
    expect(extractAllJson.queue.failed).toBe(0);
    expect(extractAllJson.queue.pending).toBe(1);

    // 4. 同样验证 retry-failed 会把过期的 target_version=1 更新为当前 content_version=2 重新入队
    const rawDb2 = new Database(path.join(tmpDir, 'test.sqlite'));
    try {
      rawDb2.prepare('DELETE FROM memory_jobs WHERE work_id = ?').run(workId);
      rawDb2
        .prepare(
          `INSERT INTO memory_jobs(id, work_id, chapter_id, target_version, status, last_error, created_at, updated_at)
           VALUES('stale-fail-2', ?, ?, 1, 'failed', '旧错误', datetime('now'), datetime('now'))`,
        )
        .run(workId, defaultChapterId);
    } finally {
      rawDb2.close();
    }

    const retryResp = await instance!.app.request(`/api/memory/${workId}/queue/retry-failed`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    expect(retryResp.status).toBe(200);
    const retryJson = (await retryResp.json()) as { queue: { pending: number; failed: number } };
    expect(retryJson.queue.failed).toBe(0);
    expect(retryJson.queue.pending).toBe(1);

    const rawDb3 = new Database(path.join(tmpDir, 'test.sqlite'), { readonly: true });
    try {
      const pendingJob = rawDb3
        .prepare(`SELECT target_version FROM memory_jobs WHERE work_id = ? AND status = 'pending'`)
        .get(workId) as { target_version: number } | undefined;
      expect(pendingJob?.target_version).toBe(2);
    } finally {
      rawDb3.close();
    }
  });

  it('小豹流式自动重连：网络 502 自动重试成功、流中断无缝断点续连、401 认证错不无效重试', async () => {
    let scenario: 'flaky_502' | 'mid_drop' | 'auth_401' = 'flaky_502';
    let calls = 0;
    const seenPayloads: Array<{ messages?: Array<{ role: string; content: string }> }> = [];

    const relayServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(ch));
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw) {
        try {
          seenPayloads.push(JSON.parse(raw) as { messages?: Array<{ role: string; content: string }> });
        } catch {
          // ignore
        }
      }
      calls += 1;

      if (scenario === 'flaky_502') {
        if (calls <= 3) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'bad gateway' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(
          `data: ${JSON.stringify({ id: 'r1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: '重连后成功返回的正文。' }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ id: 'r1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (scenario === 'mid_drop') {
        if (calls === 1) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          res.flushHeaders();
          res.write(
            `data: ${JSON.stringify({ id: 'm1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: '灯塔骤然熄灭，' }, finish_reason: null }] })}\n\n`,
          );
          // 待首帧送达客户端后再模拟中途断流（无 finish、无 [DONE] 直接断开连接）
          setTimeout(() => res.destroy(), 35);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(
          `data: ${JSON.stringify({ id: 'm2', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: '海面卷起黑潮。' }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ id: 'm2', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
    });

    await new Promise<void>((resolve) => relayServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (relayServer.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    try {
      const loginResp = await instance!.app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
      });
      const adminCookie = extractSessionCookie(loginResp);

      const provResp = await instance!.app.request('/api/admin/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: '波动模拟网关',
          protocol: 'openai_compatible',
          baseUrl,
          apiKey: 'sk-flaky',
          enabled: true,
        }),
      });
      const { provider } = (await provResp.json()) as { provider: { id: string } };
      await instance!.app.request('/api/admin/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          providerId: provider.id,
          modelId: 'mock-flaky',
          displayName: '波动模型',
          isDefaultChat: true,
          enabled: true,
        }),
      });

      const workResp = await instance!.app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ title: '重连测试录' }),
      });
      const { workId } = (await workResp.json()) as { workId: string };
      const sessResp = await instance!.app.request(`/api/chat/works/${workId}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ mode: 'novel_assistant' }),
      });
      const { session } = (await sessResp.json()) as { session: { id: string } };

      // 1. 连续 3 次 502 后第 4 次自动恢复成功
      scenario = 'flaky_502';
      calls = 0;
      const r1 = await instance!.app.request(`/api/chat/sessions/${session.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ prompt: '开始写开篇' }),
      });
      expect(r1.status).toBe(200);
      const sse1 = await r1.text();
      expect(calls).toBe(4);
      expect(sse1).toContain('"type":"retry","attempt":1,"maxRetries":5');
      expect(sse1).toContain('"type":"retry","attempt":3,"maxRetries":5');
      expect(sse1).toContain('重连后成功返回的正文。');
      expect(sse1).toContain('"hadError":false');

      // 2. 流式输出半截断流后自动断点续连并拼接落库
      scenario = 'mid_drop';
      calls = 0;
      seenPayloads.length = 0;
      const r2 = await instance!.app.request(`/api/chat/sessions/${session.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ prompt: '继续写灯塔场景' }),
      });
      expect(r2.status).toBe(200);
      const sse2 = await r2.text();
      expect(calls).toBe(2);
      expect(sse2).toContain('"type":"retry","attempt":1,"maxRetries":5');
      expect(sse2).toContain('"resuming":true');
      expect(sse2).toContain('"hadError":false');
      // 确认第 2 次请求带上了前半段文本以无缝续写
      const secondReqMsgs = seenPayloads[1]?.messages ?? [];
      expect(secondReqMsgs.some((m) => m.role === 'assistant' && m.content.includes('灯塔骤然熄灭，'))).toBe(true);

      const msgsAfterDrop = (await (
        await instance!.app.request(`/api/chat/sessions/${session.id}/messages`, {
          headers: { Cookie: adminCookie },
        })
      ).json()) as { messages: Array<{ role: string; contentText: string }> };
      expect(msgsAfterDrop.messages.at(-1)?.contentText).toBe('灯塔骤然熄灭，海面卷起黑潮。');

      // 3. 401 认证失败属于不可重试错误，只发 1 次绝不空等 5 次重连
      scenario = 'auth_401';
      calls = 0;
      const r3 = await instance!.app.request(`/api/chat/sessions/${session.id}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ prompt: '测试认证错误' }),
      });
      const sse3 = await r3.text();
      expect(calls).toBe(1);
      expect(sse3).not.toContain('"type":"retry"');
      expect(sse3).toContain('"hadError":true');
    } finally {
      await new Promise<void>((resolve) => relayServer.close(() => resolve()));
    }
  });

  it('多卷新增章归属指定分卷，且删除章与删卷均能级联清理并同步重算字数', async () => {
    const adminCookie = await loginAs('admin', TEST_ADMIN_PWD);

    const createWorkRes = await instance!.app.request('/api/works', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ title: '多卷纲章测试', workType: 'long' }),
    });
    expect(createWorkRes.status).toBe(201);
    const { workId } = (await createWorkRes.json()) as { workId: string };

    const detail0 = (await (
      await instance!.app.request(`/api/works/${workId}`, {
        headers: { Cookie: adminCookie },
      })
    ).json()) as {
      work: {
        totalWords: number;
        volumes: Array<{ id: string; title: string; wordCount: number; chapterCount: number }>;
        chapters: Array<{ id: string; volumeId: string; title: string; wordCount: number }>;
      };
    };
    const vol1Id = detail0.work.volumes[0]!.id;
    const ch1Id = detail0.work.chapters[0]!.id;

    // 1. 新建第2卷，并向第2卷新增两章（包含字数与章纲）
    const vol2Res = await instance!.app.request(`/api/works/${workId}/volumes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ title: '第2卷', outlineText: '第二卷核心冲突' }),
    });
    expect(vol2Res.status).toBe(201);
    const { volume: vol2 } = (await vol2Res.json()) as { volume: { id: string; title: string } };
    expect(vol2.title).toBe('第2卷');

    const vol2Ch1Res = await instance!.app.request(`/api/works/${workId}/chapters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        volumeId: vol2.id,
        title: '第2章',
        outlineText: '第二卷开篇章纲',
        contentText: '雨夜破晓，第二卷正式拉开序幕。',
      }),
    });
    expect(vol2Ch1Res.status).toBe(201);
    const { chapter: vol2Ch1 } = (await vol2Ch1Res.json()) as {
      chapter: { id: string; volumeId: string; wordCount: number };
    };
    expect(vol2Ch1.volumeId).toBe(vol2.id);
    expect(vol2Ch1.wordCount).toBeGreaterThan(0);

    const vol2Ch2Res = await instance!.app.request(`/api/works/${workId}/chapters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        volumeId: vol2.id,
        title: '第3章',
        contentText: '次日清晨，渡口来信。',
      }),
    });
    expect(vol2Ch2Res.status).toBe(201);
    const { chapter: vol2Ch2 } = (await vol2Ch2Res.json()) as {
      chapter: { id: string; volumeId: string; wordCount: number };
    };
    expect(vol2Ch2.volumeId).toBe(vol2.id);

    // 2. 删除第2卷中的一章，验证仅该章被删除且字数正确回落
    const delChRes = await instance!.app.request(`/api/works/${workId}/chapters/${vol2Ch1.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(delChRes.status).toBe(200);

    const detailAfterChDel = (await (
      await instance!.app.request(`/api/works/${workId}`, {
        headers: { Cookie: adminCookie },
      })
    ).json()) as typeof detail0;
    expect(detailAfterChDel.work.chapters.map((c) => c.id)).toEqual([ch1Id, vol2Ch2.id]);
    const vol2AfterChDel = detailAfterChDel.work.volumes.find((v) => v.id === vol2.id);
    expect(vol2AfterChDel?.chapterCount).toBe(1);
    expect(vol2AfterChDel?.wordCount).toBe(vol2Ch2.wordCount);
    expect(detailAfterChDel.work.totalWords).toBe(vol2Ch2.wordCount);

    // 3. 删除整个第2卷，验证卷及卷内剩余章节级联清除，第1卷完好保留
    const delVolRes = await instance!.app.request(`/api/works/${workId}/volumes/${vol2.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(delVolRes.status).toBe(200);

    const detailAfterVolDel = (await (
      await instance!.app.request(`/api/works/${workId}`, {
        headers: { Cookie: adminCookie },
      })
    ).json()) as typeof detail0;
    expect(detailAfterVolDel.work.volumes.map((v) => v.id)).toEqual([vol1Id]);
    expect(detailAfterVolDel.work.chapters.map((c) => c.id)).toEqual([ch1Id]);
    expect(detailAfterVolDel.work.totalWords).toBe(0);
  });

  it('人物卡与世界观智能提取（结合大纲匹配已有卡片）及批量原子入库', async () => {
    const seenPrompts: string[] = [];
    const seenStreams: boolean[] = [];
    const relayServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk.toString('utf8');
      });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}') as {
          stream?: boolean;
          messages?: Array<{ role: string; content: string }>;
        };
        seenStreams.push(Boolean(parsed.stream));
        seenPrompts.push((parsed.messages ?? []).map((m) => m.content).join('\n'));

        const aiJson = JSON.stringify({
          characters: [
            {
              name: '林道',
              aliases: ['道哥'],
              roleType: '主角',
              profileText: '结合总纲补充：身负灭门悬案，入京查案。',
              currentStateText: '已潜入天机阁外院',
            },
            {
              name: '姬云裳',
              aliases: ['云裳郡主'],
              roleType: '女主',
              profileText: '镇北王府遗孤，外冷内热，手握兵符线索。',
              currentStateText: '在京城隐姓埋名开书肆',
            },
          ],
          worldSettings: [
            {
              category: '势力组织',
              title: '天机阁',
              contentText: '直属皇室的情报与机关密署，掌管九州暗桩。',
            },
          ],
        });

        const fullContent = `<think>整理中</think>\n\`\`\`json\n${aiJson}\n\`\`\``;
        if (parsed.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          const created = Math.floor(Date.now() / 1000);
          const half = Math.floor(fullContent.length / 2);
          for (const piece of [fullContent.slice(0, half), fullContent.slice(half)]) {
            res.write(
              `data: ${JSON.stringify({
                id: 'chatcmpl-extract-1',
                object: 'chat.completion.chunk',
                created,
                model: 'mock-extract-model',
                choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
              })}\n\n`,
            );
          }
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-extract-1',
              object: 'chat.completion.chunk',
              created,
              model: 'mock-extract-model',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-extract-1',
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: 'mock-extract-model',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: fullContent,
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 120, total_tokens: 220 },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => relayServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (relayServer.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    try {
      const adminCookie = await loginAs('admin', TEST_ADMIN_PWD);
      const provResp = await instance!.app.request('/api/admin/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: '设定提取模拟通道',
          protocol: 'openai_compatible',
          baseUrl,
          apiKey: 'sk-extract',
          enabled: true,
        }),
      });
      const { provider } = (await provResp.json()) as { provider: { id: string } };
      await instance!.app.request('/api/admin/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          providerId: provider.id,
          modelId: 'mock-extract-model',
          displayName: '设定提取测试模型',
          isDefaultChat: true,
          enabled: true,
        }),
      });

      const workResp = await instance!.app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ title: '京城暗桩录', workType: 'long' }),
      });
      const { workId } = (await workResp.json()) as { workId: string };

      // 1. 无大纲时从大纲提取应直接返回 400 友好提示
      const emptyOutlineRes = await instance!.app.request(`/api/works/${workId}/settings/extract`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ source: 'outline', scope: 'both' }),
      });
      expect(emptyOutlineRes.status).toBe(400);

      // 2. 补充本书总纲与一张已有人物卡（带自动记忆后缀）
      await instance!.app.request(`/api/works/${workId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          outlineText: '林道查明当年灭门真相，与姬云裳在天机阁联手破局。',
        }),
      });
      const existingCharResp = await instance!.app.request(`/api/works/${workId}/characters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: '林道',
          aliases: ['阿道'],
          roleType: '主角',
          profileText: '寒门出身，精于机关术。',
          currentStateText: '初到京城\n【近期剧情动态】\n第1章：夜探书肆',
        }),
      });
      const { character: existingChar } = (await existingCharResp.json()) as {
        character: { id: string };
      };

      // 3. 从小豹回复中提取：应把大纲传给模型，并自动匹配已有林道卡片
      const extractRes = await instance!.app.request(`/api/works/${workId}/settings/extract`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          source: 'chat_reply',
          scope: 'both',
          sourceText: '建议主角林道与女主姬云裳围绕天机阁展开权谋线。',
        }),
      });
      expect(extractRes.status).toBe(200);
      const extracted = (await extractRes.json()) as {
        characters: Array<{ name: string; matchedExistingId: string | null; matchedExistingName: string | null }>;
        worldSettings: Array<{ title: string; matchedExistingId: string | null }>;
      };
      expect(seenStreams[0]).toBe(true);
      expect(seenPrompts[0]).toContain('林道查明当年灭门真相');
      expect(seenPrompts[0]).toContain('建议主角林道与女主姬云裳围绕天机阁展开权谋线');
      expect(extracted.characters).toHaveLength(2);
      expect(extracted.characters[0]).toMatchObject({
        name: '林道',
        matchedExistingId: existingChar.id,
        matchedExistingName: '林道',
      });
      expect(extracted.characters[1]).toMatchObject({
        name: '姬云裳',
        matchedExistingId: null,
      });
      expect(extracted.worldSettings).toHaveLength(1);

      // 4. 确认后批量原子入库（林道补充合并、姬云裳新建、天机阁新建）
      const applyRes = await instance!.app.request(`/api/works/${workId}/settings/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          characters: [
            {
              mode: 'append',
              existingId: existingChar.id,
              name: '林道',
              aliases: ['道哥'],
              roleType: '主角',
              profileText: '结合总纲补充：身负灭门悬案，入京查案。',
              currentStateText: '已潜入天机阁外院',
            },
            {
              mode: 'create',
              name: '姬云裳',
              aliases: ['云裳郡主'],
              roleType: '女主',
              profileText: '镇北王府遗孤，外冷内热，手握兵符线索。',
              currentStateText: '在京城隐姓埋名开书肆',
            },
          ],
          worldSettings: [
            {
              mode: 'create',
              category: '势力组织',
              title: '天机阁',
              contentText: '直属皇室的情报与机关密署，掌管九州暗桩。',
            },
          ],
        }),
      });
      expect(applyRes.status).toBe(200);
      const applied = (await applyRes.json()) as {
        createdCharacters: number;
        updatedCharacters: number;
        createdWorldSettings: number;
        updatedWorldSettings: number;
      };
      expect(applied).toEqual({
        createdCharacters: 1,
        updatedCharacters: 1,
        createdWorldSettings: 1,
        updatedWorldSettings: 0,
      });

      const finalWork = (await (
        await instance!.app.request(`/api/works/${workId}`, {
          headers: { Cookie: adminCookie },
        })
      ).json()) as {
        work: {
          characters: Array<{
            id: string;
            name: string;
            aliases: string[];
            profileText: string;
            currentStateText: string;
          }>;
          worldSettings: Array<{ category: string; title: string; contentText: string }>;
        };
      };
      const updatedLin = finalWork.work.characters.find((c) => c.id === existingChar.id)!;
      expect(updatedLin.aliases).toEqual(['阿道', '道哥']);
      expect(updatedLin.profileText).toContain('寒门出身，精于机关术。');
      expect(updatedLin.profileText).toContain('身负灭门悬案');
      expect(updatedLin.currentStateText).toContain('初到京城');
      expect(updatedLin.currentStateText).toContain('已潜入天机阁外院');
      expect(updatedLin.currentStateText).toContain('【近期剧情动态】');
      expect(finalWork.work.characters.some((c) => c.name === '姬云裳')).toBe(true);
      expect(finalWork.work.worldSettings).toHaveLength(1);
      expect(finalWork.work.worldSettings[0]?.title).toBe('天机阁');
    } finally {
      await new Promise<void>((resolve) => relayServer.close(() => resolve()));
    }
  });

  it('Zod 4 局部更新守卫：人物、世界观设定与后台模型 PATCH 仅改提交字段，不重置未提交字段，同时允许显式传空数组/空串/false/0', async () => {
    const adminCookie = await loginAs('admin', TEST_ADMIN_PWD);

    // 1. 创建作品、人物和世界观设定
    const workRes = await instance!.app.request('/api/works', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        title: '局部更新守卫测试书',
        workType: 'long',
        pov: 'third_person',
        audience: 'all',
      }),
    });
    expect(workRes.status).toBe(201);
    const { workId } = (await workRes.json()) as { workId: string };

    const charCreateRes = await instance!.app.request(`/api/works/${workId}/characters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: '萧无咎',
        aliases: ['无咎公子'],
        roleType: '反派',
        profileText: '初版小传',
        currentStateText: '失踪',
      }),
    });
    expect(charCreateRes.status).toBe(201);
    const createdChar = (
      (await charCreateRes.json()) as {
        character: { id: string; updatedAt: string };
      }
    ).character;

    // 仅改小传，重读作品后所有未提交字段（aliases / roleType / currentStateText / name）必须原样保留
    const charPatch1 = await instance!.app.request(
      `/api/works/${workId}/characters/${createdChar.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          profileText: '修订后小传',
          expectedUpdatedAt: createdChar.updatedAt,
        }),
      },
    );
    expect(charPatch1.status).toBe(200);
    const readWork = async () =>
      (
        (await (
          await instance!.app.request(`/api/works/${workId}`, {
            headers: { Cookie: adminCookie },
          })
        ).json()) as {
          work: {
            characters: Array<{
              id: string;
              name: string;
              aliases: string[];
              roleType: string;
              profileText: string;
              currentStateText: string;
              updatedAt: string;
            }>;
            worldSettings: Array<{
              id: string;
              category: string;
              title: string;
              contentText: string;
              updatedAt: string;
            }>;
          };
        }
      ).work;

    const afterCharPatch1 = (await readWork()).characters.find((c) => c.id === createdChar.id)!;
    expect(afterCharPatch1.name).toBe('萧无咎');
    expect(afterCharPatch1.aliases).toEqual(['无咎公子']);
    expect(afterCharPatch1.roleType).toBe('反派');
    expect(afterCharPatch1.profileText).toBe('修订后小传');
    expect(afterCharPatch1.currentStateText).toBe('失踪');

    // 显式传空数组和空串时，必须按请求清空
    const charPatch2 = await instance!.app.request(
      `/api/works/${workId}/characters/${createdChar.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          aliases: [],
          currentStateText: '',
          expectedUpdatedAt: afterCharPatch1.updatedAt,
        }),
      },
    );
    expect(charPatch2.status).toBe(200);
    const afterCharPatch2 = (await readWork()).characters.find((c) => c.id === createdChar.id)!;
    expect(afterCharPatch2.aliases).toEqual([]);
    expect(afterCharPatch2.currentStateText).toBe('');
    expect(afterCharPatch2.roleType).toBe('反派');
    expect(afterCharPatch2.profileText).toBe('修订后小传');

    // 2. 世界观设定局部更新
    const settingCreateRes = await instance!.app.request(`/api/works/${workId}/world-settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        category: '地理',
        title: '苍梧海',
        contentText: '终年浓雾封锁的东海禁域',
      }),
    });
    expect(settingCreateRes.status).toBe(201);
    const createdSetting = (
      (await settingCreateRes.json()) as {
        worldSetting: { id: string; updatedAt: string };
      }
    ).worldSetting;

    const settingPatch1 = await instance!.app.request(
      `/api/works/${workId}/world-settings/${createdSetting.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          title: '苍梧秘海',
          expectedUpdatedAt: createdSetting.updatedAt,
        }),
      },
    );
    expect(settingPatch1.status).toBe(200);
    const afterSettingPatch1 = (await readWork()).worldSettings.find(
      (s) => s.id === createdSetting.id,
    )!;
    expect(afterSettingPatch1.category).toBe('地理');
    expect(afterSettingPatch1.title).toBe('苍梧秘海');
    expect(afterSettingPatch1.contentText).toBe('终年浓雾封锁的东海禁域');

    const settingPatch2 = await instance!.app.request(
      `/api/works/${workId}/world-settings/${createdSetting.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          contentText: '',
          expectedUpdatedAt: afterSettingPatch1.updatedAt,
        }),
      },
    );
    expect(settingPatch2.status).toBe(200);
    const afterSettingPatch2 = (await readWork()).worldSettings.find(
      (s) => s.id === createdSetting.id,
    )!;
    expect(afterSettingPatch2.category).toBe('地理');
    expect(afterSettingPatch2.title).toBe('苍梧秘海');
    expect(afterSettingPatch2.contentText).toBe('');

    // 3. 后台模型配置局部更新
    const providerRes = await instance!.app.request('/api/admin/providers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        name: '局部更新模型网关',
        protocol: 'openai_compatible',
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'sk-patch-guard',
        enabled: true,
      }),
    });
    expect(providerRes.status).toBe(201);
    const { provider } = (await providerRes.json()) as { provider: { id: string } };

    const modelCreateRes = await instance!.app.request('/api/admin/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        providerId: provider.id,
        modelId: 'guard-model-v1',
        displayName: '初始模型名',
        contextLimit: 65536,
        maxOutputTokens: 16384,
        supportsReasoning: true,
        reasoningFormat: 'think_tag',
        supportsTemperature: false,
        maxTemperature: 1.2,
        isDefaultChat: false,
        isDefaultMemory: false,
        enabled: false,
        sortOrder: 7,
      }),
    });
    expect(modelCreateRes.status).toBe(201);
    const { model: createdModel } = (await modelCreateRes.json()) as { model: { id: string } };

    // 仅改 displayName，停用状态、上下文、输出上限、推理、温度与排序必须全部保留
    const modelPatch1 = await instance!.app.request(`/api/admin/models/${createdModel.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ displayName: '改名后的模型' }),
    });
    expect(modelPatch1.status).toBe(200);
    const { model: afterModelPatch1 } = (await modelPatch1.json()) as {
      model: {
        displayName: string;
        contextLimit: number;
        maxOutputTokens: number;
        supportsReasoning: boolean;
        reasoningFormat: string;
        supportsTemperature: boolean;
        maxTemperature: number;
        isDefaultChat: boolean;
        isDefaultMemory: boolean;
        enabled: boolean;
        sortOrder: number;
      };
    };
    expect(afterModelPatch1.displayName).toBe('改名后的模型');
    expect(afterModelPatch1.contextLimit).toBe(65536);
    expect(afterModelPatch1.maxOutputTokens).toBe(16384);
    expect(afterModelPatch1.supportsReasoning).toBe(true);
    expect(afterModelPatch1.reasoningFormat).toBe('think_tag');
    expect(afterModelPatch1.supportsTemperature).toBe(false);
    expect(afterModelPatch1.maxTemperature).toBe(1.2);
    expect(afterModelPatch1.isDefaultChat).toBe(false);
    expect(afterModelPatch1.isDefaultMemory).toBe(false);
    expect(afterModelPatch1.enabled).toBe(false);
    expect(afterModelPatch1.sortOrder).toBe(7);

    // 显式传 false / 0 必须如实生效且不重置其他字段
    const modelPatch2 = await instance!.app.request(`/api/admin/models/${createdModel.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        supportsReasoning: false,
        maxTemperature: 0,
        sortOrder: 0,
      }),
    });
    expect(modelPatch2.status).toBe(200);
    const { model: afterModelPatch2 } = (await modelPatch2.json()) as {
      model: {
        supportsReasoning: boolean;
        supportsTemperature: boolean;
        maxTemperature: number;
        enabled: boolean;
        sortOrder: number;
        contextLimit: number;
      };
    };
    expect(afterModelPatch2.supportsReasoning).toBe(false);
    expect(afterModelPatch2.supportsTemperature).toBe(false);
    expect(afterModelPatch2.maxTemperature).toBe(0);
    expect(afterModelPatch2.sortOrder).toBe(0);
    expect(afterModelPatch2.enabled).toBe(false);
    expect(afterModelPatch2.contextLimit).toBe(65536);

    // 4. GET /api/works/:workId?includeInitialChapter=1 捎带的 initialChapter 与独立章节接口 DTO 完全一致
    const workWithInitRes = await instance!.app.request(
      `/api/works/${workId}?includeInitialChapter=1`,
      { headers: { Cookie: adminCookie } },
    );
    expect(workWithInitRes.status).toBe(200);
    const workWithInit = (await workWithInitRes.json()) as {
      work: { chapters: Array<{ id: string }> };
      initialChapter: Record<string, unknown> | null;
    };
    expect(workWithInit.initialChapter).toBeTruthy();
    const firstChapterId = workWithInit.work.chapters[0]!.id;
    const directChRes = await instance!.app.request(
      `/api/works/${workId}/chapters/${firstChapterId}`,
      { headers: { Cookie: adminCookie } },
    );
    expect(directChRes.status).toBe(200);
    const directCh = ((await directChRes.json()) as { chapter: Record<string, unknown> }).chapter;
    expect(workWithInit.initialChapter).toEqual(directCh);
  });
});
