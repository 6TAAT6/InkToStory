import type {
  TrendBoardOptionDTO,
  TrendBookItemDTO,
  TrendCategoryOptionDTO,
  TrendPlatform,
} from '@luobi/shared';

const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const RADAR_CACHE_TTL_MS = 30 * 60 * 1000;
const RADAR_FAIL_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_RADAR_JSON_BYTES = 16 * 1024 * 1024;
const MAX_FETCH_TEXT_BYTES = 5 * 1024 * 1024;

async function readBoundedText(resp: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(resp.headers.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error('响应体积超过安全上限');
  }
  if (!resp.body) {
    const text = await resp.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('响应体积超过安全上限');
    }
    return text;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('响应体积超过安全上限');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export function sanitizeExternalHttpUrl(raw: string | undefined | null, fallback = ''): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return fallback;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    // 非法 URL 回退
  }
  return fallback;
}

function safeFromCodePoint(code: number): string {
  if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff) return '';
  if (code >= 0xd800 && code <= 0xdfff) return '';
  return String.fromCodePoint(code);
}
const FANQIE_DETAIL_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_FANQIE_DETAIL_CALLS_PER_BOARD = 16;

interface RadarBookRow {
  id: string;
  title: string;
  author: string;
  category: string;
  readers: number;
  comments: number;
  rank: number;
  rankLabel: string;
  url: string;
  isNew: boolean;
  firstSeenAt?: string;
}

interface RadarIndex {
  fanqieById: Map<string, RadarBookRow>;
  fanqieList: RadarBookRow[];
  shuqiById: Map<string, RadarBookRow>;
}

const EMPTY_RADAR_INDEX: RadarIndex = {
  fanqieById: new Map(),
  fanqieList: [],
  shuqiById: new Map(),
};

let radarCache: { fetchedAtMs: number; ok: boolean; index: RadarIndex } | null = null;
let radarInflight: Promise<RadarIndex> | null = null;
let fanqieDetailBlockedUntilMs = 0;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRadarBooks(rawList: unknown): RadarBookRow[] {
  if (!Array.isArray(rawList)) return [];
  const out: RadarBookRow[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = String(rec.id || '').trim();
    const title = String(rec.title || '').trim();
    if (!id || !title) continue;
    out.push({
      id,
      title,
      author: String(rec.author || '未知作者').trim(),
      category: String(rec.category || '').trim(),
      readers: typeof rec.readers === 'number' && Number.isFinite(rec.readers) ? rec.readers : 0,
      comments: typeof rec.comments === 'number' && Number.isFinite(rec.comments) ? rec.comments : 0,
      rank: typeof rec.rank === 'number' && Number.isFinite(rec.rank) ? rec.rank : 999,
      rankLabel: String(rec.rankLabel || '').trim(),
      url: String(rec.url || '').trim(),
      isNew: Boolean(rec.isNew),
      firstSeenAt: typeof rec.firstSeenAt === 'string' && rec.firstSeenAt.trim() ? rec.firstSeenAt.trim() : undefined,
    });
  }
  return out;
}

/**
 * 读取内网「巨豹雷达」明文书目库（用于零限流补全番茄明文书名/标签与书旗首次上榜时间）：
 * - 测试环境（VITEST）或未在同内网部署时自动静默跳过，绝不阻塞或报错；
 * - 命中后 30 分钟内存缓存，避免重复拉取。
 */
async function getRadarIndex(): Promise<RadarIndex> {
  const configured = process.env.TRENDS_RADAR_URL;
  if (configured === 'off' || configured === '') return EMPTY_RADAR_INDEX;
  if (process.env.VITEST && !configured) return EMPTY_RADAR_INDEX;

  const url = configured || 'http://192.168.10.93:8082/api/rankings';
  const now = Date.now();
  if (radarCache) {
    const ttl = radarCache.ok ? RADAR_CACHE_TTL_MS : RADAR_FAIL_COOLDOWN_MS;
    if (now - radarCache.fetchedAtMs < ttl) {
      return radarCache.index;
    }
  }
  if (radarInflight) return radarInflight;

  radarInflight = (async () => {
    try {
      const resp = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(3500),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const rawJson = await readBoundedText(resp, MAX_RADAR_JSON_BYTES);
      const json = JSON.parse(rawJson) as {
        platforms?: {
          fanqie?: { books?: unknown };
          shuqi?: { books?: unknown };
        };
      };
      const fanqieList = parseRadarBooks(json.platforms?.fanqie?.books);
      const shuqiList = parseRadarBooks(json.platforms?.shuqi?.books);
      const fanqieById = new Map<string, RadarBookRow>();
      for (const b of fanqieList) {
        if (!fanqieById.has(b.id)) fanqieById.set(b.id, b);
      }
      const shuqiById = new Map<string, RadarBookRow>();
      for (const b of shuqiList) {
        if (!shuqiById.has(b.id)) shuqiById.set(b.id, b);
      }
      const index: RadarIndex = { fanqieById, fanqieList, shuqiById };
      radarCache = { fetchedAtMs: Date.now(), ok: true, index };
      return index;
    } catch {
      radarCache = { fetchedAtMs: Date.now(), ok: false, index: EMPTY_RADAR_INDEX };
      return EMPTY_RADAR_INDEX;
    } finally {
      radarInflight = null;
    }
  })();

  return radarInflight;
}

function splitRadarTags(rawCategory: string, fallbackSub: string): string[] {
  const parts = rawCategory
    .split(/[\/|｜、,，]/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2 && s.length <= 10);
  const out = [...new Set(parts)];
  if (out.length === 0 && fallbackSub) return [fallbackSub];
  return out.slice(0, 8);
}

export interface TrendPlatformMeta {
  platform: TrendPlatform;
  name: string;
  tagline: string;
  sourceLabel: string;
  defaultBoardSlug: string;
  boards: TrendBoardOptionDTO[];
}

export interface BookMetaLookup {
  get(platform: TrendPlatform, bookId: string): CachedBookMeta | null;
  set(platform: TrendPlatform, bookId: string, meta: CachedBookMeta): void;
}

export interface CachedBookMeta {
  title: string;
  author: string;
  category: string;
  tags: string[];
  intro: string;
  wordCount: number;
  wordDisplay: string;
  statusText: string;
  cover: string;
}

export interface FetchedBoardPayload {
  platform: TrendPlatform;
  boardSlug: string;
  categoryKey: string;
  sourceLabel: string;
  books: TrendBookItemDTO[];
}

