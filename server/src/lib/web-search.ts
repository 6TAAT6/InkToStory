import { lookup } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { eq } from 'drizzle-orm';
import {
  type WebSearchProvider, type WebSearchConfigDTO, type WebSearchSourceDTO,
  type WebSearchStatusDTO, type WebSearchTestResultDTO,
} from '@luobi/shared';
import type { AppConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { systemSettings } from '../db/schema.js';
import { decryptSecret, encryptSecret } from './crypto.js';

const KEY = 'web_search_config';
const LIMIT = 6;
const PROVIDERS = {
  bing_rss: { label: '必应公开检索（免费免密钥）', url: 'https://cn.bing.com/search' },
  tavily: { label: 'Tavily 搜索（每月 1000 次免费）', url: 'https://api.tavily.com/search' },
  bocha: { label: '博查中文搜索（Bocha）', url: 'https://api.bochaai.com/v1/web-search' },
  serper: { label: 'Serper 谷歌搜索（2500 次免费额度）', url: 'https://google.serper.dev/search' },
};

export interface WebSearchOptions {
  allowPrivateBaseUrl?: boolean;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

type Settings = Pick<WebSearchConfigDTO, 'provider' | 'enabled' | 'baseUrl' | 'updatedAt'> & {
  apiKeyEncrypted: string;
};
type Changes = { provider?: WebSearchProvider; baseUrl?: string; apiKey?: string; clearApiKey?: boolean };
type CacheEntry = { expires: number; sources: WebSearchSourceDTO[] };
const caches = new WeakMap<AppDb, Map<string, CacheEntry>>();

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3],
] as const) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) blocked.addSubnet(address, prefix, 'ipv6');

function isPrivate(host: string): boolean {
  const normalized = host.replace(/^\[|\]$|\.$/g, '').toLowerCase();
  const family = isIP(normalized);
  if (family) return blocked.check(normalized, family === 6 ? 'ipv6' : 'ipv4');
  return normalized === 'localhost' || normalized.endsWith('.localhost') || normalized.endsWith('.local');
}

export function assertSafeWebSearchBaseUrl(raw: string, options: WebSearchOptions = {}): void {
  if (!raw.trim()) return;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('搜索地址格式错误，请填写有效的 HTTPS 地址');
  }
  if (!/^https?:\/\//i.test(raw.trim()) || url.username || url.password || url.hash ||
      (url.protocol !== 'https:' && !(options.allowPrivateBaseUrl && url.protocol === 'http:'))) {
    throw new Error('搜索地址须使用 HTTPS，且不得包含登录信息或片段');
  }
  if (!options.allowPrivateBaseUrl && isPrivate(url.hostname)) {
    throw new Error('搜索地址不能指向本机或内网');
  }
}

function readStored(db: AppDb): Settings {
  const row = db.select().from(systemSettings).where(eq(systemSettings.key, KEY)).get();
  if (!row) return { enabled: true, provider: 'bing_rss', baseUrl: '', apiKeyEncrypted: '', updatedAt: null };
  try {
    const parsed = JSON.parse(row.value) as Partial<Settings> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.enabled !== 'boolean' ||
      typeof parsed.provider !== 'string' ||
      !(parsed.provider in PROVIDERS)
    ) {
      throw new Error('联网搜索配置结构异常');
    }
    return {
      enabled: parsed.enabled,
      provider: parsed.provider as WebSearchProvider,
      baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : '',
      apiKeyEncrypted: typeof parsed.apiKeyEncrypted === 'string' ? parsed.apiKeyEncrypted : '',
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    };
  } catch (err) {
    console.error('[联网搜索配置损坏] 已自动安全关闭联网搜索，请管理员在后台重新保存配置：', err);
    return { enabled: false, provider: 'bing_rss', baseUrl: '', apiKeyEncrypted: '', updatedAt: null };
  }
}

