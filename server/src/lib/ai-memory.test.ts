import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { streamText } from 'ai';
import { estimateTokens, type MentionRef, type ProviderProtocol } from '@luobi/shared';
import { openDatabase, type DatabaseContext } from '../db/index.js';
import { initializeDatabase, syncChapterFts } from '../db/init.js';
import type { AppConfig } from '../config.js';
import { encryptSecret } from './crypto.js';
import {
  createLanguageModelFromTarget, testProviderConnection, parseCustomHeaders, formatUpstreamErrorMessage,
  resolveSafeTemperature, type ResolvedModelTarget,
} from './relay.js';
import {
  assembleNovelContext, MemoryJobRunner, parseExtractedMemoryJson, resolveDefaultMemoryModel,
  type AssembleContextInput, type ExtractedChapterMemory,
} from './memory.js';

const key = 'mock-only-abcdef123456';
const config: AppConfig = {
  port: 0, host: '127.0.0.1', dataDir: '', dbPath: ':memory:', exportsDir: '', coversDir: '', attachmentsDir: '',
  appSecret: 'local-test-secret', initAdminUsername: 'tester', initAdminPassword: 'Test-Admin-Pass-2026!',
  initAdminDisplayName: '测试作者', publicOrigins: [], trustProxy: false, memoryJobConcurrency: 2, isProduction: false, webDistDir: '',
  legacyAssetsDir: '', drainTimeoutMs: 5000,
};

function extracted(summaryText: string): ExtractedChapterMemory {
  return { summaryText, keyFacts: ['帽沿有裂痕'], characterChanges: [{ name: '阿七', change: '得到青伞' }],
    newHooks: ['卷宗缺页'], resolvedHooks: ['旧账'] };
}

describe('中转站协议', () => {
  const requests: Array<{ url: string; headers: IncomingHttpHeaders }> = [];
  let baseUrl: string;
  const server = createServer(async (req, res) => {
    const url = req.url!;
    requests.push({ url, headers: req.headers });
    const data: Buffer[] = [];
    for await (const chunk of req) data.push(chunk);
    if (req.headers['x-fail']) {
      res.writeHead(Number(req.headers['x-fail']), { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: baseUrl + '/' + key } }));
      return;
    }
    if (url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: '一' }, { id: '二' }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (body: object) => res.write('data: ' + JSON.stringify(body) + '\n\n');
    if (url === '/v1/chat/completions') {
      const model = JSON.parse(Buffer.concat(data).toString()).model;
      const frame = (delta: object, reason?: string) => event({ choices: [{ delta, finish_reason: reason ?? null }] });
      frame({ role: 'assistant', [model === 'other-field' ? 'reasoning' : 'reasoning_content']: '字段思考' });
      for (const content of ['<thi','nk>标签思考</th','ink>','收到']) frame({ content });
      frame({}, 'stop');
      res.write('data: [DONE]\n\n');
    } else if (url === '/v1/responses') {
      const item = { id: 'msg1', type: 'message', role: 'assistant', content: [] };
      event({ type: 'response.output_item.added', output_index: 0, item });
      event({ type: 'response.output_text.delta', item_id: 'msg1', output_index: 0, delta: '收到' });
      event({ type: 'response.output_item.done', output_index: 0, item });
      event({ type: 'response.completed', response: { id: 'r', model: 'm', created_at: 1, usage: { input_tokens: 1, output_tokens: 2 } } });
    } else if (url === '/v1/messages') {
      event({ type: 'message_start', message: { id: 'm', role: 'assistant', usage: { input_tokens: 1 } } });
      event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '收到' } });
      event({ type: 'content_block_stop', index: 0 });
      event({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } });
      event({ type: 'message_stop' });
    } else if (url.startsWith('/v1/models/m:streamGenerateContent')) {
      event({ candidates: [{ content: { role: 'model', parts: [{ text: '收到' }] }, finishReason: 'STOP' }] });
    }
    res.end();
  });

  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1';
  });
  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

  it.each(['openai_compatible','openai_responses','anthropic','google'] as ProviderProtocol[])(
    '%s 使用协议对应的生成接口、鉴权头和自定义头并读取正文流', async protocol => {
      const result = await testProviderConnection({ protocol, baseUrl: baseUrl + '/', apiKey: key, modelId: 'm',
        customHeaders: { 'x-project': 'luobi' } });
      expect(result).toMatchObject({ ok: true, sampleText: '收到' });
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
      const headers = requests.at(-1)!.headers;
      expect(headers['x-project']).toBe('luobi');
      if (protocol === 'google') expect(headers['x-goog-api-key']).toBe(key);
      else if (protocol === 'anthropic') expect(headers['x-api-key']).toBe(key);
      else expect(headers.authorization).toBe('Bearer ' + key);
      if (protocol === 'openai_compatible') {
        expect(result.sampleReasoning).toContain('字段思考');
        expect(result.sampleReasoning).toContain('标签思考');
      }
    });

  it('直接构造的模型将 reasoning 别名和跨帧 think 标签分别导出为思考', async () => {
    const target: ResolvedModelTarget = { providerId: 'p', providerName: '模拟', protocol: 'openai_compatible',
      baseUrl, apiKey: key, modelId: 'other-field', modelConfigId: 'm', displayName: '模型', contextLimit: 10000,
      maxOutputTokens: 100, supportsReasoning: true, reasoningFormat: 'think_tag', supportsTemperature: true,
      maxTemperature: 1, customHeaders: {} };
    const result = streamText({ model: createLanguageModelFromTarget(target), prompt: '试写' });
    let reasoning = '';
    let text = '';
    for await (const part of result.fullStream) {
      if (part.type === 'error') throw part.error;
      if (part.type === 'reasoning-delta') reasoning += part.text;
      if (part.type === 'text-delta') text += part.text;
    }
    expect(text).toBe('收到');
    expect(reasoning).toContain('字段思考');
    expect(reasoning).toContain('标签思考');
  });

  it('读取目录并统计模型', async () => {
    expect(await testProviderConnection({ protocol: 'openai_compatible', baseUrl, apiKey: key }))
      .toMatchObject({ ok: true, availableModelCount: 2 });
    expect(requests.at(-1)?.url).toBe('/v1/models');
  });

  it.each([[401, '认证'], [429, '限额']] as const)('%i 目录与模型错误均脱敏', async (status, hint) => {
    for (const modelId of [undefined, 'm']) {
      const result = await testProviderConnection({ protocol: 'openai_compatible', baseUrl, apiKey: key, modelId,
        customHeaders: { 'x-fail': String(status) } });
      expect(result.ok).toBe(false);
      expect(result.message).toContain(hint);
      expect(JSON.stringify(result)).not.toMatch(/127\.0\.0|abcdef|mock-only/);
    }
  });

  it('钳制温度、过滤请求头并用固定文案描述超时及网络错误', () => {
    expect(resolveSafeTemperature(1, false, 1)).toBeUndefined();
    expect(resolveSafeTemperature(2, true, 0.8)).toBe(0.8);
    expect(resolveSafeTemperature(-1, true, 1)).toBe(0);
    expect(resolveSafeTemperature(undefined, true, 1)).toBeUndefined();
    expect(parseCustomHeaders('{')).toEqual({});
    expect(parseCustomHeaders('["a"]')).toEqual({});
    expect(parseCustomHeaders('{"X-Test":"好","N":3}')).toEqual({ 'X-Test': '好' });
    expect(formatUpstreamErrorMessage(new Error('fetch failed ' + key))).toContain('网络');
    expect(formatUpstreamErrorMessage({ cause: { code: 'ETIMEDOUT' } })).toContain('超时');
    for (const status of [402,403,404,500,502,503,504]) {
      expect(formatUpstreamErrorMessage({ status, message: baseUrl + key })).toMatch(/[\u4e00-\u9fff]/);
    }
  });
});