/** 番茄小说高频核心细分赛道（兼顾覆盖广度与抓取速度） */
export const FANQIE_FEMALE_CATEGORIES: ReadonlyArray<{ id: string; name: string; macro: string }> = [
  { id: '1139', name: '古风世情', macro: '古风言情' },
  { id: '253', name: '古言脑洞', macro: '古风言情' },
  { id: '246', name: '宫斗宅斗', macro: '古风言情' },
  { id: '267', name: '现言脑洞', macro: '现代言情' },
  { id: '748', name: '豪门总裁', macro: '现代言情' },
  { id: '749', name: '青春甜宠', macro: '现代言情' },
  { id: '24', name: '快穿', macro: '快穿衍生' },
  { id: '248', name: '玄幻言情', macro: '幻想言情' },
  { id: '79', name: '年代', macro: '年代民国' },
  { id: '23', name: '种田', macro: '古风言情' },
];

export const FANQIE_MALE_CATEGORIES: ReadonlyArray<{ id: string; name: string; macro: string }> = [
  { id: '262', name: '都市脑洞', macro: '都市幻想' },
  { id: '1014', name: '都市高武', macro: '都市幻想' },
  { id: '261', name: '都市日常', macro: '都市现实' },
  { id: '257', name: '玄幻脑洞', macro: '玄幻仙侠' },
  { id: '258', name: '传统玄幻', macro: '玄幻仙侠' },
  { id: '1140', name: '东方仙侠', macro: '玄幻仙侠' },
  { id: '539', name: '悬疑脑洞', macro: '悬疑惊悚' },
  { id: '272', name: '历史脑洞', macro: '历史架空' },
  { id: '273', name: '历史古代', macro: '历史架空' },
  { id: '8', name: '科幻末世', macro: '科幻末世' },
];

export const QIDIAN_CATEGORIES: ReadonlyArray<TrendCategoryOptionDTO> = [
  { key: '-1', name: '全部分类' },
  { key: '21', name: '玄幻' },
  { key: '22', name: '仙侠' },
  { key: '4', name: '都市' },
  { key: '5', name: '历史' },
  { key: '9', name: '科幻' },
  { key: '10', name: '悬疑灵异' },
  { key: '12', name: '轻小说' },
  { key: '20109', name: '诸天无限' },
  { key: '1', name: '奇幻' },
  { key: '2', name: '武侠' },
  { key: '7', name: '游戏' },
  { key: '15', name: '现实' },
];

export const TREND_PLATFORM_META: Record<TrendPlatform, TrendPlatformMeta> = {
  fanqie: {
    platform: 'fanqie',
    name: '番茄小说',
    tagline: '男女频新书与阅读热榜 · 多赛道实时在读追踪',
    sourceLabel: '番茄小说官网实时',
    defaultBoardSlug: 'female-new',
    boards: [
      { slug: 'female-new', name: '女频新书榜', channel: 'female', metricLabel: '在读' },
      { slug: 'male-new', name: '男频新书榜', channel: 'male', metricLabel: '在读' },
      { slug: 'female-read', name: '女频阅读榜', channel: 'female', metricLabel: '在读' },
      { slug: 'male-read', name: '男频阅读榜', channel: 'male', metricLabel: '在读' },
    ],
  },
  qidian: {
    platform: 'qidian',
    name: '起点中文网',
    tagline: '畅销、月票与新书榜 · 支持全站与细分大类筛选',
    sourceLabel: '起点中文网官网实时',
    defaultBoardSlug: 'hotsales',
    boards: [
      { slug: 'hotsales', name: '畅销榜', channel: 'all', metricLabel: '畅销位' },
      { slug: 'yuepiao', name: '月票榜', channel: 'all', metricLabel: '月票位' },
      { slug: 'newbook', name: '新书榜', channel: 'all', metricLabel: '新书位' },
      { slug: 'newauthor', name: '新人作者新书榜', channel: 'all', metricLabel: '新人位' },
      { slug: 'readindex', name: '阅读指数榜', channel: 'all', metricLabel: '指数位' },
    ],
  },
  qimao: {
    platform: 'qimao',
    name: '七猫中文网',
    tagline: '男女频新书、大热、收藏与完结实时榜单',
    sourceLabel: '七猫中文网官网实时',
    defaultBoardSlug: 'girl-new-day',
    boards: [
      { slug: 'girl-new-day', name: '女生新书日榜', channel: 'female', metricLabel: '热度' },
      { slug: 'boy-new-day', name: '男生新书日榜', channel: 'male', metricLabel: '热度' },
      { slug: 'girl-hot-day', name: '女生大热日榜', channel: 'female', metricLabel: '热度' },
      { slug: 'boy-hot-day', name: '男生大热日榜', channel: 'male', metricLabel: '热度' },
      { slug: 'girl-collect-day', name: '女生收藏日榜', channel: 'female', metricLabel: '热度' },
      { slug: 'boy-collect-day', name: '男生收藏日榜', channel: 'male', metricLabel: '热度' },
      { slug: 'girl-end-day', name: '女生完结日榜', channel: 'female', metricLabel: '热度' },
      { slug: 'boy-end-day', name: '男生完结日榜', channel: 'male', metricLabel: '热度' },
      { slug: 'girl-hot-month', name: '女生大热月榜', channel: 'female', metricLabel: '热度' },
      { slug: 'boy-hot-month', name: '男生大热月榜', channel: 'male', metricLabel: '热度' },
    ],
  },
  zongheng: {
    platform: 'zongheng',
    name: '纵横中文网',
    tagline: '新书、畅销、月票、点击与完结官方实时榜单',
    sourceLabel: '纵横中文网官网实时',
    defaultBoardSlug: 'new-book',
    boards: [
      { slug: 'new-book', name: '新书榜', channel: 'all', metricLabel: '周收藏' },
      { slug: 'one-day', name: '24小时畅销榜', channel: 'all', metricLabel: '畅销值' },
      { slug: 'monthly-ticket', name: '月票榜', channel: 'all', metricLabel: '月票' },
      { slug: 'click', name: '点击榜', channel: 'all', metricLabel: '点击' },
      { slug: 'recommend', name: '推荐榜', channel: 'all', metricLabel: '推荐' },
      { slug: 'end', name: '完结榜', channel: 'all', metricLabel: '人气' },
    ],
  },
  shuqi: {
    platform: 'shuqi',
    name: '书旗小说',
    tagline: '男女频热搜、人气、畅销与完结多榜实时聚合',
    sourceLabel: '书旗小说官网实时',
    defaultBoardSlug: 'boy-all',
    boards: [
      { slug: 'boy-all', name: '男频综合热榜', channel: 'male', metricLabel: '综合位' },
      { slug: 'girl-all', name: '女频综合热榜', channel: 'female', metricLabel: '综合位' },
      { slug: 'boy-hot', name: '男频热搜榜', channel: 'male', metricLabel: '热搜位' },
      { slug: 'girl-hot', name: '女频热搜榜', channel: 'female', metricLabel: '热搜位' },
      { slug: 'boy-order', name: '男频畅销榜', channel: 'male', metricLabel: '畅销位' },
      { slug: 'girl-order', name: '女频畅销榜', channel: 'female', metricLabel: '畅销位' },
      { slug: 'boy-end', name: '男频完结榜', channel: 'male', metricLabel: '完结位' },
      { slug: 'girl-end', name: '女频完结榜', channel: 'female', metricLabel: '完结位' },
    ],
  },
};