function resolveChanges(db: AppDb, changes: Changes, config: AppConfig, options: WebSearchOptions): Settings {
  const old = readStored(db);
  const provider = changes.provider ?? old.provider;
  const baseUrl = changes.baseUrl?.trim() ?? (provider === old.provider ? old.baseUrl : '');
  assertSafeWebSearchBaseUrl(baseUrl, config.isProduction ? {} : options);
  // 变更提供商或目标地址后，绝不将已保存的密钥转发给新地址（包括未保存试测）。
  const sameTarget = provider === old.provider && baseUrl === old.baseUrl;
  const apiKeyEncrypted = changes.clearApiKey || provider === 'bing_rss' ? ''
    : changes.apiKey?.trim() ? encryptSecret(changes.apiKey.trim(), config.appSecret)
    : sameTarget ? old.apiKeyEncrypted : '';
  return { ...old, provider, baseUrl, apiKeyEncrypted };
}

export function readWebSearchConfig(db: AppDb, config: AppConfig): WebSearchConfigDTO {
  const { apiKeyEncrypted, ...settings } = readStored(db);
  const key = decryptSecret(apiKeyEncrypted, config.appSecret);
  return { ...settings, hasApiKey: !!key, maskedApiKey: key ? '••••••••' + (key.length > 8 ? key.slice(-4) : '') : '' };
}

export function saveWebSearchConfig(
  db: AppDb, config: AppConfig,
  input: Changes & { enabled: boolean; provider: WebSearchProvider },
  options: WebSearchOptions = {},
): WebSearchConfigDTO {
  const settings = resolveChanges(db, input, config, options);
  const updatedAt = new Date().toISOString();
  const value = JSON.stringify({ ...settings, enabled: input.enabled, updatedAt });
  db.insert(systemSettings).values({ key: KEY, value, updatedAt })
    .onConflictDoUpdate({ target: systemSettings.key, set: { value, updatedAt } }).run();
  caches.delete(db);
  return readWebSearchConfig(db, config);
}

export function getWebSearchStatus(db: AppDb): WebSearchStatusDTO {
  const { enabled, provider, apiKeyEncrypted } = readStored(db);
  const requiresApiKey = provider !== 'bing_rss';
  return {
    enabled, provider, providerLabel: PROVIDERS[provider].label, requiresApiKey,
    configured: !requiresApiKey || !!apiKeyEncrypted,
  };
}

function normalizeQuery(raw: string): string {
  return raw.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
}

export function sanitizeSearchQuery(raw: string): string {
  return Array.from(normalizeQuery(raw)).slice(0, 80).join('').trim();
}

/** 降级前必须先校验完整原文长度，不能取截断后的前 80 字当作短问题。 */
export function canPresearch(raw: string): boolean {
  const size = Array.from(normalizeQuery(raw)).length;
  return size > 0 && size <= 80;
}

const entities: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};
function decodeEntities(raw: string): string {
  return raw.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, name: string) => {
    const key = name.toLowerCase();
    if (!key.startsWith('#')) return entities[key] ?? match;
    const code = key[1] === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
      ? String.fromCodePoint(code) : '';
  });
}

function plain(raw: unknown): string {
  return typeof raw === 'string'
    ? decodeEntities(raw).replace(/<\/?[a-z][^<>]*>/gi, ' ').replace(/\s+/gu, ' ').trim() : '';
}

