import type Database from 'better-sqlite3';
import type {
  TrendBoardResponseDTO,
  TrendBookItemDTO,
  TrendCategoryOptionDTO,
  TrendHotTagDTO,
  TrendMacroCategoryDTO,
  TrendMoverItemDTO,
  TrendPeriod,
  TrendPlatform,
  TrendPlatformSummaryDTO,
} from '@luobi/shared';
import { generateId } from './crypto.js';
import {
  TREND_PLATFORM_META,
  TREND_PLATFORM_ORDER,
  fetchLivePlatformBoard,
  formatCompactNumber,
  getStaticCategoriesForBoard,
  sanitizeExternalHttpUrl,
  type BookMetaLookup,
  type CachedBookMeta,
  type FetchedBoardPayload,
} from './trends-fetchers.js';

/** 热门爆款元素词词典（用于从标签、书名与简介中提炼高频市场风向） */
const HOT_ELEMENT_KEYWORDS: readonly string[] = [
  '系统',
  '重生',
  '穿越',
  '甜宠',
  '团宠',
  '双洁',
  '空间',
  '悬疑',
  '豪门',
  '末世',
  '无CP',
  '快穿',
  '年代',
  '民国',
  '女配',
  '总裁',
  '种田',
  '穿书',
  '炮灰',
  '宅斗',
  '宫斗',
  '高武',
  '修仙',
  '仙侠',
  '玄幻',
  '无限流',
  '规则怪谈',
  '求生',
  '权谋',
  '马甲',
  '追妻',
  '读心',
  '吃瓜',
  '直播',
  '异能',
  '神医',
  '灵异',
  '打脸',
  '反派',
  '诸天',
  '群像',
  '养成',
  '搞笑',
  '大国科技',
];

const DEFAULT_CACHE_TTL_MS = 30 * 60 * 1000; // 30 分钟内直接命中热缓存秒返
const DEFAULT_SYNC_INTERVAL_MS = 60 * 60 * 1000; // 每小时后台自动同步一次最新实时数据
const BOOK_META_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 书目静态元信息（书名/作者/简介）7 天缓存
const MAX_BOARD_VIEW_CACHE_ENTRIES = 128;

interface BoardViewCacheEntry {
  response: TrendBoardResponseDTO;
  snapshotFetchedAtMs: number;
  refreshBoardSlug: string;
}

interface SummaryCacheEntry {
  key: string;
  expiresAtMs: number;
  value: TrendPlatformSummaryDTO[];
}

interface SnapshotRow {
  platform: string;
  board_slug: string;
  category_key: string;
  snapshot_date: string;
  source_label: string;
  books_json: string;
  book_count: number;
  fetched_at: string;
}

interface PlatformSyncState {
  status: 'ready' | 'syncing' | 'stale' | 'idle' | 'error';
  lastError: string | null;
}

export type LiveBoardFetcher = (
  platform: TrendPlatform,
  boardSlug: string,
  categoryKey: string,
  metaLookup: BookMetaLookup,
) => Promise<FetchedBoardPayload>;

export interface TrendsServiceOptions {
  fetcher?: LiveBoardFetcher;
  cacheTtlMs?: number;
  syncIntervalMs?: number;
}

/** 按北京时间（UTC+8）返回 YYYY-MM-DD 快照日期，避免跨零点漂移 */
export function getChinaDateString(date = new Date()): string {
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

function safeParseBooks(json: string): TrendBookItemDTO[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as TrendBookItemDTO[]) : [];
  } catch {
    return [];
  }
}

export function extractHotTags(books: TrendBookItemDTO[]): TrendHotTagDTO[] {
  const counts = new Map<string, number>();
  for (const book of books) {
    const seenInBook = new Set<string>();
    const haystack = `${book.title} ${book.tags.join(' ')} ${book.intro.slice(0, 260)}`;
    for (const kw of HOT_ELEMENT_KEYWORDS) {
      if (haystack.includes(kw)) {
        seenInBook.add(kw);
      }
    }
    for (const rawTag of book.tags) {
      const clean = rawTag.trim();
      if (clean.length >= 2 && clean.length <= 6 && !/连载|完结|签约|男频|女频/.test(clean)) {
        seenInBook.add(clean);
      }
    }
    for (const tag of seenInBook) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([, count]) => count >= 2 || books.length < 12)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .slice(0, 20)
    .map(([tag, count]) => ({ tag, count }));
}