export const TREND_PLATFORM_ORDER: readonly TrendPlatform[] = [
  'fanqie',
  'qidian',
  'qimao',
  'zongheng',
  'shuqi',
];

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return safeFromCodePoint(code);
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return safeFromCodePoint(code);
    });
}

export function stripHtml(input: string): string {
  return decodeHtmlEntities(
    input
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  )
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function normalizeCoverUrl(raw: string | undefined | null): string {
  const url = (raw || '').trim();
  if (!url) return '';
  if (url.startsWith('//')) return `https:${url}`;
  if (url.startsWith('http://') || url.startsWith('https://')) return url;
  return '';
}

export function formatCompactNumber(num: number): string {
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 100_000_000) return `${(num / 100_000_000).toFixed(2)}亿`;
  if (num >= 10_000) {
    const wan = num / 10_000;
    return wan >= 100 ? `${Math.round(wan)}万` : `${wan.toFixed(1).replace(/\.0$/, '')}万`;
  }
  return num.toLocaleString('zh-CN');
}

export function formatWordDisplay(wordCount: number): string {
  if (!Number.isFinite(wordCount) || wordCount <= 0) return '';
  if (wordCount >= 10_000) {
    return `${(wordCount / 10_000).toFixed(1).replace(/\.0$/, '')}万字`;
  }
  return `${Math.round(wordCount)}字`;
}

export function parseNumericText(raw: string | number | undefined | null): number {
  if (typeof numOrRaw(raw) === 'number') {
    const n = numOrRaw(raw) as number;
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  }
  const str = String(raw || '').trim().replace(/,/g, '');
  if (!str) return 0;
  const m = str.match(/(\d+(?:\.\d+)?)\s*(亿|万)?/);
  if (!m) return 0;
  const base = Number.parseFloat(m[1]!);
  if (!Number.isFinite(base)) return 0;
  if (m[2] === '亿') return Math.round(base * 100_000_000);
  if (m[2] === '万') return Math.round(base * 10_000);
  return Math.round(base);
}

function numOrRaw(raw: string | number | undefined | null): number | string {
  if (typeof raw === 'number') return raw;
  return String(raw ?? '');
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx]!, idx);
    }
  });
  await Promise.all(runners);
  return results;
}

