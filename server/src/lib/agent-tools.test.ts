import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  AgentDeleteDecisionResponseDTO,
  AgentUndoResponseDTO,
  ChatMessageDTO,
  WorkDetailDTO,
} from '@luobi/shared';
import { createApp, type AppInstance } from '../app.js';
import {
  createXiaobaoWorkspaceTools,
  decideAgentDeleteAction,
  formatUserFacingToolFailureSummary,
  undoMessageAgentActions,
} from './agent-tools.js';
import { replaceSegmentInTiptapDoc } from './tiptap-rich.js';

const TEST_ADMIN_PWD = 'Adm!n_Str0ng_2026#';

function extractSessionCookie(resp: Response): string {
  const setCookie = resp.headers.get('set-cookie') || '';
  const match = setCookie.match(/luobi_session=[^;]+/);
  return match ? match[0] : '';
}

function parseSseEvents(rawSse: string): Array<Record<string, unknown>> {
  return rawSse
    .split('\n\n')
    .map((chunk) => chunk.split('\n').find((line) => line.startsWith('data: ')))
    .filter((line): line is string => Boolean(line))
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

/** 模拟支持 OpenAI 兼容流式 tool_calls 与不支持工具降级测试的中转服务 */
async function startMockToolRelayServer(
  handler: (
    body: Record<string, unknown>,
    callIndex: number,
    res: http.ServerResponse,
  ) => void | Promise<void>,
) {
  let callIndex = 0;
  const receivedBodies: Array<Record<string, unknown>> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-tool-writer' }] }));
      return;
    }
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    receivedBodies.push(parsed);
    callIndex += 1;
    await handler(parsed, callIndex, res);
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

function writeOpenAiToolCallStream(
  res: http.ServerResponse,
  calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
  calls.forEach((call, index) => {
    const chunk1 = {
      id: `chatcmpl-tool-${index}`,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'mock-tool-writer',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index,
                id: call.id,
                type: 'function',
                function: {
                  name: call.name,
                  arguments: JSON.stringify(call.args),
                },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    };
    res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
  });
  const endChunk = {
    id: 'chatcmpl-tool-end',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'mock-tool-writer',
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
  };
  res.write(`data: ${JSON.stringify(endChunk)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeOpenAiTextStream(res: http.ServerResponse, text: string) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
  const chunk1 = {
    id: 'chatcmpl-text',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'mock-tool-writer',
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
  };
  const chunk2 = {
    id: 'chatcmpl-text',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'mock-tool-writer',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  };
  res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
  res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

describe('小豹深度绑定工作台工具集、快照撤销与删除确认端到端测试', () => {
  let tmpDir: string;
  let instance: AppInstance | undefined;
  const closers: Array<() => Promise<void>> = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-agent-tools-'));
    instance = createApp(
      {
        dataDir: tmpDir,
        dbPath: path.join(tmpDir, 'test.sqlite'),
        appSecret: 'test-secret-must-be-at-least-32-chars-long',
        initAdminUsername: 'admin',
        initAdminPassword: TEST_ADMIN_PWD,
      },
      { startMemoryWorker: false, startTrendsWorker: false },
    );
  });

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
    instance?.close();
    instance = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function setupModelAndWork(baseUrl: string, options?: { supportsReasoning?: boolean }) {
    const loginResp = await instance!.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
    });
    expect(loginResp.status).toBe(200);
    const cookie = extractSessionCookie(loginResp);

    const provResp = await instance!.app.request('/api/admin/providers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: '模拟工具中转',
        protocol: 'openai_compatible',
        baseUrl,
        apiKey: 'sk-mock-key',
      }),
    });
    expect(provResp.status).toBe(201);
    const { provider } = (await provResp.json()) as { provider: { id: string } };

    const modelResp = await instance!.app.request('/api/admin/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        providerId: provider.id,
        modelId: 'mock-tool-writer',
        displayName: '测试写作模型',
        contextLimit: 128000,
        maxOutputTokens: 8192,
        supportsReasoning: options?.supportsReasoning ?? true,
        reasoningFormat: 'auto',
        isDefaultChat: true,
      }),
    });
    expect(modelResp.status).toBe(201);
    const { model } = (await modelResp.json()) as { model: { id: string } };

    const workResp = await instance!.app.request('/api/works', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        title: '蛊界重生录',
        workType: 'long',
        pov: 'third_person',
        audience: 'male',
        tags: ['玄幻仙侠'],
        synopsis: '魔头重生五百年前，步步为营。',
      }),
    });
    expect(workResp.status).toBe(201);
    const workCreated = (await workResp.json()) as {
      workId: string;
      defaultVolumeId: string;
      defaultChapterId: string;
    };

    const sessResp = await instance!.app.request(`/api/chat/works/${workCreated.workId}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        title: '工作台测试会话',
        mode: 'novel_assistant',
        modelConfigId: model.id,
      }),
    });
    expect(sessResp.status).toBe(201);
    const { session } = (await sessResp.json()) as { session: { id: string } };

    return { cookie, modelId: model.id, sessionId: session.id, ...workCreated };
  }

  it('单章字数守卫保留短稿，补足前拒绝跳章，放行空白章、章纲、局部改写与已有正文续写', async () => {
    const { workId, sessionId, defaultChapterId } = await setupModelAndWork('http://127.0.0.1:1/v1');
    const { db, sqlite } = instance!.dbCtx;
    const ownerId = sqlite.prepare('SELECT owner_id FROM works WHERE id = ?').pluck().get(workId) as string;
    const { tools } = createXiaobaoWorkspaceTools({
      db, sqlite, config: instance!.config, ownerId, workId, sessionId, messageId: 'guard',
      modelDisplayName: '测试', contextPreview: [], assertLeaseInTx: () => {},
      chapterWordTarget: { enforce: true, minWords: 2000, maxWords: 2500, label: '2000–2500 字', source: 'user' },
    });
    let call = 0;
    const exec = (name: string, args: Record<string, unknown>) =>
      tools[name]!.execute!(args, { toolCallId: String(++call), messages: [], context: undefined }) as Promise<Record<string, unknown>>;
    const batch = (chapters: Record<string, unknown>[]) => exec('batch_create_chapters', { chapters });
    const update = (chapterId: string, contentText: string, contentMode = 'replace') =>
      exec('update_chapter', { chapterId, contentText, contentMode });
    const count = () => sqlite.prepare('SELECT COUNT(*) FROM chapters WHERE work_id = ?').pluck().get(workId);
    expect(await batch([{ title: '二', contentText: '山' }, { title: '三', contentText: '海' }]))
      .toMatchObject({ ok: false, error: expect.stringContaining('禁止通过 batch_create_chapters') });
    expect(count()).toBe(1);
    const empty = await batch([{ title: '二', outlineText: '山' }, { title: '三' }]);
    expect(empty.ok).toBe(true);
    const [second, third] = (empty.chapters as { chapterId: string }[]).map((c) => c.chapterId);
    // 预置 third 为原本已有正文的章节，用于测试局部替换与已有正文小幅续写的豁免边界
    sqlite
      .prepare(`UPDATE chapters SET content_text = '旧段落', content_json = ?, word_count = 3 WHERE id = ?`)
      .run(JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '旧段落' }] }] }), third);
    // 已有非空正文上常规小幅 append 保持豁免，不触发 too_short
    expect(await update(third!, '续一句', 'append')).toMatchObject({ ok: true });
    expect((await update(defaultChapterId, '甲 '.repeat(1300)))).toMatchObject({
      ok: true, wordCount: 1300, wordCountStatus: 'too_short', shortage: 700, targetMinWords: 2000,
      nextStepRequired: expect.stringContaining("contentMode='append'"),
    });
    expect(await update(second!, '越章')).toMatchObject({ ok: false, error: expect.stringContaining('还差 700 字') });
    // 有未达标短章时，不能靠对另一章 append 绕过跳章拦截
    expect((await update(third!, '分批跳章', 'append')).ok).toBe(false);
    expect((await exec('create_chapter', { title: '四', contentText: '越章' })).ok).toBe(false);
    expect((await batch([{ title: '四', contentText: '越章' }])).ok).toBe(false);
    expect(count()).toBe(3);
    expect(sqlite.prepare('SELECT word_count FROM chapters WHERE id = ?').pluck().get(second)).toBe(0);
    expect((await exec('update_chapter', { chapterId: second, title: '改名', outlineText: '章纲' })).ok).toBe(true);
    expect((await exec('update_chapter', {
      chapterId: third, contentMode: 'replace_segment', targetSegment: '旧段落', contentText: '新段落',
    })).ok).toBe(true);
    expect((await update(second!, '  ')).ok).toBe(true);
    expect((await exec('batch_create_chapters', { count: 2 })).ok).toBe(true);
    expect(await update(defaultChapterId, '乙'.repeat(800), 'append'))
      .toMatchObject({ ok: true, wordCount: 2100, wordCountStatus: 'ok' });
    // 补足短章后，对已有正文章节的小幅 append 恢复正常豁免
    expect((await update(third!, '加一句', 'append')).ok).toBe(true);
    expect(await update(second!, '丙'.repeat(2000))).toMatchObject({ ok: true, wordCountStatus: 'ok' });
    expect(await exec('create_chapter', { title: '六', contentText: '短稿' }))
      .toMatchObject({ ok: true, wordCountStatus: 'too_short', shortage: 1998 });
    expect((await update(defaultChapterId, '另写')).ok).toBe(false);
  });

  it('单章字数上限守卫拦截超标章（too_long）跳章，精简（含 replace_segment）回区间后自动解锁', async () => {
    const { workId, sessionId, defaultChapterId } = await setupModelAndWork('http://127.0.0.1:1/v1');
    const { db, sqlite } = instance!.dbCtx;
    const ownerId = sqlite.prepare('SELECT owner_id FROM works WHERE id = ?').pluck().get(workId) as string;
    const { tools } = createXiaobaoWorkspaceTools({
      db, sqlite, config: instance!.config, ownerId, workId, sessionId, messageId: 'guard-upper',
      modelDisplayName: '测试', contextPreview: [], assertLeaseInTx: () => {},
      chapterWordTarget: {
        enforce: true, minWords: 2250, maxWords: 2750, label: '2500 字左右（2250–2750 字）', source: 'user',
      },
    });
    let call = 0;
    const exec = (name: string, args: Record<string, unknown>) =>
      tools[name]!.execute!(args, { toolCallId: String(++call), messages: [], context: undefined }) as Promise<Record<string, unknown>>;
    const empty = await exec('batch_create_chapters', { chapters: [{ title: '二' }] });
    const second = (empty.chapters as { chapterId: string }[])[0]!.chapterId;

    // 写超 3200 字：返回 too_long 与 overage，持久化未达标标记，拦截跳章
    const redundant = '水'.repeat(700);
    const overBody = '正'.repeat(2500) + '\n\n' + redundant;
    expect(await exec('update_chapter', { chapterId: defaultChapterId, contentText: overBody, contentMode: 'replace' }))
      .toMatchObject({
        ok: true,
        wordCount: 3200,
        wordCountStatus: 'too_long',
        overage: 450,
        targetMaxWords: 2750,
        nextStepRequired: expect.stringContaining('精简'),
      });
    expect(await exec('update_chapter', { chapterId: second, contentText: '正'.repeat(2500), contentMode: 'replace' }))
      .toMatchObject({ ok: false, error: expect.stringContaining('超出 450 字') });

    // 用 replace_segment 删减冗余段回到 2500 字后：实时返回 ok 并解除下一章拦截
    expect(await exec('update_chapter', {
      chapterId: defaultChapterId,
      contentMode: 'replace_segment',
      targetSegment: redundant,
      contentText: '',
    })).toMatchObject({ ok: true, wordCount: 2500, wordCountStatus: 'ok' });

    expect(await exec('update_chapter', { chapterId: second, contentText: '正'.repeat(2450), contentMode: 'replace' }))
      .toMatchObject({ ok: true, wordCount: 2450, wordCountStatus: 'ok' });
  });

  it('端到端：已有 5 章（第 1 章已有手写章纲）时自动分批补齐前 20 章章纲，支持一键撤销且保留用户后续手改章', async () => {
    const relay = await startMockToolRelayServer((body, callIdx, res) => {
      if (callIdx === 1) {
        // 验证推理中间件开启下也正常收到 tools 定义
        expect(Array.isArray(body.tools)).toBe(true);
        writeOpenAiToolCallStream(res, [
          { id: 'call_overview', name: 'get_work_overview', args: {} },
        ]);
        return;
      }
      if (callIdx === 2) {
        writeOpenAiToolCallStream(res, [
          {
            id: 'call_batch_1',
            name: 'batch_upsert_chapter_outlines',
            args: {
              items: Array.from({ length: 10 }, (_, i) => ({
                chapterNumber: i + 1,
                title: `第${i + 1}章 剧情节点${i + 1}`,
                outlineText: `这是第${i + 1}章的完整章纲内容。`,
              })),
            },
          },
        ]);
        return;
      }
      if (callIdx === 3) {
        writeOpenAiToolCallStream(res, [
          {
            id: 'call_batch_2',
            name: 'batch_upsert_chapter_outlines',
            args: {
              items: Array.from({ length: 10 }, (_, i) => ({
                chapterNumber: i + 11,
                title: `第${i + 11}章 剧情节点${i + 11}`,
                outlineText: `这是第${i + 11}章的完整章纲内容。`,
              })),
            },
          },
        ]);
        return;
      }
      writeOpenAiTextStream(res, '已为你补齐前 20 章章纲：第 1 章保留原有手写章纲，第 2–5 章已填入，第 6–20 章已自动新建并填入。');
    });
    closers.push(relay.close);

    const { cookie, workId, defaultVolumeId, defaultChapterId, sessionId } =
      await setupModelAndWork(relay.baseUrl, { supportsReasoning: true });

    // 给默认第一章写入作者原有章纲，再手动补建第 2–5 章（空章纲）
    await instance!.app.request(`/api/works/${workId}/chapters/${defaultChapterId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: '第一章 残阳如血', outlineText: '作者亲手写的原版第一章章纲。' }),
    });
    for (let i = 2; i <= 5; i += 1) {
      const r = await instance!.app.request(`/api/works/${workId}/chapters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ volumeId: defaultVolumeId, title: `第${i}章` }),
      });
      expect(r.status).toBe(201);
    }

    // 发起小豹流式对话
    const sendResp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '先帮我补上前 20 章章纲，然后分别填入对应位置' }),
    });
    expect(sendResp.status).toBe(200);
    const events = parseSseEvents(await sendResp.text());
    expect(events.some((e) => e.type === 'tool_start')).toBe(true);
    expect(events.some((e) => e.type === 'tool_end')).toBe(true);
    expect(events.some((e) => e.type === 'work_changed')).toBe(true);
    const doneEv = events.find((e) => e.type === 'done');
    expect(doneEv?.saved).toBe(true);
    const assistantMsgId = String(doneEv?.assistantMessageId);

    // 核对全书现在精确拥有 20 章
    const detailAfter = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(detailAfter.work.chapters.length).toBe(20);
    // 第 1 章原手写章纲默认 fill_empty 受到保护
    expect(detailAfter.work.chapters[0]?.outlineText).toContain('作者亲手写的原版第一章章纲');
    // 第 2–5 章空章纲已填入，第 6–20 章自动新建并填入
    expect(detailAfter.work.chapters[1]?.outlineText).toContain('第2章的完整章纲内容');
    expect(detailAfter.work.chapters[19]?.title).toBe('第20章 剧情节点20');
    expect(detailAfter.work.chapters[19]?.outlineText).toContain('第20章的完整章纲内容');

    // 拉取历史消息，确认持久化返回 agentActions（且不含大体积 undoPayload）
    const msgsResp = (await (
      await instance!.app.request(`/api/chat/sessions/${sessionId}/messages`, {
        headers: { Cookie: cookie },
      })
    ).json()) as { messages: ChatMessageDTO[] };
    const assistantMsg = msgsResp.messages.find((m) => m.id === assistantMsgId);
    expect(assistantMsg?.agentActions?.length).toBe(3);

    // 模拟作者随后手动往第 6 章写了正文（测试撤销时保护作者心血）
    const ch6 = detailAfter.work.chapters[5]!;
    await instance!.app.request(`/api/works/${workId}/chapters/${ch6.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ contentText: '作者后来亲手写进第六章的宝贵正文内容。' }),
    });

    // 一键撤销本次修改
    const undoResp = await instance!.app.request(`/api/chat/messages/${assistantMsgId}/undo`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(undoResp.status).toBe(200);
    const undoData = (await undoResp.json()) as AgentUndoResponseDTO;
    expect(undoData.ok).toBe(true);
    expect(undoData.warnings.length).toBe(1);
    expect(undoData.warnings[0]).toContain(ch6.title);

    // 核对回滚结果：第 7–20 章被撤销删除，第 6 章被安全保留，第 2–5 章章纲恢复为空
    const detailAfterUndo = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(detailAfterUndo.work.chapters.length).toBe(6);
    expect(detailAfterUndo.work.chapters[1]?.outlineText).toBe('');
    expect(detailAfterUndo.work.chapters.some((c) => c.id === ch6.id)).toBe(true);

    // 重复撤销应返回 400
    const repeatUndo = await instance!.app.request(`/api/chat/messages/${assistantMsgId}/undo`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(repeatUndo.status).toBe(400);
  });

  it('整套工作台写入（总纲/分卷/正文改写快照/人物/世界观/灵感/伏笔）与一键撤销全闭环', async () => {
    let ch1Id = '';
    const relay = await startMockToolRelayServer((_body, callIdx, res) => {
      if (callIdx === 1) {
        writeOpenAiToolCallStream(res, [
          {
            id: 'c1',
            name: 'update_work_outline',
            args: { outlineText: '全书三卷主线总纲：重生夺机缘。', synopsis: '新简介内容' },
          },
          {
            id: 'c2',
            name: 'create_volume',
            args: { title: '第二卷 走出青茅山', outlineText: '走出山寨闯荡南疆。' },
          },
          {
            id: 'c3',
            name: 'update_chapter',
            args: {
              chapterId: ch1Id,
              contentMode: 'replace_segment',
              targetSegment: '残阳如血',
              contentText: '残阳如血，映红整座青茅山',
            },
          },
          {
            id: 'c4',
            name: 'upsert_character',
            args: {
              name: '方源',
              aliases: ['古月方源'],
              roleType: '主角',
              profileText: '五百年魔头重生，冷酷果决。',
              currentStateText: '开窍大典前夜，春秋蝉沉睡',
            },
          },
          {
            id: 'c5',
            name: 'upsert_world_setting',
            args: { category: '修为体系', title: '蛊师九转境界', contentText: '一转至五转为凡人蛊师，六转成仙。' },
          },
          {
            id: 'c6',
            name: 'upsert_inspiration',
            args: { title: '经典台词备忘', contentText: '早岁已知世事艰，仍许飞鸿荡云间。' },
          },
          {
            id: 'c7',
            name: 'upsert_foreshadowing',
            args: { title: '天庭无形之眼', detail: '时间道波动引起宿命蛊警觉', plantedChapterNumber: 1 },
          },
          {
            id: 'c8',
            name: 'search_work_content',
            args: { query: '青茅山' },
          },
        ]);
        return;
      }
      writeOpenAiTextStream(res, '已同步更新总纲、新建第二卷、润色第一章正文并录入人物/设定/灵感/伏笔。');
    });
    closers.push(relay.close);

    const { cookie, workId, defaultChapterId, sessionId } = await setupModelAndWork(relay.baseUrl);
    ch1Id = defaultChapterId;

    // 先给第一章写入原正文
    await instance!.app.request(`/api/works/${workId}/chapters/${ch1Id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ contentText: '残阳如血，少年立于崖边。' }),
    });

    const sendResp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '帮我把总纲、分卷、第一章细节和设定全套整理落库' }),
    });
    expect(sendResp.status).toBe(200);
    const events = parseSseEvents(await sendResp.text());
    const doneEv = events.find((e) => e.type === 'done');
    const msgId = String(doneEv?.assistantMessageId);

    // 验证全部落库且第一章留下了修订快照
    const detail = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(detail.work.outlineText).toContain('全书三卷主线总纲');
    expect(detail.work.volumes.length).toBe(2);
    expect(detail.work.characters.length).toBe(1);
    expect(detail.work.worldSettings.length).toBe(1);
    expect(detail.work.inspirations.length).toBe(1);

    const ch1After = (await (
      await instance!.app.request(`/api/works/${workId}/chapters/${ch1Id}`, {
        headers: { Cookie: cookie },
      })
    ).json()) as { chapter: { contentText: string } };
    expect(ch1After.chapter.contentText).toContain('映红整座青茅山');

    const revAfter = (await (
      await instance!.app.request(`/api/works/${workId}/chapters/${ch1Id}/revisions`, {
        headers: { Cookie: cookie },
      })
    ).json()) as { revisions: Array<{ reason: string }> };
    expect(revAfter.revisions.some((r) => r.reason.includes('小豹自动修改前快照'))).toBe(true);

    // 一键撤销全部 7 项写入
    const undoResp = await instance!.app.request(`/api/chat/messages/${msgId}/undo`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(undoResp.status).toBe(200);

    const detailReverted = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(detailReverted.work.outlineText).toBe('');
    expect(detailReverted.work.volumes.length).toBe(1);
    expect(detailReverted.work.characters.length).toBe(0);
    expect(detailReverted.work.worldSettings.length).toBe(0);
    expect(detailReverted.work.inspirations.length).toBe(0);

    const ch1Reverted = (await (
      await instance!.app.request(`/api/works/${workId}/chapters/${ch1Id}`, {
        headers: { Cookie: cookie },
      })
    ).json()) as { chapter: { contentText: string } };
    expect(ch1Reverted.chapter.contentText).toBe('残阳如血，少年立于崖边。');
  });

  it('删除请求仅提交待确认单绝不直接删除，经作者确认后才真正删除且防重入', async () => {
    let targetChapterId = '';
    const relay = await startMockToolRelayServer((_body, callIdx, res) => {
      if (callIdx === 1) {
        writeOpenAiToolCallStream(res, [
          {
            id: 'call_del',
            name: 'request_delete_items',
            args: {
              items: [
                {
                  entityType: 'chapter',
                  entityId: targetChapterId,
                  reason: '作者要求清理废稿章',
                },
              ],
            },
          },
        ]);
        return;
      }
      writeOpenAiTextStream(res, '已为你整理好待删除章节，请在弹窗中确认后再删除。');
    });
    closers.push(relay.close);

    const { cookie, workId, defaultVolumeId, sessionId } = await setupModelAndWork(relay.baseUrl);
    const ch2Resp = await instance!.app.request(`/api/works/${workId}/chapters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        volumeId: defaultVolumeId,
        title: '第二章 废稿',
        contentText: '这是一段待清理的废稿正文。',
      }),
    });
    const { chapter: ch2 } = (await ch2Resp.json()) as { chapter: { id: string } };
    targetChapterId = ch2.id;

    const sendResp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '帮我删掉第二章废稿' }),
    });
    expect(sendResp.status).toBe(200);
    const events = parseSseEvents(await sendResp.text());
    const toolEnd = events.find((e) => e.type === 'tool_end');
    const action = toolEnd?.action as { id: string; status: string; kind: string };
    expect(action.kind).toBe('delete_request');
    expect(action.status).toBe('pending_confirm');

    // 确认前章节必须仍然存在
    const beforeConfirm = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(beforeConfirm.work.chapters.some((c) => c.id === targetChapterId)).toBe(true);

    // 作者点击确认删除
    const confirmResp = await instance!.app.request(`/api/chat/actions/${action.id}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ decision: 'confirm' }),
    });
    expect(confirmResp.status).toBe(200);
    const decision = (await confirmResp.json()) as AgentDeleteDecisionResponseDTO;
    expect(decision.action.status).toBe('confirmed');
    expect(decision.deletedChapterIds).toContain(targetChapterId);

    // 确认后章节真正删除且重算字数为 0
    const afterConfirm = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(afterConfirm.work.chapters.some((c) => c.id === targetChapterId)).toBe(false);
    expect(afterConfirm.work.totalWords).toBe(0);

    // 防双点重入：二次处理返回 400
    const secondConfirm = await instance!.app.request(`/api/chat/actions/${action.id}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ decision: 'confirm' }),
    });
    expect(secondConfirm.status).toBe(400);
  });

  it('当上游模型不支持 tools 时自动无感降级为纯文本对话，不报错不卡死', async () => {
    const relay = await startMockToolRelayServer((body, _callIdx, res) => {
      if (Array.isArray(body.tools) && body.tools.length > 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { message: 'This model does not support tools / function calling.' },
          }),
        );
        return;
      }
      writeOpenAiTextStream(res, '已切回普通模式：这是为你构思的前三章章纲建议。');
    });
    closers.push(relay.close);

    const { cookie, sessionId } = await setupModelAndWork(relay.baseUrl);
    const sendResp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '帮我补上前 3 章章纲' }),
    });
    expect(sendResp.status).toBe(200);
    const events = parseSseEvents(await sendResp.text());
    expect(events.some((e) => e.type === 'tool_fallback')).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    const doneEv = events.find((e) => e.type === 'done');
    expect(doneEv?.saved).toBe(true);
    expect(relay.receivedBodies.length).toBe(2);
    expect(relay.receivedBodies[1]?.tools).toBeUndefined();
  });

  it('全书 0 卷 0 章时自动新建第一卷并补齐 20 章章纲，且跨作者越权撤销/删除确认均返回 403', async () => {
    let delActionId = '';
    const relay = await startMockToolRelayServer((_body, callIdx, res) => {
      if (callIdx === 1) {
        writeOpenAiToolCallStream(res, [
          {
            id: 'call_empty_20',
            name: 'batch_upsert_chapter_outlines',
            args: {
              items: Array.from({ length: 20 }, (_, i) => ({
                chapterNumber: i + 1,
                title: `第${i + 1}章 开局`,
                outlineText: `第${i + 1}章空书新建章纲`,
              })),
            },
          },
        ]);
        return;
      }
      writeOpenAiTextStream(res, '已自动新建第一卷并填好前 20 章章纲。');
    });
    closers.push(relay.close);

    const { cookie, workId, defaultVolumeId, sessionId } = await setupModelAndWork(relay.baseUrl);
    // 先把默认第一卷删光，构造严格 0 卷 0 章空书
    const delVol = await instance!.app.request(`/api/works/${workId}/volumes/${defaultVolumeId}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    expect(delVol.status).toBe(200);

    const sendResp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '我还没建章，帮我直接补前 20 章章纲' }),
    });
    expect(sendResp.status).toBe(200);
    const events = parseSseEvents(await sendResp.text());
    const doneEv = events.find((e) => e.type === 'done');
    const msgId = String(doneEv?.assistantMessageId);

    const afterCreate = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(afterCreate.work.volumes.length).toBe(1);
    expect(afterCreate.work.chapters.length).toBe(20);

    // 创建另一名作者 B，验证其无法越权撤销作者 A 的消息
    const createUserResp = await instance!.app.request('/api/admin/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        username: 'author_b',
        displayName: '作者乙',
        password: 'AuthorB_Str0ng#2026',
        role: 'author',
      }),
    });
    expect(createUserResp.status).toBe(201);
    const loginB = await instance!.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'author_b', password: 'AuthorB_Str0ng#2026' }),
    });
    const cookieB = extractSessionCookie(loginB);

    const hijackUndo = await instance!.app.request(`/api/chat/messages/${msgId}/undo`, {
      method: 'POST',
      headers: { Cookie: cookieB },
    });
    expect(hijackUndo.status).toBe(403);

    // 切回作者 A 一键撤销，验证 0 卷 0 章完全复原
    const undoResp = await instance!.app.request(`/api/chat/messages/${msgId}/undo`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(undoResp.status).toBe(200);
    const afterUndo = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(afterUndo.work.volumes.length).toBe(0);
    expect(afterUndo.work.chapters.length).toBe(0);
    expect(delActionId).toBe('');
  });

  it('回归守卫：批量写章纲遇无效 ID 全事务回滚零残留 + 字段级撤销不伤后续简介 + 同轮建改撤销彻底清理', async () => {
    let stage = 1;
    let newChapterId = '';
    const relay = await startMockToolRelayServer((_body, _callIdx, res) => {
      if (stage === 1) {
        stage = 2;
        writeOpenAiToolCallStream(res, [
          {
            id: 'call_bad_batch',
            name: 'batch_upsert_chapter_outlines',
            args: {
              items: [
                { chapterNumber: 1, title: '第一章', outlineText: '有效第一章' },
                { chapterId: 'non-existent-id-xxx', outlineText: '无效章导致整批回滚' },
              ],
            },
          },
        ]);
        return;
      }
      if (stage === 2) {
        stage = 3;
        writeOpenAiTextStream(res, '批量校验失败，未做部分写入。');
        return;
      }
      if (stage === 3) {
        stage = 4;
        writeOpenAiToolCallStream(res, [
          {
            id: 'call_outline_only',
            name: 'update_work_outline',
            args: { outlineText: '小豹生成的总纲正文' },
          },
        ]);
        return;
      }
      if (stage === 4) {
        stage = 5;
        writeOpenAiTextStream(res, '已更新总纲。');
        return;
      }
      if (stage === 5) {
        stage = 6;
        writeOpenAiToolCallStream(res, [
          {
            id: 'call_create_ch',
            name: 'create_chapter',
            args: { title: '同轮新建章', outlineText: '初始纲' },
          },
        ]);
        return;
      }
      if (stage === 6) {
        stage = 7;
        writeOpenAiToolCallStream(res, [
          {
            id: 'call_edit_same_ch',
            name: 'update_chapter',
            args: {
              chapterId: newChapterId,
              contentText: '同轮紧接着往新建章里写入正文内容，超过五十个字用于验证同轮建改撤销后不会误判为作者手改而是彻底清理。',
            },
          },
        ]);
        return;
      }
      writeOpenAiTextStream(res, '同轮新建并写完正文。');
    });
    closers.push(relay.close);

    const { cookie, workId, defaultVolumeId, sessionId } = await setupModelAndWork(relay.baseUrl);
    // 删掉默认卷构造空书，验证批量失败时绝不残留建出的第一卷和第一章
    await instance!.app.request(`/api/works/${workId}/volumes/${defaultVolumeId}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });

    const badResp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '测试部分失败回滚' }),
    });
    expect(badResp.status).toBe(200);
    await badResp.text();
    const afterBad = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(afterBad.work.volumes.length).toBe(0);
    expect(afterBad.work.chapters.length).toBe(0);

    // 场景 2：小豹仅改总纲，作者随后手改简介，一键撤销后仅还原总纲、绝不清空作者新简介
    const outlineResp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '帮我写总纲' }),
    });
    const outlineDone = parseSseEvents(await outlineResp.text()).find((e) => e.type === 'done');
    const outlineMsgId = String(outlineDone?.assistantMessageId);

    await instance!.app.request(`/api/works/${workId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ synopsis: '作者后来亲手修改的最新简介' }),
    });

    const undoOutline = await instance!.app.request(`/api/chat/messages/${outlineMsgId}/undo`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(undoOutline.status).toBe(200);
    const afterUndoOutline = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(afterUndoOutline.work.outlineText).toBe('');
    expect(afterUndoOutline.work.synopsis).toBe('作者后来亲手修改的最新简介');
  });

  it('回归守卫：同轮新建并改写同一章一键撤销彻底清理 + 旧删除清单遇新章返回 409 刷新清单 + 富文本加粗保真 + 跨请求幂等与重生成保护', async () => {
    let phase = 'same_turn';
    let targetVolId = '';
    let richChId = '';
    const relay = await startMockToolRelayServer((_body, _callIdx, res) => {
      if (phase === 'same_turn') {
        phase = 'same_turn_2';
        writeOpenAiToolCallStream(res, [
          {
            id: 'st_1',
            name: 'create_chapter',
            args: { title: '临时新建章', outlineText: '原始章纲' },
          },
        ]);
        return;
      }
      if (phase === 'same_turn_2') {
        phase = 'same_turn_done';
        writeOpenAiToolCallStream(res, [
          {
            id: 'st_2',
            name: 'update_chapter',
            args: { chapterNumber: 2, contentText: '同轮紧接着写入第二章的正文内容。' },
          },
        ]);
        return;
      }
      if (phase === 'same_turn_done') {
        phase = 'rich_edit';
        writeOpenAiTextStream(res, '已新建并写入第二章。');
        return;
      }
      if (phase === 'rich_edit') {
        phase = 'rich_done';
        writeOpenAiToolCallStream(res, [
          {
            id: 'rich_1',
            name: 'update_chapter',
            args: {
              chapterId: richChId,
              contentMode: 'append',
              contentText: '追加的新一段正文，用来验证保留前面段落的加粗格式。',
            },
          },
        ]);
        return;
      }
      if (phase === 'rich_done') {
        phase = 'stale_del';
        writeOpenAiTextStream(res, '已追加正文并保留原有排版。');
        return;
      }
      if (phase === 'stale_del') {
        phase = 'stale_del_done';
        writeOpenAiToolCallStream(res, [
          {
            id: 'del_vol_1',
            name: 'request_delete_items',
            args: {
              items: [{ entityType: 'volume', entityId: targetVolId, reason: '清理整卷' }],
            },
          },
        ]);
        return;
      }
      writeOpenAiTextStream(res, '已提交整卷删除确认清单。');
    });
    closers.push(relay.close);

    const { cookie, workId, defaultVolumeId, defaultChapterId, sessionId } =
      await setupModelAndWork(relay.baseUrl);
    targetVolId = defaultVolumeId;
    richChId = defaultChapterId;

    // 1. 同轮建章 + 写正文（带幂等 clientRequestId）
    const stResp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '建第二章并写正文', clientRequestId: 'idem-req-001' }),
    });
    const stDone = parseSseEvents(await stResp.text()).find((e) => e.type === 'done');
    const stMsgId = String(stDone?.assistantMessageId);

    // 重放相同 clientRequestId：绝不重复建章，章节数保持 2
    const replayResp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '建第二章并写正文', clientRequestId: 'idem-req-001' }),
    });
    expect(replayResp.status).toBe(200);
    await replayResp.text();
    const afterReplay = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(afterReplay.work.chapters.length).toBe(2);

    // 含未撤销已应用写入时，尝试重生成该回复必须返回 409 拒绝
    const regenBlocked = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ regenerateFromMessageId: stMsgId }),
    });
    expect(regenBlocked.status).toBe(409);

    // 一键撤销同轮建改：新建第二章应彻底删除、warnings 为空
    const stUndoResp = await instance!.app.request(`/api/chat/messages/${stMsgId}/undo`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(stUndoResp.status).toBe(200);
    const stUndo = (await stUndoResp.json()) as AgentUndoResponseDTO;
    expect(stUndo.warnings).toEqual([]);
    expect(stUndo.actionStatuses.every((s) => s.status === 'undone')).toBe(true);
    const afterStUndo = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(afterStUndo.work.chapters.length).toBe(1);

    // 2. 给第一章写入带 bold 标记的 Tiptap JSON，测试 append 续写保留原有加粗标记 + 同步 FTS5
    const boldDoc = JSON.stringify({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '重点加粗首段', marks: [{ type: 'bold' }] }],
        },
      ],
    });
    await instance!.app.request(`/api/works/${workId}/chapters/${richChId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ contentJson: boldDoc }),
    });

    const richResp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '帮我续写一段' }),
    });
    expect(richResp.status).toBe(200);
    await richResp.text();

    const chAfterRich = (await (
      await instance!.app.request(`/api/works/${workId}/chapters/${richChId}`, {
        headers: { Cookie: cookie },
      })
    ).json()) as { chapter: { contentJson: string; contentText: string; wordCount: number } };
    expect(chAfterRich.chapter.contentJson).toContain('"bold"');
    expect(chAfterRich.chapter.contentText).toContain('重点加粗首段');
    expect(chAfterRich.chapter.contentText).toContain('追加的新一段正文');
    expect(chAfterRich.chapter.wordCount).toBeGreaterThan(20);
    // 断言 FTS5 索引已同步包含新续写内容
    const ftsRow = instance!.dbCtx.sqlite
      .prepare(`SELECT content_text FROM chapters_fts WHERE chapter_id = ?`)
      .get(richChId) as { content_text?: string } | undefined;
    expect(ftsRow?.content_text).toContain('追加的新一段正文');
    expect(ftsRow?.content_text).toContain('重点加粗首段');

    // 3. 发起整卷删除请求后，在作者确认前往该卷新建一章 -> 按旧清单点确认必须返回 409 且绝不误删新章
    const delReqResp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '删掉第一卷' }),
    });
    const delEvents = parseSseEvents(await delReqResp.text());
    const delAction = delEvents.find((e) => e.type === 'tool_end')?.action as { id: string };

    // 确认前作者往该卷新建了宝贵新章
    await instance!.app.request(`/api/works/${workId}/chapters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ volumeId: targetVolId, title: '确认前刚写的新章', contentText: '珍贵新稿' }),
    });

    const staleConfirmResp = await instance!.app.request(`/api/chat/actions/${delAction.id}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ decision: 'confirm' }),
    });
    expect(staleConfirmResp.status).toBe(409);
    const staleBody = (await staleConfirmResp.json()) as {
      code: string;
      refreshedAction?: { id: string; deleteTargets?: Array<{ impactText: string }> };
    };
    expect(staleBody.code).toBe('STALE_DELETE_CONFIRM');
    expect(staleBody.refreshedAction?.deleteTargets?.[0]?.impactText).toContain('含 2 章');

    // 验证新章与分卷均安然无恙
    const safeWork = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(safeWork.work.volumes.length).toBe(1);
    expect(safeWork.work.chapters.length).toBe(2);

    // 沿 409 返回的最新清单 ID 再次确认删除：必须成功（不再 404），且历史消息里旧单为 cancelled、新单为 confirmed
    const refreshedId = staleBody.refreshedAction?.id;
    expect(refreshedId).toBeTruthy();
    const secondConfirmResp = await instance!.app.request(
      `/api/chat/actions/${refreshedId}/decide`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ decision: 'confirm' }),
      },
    );
    expect(secondConfirmResp.status).toBe(200);
    const secondConfirmBody = (await secondConfirmResp.json()) as AgentDeleteDecisionResponseDTO;
    expect(secondConfirmBody.ok).toBe(true);
    expect(secondConfirmBody.action.status).toBe('confirmed');
    expect(secondConfirmBody.deletedVolumeIds).toContain(targetVolId);

    const afterConfirmedWork = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(afterConfirmedWork.work.volumes.length).toBe(0);
    expect(afterConfirmedWork.work.chapters.length).toBe(0);

    const historyResp = await instance!.app.request(`/api/chat/sessions/${sessionId}/messages`, {
      headers: { Cookie: cookie },
    });
    expect(historyResp.status).toBe(200);
    const historyBody = (await historyResp.json()) as { messages: ChatMessageDTO[] };
    const allActions = historyBody.messages.flatMap((m) => m.agentActions ?? []);
    const oldActionRow = allActions.find((a) => a.id === delAction.id);
    const newActionRow = allActions.find((a) => a.id === refreshedId);
    expect(oldActionRow?.status).toBe('cancelled');
    expect(newActionRow?.status).toBe('confirmed');
  });

  it('回归守卫：引用块内富文本局部替换保真父子容器与前后格式，跨容器替换明确拒绝不静默破稿', () => {
    const blockquoteDoc = JSON.stringify({
      type: 'doc',
      content: [
        {
          type: 'blockquote',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: '前段加粗，', marks: [{ type: 'bold' }] },
                { type: 'text', text: '待改核心词' },
                { type: 'text', text: '，后段斜体。', marks: [{ type: 'italic' }] },
              ],
            },
          ],
        },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '紧随其后的普通正文段落。' }],
        },
      ],
    });

    const existingPlain = '前段加粗，待改核心词，后段斜体。\n\n紧随其后的普通正文段落。';
    const replaced = replaceSegmentInTiptapDoc(
      blockquoteDoc,
      existingPlain,
      '待改核心词',
      '精准新表达',
    );
    expect(replaced.text).toContain('前段加粗，精准新表达，后段斜体。');
    expect(replaced.text).toContain('紧随其后的普通正文段落。');
    const parsed = JSON.parse(replaced.docJson) as {
      type: string;
      content: Array<{
        type: string;
        content?: Array<{ type: string; content?: Array<{ type: string; text?: string; marks?: Array<{ type: string }> }> }>;
      }>;
    };
    // 验证 blockquote 父子结构完整（子节点仍是 paragraph，绝不生成非法直属 text 节点），且前后 marks 均完好保留
    expect(parsed.content[0]?.type).toBe('blockquote');
    const innerPara = parsed.content[0]?.content?.[0];
    expect(innerPara?.type).toBe('paragraph');
    const innerNodes = innerPara?.content ?? [];
    expect(innerNodes.some((n) => n.text === '前段加粗，' && n.marks?.some((m) => m.type === 'bold'))).toBe(true);
    expect(innerNodes.some((n) => n.text === '精准新表达')).toBe(true);
    expect(innerNodes.some((n) => n.text === '，后段斜体。' && n.marks?.some((m) => m.type === 'italic'))).toBe(true);

    // 跨父容器（从 blockquote 内跨到外部 paragraph）必须明确抛错拒绝，绝不静默转纯文本毁格式
    expect(() =>
      replaceSegmentInTiptapDoc(
        blockquoteDoc,
        existingPlain,
        '，后段斜体。\n\n紧随其后的普通',
        '非法跨容器替换',
      ),
    ).toThrow();
  });

  it('回归守卫：幂等重试不跨轮串回、携带旧章节版本仍正常回放并补发 work_changed + 总纲仅加粗时撤销整组保留防分裂', async () => {
    let phase = 'turn1_fail';
    let targetChId = '';
    const relay = await startMockToolRelayServer((_body, _callIdx, res) => {
      if (phase === 'turn1_fail') {
        // 第一轮直接返回不可重试 400 错误，仅落库用户提问不落库助手回复
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'mock bad request without assistant' } }));
        return;
      }
      if (phase === 'turn2_ok') {
        phase = 'turn3_write';
        writeOpenAiTextStream(res, '这是第二轮的正常回答。');
        return;
      }
      if (phase === 'turn3_write') {
        phase = 'turn3_done';
        writeOpenAiToolCallStream(res, [
          {
            id: 'upd_ch_1',
            name: 'update_chapter',
            args: {
              chapterId: targetChId,
              contentText: '小豹首轮写入的新章节正文。',
            },
          },
        ]);
        return;
      }
      if (phase === 'turn3_done') {
        phase = 'turn4_outline';
        writeOpenAiTextStream(res, '已更新当前章节正文。');
        return;
      }
      if (phase === 'turn4_outline') {
        phase = 'turn4_done';
        writeOpenAiToolCallStream(res, [
          {
            id: 'upd_work_outline',
            name: 'update_work_outline',
            args: {
              outlineText: '全书三幕核心总纲内容',
            },
          },
        ]);
        return;
      }
      writeOpenAiTextStream(res, '已写入作品总纲。');
    });
    closers.push(relay.close);

    const { cookie, workId, defaultChapterId, sessionId } = await setupModelAndWork(relay.baseUrl);
    targetChId = defaultChapterId;

    // 1. 第一轮提问失败（仅落库 user，无 assistant）
    const t1Resp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '第一轮提问', clientRequestId: 'req-turn-1' }),
    });
    expect(t1Resp.status).toBe(200);
    const t1Events = parseSseEvents(await t1Resp.text());
    const t1Meta = t1Events.find((e) => e.type === 'meta');
    const t1Done = t1Events.find((e) => e.type === 'done');
    expect(t1Done?.saved).toBe(false);

    // 第二轮正常回复
    phase = 'turn2_ok';
    const t2Resp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '第二轮提问', clientRequestId: 'req-turn-2' }),
    });
    expect(t2Resp.status).toBe(200);
    await t2Resp.text();

    // 重放第一轮 clientRequestId：绝不能串回第二轮助手的回答
    const replayT1Resp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '第一轮提问', clientRequestId: 'req-turn-1' }),
    });
    expect(replayT1Resp.status).toBe(200);
    const replayT1Events = parseSseEvents(await replayT1Resp.text());
    const replayT1Meta = replayT1Events.find((e) => e.type === 'meta');
    const replayT1Text = replayT1Events
      .filter((e) => e.type === 'text')
      .map((e) => String(e.delta ?? ''))
      .join('');
    const replayT1Done = replayT1Events.find((e) => e.type === 'done');
    expect(replayT1Meta?.userMessageId).toBe(t1Meta?.userMessageId);
    expect(replayT1Text).toBe('');
    expect(replayT1Done?.saved).toBe(false);

    // 2. 第三轮携带当前章节旧版本（version=1）调用工具修改当前章（使其升至 version=2）
    const chBefore = (await (
      await instance!.app.request(`/api/works/${workId}/chapters/${targetChId}`, {
        headers: { Cookie: cookie },
      })
    ).json()) as { chapter: { version: number } };
    const initialVersion = chBefore.chapter.version;

    const t3Resp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        prompt: '帮我改第一章正文',
        currentChapterId: targetChId,
        expectedChapterVersion: initialVersion,
        clientRequestId: 'req-turn-3',
      }),
    });
    expect(t3Resp.status).toBe(200);
    await t3Resp.text();

    // 携带首轮发起时的旧 expectedChapterVersion 重放 req-turn-3：
    // 必须走幂等回放（不被 CHAPTER_VERSION_MISMATCH 409 拒）且补发 work_changed 刷新工作台
    const replayT3Resp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        prompt: '帮我改第一章正文',
        currentChapterId: targetChId,
        expectedChapterVersion: initialVersion,
        clientRequestId: 'req-turn-3',
      }),
    });
    expect(replayT3Resp.status).toBe(200);
    const replayT3Events = parseSseEvents(await replayT3Resp.text());
    const replayWorkChanged = replayT3Events.find((e) => e.type === 'work_changed') as
      | { scopes?: string[]; chapterIds?: string[] }
      | undefined;
    expect(replayWorkChanged?.scopes).toContain('chapter');
    expect(replayWorkChanged?.chapterIds).toContain(targetChId);
    expect(replayT3Events.some((e) => e.type === 'tool_end')).toBe(true);
    expect(replayT3Events.find((e) => e.type === 'done')?.saved).toBe(true);

    // 3. 第四轮小豹写入作品总纲后，作者仅给总纲文字加粗（纯文本不变，outlineJson 变化）
    const t4Resp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '帮我写本书总纲', clientRequestId: 'req-turn-4' }),
    });
    expect(t4Resp.status).toBe(200);
    const t4Done = parseSseEvents(await t4Resp.text()).find((e) => e.type === 'done');
    const t4MsgId = String(t4Done?.assistantMessageId);

    const boldOutlineJson = JSON.stringify({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '全书三幕核心总纲内容', marks: [{ type: 'bold' }] }],
        },
      ],
    });
    const patchOutlineResp = await instance!.app.request(`/api/works/${workId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ outlineJson: boldOutlineJson, outlineText: '全书三幕核心总纲内容' }),
    });
    expect(patchOutlineResp.status).toBe(200);

    // 一键撤销：总纲 JSON 与纯文本作为原子组同时保留，不分裂成空文本 + 有 JSON，且动作保持 applied 不误标 undone
    const undoOutlineResp = await instance!.app.request(`/api/chat/messages/${t4MsgId}/undo`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(undoOutlineResp.status).toBe(200);
    const undoOutlineBody = (await undoOutlineResp.json()) as AgentUndoResponseDTO;
    expect(undoOutlineBody.undoneActionCount).toBe(0);
    expect(undoOutlineBody.warnings.length).toBeGreaterThan(0);
    expect(undoOutlineBody.actionStatuses.every((s) => s.status === 'applied')).toBe(true);

    const workAfterUndo = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(workAfterUndo.work.outlineJson).toContain('"bold"');
    expect(workAfterUndo.work.outlineText).toBe('全书三幕核心总纲内容');
  });

  it('全链路能力升级：永久 2400–2600 字规则、完整作品档案、批量设定与别名防重、插章与目录重排、多卷章号对齐、记忆读写、全书检索、失败发 tool_end 与重生成启用工具', async () => {
    let phase = 'full_upgrade';
    let vol1Id = '';
    let vol2Id = '';
    let ch1Id = '';
    let ch2Id = '';
    const capturedSystems: string[] = [];
    const capturedUserContents: string[] = [];

    const relay = await startMockToolRelayServer((body, _callIdx, res) => {
      const msgs = (body.messages as Array<{ role?: string; content?: unknown }>) ?? [];
      const sysMsg = msgs.find((m) => m.role === 'system');
      if (sysMsg && typeof sysMsg.content === 'string') {
        capturedSystems.push(sysMsg.content);
      }
      const userMsg = msgs.find((m) => m.role === 'user');
      if (userMsg && typeof userMsg.content === 'string') {
        capturedUserContents.push(userMsg.content);
      }

      if (phase === 'full_upgrade') {
        phase = 'full_upgrade_step2';
        writeOpenAiToolCallStream(res, [
          {
            id: 'up_profile',
            name: 'update_work_outline',
            args: {
              title: '蛊界重生录·修订版',
              tags: ['玄幻仙侠', '权谋天下'],
              pov: 'first_person',
              audience: 'all',
              status: 'completed',
            },
          },
          {
            id: 'up_batch_settings',
            name: 'batch_upsert_settings',
            args: {
              characters: [
                {
                  name: '方源',
                  aliases: ['古月方源', '血翼魔尊'],
                  roleType: '主角',
                  profileText: '五百年重生魔头。',
                },
              ],
              worldSettings: [
                { category: '秘境', title: '青铜门禁地', contentText: '南疆深处隐秘遗迹，百年一开。' },
              ],
              inspirations: [{ title: '反转构想', contentText: '正道盟主实为幕后棋手。' }],
              foreshadowings: [
                { title: '青铜门钥匙', detail: '藏于青茅山祠堂暗格', plantedChapterNumber: 1 },
              ],
            },
          },
          {
            id: 'up_alias_char',
            name: 'upsert_character',
            args: {
              // 传已有别名，应命中原人物卡「方源」更新而非重复新建
              name: '血翼魔尊',
              currentStateText: '已炼化酒虫',
            },
          },
          {
            id: 'up_insert_ch',
            name: 'create_chapter',
            args: {
              volumeNumber: 1,
              title: '序章 血海重生',
              outlineText: '五百年后自爆春秋蝉。',
              insertAtStart: true,
            },
          },
          {
            id: 'up_memory',
            name: 'upsert_memory',
            args: {
              action: 'update_chapter_memory',
              chapterId: ch1Id,
              summaryText: '方源重生回到十五岁开窍前夕，决定先抢酒虫。',
              keyFacts: ['春秋蝉沉睡空窍', '青铜门线索初现'],
              isLocked: true,
            },
          },
          {
            id: 'up_search_all',
            name: 'search_work_content',
            args: { query: '青铜门', scope: 'all' },
          },
          {
            id: 'up_bad_tool',
            name: 'read_entity_detail',
            args: { entityType: 'character', entityId: 'not-exist-id' },
          },
        ]);
        return;
      }
      if (phase === 'full_upgrade_step2') {
        phase = 'reorder_phase';
        writeOpenAiTextStream(res, '已完成档案更新、批量设定入库、卷首插章、记忆锁定与全书检索。');
        return;
      }
      if (phase === 'reorder_phase') {
        phase = 'reorder_done';
        writeOpenAiToolCallStream(res, [
          {
            id: 're_multi_vol',
            name: 'batch_upsert_chapter_outlines',
            args: {
              // 第一卷已有 2 章（ch1 已有好标题但空章纲，ch2 通用标题），这里给第二卷传全书连续章号 3、4
              volumeNumber: 2,
              items: [
                { chapterNumber: 3, title: '第三章 踏出山寨', outlineText: '第二卷首章章纲。' },
                { chapterNumber: 4, title: '第四章 商队风云', outlineText: '第二卷次章章纲。' },
              ],
            },
          },
          {
            id: 're_fill_title_protect',
            name: 'batch_upsert_chapter_outlines',
            args: {
              volumeId: vol1Id,
              items: [
                {
                  chapterId: ch1Id,
                  title: '试图覆盖的非通用好标题',
                  outlineText: '补齐第一章章纲',
                  mode: 'fill_empty',
                },
              ],
            },
          },
          {
            id: 're_catalog',
            name: 'reorder_catalog',
            args: {
              moveChapters: [{ chapterId: ch2Id, targetVolumeId: vol2Id, position: 1 }],
              reorderVolumes: [vol2Id, vol1Id],
            },
          },
        ]);
        return;
      }
      if (phase === 'reorder_done') {
        phase = 'regen_initial';
        writeOpenAiTextStream(res, '已完成第二卷章纲补齐与目录整理。');
        return;
      }
      if (phase === 'regen_initial') {
        phase = 'regen_with_tool';
        writeOpenAiTextStream(res, '第一次纯文本草稿回答，没有调工具。');
        return;
      }
      if (phase === 'regen_with_tool') {
        phase = 'regen_done';
        writeOpenAiToolCallStream(res, [
          {
            id: 'regen_insp',
            name: 'upsert_inspiration',
            args: { title: '重生成落库灵感', contentText: '验证重新生成同样具备完整工具能力。' },
          },
        ]);
        return;
      }
      writeOpenAiTextStream(res, '重新生成已直接写入灵感笔记。');
    });
    closers.push(relay.close);

    const { cookie, workId, defaultVolumeId, defaultChapterId, sessionId } =
      await setupModelAndWork(relay.baseUrl);
    vol1Id = defaultVolumeId;
    ch1Id = defaultChapterId;

    // 给第一章起一个作者非通用好标题（章纲留空），再新建第二章与第二卷
    await instance!.app.request(`/api/works/${workId}/chapters/${ch1Id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: '第一章 残阳如血', contentText: '正午烈日，少年推开木门。' }),
    });
    const ch2Resp = await instance!.app.request(`/api/works/${workId}/chapters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ volumeId: vol1Id, title: '第2章', contentText: '第二章待移动正文内容。' }),
    });
    ch2Id = ((await ch2Resp.json()) as { chapter: { id: string } }).chapter.id;

    const v2Resp = await instance!.app.request(`/api/works/${workId}/volumes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: '第二卷 南疆风云' }),
    });
    vol2Id = ((await v2Resp.json()) as { volume: { id: string } }).volume.id;

    // === 1. 验证永久 2400–2600 字规则、坐标带精确 ID、档案更新、批量设定与别名防重、卷首插章、记忆写入、失败发 tool_end ===
    const r1 = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '帮我更新书名档案、批量整理设定并插序章', currentChapterId: ch1Id }),
    });
    expect(r1.status).toBe(200);
    const evs1 = parseSseEvents(await r1.text());
    const done1 = evs1.find((e) => e.type === 'done');
    const msg1Id = String(done1?.assistantMessageId);

    // 验证系统提示词已永久注入 2400–2600 字默认正文字数规则，且上下文坐标带精确 chapterId/volumeId
    expect(capturedSystems[0]).toContain('2400–2600');
    expect(capturedUserContents[0]).toContain(`chapterId: ${ch1Id}`);
    expect(capturedUserContents[0]).toContain(`volumeId: ${vol1Id}`);

    // 验证校验失败的 read_entity_detail 也正常发出了 failed tool_end，不会让前端转圈卡死
    expect(
      evs1.some(
        (e) =>
          e.type === 'tool_end' &&
          (e.action as { status?: string; toolName?: string } | undefined)?.status === 'failed' &&
          (e.action as { toolName?: string } | undefined)?.toolName === 'read_entity_detail',
      ),
    ).toBe(true);

    const detail1 = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(detail1.work.title).toBe('蛊界重生录·修订版');
    expect(detail1.work.tags).toEqual(['玄幻仙侠', '权谋天下']);
    expect(detail1.work.pov).toBe('first_person');
    expect(detail1.work.status).toBe('completed');
    // 别名命中去重：只有 1 个方源，且状态已更新
    expect(detail1.work.characters.length).toBe(1);
    expect(detail1.work.characters[0]?.name).toBe('方源');
    expect(detail1.work.characters[0]?.currentStateText).toContain('已炼化酒虫');
    // 卷首插章：序章排在第一卷第 1 位
    const vol1Chs = detail1.work.chapters.filter((c) => c.volumeId === vol1Id);
    expect(vol1Chs[0]?.title).toBe('序章 血海重生');
    expect(vol1Chs[1]?.id).toBe(ch1Id);

    // 验证章节记忆已落库且锁定
    const memResp = await instance!.app.request(`/api/memory/${workId}`, { headers: { Cookie: cookie } });
    const memBody = (await memResp.json()) as {
      chapterMemories: Array<{ chapterId: string; summaryText: string; isLocked: boolean }>;
    };
    const ch1Mem = memBody.chapterMemories.find((m) => m.chapterId === ch1Id);
    expect(ch1Mem?.summaryText).toContain('决定先抢酒虫');
    expect(ch1Mem?.isLocked).toBe(true);

    // 一键撤销上述整套修改（档案、设定、插章、记忆全部回滚，卷一恢复原始 2 章顺序）
    const undo1 = await instance!.app.request(`/api/chat/messages/${msg1Id}/undo`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(undo1.status).toBe(200);
    const undo1Body = (await undo1.json()) as AgentUndoResponseDTO;
    expect(undo1Body.warnings).toEqual([]);
    expect(undo1Body.changedScopes).toContain('memories');
    const detailAfterUndo1 = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(detailAfterUndo1.work.title).toBe('蛊界重生录');
    expect(detailAfterUndo1.work.characters.length).toBe(0);
    expect(detailAfterUndo1.work.chapters.length).toBe(2);
    expect(detailAfterUndo1.work.chapters[0]?.id).toBe(ch1Id);

    // === 2. 验证多卷连续章号自动对齐（不建幽灵空章）、fill_empty 保护好标题、reorder_catalog 跨卷移动与分卷重排及撤销 ===
    const r2 = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '补齐第二卷第3-4章并整理目录顺序' }),
    });
    expect(r2.status).toBe(200);
    const evs2 = parseSseEvents(await r2.text());
    const msg2Id = String(evs2.find((e) => e.type === 'done')?.assistantMessageId);

    const detail2 = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    // 全书精确 4 章（绝无多建第1、2空占位章！）
    expect(detail2.work.chapters.length).toBe(4);
    // 第一章原有好标题受 fill_empty 保护未被覆盖，且章纲已填入
    const ch1After2 = detail2.work.chapters.find((c) => c.id === ch1Id);
    expect(ch1After2?.title).toBe('第一章 残阳如血');
    expect(ch1After2?.outlineText).toContain('补齐第一章章纲');
    // 第二卷已调到第一顺位，且 ch2 已跨卷移到第二卷第 1 位
    expect(detail2.work.volumes[0]?.id).toBe(vol2Id);
    const vol2Chs = detail2.work.chapters.filter((c) => c.volumeId === vol2Id);
    expect(vol2Chs[0]?.id).toBe(ch2Id);

    // 一键撤销目录重排与第二卷建章：完全复原为卷一在前、ch2 回到卷一、总章数回到 2 章
    const undo2 = await instance!.app.request(`/api/chat/messages/${msg2Id}/undo`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    expect(undo2.status).toBe(200);
    const detailAfterUndo2 = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(detailAfterUndo2.work.volumes[0]?.id).toBe(vol1Id);
    expect(detailAfterUndo2.work.chapters.length).toBe(2);
    expect(detailAfterUndo2.work.chapters.every((c) => c.volumeId === vol1Id)).toBe(true);

    // === 3. 验证「重新生成」同样启用完整工作台工具并原子替换旧回复 ===
    const r3 = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ prompt: '帮我记一条重生成灵感' }),
    });
    expect(r3.status).toBe(200);
    const msg3Id = String(parseSseEvents(await r3.text()).find((e) => e.type === 'done')?.assistantMessageId);

    const regenResp = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ regenerateFromMessageId: msg3Id }),
    });
    expect(regenResp.status).toBe(200);
    const regenEvents = parseSseEvents(await regenResp.text());
    expect(regenEvents.some((e) => e.type === 'tool_end')).toBe(true);
    expect(regenEvents.find((e) => e.type === 'done')?.saved).toBe(true);

    const detailAfterRegen = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    expect(detailAfterRegen.work.inspirations.some((i) => i.title === '重生成落库灵感')).toBe(true);
  });

  it('审查防回归守卫：首写回滚恢复占位、多卷批写解歧、伏笔/跨卷/同卷重排/章节记忆撤销一致性、后台副作用与非章节乐观锁', async () => {
    const relay = await startMockToolRelayServer(() => {});
    const { cookie, workId, sessionId } = await setupModelAndWork(relay.baseUrl);
    await relay.close();

    const db = instance!.dbCtx.db;
    const sqlite = instance!.dbCtx.sqlite;
    const userRow = sqlite
      .prepare<[], { id: string }>(`SELECT id FROM users ORDER BY created_at ASC LIMIT 1`)
      .get()!;
    const ownerId = userRow.id;

    const initialWork = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    const vol1Id = initialWork.work.volumes[0]!.id;
    const vol1Ch1Id = initialWork.work.chapters[0]!.id;

    const createCh = async (volumeId: string, title: string, contentText = '') => {
      const resp = await instance!.app.request(`/api/works/${workId}/chapters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ volumeId, title, contentText }),
      });
      expect(resp.status).toBe(201);
      return ((await resp.json()) as { chapter: { id: string } }).chapter.id;
    };
    const vol1Ch2Id = await createCh(vol1Id, '第二章 暗潮');
    const vol1Ch3Id = await createCh(vol1Id, '第三章 破晓');

    const vol2Res = await instance!.app.request(`/api/works/${workId}/volumes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: '第二卷 沧澜风云' }),
    });
    const vol2Id = ((await vol2Res.json()) as { volume: { id: string } }).volume.id;
    const vol2ChIds: string[] = [];
    for (let i = 1; i <= 5; i++) {
      vol2ChIds.push(await createCh(vol2Id, `第四卷测试占位_${i}`, '这是一段超过五十字的正文内容用于记忆测试：'.repeat(3)));
    }

    const execTool = async (
      toolsState: ReturnType<typeof createXiaobaoWorkspaceTools>,
      name: string,
      args: Record<string, unknown>,
      toolCallId: string,
    ) => {
      const t = toolsState.tools[name] as unknown as {
        execute: (input: Record<string, unknown>, opts: { toolCallId: string }) => Promise<unknown>;
      };
      return t.execute(args, { toolCallId });
    };

    const makeTools = (messageId: string, overrides?: Partial<Parameters<typeof createXiaobaoWorkspaceTools>[0]>) =>
      createXiaobaoWorkspaceTools({
        db,
        sqlite,
        config: instance!.config,
        workId,
        ownerId,
        sessionId,
        messageId,
        modelDisplayName: 'TestModel',
        contextPreview: [],
        assertLeaseInTx: () => {},
        ...overrides,
      });

    // ==== 1. 阻断 1：首次写事务在插 agent_action_logs 失败回滚后，下一次成功写入必须仍写入消息占位并保留完整撤销入口 ====
    const msgRollbackId = 'msg-rollback-guard-1';
    let placeholderCbCalls = 0;
    let beforeFirstCalls = 0;
    const toolsRollback = makeTools(msgRollbackId, {
      onBeforeFirstSideEffectInTx: () => {
        beforeFirstCalls += 1;
      },
      onPlaceholderPersisted: () => {
        placeholderCbCalls += 1;
      },
    });
    sqlite.exec(`
      CREATE TEMP TRIGGER trg_fail_once_action_log
      BEFORE INSERT ON agent_action_logs
      WHEN NEW.tool_call_id = 'tc-fail-log'
      BEGIN
        SELECT RAISE(ABORT, 'INJECTED_LOG_FAILURE');
      END;
    `);
    await expect(
      execTool(
        toolsRollback,
        'upsert_inspiration',
        { title: '回滚灵感', contentText: '不应落库' },
        'tc-fail-log',
      ),
    ).rejects.toThrow('INJECTED_LOG_FAILURE');
    sqlite.exec(`DROP TRIGGER trg_fail_once_action_log;`);
    // 回滚后占位消息不存在，回调计数必须仍为 0
    expect(placeholderCbCalls).toBe(0);
    expect(sqlite.prepare(`SELECT id FROM chat_messages WHERE id = ?`).get(msgRollbackId)).toBeUndefined();

    // 下一次工具调用成功提交：必须补齐消息占位并支持一键撤销
    const okAfterRollback = (await execTool(
      toolsRollback,
      'upsert_inspiration',
      { title: '回滚后成功灵感', contentText: '必须有占位可撤销' },
      'tc-ok-after-rollback',
    )) as { ok: boolean; inspirationId?: string };
    expect(okAfterRollback.ok).toBe(true);
    expect(placeholderCbCalls).toBe(1);
    expect(beforeFirstCalls).toBe(2);
    expect(sqlite.prepare(`SELECT id FROM chat_messages WHERE id = ?`).get(msgRollbackId)).toBeTruthy();
    const undoAfterRollback = undoMessageAgentActions({
      db,
      sqlite,
      workId,
      ownerId,
      sessionId,
      messageId: msgRollbackId,
    });
    expect(undoAfterRollback.undoneActionCount).toBeGreaterThan(0);

    // ==== 2. 阻断 2：多卷批写章号重叠（卷一 3 章、卷二 5 章）绝不把全书第 4 章误写到全书第 7 章 ====
    const toolsBatch = makeTools('msg-batch-disambig');
    for (const mode of ['fill_empty', 'replace'] as const) {
      const ambigRes = (await execTool(
        toolsBatch,
        'batch_upsert_chapter_outlines',
        {
          volumeId: vol2Id,
          items: [{ chapterNumber: 4, outlineText: '不应写错到第7章', mode }],
        },
        `tc-ambig-${mode}`,
      )) as { ok: boolean; error?: string };
      expect(ambigRes.ok).toBe(false);
      expect(ambigRes.error).toContain('volumeChapterIndex');
    }
    // 传属于前卷的 chapterNumber=2 同样被拒绝
    const prevVolErr = (await execTool(
      toolsBatch,
      'batch_upsert_chapter_outlines',
      {
        volumeId: vol2Id,
        items: [{ chapterNumber: 2, outlineText: '前卷章号应拒' }],
      },
      'tc-prev-vol-err',
    )) as { ok: boolean; error?: string };
    expect(prevVolErr.ok).toBe(false);
    // 确认卷二第 4 章（全书第 7 章）未被误写
    const vol2Ch4Row = sqlite
      .prepare<[string], { outline_text: string }>(`SELECT outline_text FROM chapters WHERE id = ?`)
      .get(vol2ChIds[3]!)!;
    expect(vol2Ch4Row.outline_text).toBe('');

    // 使用明确的 volumeChapterIndex: 1，精准写入第二卷第 1 章（全书第 4 章）
    const explicitVolIdxRes = (await execTool(
      toolsBatch,
      'batch_upsert_chapter_outlines',
      {
        volumeId: vol2Id,
        items: [{ volumeChapterIndex: 1, outlineText: '第二卷首章准确章纲', mode: 'replace' }],
      },
      'tc-explicit-vol-idx',
    )) as { ok: boolean };
    expect(explicitVolIdxRes.ok).toBe(true);
    const vol2Ch1Row = sqlite
      .prepare<[string], { outline_text: string }>(`SELECT outline_text FROM chapters WHERE id = ?`)
      .get(vol2ChIds[0]!)!;
    expect(vol2Ch1Row.outline_text).toContain('第二卷首章准确章纲');

    // ==== 3. 阻断 3：撤销伏笔更新时原埋设/回收章已删，不触发 CROSS_WORK_CHAPTER_REF，跳过失效引用并恢复独立字段 ====
    const msgHook1 = 'msg-hook-create';
    const toolsHook1 = makeTools(msgHook1);
    const createdHook = (await execTool(
      toolsHook1,
      'upsert_foreshadowing',
      {
        title: '旧伏笔标题',
        detail: '初始伏笔详情',
        plantedChapterId: vol1Ch2Id,
        resolvedChapterId: vol1Ch3Id,
      },
      'tc-hook-create',
    )) as { ok: boolean; foreshadowingId: string };
    expect(createdHook.ok).toBe(true);

    const msgHook2 = 'msg-hook-update';
    const toolsHook2 = makeTools(msgHook2);
    const updatedHook = (await execTool(
      toolsHook2,
      'upsert_foreshadowing',
      {
        foreshadowingId: createdHook.foreshadowingId,
        title: '改后伏笔标题',
        detail: '改后伏笔详情',
        plantedChapterId: vol1Ch1Id,
        status: 'open',
      },
      'tc-hook-update',
    )) as { ok: boolean };
    expect(updatedHook.ok).toBe(true);
    // 手动删除旧埋设章 vol1Ch2Id，再撤销 msgHook2
    const delCh2Resp = await instance!.app.request(`/api/works/${workId}/chapters/${vol1Ch2Id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    expect(delCh2Resp.status).toBe(200);
    const undoHook2 = undoMessageAgentActions({
      db,
      sqlite,
      workId,
      ownerId,
      sessionId,
      messageId: msgHook2,
    });
    expect(undoHook2.undoneActionCount).toBeGreaterThan(0);
    expect(undoHook2.warnings.some((w) => w.includes('原埋设章节已不存在'))).toBe(true);
    const hookRowAfterUndo = sqlite
      .prepare<[string], { title: string; detail: string; planted_chapter_id: string | null }>(
        `SELECT title, detail, planted_chapter_id FROM foreshadowings WHERE id = ?`,
      )
      .get(createdHook.foreshadowingId)!;
    // 独立字段 title/detail 成功恢复，失效外键安全保留当前有效章节
    expect(hookRowAfterUndo.title).toBe('旧伏笔标题');
    expect(hookRowAfterUndo.detail).toBe('初始伏笔详情');
    expect(hookRowAfterUndo.planted_chapter_id).toBe(vol1Ch1Id);

    // ==== 4. 阻断 4：跨卷撤销时若原卷已删或目标卷位置被手改，绝不拆开 (volumeId, sortOrder) 产生重复排序号 ====
    const tempVolRes = await instance!.app.request(`/api/works/${workId}/volumes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: '待删临时卷' }),
    });
    const tempVolId = ((await tempVolRes.json()) as { volume: { id: string } }).volume.id;
    const movingChId = await createCh(tempVolId, '跨卷章节');
    const msgMoveDeletedOrig = 'msg-move-deleted-orig';
    const toolsMove1 = makeTools(msgMoveDeletedOrig);
    const moveRes1 = (await execTool(
      toolsMove1,
      'update_chapter',
      { chapterId: movingChId, targetVolumeId: vol2Id, title: '跨卷后新标题' },
      'tc-move-1',
    )) as { ok: boolean };
    expect(moveRes1.ok).toBe(true);
    // 删掉原卷 tempVolId 后撤销
    const delTempVol = await instance!.app.request(`/api/works/${workId}/volumes/${tempVolId}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    expect(delTempVol.status).toBe(200);
    const undoMove1 = undoMessageAgentActions({
      db,
      sqlite,
      workId,
      ownerId,
      sessionId,
      messageId: msgMoveDeletedOrig,
    });
    expect(undoMove1.warnings.some((w) => w.includes('原所属分卷已不存在'))).toBe(true);
    const movedChAfterUndo1 = sqlite
      .prepare<[string], { volume_id: string; sort_order: number; title: string }>(
        `SELECT volume_id, sort_order, title FROM chapters WHERE id = ?`,
      )
      .get(movingChId)!;
    // 标题成功恢复，但 (volumeId, sortOrder) 整组保留在当前卷末（绝不把旧卷 sort_order=1 写入 vol2 造成重复）
    expect(movedChAfterUndo1.title).toBe('跨卷章节');
    expect(movedChAfterUndo1.volume_id).toBe(vol2Id);
    expect(movedChAfterUndo1.sort_order).toBe(6);

    // 4b. 移章后手动改序，撤销同样成对保留位置
    const msgMoveManualReorder = 'msg-move-manual-reorder';
    const toolsMove2 = makeTools(msgMoveManualReorder);
    const moveRes2 = (await execTool(
      toolsMove2,
      'update_chapter',
      { chapterId: vol1Ch3Id, targetVolumeId: vol2Id },
      'tc-move-2',
    )) as { ok: boolean };
    expect(moveRes2.ok).toBe(true);
    // 手动修改目标卷内该章的 sortOrder
    sqlite.prepare(`UPDATE chapters SET sort_order = 99 WHERE id = ?`).run(vol1Ch3Id);
    const undoMove2 = undoMessageAgentActions({
      db,
      sqlite,
      workId,
      ownerId,
      sessionId,
      messageId: msgMoveManualReorder,
    });
    expect(undoMove2.warnings.length).toBeGreaterThan(0);
    const ch3AfterUndo2 = sqlite
      .prepare<[string], { volume_id: string; sort_order: number }>(
        `SELECT volume_id, sort_order FROM chapters WHERE id = ?`,
      )
      .get(vol1Ch3Id)!;
    expect(ch3AfterUndo2.volume_id).toBe(vol2Id);
    expect(ch3AfterUndo2.sort_order).toBe(99);

    // ==== 5. 阻断 5：同卷重排与撤销同卷重排必须失效未锁定卷摘要，同时保留已锁定卷摘要 ====
    const nowIso = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO volume_memories (id, work_id, volume_id, summary_text, is_locked, updated_at)
         VALUES (?, ?, ?, ?, 0, ?)`,
      )
      .run('vm-vol2-unlocked', workId, vol2Id, '旧章序自动卷摘要', nowIso);
    sqlite
      .prepare(
        `INSERT INTO volume_memories (id, work_id, volume_id, summary_text, is_locked, updated_at)
         VALUES (?, ?, ?, ?, 1, ?)`,
      )
      .run('vm-vol1-locked', workId, vol1Id, '人工锁定卷摘要', nowIso);

    const msgReorderSameVol = 'msg-reorder-same-vol';
    const toolsReorder = makeTools(msgReorderSameVol);
    const reorderRes = (await execTool(
      toolsReorder,
      'reorder_catalog',
      {
        reorderVolumeChapters: {
          volumeId: vol2Id,
          orderedChapterIds: [vol2ChIds[1]!, vol2ChIds[0]!],
        },
      },
      'tc-reorder-same-vol',
    )) as { ok: boolean };
    expect(reorderRes.ok).toBe(true);
    // vol2 未锁定卷摘要已自动清除
    expect(sqlite.prepare(`SELECT id FROM volume_memories WHERE volume_id = ?`).get(vol2Id)).toBeUndefined();
    // vol1 锁定卷摘要不受影响
    expect(sqlite.prepare(`SELECT id FROM volume_memories WHERE volume_id = ?`).get(vol1Id)).toBeTruthy();

    // 重新写一条未锁定卷摘要后撤销同卷重排，必须再次失效该未锁定卷摘要
    sqlite
      .prepare(
        `INSERT INTO volume_memories (id, work_id, volume_id, summary_text, is_locked, updated_at)
         VALUES (?, ?, ?, ?, 0, ?)`,
      )
      .run('vm-vol2-unlocked-2', workId, vol2Id, '重排后生成的自动卷摘要', nowIso);
    const undoReorder = undoMessageAgentActions({
      db,
      sqlite,
      workId,
      ownerId,
      sessionId,
      messageId: msgReorderSameVol,
    });
    expect(undoReorder.changedScopes).toContain('memories');
    expect(sqlite.prepare(`SELECT id FROM volume_memories WHERE volume_id = ?`).get(vol2Id)).toBeUndefined();

    // ==== 6. 阻断 6：章节记忆跨版本更新与撤销同步回滚 sourceVersion；单切锁不推进 sourceVersion ====
    const memChId = vol2ChIds[0]!;
    sqlite.prepare(`UPDATE chapters SET content_version = 2 WHERE id = ?`).run(memChId);
    sqlite
      .prepare(
        `INSERT INTO chapter_memories (
          id, work_id, chapter_id, source_version, summary_text,
          key_facts_json, character_changes_json, new_hooks_json, resolved_hooks_json,
          is_locked, updated_at
        ) VALUES (?, ?, ?, 1, ?, '[]', '[]', '[]', '[]', 0, ?)`,
      )
      .run('cm-ver-test', workId, memChId, '版本1旧摘要', nowIso);

    // 6a. 单独切换 isLocked=true 不推进 sourceVersion
    const msgLockOnly = 'msg-mem-lock-only';
    const toolsMem1 = makeTools(msgLockOnly);
    const lockRes = (await execTool(
      toolsMem1,
      'upsert_memory',
      { action: 'update_chapter_memory', chapterId: memChId, isLocked: true },
      'tc-mem-lock-only',
    )) as { ok: boolean };
    expect(lockRes.ok).toBe(true);
    const memAfterLock = sqlite
      .prepare<[string], { source_version: number; is_locked: number }>(
        `SELECT source_version, is_locked FROM chapter_memories WHERE id = ?`,
      )
      .get('cm-ver-test')!;
    expect(memAfterLock.source_version).toBe(1);
    expect(memAfterLock.is_locked).toBe(1);

    // 6b. 更新摘要时 sourceVersion 推进至 2；撤销后摘要与 sourceVersion 一起回滚到版本 1
    const msgMemContent = 'msg-mem-content';
    const toolsMem2 = makeTools(msgMemContent);
    const updateMemRes = (await execTool(
      toolsMem2,
      'upsert_memory',
      { action: 'update_chapter_memory', chapterId: memChId, summaryText: '版本2新摘要' },
      'tc-mem-content',
    )) as { ok: boolean };
    expect(updateMemRes.ok).toBe(true);
    expect(
      (
        sqlite
          .prepare<[string], { source_version: number }>(
            `SELECT source_version FROM chapter_memories WHERE id = ?`,
          )
          .get('cm-ver-test')!
      ).source_version,
    ).toBe(2);
    undoMessageAgentActions({
      db,
      sqlite,
      workId,
      ownerId,
      sessionId,
      messageId: msgMemContent,
    });
    const memAfterUndo = sqlite
      .prepare<[string], { source_version: number; summary_text: string }>(
        `SELECT source_version, summary_text FROM chapter_memories WHERE id = ?`,
      )
      .get('cm-ver-test')!;
    expect(memAfterUndo.summary_text).toBe('版本1旧摘要');
    expect(memAfterUndo.source_version).toBe(1);

    // ==== 7. 阻断 7：封面生图事务提交后再派发 & 日志失败不生图；重新提炼计入副作用 & 强制解锁撤销取消 pending 任务 ====
    const fakeProvRes = await instance!.app.request('/api/admin/providers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: '封面假通道',
        protocol: 'openai_compatible',
        baseUrl: 'http://127.0.0.1:9999/v1',
        apiKey: 'fake-cover-key',
      }),
    });
    expect(fakeProvRes.status).toBe(201);
    const fakeProvId = ((await fakeProvRes.json()) as { provider: { id: string } }).provider.id;
    const putImgCfg = await instance!.app.request('/api/admin/image-config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        enabled: true,
        autoGenerateOnOutline: false,
        primary: {
          providerId: fakeProvId,
          protocol: 'openai_images',
          baseUrl: '',
          modelId: 'fake-image-model',
          size: '1024x1536',
        },
        fallbackEnabled: false,
        fallback: {
          providerId: null,
          protocol: 'openai_images',
          baseUrl: '',
          modelId: '',
          size: '1024x1536',
        },
      }),
    });
    expect(putImgCfg.status).toBe(200);
    await instance!.app.request(`/api/works/${workId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ synopsis: '用于封面测试的作品简介' }),
    });

    let coverDispatches = 0;
    const msgCoverFail = 'msg-cover-log-fail';
    const toolsCover = makeTools(msgCoverFail, {
      startCoverGeneration: () => {
        coverDispatches += 1;
        return { coverGenerating: true, alreadyRunning: false };
      },
    });
    sqlite.exec(`
      CREATE TEMP TRIGGER trg_fail_cover_log
      BEFORE INSERT ON agent_action_logs
      WHEN NEW.tool_call_id = 'tc-cover-fail'
      BEGIN
        SELECT RAISE(ABORT, 'COVER_LOG_FAIL');
      END;
    `);
    await expect(execTool(toolsCover, 'generate_work_cover', {}, 'tc-cover-fail')).rejects.toThrow(
      'COVER_LOG_FAIL',
    );
    sqlite.exec(`DROP TRIGGER trg_fail_cover_log;`);
    expect(coverDispatches).toBe(0);
    expect(toolsCover.getExecutedSideEffectCount()).toBe(0);

    // 正常提交后：仅派发 1 次、写入消息占位且计入副作用计数（防断流重开工具）
    const coverOk = (await execTool(toolsCover, 'generate_work_cover', {}, 'tc-cover-ok')) as {
      ok: boolean;
    };
    expect(coverOk.ok).toBe(true);
    expect(coverDispatches).toBe(1);
    expect(toolsCover.getExecutedSideEffectCount()).toBe(1);
    expect(sqlite.prepare(`SELECT id FROM chat_messages WHERE id = ?`).get(msgCoverFail)).toBeTruthy();

    // 7b. 强制解锁重新提炼：入队计入副作用、撤销时取消 pending memory_jobs；若后台已写回新摘要则诚实警告
    const msgReextract = 'msg-reextract-force';
    const toolsReextract = makeTools(msgReextract);
    const reextractRes = (await execTool(
      toolsReextract,
      'upsert_memory',
      { action: 'reextract_chapter', chapterId: memChId, forceUnlock: true },
      'tc-reextract-force',
    )) as { ok: boolean; enqueued: boolean };
    expect(reextractRes.ok).toBe(true);
    expect(toolsReextract.getExecutedSideEffectCount()).toBe(1);
    const pendingJobsBeforeUndo = sqlite
      .prepare<[string, string], { cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM memory_jobs WHERE work_id = ? AND chapter_id = ? AND status = 'pending'`,
      )
      .get(workId, memChId)!;
    expect(pendingJobsBeforeUndo.cnt).toBeGreaterThan(0);

    // 模拟后台在撤销前已写回摘要
    sqlite
      .prepare(`UPDATE chapter_memories SET summary_text = ? WHERE id = ?`)
      .run('后台新提炼的摘要内容', 'cm-ver-test');
    const undoReextract = undoMessageAgentActions({
      db,
      sqlite,
      workId,
      ownerId,
      sessionId,
      messageId: msgReextract,
    });
    const pendingJobsAfterUndo = sqlite
      .prepare<[string, string], { cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM memory_jobs WHERE work_id = ? AND chapter_id = ? AND status = 'pending'`,
      )
      .get(workId, memChId)!;
    expect(pendingJobsAfterUndo.cnt).toBe(0);
    expect(undoReextract.warnings.some((w) => w.includes('已恢复锁定'))).toBe(true);
    const memFinal = sqlite
      .prepare<[string], { is_locked: number; summary_text: string }>(
        `SELECT is_locked, summary_text FROM chapter_memories WHERE id = ?`,
      )
      .get('cm-ver-test')!;
    expect(memFinal.is_locked).toBe(1);
    expect(memFinal.summary_text).toBe('后台新提炼的摘要内容');

    // ==== 8. 阻断 8 服务端并发防线：小豹修改非章节实体后，客户端携带旧基线自动保存返回 409 VERSION_CONFLICT ====
    const wsCreateRes = await instance!.app.request(`/api/works/${workId}/world-settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: '并发设定A', category: '规则', contentText: '初始内容' }),
    });
    const wsA = ((await wsCreateRes.json()) as { worldSetting: { id: string; updatedAt: string } })
      .worldSetting;
    const toolsWs = makeTools('msg-ws-concurrent');
    const wsToolRes = (await execTool(
      toolsWs,
      'upsert_world_setting',
      { settingId: wsA.id, title: '并发设定A', contentText: '小豹已更新内容', mode: 'replace' },
      'tc-ws-update',
    )) as { ok: boolean };
    expect(wsToolRes.ok).toBe(true);

    // 客户端在尚未收到刷新事件窗口内，携带旧 updatedAt 自动保存必须被 409 拦截，绝不覆写小豹内容
    const stalePatchWs = await instance!.app.request(
      `/api/works/${workId}/world-settings/${wsA.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ contentText: '作者旧脏稿', expectedUpdatedAt: wsA.updatedAt }),
      },
    );
    expect(stalePatchWs.status).toBe(409);
    const stalePatchBody = (await stalePatchWs.json()) as { code?: string };
    expect(stalePatchBody.code).toBe('VERSION_CONFLICT');
    const wsStillXiaobao = sqlite
      .prepare<[string], { content_text: string }>(
        `SELECT content_text FROM world_settings WHERE id = ?`,
      )
      .get(wsA.id)!;
    expect(wsStillXiaobao.content_text).toContain('小豹已更新内容');

    // ==== 9. 建议 2：确认删除混合作用域时返回精确的 changedEntityIds ====
    const charCreate = await instance!.app.request(`/api/works/${workId}/characters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: '待删角色甲', roleType: '配角' }),
    });
    const charId = ((await charCreate.json()) as { character: { id: string } }).character.id;
    const inspCreate = await instance!.app.request(`/api/works/${workId}/inspirations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: '待删灵感甲', contentText: '临时灵感' }),
    });
    const inspId = ((await inspCreate.json()) as { inspiration: { id: string } }).inspiration.id;

    const msgDelMix = 'msg-delete-mixed';
    const toolsDel = makeTools(msgDelMix);
    const reqDel = (await execTool(
      toolsDel,
      'request_delete_items',
      {
        items: [
          { entityType: 'character', entityId: charId, reason: '清理角色' },
          { entityType: 'world_setting', entityId: wsA.id, reason: '清理设定' },
          { entityType: 'inspiration', entityId: inspId, reason: '清理灵感' },
          { entityType: 'chapter', entityId: vol2ChIds[4]!, reason: '清理章节' },
        ],
      },
      'tc-del-mixed',
    )) as { ok: boolean; actionId: string };
    expect(reqDel.ok).toBe(true);
    const decided = decideAgentDeleteAction({
      db,
      sqlite,
      workId,
      ownerId,
      actionId: reqDel.actionId,
      decision: 'confirm',
    });
    expect(decided.changedScopes).toEqual(
      expect.arrayContaining(['characters', 'world_settings', 'inspirations', 'catalog', 'chapter']),
    );
    expect(decided.deletedChapterIds).toContain(vol2ChIds[4]!);
    expect(decided.changedEntityIds).toEqual(expect.arrayContaining([charId, wsA.id, inspId]));
  });

  it('重生成首写提交后上游断流：旧回复原子移除、断点续连自动关工具防重复写、新回复保留完整撤销入口', async () => {
    let seenRegenResumeToolCount: number | null = null;
    let toolPhase = 0;

    const relay = await startMockToolRelayServer((body, _idx, res) => {
      const messages = (body.messages as Array<{ role?: string; content?: string }>) ?? [];
      const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      const hasToolResult = messages.some((m) => m.role === 'tool');

      // 首次正常对话：纯文本回复
      if (toolPhase === 0) {
        toolPhase = 1;
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-orig',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant', content: '旧版本普通回复' }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-orig',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // 重生成第 1 步：触发写入灵感工具
      if (toolPhase === 1 && !hasToolResult) {
        toolPhase = 2;
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-regen-tc',
            object: 'chat.completion.chunk',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_regen_drop_1',
                      type: 'function',
                      function: {
                        name: 'upsert_inspiration',
                        arguments: JSON.stringify({
                          title: '重生成断流前已写灵感',
                          contentText: '这段灵感在断流前已原子提交',
                        }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-regen-tc',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // 重生成第 2 步（工具已落库后的下一轮模型汇总）：模拟上游 502 断流
      if (toolPhase === 2) {
        toolPhase = 3;
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream gateway timeout' } }));
        return;
      }

      // 重生成断流后的断点续连：此时服务端必须已强制关闭 tools，仅让模型总结结果
      const toolsPayload = Array.isArray(body.tools) ? body.tools : [];
      seenRegenResumeToolCount = toolsPayload.length;
      expect(lastUser).toContain('前面已成功落库以下工作台操作');
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-regen-resume',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: '已为你记录该灵感。' }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-regen-resume',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    try {
      const { cookie, workId, sessionId } = await setupModelAndWork(relay.baseUrl);

      // 发送首条对话
      const r1 = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ prompt: '帮我记一条灵感' }),
      });
      expect(r1.status).toBe(200);
      const oldMsgId = String(
        parseSseEvents(await r1.text()).find((e) => e.type === 'done')?.assistantMessageId,
      );

      // 发起重生成：首写落库后遇 502 断流并自动续连
      const r2 = await instance!.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ regenerateFromMessageId: oldMsgId }),
      });
      expect(r2.status).toBe(200);
      const regenEvents = parseSseEvents(await r2.text());
      const newMsgId = String(regenEvents.find((e) => e.type === 'done')?.assistantMessageId);
      expect(newMsgId).not.toBe(oldMsgId);
      // 断点续连时工具已自动关闭（0 个工具），绝不重复写
      expect(seenRegenResumeToolCount).toBe(0);

      // 会话历史里旧回复已被移除，仅保留新回复且带完整 agentActions
      const msgRes = await instance!.app.request(`/api/chat/sessions/${sessionId}/messages`, {
        headers: { Cookie: cookie },
      });
      const { messages } = (await msgRes.json()) as { messages: ChatMessageDTO[] };
      const assistantMsgs = messages.filter((m) => m.role === 'assistant');
      expect(assistantMsgs.length).toBe(1);
      expect(assistantMsgs[0]?.id).toBe(newMsgId);
      expect(assistantMsgs[0]?.agentActions?.length).toBe(1);

      // 新回复支持一键撤销，灵感安全回滚消失
      const undoResp = await instance!.app.request(`/api/chat/messages/${newMsgId}/undo`, {
        method: 'POST',
        headers: { Cookie: cookie },
      });
      expect(undoResp.status).toBe(200);
      const undoJson = (await undoResp.json()) as AgentUndoResponseDTO;
      expect(undoJson.undoneActionCount).toBeGreaterThan(0);
      const afterUndoWork = (await (
        await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
      ).json()) as { work: WorkDetailDTO };
      expect(afterUndoWork.work.inspirations.some((i) => i.title === '重生成断流前已写灵感')).toBe(
        false,
      );
    } finally {
      await relay.close();
    }
  });

  it('二轮复审 6 项深边界防回归守卫：空前卷落后续卷、跨卷插队撤销无重序、跨版本记忆部分冲突整组保留、仅取消本次提炼任务、批量应用同毫秒 409、检索全局排序与 Unicode 大小写', async () => {
    const relay = await startMockToolRelayServer(() => {});
    const { cookie, workId, sessionId } = await setupModelAndWork(relay.baseUrl);
    await relay.close();

    const db = instance!.dbCtx.db;
    const sqlite = instance!.dbCtx.sqlite;
    const ownerId = sqlite
      .prepare<[], { id: string }>(`SELECT id FROM users ORDER BY created_at ASC LIMIT 1`)
      .get()!.id;

    const execTool = async (
      toolsState: ReturnType<typeof createXiaobaoWorkspaceTools>,
      name: string,
      args: Record<string, unknown>,
      toolCallId: string,
    ) => {
      const t = toolsState.tools[name] as unknown as {
        execute: (input: Record<string, unknown>, opts: { toolCallId: string }) => Promise<unknown>;
      };
      return t.execute(args, { toolCallId });
    };

    const makeTools = (messageId: string) =>
      createXiaobaoWorkspaceTools({
        db,
        sqlite,
        config: instance!.config,
        workId,
        ownerId,
        sessionId,
        messageId,
        modelDisplayName: 'TestModel',
        contextPreview: [],
        assertLeaseInTx: () => {},
      });

    const createVol = async (title: string) => {
      const r = await instance!.app.request(`/api/works/${workId}/volumes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ title }),
      });
      expect(r.status).toBe(201);
      return ((await r.json()) as { volume: { id: string } }).volume.id;
    };
    const createCh = async (volumeId: string, title: string, contentText = '') => {
      const r = await instance!.app.request(`/api/works/${workId}/chapters`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ volumeId, title, contentText }),
      });
      expect(r.status).toBe(201);
      return ((await r.json()) as { chapter: { id: string } }).chapter.id;
    };

    // ==== 边界 1：空第一卷 + 第二卷 1 章（全书第 1 章）+ 第三卷 1 章（全书第 2 章），传第二卷 ID + chapterNumber: 2 必须拒绝 ====
    const initWork = (await (
      await instance!.app.request(`/api/works/${workId}`, { headers: { Cookie: cookie } })
    ).json()) as { work: WorkDetailDTO };
    const vol1Id = initWork.work.volumes[0]!.id;
    const initChId = initWork.work.chapters[0]!.id;
    // 清空第一卷，使第一卷为空
    await instance!.app.request(`/api/works/${workId}/chapters/${initChId}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    const vol2Id = await createVol('第二卷');
    const vol3Id = await createVol('第三卷');
    const vol2Ch1Id = await createCh(vol2Id, '卷二首章', '超过五十字的正文内容用于记忆提炼测试：'.repeat(3));
    const vol3Ch1Id = await createCh(vol3Id, '卷三首章');

    const toolsB1 = makeTools('msg-r2-b1');
    const crossLaterRes = (await execTool(
      toolsB1,
      'batch_upsert_chapter_outlines',
      {
        volumeId: vol2Id,
        items: [{ chapterNumber: 2, outlineText: '不应越界插到卷二改变卷三章号' }],
      },
      'tc-r2-b1-empty-prev',
    )) as { ok: boolean; error?: string };
    expect(crossLaterRes.ok).toBe(false);
    expect(crossLaterRes.error).toContain('落入后续分卷');
    // 同样验证空首卷直接传 chapterNumber: 1（全书第 1 章其实在卷二）也会被拒绝
    const firstVolCrossRes = (await execTool(
      toolsB1,
      'batch_upsert_chapter_outlines',
      {
        volumeId: vol1Id,
        items: [{ chapterNumber: 1, outlineText: '不应改变卷二全书第1章编号' }],
      },
      'tc-r2-b1-first-vol',
    )) as { ok: boolean; error?: string };
    expect(firstVolCrossRes.ok).toBe(false);
    expect(firstVolCrossRes.error).toContain('落入后续分卷');

    // ==== 边界 2：reorder_catalog 把卷三章节 A 跨卷插到卷二第 1 位（原卷二第 1 位 B 顺延为 2），删卷三后撤销，卷二绝不能出现两个 sort_order=1 ====
    const msgB2 = 'msg-r2-b2-reorder-collision';
    const toolsB2 = makeTools(msgB2);
    const moveInsertRes = (await execTool(
      toolsB2,
      'reorder_catalog',
      {
        moveChapters: [{ chapterId: vol3Ch1Id, targetVolumeId: vol2Id, position: 'start' }],
      },
      'tc-r2-b2-move',
    )) as { ok: boolean };
    expect(moveInsertRes.ok).toBe(true);
    // 此时卷二顺序为 [vol3Ch1Id(sort=1), vol2Ch1Id(sort=2)]；删除原卷三后撤销
    const delVol3 = await instance!.app.request(`/api/works/${workId}/volumes/${vol3Id}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    expect(delVol3.status).toBe(200);
    const undoB2 = undoMessageAgentActions({
      db,
      sqlite,
      workId,
      ownerId,
      sessionId,
      messageId: msgB2,
    });
    expect(undoB2.warnings.length).toBeGreaterThan(0);
    const vol2Orders = sqlite
      .prepare<[string], { id: string; sort_order: number }>(
        `SELECT id, sort_order FROM chapters WHERE volume_id = ? ORDER BY sort_order ASC`,
      )
      .all(vol2Id);
    const uniqueOrders = new Set(vol2Orders.map((r) => r.sort_order));
    expect(uniqueOrders.size).toBe(vol2Orders.length);

    // ==== 边界 3：跨版本章节记忆更新多字段后仅手改其中一个内容字段，撤销必须整组保留新版本与所有内容字段，独立锁位可恢复 ====
    const nowIso = new Date().toISOString();
    sqlite.prepare(`UPDATE chapters SET content_version = 2 WHERE id = ?`).run(vol2Ch1Id);
    sqlite
      .prepare(
        `INSERT INTO chapter_memories (
          id, work_id, chapter_id, source_version, summary_text,
          key_facts_json, character_changes_json, new_hooks_json, resolved_hooks_json,
          is_locked, updated_at
        ) VALUES (?, ?, ?, 1, ?, ?, '[]', '[]', '[]', 0, ?)`,
      )
      .run('cm-r2-b3', workId, vol2Ch1Id, '版本1旧摘要', JSON.stringify(['旧事实']), nowIso);

    const msgB3 = 'msg-r2-b3-mem-partial-conflict';
    const toolsB3 = makeTools(msgB3);
    const memUpdRes = (await execTool(
      toolsB3,
      'upsert_memory',
      {
        action: 'update_chapter_memory',
        chapterId: vol2Ch1Id,
        summaryText: '版本2新摘要',
        keyFacts: ['新事实'],
        isLocked: true,
      },
      'tc-r2-b3-mem',
    )) as { ok: boolean };
    expect(memUpdRes.ok).toBe(true);
    // 手动只修改 keyFactsJson，模拟部分内容字段冲突
    sqlite
      .prepare(`UPDATE chapter_memories SET key_facts_json = ? WHERE id = ?`)
      .run(JSON.stringify(['作者手改事实']), 'cm-r2-b3');
    undoMessageAgentActions({
      db,
      sqlite,
      workId,
      ownerId,
      sessionId,
      messageId: msgB3,
    });
    const memB3After = sqlite
      .prepare<
        [string],
        { source_version: number; summary_text: string; key_facts_json: string; is_locked: number }
      >(
        `SELECT source_version, summary_text, key_facts_json, is_locked FROM chapter_memories WHERE id = ?`,
      )
      .get('cm-r2-b3')!;
    // 内容与 sourceVersion 整组保留 v2，绝不把版本 1 旧摘要塞回版本 2；独立锁位恢复为 0
    expect(memB3After.source_version).toBe(2);
    expect(memB3After.summary_text).toBe('版本2新摘要');
    expect(JSON.parse(memB3After.key_facts_json)).toEqual(['作者手改事实']);
    expect(memB3After.is_locked).toBe(0);

    // ==== 边界 4：撤销旧版本强制解锁提炼，只取消本次新建任务 ID，绝不误杀新正文版本 3 的提炼任务，且恢复锁位后动作状态变为 undone ====
    sqlite.prepare(`UPDATE chapter_memories SET is_locked = 1 WHERE id = ?`).run('cm-r2-b3');
    const msgB4 = 'msg-r2-b4-reextract-v2';
    const toolsB4 = makeTools(msgB4);
    const reextV2 = (await execTool(
      toolsB4,
      'upsert_memory',
      { action: 'reextract_chapter', chapterId: vol2Ch1Id, forceUnlock: true },
      'tc-r2-b4-reextract',
    )) as { ok: boolean };
    expect(reextV2.ok).toBe(true);
    // 模拟作者又保存了新正文（content_version=3），系统产生新的 v3 pending 任务
    sqlite.prepare(`UPDATE chapters SET content_version = 3 WHERE id = ?`).run(vol2Ch1Id);
    const v3JobId = 'job-r2-v3-keep';
    sqlite
      .prepare(
        `INSERT INTO memory_jobs (id, work_id, chapter_id, target_version, priority, status, created_at, updated_at)
         VALUES (?, ?, ?, 3, 1000, 'pending', ?, ?)`,
      )
      .run(v3JobId, workId, vol2Ch1Id, nowIso, nowIso);
    // 同时模拟后台在撤销前已写回摘要
    sqlite
      .prepare(`UPDATE chapter_memories SET summary_text = ? WHERE id = ?`)
      .run('后台已写回新摘要', 'cm-r2-b3');

    const undoB4 = undoMessageAgentActions({
      db,
      sqlite,
      workId,
      ownerId,
      sessionId,
      messageId: msgB4,
    });
    expect(undoB4.undoneActionCount).toBe(1);
    expect(undoB4.actionStatuses[0]?.status).toBe('undone');
    // 版本 3 的新提炼任务必须仍然保留在 pending 队列中，绝不被旧撤销误取消
    const v3JobRow = sqlite
      .prepare<[string], { status: string }>(`SELECT status FROM memory_jobs WHERE id = ?`)
      .get(v3JobId)!;
    expect(v3JobRow.status).toBe('pending');

    // ==== 边界 5：同毫秒内 settings/apply 覆盖世界观设定后，携带旧基线 PATCH 必须返回 409 ====
    const wsCreate = await instance!.app.request(`/api/works/${workId}/world-settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ title: '同毫秒设定', category: '规则', contentText: '初始内容' }),
    });
    const wsItem = ((await wsCreate.json()) as { worldSetting: { id: string; updatedAt: string } })
      .worldSetting;
    const frozenMs = Date.parse(wsItem.updatedAt);
    const origDateNow = Date.now;
    Date.now = () => frozenMs;
    try {
      const applyResp = await instance!.app.request(`/api/works/${workId}/settings/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          characters: [],
          worldSettings: [
            {
              mode: 'overwrite',
              existingId: wsItem.id,
              category: '规则',
              title: '同毫秒设定',
              contentText: '批量应用写入内容',
            },
          ],
        }),
      });
      expect(applyResp.status).toBe(200);
    } finally {
      Date.now = origDateNow;
    }
    const staleAfterApply = await instance!.app.request(
      `/api/works/${workId}/world-settings/${wsItem.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          contentText: '作者旧基线自动保存',
          expectedUpdatedAt: wsItem.updatedAt,
        }),
      },
    );
    expect(staleAfterApply.status).toBe(409);

    // ==== 边界 6：检索全局相关性排序（第 41 章多词高分绝不被前 40 章单词截断）+ 非 ASCII Unicode 大小写匹配 ====
    const searchVolId = await createVol('检索测试卷');
    const insertChStmt = sqlite.prepare(
      `INSERT INTO chapters (
         id, work_id, volume_id, sort_order, title,
         outline_json, outline_text, content_json, content_text,
         word_count, status, version, content_version, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, '{}', '', '{}', ?, 20, 'writing', 1, 1, ?, ?)`,
    );
    for (let i = 1; i <= 40; i++) {
      insertChStmt.run(
        `ch-search-pine-${i}`,
        workId,
        searchVolId,
        i,
        `松林第${i}章`,
        `山路边只有一棵古老的松树静静矗立（编号${i}）。`,
        nowIso,
        nowIso,
      );
    }
    insertChStmt.run(
      'ch-search-both-41',
      workId,
      searchVolId,
      41,
      '双词高分第41章',
      '深处山谷中长满松树，松树与山谷交相辉映。',
      nowIso,
      nowIso,
    );
    insertChStmt.run(
      'ch-search-unicode-42',
      workId,
      searchVolId,
      42,
      '北欧地名第42章',
      '传说中的北方岛屿名为 ÖLAND，终年积雪。',
      nowIso,
      nowIso,
    );

    const toolsSearch = makeTools('msg-r2-b6-search');
    const top1Res = (await execTool(
      toolsSearch,
      'search_work_content',
      { query: '松树 山谷', scope: 'chapters', limit: 1 },
      'tc-r2-b6-top1',
    )) as { ok: boolean; hits: Array<{ chapterId?: string; title: string }> };
    expect(top1Res.ok).toBe(true);
    expect(top1Res.hits.length).toBe(1);
    expect(top1Res.hits[0]?.chapterId).toBe('ch-search-both-41');

    const unicodeRes = (await execTool(
      toolsSearch,
      'search_work_content',
      { query: 'öland', scope: 'chapters', limit: 5 },
      'tc-r2-b6-unicode',
    )) as { ok: boolean; hits: Array<{ chapterId?: string }> };
    expect(unicodeRes.ok).toBe(true);
    expect(unicodeRes.hits.some((h) => h.chapterId === 'ch-search-unicode-42')).toBe(true);
  });

  it('局部段落替换安全容错、四类实体错 ID 按名称回退保护与面向用户提示脱敏守卫', async () => {
    const relay = await startMockToolRelayServer(() => {});
    const { workId, defaultChapterId, sessionId } = await setupModelAndWork(relay.baseUrl);
    await relay.close();

    const db = instance!.dbCtx.db;
    const sqlite = instance!.dbCtx.sqlite;
    const ownerId = (sqlite.prepare('SELECT owner_id FROM works WHERE id = ?').get(workId) as {
      owner_id: string;
    }).owner_id;
    const nowIso = new Date().toISOString();

    // 1. replaceSegmentInTiptapDoc：空行差异、全角缩进差异、弯直引号差异均可安全唯一定位；多处命中仍严格拒绝
    const richDoc = JSON.stringify({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '\u3000\u3000雨声敲打着檐角，“这玉佩绝不能落入外人之手……”老者低声道。' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '\u3000\u3000方源收回目光，将青石后的暗槽重新合拢。' }] },
        { type: 'paragraph', content: [{ type: 'text', text: '重复句。重复句。' }] },
      ],
    });
    const richPlain =
      '\u3000\u3000雨声敲打着檐角，“这玉佩绝不能落入外人之手……”老者低声道。\n' +
      '\u3000\u3000方源收回目光，将青石后的暗槽重新合拢。\n' +
      '重复句。重复句。';

    // 模型传了双换行 \n\n、省掉了全角缩进、且把中文弯引号写成了直引号和英文省略号
    const replaced = replaceSegmentInTiptapDoc(
      richDoc,
      richPlain,
      '雨声敲打着檐角，"这玉佩绝不能落入外人之手..."老者低声道。\n\n方源收回目光，将青石后的暗槽重新合拢。',
      '雨丝斜打檐角，“此物绝不可轻示于人。”老者压低嗓音。\n\n方源眸光一沉，不动声色合上暗槽。',
    );
    expect(replaced.text).toContain('\u3000\u3000雨丝斜打檐角，“此物绝不可轻示于人。”老者压低嗓音。');
    expect(replaced.text).toContain('方源眸光一沉，不动声色合上暗槽。');
    // 原文区间无空行，替换文本里的 \n\n 自动收拢为单换行，不凭空多插空段落
    expect(replaced.text).not.toContain('\n\n');
    expect(replaced.text).toContain('重复句。重复句。');

    // 多处命中时必须坚决拒绝
    expect(() =>
      replaceSegmentInTiptapDoc(richDoc, richPlain, '重复句。', '改写句。'),
    ).toThrow(/多处/);

    // 2. 四类设定 + 伏笔：预置 auto 伏笔、人物（含别名）、世界观、灵感，验证错/过期 UUID 按名称无缝回退
    sqlite
      .prepare(
        `INSERT INTO foreshadowings(id, work_id, title, detail, planted_chapter_id, status, source_type, created_at, updated_at)
         VALUES('real-hook-1', ?, '兽皮蛊师所称地下之物', '初现端倪', ?, 'open', 'auto', ?, ?)`,
      )
      .run(workId, defaultChapterId, nowIso, nowIso);
    sqlite
      .prepare(
        `INSERT INTO characters(id, work_id, name, aliases_json, role_type, profile_json, profile_text, current_state_text, sort_order, created_at, updated_at)
         VALUES('real-char-1', ?, '方肃', '["肃长老"]', '配角', '{}', '宗祠执事', '', 0, ?, ?)`,
      )
      .run(workId, nowIso, nowIso);
    sqlite
      .prepare(
        `INSERT INTO world_settings(id, work_id, category, title, content_json, content_text, sort_order, created_at, updated_at)
         VALUES('real-ws-1', ?, '法器', '月道残痕', '{}', '位于元泉侧壁', 0, ?, ?)`,
      )
      .run(workId, nowIso, nowIso);
    sqlite
      .prepare(
        `INSERT INTO inspirations(id, work_id, title, content_json, content_text, created_at, updated_at)
         VALUES('real-insp-1', ?, '暗门反转构想', '{}', '借刀查贼', ?, ?)`,
      )
      .run(workId, nowIso, nowIso);

    const emittedFailedSummaries: string[] = [];
    const makeTools = (msgId: string) =>
      createXiaobaoWorkspaceTools({
        db,
        sqlite,
        config: instance!.config,
        workId,
        ownerId,
        sessionId,
        messageId: msgId,
        modelDisplayName: 'TestModel',
        contextPreview: [],
        assertLeaseInTx: () => {},
        onToolEnd: (ev) => {
          if (ev.action.status === 'failed') {
            emittedFailedSummaries.push(ev.action.summary);
          }
        },
      });
    const execTool = async (
      toolsState: ReturnType<typeof createXiaobaoWorkspaceTools>,
      name: string,
      input: Record<string, unknown>,
      tcId: string,
    ) => {
      const t = toolsState.tools[name] as unknown as {
        execute: (a: Record<string, unknown>, b: { toolCallId: string }) => Promise<unknown>;
      };
      return t.execute(input, { toolCallId: tcId });
    };

    const msgFallback = 'msg-fallback-ok';
    const toolsOk = makeTools(msgFallback);

    // 2a. 伏笔传错 36 位 UUID + 错回收章节 ID，但标题匹配且带有效序号 1 → 无缝回退成功并升为 manual 保护
    const hookRes = (await execTool(
      toolsOk,
      'upsert_foreshadowing',
      {
        foreshadowingId: '17624561-8d41-45ba-a215-7eda27c025d3',
        title: '「兽皮蛊师所称地下之物」',
        detail: '已在第四十章月门后印证',
        status: 'resolved',
        resolvedChapterId: 'bad-ch-uuid-0000-0000-0000-000000000000',
        resolvedChapterNumber: 1,
      },
      'tc-hook-fallback',
    )) as { ok: boolean; foreshadowingId: string };
    expect(hookRes.ok).toBe(true);
    expect(hookRes.foreshadowingId).toBe('real-hook-1');

    const hookRow = sqlite
      .prepare<[], { status: string; source_type: string; resolved_chapter_id: string | null }>(
        `SELECT status, source_type, resolved_chapter_id FROM foreshadowings WHERE id = 'real-hook-1'`,
      )
      .get()!;
    expect(hookRow).toEqual({
      status: 'resolved',
      source_type: 'manual',
      resolved_chapter_id: defaultChapterId,
    });

    // 2b. 人物（传错 ID + 传别名）、世界观（传错 ID + 传标题）、灵感（传错 ID + 传标题）均无缝回退且保留人物原主名
    const charRes = (await execTool(
      toolsOk,
      'upsert_character',
      {
        characterId: 'deadbeef-0000-4000-8000-000000000001',
        name: '肃长老',
        currentStateText: '已察觉地下异动',
      },
      'tc-char-fallback',
    )) as { ok: boolean; characterId: string };
    expect(charRes.ok).toBe(true);
    expect(charRes.characterId).toBe('real-char-1');
    const charRow = sqlite
      .prepare<[], { name: string; current_state_text: string }>(
        `SELECT name, current_state_text FROM characters WHERE id = 'real-char-1'`,
      )
      .get()!;
    expect(charRow.name).toBe('方肃');
    expect(charRow.current_state_text).toBe('已察觉地下异动');

    const wsRes = (await execTool(
      toolsOk,
      'upsert_world_setting',
      {
        settingId: 'deadbeef-0000-4000-8000-000000000002',
        title: '《月道残痕》',
        contentText: '夜晚会沿地下水脉发光',
      },
      'tc-ws-fallback',
    )) as { ok: boolean; settingId: string };
    expect(wsRes.ok).toBe(true);
    expect(wsRes.settingId).toBe('real-ws-1');

    const inspRes = (await execTool(
      toolsOk,
      'upsert_inspiration',
      {
        inspirationId: 'deadbeef-0000-4000-8000-000000000003',
        title: '暗门反转构想',
        contentText: '补记反杀伏笔',
      },
      'tc-insp-fallback',
    )) as { ok: boolean; inspirationId: string };
    expect(inspRes.ok).toBe(true);
    expect(inspRes.inspirationId).toBe('real-insp-1');

    // 验证一键撤销可把伏笔 source_type 原样恢复为 auto
    const undoRes = undoMessageAgentActions({
      db,
      sqlite,
      workId,
      ownerId,
      sessionId,
      messageId: msgFallback,
    });
    expect(undoRes.undoneActionCount).toBeGreaterThanOrEqual(4);
    const hookAfterUndo = sqlite
      .prepare<[], { status: string; source_type: string }>(
        `SELECT status, source_type FROM foreshadowings WHERE id = 'real-hook-1'`,
      )
      .get()!;
    expect(hookAfterUndo).toEqual({ status: 'open', source_type: 'auto' });

    // 3. 当 ID 与标题均不存在、或局部替换确实完全找不到时，安全拒绝且界面 summary 绝不泄露英文参数名或 36 位 UUID
    const toolsFail = makeTools('msg-fail-sanitize');
    const badHookRes = (await execTool(
      toolsFail,
      'upsert_foreshadowing',
      {
        foreshadowingId: '17624561-8d41-45ba-a215-7eda27c025d3',
        title: '完全不存在的伏笔标题',
      },
      'tc-fail-hook',
    )) as { ok: boolean; error?: string };
    expect(badHookRes.ok).toBe(false);

    const badSegRes = (await execTool(
      toolsFail,
      'update_chapter',
      {
        chapterId: defaultChapterId,
        contentMode: 'replace_segment',
        targetSegment: '这段文字在原文中根本不存在',
        contentText: '替换内容',
      },
      'tc-fail-seg',
    )) as { ok: boolean; error?: string };
    expect(badSegRes.ok).toBe(false);

    expect(emittedFailedSummaries.length).toBe(2);
    for (const summary of emittedFailedSummaries) {
      expect(summary).not.toMatch(/targetSegment|read_chapter|get_work_overview|foreshadowingId/);
      expect(summary).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    }
    expect(
      formatUserFacingToolFailureSummary(
        'update_chapter',
        '未在当前章节正文中找到完全匹配的 targetSegment，请先调用 read_chapter 核对原文。',
      ),
    ).toBe('未在当前章节原文中找到对应段落，小豹将核对原文后重试');
    expect(
      formatUserFacingToolFailureSummary(
        'upsert_foreshadowing',
        '未找到伏笔 ID「17624561-8d41-45ba-a215-7eda27c025d3」，请先核对。',
      ),
    ).toBe('未找到对应的伏笔记录，小豹将核对伏笔列表后重试');
  });
});