describe('小说上下文与记忆队列', () => {
  let ctx: DatabaseContext;
  let owner: string;
  let base: AssembleContextInput;
  const now = '2026-01-01';
  beforeEach(() => {
    ctx = openDatabase(':memory:');
    initializeDatabase(ctx.sqlite, ctx.db, config);
    const sql = ctx.sqlite;
    owner = sql.prepare<[], { id: string }>('SELECT id FROM users').get()!.id;
    sql.prepare('INSERT INTO works(id,owner_id,title,tags_json,outline_text,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
      .run('book', owner, '归舟', '["古代悬疑"]', '陆舟终将归乡', now, now);
    const volume = sql.prepare('INSERT INTO volumes(id,work_id,title,sort_order,outline_text,created_at,updated_at) VALUES(?,?,?,?,?,?,?)');
    volume.run('v1','book','旧卷',1,'旧卷纲',now,now);
    volume.run('v2','book','新卷',2,'同舟过关',now,now);
    const chapter = sql.prepare(`INSERT INTO chapters(id,work_id,volume_id,sort_order,title,outline_text,content_text,created_at,updated_at)
      VALUES(?,'book',?,?,?,?,?,?,?)`);
    chapter.run('ancient','v1',1,'初会','','他翻看初霜手札，发现锁孔里藏着第三枚银钉。',now,now);
    sql.prepare("UPDATE chapters SET status='done' WHERE id='ancient'").run();
    chapter.run('near','v2',1,'渡口','','船绳应声而断。',now,now);
    chapter.run('current','v2',2,'城门','阿七寻访雾城','街灯初上，他叩开城门。',now,now);
    chapter.run('future','v2',3,'大结局','','初霜手札 结局独有的剧透',now,now);
    syncChapterFts(sql,'ancient','book','初会','他翻看初霜手札，发现锁孔里藏着第三枚银钉。');
    syncChapterFts(sql,'future','book','大结局','初霜手札 结局独有的剧透');
    sql.prepare("INSERT INTO characters(id,work_id,name,aliases_json,profile_text,current_state_text,created_at,updated_at) VALUES('p','book','陆舟',?,?,?,?,?)")
      .run('["阿七"]','随身带竹笛','右手旧伤',now,now);
    sql.prepare("INSERT INTO world_settings(id,work_id,title,content_text,created_at,updated_at) VALUES('w','book','雾城','夜禁三更',?,?)").run(now,now);
    sql.prepare("INSERT INTO inspirations(id,work_id,title,content_text,created_at,updated_at) VALUES('i','book','灵感','雨能显影',?,?)").run(now,now);
    sql.prepare("INSERT INTO chapter_memories(id,work_id,chapter_id,summary_text,updated_at) VALUES('cm','book','near','守卫换岗',?)").run(now);
    sql.prepare("INSERT INTO volume_memories(id,work_id,volume_id,summary_text,updated_at) VALUES('vm','book','v1','旧卷寻找银匠',?)").run(now);
    sql.prepare("INSERT INTO foreshadowings(id,work_id,title,status,created_at,updated_at) VALUES('h','book','旧账','open',?,?),('h2','book','已了往事','resolved',?,?)")
      .run(now,now,now,now);
    sql.prepare("INSERT INTO chat_attachments(id,work_id,owner_id,file_name,content_text,created_at) VALUES('file','book',?,'证词.txt','抄录证言',?)").run(owner,now);
    base = { ...ctx, workId: 'book', ownerId: owner, mode: 'free', userPrompt: '续写开门一幕', currentChapterId: 'current',
      mentions: [], attachmentIds: [], history: [], contextTurns: 2 };
  });
  afterEach(() => ctx.close());

  it('自由模式精确带入八类引用、技能、选区、附件，已删除项保留提示', () => {
    const mentions: MentionRef[] = [
      { type: 'tags', label: '标签' }, { type: 'outline', label: '总纲' }, { type: 'character', id: 'p', label: '陆舟' },
      { type: 'chapter', id: 'near', label: '渡口原文' }, { type: 'chapter_outline', id: 'current', label: '本章章纲' },
      { type: 'volume_outline', id: 'v2', label: '卷纲' }, { type: 'inspiration', id: 'i', label: '灵感' },
      { type: 'worldview', id: 'w', label: '世界设定' }, { type: 'chapter', id: 'gone', label: '删章' },
    ];
    const result = assembleNovelContext({ ...base, mentions, attachmentIds: ['file'], selectedText: '作者画线处', skillSystemPrompt: '保留文言韵味' });
    const text = result.messages.at(-1)!.content;
    for (const piece of ['古代悬疑','陆舟终将归乡','随身带竹笛','右手旧伤','船绳应声而断','阿七寻访雾城','同舟过关',
      '雨能显影','夜禁三更','已删除','作者画线处','抄录证言']) expect(text).toContain(piece);
    expect(result.system).toContain('保留文言韵味');
    expect(result.contextPreview).toContain('本轮引用：渡口');
    expect(result.resolvedMentions.some((m) => m.type === 'chapter' && m.label === '渡口')).toBe(true);
    expect(text).not.toContain('旧卷寻找银匠');
    expect(text).not.toContain('守卫换岗');
  });

  it.each(['free','novel_assistant'] as const)('%s 按完整对话轮数截断，历史引用仅保留标记', mode => {
    const input = { ...base, mode, history: [
      { role: 'user' as const, contentText: '已过期的问句', mentions: [] },
      { role: 'assistant' as const, contentText: '已过期的回答', mentions: [] },
      { role: 'user' as const, contentText: '拟一份场景', mentions: [{ type: 'inspiration' as const, label: '雨景备忘', id: 'i' }] },
      { role: 'assistant' as const, contentText: '先设地点', mentions: [] },
    ], contextTurns: 1 };
    const result = assembleNovelContext(input);
    expect(result.messages.map(m => m.role)).toEqual(['user','assistant','user']);
    expect(result.messages[0]!.content).toContain('@雨景备忘');
    expect(JSON.stringify(result.messages)).not.toMatch(/雨能显影|已过期/);
    expect(assembleNovelContext({ ...input, contextTurns: 0 }).messages).toHaveLength(1);
  });

  it('长篇模式组合近文、卷章记忆、别名命中的人物状态、相关设定和未回收伏笔', () => {
    const result = assembleNovelContext({ ...base, mode: 'novel_assistant' });
    const text = result.messages.at(-1)!.content;
    for (const piece of ['阿七寻访雾城','叩开城门','船绳应声而断','陆舟终将归乡','旧卷寻找银匠','守卫换岗',
      '随身带竹笛','右手旧伤','夜禁三更','旧账']) expect(text).toContain(piece);
    expect(text).not.toMatch(/已了往事|结局独有的剧透|雨能显影|银钉/);
    expect(result.contextPreview.at(-1)).toContain('自动带入');
    ctx.sqlite.prepare("UPDATE chapters SET status='writing' WHERE id='ancient'").run();
    expect(assembleNovelContext({ ...base, mode: 'novel_assistant' }).messages.at(-1)!.content)
      .not.toContain('旧卷寻找银匠');
  });

  it('FTS5 找回早年章节句中关键词，排除未来章节和索引外内容', () => {
    const input = { ...base, mode: 'novel_assistant' as const, userPrompt: '请查前文“初霜手札”藏着什么？' };
    const result = assembleNovelContext(input);
    expect(result.messages.at(-1)!.content).toContain('第三枚银钉');
    expect(result.messages.at(-1)!.content).not.toContain('结局独有的剧透');
    ctx.sqlite.prepare("DELETE FROM chapters_fts WHERE chapter_id='ancient'").run();
    expect(assembleNovelContext(input).messages.at(-1)!.content).not.toContain('第三枚银钉');
  });

  it('预算紧张优先保留显式输入并裁剪近文，无法容纳必保项时给出原因', () => {
    ctx.sqlite.prepare("UPDATE chapters SET content_text=? WHERE id='current'").run('春风'.repeat(5000) + '末尾撞钟');
    const input = { ...base, mode: 'novel_assistant' as const, selectedText: null,
      maxInputTokens: 220, mentions: [{ type: 'inspiration' as const, id: 'i', label: '雨' }] };
    const result = assembleNovelContext(input);
    expect(result.estimatedInputTokens).toBeLessThanOrEqual(220);
    expect(result.estimatedInputTokens).toBe(estimateTokens(result.system) + estimateTokens(result.messages[0]!.content));
    expect(result.messages[0]!.content).toContain('雨能显影');
    expect(result.messages[0]!.content).toContain('末尾撞钟');
    expect(result.messages[0]!.content).not.toMatch(/守卫换岗|右手旧伤/);
    expect(() => assembleNovelContext({ ...input, userPrompt: '超'.repeat(300) })).toThrow(/预算/);
    expect(assembleNovelContext({ ...input, maxInputTokens: 10000, selectedText: '春风' }).messages[0]!.content)
      .not.toContain('末尾撞钟');
  });

  it('校验作品归属，引用和附件也限制归属范围', () => {
    const sql = ctx.sqlite;
    sql.prepare("INSERT INTO users(id,username,display_name,password_hash,created_at,updated_at) VALUES('foreign','b','乙','x',?,?)").run(now,now);
    sql.prepare("INSERT INTO works(id,owner_id,title,created_at,updated_at) VALUES('second','foreign','乙书',?,?)").run(now,now);
    sql.prepare("UPDATE inspirations SET work_id='second' WHERE id='i'").run();
    sql.prepare("UPDATE chat_attachments SET owner_id='foreign' WHERE id='file'").run();
    expect(() => assembleNovelContext({ ...base, ownerId: 'foreign' })).toThrow(/无权/);
    const result = assembleNovelContext({ ...base, mentions: [{ type: 'inspiration', id: 'i', label: '其他资料' }],
      attachmentIds: ['file'] });
    expect(result.messages[0]!.content).not.toMatch(/抄录证言|雨能显影/);
    expect(result.messages[0]!.content).toContain('不可用');
  });

  it('百万字作品只读取同卷最近两章的结尾和最多十五章的摘要', () => {
    const sql = ctx.sqlite;
    const addChapter = sql.prepare(`INSERT INTO chapters(id,work_id,volume_id,sort_order,title,content_text,created_at,updated_at)
      VALUES(?,'book','v2',?,?,?,?,?)`);
    const addMemory = sql.prepare("INSERT INTO chapter_memories(id,work_id,chapter_id,summary_text,updated_at) VALUES(?,'book',?,?,?)");
    sql.transaction(() => {
      for (let i = 1; i <= 500; i++) {
        const id = 'bulk-' + i;
        addChapter.run(id, 10 + i, '第' + i + '章', '章首' + i + '｜' + '长'.repeat(2000) + '章尾' + i + '｜', now, now);
        addMemory.run('m-' + i, id, '卷内记忆' + i + '｜', now);
      }
    })();
    const result = assembleNovelContext({ ...base, mode: 'novel_assistant', currentChapterId: 'bulk-500' });
    const text = result.messages.at(-1)!.content;
    expect(text).toContain('章尾498｜');
    expect(text).toContain('章尾499｜');
    expect(text).not.toMatch(/章首499｜|章尾497｜/);
    expect(text.match(/卷内记忆/g)).toHaveLength(15);
    expect(text).toContain('卷内记忆486｜');
    expect(text).not.toContain('卷内记忆485｜');
    expect(result.estimatedInputTokens).toBeLessThan(24000);
  });

  it('优先选默认记忆模型并解密配置，通道禁用后依次回退到对话模型和首个模型', () => {
    const sql = ctx.sqlite;
    expect(resolveDefaultMemoryModel(ctx.db, config)).toBeNull();
    for (const id of ['pm','pc']) {
      sql.prepare('INSERT INTO model_providers(id,name,base_url,api_key_encrypted,custom_headers_encrypted,custom_header_names_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(id,id,'http://test.invalid',encryptSecret(key,config.appSecret),encryptSecret('{"X-Test":"1"}',config.appSecret),'["X-Test"]',now,now);
    }
    const insert = sql.prepare('INSERT INTO model_configs(id,provider_id,model_id,display_name,context_limit,is_default_memory,is_default_chat,sort_order,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)');
    insert.run('m','pm','memory','记忆',200,1,0,3,now,now);
    insert.run('c','pc','chat','对话',160,0,1,2,now,now);
    insert.run('f','pc','first','备用',10000,0,0,1,now,now);
    expect(resolveDefaultMemoryModel(ctx.db,config)).toMatchObject({ modelId: 'memory', apiKey: key, customHeaders: { 'X-Test': '1' } });
    expect(assembleNovelContext({ ...base, mode: 'novel_assistant' }).estimatedInputTokens).toBeLessThanOrEqual(160);
    sql.prepare("UPDATE model_providers SET enabled=0 WHERE id='pm'").run();
    expect(resolveDefaultMemoryModel(ctx.db,config)?.modelId).toBe('chat');
    sql.prepare("UPDATE model_configs SET enabled=0 WHERE id='c'").run();
    expect(resolveDefaultMemoryModel(ctx.db,config)?.modelId).toBe('first');
  });

  it('解析纯 JSON 和带标记代码块，拒绝无效摘要', () => {
    const value = extracted('船过雾城');
    expect(parseExtractedMemoryJson('\n```json\n' + JSON.stringify(value) + '\n```\n')).toEqual(value);
    expect(parseExtractedMemoryJson('{"summaryText":"独舟出海"}').newHooks).toEqual([]);
    expect(() => parseExtractedMemoryJson('{"summaryText":123}')).toThrow(/格式无效/);
  });

  it('暂停保留待办，恢复后按优先级提取、去重、同步人物和伏笔，批量完成后仅汇总一次卷记忆', async () => {
    const extractor = vi.fn(async (title: string) => extracted(title + '的记忆'));
    const summarize = vi.fn(async (_title: string, items: string[]) => items.join('；'));
    const runner = new MemoryJobRunner(ctx.sqlite,ctx.db,config,{ extractor, volumeSummarizer: summarize });
    runner.enqueueChapter('book','near',1,5);
    runner.enqueueChapter('book','current',1,10);
    runner.enqueueChapter('book','current',1,20);
    runner.pause();
    expect(await runner.processNextJob()).toBe(false);
    expect(runner.getStats('book')).toEqual({ paused: true, pending: 2, running: 0, failed: 0 });
    runner.resume();
    expect(await runner.processNextJob()).toBe(true);
    expect(extractor.mock.calls.map(c => c[0])).toEqual(['城门']);
    const sql = ctx.sqlite;
    expect(sql.prepare("SELECT summary_text,source_version FROM chapter_memories WHERE chapter_id='current'").get())
      .toEqual({ summary_text: '城门的记忆', source_version: 1 });
    expect(sql.prepare("SELECT current_state_text FROM characters WHERE id='p'").pluck().get()).toMatch(/右手旧伤[\s\S]*得到青伞/);
    expect(sql.prepare("SELECT status,resolved_chapter_id FROM foreshadowings WHERE id='h'").get())
      .toEqual({ status: 'resolved', resolved_chapter_id: 'current' });
    expect(sql.prepare("SELECT status FROM foreshadowings WHERE title='卷宗缺页'").pluck().get()).toBe('open');
    expect(summarize).not.toHaveBeenCalled();
    await runner.processNextJob();
    expect(summarize).toHaveBeenCalledOnce();
    expect(sql.prepare("SELECT summary_text FROM volume_memories WHERE volume_id='v2'").pluck().get())
      .toMatch(/渡口的记忆[\s\S]*城门的记忆/);
    expect(sql.prepare("SELECT count(*) FROM foreshadowings WHERE title='卷宗缺页'").pluck().get()).toBe(1);
    expect(await runner.processNextJob()).toBe(false);
    expect(runner.getStats().failed).toBe(0);
  });

  it('近期章先提炼回收，早期章随后埋设，最终伏笔仍按书内顺序回收', async () => {
    const runner = new MemoryJobRunner(ctx.sqlite,ctx.db,config,{ extractor: async title => ({
      ...extracted(title), newHooks: title === '渡口' ? ['半枚铜钱'] : [], resolvedHooks: title === '城门' ? ['半枚铜钱'] : [],
    }) });
    runner.enqueueChapter('book','near',1);
    runner.enqueueChapter('book','current',1);
    await runner.processNextJob();
    await runner.processNextJob();
    expect(ctx.sqlite.prepare("SELECT status,planted_chapter_id,resolved_chapter_id FROM foreshadowings WHERE title='半枚铜钱'").get())
      .toEqual({ status: 'resolved', planted_chapter_id: 'near', resolved_chapter_id: 'current' });
  });

  it('人工锁定章节跳过提炼，锁定卷摘要也不被覆盖', async () => {
    const sql = ctx.sqlite;
    sql.prepare("UPDATE chapter_memories SET is_locked=1 WHERE chapter_id='near'").run();
    sql.prepare("UPDATE volume_memories SET is_locked=1 WHERE volume_id='v1'").run();
    const extractor = vi.fn(async () => extracted('机器归纳'));
    const summarize = vi.fn(async () => '机器卷摘要');
    const runner = new MemoryJobRunner(sql,ctx.db,config,{ extractor, volumeSummarizer: summarize });
    runner.enqueueChapter('book','near',1);
    await runner.processNextJob();
    expect(extractor).not.toHaveBeenCalled();
    expect(sql.prepare("SELECT summary_text FROM chapter_memories WHERE chapter_id='near'").pluck().get()).toBe('守卫换岗');
    runner.enqueueChapter('book','ancient',1);
    await runner.processNextJob();
    expect(extractor).toHaveBeenCalledOnce();
    expect(summarize).not.toHaveBeenCalled();
    expect(sql.prepare("SELECT summary_text FROM volume_memories WHERE volume_id='v1'").pluck().get()).toBe('旧卷寻找银匠');
  });

  it.each(['锁定','改稿'] as const)('生成期间%s拦截旧结果及派生写入，消费中的任务不可重复领取', async action => {
    let release!: (s: string) => void;
    const awaitingVolume = new Promise<string>(done => { release = done; });
    const summarize = vi.fn(() => awaitingVolume);
    const runner = new MemoryJobRunner(ctx.sqlite,ctx.db,config,{ extractor: async () => extracted('过期结果'), volumeSummarizer: summarize });
    runner.enqueueChapter('book','near',1);
    const pending = runner.processNextJob();
    await vi.waitFor(() => expect(summarize).toHaveBeenCalledOnce());
    expect(runner.getStats().running).toBe(1);
    expect(await runner.processNextJob()).toBe(false);
    if (action === '锁定') ctx.sqlite.prepare("UPDATE chapter_memories SET is_locked=1 WHERE chapter_id='near'").run();
    else ctx.sqlite.prepare("UPDATE chapters SET version=2, content_version=2 WHERE id='near'").run();
    release('过期卷摘要');
    expect(await pending).toBe(true);
    expect(ctx.sqlite.prepare("SELECT summary_text FROM chapter_memories WHERE chapter_id='near'").pluck().get()).toBe('守卫换岗');
    expect(ctx.sqlite.prepare("SELECT current_state_text FROM characters WHERE id='p'").pluck().get()).toBe('右手旧伤');
    expect(ctx.sqlite.prepare("SELECT status FROM foreshadowings WHERE id='h'").pluck().get()).toBe('open');
    expect(ctx.sqlite.prepare("SELECT count(*) FROM volume_memories WHERE volume_id='v2'").pluck().get()).toBe(0);
  });

  it('模型返回错误时记录脱敏失败，可重新排队', async () => {
    const extractor = vi.fn().mockRejectedValueOnce({ statusCode: 429, message: key }).mockResolvedValue(extracted('已恢复'));
    const runner = new MemoryJobRunner(ctx.sqlite,ctx.db,config,{ extractor });
    runner.enqueueChapter('book','near',1);
    await runner.processNextJob();
    expect(runner.getStats().failed).toBe(1);
    expect(ctx.sqlite.prepare("SELECT last_error FROM memory_jobs WHERE status='failed'").pluck().get()).toBe(formatUpstreamErrorMessage({ status: 429 }));
    runner.enqueueChapter('book','near',1);
    await runner.processNextJob();
    expect(ctx.sqlite.prepare("SELECT summary_text FROM chapter_memories WHERE chapter_id='near'").pluck().get()).toBe('已恢复');
  });

  it('卷摘要失败时保存已提炼的 L1 和作者原有的 L2', async () => {
    const runner = new MemoryJobRunner(ctx.sqlite,ctx.db,config,{ extractor: async () => extracted('新章节事实'),
      volumeSummarizer: async () => { throw new Error('fetch failed ' + key); } });
    runner.enqueueChapter('book','ancient',1);
    await runner.processNextJob();
    expect(runner.getStats().failed).toBe(1);
    expect(ctx.sqlite.prepare("SELECT summary_text FROM chapter_memories WHERE chapter_id='ancient'").pluck().get()).toBe('新章节事实');
    expect(ctx.sqlite.prepare("SELECT summary_text FROM volume_memories WHERE volume_id='v1'").pluck().get()).toBe('旧卷寻找银匠');
    expect(ctx.sqlite.prepare('SELECT last_error FROM memory_jobs').pluck().get()).not.toContain(key);
  });

  it('默认提取器通过数据库选定的本地模拟模型依次生成章节和卷记忆', async () => {
    const prompts: Array<{ model: string; messages: Array<{ content: string }> }> = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      prompts.push(JSON.parse(Buffer.concat(chunks).toString()));
      const content = prompts.length === 1 ? JSON.stringify(extracted('模型章节摘要')) : '模型卷摘要';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const sql = ctx.sqlite;
      const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      sql.prepare("INSERT INTO model_providers(id,name,base_url,api_key_encrypted,created_at,updated_at) VALUES('pr','模拟',?,?,?,?)")
        .run(baseUrl,encryptSecret(key,config.appSecret),now,now);
      sql.prepare("INSERT INTO model_configs(id,provider_id,model_id,display_name,is_default_memory,created_at,updated_at) VALUES('mc','pr','test-model','写作',1,?,?)")
        .run(now,now);
      const runner = new MemoryJobRunner(sql,ctx.db,config);
      runner.enqueueChapter('book','current',1);
      await runner.processNextJob();
      expect(runner.getStats().failed).toBe(0);
      expect(prompts.map(p => p.model)).toEqual(['test-model','test-model']);
      const extractUserPrompt = prompts[0]!.messages.at(-1)!.content;
      expect(extractUserPrompt).toContain('叩开城门');
      expect(extractUserPrompt).toContain('陆舟（别名：阿七）');
      expect(extractUserPrompt).toContain('旧账');
      expect(extractUserPrompt).not.toContain('已了往事');
      expect(prompts[1]!.messages.at(-1)!.content).toContain('模型章节摘要');
      expect(sql.prepare("SELECT summary_text FROM volume_memories WHERE volume_id='v2'").pluck().get()).toBe('模型卷摘要');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('定时消费在暂停和停止期间保留待办，恢复后自动消费', async () => {
    vi.useFakeTimers();
    const runner = new MemoryJobRunner(ctx.sqlite,ctx.db,config,{ intervalMs: 10, extractor: async () => extracted('按时提炼') });
    try {
      runner.enqueueChapter('book','near',1);
      runner.pause();
      runner.start();
      await vi.advanceTimersByTimeAsync(30);
      expect(runner.getStats().pending).toBe(1);
      runner.resume();
      await vi.advanceTimersByTimeAsync(20);
      expect(runner.getStats()).toEqual({ pending: 0, running: 0, failed: 0, paused: false });
      runner.stop();
      runner.enqueueChapter('book','current',1);
      await vi.advanceTimersByTimeAsync(50);
      expect(runner.getStats().pending).toBe(1);
    } finally {
      runner.stop();
      vi.useRealTimers();
    }
  });

  it('作品级暂停互不干扰，且过期未锁定记忆被自动排除、重提炼同步撤销废弃伏笔', async () => {
    const sql = ctx.sqlite;
    sql.prepare("INSERT INTO works(id,owner_id,title,created_at,updated_at) VALUES('book2',?,'乙书',?,?)").run(owner, now, now);
    sql.prepare("INSERT INTO volumes(id,work_id,sort_order,title,created_at,updated_at) VALUES('b2v1','book2',1,'卷一',?,?)").run(now, now);
    sql.prepare("INSERT INTO chapters(id,work_id,volume_id,sort_order,title,content_text,created_at,updated_at) VALUES('b2c1','book2','b2v1',1,'首章','乙书正文内容足够长以供提炼。',?,?)").run(now, now);

    // 暂停 book，不得影响 book2 消费任务
    const extractor = vi.fn(async (title: string) => extracted(title + '摘要'));
    const runner = new MemoryJobRunner(sql, ctx.db, config, { extractor });
    runner.enqueueChapter('book', 'near', 1, 100);
    runner.enqueueChapter('book2', 'b2c1', 1, 10);
    runner.setWorkPaused('book', true);

    expect(runner.getStats('book').paused).toBe(true);
    expect(runner.getStats('book2').paused).toBe(false);
    expect(await runner.processNextJob()).toBe(true);
    expect(extractor).toHaveBeenCalledTimes(1);
    expect(extractor.mock.calls[0]?.[0]).toBe('首章');
    // book 的任务仍保持 pending
    expect(await runner.processNextJob()).toBe(false);
    expect(runner.getStats('book').pending).toBe(1);

    // 仅改章名只推高 version、不推高 content_version，章节记忆仍有效
    sql.prepare("UPDATE chapters SET version=2 WHERE id='near'").run();
    expect(assembleNovelContext({ ...base, mode: 'novel_assistant' }).messages.at(-1)!.content).toContain('守卫换岗');

    // 正文改稿推高 content_version 后，未锁定的旧 source_version 摘要不得继续进入长篇上下文
    sql.prepare("UPDATE chapters SET content_version=2 WHERE id='near'").run();
    const staleCtx = assembleNovelContext({ ...base, mode: 'novel_assistant' });
    expect(staleCtx.messages.at(-1)!.content).not.toContain('守卫换岗');

    // 人工锁定后即使版本不同仍应尊重作者锁定内容
    sql.prepare("UPDATE chapter_memories SET is_locked=1 WHERE chapter_id='near'").run();
    const lockedCtx = assembleNovelContext({ ...base, mode: 'novel_assistant' });
    expect(lockedCtx.messages.at(-1)!.content).toContain('守卫换岗');

    // 恢复 book 并验证重提炼后删除废弃自动伏笔（即使曾被标为已回收），且保留人工伏笔
    sql.prepare("DELETE FROM memory_jobs WHERE work_id='book'").run();
    runner.setWorkPaused('book', false);
    const dynamicExtractor = vi
      .fn()
      .mockResolvedValueOnce({
        summaryText: '初版摘要',
        keyFacts: [],
        characterChanges: [],
        newHooks: ['初版伏笔'],
        resolvedHooks: ['旧账', '初版伏笔'],
      })
      .mockResolvedValueOnce({
        summaryText: '修订摘要',
        keyFacts: [],
        characterChanges: [],
        newHooks: ['新版伏笔'],
        resolvedHooks: [],
      });
    const runner2 = new MemoryJobRunner(sql, ctx.db, config, { extractor: dynamicExtractor });
    runner2.enqueueChapter('book', 'current', 1, 50);
    await runner2.processNextJob();
    expect(sql.prepare("SELECT status,source_type FROM foreshadowings WHERE title='初版伏笔'").get())
      .toEqual({ status: 'resolved', source_type: 'auto' });
    expect(sql.prepare("SELECT status FROM foreshadowings WHERE id='h'").pluck().get()).toBe('resolved');

    sql.prepare("UPDATE chapters SET version=2, content_version=2 WHERE id='current'").run();
    runner2.enqueueChapter('book', 'current', 2, 50);
    await runner2.processNextJob();
    expect(sql.prepare("SELECT count(*) FROM foreshadowings WHERE title='初版伏笔'").pluck().get()).toBe(0);
    expect(sql.prepare("SELECT count(*) FROM foreshadowings WHERE title='新版伏笔'").pluck().get()).toBe(1);
    expect(sql.prepare("SELECT status FROM foreshadowings WHERE id='h'").pluck().get()).toBe('open');
  });

  it('当前打开空章时仍注入【当前创作坐标】与章节目录，且改章纲推高 version 不阻断按 content_version 入队记忆', async () => {
    const sql = ctx.sqlite;
    // 新增一个正文与章纲全空的第2章
    sql.prepare(
      `INSERT INTO chapters(id,work_id,volume_id,sort_order,title,outline_text,content_text,word_count,version,content_version,created_at,updated_at)
       VALUES('blank-ch2','book','v2',2,'第2章','','',0,1,1,?,?)`,
    ).run(now, now);

    const blankCtx = assembleNovelContext({
      ...base,
      mode: 'novel_assistant',
      currentChapterId: 'blank-ch2',
      userPrompt: '开始写这一章吧',
    });
    const sent = blankCtx.messages.at(-1)!.content;
    expect(sent).toContain('【作品档案】');
    expect(sent).toContain('【当前创作坐标】');
    expect(sent).toContain('《第2章》（正文空白，尚未动笔；章纲未填写）');
    expect(sent).toContain('第2章（0字） [← 当前打开，本轮写作目标]');
    expect(blankCtx.contextPreview.join(' ')).toContain('作品档案');
    expect(blankCtx.contextPreview.join(' ')).toContain('当前创作坐标');

    // 新建作品仅填写题材标签和作品简介后直接让小豹写总纲：必须自动注入题材标签、频道、视角和简介，绝不跑偏题材
    sql.prepare(
      `INSERT INTO works(id,owner_id,title,work_type,pov,audience,tags_json,synopsis,outline_text,created_at,updated_at)
       VALUES('xianxia-book',?,'长篇作品 2','long','third_person','female','["玄幻仙侠"]','凡人修仙转','',?,?)`,
    ).run(owner, now, now);
    sql.prepare(`INSERT INTO volumes(id,work_id,sort_order,title,created_at,updated_at) VALUES('xv1','xianxia-book',1,'第一卷',?,?)`).run(now, now);
    sql.prepare(
      `INSERT INTO chapters(id,work_id,volume_id,sort_order,title,outline_text,content_text,word_count,created_at,updated_at)
       VALUES('xc1','xianxia-book','xv1',1,'第一章','','',0,?,?)`,
    ).run(now, now);
    const planCtx = assembleNovelContext({
      ...base,
      workId: 'xianxia-book',
      mode: 'novel_assistant',
      currentChapterId: 'xc1',
      userPrompt: '开始写本书总纲',
    });
    const planSent = planCtx.messages.at(-1)!.content;
    expect(planSent).toContain('【作品档案】');
    expect(planSent).toContain('书名：长篇作品 2');
    expect(planSent).toContain('篇幅：长篇｜视角：第三人称｜目标读者：女频');
    expect(planSent).toContain('题材标签：玄幻仙侠');
    expect(planSent).toContain('作品简介/导语：凡人修仙转');

    // 解析带 <think>、说明文字、尾随逗号、null 数组及对象型伏笔的真实模型输出
    const messy = `<think>先分析一下这一章</think>
以下是整理好的 JSON：
\`\`\`json
{
  "summary": "陈砚雨夜封棺并收起青铜令牌。",
  "keyFacts": ["雨夜买棺", "", {"title": "拾得青铜令牌"},],
  "characterChanges": ["周瘸子：左腿旧伤隐痛", {"character": "陈砚", "status": "藏起灵石与令牌"}],
  "newHooks": [{"title": "青铜剑字令牌来历"}],
  "resolvedHooks": null,
}
\`\`\`
希望能帮到你！`;
    const parsed = parseExtractedMemoryJson(messy);
    expect(parsed).toEqual({
      summaryText: '陈砚雨夜封棺并收起青铜令牌。',
      keyFacts: ['雨夜买棺', '拾得青铜令牌'],
      characterChanges: [
        { name: '周瘸子', change: '左腿旧伤隐痛' },
        { name: '陈砚', change: '藏起灵石与令牌' },
      ],
      newHooks: ['青铜剑字令牌来历'],
      resolvedHooks: [],
    });

    // 仅修改标题或大纲导致 version(5) > content_version(2) 时，enqueueChapter 按 content_version(2) 必须照常入队并完成提炼
    sql.prepare("UPDATE chapters SET version=5, content_version=2 WHERE id='current'").run();
    const runner = new MemoryJobRunner(sql, ctx.db, config, {
      extractor: async () => extracted('版本解耦后仍可正常提炼'),
      volumeSummarizer: async () => '卷摘要',
    });
    runner.enqueueChapter('book', 'current', 2, 100);
    expect(runner.getStats('book').pending).toBe(1);
    await runner.processNextJob();
    expect(runner.getStats('book').failed).toBe(0);
    expect(
      sql.prepare("SELECT summary_text FROM chapter_memories WHERE chapter_id='current'").pluck().get(),
    ).toBe('版本解耦后仍可正常提炼');
  });

  it('旧版本失败记录在新版本入队/成功或章节锁定后自动清零，不残留虚假失败提示', async () => {
    const sql = ctx.sqlite;
    const extractor = vi
      .fn()
      .mockRejectedValueOnce({ statusCode: 504, message: 'gateway timeout' })
      .mockResolvedValue(extracted('新版本已整理完成'));
    const runner = new MemoryJobRunner(sql, ctx.db, config, {
      extractor,
      volumeSummarizer: async () => '更新后卷摘要',
    });

    // v1 失败（此时 near 的旧记忆 source_version=0 !== content_version=1）
    runner.enqueueChapter('book', 'near', 1);
    await runner.processNextJob();
    expect(runner.getStats('book').failed).toBe(1);
    expect(runner.getActiveFailureSummary('book')).toMatchObject({
      failedChapterTitles: ['渡口'],
    });

    // 若该章摘要已经追平最新正文版本（例如此前后续版本已成功整理），历史旧失败不再冒出假报错
    sql.prepare("UPDATE chapters SET content_version = 2 WHERE id = 'near'").run();
    sql.prepare("UPDATE chapter_memories SET source_version = 2 WHERE chapter_id = 'near'").run();
    expect(runner.getStats('book').failed).toBe(0);
    expect(runner.getActiveFailureSummary('book')).toEqual({
      lastError: null,
      failedChapterTitles: [],
    });

    // 再切到 v3 入队并成功后，数据库里遗留的旧 failed 记录也被自动归档为 done
    sql.prepare("UPDATE chapters SET content_version = 3 WHERE id = 'near'").run();
    runner.enqueueChapter('book', 'near', 3);
    await runner.processNextJob();
    expect(runner.getStats('book').failed).toBe(0);
    const remainingFailedRows = sql
      .prepare("SELECT count(*) FROM memory_jobs WHERE work_id = 'book' AND status = 'failed'")
      .pluck()
      .get();
    expect(remainingFailedRows).toBe(0);
  });

  it('记忆模型遇到上游偶发 503 时自动重试一次并成功落库', async () => {
    let hitCount = 0;
    const mockServer = createServer(async (req, res) => {
      for await (const _chunk of req) {
        // 消费请求体
      }
      hitCount += 1;
      if (hitCount === 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream overloaded' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      const content =
        hitCount === 2
          ? JSON.stringify(extracted('自动重试后提炼成功'))
          : '自动重试后的卷摘要';
      res.end(
        JSON.stringify({
          id: 'c-retry',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        }),
      );
    });
    mockServer.listen(0, '127.0.0.1');
    await once(mockServer, 'listening');
    try {
      const url = 'http://127.0.0.1:' + (mockServer.address() as AddressInfo).port + '/v1';
      const sql = ctx.sqlite;
      sql
        .prepare(
          "INSERT INTO model_providers(id,name,protocol,base_url,api_key_encrypted,enabled,created_at,updated_at) VALUES('p-retry','重试站','openai_compatible',?,?,1,?,?)",
        )
        .run(url, encryptSecret(key, config.appSecret), now, now);
      sql
        .prepare(
          "INSERT INTO model_configs(id,provider_id,model_id,display_name,context_limit,max_output_tokens,is_default_memory,enabled,created_at,updated_at) VALUES('m-retry','p-retry','retry-model','重试模型',8000,1000,1,1,?,?)",
        )
        .run(now, now);

      const runner = new MemoryJobRunner(sql, ctx.db, config);
      runner.enqueueChapter('book', 'current', 1);
      await runner.processNextJob();
      expect(hitCount).toBe(3); // 第 1 次 503，第 2 次重试成功提炼章节，第 3 次提炼卷摘要
      expect(runner.getStats('book').failed).toBe(0);
      expect(
        sql.prepare("SELECT summary_text FROM chapter_memories WHERE chapter_id='current'").pluck().get(),
      ).toBe('自动重试后提炼成功');
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it('带长文档附件时注入防擅自改编与冲突先问规范，且不受 28k 自动背景档位误拦截', () => {
    // 构造约 3 万字的大纲文档附件（超过常规 28k 自动背景档位，但在 128k 模型可用窗口内）
    const longOutlineText = Array.from(
      { length: 80 },
      (_, idx) => `第${idx + 1}集：林晚与闺蜜苏晴联手反击职场陷害，揭开高层账目黑幕并夺回核心项目主导权。`.repeat(8),
    ).join('\n');
    ctx.sqlite
      .prepare(
        "INSERT INTO chat_attachments(id,work_id,owner_id,file_name,content_text,word_count,created_at) VALUES('long-doc','book',?,'做闺蜜1-80集纲.docx',?,?,?)",
      )
      .run(owner, longOutlineText, longOutlineText.length, now);

    // 1. 不带文档附件时不注入多余上传文档规范
    const plainRes = assembleNovelContext({ ...base, mode: 'novel_assistant', maxInputTokens: 90000, maxAutoContextTokens: 28000 });
    expect(plainRes.system).not.toContain('【本轮上传文档处理规范】');

    // 2. 带长文档附件时注入防擅自改编/冲突先问规范，不因 28k 自动背景上限抛预算错，且仍保留【作品档案】用于冲突核对
    const docRes = assembleNovelContext({
      ...base,
      mode: 'novel_assistant',
      userPrompt: '帮我把左侧的作品详情、总纲、卷纲、章纲和人物卡全部填好',
      attachmentIds: ['long-doc'],
      maxInputTokens: 90000,
      maxAutoContextTokens: 28000,
    });
    expect(docRes.system).toContain('【本轮上传文档处理规范】');
    expect(docRes.system).toContain('严禁擅自改编');
    expect(docRes.system).toContain('冲突先问再动');
    expect(docRes.system).toContain('update_work_outline');
    expect(docRes.system).toContain('update_volume');
    expect(docRes.system).toContain('batch_upsert_chapter_outlines');
    const userContent = docRes.messages.at(-1)!.content;
    expect(userContent).toContain('【本轮附件·做闺蜜1-80集纲.docx】');
    expect(userContent).toContain('【作品档案】');
  });
});