async function fetchText(
  url: string,
  options: {
    method?: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  } = {},
): Promise<string> {
  const resp = await fetch(url, {
    method: options.method ?? 'GET',
    headers: {
      'Accept-Language': 'zh-CN,zh;q=0.9',
      ...options.headers,
    },
    body: options.body,
    signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS),
  });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}`);
  }
  return readBoundedText(resp, MAX_FETCH_TEXT_BYTES);
}

/** 根据平台与榜单返回可用的静态分类筛选项（用于前置筛选与前端展示） */
export function getStaticCategoriesForBoard(
  platform: TrendPlatform,
  boardSlug: string,
): TrendCategoryOptionDTO[] {
  if (platform === 'fanqie') {
    const isFemale = boardSlug.startsWith('female');
    const list = isFemale ? FANQIE_FEMALE_CATEGORIES : FANQIE_MALE_CATEGORIES;
    return [{ key: 'all', name: '全部赛道' }, ...list.map((c) => ({ key: c.id, name: c.name }))];
  }
  if (platform === 'qidian') {
    return [...QIDIAN_CATEGORIES];
  }
  return [{ key: 'all', name: '全部分类' }];
}

// ============================================================================
// 1. 番茄小说解析与抓取（排行页取实时在读/排位 + 详情页取明文书名/作者/简介/标签）
// ============================================================================

interface FanqieRawRankEntry {
  bookId: string;
  readCount: number;
  wordNumber: number;
  rankPosDiff: number | null;
  thumbUri: string;
  lastChapterTitle: string;
  creationStatus: string;
}

export function parseFanqieRankPage(html: string): FanqieRawRankEntry[] {
  const marker = 'window.__INITIAL_STATE__=';
  const start = html.indexOf(marker);
  if (start < 0) return [];
  const jsonStart = html.indexOf('{', start);
  if (jsonStart < 0) return [];
  const endScript = html.indexOf('</script>', jsonStart);
  const slice = endScript > jsonStart ? html.slice(jsonStart, endScript) : html.slice(jsonStart);

  // 安全截断到顶层 JSON 对象的结束花括号
  let depth = 0;
  let inStr = false;
  let escaped = false;
  let jsonEnd = -1;
  for (let i = 0; i < slice.length; i += 1) {
    const ch = slice[i]!;
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        jsonEnd = i + 1;
        break;
      }
    }
  }
  if (jsonEnd <= 0) return [];

  try {
    const state = JSON.parse(slice.slice(0, jsonEnd)) as {
      rank?: {
        book_list?: Array<Record<string, unknown>>;
      };
    };
    const rawList = state.rank?.book_list;
    if (!Array.isArray(rawList)) return [];
    const results: FanqieRawRankEntry[] = [];
    for (const item of rawList) {
      const bookId = String(item.bookId || '').trim();
      if (!bookId) continue;
      const readCount = parseNumericText(
        (item.read_count as string | number | undefined) ??
          (item.readCount as string | number | undefined),
      );
      const wordNumber = parseNumericText(item.wordNumber as string | number | undefined);
      const diffRaw = item.rankPosDiff;
      const rankPosDiff =
        typeof diffRaw === 'number' && Number.isFinite(diffRaw) ? diffRaw : null;
      results.push({
        bookId,
        readCount,
        wordNumber,
        rankPosDiff,
        thumbUri: normalizeCoverUrl(String(item.thumbUri || '')),
        lastChapterTitle: String(item.lastChapterTitle || '').trim(),
        creationStatus: String(item.creationStatus ?? ''),
      });
    }
    return results;
  } catch {
    return [];
  }
}

export function parseFanqieBookDetailHtml(
  html: string,
  fallbackCategory = '',
): CachedBookMeta | null {
  const titleMatch = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/);
  const title = titleMatch ? stripHtml(titleMatch[1]!) : '';
  if (!title) return null;

  const authorMatch = html.match(/class="author-name-text"[^>]*>([\s\S]*?)<\/span>/);
  const author = authorMatch ? stripHtml(authorMatch[1]!) : '';

  const labels = [...html.matchAll(/class="info-label-[^"]*"[^>]*>([\s\S]*?)<\/span>/g)]
    .map((m) => stripHtml(m[1]!))
    .filter(Boolean);

  let statusText = '连载中';
  const tags: string[] = [];
  for (const lb of labels) {
    if (/已完结|完本/.test(lb)) {
      statusText = '已完结';
    } else if (/连载/.test(lb)) {
      statusText = '连载中';
    } else if (!tags.includes(lb)) {
      tags.push(lb);
    }
  }

  const absMatch = html.match(/class="page-abstract-content"[^>]*>([\s\S]*?)<\/div>/);
  let intro = absMatch ? stripHtml(absMatch[1]!) : '';
  if (!intro) {
    const metaDesc = html.match(/<meta\s+name="description"\s+content="([^"]*)"/)?.[1] || '';
    intro = decodeHtmlEntities(metaDesc).replace(/^番茄小说提供[^。]+。/, '').trim();
  }

  let wordCount = 0;
  let wordDisplay = '';
  const detailMatches = [
    ...html.matchAll(/<span class="detail">([^<]+)<\/span>\s*<span class="text">([^<]+)<\/span>/g),
  ];
  for (const dm of detailMatches) {
    const unit = dm[2]?.trim() || '';
    if (unit.includes('字')) {
      wordDisplay = `${dm[1]!.trim()}${unit}`;
      wordCount = parseNumericText(wordDisplay);
      break;
    }
  }

  const coverMatch = html.match(/class="book-cover-img"[^>]*src="([^"]+)"/);
  const cover = normalizeCoverUrl(coverMatch?.[1] || '');

  return {
    title,
    author,
    category: tags[0] || fallbackCategory,
    tags: tags.slice(0, 8),
    intro: intro.slice(0, 1200),
    wordCount,
    wordDisplay,
    statusText,
    cover,
  };
}

async function fetchFanqieBoard(
  boardSlug: string,
  categoryKey: string,
  metaLookup: BookMetaLookup,
): Promise<FetchedBoardPayload> {
  const boardMeta =
    TREND_PLATFORM_META.fanqie.boards.find((b) => b.slug === boardSlug) ??
    TREND_PLATFORM_META.fanqie.boards[0]!;
  const isFemale = boardMeta.channel === 'female';
  const isNewBoard = boardMeta.slug.endsWith('-new');
  const gender = isFemale ? '0' : '1';
  const rankType = isNewBoard ? '1' : '2';
  const catPool = isFemale ? FANQIE_FEMALE_CATEGORIES : FANQIE_MALE_CATEGORIES;

  const targetCats =
    categoryKey && categoryKey !== 'all'
      ? catPool.filter((c) => c.id === categoryKey)
      : [...catPool]; // 并发抓取全部 10 个细分赛道，确保每个赛道标签都有实时作品与计数
  const catsToFetch = targetCats.length > 0 ? targetCats : [...catPool];

  // 并行启动：直抓官网实时榜位 + 读取内网巨豹雷达明文索引（命中即免打详情页）
  const [perCatLists, radar] = await Promise.all([
    runWithConcurrency(catsToFetch, 4, async (cat) => {
      const url = `https://fanqienovel.com/rank/${gender}_${rankType}_${cat.id}`;
      const html = await fetchText(url, { headers: { 'User-Agent': DESKTOP_UA } }).catch(() => '');
      const entries = parseFanqieRankPage(html);
      return { cat, entries };
    }),
    getRadarIndex(),
  ]);

  // 汇总并按 bookId 去重（保留更高在读/更靠前排位）
  const deduped = new Map<
    string,
    { entry: FanqieRawRankEntry; catName: string; macro: string; subRank: number }
  >();
  for (const { cat, entries } of perCatLists) {
    entries.forEach((entry, idx) => {
      const existing = deduped.get(entry.bookId);
      if (!existing || entry.readCount > existing.entry.readCount) {
        deduped.set(entry.bookId, {
          entry,
          catName: cat.name,
          macro: cat.macro,
          subRank: idx + 1,
        });
      }
    });
  }

  const allItems = [...deduped.values()];
  // 单赛道按官方原顺序，全部赛道按在读人数降序排定综合热榜
  if (categoryKey === 'all' || !categoryKey) {
    allItems.sort((a, b) => b.entry.readCount - a.entry.readCount || a.subRank - b.subRank);
  }

  // 仅对「本地缓存 & 雷达索引均缺失」的书目（以及少量无简介热书）温和拉取官网详情页；
  // 低并发（2）+ 间隔节流 + 连续空包熔断（5 分钟冷却），避免触发番茄官网短时限流
  if (Date.now() >= fanqieDetailBlockedUntilMs) {
    const hardMisses = allItems.filter(
      (item) =>
        !metaLookup.get('fanqie', item.entry.bookId) && !radar.fanqieById.has(item.entry.bookId),
    );
    const introMisses = allItems.filter(
      (item) =>
        !metaLookup.get('fanqie', item.entry.bookId) && radar.fanqieById.has(item.entry.bookId),
    );
    const detailQueue = [
      ...hardMisses.slice(0, MAX_FANQIE_DETAIL_CALLS_PER_BOARD),
      ...introMisses.slice(0, Math.max(0, 8 - hardMisses.length)),
    ];

    let consecutiveEmpty = 0;
    await runWithConcurrency(detailQueue, 2, async (item) => {
      if (Date.now() < fanqieDetailBlockedUntilMs || consecutiveEmpty >= 3) return;
      await sleepMs(140);
      if (Date.now() < fanqieDetailBlockedUntilMs || consecutiveEmpty >= 3) return;
      const detailHtml = await fetchText(`https://fanqienovel.com/page/${item.entry.bookId}`, {
        headers: {
          'User-Agent': DESKTOP_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          Referer: `https://fanqienovel.com/rank/${gender}_${rankType}_${catsToFetch[0]!.id}`,
        },
        timeoutMs: 7000,
      }).catch(() => '');
      const parsed = detailHtml.length >= 500 ? parseFanqieBookDetailHtml(detailHtml, item.catName) : null;
      if (parsed) {
        consecutiveEmpty = 0;
        metaLookup.set('fanqie', item.entry.bookId, parsed);
      } else {
        consecutiveEmpty += 1;
        if (consecutiveEmpty >= 3) {
          fanqieDetailBlockedUntilMs = Date.now() + FANQIE_DETAIL_COOLDOWN_MS;
        }
      }
    });
  }

  const books: TrendBookItemDTO[] = [];
  for (const item of allItems) {
    const cached = metaLookup.get('fanqie', item.entry.bookId);
    const radarRow = radar.fanqieById.get(item.entry.bookId);
    const title = cached?.title || radarRow?.title || '';
    if (!title) continue;

    const wordCount = item.entry.wordNumber || cached?.wordCount || 0;
    const wordDisplay = wordCount > 0 ? formatWordDisplay(wordCount) : cached?.wordDisplay || '';
    const metricValue = item.entry.readCount || radarRow?.readers || 0;
    const metricText = metricValue > 0 ? formatCompactNumber(metricValue) : '';
    const statusText =
      item.entry.creationStatus === '0'
        ? '已完结'
        : item.entry.creationStatus === '1'
          ? '连载中'
          : cached?.statusText || '连载中';
    const tags =
      cached && cached.tags.length > 0
        ? cached.tags
        : radarRow
          ? splitRadarTags(radarRow.category, item.catName)
          : [item.catName];

    books.push({
      bookId: item.entry.bookId,
      rank: books.length + 1,
      title,
      author: cached?.author || radarRow?.author || '未知作者',
      platform: 'fanqie',
      boardName: `${item.catName}·${boardMeta.name} #${item.subRank}`,
      category: item.macro,
      subCategory: item.catName,
      tags,
      metricLabel: '在读',
      metricText,
      metricValue,
      wordCount,
      wordDisplay,
      statusText,
      intro: cached?.intro || '',
      cover: item.entry.thumbUri || cached?.cover || '',
      url: `https://fanqienovel.com/page/${item.entry.bookId}`,
      latestChapter: item.entry.lastChapterTitle || undefined,
      isNew: Boolean(radarRow?.isNew),
      isHotQualified: metricValue >= 50_000,
      rankChange: item.entry.rankPosDiff,
      firstSeenAt: radarRow?.firstSeenAt,
    });
  }

  // 兜底：若实时榜位在官网波动期返回不足 5 本，从内网巨豹雷达按同频道与赛道补足真实在榜作品
  if (books.length < 5 && radar.fanqieList.length > 0) {
    const existingIds = new Set(books.map((b) => b.bookId));
    const catNameSet = new Set(catsToFetch.map((c) => c.name));
    const macroByName = new Map(catPool.map((c) => [c.name, c.macro]));

    const candidates = radar.fanqieList
      .filter((row) => {
        if (existingIds.has(row.id)) return false;
        const matchedCat = [...catNameSet].find(
          (name) => row.category.includes(name) || row.rankLabel.includes(name),
        );
        if (!matchedCat) return false;
        if (isNewBoard && row.rankLabel && !row.rankLabel.includes('新书')) return false;
        return true;
      })
      .sort((a, b) => b.readers - a.readers || a.rank - b.rank)
      .slice(0, categoryKey === 'all' ? 60 : 20);

    for (const row of candidates) {
      const matchedCat =
        catsToFetch.find((c) => row.category.includes(c.name) || row.rankLabel.includes(c.name)) ??
        catsToFetch[0]!;
      const cached = metaLookup.get('fanqie', row.id);
      const metricValue = row.readers;
      books.push({
        bookId: row.id,
        rank: books.length + 1,
        title: cached?.title || row.title,
        author: cached?.author || row.author || '未知作者',
        platform: 'fanqie',
        boardName: row.rankLabel || `${matchedCat.name}·${boardMeta.name}`,
        category: macroByName.get(matchedCat.name) || matchedCat.macro,
        subCategory: matchedCat.name,
        tags: cached?.tags?.length ? cached.tags : splitRadarTags(row.category, matchedCat.name),
        metricLabel: '在读',
        metricText: metricValue > 0 ? formatCompactNumber(metricValue) : '',
        metricValue,
        wordCount: cached?.wordCount || 0,
        wordDisplay: cached?.wordDisplay || '',
        statusText: cached?.statusText || '连载中',
        intro: cached?.intro || '',
        cover: cached?.cover || '',
        url: sanitizeExternalHttpUrl(row.url, `https://fanqienovel.com/page/${row.id}`),
        isNew: row.isNew,
        isHotQualified: metricValue >= 50_000,
        rankChange: null,
        firstSeenAt: row.firstSeenAt,
      });
    }
  }

  if (books.length === 0) {
    throw new Error('番茄小说官网榜单暂未返回有效书目');
  }

  return {
    platform: 'fanqie',
    boardSlug: boardMeta.slug,
    categoryKey: categoryKey || 'all',
    sourceLabel: TREND_PLATFORM_META.fanqie.sourceLabel,
    books,
  };
}

