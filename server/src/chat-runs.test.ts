import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type AppInstance } from './app.js';
import { formatUserFacingToolFailureSummary } from './lib/agent-tools.js';
import type { ChatRunTimeoutOptions } from './lib/chat-runs.js';

function events(text: string) {
  return text.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
}

async function readFrame(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const { done, value } = await reader.read();
  if (done) throw new Error('尚未收到预期事件，流已结束');
  return events(new TextDecoder().decode(value))[0];
}

// 模型首包、工具调用与最终文本由测试主动放行，无需访问外部模型。
function chunk(res: http.ServerResponse, delta: Record<string, unknown>, finish: string | null = null) {
  if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({
    id: 'chatcmpl-mock', object: 'chat.completion.chunk', created: 1, model: 'mock',
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`);
  if (finish) res.end('data: [DONE]\n\n');
}

function writeChapter(res: http.ServerResponse, chapterId: string) {
  chunk(res, { tool_calls: [{
    index: 0, id: 'call-test', type: 'function',
    function: { name: 'update_chapter', arguments: JSON.stringify({ chapterId, contentText: '风'.repeat(1300) }) },
  }] });
  chunk(res, {}, 'tool_calls');
}

describe('小豹后台创作、跨槽重连和停止', () => {
  const password = 'Run-Tests-Only-2026!';
  let root: string;
  let relay: http.Server;
  let a: AppInstance;
  let b: AppInstance | undefined;
  let cookie: string;
  let requests: { res: http.ServerResponse; body: string }[];

  function slot(chatRunTimeouts?: ChatRunTimeoutOptions) {
    return createApp({
      dataDir: root, dbPath: path.join(root, 'test.sqlite'),
      initAdminUsername: 'admin', initAdminPassword: password,
      appSecret: 'test-secret-must-be-at-least-32-chars-long',
    }, { startMemoryWorker: false, startTrendsWorker: false, chatRunTimeouts });
  }

  function request(url: string, method = 'GET', body?: object, instance = a, session = cookie) {
    return instance.app.request('/api' + url, {
      method, headers: { 'Content-Type': 'application/json', Cookie: session },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  async function json(url: string, method = 'GET', body?: object, instance = a, session = cookie) {
    const response = await request(url, method, body, instance, session);
    const result = JSON.parse(await response.text());
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result;
  }

  async function login(username: string) {
    const res = await request('/auth/login', 'POST', { username, password }, a, '');
    expect(res.status).toBe(200);
    return res.headers.get('set-cookie')!.split(';')[0]!;
  }

  async function book(title: string, session = cookie) {
    const { workId, defaultChapterId } = await json('/works', 'POST', { title }, a, session);
    const { session: chat } = await json(`/chat/works/${workId}/sessions`, 'POST', {}, a, session);
    return { workId: String(workId), sessionId: String(chat.id), chapterId: String(defaultChapterId) };
  }

  function send(id: string, data = {}, instance = a, session = cookie) {
    return request(`/chat/sessions/${id}/send`, 'POST', { prompt: '继续创作', ...data }, instance, session);
  }

  async function start(id: string, body = {}, instance = a, session = cookie) {
    const response = await send(id, body, instance, session);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const meta = await readFrame(reader);
    expect(meta).toMatchObject({ type: 'meta', runId: expect.any(String) });
    return { reader, runId: String(meta.runId), assistantId: String(meta.assistantMessageId) };
  }

  async function upstream(index: number) {
    await vi.waitFor(() => expect(requests[index]).toBeDefined(), { interval: 5, timeout: 2000 });
    return requests[index]!;
  }

  beforeEach(async () => {
    requests = [];
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-runs-'));
    a = slot();
    relay = http.createServer(async (req, res) => {
      let body = '';
      for await (const part of req) body += part;
      requests.push({ res, body });
    });
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
    const address = relay.address();
    if (!address || typeof address === 'string') throw new Error('测试模型未能启动');
    cookie = await login('admin');
    const { provider } = await json('/admin/providers', 'POST', {
      name: '本地测试', protocol: 'openai_compatible', apiKey: 'mock-key',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
    });
    await json('/admin/models', 'POST', {
      providerId: provider.id, modelId: 'mock', displayName: '测试模型', isDefaultChat: true,
      contextLimit: 128000, maxOutputTokens: 8192,
    });
  });

  afterEach(async () => {
    b?.close();
    b = undefined;
    a.close();
    relay.closeAllConnections();
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('取消订阅仍写章与回复，超出上下文的字数要求继续生效，同槽重连和幂等重发无重复', async () => {
    const { workId, sessionId, chapterId } = await book('离开工作台');
    const sql = a.dbCtx.sqlite;
    const insert = sql.prepare(`INSERT INTO chat_messages(id, session_id, role, content_text, created_at)
      VALUES (?, ?, 'user', ?, ?)`);
    for (let i = 0; i < 15; i++) {
      insert.run('h' + i, sessionId, i ? '继续' : '每章2200-2500字', new Date(i).toISOString());
    }
    const data = { clientRequestId: 'same', contextTurns: 1 };
    const { reader, runId, assistantId } = await start(sessionId, data);
    const first = await upstream(0);
    const system = JSON.parse(first.body).messages[0].content;
    expect(system).toMatch(/^【单章字数硬要求（高于技能建议）】单章正文须严格控制在 2200–2500 字/);
    expect(system).toContain('最高 2500 字');
    expect(system).toContain('多章任务同轮逐章连续写');
    expect(system).not.toContain('2400–2600');
    chunk(first.res, { role: 'assistant', content: '前半段' });
    expect(await readFrame(reader)).toMatchObject({ type: 'text', delta: '前半段' });
    await reader.cancel();
    expect(a.drainController.getSnapshot().activeStreams).toBe(1);

    writeChapter(first.res, chapterId);
    const next = await upstream(1);
    expect(next.body).toContain('too_short');
    expect(next.body).toContain('还差 900 字');
    const reconnect = await request(`/chat/runs/${runId}/stream`);
    const follow = reconnect.body!.getReader();
    const snapshot = await readFrame(follow);
    expect(snapshot).toMatchObject({
      type: 'snapshot', runId, workId, sessionId, assistantMessageId: assistantId,
      status: 'running', contentText: '前半段', changedChapterIds: [chapterId],
      agentActions: [expect.objectContaining({ toolName: 'update_chapter', status: 'applied' })],
    });
    const duplicate = await send(sessionId, data);
    expect(duplicate.status).toBe(200);
    chunk(next.res, { role: 'assistant', content: '后半段' }, 'stop');
    const delta = await readFrame(follow);
    expect(delta).toMatchObject({ type: 'text', delta: '后半段' });
    expect(delta.seq).toBeGreaterThan(snapshot.seq);
    expect(await readFrame(follow)).toMatchObject({ type: 'done', saved: true, hadError: false });
    expect((await follow.read()).done).toBe(true);
    const attached = events(await duplicate.text());
    expect(attached[0]).toMatchObject({ type: 'snapshot', runId, contentText: '前半段' });
    expect(attached.at(-1)).toMatchObject({ type: 'done', saved: true });
    const terminal = events(await (await request(`/chat/runs/${runId}/stream`)).text());
    expect(terminal).toMatchObject([
      { type: 'snapshot', status: 'completed', contentText: '前半段后半段' },
      { type: 'done', saved: true, aborted: false, hadError: false },
    ]);
    expect(sql.prepare('SELECT content_text FROM chat_messages WHERE id = ?').pluck().get(assistantId))
      .toBe('前半段后半段');
    expect(sql.prepare('SELECT word_count FROM chapters WHERE id = ?').pluck().get(chapterId)).toBe(1300);
    expect(sql.prepare('SELECT COUNT(*) FROM chat_messages WHERE client_request_id = ?').pluck().get('same')).toBe(2);
    const replay = events(await (await send(sessionId, data)).text());
    expect(replay[0]).toMatchObject({ type: 'meta', runId, assistantMessageId: assistantId });
    expect(replay).toContainEqual(expect.objectContaining({ type: 'work_changed', chapterIds: [chapterId] }));
    expect(replay).toContainEqual({ type: 'text', delta: '前半段后半段' });
    expect(requests).toHaveLength(2);
    expect(a.drainController.getSnapshot().activeStreams).toBe(0);
  });

  it('短篇未指定字数时不带长篇默认要求，模型可按原文完成回复', async () => {
    const { workId } = await json('/works', 'POST', { title: '短篇', workType: 'short' });
    const { session } = await json(`/chat/works/${workId}/sessions`, 'POST', {});
    const { reader } = await start(session.id);
    const { body, res } = await upstream(0);
    const system = JSON.parse(body).messages[0].content;
    expect(system).not.toContain('单章字数硬要求');
    expect(system).not.toContain('2400–2600');
    chunk(res, { content: '短篇已完成' }, 'stop');
    expect(await readFrame(reader)).toMatchObject({ type: 'text' });
    expect(await readFrame(reader)).toMatchObject({ type: 'done', saved: true });
  });

  it('三本书并行，第四本限流，同书互斥，聚合运行态和待确认删除，运行期间保护作品和会话', async () => {
    const one = await book('一');
    const two = await book('二');
    const three = await book('三');
    const four = await book('四');
    const { session: other } = await json(`/chat/works/${one.workId}/sessions`, 'POST', {});
    const primary = await start(one.sessionId);
    const first = await upstream(0);
    const second = await start(two.sessionId);
    const third = await start(three.sessionId);
    const conflict = await send(other.id);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      code: 'WORK_BUSY', activeRunId: primary.runId, activeSessionId: one.sessionId,
    });
    const limit = await send(four.sessionId);
    expect(limit.status).toBe(429);
    expect(await limit.json()).toMatchObject({ code: 'CONCURRENCY_LIMIT' });
    expect((await request(`/chat/sessions/${one.sessionId}`, 'DELETE')).status).toBe(409);
    expect((await request(`/works/${one.workId}`, 'DELETE')).status).toBe(409);
    const now = new Date().toISOString();
    a.dbCtx.sqlite.prepare(
      `INSERT INTO agent_action_logs (id,work_id,session_id,message_id,tool_call_id,tool_name,kind,status,created_at,updated_at)
       VALUES ('confirm', ?, ?, 'm', 't', 'request_delete_items', 'delete_request', 'pending_confirm', ?, ?)`,
    ).run(one.workId, other.id, now, now);
    const running = { xiaobaoRunning: true, xiaobaoRunningRunId: primary.runId,
      xiaobaoRunningSessionId: one.sessionId, xiaobaoPendingDeleteCount: 1 };
    expect((await json('/works')).works).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: one.workId, ...running }),
      expect.objectContaining({ id: two.workId, xiaobaoRunningRunId: second.runId }),
      expect.objectContaining({ id: three.workId, xiaobaoRunningRunId: third.runId }),
      expect.objectContaining({ id: four.workId, xiaobaoRunning: false }),
    ]));
    expect((await json('/works/' + one.workId)).work).toMatchObject(running);
    const list = await json(`/chat/works/${one.workId}/sessions`);
    expect(list).toMatchObject({ pendingDeleteCount: 1, activeRun: { runId: primary.runId, status: 'running' } });
    expect(list.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: one.sessionId, isRunning: true, activeRunId: primary.runId, pendingDeleteCount: 0 }),
      expect.objectContaining({ id: other.id, isRunning: false, activeRunId: null, pendingDeleteCount: 1 }),
    ]));
    chunk(first.res, { content: '完成' }, 'stop');
    await readFrame(primary.reader);
    expect(await readFrame(primary.reader)).toMatchObject({ type: 'done', saved: true });
    expect((await json('/works')).works).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: one.workId, xiaobaoRunning: false, xiaobaoRunningRunId: null }),
      expect.objectContaining({ id: two.workId, xiaobaoRunning: true }),
    ]));
    expect(await json(`/chat/sessions/${two.sessionId}/stop`, 'POST')).toMatchObject({ runId: second.runId });
    expect(await readFrame(second.reader)).toMatchObject({ type: 'done', aborted: true });
    expect(await json(`/chat/sessions/${two.sessionId}/stop`, 'POST')).toMatchObject({
      ok: true, runId: null, status: 'idle', accepted: false,
    });
    expect(await json(`/chat/runs/${third.runId}/stop`, 'POST')).toMatchObject({ ok: true, status: 'stopped' });
    expect(await readFrame(third.reader)).toMatchObject({ type: 'done', aborted: true });
    expect(await json(`/chat/runs/${third.runId}/stop`, 'POST')).toMatchObject({ status: 'stopped' });
    expect(a.dbCtx.sqlite.prepare('SELECT COUNT(*) FROM active_chat_streams').pluck().get()).toBe(0);
  });

  it('另一个槽从数据库追尾运行任务，收到文本、推理、工具日志和目录变化直至关闭', async () => {
    const { workId, sessionId, chapterId } = await book('追尾');
    b = slot();
    const sql = a.dbCtx.sqlite;
    const now = new Date().toISOString();
    const ownerId = sql.prepare('SELECT owner_id FROM works WHERE id = ?').pluck().get(workId) as string;
    expect(a.leaseManager.tryAcquireChatStreamWithLimits(sessionId, ownerId, { workId, leaseToken: 'remote-tok' })).toBe('acquired');
    sql.prepare(`INSERT INTO chat_runs(id, work_id, session_id, owner_id, owner_instance_id, lease_token,
      assistant_message_id, acc_text, started_at, updated_at)
      SELECT 'remote', work_id, id, owner_id, ?, 'remote-tok', 'msg', '前文', ?, ? FROM chat_sessions WHERE id = ?`)
      .run(a.leaseManager.instanceId, now, now, sessionId);
    const response = await request('/chat/runs/remote/stream', 'GET', undefined, b);
    const reader = response.body!.getReader();
    expect(await readFrame(reader)).toMatchObject({ type: 'snapshot', contentText: '前文', status: 'running' });
    const tool = { toolCallId: 't', toolName: 'update_chapter', label: '写入' };
    sql.prepare(`UPDATE chat_runs SET acc_text = '前文接续', acc_reasoning = '构思',
        running_tool_json = ?, retry_notice = '重连中', seq = 6 WHERE id = 'remote'`).run(JSON.stringify(tool));
    expect(await readFrame(reader)).toMatchObject({ type: 'retry', message: '重连中' });
    expect(await readFrame(reader)).toMatchObject({ type: 'reasoning', delta: '构思' });
    expect(await readFrame(reader)).toMatchObject({ type: 'tool_start', ...tool });
    expect(await readFrame(reader)).toMatchObject({ type: 'text', delta: '接续' });
    sql.prepare(`INSERT INTO agent_action_logs (id,work_id,session_id,message_id,tool_call_id,tool_name,kind,status,created_at,updated_at)
      VALUES ('entry', ?, ?, 'msg', 't', 'update_chapter', 'write', 'applied', ?, ?)`)
      .run(workId, sessionId, now, now);
    sql.prepare(`UPDATE chat_runs SET acc_text = '前文接续结尾', running_tool_json = NULL,
        changed_scopes_json = '["chapter"]', changed_chapter_ids_json = ?, status = 'completed',
        saved = 1, finished_at = ?, seq = 10 WHERE id = 'remote'`).run(JSON.stringify([chapterId]), now);
    expect(await readFrame(reader)).toMatchObject({ type: 'tool_end', action: { id: 'entry' } });
    expect(await readFrame(reader)).toMatchObject({ type: 'work_changed', scopes: ['chapter'], chapterIds: [chapterId] });
    expect(await readFrame(reader)).toMatchObject({ type: 'text', delta: '结尾' });
    expect(await readFrame(reader)).toMatchObject({ type: 'done', saved: true });
    expect((await reader.read()).done).toBe(true);
  });

  it('跨槽停止在工具事务内立即生效，静默上游也在下次轮询中停止', async () => {
    const { sessionId, chapterId } = await book('跨槽停止');
    b = slot();
    const first = await start(sessionId);
    const call = await upstream(0);
    const stopped = await json(`/chat/runs/${first.runId}/stop`, 'POST', {}, b);
    expect(stopped.runId).toBe(first.runId);
    expect(a.dbCtx.sqlite.prepare('SELECT cancel_requested_at FROM chat_runs WHERE id = ?')
      .pluck().get(first.runId)).toBeTruthy();
    writeChapter(call.res, chapterId);
    const frames = [];
    while (true) {
      const frame = await readFrame(first.reader);
      frames.push(frame);
      if (frame.type === 'done') break;
    }
    expect(frames.at(-1)).toMatchObject({ aborted: true });
    expect(a.dbCtx.sqlite.prepare('SELECT word_count FROM chapters WHERE id = ?').pluck().get(chapterId)).toBe(0);
    expect(a.dbCtx.sqlite.prepare('SELECT COUNT(*) FROM agent_action_logs').pluck().get()).toBe(0);
    const second = await start(sessionId);
    await upstream(1);
    await json(`/chat/sessions/${sessionId}/stop`, 'POST', {}, b);
    expect(await readFrame(second.reader)).toMatchObject({ type: 'done', aborted: true });
    expect(a.leaseManager.hasActiveChatStreamInTx(sessionId)).toBe(false);
  });

  it('重生成使用原提问之前的要求，工具写入后停止仍保留历史和新操作撤销入口', async () => {
    const { sessionId, chapterId } = await book('重生成后停止');
    const sql = a.dbCtx.sqlite;
    const insert = sql.prepare(`INSERT INTO chat_messages(id, session_id, role, content_text, created_at)
      VALUES (?, ?, ?, ?, ?)`);
    const history = ['每章2100-2400字', '好的', '开始写', '旧回复', '每章至少3500字', '后续回复'];
    history.forEach((text, i) => insert.run('m' + i, sessionId, i % 2 ? 'assistant' : 'user', text, new Date(i).toISOString()));
    const run = await start(sessionId, { regenerateFromMessageId: 'm3', contextTurns: 0 });
    const first = await upstream(0);
    expect(first.body).toContain('单章正文须严格控制在 2100–2400 字');
    expect(first.body).not.toContain('3500字');
    writeChapter(first.res, chapterId);
    await upstream(1);
    await json(`/chat/runs/${run.runId}/stop`, 'POST');
    const messages = sql.prepare('SELECT id FROM chat_messages WHERE session_id = ? ORDER BY created_at, rowid')
      .pluck().all(sessionId);
    expect(messages).toEqual([...history.map((_, i) => 'm' + i), run.assistantId]);
    expect(sql.prepare('SELECT status FROM agent_action_logs WHERE message_id = ?').pluck().get(run.assistantId))
      .toBe('applied');
    expect((await json(`/chat/messages/${run.assistantId}/undo`, 'POST')).ok).toBe(true);
    expect(sql.prepare('SELECT word_count FROM chapters WHERE id = ?').pluck().get(chapterId)).toBe(0);
  });

  it('旧任务失权后不提交工具日志，也不能释放新租约', async () => {
    const { sessionId } = await book('租约转移');
    const { reader } = await start(sessionId);
    const { res } = await upstream(0);
    const sql = a.dbCtx.sqlite;
    sql.prepare("UPDATE active_chat_streams SET lease_token = 'replacement' WHERE session_id = ?").run(sessionId);
    chunk(res, { tool_calls: [{
      index: 0, id: 'call-lost', type: 'function', function: { name: 'get_work_overview', arguments: '{}' },
    }] });
    chunk(res, {}, 'tool_calls');
    expect(await readFrame(reader)).toMatchObject({ type: 'tool_start' });
    expect(await readFrame(reader)).toMatchObject({ type: 'error' });
    expect(await readFrame(reader)).toMatchObject({ type: 'done', aborted: false, hadError: true, saved: false });
    expect(sql.prepare('SELECT COUNT(*) FROM agent_action_logs').pluck().get()).toBe(0);
    expect(a.leaseManager.isChatStreamOwned(sessionId, 'replacement')).toBe(true);
  });

  it('工具执行暂停空闲计时，应用关闭立即中断本槽并清理租约和订阅', async () => {
    const { sessionId, workId } = await book('应用关闭');
    const ownerId = a.dbCtx.sqlite.prepare('SELECT owner_id FROM works WHERE id = ?').pluck().get(workId) as string;
    b = slot({ idleTimeoutMs: 50 });
    const now = new Date().toISOString();
    const admission = b.chatRunManager.admit({ sessionId, workId, ownerId, startedAt: now, updatedAt: now }, () => {});
    if (admission.kind !== 'acquired') throw new Error('测试任务启动失败');
    let aborted = false;
    const stream = b.chatRunManager.start(admission.row, new AbortController().signal, async (run) => {
      run.emit({ type: 'tool_start', toolName: 'get_work_overview', toolCallId: 'hold', label: '读取中' });
      await new Promise<void>((resolve) => run.signal.addEventListener('abort', () => {
        aborted = true;
        resolve();
      }, { once: true }));
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(aborted).toBe(false);
    expect(b.drainController.getSnapshot().activeStreams).toBe(1);
    b.close();
    expect(aborted).toBe(true);
    expect(b.drainController.getSnapshot().activeStreams).toBe(0);
    b = undefined;
    expect(events(await stream.text()).at(-1)).toMatchObject({ type: 'done', hadError: true });
    expect(a.leaseManager.hasActiveChatStreamInTx(sessionId)).toBe(false);
    expect(a.dbCtx.sqlite.prepare('SELECT status FROM chat_runs WHERE id = ?').pluck().get(admission.row.id))
      .toBe('failed');
  });

  it('不允许其他用户读取或停止任务，禁用账号停止全部在途创作', async () => {
    const { user } = await json('/admin/users', 'POST', { username: 'writer', displayName: '作者', password });
    const author = await login('writer');
    const one = await book('作者一', author);
    const two = await book('作者二', author);
    const first = await start(one.sessionId, {}, a, author);
    const second = await start(two.sessionId, {}, a, author);
    expect((await request(`/chat/runs/${first.runId}/stream`)).status).toBe(404);
    expect((await request(`/chat/runs/${first.runId}/stop`, 'POST')).status).toBe(404);
    expect((await request(`/chat/sessions/${two.sessionId}/stop`, 'POST')).status).toBe(404);
    await json('/admin/users/' + user.id, 'PATCH', { status: 'disabled' });
    expect(await readFrame(first.reader)).toMatchObject({ type: 'done', aborted: true });
    expect(await readFrame(second.reader)).toMatchObject({ type: 'done', aborted: true });
    expect(a.drainController.getSnapshot().activeStreams).toBe(0);
  });

  it('清理崩溃槽位与过期终态，旧槽空作品字段仍然互斥', async () => {
    const { workId, sessionId } = await book('崩溃恢复');
    const sql = a.dbCtx.sqlite;
    const now = new Date().toISOString();
    sql.prepare(`INSERT INTO chat_runs(id, work_id, session_id, owner_id, owner_instance_id, started_at, updated_at)
      SELECT 'dead', work_id, id, owner_id, 'missing', ?, ? FROM chat_sessions WHERE id = ?`).run(now, now, sessionId);
    sql.prepare(`INSERT INTO chat_runs(id,work_id,session_id,owner_id,status,started_at,updated_at,finished_at)
      SELECT 'old', work_id, id, owner_id, 'completed', ?, ?, ? FROM chat_sessions WHERE id = ?`)
      .run(now, now, new Date(Date.now() - 90_000_000).toISOString(), sessionId);
    // 旧槽建表时没有作品列，新槽启动须为存量流补列且保留原有租约。
    expect(a.leaseManager.tryAcquireChatStream(sessionId)).toBe(true);
    sql.exec('ALTER TABLE active_chat_streams DROP COLUMN work_id');
    b = slot();
    expect(sql.prepare('SELECT work_id FROM active_chat_streams WHERE session_id = ?').pluck().get(sessionId)).toBe('');
    expect(sql.prepare(`SELECT id FROM chat_runs WHERE id = 'old'`).get()).toBeUndefined();
    const replay = events(await (await request('/chat/runs/dead/stream')).text());
    expect(replay).toMatchObject([
      { type: 'snapshot', status: 'failed', errorMessage: '服务重启导致本次创作中断，已完成的工作台修改已保留' },
      { type: 'done', hadError: true, saved: false },
    ]);
    const owner = sql.prepare('SELECT owner_id FROM works WHERE id = ?').pluck().get(workId) as string;
    expect(b.leaseManager.tryAcquireChatStreamWithLimits('new-slot', owner, { workId })).toBe('work_busy');
    expect(b.leaseManager.tryAcquireChatStreamWithLimits('editor-ai:other', owner, { workId })).toBe('acquired');
  });

  it.each([{ idleTimeoutMs: 80 }, { totalTimeoutMs: 100 }])('挂起超时转为失败并释放租约 %j', async (timeouts) => {
    const { sessionId } = await book('超时');
    b = slot(timeouts);
    const { reader, runId } = await start(sessionId, {}, b);
    expect(await readFrame(reader)).toMatchObject({ type: 'error', message: expect.stringMatching(/未响应|超时/) });
    expect(await readFrame(reader)).toMatchObject({ type: 'done', aborted: false, hadError: true });
    expect(a.dbCtx.sqlite.prepare('SELECT status FROM chat_runs WHERE id = ?').pluck().get(runId)).toBe('failed');
    expect(a.leaseManager.hasActiveChatStreamInTx(sessionId)).toBe(false);
  });

  it('【防回归-阻断1】重生成遇到 finish_reason=length 截断时保留原历史对话与后续轮次', async () => {
    const { sessionId } = await book('重生成截断保护');
    const sql = a.dbCtx.sqlite;
    sql.prepare(`INSERT INTO chat_messages(id,session_id,role,content_text,created_at) VALUES(?,?,?,?,?)`)
      .run('u1', sessionId, 'user', '第一问', '2026-01-01T00:00:01.000Z');
    sql.prepare(`INSERT INTO chat_messages(id,session_id,role,content_text,created_at) VALUES(?,?,?,?,?)`)
      .run('a1', sessionId, 'assistant', '原第一答', '2026-01-01T00:00:02.000Z');
    sql.prepare(`INSERT INTO chat_messages(id,session_id,role,content_text,created_at) VALUES(?,?,?,?,?)`)
      .run('u2', sessionId, 'user', '第二问', '2026-01-01T00:00:03.000Z');
    sql.prepare(`INSERT INTO chat_messages(id,session_id,role,content_text,created_at) VALUES(?,?,?,?,?)`)
      .run('a2', sessionId, 'assistant', '原第二答', '2026-01-01T00:00:04.000Z');

    const res = await send(sessionId, { regenerateFromMessageId: 'a1' });
    const req = await upstream(0);
    chunk(req.res, { content: '只生成半截' });
    chunk(req.res, {}, 'length');

    const evs = events(await res.text());
    expect(evs.at(-1)).toMatchObject({ type: 'done', saved: false, hadError: true });
    const { messages } = await json(`/chat/sessions/${sessionId}/messages`);
    expect(messages.map((m: { id: string }) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect(messages[1].contentText).toBe('原第一答');
  });

  it('【防回归-阻断3】工具首写后旧槽失权崩溃对账自动收尾占位，新槽撤销后旧槽收尾绝不覆写记录', async () => {
    const { sessionId, chapterId } = await book('失权占位收尾');
    const first = await start(sessionId, { prompt: '请写入第一章内容' });
    const req0 = await upstream(0);
    writeChapter(req0.res, chapterId);
    const req1 = await upstream(1);
    await first.reader.cancel();

    // 模拟旧槽心跳过期，由新槽 b 执行崩溃对账：任务标失败且占位消息收尾为可读文案（保留撤销入口）
    const expiredIso = new Date(Date.now() - 120_000).toISOString();
    a.dbCtx.sqlite.prepare(`UPDATE runtime_instances SET heartbeat_at = ? WHERE id = ?`)
      .run(expiredIso, a.leaseManager.instanceId);
    a.dbCtx.sqlite.prepare(`UPDATE active_chat_streams SET heartbeat_at = ? WHERE session_id = ?`)
      .run(expiredIso, sessionId);

    b = slot();
    b.chatRunManager.reconcileStaleRuns();
    const afterReconcile = await json(`/chat/sessions/${sessionId}/messages`, 'GET', undefined, b);
    const settledMsg = afterReconcile.messages.find((m: { id: string }) => m.id === first.assistantId);
    expect(settledMsg).toBeDefined();
    expect(settledMsg.contentText).not.toContain('小豹正在执行工作台操作');
    expect(settledMsg.agentActions.length).toBeGreaterThan(0);

    // 新槽撤销刚才写入的章节正文
    const undoRes = await json(`/chat/messages/${first.assistantId}/undo`, 'POST', undefined, b);
    expect(undoRes.ok).toBe(true);

    // 此时让失权的旧槽完成上游响应触发收尾：绝不能覆写消息内容
    chunk(req1.res, { content: '失权旧槽迟到内容' }, 'stop');
    await new Promise((r) => setTimeout(r, 80));

    const afterLateOldFinish = await json(`/chat/sessions/${sessionId}/messages`, 'GET', undefined, b);
    const finalMsg = afterLateOldFinish.messages.find((m: { id: string }) => m.id === first.assistantId);
    expect(finalMsg.contentText).not.toContain('失权旧槽迟到内容');
    expect(finalMsg.contentText).not.toContain('已完成上述工作台操作');
  });

  it('【防回归-阻断4】同书会话 B 运行时禁止会话 A 撤销，其他书正常撤销，B 结束后恢复', async () => {
    const book1 = await book('跨会话撤销保护');
    const book2 = await book('独立作品不受影响');
    const sessB = (await json(`/chat/works/${book1.workId}/sessions`, 'POST', {})).session.id as string;

    // 会话 A 先建一章并完成
    const runA = await start(book1.sessionId, { prompt: '写一章' });
    const reqA0 = await upstream(0);
    writeChapter(reqA0.res, book1.chapterId);
    const reqA1 = await upstream(1);
    chunk(reqA1.res, { content: '写完了' }, 'stop');
    while (!(await runA.reader.read()).done) { /* 读完 */ }

    // 另一本书也完成一次写入
    const runOther = await start(book2.sessionId, { prompt: '写一章' });
    const reqO0 = await upstream(2);
    writeChapter(reqO0.res, book2.chapterId);
    const reqO1 = await upstream(3);
    chunk(reqO1.res, { content: '写完了' }, 'stop');
    while (!(await runOther.reader.read()).done) { /* 读完 */ }

    // 会话 B 开始在 book1 中运行
    const runB = await start(sessB, { prompt: '继续写' });
    const reqB0 = await upstream(4);

    // 同书会话 A 尝试撤销必须被 409 拦下
    const blockedUndo = await request(`/chat/messages/${runA.assistantId}/undo`, 'POST');
    expect(blockedUndo.status).toBe(409);

    // 另一本书的撤销完全正常 200
    const otherUndo = await request(`/chat/messages/${runOther.assistantId}/undo`, 'POST');
    expect(otherUndo.status).toBe(200);

    // 结束会话 B 后，会话 A 恢复可撤销
    chunk(reqB0.res, { content: '完成' }, 'stop');
    while (!(await runB.reader.read()).done) { /* 读完 */ }
    const allowedUndo = await request(`/chat/messages/${runA.assistantId}/undo`, 'POST');
    expect(allowedUndo.status).toBe(200);
  });

  it('【防回归-阻断5】跨槽追尾同一章先写 1300 字后补写 700 字，收到两次 work_changed', async () => {
    const { sessionId, chapterId } = await book('跨槽同章补写');
    const run = await start(sessionId, { prompt: '每章至少2000字，写第一章' });
    await run.reader.cancel();
    b = slot();

    const tailRes = await request(`/chat/runs/${run.runId}/stream`, 'GET', undefined, b);
    const tailPromise = tailRes.text();

    // 第一次写入 1300 字（不达标）
    const req0 = await upstream(0);
    writeChapter(req0.res, chapterId);
    const req1 = await upstream(1);
    // 等待超过一个跨槽轮询周期（500ms）后，再对同一章 append 补足 750 字
    await new Promise((r) => setTimeout(r, 650));
    chunk(req1.res, {
      tool_calls: [{
        index: 0, id: 'call-append', type: 'function',
        function: {
          name: 'update_chapter',
          arguments: JSON.stringify({ chapterId, contentMode: 'append', contentText: '雪'.repeat(750) }),
        },
      }],
    });
    chunk(req1.res, {}, 'tool_calls');
    const req2 = await upstream(2);
    chunk(req2.res, { content: '已补足字数。' }, 'stop');

    const evs = events(await tailPromise);
    const workChanges = evs.filter(
      (e) => e.type === 'work_changed' && Array.isArray(e.chapterIds) && e.chapterIds.includes(chapterId),
    );
    expect(workChanges.length).toBeGreaterThanOrEqual(2);
    expect(evs.at(-1)).toMatchObject({ type: 'done', saved: true, hadError: false });
  });

  it('【防回归-阻断9 & 建议3】空章 append 核验字数、跨轮延续拦跳章、清空解除、失败摘要不泄工具名', async () => {
    const { workId, sessionId, chapterId } = await book('空章追加与跨轮拦截');
    const ch2 = (
      await json(`/works/${workId}/chapters`, 'POST', {
        volumeId: (await json(`/works/${workId}`)).work.volumes[0].id,
        title: '第二章',
      })
    ).chapter.id as string;

    // 第 1 轮：对空章用 append 写 1200 字，应标记 too_short 并拦跳写第二章
    const r1 = await start(sessionId, { prompt: '每章至少2000字，先写第一章' });
    const req0 = await upstream(0);
    chunk(req0.res, {
      tool_calls: [{
        index: 0, id: 'c1', type: 'function',
        function: {
          name: 'update_chapter',
          arguments: JSON.stringify({ chapterId, contentMode: 'append', contentText: '雨'.repeat(1200) }),
        },
      }],
    });
    chunk(req0.res, {}, 'tool_calls');
    const req1 = await upstream(1);
    expect(req1.body).toContain('too_short');
    // 模型偷懒结束第 1 轮，未补足第一章
    chunk(req1.res, { content: '先写到这里。' }, 'stop');
    while (!(await r1.reader.read()).done) { /* 读完 */ }

    // 第 2 轮：作者发“继续写下一章”，模型试图直接写第二章正文，必须被跨轮短章拦截！
    const r2 = await start(sessionId, { prompt: '继续写下一章' });
    const req2 = await upstream(2);
    chunk(req2.res, {
      tool_calls: [{
        index: 0, id: 'c2', type: 'function',
        function: {
          name: 'update_chapter',
          arguments: JSON.stringify({ chapterId: ch2, contentText: '云'.repeat(2200) }),
        },
      }],
    });
    chunk(req2.res, {}, 'tool_calls');
    const req3 = await upstream(3);
    expect(req3.body).toContain('严禁跳章');

    // 清空第一章正文后解除拦截，再写第二章 2200 字成功放行
    chunk(req3.res, {
      tool_calls: [{
        index: 0, id: 'c3', type: 'function',
        function: {
          name: 'update_chapter',
          arguments: JSON.stringify({ chapterId, contentText: '' }),
        },
      }],
    });
    chunk(req3.res, {}, 'tool_calls');
    const req4 = await upstream(4);
    chunk(req4.res, {
      tool_calls: [{
        index: 0, id: 'c4', type: 'function',
        function: {
          name: 'update_chapter',
          arguments: JSON.stringify({ chapterId: ch2, contentText: '云'.repeat(2200) }),
        },
      }],
    });
    chunk(req4.res, {}, 'tool_calls');
    const req5 = await upstream(5);
    const lastToolPayload = JSON.parse(req5.body).messages.at(-1)?.content ?? '';
    expect(String(lastToolPayload)).toContain('"wordCountStatus":"ok"');
    chunk(req5.res, { content: '第二章已写完。' }, 'stop');
    while (!(await r2.reader.read()).done) { /* 读完 */ }

    // 作者可见失败摘要绝不暴露内部工具名
    expect(
      formatUserFacingToolFailureSummary(
        'batch_create_chapters',
        '禁止通过 batch_create_chapters 一次性写入多章正文。',
      ),
    ).toBe('请先建好章纲，再逐章写正文');
    expect(
      formatUserFacingToolFailureSummary(
        'update_chapter',
        "《第一章》当前实测仅 1300 字，未达到要求（2000–2500 字，还差 700 字）。严禁跳章，请先对《第一章》调用 update_chapter(contentMode='append') 补足字数。",
      ),
    ).toBe('《第一章》还差 700 字，补足后再写下一章');
  });

  it('【防回归-阻断8 & 建议2】书架筛选仍返回全账号运行总数，且返回最近任务终态以区分完成/停止/失败', async () => {
    const b1 = await book('仙侠甲');
    const b2 = await book('都市乙');
    const r1 = await start(b1.sessionId, { prompt: '请写仙侠甲' });
    const r2 = await start(b2.sessionId, { prompt: '请写都市乙' });
    const reqA = await upstream(0);
    const reqB = await upstream(1);
    const reqForB2 = reqA.body.includes('都市乙') ? reqA : reqB;

    // 按关键词只筛选出 1 本书，但 runningXiaobaoTotal 必须为全账号真实总数 2
    const filtered = await json('/works?q=%E4%BB%99%E4%BE%A0');
    expect(filtered.works).toHaveLength(1);
    expect(filtered.runningXiaobaoTotal).toBe(2);

    // 显式停止 b1、正常完成 b2
    const stopRes = await json(`/chat/runs/${r1.runId}/stop`, 'POST');
    expect(stopRes).toMatchObject({ ok: true, status: 'stopped', accepted: true });
    while (!(await r1.reader.read()).done) { /* 读完 */ }

    chunk(reqForB2.res, { content: '写好了' }, 'stop');
    while (!(await r2.reader.read()).done) { /* 读完 */ }

    const list = await json('/works');
    const w1 = list.works.find((w: { id: string }) => w.id === b1.workId);
    const w2 = list.works.find((w: { id: string }) => w.id === b2.workId);
    expect(list.runningXiaobaoTotal).toBe(0);
    expect(w1).toMatchObject({ xiaobaoRunning: false, xiaobaoLastRunId: r1.runId, xiaobaoLastRunStatus: 'stopped' });
    expect(w2).toMatchObject({ xiaobaoRunning: false, xiaobaoLastRunId: r2.runId, xiaobaoLastRunStatus: 'completed' });
  });

  it('【防回归-第2轮阻断1】重生成有前置开场白但耗尽 120 步工具调用停在 tool_calls，仍保留原历史', async () => {
    const { sessionId } = await book('重生成步数耗尽保护');
    const sql = a.dbCtx.sqlite;
    sql.prepare(`INSERT INTO chat_messages(id,session_id,role,content_text,created_at) VALUES(?,?,?,?,?)`)
      .run('u1', sessionId, 'user', '第一问', '2026-01-01T00:00:01.000Z');
    sql.prepare(`INSERT INTO chat_messages(id,session_id,role,content_text,created_at) VALUES(?,?,?,?,?)`)
      .run('a1', sessionId, 'assistant', '原第一答', '2026-01-01T00:00:02.000Z');
    sql.prepare(`INSERT INTO chat_messages(id,session_id,role,content_text,created_at) VALUES(?,?,?,?,?)`)
      .run('u2', sessionId, 'user', '第二问', '2026-01-01T00:00:03.000Z');
    sql.prepare(`INSERT INTO chat_messages(id,session_id,role,content_text,created_at) VALUES(?,?,?,?,?)`)
      .run('a2', sessionId, 'assistant', '原第二答', '2026-01-01T00:00:04.000Z');

    const res = await send(sessionId, { regenerateFromMessageId: 'a1' });
    for (let step = 0; step < 120; step++) {
      const req = await upstream(step);
      if (step === 0) {
        chunk(req.res, { content: '我先查一下。' });
      }
      chunk(req.res, {
        tool_calls: [{
          index: 0, id: `ov-${step}`, type: 'function',
          function: { name: 'get_work_overview', arguments: '{}' },
        }],
      });
      chunk(req.res, {}, 'tool_calls');
    }
    const evs = events(await res.text());
    expect(evs.at(-1)).toMatchObject({ type: 'done', saved: false, hadError: true });
    const { messages } = await json(`/chat/sessions/${sessionId}/messages`);
    expect(messages.map((m: { id: string }) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
  }, 15_000);

  it('【防回归-第2轮阻断2】按 clientRequestId 停止绝不误停同会话别处的新任务', async () => {
    const { sessionId } = await book('精准请求键停止');
    const active = await start(sessionId, { prompt: '正常任务', clientRequestId: 'req-other-device' });
    await upstream(0);

    // 用另一请求键请求停止必须返回 idle，绝不影响正在运行的 req-other-device
    const missStop = await json(`/chat/sessions/${sessionId}/stop`, 'POST', {
      clientRequestId: 'req-cancelled-local',
    });
    expect(missStop).toMatchObject({ ok: true, runId: null, status: 'idle', accepted: false });
    expect(a.chatRunManager.sessionBusy(sessionId)).toBe(true);

    // 用匹配的请求键停止立刻命中并中止
    const hitStop = await json(`/chat/sessions/${sessionId}/stop`, 'POST', {
      clientRequestId: 'req-other-device',
    });
    expect(hitStop).toMatchObject({ ok: true, runId: active.runId, status: 'stopped', accepted: true });
    expect(await readFrame(active.reader)).toMatchObject({ type: 'done', aborted: true });
  });

  it('【防回归-第2轮阻断3】进程健康但仅任务租约过期时对账释放占书、收尾占位并允许重新准入', async () => {
    const { workId, sessionId, chapterId } = await book('仅租约过期自愈');
    const first = await start(sessionId, { prompt: '请写入第一章' });
    const req0 = await upstream(0);
    writeChapter(req0.res, chapterId);
    await upstream(1);
    await first.reader.cancel();

    // 保持进程心跳健康，但仅令 active_chat_streams 租约心跳过期
    const expiredIso = new Date(Date.now() - 120_000).toISOString();
    a.dbCtx.sqlite.prepare(`UPDATE active_chat_streams SET heartbeat_at = ? WHERE session_id = ?`)
      .run(expiredIso, sessionId);

    b = slot();
    b.chatRunManager.reconcileStaleRuns();
    expect(b.dbCtx.sqlite.prepare('SELECT status FROM chat_runs WHERE id = ?').pluck().get(first.runId)).toBe('failed');
    const { messages } = await json(`/chat/sessions/${sessionId}/messages`, 'GET', undefined, b);
    const settled = messages.find((m: { id: string }) => m.id === first.assistantId);
    expect(settled.contentText).not.toContain('小豹正在执行工作台操作');

    // 此时可正常撤销，也可直接发起新任务准入（不再永久 409 占书）
    expect((await request(`/chat/messages/${first.assistantId}/undo`, 'POST', undefined, b)).status).toBe(200);
    const second = await start(sessionId, { prompt: '重新开始创作' }, b);
    const req2 = await upstream(2);
    chunk(req2.res, { content: '重新准入成功' }, 'stop');
    while (!(await second.reader.read()).done) { /* 读完 */ }
    expect((await json(`/chat/works/${workId}/sessions`, 'GET', undefined, b)).activeRun).toBeNull();
  });

  it('【防回归-第2轮阻断9 & 10】批量单章短稿跨轮仍拦、局部改写不误标短章、否定跳过语境不放行', async () => {
    const { workId, sessionId, chapterId } = await book('结构化短章追踪');
    const ch2 = (
      await json(`/works/${workId}/chapters`, 'POST', {
        volumeId: (await json(`/works/${workId}`)).work.volumes[0].id,
        title: '第二章',
      })
    ).chapter.id as string;

    // 预置第一章已有 3 字手写短段：局部 replace_segment 豁免，绝不误标为短章
    a.dbCtx.sqlite
      .prepare(`UPDATE chapters SET content_text = '旧三字', content_json = ?, word_count = 3 WHERE id = ?`)
      .run(JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '旧三字' }] }] }), chapterId);

    const r1 = await start(sessionId, { prompt: '每章至少2000字，把第一章里的旧三字改成新三字' });
    const req0 = await upstream(0);
    chunk(req0.res, {
      tool_calls: [{
        index: 0, id: 'seg1', type: 'function',
        function: {
          name: 'update_chapter',
          arguments: JSON.stringify({ chapterId, contentMode: 'replace_segment', targetSegment: '旧三字', contentText: '新三字' }),
        },
      }],
    });
    chunk(req0.res, {}, 'tool_calls');
    const req1 = await upstream(1);
    chunk(req1.res, { content: '局部改写完成' }, 'stop');
    while (!(await r1.reader.read()).done) { /* 读完 */ }

    // 下一轮用 batch_create_chapters 新建单章写 1200 字：前面局部改写未误拦，本轮正常写入并标记短章
    const r2 = await start(sessionId, { prompt: '建第三章写一版正文' });
    const req2 = await upstream(2);
    chunk(req2.res, {
      tool_calls: [{
        index: 0, id: 'bc1', type: 'function',
        function: {
          name: 'batch_create_chapters',
          arguments: JSON.stringify({ chapters: [{ title: '第三章', contentText: '月'.repeat(1200) }] }),
        },
      }],
    });
    chunk(req2.res, {}, 'tool_calls');
    const req3 = await upstream(3);
    expect(req3.body).toContain('too_short');
    chunk(req3.res, { content: '已建第三章' }, 'stop');
    while (!(await r2.reader.read()).done) { /* 读完 */ }

    // 第三轮作者说“不要跳过上一章，先补足再写第二章”：绝不误判为跳过，模型企图直写第二章被拦！
    const r3 = await start(sessionId, { prompt: '不要跳过上一章，先补足再写第二章' });
    const req4 = await upstream(4);
    chunk(req4.res, {
      tool_calls: [{
        index: 0, id: 'jump2', type: 'function',
        function: {
          name: 'update_chapter',
          arguments: JSON.stringify({ chapterId: ch2, contentText: '星'.repeat(2300) }),
        },
      }],
    });
    chunk(req4.res, {}, 'tool_calls');
    const req5 = await upstream(5);
    expect(req5.body).toContain('严禁跳章');
    chunk(req5.res, { content: '收到，先去补足第三章。' }, 'stop');
    while (!(await r3.reader.read()).done) { /* 读完 */ }
  });

  it('【防回归】历史工作台操作记录绝不拼入 assistant 历史消息以防模型复读，且模型误输出的伪造记录落库前自动剥离', async () => {
    const { workId, sessionId, chapterId } = await book('操作记录防复读');

    // 第一轮执行一次写章操作，且模拟模型在回复末尾意外仿写了 [工作台操作记录：...]
    const r1 = await start(sessionId, { prompt: '帮我更新第一章正文' });
    const req0 = await upstream(0);
    chunk(req0.res, {
      tool_calls: [{
        index: 0, id: 'w1', type: 'function',
        function: {
          name: 'update_chapter',
          arguments: JSON.stringify({ chapterId, contentText: '红油锅底翻滚不息。' }),
        },
      }],
    });
    chunk(req0.res, {}, 'tool_calls');
    const req1 = await upstream(1);
    chunk(
      req1.res,
      {
        content:
          '已完成第一章写入。\n[工作台操作记录：《第一章》：写入正文（9 字）（已写入）]',
      },
      'stop',
    );
    while (!(await r1.reader.read()).done) { /* 读完 */ }

    // 1. 落库后的回复应已剥离伪造的 [工作台操作记录：...]
    const { messages } = await json(`/chat/sessions/${sessionId}/messages`);
    const firstReply = messages.find((m: { role: string }) => m.role === 'assistant');
    expect(firstReply.contentText).toBe('已完成第一章写入。');
    expect(firstReply.contentText).not.toContain('工作台操作记录');

    // 2. 即使老数据库里已有被旧版污染的历史 assistant 文本，第二轮发给上游时也必须清洗且只通过 system 传递近期操作
    a.dbCtx.sqlite
      .prepare('UPDATE chat_messages SET content_text = ? WHERE id = ?')
      .run(
        '历史遗留汇报。\n[工作台操作记录：《第一章》：写入正文（9 字）（已写入）]',
        firstReply.id,
      );

    const r2 = await start(sessionId, { prompt: '再帮我看看接下来怎么写' });
    const req2 = await upstream(2);
    const parsedReq2 = JSON.parse(req2.body) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    const systemMsg = parsedReq2.messages.find((m) => m.role === 'system');
    const assistantMsgs = parsedReq2.messages.filter((m) => m.role === 'assistant');

    expect(typeof systemMsg?.content === 'string' ? systemMsg.content : '').toContain(
      '本会话近期工作台已执行操作',
    );
    expect(typeof systemMsg?.content === 'string' ? systemMsg.content : '').toContain('写入正文');
    expect(assistantMsgs.length).toBeGreaterThan(0);
    for (const am of assistantMsgs) {
      const text = typeof am.content === 'string' ? am.content : JSON.stringify(am.content);
      expect(text).not.toContain('工作台操作记录');
    }

    chunk(req2.res, { content: '下一章可以从婚宴订单切入。' }, 'stop');
    while (!(await r2.reader.read()).done) { /* 读完 */ }
  });
});
