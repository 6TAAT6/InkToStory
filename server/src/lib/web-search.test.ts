import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp, type AppInstance } from '../app.js';
import {
  assertSafeWebSearchBaseUrl, canPresearch, executeWebSearch, formatWebSearchSourcesForPrompt,
  getWebSearchStatus, parseBingRssXml, readWebSearchConfig, sanitizeSearchQuery,
  saveWebSearchConfig, testWebSearchConfig,
} from './web-search.js';

const rss = '<rss><channel><title>列表</title><item>' +
  '<title><![CDATA[中文 &amp; &#x4e66; &quot;名&quot; &#39;]]></title>' +
  '<link>https://www.example.org/中文?a=1&amp;b=2</link>' +
  '<description>&lt;b&gt;摘要&lt;/b&gt; &amp; 补充</description><pubDate>周五</pubDate>' +
  '</item><item><title>无效</title><link>javascript:alert(1)</link></item>' +
  '<item><title>本地</title><link>file:///a</link></item></channel></rss>';

describe('联网检索边界', () => {
  it('保留中文和时间，解析实体和 CDATA，过滤非法来源', () => {
    expect(parseBingRssXml(rss)).toEqual([{
      title: '中文 & 书 "名" \'', snippet: '摘要 & 补充', publishedAt: '周五',
      siteName: 'example.org', url: 'https://www.example.org/中文?a=1&b=2',
    }]);
    const items = '<item><link>https://example.org</link><description>' + '风'.repeat(310) + '</description></item>';
    const records = parseBingRssXml(items.repeat(10));
    expect(records).toHaveLength(6);
    expect(records[0]?.snippet).toHaveLength(240);
  });

  it('禁用明文、保留地址、内网地址及其等价写法，仅显式允许的本地模拟可用 HTTP', () => {
    for (const host of [
      'localhost', 'LOCALHOST.', 'abc.localhost', '127.0.0.1', '127.2', '2130706433', '0.0.0.0',
      '192.168.10.93', '10.0.0.1', '172.16.1.2', '172.31.255.255', '169.254.169.254',
      '[::1]', '[::]', '[fc00::1]', '[fd12::1]', '[fe80::1]', '[febf::1]', '[::ffff:192.168.1.1]',
    ]) expect(() => assertSafeWebSearchBaseUrl('https://' + host + '/')).toThrow();
    for (const url of ['http://example.com', 'file:///test', 'https://user:pwd@example.com']) {
      expect(() => assertSafeWebSearchBaseUrl(url)).toThrow();
    }
    for (const url of ['', 'https://www.example.org/', 'https://8.8.8.8', 'https://172.32.0.1']) {
      expect(() => assertSafeWebSearchBaseUrl(url)).not.toThrow();
    }
    expect(() => assertSafeWebSearchBaseUrl('http://127.0.0.1', { allowPrivateBaseUrl: true })).not.toThrow();
  });

  it('清洗控制字符和连续空白，长问题先判长度再截断，不截断代理对', () => {
    expect(sanitizeSearchQuery('  明代\r\n\u0000  \t衣食  ')).toBe('明代 衣食');
    expect(sanitizeSearchQuery('\n \u0000')).toBe('');
    expect(sanitizeSearchQuery('𠮷'.repeat(90))).toBe('𠮷'.repeat(80));
    expect(canPresearch('稿'.repeat(81))).toBe(false);
    expect(canPresearch('稿'.repeat(80))).toBe(true);
  });
});