// ============================================================================
// 2. 起点中文网解析与抓取（m.qidian.com SSR 纯明文 HTML）
// ============================================================================

export function parseQidianRankHtml(html: string, boardName: string): TrendBookItemDTO[] {
  const books: TrendBookItemDTO[] = [];
  const itemRegex =
    /<a\s+href="(?:https?:)?\/\/m\.qidian\.com\/book\/(\d+)\/"[^>]*class="_bookItem_[^"]*"[^>]*>([\s\S]*?)<\/a>/g;
  let match: RegExpExecArray | null;
  while ((match = itemRegex.exec(html)) !== null) {
    const bookId = match[1]!;
    const inner = match[2]!;
    const rankMatch = inner.match(/class="_ranking_[^"]*"[^>]*>(\d+)<\/div>/);
    const titleMatch = inner.match(/<h2[^>]*class="_title_[^"]*"[^>]*>([\s\S]*?)<\/h2>/);
    const descMatch = inner.match(/<p[^>]*class="_bookDesc_[^"]*"[^>]*>([\s\S]*?)<\/p>/);
    const subMatch = inner.match(/<p[^>]*class="_subTitle_[^"]*"[^>]*>([\s\S]*?)<\/p>/);
    const coverMatch = inner.match(/data-src="([^"]+)"/) || inner.match(/<img[^>]*src="([^"]+)"/);

    const title = titleMatch ? stripHtml(titleMatch[1]!) : '';
    if (!title) continue;

    const subText = subMatch ? stripHtml(subMatch[1]!) : '';
    const subParts = subText
      .split(/[·•]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const author = subParts[0] || '未知作者';
    const category = subParts[1] || '其他';
    const wordRaw = subParts.find((p) => p.includes('字')) || '';
    const wordCount = parseNumericText(wordRaw);
    const rank = rankMatch ? Number.parseInt(rankMatch[1]!, 10) : books.length + 1;

    books.push({
      bookId,
      rank,
      title,
      author,
      platform: 'qidian',
      boardName: `${boardName} #${rank}`,
      category,
      subCategory: category,
      tags: category ? [category] : [],
      metricLabel: '排名',
      metricText: `TOP ${rank}`,
      metricValue: Math.max(1, 101 - rank),
      wordCount,
      wordDisplay: wordRaw || formatWordDisplay(wordCount),
      statusText: '连载中',
      intro: descMatch ? stripHtml(descMatch[1]!) : '',
      cover: normalizeCoverUrl(coverMatch?.[1] || ''),
      url: `https://m.qidian.com/book/${bookId}/`,
      isNew: false,
      isHotQualified: rank <= 10,
      rankChange: null,
    });
  }
  return books;
}

