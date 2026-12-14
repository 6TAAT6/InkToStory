import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type AppInstance } from './app.js';
import { users } from './db/schema.js';
import { createUserSession } from './lib/auth.js';
import { decryptSecret } from './lib/crypto.js';

function chunk(res: ServerResponse, delta: object, finish: string | null = null) {
  if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write('data: ' + JSON.stringify({
    id: 'chatcmpl-test', object: 'chat.completion.chunk', model: 'test', created: 1,
    choices: [{ index: 0, delta, finish_reason: finish }],
  }) + '\n\n');
  if (finish) res.end('data: [DONE]\n\n');
}

function finishText(res: ServerResponse, answer = '本地回答') {
  chunk(res, { role: 'assistant', content: answer });
  chunk(res, {}, 'stop');
}

function callSearch(res: ServerResponse, ...queries: string[]) {
  chunk(res, { tool_calls: queries.map((query, index) => ({
    index, id: 'search-' + index, type: 'function',
    function: { name: 'web_search', arguments: JSON.stringify({ query }) },
  })) });
  chunk(res, {}, 'tool_calls');
}

function rejectTools(res: ServerResponse) {
  res.writeHead(400, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'tool unsupported', type: 'invalid_request_error' } }));
}

async function events(response: Response) {
  expect(response.status).toBe(200);
  return (await response.text()).split('\n').filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)));
}