export function buildMacroCategories(
  books: TrendBookItemDTO[],
  platform?: TrendPlatform,
  extraHeatByMacro?: Map<string, number>,
): TrendMacroCategoryDTO[] {
  const isScorePlatform = platform === 'qidian' || platform === 'shuqi';
  const bucket = new Map<
    string,
    { bookCount: number; heatValue: number; subCounts: Map<string, number> }
  >();
  for (const book of books) {
    const macro = book.category.trim() || '其他';
    const sub = book.subCategory.trim() || macro;
    const entry = bucket.get(macro) ?? {
      bookCount: 0,
      heatValue: 0,
      subCounts: new Map<string, number>(),
    };
    entry.bookCount += 1;
    if (!extraHeatByMacro) {
      entry.heatValue += book.metricValue > 0 ? book.metricValue : Math.max(1, 31 - book.rank);
    }
    entry.subCounts.set(sub, (entry.subCounts.get(sub) ?? 0) + 1);
    bucket.set(macro, entry);
  }

  return [...bucket.entries()]
    .map(([name, info]) => {
      const heatValue = extraHeatByMacro?.get(name) ?? info.heatValue;
      let leadSubCategory = name;
      let maxSub = -1;
      for (const [sub, cnt] of info.subCounts.entries()) {
        if (cnt > maxSub) {
          maxSub = cnt;
          leadSubCategory = sub;
        }
      }
      const heatDisplay = isScorePlatform
        ? `热度分 ${formatCompactNumber(heatValue) || Math.round(heatValue)}`
        : heatValue >= 1000
          ? formatCompactNumber(heatValue)
          : heatValue > 0
            ? `${Math.round(heatValue)}`
            : `${info.bookCount}本在榜`;
      return {
        name,
        bookCount: info.bookCount,
        heatValue,
        heatDisplay,
        leadSubCategory,
      };
    })
    .sort((a, b) => b.heatValue - a.heatValue || b.bookCount - a.bookCount)
    .slice(0, 9);
}

export function buildMarketSummary(params: {
  platformName: string;
  boardName: string;
  snapshotDate: string;
  compareDate: string | null;
  period: TrendPeriod;
  totalBooks: number;
  hotQualifiedCount: number;
  newBookCount: number;
  macroCategories: TrendMacroCategoryDTO[];
  hotTags: TrendHotTagDTO[];
}): string {
  const periodLabel =
    params.period === 'today' ? '今日实时' : `近 ${params.period} 日追踪`;
  const topCats = params.macroCategories
    .slice(0, 3)
    .map((c) => c.name)
    .join('、');
  const topTags = params.hotTags
    .slice(0, 6)
    .map((t) => t.tag)
    .join('、');

  const parts: string[] = [
    `${params.platformName}「${params.boardName}」${periodLabel}（${params.snapshotDate}）共收录 ${params.totalBooks} 本实时在榜作品`,
  ];
  if (params.hotQualifiedCount > 0) {
    parts[0] += `，其中高热达标 ${params.hotQualifiedCount} 本`;
  }
  parts[0] += '。';

  if (topCats && topTags) {
    parts.push(`${topCats} 赛道热度领先；高频爆款元素集中在 ${topTags}。`);
  } else if (topCats) {
    parts.push(`${topCats} 赛道热度领先。`);
  } else if (topTags) {
    parts.push(`高频爆款元素集中在 ${topTags}。`);
  }
  if (params.compareDate) {
    parts.push(
      `较 ${params.compareDate} 自动追踪升降变化，本期新上榜 ${params.newBookCount} 本。`,
    );
  } else {
    parts.push('已开始按日归档快照，次日起自动呈现跨日升降幅度与持续霸榜天数。');
  }
  return parts.join('');
}