async function fetchQidianBoard(
  boardSlug: string,
  categoryKey: string,
): Promise<FetchedBoardPayload> {
  const boardMeta =
    TREND_PLATFORM_META.qidian.boards.find((b) => b.slug === boardSlug) ??
    TREND_PLATFORM_META.qidian.boards[0]!;
  const catId =
    QIDIAN_CATEGORIES.some((c) => c.key === categoryKey) ? categoryKey : '-1';
  const url =
    catId === '-1'
      ? `https://m.qidian.com/rank/${boardMeta.slug}/`
      : `https://m.qidian.com/rank/${boardMeta.slug}/catid${catId}/`;

  const html = await fetchText(url, { headers: { 'User-Agent': MOBILE_UA } });
  const books = parseQidianRankHtml(html, boardMeta.name);
  if (books.length === 0) {
    throw new Error('起点中文网榜单暂未返回有效书目');
  }
  return {
    platform: 'qidian',
    boardSlug: boardMeta.slug,
    categoryKey: catId,
    sourceLabel: TREND_PLATFORM_META.qidian.sourceLabel,
    books,
  };
}

// ============================================================================
// 3. 七猫中文网解析与抓取（官方 JSON API，并发拉取 2 页共 40 本）
// ============================================================================

const QIMAO_BOARD_PARAMS: Record<string, { isGirl: number; rankType: number; dateType: number; label?: string }> = {
  'girl-new-day': { isGirl: 1, rankType: 2, dateType: 1 },
  'boy-new-day': { isGirl: 0, rankType: 2, dateType: 1 },
  'girl-hot-day': { isGirl: 1, rankType: 1, dateType: 1 },
  'boy-hot-day': { isGirl: 0, rankType: 1, dateType: 1 },
  'girl-collect-day': { isGirl: 1, rankType: 4, dateType: 1 },
  'boy-collect-day': { isGirl: 0, rankType: 4, dateType: 1 },
  'girl-end-day': { isGirl: 1, rankType: 3, dateType: 1 },
  'boy-end-day': { isGirl: 0, rankType: 3, dateType: 1 },
  'girl-hot-month': { isGirl: 1, rankType: 1, dateType: 2 },
  'boy-hot-month': { isGirl: 0, rankType: 1, dateType: 2 },
  // 七猫官方月榜变体（供切换「近 30 日」周期时直连官网月榜）
  'girl-new-month': { isGirl: 1, rankType: 2, dateType: 2, label: '女生新书月榜' },
  'boy-new-month': { isGirl: 0, rankType: 2, dateType: 2, label: '男生新书月榜' },
  'girl-end-month': { isGirl: 1, rankType: 3, dateType: 2, label: '女生完结月榜' },
  'boy-end-month': { isGirl: 0, rankType: 3, dateType: 2, label: '男生完结月榜' },
};

export function parseQimaoRankRows(
  rows: Array<Record<string, unknown>>,
  boardName: string,
): TrendBookItemDTO[] {
  const books: TrendBookItemDTO[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const bookId = String(row.book_id || '').trim();
    const title = String(row.title || '').trim();
    if (!bookId || !title || seen.has(bookId)) continue;
    seen.add(bookId);

    const cat1 = String(row.category1_name || '').trim() || '其他';
    const cat2 = String(row.category2_name || '').trim() || cat1;
    const numStr = String(row.number || '').trim();
    const unit = String(row.unit || '').trim();
    const metricText = numStr ? `${numStr}${unit}` : '';
    const metricValue = parseNumericText(metricText);
    const wordDisplay = String(row.words_num || '').trim();
    const wordCount = parseNumericText(wordDisplay);
    const rank = books.length + 1;
    const isNew = String(row.is_new || '0') === '1';
    const surgeRaw = String(row.surge_rank || '').trim();
    const indexChangeRaw = Number.parseInt(String(row.index_change || '0'), 10);
    const rankChange =
      surgeRaw && Number.isFinite(Number.parseInt(surgeRaw, 10))
        ? Number.parseInt(surgeRaw, 10)
        : Number.isFinite(indexChangeRaw) && indexChangeRaw !== 0
          ? indexChangeRaw
          : null;

    const tags = [...new Set([cat1, cat2].filter(Boolean))];
    books.push({
      bookId,
      rank,
      title,
      author: String(row.author || '未知作者').trim(),
      platform: 'qimao',
      boardName: `${boardName} #${rank}`,
      category: cat1,
      subCategory: cat2,
      tags,
      metricLabel: '热度',
      metricText,
      metricValue,
      wordCount,
      wordDisplay,
      statusText: String(row.is_over || '0') === '1' ? '已完结' : '连载中',
      intro: String(row.intro || '').replace(/\r\n/g, '\n').trim(),
      cover: normalizeCoverUrl(String(row.image_link || '')),
      url: sanitizeExternalHttpUrl(String(row.book_url || ''), `https://www.qimao.com/shuku/${bookId}/`),
      latestChapter: String(row.latest_chapter_title || '').trim() || undefined,
      updatedAt: String(row.update_time || '').trim() || undefined,
      isNew,
      isHotQualified: metricValue >= 50_000 || rank <= 10,
      rankChange,
    });
  }
  return books;
}