describe('独立自由对话', () => {
  const path = '/chat/free/sessions';
  let instance: AppInstance;
  let root: string;
  let server: Server;
  let cookie: string;
  let other: string;
  let ownerId: string;
  let upstream: Array<{ res: ServerResponse; body: string }>;
  let searches: string[];
  let searchFailure: boolean;

  function request(url: string, method = 'GET', data?: object, auth = cookie) {
    const form = data instanceof FormData;
    return instance.app.request('/api' + url, {
      method, headers: { Cookie: auth, ...(form ? {} : { 'Content-Type': 'application/json' }) },
      body: form ? data : data ? JSON.stringify(data) : undefined,
    });
  }
  async function json(url: string, method = 'GET', data?: object, auth = cookie) {
    const response = await request(url, method, data, auth);
    const value = JSON.parse(await response.text());
    expect(response.ok, JSON.stringify(value)).toBe(true);
    return value;
  }
  async function session(settings?: object, auth = cookie): Promise<string> {
    const response = await request(path, 'POST', settings, auth);
    expect(response.status).toBe(201);
    return JSON.parse(await response.text()).session.id;
  }
  function send(id: string, input: object, auth = cookie) {
    return request(path + '/' + id + '/send', 'POST', input, auth);
  }
  async function model(index: number) {
    await vi.waitFor(() => expect(upstream[index]).toBeDefined(), { timeout: 2500, interval: 5 });
    return upstream[index]!;
  }
  async function history(id: string) {
    return (await json(path + '/' + id + '/messages')).messages;
  }
  async function book() {
    const { workId, defaultChapterId } = await json('/works', 'POST', { title: '书架密稿', synopsis: '隐私简介' });
    instance.dbCtx.sqlite.prepare("UPDATE chapters SET content_text='无人可见的秘密正文' WHERE id=?").run(defaultChapterId);
    return { workId, mentions: [{ type: 'chapter', id: defaultChapterId, label: '指定章节' }] };
  }
  async function upload(id: string, image: boolean) {
    const form = new FormData();
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=', 'base64');
    form.set('file', image ? new File([new Uint8Array(png)], '图.png', { type: 'image/png' }) :
      new File(['文档里的秘密。'], '参考.txt', { type: 'text/plain' }));
    return (await json(path + '/' + id + '/attachments', 'POST', form)).attachment;
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'luobi-free-'));
    upstream = [];
    searches = [];
    searchFailure = false;
    server = createServer(async (req, res) => {
      let body = '';
      for await (const part of req) body += part;
      if (req.url?.startsWith('/search')) {
        searches.push(new URL(req.url, 'http://localhost').searchParams.get('q') || body);
        if (searchFailure) { res.writeHead(503); res.end(); return; }
        if (req.method === 'POST') {
          res.end(JSON.stringify({ results: [{ title: '本地试测', url: 'https://test.example/info', content: '摘要' }] }));
        } else {
          res.end('<rss><channel><item><title>检索标题</title><link>https://www.example.org/a</link>' +
            '<description>可信摘要</description></item></channel></rss>');
        }
        return;
      }
      upstream.push({ res, body });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('模拟服务启动失败');
    const local = 'http://127.0.0.1:' + addr.port;
    instance = createApp({
      dataDir: root, dbPath: ':memory:', initAdminUsername: 'admin',
      initAdminPassword: 'Free-Local-Test-2026!', appSecret: 'test-only-secret-for-free-conversation',
    }, {
      startMemoryWorker: false, startTrendsWorker: false,
      webSearchOptions: { fetch: async (url, init) => fetch(local + '/search' + new URL(String(url)).search, init) },
    });
    const { db } = instance.dbCtx;
    ownerId = db.select().from(users).get()!.id;
    cookie = 'luobi_session=' + createUserSession(db, ownerId).token;
    const now = new Date().toISOString();
    db.insert(users).values({
      id: 'author', username: 'author', displayName: '其他作者', passwordHash: '无', createdAt: now, updatedAt: now,
    }).run();
    other = 'luobi_session=' + createUserSession(db, 'author').token;
    const { provider } = await json('/admin/providers', 'POST', {
      name: '本地模型', protocol: 'openai_compatible', apiKey: 'mock-key', baseUrl: local + '/v1',
    });
    await json('/admin/models', 'POST', {
      providerId: provider.id, modelId: 'test', displayName: '本地问答', isDefaultChat: true,
      supportsReasoning: true, reasoningFormat: 'field',
    });
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    instance.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('会话列表、改名、图片与文档、历史、反馈和删除全部校验用户及会话归属', async () => {
    expect((await request(path, 'GET', undefined, '')).status).toBe(401);
    const id = await session();
    const url = path + '/' + id;
    const settings = { title: '资料讨论', temperature: 0.4, contextTurns: 2, webSearchEnabled: false };
    expect((await json(url, 'PATCH', settings)).session).toMatchObject(settings);
    expect((await json(path)).sessions[0]).toMatchObject(settings);
    expect((await json(path, 'GET', undefined, other)).sessions).toEqual([]);
    for (const [route, method] of [[url, 'PATCH'], [url, 'DELETE'], [url + '/messages', 'GET'],
      [url + '/attachments', 'POST'], [url + '/send', 'POST']] as const) {
      expect((await request(route, method, method === 'GET' ? undefined : { prompt: '越权' }, other)).status).toBe(404);
    }
    const image = await upload(id, true);
    const doc = await upload(id, false);
    expect(image.url).toBe('/api/chat/free/attachments/' + image.id + '/file');
    const imageResponse = await request(image.url.slice(4));
    expect(imageResponse.headers.get('Cache-Control')).toBe('private, max-age=300');
    expect(imageResponse.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(imageResponse.headers.get('Content-Type')).toBe('image/png');
    expect((await request(image.url.slice(4), 'GET', undefined, other)).status).toBe(404);
    const file = join(instance.config.attachmentsDir, image.id + '.png');
    expect(existsSync(file)).toBe(true);
    expect((await send(await session(), { attachmentIds: [doc.id] })).status).toBe(400);
    const response = await send(id, { attachmentIds: [image.id, doc.id] });
    const actual = await model(0);
    expect(actual.body).toContain('data:image/png;base64');
    expect(actual.body).toContain('文档里的秘密');
    expect(JSON.parse(actual.body).temperature).toBe(0.4);
    finishText(actual.res);
    const frames = await events(response);
    expect(frames.at(-1)).toMatchObject({ type: 'done', saved: true });
    const rows = await history(id);
    expect(rows[0].attachments).toEqual([image, doc]);
    const feedback = '/chat/free/messages/' + rows[1].id + '/feedback';
    expect((await request(feedback, 'POST', { feedback: 'up' }, other)).status).toBe(404);
    for (const value of ['up', 'down', null]) {
      expect(await json(feedback, 'POST', { feedback: value })).toEqual({ ok: true, feedback: value });
      expect((await history(id))[1].feedback).toBe(value);
    }
    expect(await json(url, 'DELETE')).toEqual({ ok: true });
    expect(existsSync(file)).toBe(false);
    expect((await request(url + '/messages')).status).toBe(404);
    expect(instance.dbCtx.sqlite.prepare('SELECT COUNT(*) FROM free_chat_attachments').pluck().get()).toBe(0);
  });

  it('仅显式引用且传入所属作品时读取指定内容，零轮上下文不带历史，首轮自动命名', async () => {
    const { workId, mentions } = await book();
    const id = await session({ title: '' });
    const prompt = '想了解唐朝的衣食住行和诗词文化' + '甲'.repeat(20);
    const first = await send(id, { prompt, contextWorkId: workId });
    const req = await model(0);
    expect(req.body).toContain('「落笔成章」的自由对话助手');
    expect(req.body).not.toMatch(/2400|2600|单章字数|书架密稿|秘密正文|隐私简介|写作要求|update_chapter/);
    expect(JSON.parse(req.body).tools).toBeUndefined();
    finishText(req.res, '不应传入下一轮的回答');
    await events(first);
    expect((await json(path)).sessions[0].title).toBe(prompt.slice(0, 24));
    const second = await send(id, { prompt: '总结', contextTurns: 0, contextWorkId: workId, mentions });
    const req2 = await model(1);
    expect(req2.body).toContain('无人可见的秘密正文');
    expect(req2.body).not.toMatch(/不应传入下一轮|书架密稿|隐私简介/);
    finishText(req2.res);
    await events(second);
    // 未传 contextWorkId 却携带 mentions 直接拦截返回 400，不调用模型也不读取作品内容
    expect((await send(id, { prompt: '回应', mentions })).status).toBe(400);
    const third = await send(id, { prompt: '回应', contextTurns: 6 });
    const req3 = await model(2);
    expect(req3.body).not.toContain('秘密正文');
    expect(req3.body).toContain('不应传入下一轮的回答');
    finishText(req3.res);
    await events(third);
    const unauthorized = await send(await session({}, other), { prompt: '总结', contextWorkId: workId, mentions }, other);
    expect(unauthorized.status).toBe(404);
    expect(upstream).toHaveLength(3);
  });

  it('小豹写书与自由对话重叠时分别享有 3 和 5 个名额，同会话防重、排空计数与删书互不影响', async () => {
    const { workId } = await book();
    const chat = (await json('/chat/works/' + workId + '/sessions', 'POST', {})).session;
    const run = await request('/chat/sessions/' + chat.id + '/send', 'POST', { prompt: '讨论情节' });
    await model(0);
    const id = await session();
    const free = await send(id, { prompt: '随便问问' });
    await model(1);
    expect(instance.drainController.getSnapshot().activeStreams).toBe(2);
    expect((await send(id, { prompt: '重复发送' })).status).toBe(409);
    expect((await request(path + '/' + id, 'DELETE')).status).toBe(409);
    const leases = instance.leaseManager;
    expect(leases.tryAcquireChatStreamWithLimits('book2', ownerId, { workId: 'book2' })).toBe('acquired');
    expect(leases.tryAcquireChatStreamWithLimits('book3', ownerId, { workId: 'book3' })).toBe('acquired');
    expect(leases.tryAcquireChatStreamWithLimits('book4', ownerId, { workId: 'book4' })).toBe('user_limit');
    for (let i = 2; i <= 5; i++) {
      expect(leases.tryAcquireChatStreamWithLimits('free-chat:' + i, ownerId)).toBe('acquired');
    }
    expect((await send(await session(), { prompt: '超限' })).status).toBe(429);
    expect(leases.tryAcquireChatStreamWithLimits('editor-ai:test', ownerId)).toBe('acquired');
    expect(leases.tryAcquireChatStreamWithLimits('free-chat:6', ownerId, { maxGlobal: 9 })).toBe('global_limit');
    finishText(upstream[1]!.res);
    expect((await events(free)).at(-1)).toMatchObject({ type: 'done', saved: true, hadError: false });
    expect(instance.drainController.getSnapshot().activeStreams).toBe(1);
    finishText(upstream[0]!.res);
    await events(run);
    expect((await request('/works/' + workId, 'DELETE')).status).toBe(200);
    expect((await history(id))[1].contentText).toBe('本地回答');
    expect(instance.drainController.getSnapshot().activeStreams).toBe(0);
  });

  it('搜索工具单轮最多三次，来源按网址去重并可从历史恢复，流中推送检索与推理事件', async () => {
    const id = await session({ webSearchEnabled: true });
    const response = await send(id, { prompt: '查资料' });
    const first = await model(0);
    const tools = JSON.parse(first.body).tools.map((t: { function: { name: string } }) => t.function.name);
    expect(tools.sort()).toEqual(['query_market_trends', 'web_search']);
    expect(first.body).toContain('绝不把作者未发布书稿段落直接当作搜索词');
    callSearch(first.res, '公开甲', '公开乙', '公开丙', '公开丁');
    const answer = await model(1);
    expect(answer.body).toContain('可信摘要');
    expect(searches.sort()).toEqual(['公开丙', '公开乙', '公开甲'].sort());
    chunk(answer.res, { reasoning_content: '核实资料' });
    finishText(answer.res, '结果见 [1]');
    const frames = await events(response);
    expect(frames[0]).toMatchObject({ type: 'meta', webSearchActive: true, modelDisplayName: '本地问答' });
    expect(frames.filter(e => e.status === 'searching')).toHaveLength(3);
    expect(frames.filter(e => e.status === 'done' && e.count === 1)).toHaveLength(3);
    expect(frames.find(e => e.type === 'sources').sources).toHaveLength(1);
    expect(frames.find(e => e.type === 'reasoning')).toMatchObject({ delta: '核实资料' });
    const done = frames.at(-1);
    expect(done).toMatchObject({ type: 'done', saved: true, hadError: false });
    expect(done.sources).toHaveLength(1);
    const messages = await history(id);
    expect(messages[1]).toMatchObject({
      id: done.assistantMessageId, sources: done.sources, contentText: '结果见 [1]', reasoningText: '核实资料',
    });
    expect(instance.dbCtx.sqlite.prepare('SELECT sources_json FROM free_chat_messages WHERE id=?')
      .pluck().get(done.assistantMessageId)).toBe(JSON.stringify(done.sources));
  });

  it('携带引用或文档时全路径硬禁联网搜索，无引用短问题才允许预检索', async () => {
    const id = await session({ webSearchEnabled: true });
    const { workId, mentions } = await book();
    const doc = await upload(id, false);
    let modelIdx = 0;

    // 1. 无引用短问题：支持工具时先传 web_search；工具不可用时回退预检索
    {
      const response = await send(id, { prompt: '古代钱币' });
      const first = await model(modelIdx++);
      expect(JSON.parse(first.body).tools?.some((t: any) => t.function?.name === 'web_search')).toBe(true);
      rejectTools(first.res);
      const retry = await model(modelIdx++);
      expect(JSON.parse(retry.body).tools).toBeUndefined();
      expect(retry.body).toContain('可信摘要');
      finishText(retry.res);
      const frames = await events(response);
      expect(frames.at(-1)).toMatchObject({ saved: true, hadError: false });
      expect(frames.find(e => e.type === 'sources').sources).toHaveLength(1);
      expect(searches).toEqual(['古代钱币']);
    }

    // 2. 携带 @ 引用或文档附件：首轮请求即禁止挂载 web_search 工具，直接保护稿件隐私离线回答
    for (const input of [
      { prompt: '分析', contextWorkId: workId, mentions },
      { prompt: '分析文档', attachmentIds: [doc.id] },
    ]) {
      const response = await send(id, input);
      const first = await model(modelIdx++);
      const sentTools = (JSON.parse(first.body).tools ?? []) as Array<{ function?: { name?: string } }>;
      expect(sentTools.some(t => t.function?.name === 'web_search')).toBe(false);
      expect(first.body).not.toContain('本轮已开启联网搜索');
      finishText(first.res);
      const frames = await events(response);
      expect(frames[0]).toMatchObject({ type: 'meta', webSearchActive: false });
      expect(frames.find(e => e.status === 'fallback')).toMatchObject({
        type: 'search_status', query: '', message: expect.stringContaining('稿件隐私'),
      });
      expect(frames.some(e => e.status === 'searching')).toBe(false);
      expect(frames.at(-1)).toMatchObject({ saved: true, hadError: false });
      expect(searches).toEqual(['古代钱币']);
    }

    // 3. 纯长稿（无引用/附件）：工具不可用时不把长稿作为预检索查询词外发
    {
      const response = await send(id, { prompt: '稿'.repeat(81) });
      const first = await model(modelIdx++);
      rejectTools(first.res);
      const retry = await model(modelIdx++);
      expect(JSON.parse(retry.body).tools).toBeUndefined();
      finishText(retry.res);
      const frames = await events(response);
      expect(frames.find(e => e.status === 'fallback')).toMatchObject({
        type: 'search_status', query: '', message: expect.stringContaining('稿件隐私'),
      });
      expect(searches).toEqual(['古代钱币']);
    }
  });

  it('搜索请求失败时告知模型并继续回答，禁用全站搜索后不挂工具', async () => {
    const id = await session({ webSearchEnabled: true });
    searchFailure = true;
    const response = await send(id, { prompt: '查不到的资料' });
    callSearch((await model(0)).res, '检索失败');
    const retry = await model(1);
    expect(retry.body).toContain('未能核实');
    finishText(retry.res);
    const frames = await events(response);
    expect(frames.find(e => e.type === 'search_status' && e.status === 'error')).toBeDefined();
    expect(frames.at(-1)).toMatchObject({ saved: true, hadError: false });
    await json('/admin/web-search', 'PUT', { enabled: false, provider: 'bing_rss' });
    const offline = await send(id, { prompt: '普通提问' });
    const final = await model(2);
    expect(JSON.parse(final.body).tools).toBeUndefined();
    finishText(final.res);
    expect((await events(offline))[0].webSearchActive).toBe(false);
  });

  it('管理员读写和试测需要权限，保存密文、脱敏回显，禁止私网、临时配置不改库', async () => {
    const url = '/admin/web-search';
    const test = url + '/test';
    for (const [route, method] of [[url, 'GET'], [url, 'PUT'], [test, 'POST']] as const) {
      expect((await request(route, method, undefined, '')).status).toBe(401);
      expect((await request(route, method, undefined, other)).status).toBe(403);
    }
    expect((await json(url)).config).toMatchObject({ enabled: true, provider: 'bing_rss', hasApiKey: false });
    const input = { enabled: true, provider: 'tavily', apiKey: 'mock-secret-private-value' };
    for (const baseUrl of ['https://127.0.0.1', 'https://192.168.10.93', 'http://example.org']) {
      expect((await request(url, 'PUT', { ...input, baseUrl })).status).toBe(400);
      expect((await request(test, 'POST', { ...input, baseUrl })).status).toBe(400);
    }
    expect(searches).toHaveLength(0);
    const { config } = await json(url, 'PUT', input);
    expect(config.hasApiKey).toBe(true);
    expect(JSON.stringify(config)).not.toContain(input.apiKey);
    const raw = String(instance.dbCtx.sqlite.prepare("SELECT value FROM system_settings WHERE key='web_search_config'").pluck().get());
    expect(raw).not.toContain(input.apiKey);
    expect(decryptSecret(JSON.parse(raw).apiKeyEncrypted, instance.config.appSecret)).toBe(input.apiKey);
    const status = await json('/chat/free/web-search-status', 'GET', undefined, other);
    expect(status).toEqual({
      enabled: true, provider: 'tavily', providerLabel: 'Tavily 搜索（每月 1000 次免费）',
      configured: true, requiresApiKey: true,
    });
    expect(await json(test, 'POST')).toMatchObject({ ok: true, resultCount: 1, query: '中国四大名著简介' });
    expect(await json(test, 'POST', { provider: 'bing_rss', query: '测试词' })).toMatchObject({
      ok: true, provider: 'bing_rss', query: '测试词',
    });
    expect((await json(url)).config).toEqual(config);
    await json(url, 'PUT', { enabled: true, provider: 'tavily', clearApiKey: true });
    expect((await json('/chat/free/web-search-status')).configured).toBe(false);
  });

  it('重新生成失败、中途停止不改历史，成功仅替换目标回复，普通停止保留片段', async () => {
    const id = await session();
    const first = await send(id, { prompt: '第一个问题' });
    finishText((await model(0)).res, '旧回复');
    const regenerateFromMessageId = (await events(first))[0].assistantMessageId;
    const next = await send(id, { prompt: '第二个问题' });
    finishText((await model(1)).res, '后一条回复');
    await events(next);
    const original = await history(id);
    const failed = await send(id, { regenerateFromMessageId });
    const bad = await model(2);
    expect(bad.body).not.toContain('第二个问题');
    bad.res.writeHead(401);
    bad.res.end('不可透传');
    expect((await events(failed)).at(-1)).toMatchObject({ saved: false, hadError: true });
    expect(await history(id)).toEqual(original);

    async function stop(response: Response, index: number) {
      const reader = response.body!.getReader();
      await reader.read();
      chunk((await model(index)).res, { content: '未完的片段' });
      const part = await reader.read();
      expect(new TextDecoder().decode(part.value)).toContain('未完的片段');
      await reader.cancel();
      await vi.waitFor(() => expect(instance.drainController.getSnapshot().activeStreams).toBe(0));
    }
    await stop(await send(id, { regenerateFromMessageId }), 3);
    expect(await history(id)).toEqual(original);
    const replaced = await send(id, { regenerateFromMessageId });
    finishText((await model(4)).res, '新回复');
    expect((await events(replaced)).at(-1)).toMatchObject({ saved: true });
    const rows = await history(id);
    expect(rows).toHaveLength(4);
    expect(rows[1].contentText).toBe('新回复');
    expect(rows[1].id).not.toBe(regenerateFromMessageId);
    expect(rows.slice(2)).toEqual(original.slice(2));
    await stop(await send(id, { prompt: '普通生成' }), 5);
    expect((await history(id)).at(-1).contentText).toBe('未完的片段');
  });

  it('读热榜只访问本地快照，缺少外网搜索请求时不生成引用来源', async () => {
    instance.dbCtx.sqlite.prepare(
      "INSERT INTO trend_snapshots(id, platform, board_slug, snapshot_date, books_json, fetched_at) " +
      "VALUES ('snapshot','fanqie','local','2026-01-01',?,?)",
    ).run(JSON.stringify([{ title: '本地榜首' }, { title: '第二名' }]), new Date().toISOString());
    const id = await session({ webSearchEnabled: true });
    const response = await send(id, { prompt: '推荐一本热门书' });
    const req = await model(0);
    chunk(req.res, { tool_calls: [{
      index: 0, id: 'trends', type: 'function', function: {
        name: 'query_market_trends', arguments: JSON.stringify({ platform: 'fanqie', boardSlug: 'local', limit: 1 }),
      },
    }] });
    chunk(req.res, {}, 'tool_calls');
    const answer = await model(1);
    expect(answer.body).toContain('本地榜首');
    expect(answer.body).not.toContain('第二名');
    finishText(answer.res);
    expect((await events(response)).at(-1)).toMatchObject({ saved: true, sources: [] });
    expect(searches).toHaveLength(0);
  });

  it('模型首包前遇到 502 时重试并仅保存一组问答', async () => {
    const id = await session();
    const response = await send(id, { prompt: '连接恢复后再答' });
    const failed = await model(0);
    failed.res.writeHead(502);
    failed.res.end();
    finishText((await model(1)).res);
    const frames = await events(response);
    expect(frames.find(frame => frame.type === 'retry')).toMatchObject({
      attempt: 1, maxRetries: 5, delayMs: 1000, message: expect.any(String),
    });
    expect(frames.at(-1)).toMatchObject({ saved: true, hadError: false });
    expect(await history(id)).toHaveLength(2);
  });

  it('流失去租约后不能保存，也不能删除接管者的租约', async () => {
    const id = await session();
    const response = await send(id, { prompt: '旧槽提问' });
    const req = await model(0);
    const sql = instance.dbCtx.sqlite;
    sql.prepare("UPDATE active_chat_streams SET lease_token = 'replacement' WHERE session_id = ?")
      .run('free-chat:' + id);
    finishText(req.res);
    expect((await events(response)).at(-1)).toMatchObject({ saved: false, hadError: true });
    expect(await history(id)).toHaveLength(0);
    expect(instance.leaseManager.isChatStreamOwned('free-chat:' + id, 'replacement')).toBe(true);
  });

  it('账号停用立即中止本槽流、清理租约并完成排空', async () => {
    const id = await session({}, other);
    const response = await send(id, { prompt: '长回答' }, other);
    await model(0);
    expect(instance.leaseManager.hasActiveChatStreamInTx('free-chat:' + id)).toBe(true);
    await json('/admin/users/author', 'PATCH', { status: 'disabled' });
    expect(instance.leaseManager.hasActiveChatStreamInTx('free-chat:' + id)).toBe(false);
    expect((await events(response)).at(-1)).toMatchObject({ type: 'done', saved: false });
    expect(instance.drainController.getSnapshot().activeStreams).toBe(0);
    expect((await request(path, 'GET', undefined, other)).status).toBe(401);
  });

  it('带引用的消息在全局页重生成保留原书引用与隐私保护，删书后返回 409 且保留原回复', async () => {
    const id = await session({ webSearchEnabled: true });
    const { workId, mentions } = await book();
    const first = await send(id, { prompt: '分析设定', contextWorkId: workId, mentions });
    const req0 = await model(0);
    expect(req0.body).toContain('无人可见的秘密正文');
    finishText(req0.res, '首次分析');
    const firstFrames = await events(first);
    const assistantId = firstFrames[0].assistantMessageId as string;

    // 模拟在全局页未传 contextWorkId 直接点击重新生成：应按持久化的 context_work_id 重载原书引用且禁用外网搜索
    const regen = await send(id, { regenerateFromMessageId: assistantId });
    const req1 = await model(1);
    expect(req1.body).toContain('无人可见的秘密正文');
    const tools1 = (JSON.parse(req1.body).tools ?? []) as Array<{ function?: { name?: string } }>;
    expect(tools1.some(t => t.function?.name === 'web_search')).toBe(false);
    finishText(req1.res, '二次分析');
    const regenFrames = await events(regen);
    const secondAssistantId = regenFrames[0].assistantMessageId as string;
    expect(regenFrames.at(-1)).toMatchObject({ saved: true, hadError: false });
    expect(searches).toHaveLength(0);

    // 删除原书后再重生成：明确返回 409 且原回复完好无损
    await json('/works/' + workId, 'DELETE');
    const afterDelete = await send(id, { regenerateFromMessageId: secondAssistantId });
    expect(afterDelete.status).toBe(409);
    const rows = await history(id);
    expect(rows.find((row: any) => row.id === secondAssistantId)?.contentText).toBe('二次分析');
  });

  it('发消息同步持久化 contextTurns=0 与 temperature，支持删除未引用的临时附件并拦截已用附件', async () => {
    const id = await session({ contextTurns: 6, temperature: 0.7 });
    const unused = await upload(id, true);
    const used = await upload(id, false);
    expect((await request('/chat/free/attachments/' + unused.id, 'DELETE')).status).toBe(200);
    expect((await request('/chat/free/attachments/' + unused.id, 'DELETE')).status).toBe(404);

    const response = await send(id, {
      prompt: '仅看这一句',
      attachmentIds: [used.id],
      contextTurns: 0,
      temperature: 0.2,
      webSearchEnabled: false,
    });
    const req0 = await model(0);
    expect(JSON.parse(req0.body).temperature).toBe(0.2);
    finishText(req0.res, '已收到');
    await events(response);

    // 已绑定历史消息的附件不允许删除
    expect((await request('/chat/free/attachments/' + used.id, 'DELETE')).status).toBe(409);

    // 会话列表应准确保留 0 轮与 0.2 温度
    const list = await json(path);
    const saved = list.sessions.find((item: any) => item.id === id);
    expect(saved).toMatchObject({ contextTurns: 0, temperature: 0.2, webSearchEnabled: false });
  });

  it('试测接口携带 clearApiKey 时拒绝沿用旧密钥且不外发请求，超 5 路并发返回 CONCURRENCY_LIMIT', async () => {
    await json('/admin/web-search', 'PUT', { enabled: true, provider: 'tavily', apiKey: 'saved-secret-key' });
    const clearedTest = await json('/admin/web-search/test', 'POST', {
      provider: 'tavily',
      clearApiKey: true,
    });
    expect(clearedTest).toMatchObject({ ok: false });
    expect(searches).toHaveLength(0);

    // 占满单用户 5 路并发后第 6 路返回 429 + code: CONCURRENCY_LIMIT
    const ids = await Promise.all(Array.from({ length: 6 }, () => session()));
    const inflight = await Promise.all(ids.slice(0, 5).map(sid => send(sid, { prompt: '并发中' })));
    for (let i = 0; i < 5; i++) await model(i);
    const sixth = await send(ids[5]!, { prompt: '第 6 路' });
    expect(sixth.status).toBe(429);
    const sixthBody = await sixth.json() as { code?: string };
    expect(sixthBody.code).toBe('CONCURRENCY_LIMIT');
    for (let i = 0; i < 5; i++) finishText((await model(i)).res, '完成');
    await Promise.all(inflight.map(res => events(res)));
  });

  it('【防回归-阻断04】删单个被引用章返回 409 保留原回复，合法章名《未找到的信》不误判失效', async () => {
    const id = await session({ webSearchEnabled: false });
    const { workId, mentions } = await book();
    const chapterId = mentions[0]!.id!;
    // 先将章名改为容易误触文本正则的《未找到的信》
    instance.dbCtx.sqlite.prepare('UPDATE chapters SET title = ? WHERE id = ?').run('未找到的信', chapterId);

    const first = await send(id, {
      prompt: '点评这一章',
      contextWorkId: workId,
      mentions: [{ type: 'chapter', id: chapterId, label: '未找到的信' }],
    });
    finishText((await model(0)).res, '初版点评');
    const firstId = (await events(first))[0].assistantMessageId as string;

    // 章节存在时，即使标题以“未找到”开头，重生成也必须正常通过
    const okRegen = await send(id, { regenerateFromMessageId: firstId });
    expect(okRegen.status).toBe(200);
    const req1 = await model(1);
    expect(req1.body).toContain('未找到的信');
    finishText(req1.res, '二版点评');
    const secondId = (await events(okRegen))[0].assistantMessageId as string;

    // 仅删除该章节（整本书仍在），重生成必须返回 409 且保留原回复
    instance.dbCtx.sqlite.prepare('DELETE FROM chapters WHERE id = ?').run(chapterId);
    const missingChapterRegen = await send(id, { regenerateFromMessageId: secondId });
    expect(missingChapterRegen.status).toBe(409);
    const rows = await history(id);
    expect(rows.find((row: any) => row.id === secondId)?.contentText).toBe('二版点评');
  });

  it('【防回归-阻断07】流进行中 PATCH 修改轮数和温度，流完成后不被发送时旧设置覆盖', async () => {
    const id = await session({ contextTurns: 12, temperature: 0.7 });
    const inflight = await send(id, { prompt: '长回答中', contextTurns: 12, temperature: 0.7 });
    const req0 = await model(0);
    // 流尚在进行中，用户通过 PATCH 把会话改为 0 轮、0.3 温度
    const patched = await json(path + '/' + id, 'PATCH', { contextTurns: 0, temperature: 0.3 });
    expect(patched.session).toMatchObject({ contextTurns: 0, temperature: 0.3 });
    finishText(req0.res, '生成完毕');
    await events(inflight);

    const list = await json(path);
    const saved = list.sessions.find((item: any) => item.id === id);
    expect(saved).toMatchObject({ contextTurns: 0, temperature: 0.3 });
  });
});