function source(title: unknown, link: unknown, snippet: unknown, date: unknown, site?: unknown): WebSearchSourceDTO | null {
  if (typeof link !== 'string') return null;
  const trimmedLink = link.trim();
  if (!/^https?:\/\//i.test(trimmedLink) || trimmedLink.length > 2048) return null;
  let url: URL;
  try { url = new URL(trimmedLink); } catch { return null; }
  if (url.username || url.password || !url.hostname) return null;
  const siteName = Array.from(plain(site) || url.hostname.replace(/^www\./i, '')).slice(0, 120).join('');
  const cleanTitle = Array.from(plain(title)).slice(0, 200).join('') || siteName;
  const cleanDate = Array.from(plain(date)).slice(0, 64).join('') || null;
  return {
    title: cleanTitle,
    url: trimmedLink,
    siteName,
    snippet: Array.from(plain(snippet)).slice(0, 240).join(''),
    publishedAt: cleanDate,
  };
}

/** 将搜索来源裁剪为送入模型的紧凑文本，严格遵守总字符预算（含分隔符与首项） */
export function formatWebSearchSourcesForPrompt(
  items: Array<WebSearchSourceDTO & { number: number }>,
  maxChars = 3000,
): string {
  const budget = Math.max(0, Math.floor(maxChars));
  if (budget === 0 || items.length === 0) return '';
  const sep = '\n\n';
  const lines: string[] = [];
  let total = 0;
  for (const item of items) {
    const snippet = Array.from(item.snippet).slice(0, 180).join('');
    const line = `[${item.number}] ${item.title} (${item.siteName}${item.publishedAt ? ` · ${item.publishedAt}` : ''})\n链接：${item.url}\n摘要：${snippet}`;
    const sepCost = lines.length > 0 ? sep.length : 0;
    const remaining = budget - total - sepCost;
    if (remaining <= 0) break;
    if (line.length <= remaining) {
      lines.push(line);
      total += sepCost + line.length;
    } else if (lines.length === 0) {
      // 首项自身超过预算时按码点安全截断，保证返回值绝不超过 maxChars
      let truncated = '';
      for (const ch of line) {
        if (truncated.length + ch.length > remaining) break;
        truncated += ch;
      }
      if (truncated) lines.push(truncated);
      break;
    } else {
      break;
    }
  }
  return lines.join(sep);
}

export function parseBingRssXml(xml: string): WebSearchSourceDTO[] {
  const results: WebSearchSourceDTO[] = [];
  // 按标记顺序解析，CDATA 中的标签按普通文本处理，不展开外部实体。
  let item: Record<string, string> | null = null;
  let field = '';
  for (const match of xml.matchAll(/<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)|<!--[\s\S]*?(?:-->|$)|<(\/?)([\w:-]+)\b[^<>]*>|([^<]+)/gi)) {
    const tag = match[3]?.toLowerCase();
    if (tag === 'item') {
      if (match[2] && item) {
        const result = source(item.title, item.link?.trim(), item.description, item.pubdate);
        if (result) results.push(result);
        if (results.length === LIMIT) break;
      }
      item = match[2] ? null : {};
      field = '';
    } else if (item && tag && ['title', 'link', 'description', 'pubdate'].includes(tag)) {
      field = match[2] ? '' : tag;
    } else if (item && field) {
      item[field] = (item[field] ?? '') + (match[1] ?? decodeEntities(match[4] ?? ''));
    }
  }
  return results;
}

interface SearchRequest {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
}