describe('本地搜索服务适配', () => {
  const root = mkdtempSync(join(tmpdir(), 'luobi-search-'));
  const requests: Array<{ url: URL; method?: string; headers: IncomingHttpHeaders; data: unknown }> = [];
  const options = { allowPrivateBaseUrl: true };
  const key = 'test-search-local-key';
  let instance: AppInstance;
  let base: string;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, base);
    let text = '';
    for await (const chunk of req) text += chunk;
    requests.push({ url, method: req.method, headers: req.headers, data: text ? JSON.parse(text) : null });
    const link = 'https://www.example.org/info';
    const title = '书名';
    if (url.pathname === '/rss') res.end(rss);
    else if (url.pathname === '/tavily') res.end(JSON.stringify({ results: [
      { title, url: link, content: '内容', published_date: '昨天' },
    ] }));
    else if (url.pathname === '/bocha') res.end(JSON.stringify({ data: { webPages: { value: [
      { name: title, url: link, summary: '内容', datePublished: '昨天' },
    ] } } }));
    else if (url.pathname === '/serper') res.end(JSON.stringify({ organic: [{ title, link, snippet: '内容', date: '昨天' }] }));
    else if (url.pathname === '/redirect') {
      res.writeHead(302, { Location: '/rss' });
      res.end();
    } else {
      res.writeHead(503);
      res.end('不可泄漏的上游信息');
    }
  });

  beforeAll(async () => {
    instance = createApp({
      dataDir: root, dbPath: ':memory:', initAdminPassword: 'Search-Local-Test-2026!',
      appSecret: 'test-only-local-web-search-secret',
    }, { startMemoryWorker: false, startTrendsWorker: false });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('本地检索服务启动失败');
    base = 'http://127.0.0.1:' + address.port;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
    instance.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('默认必应免密钥，保留已有参数、缓存十分钟、变更清缓存，拒绝空词与停用后的查询', async () => {
    const { dbCtx: { db }, config } = instance;
    expect(readWebSearchConfig(db, config)).toMatchObject({ enabled: true, provider: 'bing_rss', hasApiKey: false });
    expect(getWebSearchStatus(db)).toMatchObject({ requiresApiKey: false, configured: true });
    const input = { enabled: true, provider: 'bing_rss' as const, baseUrl: base + '/rss?lang=cn' };
    saveWebSearchConfig(db, config, input, options);
    const n = requests.length;
    const run = () => executeWebSearch(db, config, '明代\n服饰', options);
    expect(await run()).toHaveLength(1);
    await run();
    expect(requests).toHaveLength(n + 1);
    const req = requests.at(-1)!;
    expect(req.method).toBe('GET');
    expect(Object.fromEntries(req.url.searchParams)).toEqual({ lang: 'cn', format: 'rss', q: '明代 服饰' });
    expect(req.headers['user-agent']).toContain('Mozilla');
    expect(req.headers['accept-language']).toBe('zh-CN,zh;q=0.9');
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + 600001);
    try { await run(); } finally { spy.mockRestore(); }
    expect(requests).toHaveLength(n + 2);
    saveWebSearchConfig(db, config, input, options);
    await run();
    expect(requests).toHaveLength(n + 3);
    await expect(executeWebSearch(db, config, '\n', options)).rejects.toThrow('关键词');
    saveWebSearchConfig(db, config, { ...input, enabled: false }, options);
    await expect(run()).rejects.toThrow('关闭');
    expect(requests).toHaveLength(n + 3);
  });

  it.each(['tavily', 'bocha', 'serper'] as const)('%s 请求参数、认证与返回字段正确', async provider => {
    const { dbCtx: { db }, config } = instance;
    saveWebSearchConfig(db, config, { enabled: true, provider, baseUrl: base + '/' + provider, apiKey: key }, options);
    const query = '公开资料';
    const records = await executeWebSearch(db, config, query, options);
    expect(records).toEqual([{
      title: '书名', url: 'https://www.example.org/info', siteName: 'example.org', snippet: '内容', publishedAt: '昨天',
    }]);
    const request = requests.at(-1)!;
    expect(request.method).toBe('POST');
    if (provider === 'tavily') {
      expect(request.data).toEqual({ query, api_key: key, max_results: 6, search_depth: 'basic' });
    } else if (provider === 'bocha') {
      expect(request.headers.authorization).toBe('Bearer ' + key);
      expect(request.data).toEqual({ query, count: 6, summary: true });
    } else {
      expect(request.headers['x-api-key']).toBe(key);
      expect(request.data).toEqual({ q: query, num: 6, gl: 'cn', hl: 'zh-cn' });
    }
    const count = requests.length;
    const test = await testWebSearchConfig(db, config, { baseUrl: base + '/changed' }, options);
    expect(test.ok).toBe(false);
    expect(requests).toHaveLength(count);
  });

  it('试测不跟随跳转，超时与上游异常返回脱敏结果', async () => {
    const { dbCtx: { db }, config } = instance;
    const n = requests.length;
    for (const path of ['/redirect', '/error']) {
      const test = await testWebSearchConfig(db, config, { provider: 'bing_rss', baseUrl: base + path }, options);
      expect(test.ok).toBe(false);
      expect(test.error).not.toContain('不可泄漏');
    }
    expect(requests).toHaveLength(n + 2);
    const timeout = await testWebSearchConfig(db, config, { provider: 'bing_rss', baseUrl: base + '/rss' }, {
      ...options, fetch: async () => { throw new DOMException('超时', 'TimeoutError'); },
    });
    expect(timeout.error).toContain('超时');
    expect(() => saveWebSearchConfig(db, { ...config, isProduction: true }, {
      enabled: true, provider: 'bing_rss', baseUrl: base,
    }, options)).toThrow();
  });

  it('过滤超长 URL 来源并对注入提示词的来源文本做截断保护', () => {
    const longUrl = 'https://example.org/' + 'a'.repeat(2100);
    const xml = '<rss><channel>' +
      `<item><title>${'标'.repeat(260)}</title><link>https://example.org/ok</link><description>${'摘'.repeat(300)}</description><pubDate>${'2026'.repeat(30)}</pubDate></item>` +
      `<item><title>超长链接</title><link>${longUrl}</link><description>应被丢弃</description></item>` +
      '</channel></rss>';
    const parsed = parseBingRssXml(xml);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.url).toBe('https://example.org/ok');
    expect(parsed[0]!.title.length).toBeLessThanOrEqual(200);
    expect(parsed[0]!.publishedAt!.length).toBeLessThanOrEqual(64);

    const promptText = formatWebSearchSourcesForPrompt(parsed.map((item, idx) => ({ ...item, number: idx + 1 })));
    expect(promptText).toContain('https://example.org/ok');
    expect(promptText.length).toBeLessThanOrEqual(800);

    // 严格遵守总长上限（含分隔符与首项截断）
    const twoBig = [1, 2].map((n) => ({
      number: n,
      title: '题'.repeat(180),
      url: 'https://example.org/' + 'p'.repeat(1200),
      siteName: 'example.org',
      snippet: '摘'.repeat(180),
      publishedAt: '2026-12-14',
    }));
    const defaultBudget = formatWebSearchSourcesForPrompt(twoBig, 3000);
    expect(defaultBudget.length).toBeLessThanOrEqual(3000);
    const tinyBudget = formatWebSearchSourcesForPrompt(twoBig, 20);
    expect(tinyBudget.length).toBeLessThanOrEqual(20);
    expect(tinyBudget.length).toBeGreaterThan(0);
  });
});