async function fetchQimaoBoard(boardSlug: string): Promise<FetchedBoardPayload> {
  const exactParam = QIMAO_BOARD_PARAMS[boardSlug];
  const boardMeta =
    TREND_PLATFORM_META.qimao.boards.find((b) => b.slug === boardSlug) ??
    TREND_PLATFORM_META.qimao.boards[0]!;
  const resolvedSlug = exactParam ? boardSlug : boardMeta.slug;
  const params = exactParam ?? QIMAO_BOARD_PARAMS['girl-new-day']!;
  const effectiveName = exactParam?.label || boardMeta.name;

  const pages = await Promise.all([1, 2].map(async (page) => {
    const url = `https://www.qimao.com/api/rank/book-list?is_girl=${params.isGirl}&rank_type=${params.rankType}&date_type=${params.dateType}&page=${page}`;
    const text = await fetchText(url, { headers: { 'User-Agent': DESKTOP_UA } });
    const parsed = JSON.parse(text) as { data?: { table_data?: Array<Record<string, unknown>> } };
    return parsed.data?.table_data ?? [];
  }));

  const books = parseQimaoRankRows(pages.flat(), effectiveName);
  if (books.length === 0) {
    throw new Error('七猫中文网榜单暂未返回有效书目');
  }
  return {
    platform: 'qimao',
    boardSlug: resolvedSlug,
    categoryKey: 'all',
    sourceLabel:
      params.dateType === 2 ? '七猫中文网官网月榜实时' : TREND_PLATFORM_META.qimao.sourceLabel,
    books,
  };
}

// ============================================================================
// 4. 纵横中文网解析与抓取（官方 POST JSON 接口）
// ============================================================================

const ZONGHENG_BOARD_TYPE: Record<string, number> = {
  'new-book': 4,
  'one-day': 2,
  'monthly-ticket': 1,
  click: 3,
  recommend: 5,
  end: 8,
};

export function parseZonghengRankRows(
  rows: Array<Record<string, unknown>>,
  boardName: string,
  metricLabel: string,
): TrendBookItemDTO[] {
  const books: TrendBookItemDTO[] = [];
  for (const row of rows) {
    const bookId = String(row.bookId || '').trim();
    const title = String(row.bookName || '').trim();
    if (!bookId || !title) continue;

    const rank = Number(row.orderNo) || books.length + 1;
    const category = String(row.cateFineName || row.cateName || '其他').trim();
    const num = Number(row.number) || 0;
    const updown = Number(row.updownNumber);
    const rankChange = Number.isFinite(updown) && updown !== 0 ? updown : null;
    const serialStatus = Number(row.serialStatus);
    const wordCount = parseNumericText(row.totalWords as string | number | undefined);

    books.push({
      bookId,
      rank,
      title,
      author: String(row.pseudonym || row.authorName || '未知作者').trim(),
      platform: 'zongheng',
      boardName: `${boardName} #${rank}`,
      category,
      subCategory: category,
      tags: category ? [category] : [],
      metricLabel,
      metricText: num > 0 ? formatCompactNumber(num) : '',
      metricValue: num,
      wordCount,
      wordDisplay: wordCount > 0 ? formatWordDisplay(wordCount) : '',
      statusText: serialStatus === 1 ? '已完结' : '连载中',
      intro: String(row.description || '').replace(/\r\n/g, '\n').trim(),
      cover: normalizeCoverUrl(String(row.bookCover || row.imageUrl || '')),
      url: `https://www.zongheng.com/book/${bookId}.html`,
      latestChapter: String(row.latestChapterName || '').trim() || undefined,
      updatedAt: String(row.latestChapterTime || '').trim() || undefined,
      isNew: false,
      isHotQualified: num >= 10_000 || rank <= 10,
      rankChange,
    });
  }
  return books;
}