async function fetchText(url: URL, init: SearchRequest, options: WebSearchOptions): Promise<string> {
  if (options.fetch) {
    const response = await options.fetch(url.href, { ...init, redirect: 'error' });
    if (!response.ok) throw new Error('搜索服务拒绝请求');
    return response.text();
  }
  // 在实际建连时验证并固定解析到的地址，禁止自动跳转到未经校验的地址。
  return new Promise((resolve, reject) => {
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = request(url, {
      method: init.method, headers: init.headers, signal: init.signal,
      agent: false,
      lookup(host, opts, callback) {
        lookup(host, { all: true }, (err, addresses) => {
          if (err) return callback(err, '', 0);
          if (!options.allowPrivateBaseUrl && addresses.some(ip => isPrivate(ip.address))) {
            return callback(new Error('搜索地址解析到本机或内网'), '', 0);
          }
          const first = addresses[0];
          if (!first) return callback(new Error('搜索地址无法解析'), '', 0);
          if (opts.all) callback(null, addresses);
          else callback(null, first.address, first.family);
        });
      },
    }, res => {
      if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
        res.destroy();
        reject(new Error('搜索服务拒绝请求'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) res.destroy(new Error('搜索响应过大'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.end(init.body);
  });
}

async function search(
  settings: Settings, config: AppConfig, query: string, options: WebSearchOptions,
): Promise<WebSearchSourceDTO[]> {
  const { provider, baseUrl, apiKeyEncrypted } = settings;
  const apiKey = decryptSecret(apiKeyEncrypted, config.appSecret);
  if (!query) throw new Error('请输入检索关键词');
  if (provider !== 'bing_rss' && !apiKey) throw new Error('请先配置搜索密钥');
  const target = baseUrl || PROVIDERS[provider].url;
  const safeOptions = config.isProduction ? { signal: options.signal } : options;
  assertSafeWebSearchBaseUrl(target, safeOptions);
  const url = new URL(target);
  const timeout = AbortSignal.timeout(8000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  if (provider === 'bing_rss') {
    url.searchParams.set('format', 'rss');
    url.searchParams.set('q', query);
    url.search = url.search.replaceAll('+', '%20');
    const xml = await fetchText(url, {
      method: 'GET', signal, headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
    }, safeOptions);
    if (!/<(?:rss|channel|item)\b/i.test(xml)) throw new Error('未收到有效搜索结果');
    return parseBingRssXml(xml);
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  let payload: object;
  if (provider === 'tavily') {
    payload = { api_key: apiKey, query, search_depth: 'basic', max_results: LIMIT };
  } else if (provider === 'bocha') {
    headers.Authorization = 'Bearer ' + apiKey;
    payload = { query, count: LIMIT, summary: true };
  } else {
    headers['X-API-KEY'] = apiKey;
    payload = { q: query, num: LIMIT, gl: 'cn', hl: 'zh-cn' };
  }
  const response = JSON.parse(await fetchText(url, {
    method: 'POST', headers, signal, body: JSON.stringify(payload),
  }, safeOptions));
  const rows = provider === 'tavily' ? response.results
    : provider === 'bocha' ? response.data?.webPages?.value : response.organic;
  if (!Array.isArray(rows)) throw new Error('搜索响应格式有误');
  const results: WebSearchSourceDTO[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const result = provider === 'tavily' ? source(row.title, row.url, row.content, row.published_date)
      : provider === 'bocha' ? source(row.name, row.url, row.summary || row.snippet, row.datePublished || row.dateLastCrawled, row.siteName)
      : source(row.title, row.link, row.snippet, row.date);
    if (result) results.push(result);
    if (results.length === LIMIT) break;
  }
  return results;
}

export async function executeWebSearch(
  db: AppDb, config: AppConfig, raw: string, options: WebSearchOptions = {},
): Promise<WebSearchSourceDTO[]> {
  const query = sanitizeSearchQuery(raw);
  if (!query) throw new Error('请输入检索关键词');
  const settings = readStored(db);
  if (!settings.enabled) throw new Error('联网搜索已关闭');
  const key = JSON.stringify([settings.provider, settings.baseUrl, settings.updatedAt, query]);
  const cache = caches.get(db) ?? new Map<string, CacheEntry>();
  caches.set(db, cache);
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) {
    cache.delete(key);
    cache.set(key, hit);
    return hit.sources;
  }
  const sources = await search(settings, config, query, options);
  cache.set(key, { sources, expires: Date.now() + 600_000 });
  if (cache.size > 200) cache.delete(cache.keys().next().value!);
  return sources;
}

export async function testWebSearchConfig(
  db: AppDb, config: AppConfig, input: Changes & { query?: string } = {}, options: WebSearchOptions = {},
): Promise<WebSearchTestResultDTO> {
  const start = Date.now();
  const settings = resolveChanges(db, input, config, options);
  const query = sanitizeSearchQuery(input.query ?? '中国四大名著简介');
  const result: WebSearchTestResultDTO = {
    ok: false, provider: settings.provider, providerLabel: PROVIDERS[settings.provider].label,
    query, resultCount: 0, samples: [], elapsedMs: 0,
  };
  try {
    const sources = await search(settings, config, query, options);
    result.ok = true;
    result.resultCount = sources.length;
    result.samples = sources.slice(0, 3).map(({ title, url, siteName }) => ({ title, url, siteName }));
  } catch (err) {
    result.error = !query ? '请输入检索关键词'
      : settings.provider !== 'bing_rss' && !settings.apiKeyEncrypted ? '请先配置搜索密钥'
      : err instanceof Error && /timeout|abort/i.test(err.name) ? '搜索请求超时，请稍后重试'
      : '搜索服务请求失败，请检查提供商、地址和密钥';
  }
  result.elapsedMs = Date.now() - start;
  return result;
}