export class TrendsService {
  private readonly fetcher: LiveBoardFetcher;
  private readonly cacheTtlMs: number;
  private readonly syncIntervalMs: number;
  private readonly memoryCache = new Map<string, { fetchedAtMs: number; row: SnapshotRow }>();
  private readonly boardViewCache = new Map<string, BoardViewCacheEntry>();
  private summaryCache: SummaryCacheEntry | null = null;
  private lastObservedDataVersion: number | null = null;
  private localWriteEpoch = 0;
  private readonly inflight = new Map<string, Promise<SnapshotRow>>();
  private readonly platformStates = new Map<TrendPlatform, PlatformSyncState>();
  private readonly metaLookup: BookMetaLookup;
  private warmupTimer?: ReturnType<typeof setTimeout>;
  private periodicTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly sqlite: Database.Database,
    options: TrendsServiceOptions = {},
  ) {
    this.fetcher = options.fetcher ?? fetchLivePlatformBoard;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.syncIntervalMs = options.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS;

    for (const p of TREND_PLATFORM_ORDER) {
      this.platformStates.set(p, { status: 'idle', lastError: null });
    }

    this.metaLookup = {
      get: (platform, bookId) => {
        const row = this.sqlite
          .prepare<
            [string, string],
            {
              title: string;
              author: string;
              category: string;
              tags_json: string;
              intro: string;
              word_count: number;
              word_display: string;
              status_text: string;
              cover: string;
              updated_at: string;
            }
          >(
            `SELECT title, author, category, tags_json, intro, word_count, word_display, status_text, cover, updated_at
             FROM trend_book_meta
             WHERE platform = ? AND book_id = ?`,
          )
          .get(platform, bookId);
        if (!row) return null;
        const updatedMs = Date.parse(row.updated_at);
        if (Number.isFinite(updatedMs) && Date.now() - updatedMs > BOOK_META_TTL_MS) {
          return null;
        }
        let tags: string[] = [];
        try {
          const parsed: unknown = JSON.parse(row.tags_json);
          if (Array.isArray(parsed)) {
            tags = parsed.filter((t): t is string => typeof t === 'string' && Boolean(t.trim()));
          }
        } catch {
          tags = [];
        }
        return {
          title: row.title,
          author: row.author,
          category: row.category,
          tags,
          intro: row.intro,
          wordCount: row.word_count,
          wordDisplay: row.word_display,
          statusText: row.status_text,
          cover: row.cover,
        };
      },
      set: (platform, bookId, meta) => {
        this.sqlite
          .prepare(
            `INSERT INTO trend_book_meta(
              platform, book_id, title, author, category, tags_json, intro,
              word_count, word_display, status_text, cover, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(platform, book_id) DO UPDATE SET
              title = excluded.title,
              author = excluded.author,
              category = excluded.category,
              tags_json = excluded.tags_json,
              intro = excluded.intro,
              word_count = excluded.word_count,
              word_display = excluded.word_display,
              status_text = excluded.status_text,
              cover = excluded.cover,
              updated_at = excluded.updated_at`,
          )
          .run(
            platform,
            bookId,
            meta.title,
            meta.author,
            meta.category,
            JSON.stringify(meta.tags),
            meta.intro,
            meta.wordCount,
            meta.wordDisplay,
            meta.statusText,
            meta.cover,
            new Date().toISOString(),
          );
      },
    };
  }

  /** 启动后台非阻塞预热与定时实时同步 */
  start(): void {
    if (this.warmupTimer || this.periodicTimer) return;
    // 延迟 2 秒异步预热五大平台默认榜，绝不拖慢服务冷启动
    this.warmupTimer = setTimeout(() => {
      void this.syncAllDefaultBoards(false).catch(() => {});
    }, 2000);
    this.warmupTimer.unref();

    this.periodicTimer = setInterval(() => {
      void this.syncAllDefaultBoards(true).catch(() => {});
    }, Math.max(60_000, this.syncIntervalMs));
    this.periodicTimer.unref();
  }

  stop(): void {
    if (this.warmupTimer) {
      clearTimeout(this.warmupTimer);
      this.warmupTimer = undefined;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = undefined;
    }
  }

  private cacheKey(platform: TrendPlatform, boardSlug: string, categoryKey: string): string {
    return `${platform}::${boardSlug}::${categoryKey}`;
  }

  /**
   * 追踪当前 SQLite 连接的 PRAGMA data_version：
   * 一旦检测到另一槽位/连接写入数据库导致 data_version 变化，同步失效底层快照 memoryCache 与上层结果缓存，
   * 确保日榜与月榜（含七猫月榜）均强制重读 SQLite 最新数据后再组装缓存。
   */
  private syncCrossSlotDataVersion(): number {
    const dv = Number(this.sqlite.pragma('data_version', { simple: true }) ?? 0);
    if (this.lastObservedDataVersion !== null && dv !== this.lastObservedDataVersion) {
      this.memoryCache.clear();
      this.boardViewCache.clear();
      this.summaryCache = null;
    }
    this.lastObservedDataVersion = dv;
    return dv;
  }

  private setPlatformState(platform: TrendPlatform, state: PlatformSyncState): void {
    this.platformStates.set(platform, state);
    this.summaryCache = null;
  }

  private putBoardViewCache(key: string, entry: BoardViewCacheEntry): void {
    if (this.boardViewCache.has(key)) {
      this.boardViewCache.delete(key);
    } else if (this.boardViewCache.size >= MAX_BOARD_VIEW_CACHE_ENTRIES) {
      const oldestKey = this.boardViewCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.boardViewCache.delete(oldestKey);
      }
    }
    this.boardViewCache.set(key, entry);
  }

  private normalizeBoardAndCategory(
    platform: TrendPlatform,
    requestedBoard?: string,
    requestedCategory?: string,
  ): { boardSlug: string; categoryKey: string } {
    const meta = TREND_PLATFORM_META[platform];
    const validBoard = meta.boards.find((b) => b.slug === requestedBoard);
    const boardSlug = validBoard ? validBoard.slug : meta.defaultBoardSlug;
    const defaultCat = platform === 'qidian' ? '-1' : 'all';
    const validCats = getStaticCategoriesForBoard(platform, boardSlug);
    const categoryKey =
      requestedCategory && validCats.some((c) => c.key === requestedCategory)
        ? requestedCategory
        : defaultCat;
    return { boardSlug, categoryKey };
  }

  private readLatestSnapshotFromDb(
    platform: TrendPlatform,
    boardSlug: string,
    categoryKey: string,
  ): SnapshotRow | null {
    return (
      this.sqlite
        .prepare<[string, string, string], SnapshotRow>(
          `SELECT platform, board_slug, category_key, snapshot_date, source_label, books_json, book_count, fetched_at
           FROM trend_snapshots
           WHERE platform = ? AND board_slug = ? AND category_key = ?
           ORDER BY snapshot_date DESC, fetched_at DESC
           LIMIT 1`,
        )
        .get(platform, boardSlug, categoryKey) ?? null
    );
  }

  private readHistorySnapshots(
    platform: TrendPlatform,
    boardSlug: string,
    categoryKey: string,
    limit: number,
  ): SnapshotRow[] {
    return this.sqlite
      .prepare<[string, string, string, number], SnapshotRow>(
        `SELECT platform, board_slug, category_key, snapshot_date, source_label, books_json, book_count, fetched_at
         FROM trend_snapshots
         WHERE platform = ? AND board_slug = ? AND category_key = ?
         ORDER BY snapshot_date DESC
         LIMIT ?`,
      )
      .all(platform, boardSlug, categoryKey, limit);
  }

  private persistSnapshot(payload: FetchedBoardPayload): SnapshotRow {
    const snapshotDate = getChinaDateString();
    const fetchedAt = new Date().toISOString();
    const booksJson = JSON.stringify(payload.books);
    const bookCount = payload.books.length;

    this.sqlite
      .prepare(
        `INSERT INTO trend_snapshots(
          id, platform, board_slug, category_key, snapshot_date, source_label, books_json, book_count, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(platform, board_slug, category_key, snapshot_date) DO UPDATE SET
          source_label = excluded.source_label,
          books_json = excluded.books_json,
          book_count = excluded.book_count,
          fetched_at = excluded.fetched_at`,
      )
      .run(
        generateId(),
        payload.platform,
        payload.boardSlug,
        payload.categoryKey,
        snapshotDate,
        payload.sourceLabel,
        booksJson,
        bookCount,
        fetchedAt,
      );

    const row: SnapshotRow = {
      platform: payload.platform,
      board_slug: payload.boardSlug,
      category_key: payload.categoryKey,
      snapshot_date: snapshotDate,
      source_label: payload.sourceLabel,
      books_json: booksJson,
      book_count: bookCount,
      fetched_at: fetchedAt,
    };
    this.memoryCache.set(this.cacheKey(payload.platform, payload.boardSlug, payload.categoryKey), {
      fetchedAtMs: Date.now(),
      row,
    });
    // 本进程写入后即时失效上层结果缓存与总览缓存，避免返回旧聚合视图
    this.localWriteEpoch += 1;
    this.boardViewCache.clear();
    this.summaryCache = null;
    return row;
  }

  /** 带并发去重锁的实时拉取并落盘 */
  private async refreshBoardNow(
    platform: TrendPlatform,
    boardSlug: string,
    categoryKey: string,
  ): Promise<SnapshotRow> {
    const key = this.cacheKey(platform, boardSlug, categoryKey);
    const existingPromise = this.inflight.get(key);
    if (existingPromise) return existingPromise;

    this.setPlatformState(platform, { status: 'syncing', lastError: null });

    let job!: Promise<SnapshotRow>;
    job = (async () => {
      try {
        const payload = await this.fetcher(platform, boardSlug, categoryKey, this.metaLookup);
        const saved = this.persistSnapshot(payload);
        this.setPlatformState(platform, { status: 'ready', lastError: null });
        return saved;
      } catch (err) {
        const message = err instanceof Error ? err.message : '拉取上游榜单失败';
        this.setPlatformState(platform, { status: 'error', lastError: message });
        throw err;
      } finally {
        if (this.inflight.get(key) === job) {
          this.inflight.delete(key);
        }
      }
    })();

    this.inflight.set(key, job);
    return job;
  }

  /** 后台同步全部 5 大平台的默认主打榜 + 番茄全部 4 榜（并发执行，单平台异常不拖垮其余平台） */
  async syncAllDefaultBoards(force = false): Promise<TrendPlatformSummaryDTO[]> {
    this.syncCrossSlotDataVersion();
    const syncBoardIfNeeded = async (
      platform: TrendPlatform,
      requestedBoard?: string,
    ): Promise<void> => {
      const { boardSlug, categoryKey } = this.normalizeBoardAndCategory(platform, requestedBoard);
      const key = this.cacheKey(platform, boardSlug, categoryKey);
      const cached = this.memoryCache.get(key);
      if (!force && cached && Date.now() - cached.fetchedAtMs < this.cacheTtlMs) {
        return;
      }
      const dbRow = !force ? this.readLatestSnapshotFromDb(platform, boardSlug, categoryKey) : null;
      if (!force && dbRow && Date.now() - Date.parse(dbRow.fetched_at) < this.cacheTtlMs) {
        this.memoryCache.set(key, { fetchedAtMs: Date.parse(dbRow.fetched_at), row: dbRow });
        this.setPlatformState(platform, { status: 'ready', lastError: null });
        return;
      }
      await this.refreshBoardNow(platform, boardSlug, categoryKey);
    };

    await Promise.allSettled(
      TREND_PLATFORM_ORDER.map(async (platform) => {
        await syncBoardIfNeeded(platform);
        // 番茄额外顺手预热并按日归档其余 3 个主打榜，切换零等待且次日即可跨日对比
        if (platform === 'fanqie') {
          for (const extraSlug of ['male-new', 'female-read', 'male-read']) {
            await syncBoardIfNeeded('fanqie', extraSlug).catch(() => {});
          }
        }
      }),
    );
    return this.getPlatformsSummary();
  }

  /** 获取五大平台总览状态（结果级内存缓存 + 单一读快照 + PRAGMA data_version 一致性校验） */
  getPlatformsSummary(): TrendPlatformSummaryDTO[] {
    const preDv = this.syncCrossSlotDataVersion();
    const nowMs = Date.now();
    const chinaDate = getChinaDateString(new Date(nowMs));
    const preKey = `${chinaDate}::dv=${preDv}::w=${this.localWriteEpoch}`;

    if (
      this.summaryCache &&
      this.summaryCache.key === preKey &&
      nowMs < this.summaryCache.expiresAtMs
    ) {
      return this.summaryCache.value;
    }

    // 在单一 SQLite 读事务内原子获取各平台历史与对应 data_version，避免读取中途跨槽提交污染新代次缓存
    const snapshotRead = this.sqlite.transaction(() => {
      const readDv = Number(this.sqlite.pragma('data_version', { simple: true }) ?? 0);
      const readEpoch = this.localWriteEpoch;
      const readDate = getChinaDateString();
      const histories = TREND_PLATFORM_ORDER.map((platform) => {
        const { boardSlug, categoryKey } = this.normalizeBoardAndCategory(platform);
        return {
          platform,
          history: this.readHistorySnapshots(platform, boardSlug, categoryKey, 2),
        };
      });
      return { readDv, readEpoch, readDate, histories };
    })();

    let nextStaleAtMs = Number.POSITIVE_INFINITY;
    const value = snapshotRead.histories.map(({ platform, history }) => {
      const meta = TREND_PLATFORM_META[platform];
      const state = this.platformStates.get(platform) ?? { status: 'idle', lastError: null };
      const latest = history[0] ?? null;
      const previous = history[1] ?? null;

      let cachedBookCount = 0;
      let hotQualifiedCount = 0;
      let newBookCount = 0;
      let risingCount = 0;
      let syncStatus = state.status;

      if (latest) {
        const books = safeParseBooks(latest.books_json);
        const prevMap = new Map<string, number>();
        if (previous) {
          for (const pb of safeParseBooks(previous.books_json)) {
            prevMap.set(pb.bookId, pb.rank);
          }
        }
        cachedBookCount = books.length;
        for (const b of books) {
          if (b.isHotQualified) hotQualifiedCount += 1;
          const prevRank = prevMap.get(b.bookId);
          const isNew = previous ? prevRank === undefined : b.isNew;
          const delta =
            previous && prevRank !== undefined ? prevRank - b.rank : b.rankChange;
          if (isNew) newBookCount += 1;
          if (delta !== null && delta > 0) risingCount += 1;
        }
        if (syncStatus === 'idle') {
          const fetchedMs = Date.parse(latest.fetched_at);
          const age = nowMs - fetchedMs;
          if (age > this.cacheTtlMs) {
            syncStatus = 'stale';
          } else {
            syncStatus = 'ready';
            if (Number.isFinite(fetchedMs)) {
              nextStaleAtMs = Math.min(nextStaleAtMs, fetchedMs + this.cacheTtlMs);
            }
          }
        }
      }

      return {
        platform,
        name: meta.name,
        tagline: meta.tagline,
        boards: meta.boards,
        defaultBoardSlug: meta.defaultBoardSlug,
        cachedBookCount,
        hotQualifiedCount,
        newBookCount,
        risingCount,
        lastSyncedAt: latest?.fetched_at ?? null,
        syncStatus,
        lastError: state.lastError,
      };
    });

    // 仅当发布缓存前 data_version、本地写代次与日期仍与读快照完全一致时才发布缓存
    const currentDv = this.syncCrossSlotDataVersion();
    const currentDate = getChinaDateString();
    if (
      currentDv === snapshotRead.readDv &&
      this.localWriteEpoch === snapshotRead.readEpoch &&
      currentDate === snapshotRead.readDate
    ) {
      this.summaryCache = {
        key: `${snapshotRead.readDate}::dv=${snapshotRead.readDv}::w=${snapshotRead.readEpoch}`,
        expiresAtMs: nextStaleAtMs,
        value,
      };
    }
    return value;
  }

  /**
   * 获取指定平台/榜单/分类的完整风向标视图：
   * - 命中上层结果缓存且 PRAGMA data_version / 中国时区日期一致：微秒级秒返；
   * - 跨槽写入导致 data_version 变化时同步失效底层快照缓存与结果缓存，强制重读最新日榜与月榜；
   * - 命中旧快照但已过期且非强刷：先秒返旧快照，同时后台异步刷新（SWR），绝不阻塞点击！
   * - 首次访问或用户点击强刷（force=true）：绕过两层缓存实时直拉官网最新榜单并持久化。
   */
  async getBoardView(params: {
    platform: TrendPlatform;
    boardSlug?: string;
    categoryKey?: string;
    period?: TrendPeriod;
    force?: boolean;
  }): Promise<TrendBoardResponseDTO> {
    const { boardSlug, categoryKey } = this.normalizeBoardAndCategory(
      params.platform,
      params.boardSlug,
      params.categoryKey,
    );
    const period: TrendPeriod = params.period ?? 'today';
    const key = this.cacheKey(params.platform, boardSlug, categoryKey);
    const nowMs = Date.now();
    const chinaDate = getChinaDateString(new Date(nowMs));
    const initialDv = this.syncCrossSlotDataVersion();
    const viewCacheKey = `${params.platform}::${boardSlug}::${categoryKey}::${period}::${chinaDate}::dv=${initialDv}::w=${this.localWriteEpoch}`;

    if (!params.force) {
      const cachedView = this.boardViewCache.get(viewCacheKey);
      if (cachedView) {
        // LRU 刷新访问顺序
        this.boardViewCache.delete(viewCacheKey);
        this.boardViewCache.set(viewCacheKey, cachedView);
        if (nowMs - cachedView.snapshotFetchedAtMs > this.cacheTtlMs) {
          void this.refreshBoardNow(params.platform, cachedView.refreshBoardSlug, categoryKey).catch(
            () => {},
          );
        }
        return { ...cachedView.response, fromCache: true };
      }
    }

    let latestRow: SnapshotRow | null = null;
    let fromCache = false;
    let staleFallback = false;
    let notice: string | undefined;

    if (!params.force) {
      const mem = this.memoryCache.get(key);
      if (mem) {
        latestRow = mem.row;
        fromCache = true;
        if (nowMs - mem.fetchedAtMs > this.cacheTtlMs) {
          // SWR：先秒返内存快照，后台静默更新
          void this.refreshBoardNow(params.platform, boardSlug, categoryKey).catch(() => {});
        }
      } else {
        const dbRow = this.readLatestSnapshotFromDb(params.platform, boardSlug, categoryKey);
        if (dbRow) {
          const fetchedMs = Date.parse(dbRow.fetched_at) || 0;
          this.memoryCache.set(key, { fetchedAtMs: fetchedMs, row: dbRow });
          latestRow = dbRow;
          fromCache = true;
          if (nowMs - fetchedMs > this.cacheTtlMs) {
            void this.refreshBoardNow(params.platform, boardSlug, categoryKey).catch(() => {});
          }
        }
      }
    }

    if (!latestRow || params.force) {
      try {
        latestRow = await this.refreshBoardNow(params.platform, boardSlug, categoryKey);
        fromCache = false;
      } catch (err) {
        const fallback =
          latestRow ?? this.readLatestSnapshotFromDb(params.platform, boardSlug, categoryKey);
        if (!fallback) {
          throw new Error(
            `实时拉取「${TREND_PLATFORM_META[params.platform].name}」榜单暂时失败，请稍后重试（${err instanceof Error ? err.message : '网络异常'}）`,
          );
        }
        latestRow = fallback;
        fromCache = true;
        staleFallback = true;
        notice = '官网实时刷新暂时超时，已为你展示最近一次成功同步的真实榜单快照。';
      }
    }

    const periodDays = period === 'today' ? 2 : Number.parseInt(period, 10);
    const isQimao30Day =
      params.platform === 'qimao' &&
      period === '30' &&
      boardSlug.endsWith('-day') &&
      !boardSlug.includes('collect');
    const qimaoMonthlySlug = isQimao30Day ? boardSlug.replace(/-day$/, '-month') : null;

    // 七猫日榜切到「近 30 日」且本地日榜尚不足 2 天时，先按需异步补抓七猫官方月榜（独立落盘，不污染日榜）；
    // 最终究竟采用日榜还是月榜，严禁在此处提前锁定，而必须在下方同一 SQLite 只读事务快照内重新判定！
    if (isQimao30Day && qimaoMonthlySlug) {
      const preDayCount = this.readHistorySnapshots(params.platform, boardSlug, categoryKey, 2).length;
      if (preDayCount < 2) {
        try {
          const monthlyKey = this.cacheKey('qimao', qimaoMonthlySlug, categoryKey);
          const memMonthly = !params.force ? this.memoryCache.get(monthlyKey) : undefined;
          let monthlyRow: SnapshotRow | null = memMonthly?.row ?? null;
          if (!monthlyRow && !params.force) {
            const dbMonthly = this.readLatestSnapshotFromDb('qimao', qimaoMonthlySlug, categoryKey);
            if (dbMonthly && nowMs - Date.parse(dbMonthly.fetched_at) < this.cacheTtlMs) {
              this.memoryCache.set(monthlyKey, {
                fetchedAtMs: Date.parse(dbMonthly.fetched_at),
                row: dbMonthly,
              });
              monthlyRow = dbMonthly;
            }
          }
          if (!monthlyRow) {
            await this.refreshBoardNow('qimao', qimaoMonthlySlug, categoryKey);
          }
        } catch {
          // 官方月榜波动时静默沿用日榜快照
        }
      }
    }

    // 在单一 SQLite 读事务快照内原子判定日榜/月榜分支、读取最终历史快照并锁定对应 data_version 与日期：
    // 即使在等待异步补抓月榜期间另一槽写入了第 2 天日榜，此处也会基于同一新快照重新切回 2 天日榜，绝不把旧月榜写入新代次缓存
    const historySnapshot = this.sqlite.transaction(() => {
      const readDv = Number(this.sqlite.pragma('data_version', { simple: true }) ?? 0);
      const readEpoch = this.localWriteEpoch;
      const readDate = getChinaDateString();
      const limit = Math.max(2, periodDays);
      const dayRows = this.readHistorySnapshots(params.platform, boardSlug, categoryKey, limit);

      if (isQimao30Day && qimaoMonthlySlug && dayRows.length < 2) {
        const monthlyRows = this.readHistorySnapshots('qimao', qimaoMonthlySlug, categoryKey, limit);
        if (monthlyRows.length > 0) {
          return {
            readDv,
            readEpoch,
            readDate,
            effectiveBoardSlug: qimaoMonthlySlug,
            qimaoMonthlyApplied: true,
            rows: monthlyRows,
          };
        }
      }

      return {
        readDv,
        readEpoch,
        readDate,
        effectiveBoardSlug: boardSlug,
        qimaoMonthlyApplied: false,
        rows: dayRows,
      };
    })();

    const history = historySnapshot.rows;
    const effectiveBoardSlugForHistory = historySnapshot.effectiveBoardSlug;
    const qimaoMonthlyApplied = historySnapshot.qimaoMonthlyApplied;

    const currentSnapshot = history[0] ?? latestRow;
    const earliestSnapshot = history.length > 1 ? history[history.length - 1]! : null;
    const compareSnapshot =
      period === 'today'
        ? history[1] ?? null
        : earliestSnapshot;

    const currentBooks = safeParseBooks(currentSnapshot.books_json);
    const prevRankMap = new Map<string, number>();
    if (compareSnapshot) {
      for (const pb of safeParseBooks(compareSnapshot.books_json)) {
        prevRankMap.set(pb.bookId, pb.rank);
      }
    }

    // 计算周期内每日出现次数与跨日累计大类热度
    const appearanceCount = new Map<string, number>();
    const cumulativeHeatByMacro = new Map<string, number>();
    const historicalExtras = new Map<
      string,
      { book: TrendBookItemDTO; peakMetric: number; bestRank: number }
    >();
    const currentBookIdSet = new Set(currentBooks.map((b) => b.bookId));
    const isMultiDayAgg = period !== 'today' && history.length >= 2;

    for (const snap of history) {
      const snapBooks = safeParseBooks(snap.books_json);
      const seenDay = new Set<string>();
      for (const b of snapBooks) {
        if (!seenDay.has(b.bookId)) {
          seenDay.add(b.bookId);
          appearanceCount.set(b.bookId, (appearanceCount.get(b.bookId) ?? 0) + 1);
        }
        if (isMultiDayAgg) {
          const macro = b.category.trim() || '其他';
          const deltaHeat = b.metricValue > 0 ? b.metricValue : Math.max(1, 31 - b.rank);
          cumulativeHeatByMacro.set(macro, (cumulativeHeatByMacro.get(macro) ?? 0) + deltaHeat);
          if (!currentBookIdSet.has(b.bookId)) {
            const existing = historicalExtras.get(b.bookId);
            if (!existing || b.metricValue > existing.peakMetric || b.rank < existing.bestRank) {
              historicalExtras.set(b.bookId, {
                book: b,
                peakMetric: Math.max(existing?.peakMetric ?? 0, b.metricValue),
                bestRank: Math.min(existing?.bestRank ?? 999, b.rank),
              });
            }
          }
        }
      }
    }

    // 单日归档期（history.length < 2）下，若具备巨豹雷达真实首登日期 firstSeenAt，按所选周期（7/14/30日）真实标出新晋黑马
    const hasFirstSeenCoverage =
      !isMultiDayAgg &&
      period !== 'today' &&
      currentBooks.filter((b) => Boolean(b.firstSeenAt)).length >= Math.min(5, Math.ceil(currentBooks.length * 0.3));

    const enrichedCurrentBooks: TrendBookItemDTO[] = currentBooks.map((book) => {
      const prevRank = prevRankMap.get(book.bookId);
      let isNew: boolean;
      if (compareSnapshot) {
        isNew = prevRank === undefined;
      } else if (hasFirstSeenCoverage && book.firstSeenAt) {
        const seenMs = Date.parse(book.firstSeenAt);
        isNew = Number.isFinite(seenMs) && nowMs - seenMs <= periodDays * 86_400_000;
      } else {
        isNew = book.isNew;
      }
      const rankChange =
        compareSnapshot && prevRank !== undefined
          ? prevRank - book.rank
          : book.rankChange;
      return {
        ...book,
        isNew,
        rankChange,
        streakDays: appearanceCount.get(book.bookId) ?? 1,
      };
    });

    // 多日聚合模式（近 7/14/30 日且已累积 >=2 天快照）将周期内曾上榜书目一并纳入，呈现完整周期热度分布
    const enrichedExtraBooks: TrendBookItemDTO[] = isMultiDayAgg
      ? [...historicalExtras.values()]
          .sort(
            (a, b) =>
              (appearanceCount.get(b.book.bookId) ?? 1) - (appearanceCount.get(a.book.bookId) ?? 1) ||
              b.peakMetric - a.peakMetric ||
              a.bestRank - b.bestRank,
          )
          .slice(0, 80)
          .map((item, idx) => ({
            ...item.book,
            rank: enrichedCurrentBooks.length + idx + 1,
            boardName: `近${period}日曾上榜 · ${item.book.boardName}`,
            isNew: compareSnapshot ? !prevRankMap.has(item.book.bookId) : false,
            rankChange: null,
            streakDays: appearanceCount.get(item.book.bookId) ?? 1,
          }))
      : [];

    const enrichedBooks: TrendBookItemDTO[] = [...enrichedCurrentBooks, ...enrichedExtraBooks].map(
      (book) => ({
        ...book,
        url: sanitizeExternalHttpUrl(book.url, ''),
      }),
    );

    const meta = TREND_PLATFORM_META[params.platform];
    const boardMeta = meta.boards.find((b) => b.slug === boardSlug) ?? meta.boards[0]!;
    const macroCategories = buildMacroCategories(
      enrichedBooks,
      params.platform,
      isMultiDayAgg ? cumulativeHeatByMacro : undefined,
    );
    const hotTags = extractHotTags(enrichedBooks);

    // 动态补齐分类选项上的实际书数
    const baseCategories = getStaticCategoriesForBoard(params.platform, boardSlug);
    const subCatCounts = new Map<string, number>();
    for (const b of enrichedBooks) {
      const c = b.subCategory || b.category;
      subCatCounts.set(c, (subCatCounts.get(c) ?? 0) + 1);
    }
    const categories: TrendCategoryOptionDTO[] =
      baseCategories.length > 1
        ? baseCategories.map((c) => ({
            ...c,
            count: c.key === 'all' || c.key === '-1' ? enrichedBooks.length : subCatCounts.get(c.name),
          }))
        : [
            { key: 'all', name: '全部分类', count: enrichedBooks.length },
            ...[...subCatCounts.entries()]
              .sort((a, b) => b[1] - a[1])
              .slice(0, 12)
              .map(([name, count]) => ({ key: name, name, count })),
          ];

    const hotQualifiedCount = enrichedBooks.filter((b) => b.isHotQualified).length;
    const newEntriesBooks = enrichedBooks.filter((b) => b.isNew);
    const risersBooks = enrichedBooks
      .filter((b) => b.rankChange !== null && b.rankChange > 0)
      .sort((a, b) => (b.rankChange ?? 0) - (a.rankChange ?? 0));
    const fallersBooks = enrichedBooks
      .filter((b) => b.rankChange !== null && b.rankChange < 0)
      .sort((a, b) => (a.rankChange ?? 0) - (b.rankChange ?? 0));

    // 生成透明、诚实的周期说明（杜绝点击无反馈或误解）
    let periodNote: string | undefined;
    if (period !== 'today') {
      if (isMultiDayAgg && earliestSnapshot) {
        periodNote = `已聚合近 ${history.length} 天真实快照（${earliestSnapshot.snapshot_date} ～ ${currentSnapshot.snapshot_date}），累计覆盖 ${enrichedBooks.length} 本上榜作品。`;
      } else if (qimaoMonthlyApplied) {
        periodNote = `已直连七猫官网月榜实时数据；本地跨日快照当前为第 1 天（${currentSnapshot.snapshot_date}），次日起自动叠加连续多日走势对比。`;
      } else if (hasFirstSeenCoverage) {
        periodNote = `当前本地跨日快照为第 1 天（${currentSnapshot.snapshot_date}），已按真实首登日期标出「近 ${period} 日」新晋上榜 ${newEntriesBooks.length} 本；次日起自动启用多日快照累计热度聚合。`;
      } else {
        periodNote = `「近 ${period} 日」多日累计对比需要至少 2 天历史快照（当前本地已归档 1 天：${currentSnapshot.snapshot_date}）。系统已开启每小时自动存档，明日起即可查看完整跨日升降与霸榜统计。`;
      }
    }

    const toMover = (b: TrendBookItemDTO): TrendMoverItemDTO => ({
      bookId: b.bookId,
      title: b.title,
      author: b.author,
      category: b.subCategory || b.category,
      rank: b.rank,
      rankChange: b.rankChange,
      metricText: b.metricText || `TOP ${b.rank}`,
      isNew: b.isNew,
      url: b.url,
    });

    const marketSummary = buildMarketSummary({
      platformName: meta.name,
      boardName: boardMeta.name,
      snapshotDate: currentSnapshot.snapshot_date,
      compareDate: compareSnapshot?.snapshot_date ?? null,
      period,
      totalBooks: enrichedBooks.length,
      hotQualifiedCount,
      newBookCount: newEntriesBooks.length,
      macroCategories,
      hotTags,
    });

    const response: TrendBoardResponseDTO = {
      platform: params.platform,
      platformName: meta.name,
      boardSlug,
      boardName: boardMeta.name,
      channel: boardMeta.channel,
      categoryKey,
      period,
      snapshotDate: currentSnapshot.snapshot_date,
      earliestSnapshotDate: earliestSnapshot?.snapshot_date,
      compareDate: compareSnapshot?.snapshot_date ?? null,
      historyDays: history.length,
      fetchedAt: currentSnapshot.fetched_at,
      sourceLabel: currentSnapshot.source_label || meta.sourceLabel,
      fromCache,
      staleFallback,
      notice,
      periodNote,
      totalBooks: enrichedBooks.length,
      hotQualifiedCount,
      newBookCount: newEntriesBooks.length,
      risingCount: risersBooks.length,
      marketSummary,
      boards: meta.boards,
      categories,
      macroCategories,
      hotTags,
      books: enrichedBooks,
      topRisers: risersBooks.slice(0, 8).map(toMover),
      newEntries: newEntriesBooks.slice(0, 8).map(toMover),
      topFallers: fallersBooks.slice(0, 6).map(toMover),
    };

    if (!staleFallback) {
      const currentDv = this.syncCrossSlotDataVersion();
      const currentChinaDate = getChinaDateString();
      // 严格校验：仅当当前 data_version、本地写代次与日期仍与读取快照时完全一致，才允许发布到结果缓存；
      // 若组装期间另一槽发生提交（currentDv !== readDv），必须丢弃本轮缓存发布，绝不把旧快照挂到新代次键下！
      if (
        currentDv === historySnapshot.readDv &&
        this.localWriteEpoch === historySnapshot.readEpoch &&
        currentChinaDate === historySnapshot.readDate
      ) {
        const snapshotViewKey = `${params.platform}::${boardSlug}::${categoryKey}::${period}::${historySnapshot.readDate}::dv=${historySnapshot.readDv}::w=${historySnapshot.readEpoch}`;
        const snapshotFetchedAtMs = Date.parse(currentSnapshot.fetched_at) || nowMs;
        this.putBoardViewCache(snapshotViewKey, {
          response,
          snapshotFetchedAtMs,
          refreshBoardSlug: effectiveBoardSlugForHistory,
        });
      }
    }

    return response;
  }
}
