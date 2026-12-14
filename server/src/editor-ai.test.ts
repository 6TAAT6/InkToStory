import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createApp, type AppInstance } from './app.js';
import {
  EDITOR_AI_LEASE_PREFIX,
  MAX_CONCURRENT_CHAT_STREAMS_GLOBAL,
  MAX_CONCURRENT_EDITOR_AI_STREAMS_PER_USER,
  RuntimeLeaseManager,
} from './lib/runtime-lease.js';

const TEST_ADMIN_PWD = 'Adm!n_Str0ng_2026#';

function extractSessionCookie(resp: Response): string {
  const setCookie = resp.headers.get('set-cookie') || '';
  const match = setCookie.match(/luobi_session=[^;]+/);
  return match ? match[0] : '';
}

async function startMockRelay(
  responseText: () => string,
  options?: {
    finishReason?: () => string;
    hang?: () => boolean;
  },
) {
  const requests: Array<Record<string, unknown>> = [];
  const openRes = new Set<http.ServerResponse>();
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (raw) {
      try {
        requests.push(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        // 忽略非 JSON
      }
    }
    if (options?.hang?.()) {
      openRes.add(res);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.flushHeaders?.();
      req.on('close', () => {
        openRes.delete(res);
        res.end();
      });
      return;
    }
    const content = responseText();
    const reason = options?.finishReason?.() || 'stop';
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    const sse1 = {
      id: 'chatcmpl-ed',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'mock-model',
      choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
    };
    const sse2 = {
      id: 'chatcmpl-ed',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'mock-model',
      choices: [{ index: 0, delta: {}, finish_reason: reason }],
    };
    res.write(`data: ${JSON.stringify(sse1)}\n\n`);
    res.write(`data: ${JSON.stringify(sse2)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const r of openRes) r.destroy();
        openRes.clear();
        server.close(() => resolve());
      }),
  };
}

describe('独立正文工具（Gemini4hy 默认匹配、独立配置与流式运行）及小豹最新正文同步', () => {
  let tmpDir: string;
  let instance: AppInstance;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-editor-ai-'));
    instance = createApp(
      {
        dataDir: tmpDir,
        dbPath: path.join(tmpDir, 'test.sqlite'),
        exportsDir: path.join(tmpDir, 'exports'),
        appSecret: 'test-editor-ai-secret-key',
        initAdminUsername: 'admin',
        initAdminPassword: TEST_ADMIN_PWD,
        initAdminDisplayName: '系统管理员',
      },
      { startMemoryWorker: false, startTrendsWorker: false },
    );
  });

  afterEach(() => {
    instance.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('默认优先匹配 Gemini4hy、支持自定义模型与提示词、完全独立于小豹对话，且改稿后小豹严格按最新定稿续写下一章', async () => {
    let nextReply =
      '<<<DRAFT:精修稿>>>\n雨夜寒风刺骨，沈砚收起青锋断剑，将半枚龙纹玉佩按进怀中。\n<<<END_DRAFT>>>';
    const relay = await startMockRelay(() => nextReply);

    try {
      const { app } = instance;

      // 1. 管理员登录并配置模型通道与两个模型：默认写作模型（DeepSeek）+ Gemini4hy
      const loginRes = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
      });
      expect(loginRes.status).toBe(200);
      const adminCookie = extractSessionCookie(loginRes);

      const provRes = await app.request('/api/admin/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: '测试中转站',
          protocol: 'openai_compatible',
          baseUrl: relay.baseUrl,
          apiKey: 'sk-test-key',
        }),
      });
      expect(provRes.status).toBe(201);
      const providerId = ((await provRes.json()) as { provider: { id: string } }).provider.id;

      // 模型 A：设为默认写作模型（给小豹默认用）
      const m1Res = await app.request('/api/admin/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          providerId,
          modelId: 'deepseek-chat-v3',
          displayName: 'DeepSeek 主力写作',
          isDefaultChat: true,
        }),
      });
      expect(m1Res.status).toBe(201);
      const deepseekId = ((await m1Res.json()) as { model: { id: string } }).model.id;

      // 模型 B：线上同款 gemini-4-hydrogen（非默认写作模型，独立正文工具默认应自动优先命中它）
      const m2Res = await app.request('/api/admin/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          providerId,
          modelId: 'gemini-4-hydrogen',
          displayName: 'gemini-4-hydrogen',
          isDefaultChat: false,
        }),
      });
      expect(m2Res.status).toBe(201);
      const gemini4hyId = ((await m2Res.json()) as { model: { id: string } }).model.id;

      // 2. 查询独立正文工具设置：未显式指定模型时自动命中 gemini-4-hydrogen
      const settingsRes = await app.request('/api/editor-ai/settings', {
        headers: { Cookie: adminCookie },
      });
      expect(settingsRes.status).toBe(200);
      const settingsJson = (await settingsRes.json()) as {
        settings: {
          defaultModelConfigId: string | null;
          resolvedDefaultModel: { id: string; displayName: string; matchedPreferred: boolean } | null;
          actions: Record<string, { prompt: string; modelConfigId: string | null }>;
        };
      };
      expect(settingsJson.settings.defaultModelConfigId).toBeNull();
      expect(settingsJson.settings.resolvedDefaultModel?.id).toBe(gemini4hyId);
      expect(settingsJson.settings.resolvedDefaultModel?.displayName).toBe('gemini-4-hydrogen');
      expect(settingsJson.settings.resolvedDefaultModel?.matchedPreferred).toBe(true);

      // 3. 创建作品与第 1 章，并在右侧小豹对话中生成“老版本第 1 章”
      const workRes = await app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ title: '长夜剑录', synopsis: '江湖悬疑长篇' }),
      });
      expect(workRes.status).toBe(201);
      const createdWork = (await workRes.json()) as {
        workId: string;
        defaultVolumeId: string;
        defaultChapterId: string;
      };
      const workId = createdWork.workId;
      const vol1Id = createdWork.defaultVolumeId;
      const ch1Id = createdWork.defaultChapterId;
      const ch1Version = 1;

      // 先建一个小豹会话并让小豹生成足够长的“老版本第 1 章”（含旧设定“生锈铁剑”）
      const sessRes = await app.request(`/api/chat/works/${workId}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ title: '主线写作', mode: 'novel_assistant', modelConfigId: deepseekId }),
      });
      expect(sessRes.status).toBe(201);
      const sessionId = ((await sessRes.json()) as { session: { id: string } }).session.id;

      const oldCh1Text =
        '第一章旧稿正文：大雨倾盆，沈砚手握一把生锈铁剑站在巷口。' +
        '他低声自语，决定今夜独自潜入城北老宅探查失踪案线索。'.repeat(12);
      nextReply = oldCh1Text;

      const xbFirstRes = await app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ prompt: '请写第一章正文', currentChapterId: ch1Id }),
      });
      expect(xbFirstRes.status).toBe(200);
      await xbFirstRes.text();

      // 把老版本写入第 1 章
      const putOldCh1 = await app.request(`/api/works/${workId}/chapters/${ch1Id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ contentText: oldCh1Text, expectedVersion: ch1Version }),
      });
      expect(putOldCh1.status).toBe(200);
      const ch1AfterOld = ((await putOldCh1.json()) as { chapter: { version: number } }).chapter;

      // 4. 在独立正文工具中运行「纠错润色」：必须默认使用 Gemini4hy，不写入小豹聊天记录，也不带入小豹历史
      const customPrompt = '【自定义纠错润色规则】保留武侠冷峻质感并严格把精修正文放进 DRAFT 标记。';
      const saveCustomRes = await app.request('/api/editor-ai/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          actions: {
            proofread: { prompt: customPrompt },
          },
        }),
      });
      expect(saveCustomRes.status).toBe(200);

      const beforeReqCount = relay.requests.length;
      const beforeMsgRes = await app.request(`/api/chat/sessions/${sessionId}/messages`, {
        headers: { Cookie: adminCookie },
      });
      const beforeMsgCount = (
        (await beforeMsgRes.json()) as { messages: Array<{ id: string }> }
      ).messages.length;

      nextReply =
        '<<<DRAFT:精修稿>>>\n雨夜寒风刺骨，沈砚收起青锋断剑，将半枚龙纹玉佩按进怀中，转身朝城南码头疾行。\n<<<END_DRAFT>>>';

      const runRes = await app.request(`/api/editor-ai/works/${workId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          action: 'proofread',
          currentChapterId: ch1Id,
          extraInstruction: '句式更干脆',
        }),
      });
      expect(runRes.status).toBe(200);
      const sseBody = await runRes.text();
      expect(sseBody).toContain('"modelDisplayName":"gemini-4-hydrogen"');
      expect(sseBody).toContain('青锋断剑');

      // 确认发给上游的模型确实是 gemini-4-hydrogen，注入了自定义提示词，且无小豹历史对话
      const editorAiReq = relay.requests[beforeReqCount]!;
      expect(editorAiReq.model).toBe('gemini-4-hydrogen');
      const editorAiMessages = editorAiReq.messages as Array<{ role: string; content: string }>;
      const systemMsg = editorAiMessages.find((m) => m.role === 'system')?.content || '';
      expect(systemMsg).toContain('自定义纠错润色规则');
      // 独立工具不携带小豹多轮历史，仅有 system + 单条 user
      expect(editorAiMessages.filter((m) => m.role === 'assistant')).toHaveLength(0);

      // 确认小豹会话消息数丝毫未变（彻底隔离）
      const afterMsgRes = await app.request(`/api/chat/sessions/${sessionId}/messages`, {
        headers: { Cookie: adminCookie },
      });
      const afterMsgCount = (
        (await afterMsgRes.json()) as { messages: Array<{ id: string }> }
      ).messages.length;
      expect(afterMsgCount).toBe(beforeMsgCount);

      // 5. 模拟作者在对比确认后，用精修正文替换第 1 章并落库（等待 15ms 确保 updated_at 严格晚于小豹旧回复时间）
      await new Promise((r) => setTimeout(r, 15));
      const newCh1Text =
        '雨夜寒风刺骨，沈砚收起青锋断剑，将半枚龙纹玉佩按进怀中，转身朝城南码头疾行。';
      const putNewCh1 = await app.request(`/api/works/${workId}/chapters/${ch1Id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          contentText: newCh1Text,
          expectedVersion: ch1AfterOld.version,
          saveRevisionReason: '正文工具纠错润色替换整章',
        }),
      });
      expect(putNewCh1.status).toBe(200);

      // 6. 新建空白第 2 章，在同一个右侧小豹会话中让小豹“继续写第 2 章”
      const ch2Res = await app.request(`/api/works/${workId}/chapters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ volumeId: vol1Id, title: '第二章 码头暗影' }),
      });
      expect(ch2Res.status).toBe(201);
      const ch2Id = ((await ch2Res.json()) as { chapter: { id: string } }).chapter.id;

      const reqIdxBeforeCh2 = relay.requests.length;
      nextReply = '第二章正文：城南码头雾气弥漫，沈砚按着怀中龙纹玉佩登上渡船。';
      const xbNextRes = await app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ prompt: '请继续生成第二章正文', currentChapterId: ch2Id }),
      });
      expect(xbNextRes.status).toBe(200);
      await xbNextRes.text();

      const ch2Req = relay.requests[reqIdxBeforeCh2]!;
      // 小豹仍然使用自己会话选定的 DeepSeek 模型，不受正文工具 Gemini4hy 影响
      expect(ch2Req.model).toBe('deepseek-chat-v3');
      const ch2Messages = ch2Req.messages as Array<{ role: string; content: string }>;
      const ch2System = ch2Messages.find((m) => m.role === 'system')?.content || '';
      const ch2LatestUser = ch2Messages.at(-1)?.content || '';
      const ch2HistoryAssistant = ch2Messages.find((m) => m.role === 'assistant')?.content || '';

      expect(ch2System).toContain('最新定稿正文为准');
      // 最新用户消息里必须带有修改后的最新第 1 章正文，绝不带老版“生锈铁剑”
      expect(ch2LatestUser).toContain('上一章最新定稿正文');
      expect(ch2LatestUser).toContain('青锋断剑');
      expect(ch2LatestUser).toContain('龙纹玉佩');
      expect(ch2LatestUser).not.toContain('生锈铁剑');
      // 历史对话里早于改稿时间的旧回复必须被自动标明已过时
      expect(ch2HistoryAssistant).toContain('本条回复后作者已修订正文');

      // 7. 跨卷验证：新建第 2 卷第 1 章（空白），小豹同样自动跨卷衔接到第 1 卷最新修订正文
      const vol2Res = await app.request(`/api/works/${workId}/volumes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ title: '第二卷 风起江南' }),
      });
      expect(vol2Res.status).toBe(201);
      const vol2Id = ((await vol2Res.json()) as { volume: { id: string } }).volume.id;
      const vol2Ch1Res = await app.request(`/api/works/${workId}/chapters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ volumeId: vol2Id, title: '第三章 江南初雪' }),
      });
      expect(vol2Ch1Res.status).toBe(201);
      const vol2Ch1Id = ((await vol2Ch1Res.json()) as { chapter: { id: string } }).chapter.id;

      const reqIdxCrossVol = relay.requests.length;
      const xbCrossVolRes = await app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ prompt: '开启第二卷第一章', currentChapterId: vol2Ch1Id }),
      });
      expect(xbCrossVolRes.status).toBe(200);
      await xbCrossVolRes.text();

      const crossVolUser = (
        relay.requests[reqIdxCrossVol]!.messages as Array<{ role: string; content: string }>
      ).at(-1)!.content;
      expect(crossVolUser).toContain('青锋断剑');

      // 8. 验证设置恢复默认与管理员全站默认生效
      const resetRes = await app.request('/api/editor-ai/settings/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({}),
      });
      expect(resetRes.status).toBe(200);
      const resetJson = (await resetRes.json()) as {
        settings: { actions: Record<string, { isCustomPrompt: boolean }> };
      };
      expect(resetJson.settings.actions.proofread?.isCustomPrompt).toBe(false);

      const adminPutRes = await app.request('/api/admin/editor-ai-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          defaultModelConfigId: deepseekId,
          actions: {
            continue_text: { prompt: '【全站默认续写规范】每段不超过三行。' },
          },
        }),
      });
      expect(adminPutRes.status).toBe(200);

      const afterGlobalRes = await app.request('/api/editor-ai/settings', {
        headers: { Cookie: adminCookie },
      });
      const afterGlobal = (await afterGlobalRes.json()) as {
        settings: {
          defaultModelConfigId: string | null;
          actions: Record<string, { prompt: string }>;
        };
      };
      expect(afterGlobal.settings.defaultModelConfigId).toBe(deepseekId);
      expect(afterGlobal.settings.actions.continue_text?.prompt).toContain('全站默认续写规范');
    } finally {
      await relay.close();
    }
  });

  it('防回归守卫：截断保护、版本竞态 409、继承不冻结与失效回退、词边界匹配、上游超时释放租约及精准旧稿判定', async () => {
    let replyText = '截断前半段正文内容';
    let finishReason = 'stop';
    let hangUpstream = false;
    const relay = await startMockRelay(() => replyText, {
      finishReason: () => finishReason,
      hang: () => hangUpstream,
    });

    // 独立创建带短超时的应用实例，快速验证上游悬挂超时释放租约与排空计数
    const timeoutTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-editor-ai-guard-'));
    const guardInst = createApp(
      {
        dataDir: timeoutTmp,
        dbPath: path.join(timeoutTmp, 'guard.sqlite'),
        exportsDir: path.join(timeoutTmp, 'exports'),
        appSecret: 'guard-secret-key',
        initAdminUsername: 'admin',
        initAdminPassword: TEST_ADMIN_PWD,
        initAdminDisplayName: '系统管理员',
      },
      {
        startMemoryWorker: false,
        startTrendsWorker: false,
        editorAiTimeouts: {
          firstChunkTimeoutMs: 80,
          idleChunkTimeoutMs: 80,
          totalTimeoutMs: 220,
        },
      },
    );

    try {
      const { app } = guardInst;
      const loginRes = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
      });
      const adminCookie = extractSessionCookie(loginRes);

      // 创建普通作者用于验证“个人覆盖不冻结全站继承 + 失效模型回退全站”
      const createAuthor = await app.request('/api/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          username: 'author1',
          displayName: '作者甲',
          password: 'Author_Password_2026!',
          role: 'author',
        }),
      });
      expect(createAuthor.status).toBe(201);
      const authorLogin = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'author1', password: 'Author_Password_2026!' }),
      });
      const authorCookie = extractSessionCookie(authorLogin);

      const provRes = await app.request('/api/admin/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: '守卫中转站',
          protocol: 'openai_compatible',
          baseUrl: relay.baseUrl,
          apiKey: 'sk-guard',
        }),
      });
      const providerId = ((await provRes.json()) as { provider: { id: string } }).provider.id;

      // 1. 词边界守卫：gemini-4-hybrid 不得被误认成 Gemini4hy 首选
      const mHybrid = await app.request('/api/admin/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          providerId,
          modelId: 'gemini-4-hybrid',
          displayName: 'Gemini 4 Hybrid',
          isDefaultChat: false,
          contextLimit: 4096,
          maxOutputTokens: 1024,
        }),
      });
      const hybridId = ((await mHybrid.json()) as { model: { id: string } }).model.id;

      const mDefault = await app.request('/api/admin/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          providerId,
          modelId: 'small-chat-model',
          displayName: '默认小窗模型',
          isDefaultChat: true,
          contextLimit: 4096,
          maxOutputTokens: 1024,
        }),
      });
      const smallModelId = ((await mDefault.json()) as { model: { id: string } }).model.id;

      const beforeHySettings = (await (
        await app.request('/api/editor-ai/settings', { headers: { Cookie: authorCookie } })
      ).json()) as {
        settings: { resolvedDefaultModel: { id: string; matchedPreferred: boolean } | null };
      };
      expect(beforeHySettings.settings.resolvedDefaultModel?.id).toBe(smallModelId);
      expect(beforeHySettings.settings.resolvedDefaultModel?.matchedPreferred).toBe(false);

      // 2. 个人仅改 proofread 提示词，不得冻结对全站后续更新的继承；个人模型停用后自动回退全站有效模型
      await app.request('/api/admin/editor-ai-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          defaultModelConfigId: smallModelId,
          actions: { continue_text: { prompt: '【全站初始续写规范】' } },
        }),
      });

      await app.request('/api/editor-ai/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({
          defaultModelConfigId: hybridId,
          actions: { proofread: { prompt: '【作者甲专用润色】' } },
        }),
      });

      // 管理员随后更新全站 continue_text 提示词，并停用作者甲选过的 hybridId
      await app.request('/api/admin/editor-ai-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          actions: { continue_text: { prompt: '【全站最新续写规范V2】' } },
        }),
      });
      await app.request(`/api/admin/models/${hybridId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ enabled: false }),
      });

      const authorEff = (await (
        await app.request('/api/editor-ai/settings', { headers: { Cookie: authorCookie } })
      ).json()) as {
        settings: {
          defaultModelConfigId: string | null;
          defaultModelSource: string;
          actions: Record<string, { prompt: string; promptSource: string }>;
        };
      };
      // 未修改的 continue_text 动态继承了全站 V2；失效个人模型回退到仍有效的全站默认 smallModelId
      expect(authorEff.settings.actions.continue_text?.prompt).toContain('全站最新续写规范V2');
      expect(authorEff.settings.actions.continue_text?.promptSource).toBe('global');
      expect(authorEff.settings.actions.proofread?.prompt).toContain('作者甲专用润色');
      expect(authorEff.settings.defaultModelConfigId).toBe(smallModelId);
      expect(authorEff.settings.defaultModelSource).toBe('global');

      // 3. 损坏 JSON 调用 /settings/reset 必须返回 400 且保留个人设置
      const badResetRes = await app.request('/api/editor-ai/settings/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: '{invalid-json',
      });
      expect(badResetRes.status).toBe(400);
      const afterBadReset = (await (
        await app.request('/api/editor-ai/settings', { headers: { Cookie: authorCookie } })
      ).json()) as { settings: { actions: Record<string, { prompt: string }> } };
      expect(afterBadReset.settings.actions.proofread?.prompt).toContain('作者甲专用润色');

      // 4. 创建作品与章节，测试整章超预算直接拒 400（绝不截断覆盖）+ length 截断标记 completed:false
      const wRes = await app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({ title: '守卫之书' }),
      });
      const { workId, defaultVolumeId, defaultChapterId: ch1Id } = (await wRes.json()) as {
        workId: string;
        defaultVolumeId: string;
        defaultChapterId: string;
      };

      // 写入超出 4096 上下文上限的超长正文（> 6000 汉字）
      await app.request(`/api/works/${workId}/chapters/${ch1Id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({ contentText: '江湖风雪夜归人。'.repeat(900), expectedVersion: 1 }),
      });

      const tooLongProofread = await app.request(`/api/editor-ai/works/${workId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({ action: 'proofread', currentChapterId: ch1Id }),
      });
      expect(tooLongProofread.status).toBe(400);
      expect(((await tooLongProofread.json()) as { error: string }).error).toContain('润色选段');

      // 改为正常长度正文，验证上游 finish_reason=length 以及 stop 下缺少 <<<END_DRAFT>>> 的半稿、仅含修改意见的回复均返回 completed:false, truncated:true
      const normalSave = await app.request(`/api/works/${workId}/chapters/${ch1Id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({
          contentText: '第一章精简正文：雨夜灯火摇曳，沈砚握紧青锋剑。',
          expectedVersion: 2,
        }),
      });
      expect(normalSave.status).toBe(200);

      finishReason = 'length';
      replyText = '半截精修稿';
      const truncRun = await app.request(`/api/editor-ai/works/${workId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({ action: 'proofread', currentChapterId: ch1Id }),
      });
      expect(truncRun.status).toBe(200);
      const truncSse = await truncRun.text();
      expect(truncSse).toContain('"completed":false');
      expect(truncSse).toContain('"truncated":true');
      expect(truncSse).toContain('"finishReason":"length"');

      // stop 结束但缺少 <<<END_DRAFT>>> 闭合标记的半稿也必须拦截
      finishReason = 'stop';
      replyText = '修改要点：1. 精简句式\n\n<<<DRAFT:精修稿>>>\n雨夜灯火摇曳，沈砚握紧青锋剑，但后半段没写完';
      const halfDraftRun = await app.request(`/api/editor-ai/works/${workId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({ action: 'proofread', currentChapterId: ch1Id }),
      });
      expect(halfDraftRun.status).toBe(200);
      const halfDraftSse = await halfDraftRun.text();
      expect(halfDraftSse).toContain('"completed":false');
      expect(halfDraftSse).toContain('"truncated":true');

      // stop 结束但只有修改意见、没有闭合精修稿块也必须拦截
      replyText = '修改建议：\n1. 第一句节奏略慢；\n2. 建议加强动作细节。';
      const commentaryOnlyRun = await app.request(`/api/editor-ai/works/${workId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({ action: 'proofread', currentChapterId: ch1Id }),
      });
      expect(commentaryOnlyRun.status).toBe(200);
      const commentarySse = await commentaryOnlyRun.text();
      expect(commentarySse).toContain('"completed":false');
      expect(commentarySse).toContain('"truncated":true');

      // 5. 上游悬挂总超时必须中止并释放并发租约与排空计数
      finishReason = 'stop';
      hangUpstream = true;
      const hangRun = await app.request(`/api/editor-ai/works/${workId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({ action: 'continue_text', currentChapterId: ch1Id }),
      });
      expect(hangRun.status).toBe(200);
      const hangSse = await hangRun.text();
      expect(hangSse).toContain('"hadError":true');
      expect(guardInst.drainController.getSnapshot().activeStreams).toBe(0);

      // 租约已释放，紧接着的新请求必须成功而不是 409
      hangUpstream = false;
      replyText = '续写新段落：檐角滴水声渐密。';
      const reqIdxCont = relay.requests.length;
      const afterHangRun = await app.request(`/api/editor-ai/works/${workId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({
          action: 'continue_text',
          currentChapterId: ch1Id,
          // 即使传入选区，续写正文也不应被选区拉偏
          selectedText: '雨夜灯火',
        }),
      });
      expect(afterHangRun.status).toBe(200);
      await afterHangRun.text();
      const contUser = (
        relay.requests[reqIdxCont]!.messages as Array<{ role: string; content: string }>
      ).at(-1)!.content;
      expect(contUser).not.toContain('【作者选中段落】');

      // 6. 小豹 expectedChapterVersion 版本竞态校验 + 仅改标题不误标旧稿 + 改正文精准标旧稿（含短草稿）+ 已起笔跨卷首章衔接
      const sessRes = await app.request(`/api/chat/works/${workId}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({ title: '同步测试', mode: 'novel_assistant' }),
      });
      const sessionId = ((await sessRes.json()) as { session: { id: string } }).session.id;

      // 传过期版本号必须返回 409
      const mismatchRes = await app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({
          prompt: '请写下一段',
          currentChapterId: ch1Id,
          expectedChapterVersion: 1,
        }),
      });
      expect(mismatchRes.status).toBe(409);

      // 传正确版本号（3）生成一条短回复（仅 35 字，验证不受 200 字限制）
      replyText = '短草稿回复：沈砚当时手握旧剑站在雨中，准备出发。';
      const okChat1 = await app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({
          prompt: '先给个短草稿',
          currentChapterId: ch1Id,
          expectedChapterVersion: 3,
        }),
      });
      expect(okChat1.status).toBe(200);
      await okChat1.text();

      // 仅改标题（不改正文，content_version 不变）：不应把上条回复误标为过时
      await app.request(`/api/works/${workId}/chapters/${ch1Id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({ title: '第一章 改名测试', expectedVersion: 3 }),
      });
      const reqIdxTitleOnly = relay.requests.length;
      const okChat2 = await app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({
          prompt: '继续讨论',
          currentChapterId: ch1Id,
          expectedChapterVersion: 4,
        }),
      });
      expect(okChat2.status).toBe(200);
      await okChat2.text();
      const histAfterTitleOnly = (
        relay.requests[reqIdxTitleOnly]!.messages as Array<{ role: string; content: string }>
      ).find((m) => m.role === 'assistant')?.content || '';
      expect(histAfterTitleOnly).not.toContain('本条回复后作者已修订正文');

      // 修改正文（content_version 递增）：即使是 35 字短草稿也必须精准标过时；
      // 并且新建第 2 卷第 1 章且已写开头 + 很长章纲，依然能跨卷带入第 1 卷最新修订正文！
      await app.request(`/api/works/${workId}/chapters/${ch1Id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({
          contentText: '第一章最新修订定稿：沈砚丢掉旧剑，换上了雪亮唐刀踏入码头。',
          expectedVersion: 4,
        }),
      });
      const v2Res = await app.request(`/api/works/${workId}/volumes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({ title: '第二卷 新篇' }),
      });
      const v2Id = ((await v2Res.json()) as { volume: { id: string } }).volume.id;
      const v2Ch1Res = await app.request(`/api/works/${workId}/chapters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({
          volumeId: v2Id,
          title: '第二卷首章',
          outlineText: '超长章纲细节说明。'.repeat(200),
          // 模拟已起笔约 4000 字长开头 + 小上下文模型（4096 context -> ~2458 input budget）
          contentText: '第二卷开头已起笔：清晨钟声响起。' + '山道霜风拂过青石阶。'.repeat(390),
        }),
      });
      const v2Ch1Id = ((await v2Ch1Res.json()) as { chapter: { id: string } }).chapter.id;

      const reqIdxAfterBodyEdit = relay.requests.length;
      const okChat3 = await app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: authorCookie },
        body: JSON.stringify({
          prompt: '继续写第二卷首章后续剧情',
          currentChapterId: v2Ch1Id,
          expectedChapterVersion: 1,
        }),
      });
      expect(okChat3.status).toBe(200);
      await okChat3.text();
      const msgs3 = relay.requests[reqIdxAfterBodyEdit]!.messages as Array<{
        role: string;
        content: string;
      }>;
      const histAfterBodyEdit = msgs3.find((m) => m.role === 'assistant')?.content || '';
      const latestUser3 = msgs3.at(-1)?.content || '';
      expect(histAfterBodyEdit).toContain('本条回复后作者已修订正文');
      // 即使在 4096 小上下文 + 4000 字已起笔首章 + 长章纲下，依然为跨卷上一卷最新定稿正文预留预算并完整注入
      expect(latestUser3).toContain('换上了雪亮唐刀');
    } finally {
      guardInst.close();
      fs.rmSync(timeoutTmp, { recursive: true, force: true });
      await relay.close();
    }
  });

  it('按章节独立并行：同一作品支持最多 5 章同时纠错润色且与右侧小豹互不挤占，同章重复返回 409，超 5 章返回 429 并在释放后恢复', async () => {
    const heldResponses: Array<http.ServerResponse> = [];
    let holdRequests = true;
    const finishRes = (res: http.ServerResponse, idx: number) => {
      if (res.writableEnded) return;
      const content = `<<<DRAFT:精修稿>>>\n第${idx}章精修后正文内容。\n<<<END_DRAFT>>>`;
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-par-${idx}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'mock-model',
          choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-par-${idx}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'mock-model',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    };

    const server = http.createServer(async (req, res) => {
      for await (const _chunk of req) {
        // 消费请求体
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.flushHeaders?.();
      const idx = heldResponses.length + 1;
      if (holdRequests) {
        heldResponses.push(res);
      } else {
        finishRes(res, idx);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    try {
      const { app } = instance;
      const loginRes = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
      });
      const cookie = extractSessionCookie(loginRes);

      const provRes = await app.request('/api/admin/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: '并行测试通道',
          protocol: 'openai_compatible',
          baseUrl,
          apiKey: 'sk-parallel-test',
        }),
      });
      const provId = ((await provRes.json()) as { provider: { id: string } }).provider.id;
      await app.request('/api/admin/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          providerId: provId,
          modelId: 'gemini-4-hydrogen',
          displayName: 'Gemini4hy',
          contextLimit: 128000,
          maxOutputTokens: 4096,
          isDefaultChat: true,
        }),
      });

      const workRes = await app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ title: '多章并行测试作品', workType: 'long' }),
      });
      const workJson = (await workRes.json()) as {
        workId: string;
        defaultVolumeId: string;
        defaultChapterId: string;
      };
      const workId = workJson.workId;
      const volId = workJson.defaultVolumeId;
      const chIds: string[] = [workJson.defaultChapterId];

      // 给第 1 章写正文并补建第 2–6 章
      await app.request(`/api/works/${workId}/chapters/${chIds[0]}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ contentText: '第一章初始正文，等待纠错润色。' }),
      });
      for (let i = 2; i <= 6; i++) {
        const cRes = await app.request(`/api/works/${workId}/chapters`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({
            volumeId: volId,
            title: `第${i}章`,
            contentText: `第${i}章初始正文，等待纠错润色。`,
          }),
        });
        chIds.push(((await cRes.json()) as { chapter: { id: string } }).chapter.id);
      }

      // 同时建一个右侧小豹会话并让小豹流处于活跃占用，验证其绝不挤占正文工具并发额度
      const chatSessRes = await app.request(`/api/chat/works/${workId}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ title: '并发隔离测试会话', mode: 'novel_assistant' }),
      });
      expect(chatSessRes.status).toBe(201);
      const chatSessionId = ((await chatSessRes.json()) as { session: { id: string } }).session.id;
      const activeChatResp = await app.request(`/api/chat/sessions/${chatSessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ prompt: '先帮我看看这段剧情' }),
      });
      expect(activeChatResp.status).toBe(200);
      const chatTextPromise = activeChatResp.text();
      for (let wait = 0; wait < 40 && heldResponses.length < 1; wait++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(heldResponses.length).toBe(1);

      const startProofread = (cid: string) =>
        app.request(`/api/editor-ai/works/${workId}/run`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ action: 'proofread', currentChapterId: cid }),
        });

      // 1. 即使右侧小豹正在回复中，同一作品仍支持同时启动第 1–5 章纠错润色（5 路正文独立并发，互不挤占）
      const r1 = await startProofread(chIds[0]!);
      expect(r1.status).toBe(200);
      const p1 = r1.text();
      for (let wait = 0; wait < 40 && heldResponses.length < 2; wait++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(heldResponses.length).toBe(2);

      const [r2, r3, r4, r5] = await Promise.all([
        startProofread(chIds[1]!),
        startProofread(chIds[2]!),
        startProofread(chIds[3]!),
        startProofread(chIds[4]!),
      ]);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(200);
      expect(r4.status).toBe(200);
      expect(r5.status).toBe(200);

      // 后台消费全部流，确保 1 路小豹 + 5 路正文均已连到上游 mock 服务
      const p2 = r2.text();
      const p3 = r3.text();
      const p4 = r4.text();
      const p5 = r5.text();
      for (let wait = 0; wait < 40 && heldResponses.length < 6; wait++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(heldResponses.length).toBe(6);

      // 2. 同章重复发起 -> 409；第 6 章超出单人 5 路正文上限 -> 429 + CONCURRENCY_LIMIT
      const dupSameChapter = await startProofread(chIds[0]!);
      expect(dupSameChapter.status).toBe(409);

      const sixthChapter = await startProofread(chIds[5]!);
      expect(sixthChapter.status).toBe(429);
      const sixthBody = (await sixthChapter.json()) as { code?: string };
      expect(sixthBody.code).toBe('CONCURRENCY_LIMIT');

      // 3. 放行第 1 章（heldResponses[1]）结束后释放 1 个正文槽位，第 6 章即可立即启动并完成（右侧小豹仍在占用也绝不阻拦）
      finishRes(heldResponses[1]!, 1);
      const t1 = await p1;
      expect(t1).toContain('第1章精修后正文内容');

      holdRequests = false;
      const sixthRetry = await startProofread(chIds[5]!);
      expect(sixthRetry.status).toBe(200);
      const t6 = await sixthRetry.text();
      expect(t6).toContain('精修后正文内容');

      // 收尾放行右侧小豹与剩余 4 路正文
      finishRes(heldResponses[0]!, 0);
      for (let idx = 2; idx < 6; idx++) {
        finishRes(heldResponses[idx]!, idx);
      }
      await Promise.all([chatTextPromise, p2, p3, p4, p5]);
    } finally {
      for (const r of heldResponses) {
        if (!r.writableEnded) r.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('双槽共享数据库的两个租约管理器并发抢占最后 1 席时原子互斥，且客户端遇 CONCURRENCY_LIMIT 429 只发一次请求不重试', async () => {
    // 1. 两个独立 RuntimeLeaseManager 共用同一 SQLite 文件，验证单人编辑器分桶与全局最后一席均严格原子互斥
    const sqliteB = new Database(instance!.config.dbPath);
    try {
      const leaseA = new RuntimeLeaseManager(instance!.dbCtx.sqlite);
      const leaseB = new RuntimeLeaseManager(sqliteB);
      leaseA.registerOrRenew();
      leaseB.registerOrRenew();

      const userId = 'u-concurrent-race';
      for (let i = 1; i <= MAX_CONCURRENT_EDITOR_AI_STREAMS_PER_USER - 1; i++) {
        expect(
          leaseA.tryAcquireChatStreamWithLimits(`${EDITOR_AI_LEASE_PREFIX}w1:ch-${i}`, userId, {
            maxPerUser: MAX_CONCURRENT_EDITOR_AI_STREAMS_PER_USER,
          }),
        ).toBe('acquired');
      }

      const resA = leaseA.tryAcquireChatStreamWithLimits(`${EDITOR_AI_LEASE_PREFIX}w1:ch-5`, userId, {
        maxPerUser: MAX_CONCURRENT_EDITOR_AI_STREAMS_PER_USER,
      });
      const resB = leaseB.tryAcquireChatStreamWithLimits(`${EDITOR_AI_LEASE_PREFIX}w1:ch-6`, userId, {
        maxPerUser: MAX_CONCURRENT_EDITOR_AI_STREAMS_PER_USER,
      });
      expect([resA, resB].sort()).toEqual(['acquired', 'user_limit']);

      // 释放后验证全局 48 席最后 1 席互斥
      for (let i = 1; i <= 5; i++) {
        leaseA.releaseChatStream(`${EDITOR_AI_LEASE_PREFIX}w1:ch-${i}`);
      }
      for (let i = 1; i <= MAX_CONCURRENT_CHAT_STREAMS_GLOBAL - 1; i++) {
        expect(leaseA.tryAcquireChatStreamWithLimits(`global-sess-${i}`, `user-${i}`)).toBe(
          'acquired',
        );
      }
      const gA = leaseA.tryAcquireChatStreamWithLimits('global-sess-last-a', 'user-last-a');
      const gB = leaseB.tryAcquireChatStreamWithLimits('global-sess-last-b', 'user-last-b');
      expect([gA, gB].sort()).toEqual(['acquired', 'global_limit']);
    } finally {
      sqliteB.close();
    }

    // 2. 验证 web 端 streamEditorAiRun 遇到 HTTP 429 + code: 'CONCURRENCY_LIMIT' 时直接抛错且只发 1 次网络请求
    const webApiModulePath = ['..', '..', 'web', 'src', 'lib', 'api.ts'].join('/');
    const webApi = (await import(webApiModulePath)) as {
      streamEditorAiRun: (
        workId: string,
        body: Record<string, unknown>,
        onEvent: (ev: unknown) => void,
      ) => Promise<void>;
    };
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          error: '你同时进行中的正文 AI 任务已达上限（最多 5 个），请等待其中一个完成后再试',
          code: 'CONCURRENCY_LIMIT',
        }),
        { status: 429, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      await expect(
        webApi.streamEditorAiRun('w1', { action: 'proofread' }, () => undefined),
      ).rejects.toThrow('已达上限');
      expect(fetchCalls).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('正文 AI 路由尊重模型配置的 256 输出上限，不再硬性抬升 512 导致越界', async () => {
    const { app } = instance!;
    const relay = await startMockRelay(() => '短句润色结果。');
    try {
      const loginRes = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
      });
      expect(loginRes.status).toBe(200);
      const adminCookie = extractSessionCookie(loginRes);
      const provRes = await app.request('/api/admin/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          name: '256上限通道',
          protocol: 'openai_compatible',
          baseUrl: relay.baseUrl,
          apiKey: 'sk-test-256',
          enabled: true,
        }),
      });
      expect(provRes.status).toBe(201);
      const providerId = ((await provRes.json()) as { provider: { id: string } }).provider.id;

      const modelRes = await app.request('/api/admin/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          providerId,
          displayName: '低输出模型256',
          modelId: 'mini-256',
          contextLimit: 4096,
          maxOutputTokens: 256,
          enabled: true,
        }),
      });
      expect(modelRes.status).toBe(201);
      const modelId = ((await modelRes.json()) as { model: { id: string } }).model.id;

      const workRes = await app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ title: '256预算验证书' }),
      });
      expect(workRes.status).toBe(201);
      const { workId, defaultChapterId } = (await workRes.json()) as {
        workId: string;
        defaultChapterId: string;
      };

      const patchCh = await app.request(`/api/works/${workId}/chapters/${defaultChapterId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ contentText: '风雪夜归人，沈砚推开客栈木门。', expectedVersion: 1 }),
      });
      expect(patchCh.status).toBe(200);

      const runRes = await app.request(`/api/editor-ai/works/${workId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          action: 'continue_text',
          currentChapterId: defaultChapterId,
          modelConfigId: modelId,
        }),
      });
      expect(runRes.status).toBe(200);
      await runRes.text();

      expect(relay.requests.length).toBeGreaterThanOrEqual(1);
      const sentMaxTokens = relay.requests.at(-1)?.max_tokens as number | undefined;
      expect(sentMaxTokens).toBe(256);
    } finally {
      await relay.close();
    }
  });
});