async function fetchZonghengBoard(boardSlug: string): Promise<FetchedBoardPayload> {
  const boardMeta =
    TREND_PLATFORM_META.zongheng.boards.find((b) => b.slug === boardSlug) ??
    TREND_PLATFORM_META.zongheng.boards[0]!;
  const rankType = ZONGHENG_BOARD_TYPE[boardMeta.slug] ?? 4;

  const text = await fetchText('https://www.zongheng.com/api/rank/details', {
    method: 'POST',
    headers: {
      'User-Agent': DESKTOP_UA,
      Referer: 'https://www.zongheng.com/rank',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: `rankType=${rankType}&pageNum=1&pageSize=30`,
  });
  const parsed = JSON.parse(text) as {
    code?: number;
    result?: { resultList?: Array<Record<string, unknown>> };
  };
  const rows = parsed.result?.resultList ?? [];
  const books = parseZonghengRankRows(rows, boardMeta.name, boardMeta.metricLabel);
  if (books.length === 0) {
    throw new Error('纵横中文网榜单暂未返回有效书目');
  }
  return {
    platform: 'zongheng',
    boardSlug: boardMeta.slug,
    categoryKey: 'all',
    sourceLabel: TREND_PLATFORM_META.zongheng.sourceLabel,
    books,
  };
}

// ============================================================================
// 5. 书旗小说解析与抓取（官方移动端 SSR HTML，支持多榜并发聚合）
// ============================================================================

const SHUQI_BOARD_SOURCES: Record<string, Array<{ key: string; label: string }>> = {
  'boy-all': [
    { key: 'boyhot', label: '男频热搜榜' },
    { key: 'boyOrder', label: '男频畅销榜' },
    { key: 'boyClick', label: '男频人气榜' },
    { key: 'boyStore', label: '男频收藏榜' },
  ],
  'girl-all': [
    { key: 'girlhot', label: '女频热搜榜' },
    { key: 'girlOrder', label: '女频畅销榜' },
    { key: 'girlClick', label: '女频人气榜' },
    { key: 'girlStore', label: '女频收藏榜' },
  ],
  'boy-hot': [{ key: 'boyhot', label: '男频热搜榜' }],
  'girl-hot': [{ key: 'girlhot', label: '女频热搜榜' }],
  'boy-order': [{ key: 'boyOrder', label: '男频畅销榜' }],
  'girl-order': [{ key: 'girlOrder', label: '女频畅销榜' }],
  'boy-end': [{ key: 'boyEnd', label: '男频完结榜' }],
  'girl-end': [{ key: 'girlEnd', label: '女频完结榜' }],
};

export function parseShuqiRankHtml(html: string, sourceBoardLabel: string): TrendBookItemDTO[] {
  const books: TrendBookItemDTO[] = [];
  const liRegex = /<li class="clearfix">([\s\S]*?)<\/li>/g;
  let match: RegExpExecArray | null;
  while ((match = liRegex.exec(html)) !== null) {
    const block = match[1]!;
    const linkMatch = block.match(/href="\/book\/(\d+)\.html"/);
    const titleMatch = block.match(/<h3>([\s\S]*?)<\/h3>/);
    if (!linkMatch || !titleMatch) continue;
    const bookId = linkMatch[1]!;
    const title = stripHtml(titleMatch[1]!);
    if (!title) continue;

    const coverMatch = block.match(/<img[^>]*src="([^"]+)"/);
    const authorMatch = block.match(/class="bkuser-icon"[^>]*>([\s\S]*?)<\/span>/);
    const cateMatch = block.match(/class="bkcate-icon"[^>]*>([\s\S]*?)<\/span>/);
    const descMatch = block.match(/class="ranklist-des"[^>]*>([\s\S]*?)<\/p>/);
    const tagBlock = block.match(/class="ranklist-tag"[^>]*>([\s\S]*?)<\/p>/)?.[1] || '';
    const tags = [...tagBlock.matchAll(/<a[^>]*>([\s\S]*?)<\/a>/g)]
      .map((m) => stripHtml(m[1]!))
      .filter(Boolean);

    const category = cateMatch ? stripHtml(cateMatch[1]!) : '其他';
    const rank = books.length + 1;
    const isEndBoard = sourceBoardLabel.includes('完结');

    books.push({
      bookId,
      rank,
      title,
      author: authorMatch ? stripHtml(authorMatch[1]!) : '未知作者',
      platform: 'shuqi',
      boardName: `${sourceBoardLabel} #${rank}`,
      category,
      subCategory: category,
      tags: tags.length > 0 ? tags : [category],
      metricLabel: '排名',
      metricText: `TOP ${rank}`,
      metricValue: Math.max(1, 51 - rank),
      wordCount: 0,
      wordDisplay: '',
      statusText: isEndBoard ? '已完结' : '连载中',
      intro: descMatch ? stripHtml(descMatch[1]!) : '',
      cover: normalizeCoverUrl(coverMatch?.[1] || ''),
      url: `https://www.shuqi.com/book/${bookId}.html`,
      isNew: false,
      isHotQualified: rank <= 5,
      rankChange: null,
    });
  }
  return books;
}

async function fetchShuqiBoard(boardSlug: string): Promise<FetchedBoardPayload> {
  const boardMeta =
    TREND_PLATFORM_META.shuqi.boards.find((b) => b.slug === boardSlug) ??
    TREND_PLATFORM_META.shuqi.boards[0]!;
  const sources = SHUQI_BOARD_SOURCES[boardMeta.slug] ?? SHUQI_BOARD_SOURCES['boy-all']!;

  const [subLists, radar] = await Promise.all([
    Promise.all(
      sources.map(async (src) => {
        const html = await fetchText(`https://www.shuqi.com/ranklist?rank=${src.key}`, {
          headers: { 'User-Agent': MOBILE_UA },
        }).catch(() => '');
        return parseShuqiRankHtml(html, src.label);
      }),
    ),
    getRadarIndex(),
  ]);

  // 多榜聚合时按 bookId 去重并累加多榜出现次数作为综合热度分
  const merged = new Map<string, { book: TrendBookItemDTO; score: number; appearances: number }>();
  for (const list of subLists) {
    for (const book of list) {
      const bonus = Math.max(1, 20 - book.rank);
      const existing = merged.get(book.bookId);
      if (existing) {
        existing.score += bonus;
        existing.appearances += 1;
        existing.book.isHotQualified = true;
        existing.book.tags = [...new Set([...existing.book.tags, ...book.tags])].slice(0, 8);
      } else {
        merged.set(book.bookId, { book: { ...book }, score: bonus, appearances: 1 });
      }
    }
  }

  const ordered = [...merged.values()].sort((a, b) => b.score - a.score);
  const books: TrendBookItemDTO[] = ordered.map((item, idx) => {
    const radarRow = radar.shuqiById.get(item.book.bookId);
    return {
      ...item.book,
      rank: idx + 1,
      metricLabel: item.appearances > 1 ? '多榜上榜' : '热榜位',
      metricText: item.appearances > 1 ? `${item.appearances}榜同登` : `TOP ${idx + 1}`,
      metricValue: item.score * 100,
      isNew: Boolean(radarRow?.isNew),
      isHotQualified: item.appearances > 1 || idx < 10,
      firstSeenAt: radarRow?.firstSeenAt,
    };
  });

  if (books.length === 0) {
    throw new Error('书旗小说榜单暂未返回有效书目');
  }
  return {
    platform: 'shuqi',
    boardSlug: boardMeta.slug,
    categoryKey: 'all',
    sourceLabel: TREND_PLATFORM_META.shuqi.sourceLabel,
    books,
  };
}

/** 统一分发到五大官网实时抓取器 */
export async function fetchLivePlatformBoard(
  platform: TrendPlatform,
  boardSlug: string,
  categoryKey: string,
  metaLookup: BookMetaLookup,
): Promise<FetchedBoardPayload> {
  switch (platform) {
    case 'fanqie':
      return fetchFanqieBoard(boardSlug, categoryKey, metaLookup);
    case 'qidian':
      return fetchQidianBoard(boardSlug, categoryKey);
    case 'qimao':
      return fetchQimaoBoard(boardSlug);
    case 'zongheng':
      return fetchZonghengBoard(boardSlug);
    case 'shuqi':
      return fetchShuqiBoard(boardSlug);
  }
}
