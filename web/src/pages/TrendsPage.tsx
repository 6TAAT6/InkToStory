import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ModalPortal } from '../components/ModalPortal';
import {
  ArrowDownRight,
  ArrowUpRight,
  Bot,
  CalendarClock,
  Check,
  Copy,
  ExternalLink,
  Flame,
  LayoutGrid,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Table2,
  TrendingDown,
  TrendingUp,
  X,
} from 'lucide-react';
import {
  NOVEL_TAGS,
  type PublicModelDTO,
  type TrendAiAnalysisDTO,
  type TrendAiFocus,
  type TrendAiIdeaDTO,
  type TrendBoardResponseDTO,
  type TrendBookItemDTO,
  type TrendPeriod,
  type TrendPlatform,
  type TrendPlatformSummaryDTO,
  type WorkAudience,
  type WorkType,
} from '@luobi/shared';
import { apiFetch, isAbortError } from '../lib/api';
import { TrendsChartsPanel } from '../components/TrendsChartsPanel';

interface TrendsPageProps {
  onOpenWork: (workId: string, initialTab?: 'info' | 'content') => void;
}

type StatusFilter = 'all' | 'hot' | 'new' | 'rising';
type LengthFilter = 'all' | 'new_book' | 'mid' | 'million' | 'completed';
type SortMode = 'rank' | 'metric' | 'rise' | 'words';
type ViewMode = 'cards' | 'table';

interface BorrowDraft {
  sourceBook?: TrendBookItemDTO;
  title: string;
  workType: WorkType;
  audience: WorkAudience;
  tags: string[];
  synopsis: string;
}

const PERIOD_OPTIONS: Array<{ value: TrendPeriod; label: string }> = [
  { value: 'today', label: '今日实时' },
  { value: '7', label: '近 7 日' },
  { value: '14', label: '近 14 日' },
  { value: '30', label: '近 30 日' },
];

const AI_FOCUS_OPTIONS: Array<{ value: TrendAiFocus; label: string; desc: string }> = [
  { value: 'comprehensive', label: '综合选题', desc: '拆解市场风向、钩子与人设并出 3 个原创选题' },
  { value: 'hooks', label: '开篇钩子', desc: '重点拆解书名命名公式与前五章强情绪钩子' },
  { value: 'blue_ocean', label: '差异化蓝海', desc: '避开榜单内卷套路，寻找高反差蓝海切入点' },
];

const PLATFORM_ACCENT: Record<
  TrendPlatform,
  { badge: string; dot: string; activeRing: string }
> = {
  fanqie: {
    badge: 'bg-orange-500/12 text-orange-600 dark:text-orange-300',
    dot: 'bg-orange-500',
    activeRing: 'border-brand ring-2 ring-brand/15',
  },
  qidian: {
    badge: 'bg-red-500/12 text-red-600 dark:text-red-300',
    dot: 'bg-red-500',
    activeRing: 'border-brand ring-2 ring-brand/15',
  },
  qimao: {
    badge: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
    dot: 'bg-amber-500',
    activeRing: 'border-brand ring-2 ring-brand/15',
  },
  zongheng: {
    badge: 'bg-blue-500/12 text-blue-600 dark:text-blue-300',
    dot: 'bg-blue-500',
    activeRing: 'border-brand ring-2 ring-brand/15',
  },
  shuqi: {
    badge: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
    dot: 'bg-emerald-500',
    activeRing: 'border-brand ring-2 ring-brand/15',
  },
};

function formatSyncTime(iso: string | null | undefined): string {
  if (!iso) return '待同步';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '刚刚';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}/${dd} ${hh}:${mi}`;
}

/** 将外站书籍分类与标签自动映射到落笔成章标准标签池（最多 2 个） */
function matchLuobiTags(book: TrendBookItemDTO): string[] {
  const candidates = [book.subCategory, book.category, ...book.tags].filter(Boolean);
  const picked: string[] = [];
  for (const raw of candidates) {
    const exact = NOVEL_TAGS.find((t) => t === raw);
    const fuzzy =
      exact ?? NOVEL_TAGS.find((t) => t.includes(raw) || raw.includes(t));
    if (fuzzy && !picked.includes(fuzzy)) {
      picked.push(fuzzy);
    }
    if (picked.length >= 2) break;
  }
  return picked;
}

function inferAudience(book: TrendBookItemDTO, channel: 'male' | 'female' | 'all'): WorkAudience {
  if (channel === 'male' || channel === 'female') return channel;
  const text = `${book.category} ${book.subCategory} ${book.tags.join(' ')}`;
  if (/女频|言情|甜宠|宫斗|宅斗|总裁|豪门|快穿|团宠/.test(text)) return 'female';
  if (/男频|玄幻|仙侠|高武|历史|军事|游戏|体育|都市脑洞/.test(text)) return 'male';
  return 'all';
}

function BookCover({ cover, title }: { cover: string; title: string }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    setBroken(false);
  }, [cover]);
  if (!cover || broken) {
    return (
      <div className="w-16 h-[86px] shrink-0 rounded-lg bg-gradient-to-br from-brand-soft via-ai-soft to-subtle border border-line flex items-center justify-center p-1.5 text-center select-none">
        <span className="text-[11px] font-semibold text-brand leading-tight line-clamp-3">
          {title}
        </span>
      </div>
    );
  }
  return (
    <img
      src={cover}
      alt={title}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setBroken(true)}
      className="w-16 h-[86px] shrink-0 rounded-lg object-cover border border-line bg-surface"
    />
  );
}

function getSafeHttpHref(raw: string | undefined | null): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    // 忽略非法 URL
  }
  return null;
}

export function TrendsPage({ onOpenWork }: TrendsPageProps) {
  const [summaries, setSummaries] = useState<TrendPlatformSummaryDTO[]>([]);
  const [platform, setPlatform] = useState<TrendPlatform>('fanqie');
  const [boardSlug, setBoardSlug] = useState<string>('female-new');
  const [categoryKey, setCategoryKey] = useState<string>('all');
  const [period, setPeriod] = useState<TrendPeriod>('today');

  const [boardData, setBoardData] = useState<TrendBoardResponseDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [syncingAll, setSyncingAll] = useState(false);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');

  // 本地零延迟二次筛选状态（全部前端内存瞬时计算）
  const [selectedMacro, setSelectedMacro] = useState<string>('');
  const [selectedSubCatLocal, setSelectedSubCatLocal] = useState<string>('');
  const [selectedTag, setSelectedTag] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [lengthFilter, setLengthFilter] = useState<LengthFilter>('all');
  const [sortMode, setSortMode] = useState<SortMode>('rank');
  const [viewMode, setViewMode] = useState<ViewMode>('cards');
  const [expandedIntroIds, setExpandedIntroIds] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState('');

  // 一键借题建书弹窗
  const [borrowDraft, setBorrowDraft] = useState<BorrowDraft | null>(null);
  const [creatingWork, setCreatingWork] = useState(false);
  const [createWorkErr, setCreateWorkErr] = useState('');

  // AI 扫榜选题弹窗
  const [aiModalOpen, setAiModalOpen] = useState(false);
  const [aiFocus, setAiFocus] = useState<TrendAiFocus>('comprehensive');
  const [models, setModels] = useState<PublicModelDTO[]>([]);
  const [selectedModelId, setSelectedModelId] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState('');
  const [aiResult, setAiResult] = useState<TrendAiAnalysisDTO | null>(null);

  // 前端内存视图缓存（60s TTL）：切换已看过的平台/榜单时 0ms 瞬切，显式刷新绕过 TTL
  const clientCacheRef = useRef<Map<string, { data: TrendBoardResponseDTO; fetchedAtMs: number }>>(
    new Map(),
  );
  const cacheEpochRef = useRef(0);
  const requestSeqRef = useRef(0);
  const boardAbortRef = useRef<AbortController | null>(null);
  const summaryAbortRef = useRef<AbortController | null>(null);
  const prewarmAbortRef = useRef<AbortController | null>(null);
  const prewarmedRef = useRef(false);
  const hasBoardDataRef = useRef(false);
  const bookListScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    hasBoardDataRef.current = Boolean(boardData);
  }, [boardData]);

  // 切换榜单或筛选条件时自动将有界书单滚回顶部，避免停留在上一榜的底部位置
  useEffect(() => {
    if (bookListScrollRef.current) {
      bookListScrollRef.current.scrollTop = 0;
    }
  }, [platform, boardSlug, categoryKey, period, selectedMacro, selectedSubCatLocal, selectedTag, viewMode]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 2800);
    return () => clearTimeout(t);
  }, [toast]);

  const loadSummary = useCallback(async () => {
    summaryAbortRef.current?.abort();
    const controller = new AbortController();
    summaryAbortRef.current = controller;
    try {
      const res = await apiFetch<{ platforms: TrendPlatformSummaryDTO[] }>('/api/trends/summary', {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return [];
      setSummaries(res.platforms);
      return res.platforms;
    } catch {
      return [];
    }
  }, []);

  const loadBoard = useCallback(
    async (opts: {
      platform: TrendPlatform;
      boardSlug: string;
      categoryKey: string;
      period: TrendPeriod;
      force?: boolean;
      silent?: boolean;
    }) => {
      const CLIENT_CACHE_TTL_MS = 60_000;
      const cacheKey = `${opts.platform}::${opts.boardSlug}::${opts.categoryKey}::${opts.period}`;
      const cachedEntry = !opts.force ? clientCacheRef.current.get(cacheKey) : undefined;
      const isFreshCache =
        Boolean(cachedEntry) && Date.now() - cachedEntry!.fetchedAtMs < CLIENT_CACHE_TTL_MS;

      if (cachedEntry && !opts.silent) {
        setBoardData(cachedEntry.data);
        setBoardSlug(cachedEntry.data.boardSlug);
        setCategoryKey(cachedEntry.data.categoryKey);
        setLoading(false);
        setRefreshing(false);
        setError('');
        // 命中 60s 有效客户端缓存时直接返回，不再重复请求服务端
        if (isFreshCache) {
          boardAbortRef.current?.abort();
          requestSeqRef.current += 1;
          return;
        }
      }

      boardAbortRef.current?.abort();
      const controller = new AbortController();
      boardAbortRef.current = controller;

      const seq = ++requestSeqRef.current;
      const epoch = cacheEpochRef.current;
      const alreadyHasContent = hasBoardDataRef.current || Boolean(cachedEntry);
      if (!opts.silent) {
        if (opts.force || !isFreshCache) {
          setRefreshing(alreadyHasContent);
        }
        if (!alreadyHasContent) {
          setLoading(true);
        }
        setError('');
      }

      try {
        const qs = new URLSearchParams({
          platform: opts.platform,
          board: opts.boardSlug,
          category: opts.categoryKey,
          period: opts.period,
          force: opts.force ? 'true' : 'false',
        });
        const res = await apiFetch<{ data: TrendBoardResponseDTO }>(
          `/api/trends/board?${qs.toString()}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        if (epoch === cacheEpochRef.current) {
          clientCacheRef.current.set(cacheKey, { data: res.data, fetchedAtMs: Date.now() });
        }
        if (!opts.silent && requestSeqRef.current === seq) {
          setBoardData(res.data);
          setBoardSlug(res.data.boardSlug);
          setCategoryKey(res.data.categoryKey);
          if (opts.force) {
            showToast(
              res.data.staleFallback
                ? '官网暂时超时，已保留最新可用快照'
                : `已实时更新 ${res.data.platformName}「${res.data.boardName}」（${res.data.totalBooks} 本）`,
            );
            // 仅显式强制刷新本榜时同步刷新一次总览统计，消除日常切榜与进页的重复 summary 请求
            void loadSummary();
          }
        }
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) return;
        if (!opts.silent && requestSeqRef.current === seq) {
          setError(err instanceof Error ? err.message : '加载热榜数据失败，请稍后重试');
        }
      } finally {
        if (!opts.silent && requestSeqRef.current === seq) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [loadSummary, showToast],
  );

  // 首屏仅触发 2 个关键请求（总览 + 番茄默认榜），其余 4 家默认榜在浏览器空闲时静默预热（按代次写缓存，不触发额外 summary）
  useEffect(() => {
    let cancelled = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let idleHandle: number | null = null;

    void loadSummary();
    void loadBoard({
      platform: 'fanqie',
      boardSlug: 'female-new',
      categoryKey: 'all',
      period: 'today',
    }).then(() => {
      if (cancelled || prewarmedRef.current) return;
      prewarmedRef.current = true;
      const runPrewarm = () => {
        if (cancelled) return;
        const prewarmController = new AbortController();
        prewarmAbortRef.current = prewarmController;
        const epoch = cacheEpochRef.current;
        const others: Array<{ p: TrendPlatform; b: string; c: string }> = [
          { p: 'qidian', b: 'hotsales', c: '-1' },
          { p: 'qimao', b: 'girl-new-day', c: 'all' },
          { p: 'zongheng', b: 'new-book', c: 'all' },
          { p: 'shuqi', b: 'boy-all', c: 'all' },
        ];
        for (const item of others) {
          const cacheKey = `${item.p}::${item.b}::${item.c}::today`;
          const existing = clientCacheRef.current.get(cacheKey);
          if (existing && Date.now() - existing.fetchedAtMs < 60_000) continue;
          const qs = new URLSearchParams({
            platform: item.p,
            board: item.b,
            category: item.c,
            period: 'today',
            force: 'false',
          });
          void apiFetch<{ data: TrendBoardResponseDTO }>(`/api/trends/board?${qs.toString()}`, {
            signal: prewarmController.signal,
          })
            .then((res) => {
              if (!cancelled && !prewarmController.signal.aborted && epoch === cacheEpochRef.current) {
                clientCacheRef.current.set(cacheKey, {
                  data: res.data,
                  fetchedAtMs: Date.now(),
                });
              }
            })
            .catch(() => {});
        }
      };

      const win = window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      };
      if (typeof win.requestIdleCallback === 'function') {
        idleHandle = win.requestIdleCallback(runPrewarm, { timeout: 1500 });
      } else {
        idleTimer = setTimeout(runPrewarm, 800);
      }
    });

    return () => {
      cancelled = true;
      boardAbortRef.current?.abort();
      summaryAbortRef.current?.abort();
      prewarmAbortRef.current?.abort();
      if (idleTimer !== null) clearTimeout(idleTimer);
      const win = window as Window & { cancelIdleCallback?: (id: number) => void };
      if (idleHandle !== null && typeof win.cancelIdleCallback === 'function') {
        win.cancelIdleCallback(idleHandle);
      }
    };
  }, [loadBoard, loadSummary]);

  function resetLocalFilters() {
    setSelectedMacro('');
    setSelectedSubCatLocal('');
    setSelectedTag('');
    setSearchQuery('');
    setStatusFilter('all');
    setLengthFilter('all');
  }

  function handleSelectPlatform(nextPlatform: TrendPlatform) {
    if (nextPlatform === platform && !error) return;
    const summary = summaries.find((s) => s.platform === nextPlatform);
    const defaultBoard = summary?.defaultBoardSlug || (
      nextPlatform === 'fanqie'
        ? 'female-new'
        : nextPlatform === 'qidian'
          ? 'hotsales'
          : nextPlatform === 'qimao'
            ? 'girl-new-day'
            : nextPlatform === 'zongheng'
              ? 'new-book'
              : 'boy-all'
    );
    const defaultCat = nextPlatform === 'qidian' ? '-1' : 'all';
    setPlatform(nextPlatform);
    setBoardSlug(defaultBoard);
    setCategoryKey(defaultCat);
    setAiResult(null);
    setAiError('');
    resetLocalFilters();
    void loadBoard({
      platform: nextPlatform,
      boardSlug: defaultBoard,
      categoryKey: defaultCat,
      period,
    });
  }

  function handleSelectBoard(nextBoard: string) {
    if (nextBoard === boardSlug && !error) return;
    const defaultCat = platform === 'qidian' ? '-1' : 'all';
    setBoardSlug(nextBoard);
    setCategoryKey(defaultCat);
    setAiResult(null);
    setAiError('');
    resetLocalFilters();
    void loadBoard({
      platform,
      boardSlug: nextBoard,
      categoryKey: defaultCat,
      period,
    });
  }

  function handleSelectCategory(catKey: string, catName: string) {
    // 起点与番茄支持直抓独立细分官方榜；七猫/纵横/书旗在本地书单瞬时过滤
    if (platform === 'qidian' || platform === 'fanqie') {
      if (catKey === categoryKey && !error) return;
      setCategoryKey(catKey);
      setSelectedMacro('');
      setSelectedSubCatLocal('');
      setAiResult(null);
      setAiError('');
      void loadBoard({
        platform,
        boardSlug,
        categoryKey: catKey,
        period,
      });
    } else {
      setSelectedSubCatLocal((prev) => (catKey === 'all' || prev === catName ? '' : catName));
      setSelectedMacro('');
    }
  }

  function handleSelectPeriod(nextPeriod: TrendPeriod) {
    if (nextPeriod === period && !error) return;
    setPeriod(nextPeriod);
    void loadBoard({
      platform,
      boardSlug,
      categoryKey,
      period: nextPeriod,
    });
  }

  async function handleSyncAllPlatforms() {
    if (syncingAll) return;
    setSyncingAll(true);
    try {
      const res = await apiFetch<{ platforms: TrendPlatformSummaryDTO[] }>('/api/trends/refresh', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setSummaries(res.platforms);
      cacheEpochRef.current += 1;
      clientCacheRef.current.clear();
      const summary = res.platforms.find((s) => s.platform === platform);
      const isDefaultSynced =
        (platform === 'fanqie' || boardSlug === summary?.defaultBoardSlug) &&
        (categoryKey === 'all' || categoryKey === '-1');
      await loadBoard({
        platform,
        boardSlug,
        categoryKey,
        period,
        force: !isDefaultSynced,
      });
      showToast('五大平台实时榜单已全部同步更新');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '全平台同步失败');
    } finally {
      setSyncingAll(false);
    }
  }

  async function handleCopyIntro(book: TrendBookItemDTO) {
    const body = book.intro
      ? book.intro
      : [
          book.tags.length > 0 ? `核心元素：${book.tags.join(' / ')}` : '',
          `原站链接：${book.url}`,
        ]
          .filter(Boolean)
          .join('\n');
    const content = `《${book.title}》（${book.author} · ${book.subCategory || book.category}）\n${body}`;
    try {
      await navigator.clipboard.writeText(content);
      setCopiedId(book.bookId);
      showToast(`已复制《${book.title}》简介`);
      setTimeout(() => setCopiedId(''), 1600);
    } catch {
      showToast('复制失败，请手动选中复制');
    }
  }

  function openBorrowModal(book: TrendBookItemDTO) {
    const audience = inferAudience(book, boardData?.channel ?? 'all');
    const tags = matchLuobiTags(book);
    const workType: WorkType =
      book.wordCount > 0 && book.wordCount < 80_000 ? 'short' : 'long';
    const elementHint = book.tags.slice(0, 4).join('、') || book.subCategory || book.category;
    setCreateWorkErr('');
    setBorrowDraft({
      sourceBook: book,
      title: `新书灵感 · ${book.subCategory || book.category}`,
      workType,
      audience,
      tags,
      synopsis: `参考${boardData?.platformName || ''}热榜「${book.subCategory || book.category}」赛道风向（核心元素：${elementHint}），围绕强情绪钩子与差异化人设展开全新原创故事。`,
    });
  }

  function openIdeaCreateModal(idea: TrendAiIdeaDTO) {
    setCreateWorkErr('');
    setBorrowDraft({
      title: idea.title,
      workType: idea.workType,
      audience: idea.audience,
      tags: idea.tags.slice(0, 2),
      synopsis: `${idea.synopsis}\n\n【读者承诺】${idea.readerPromise}\n【主角设定】${idea.protagonist}\n【差异化切入】${idea.differentiation}`.slice(
        0,
        1800,
      ),
    });
  }

  async function handleConfirmCreateWork(e: React.FormEvent) {
    e.preventDefault();
    if (!borrowDraft || creatingWork) return;
    if (!borrowDraft.title.trim()) {
      setCreateWorkErr('请输入作品名称');
      return;
    }
    setCreatingWork(true);
    setCreateWorkErr('');
    try {
      const res = await apiFetch<{ workId: string }>('/api/works', {
        method: 'POST',
        body: JSON.stringify({
          title: borrowDraft.title.trim(),
          workType: borrowDraft.workType,
          pov: 'third_person',
          audience: borrowDraft.audience,
          tags: borrowDraft.tags.slice(0, 2),
          synopsis: borrowDraft.synopsis.trim(),
        }),
      });
      setBorrowDraft(null);
      setAiModalOpen(false);
      onOpenWork(res.workId, 'info');
    } catch (err) {
      setCreateWorkErr(err instanceof Error ? err.message : '建书失败，请重试');
    } finally {
      setCreatingWork(false);
    }
  }

  async function openAiModal() {
    setAiModalOpen(true);
    setAiError('');
    if (models.length === 0) {
      try {
        const res = await apiFetch<{ models: PublicModelDTO[] }>('/api/models');
        setModels(res.models);
        const def = res.models.find((m) => m.isDefaultChat) || res.models[0];
        if (def) setSelectedModelId(def.id);
      } catch {
        // 忽略模型拉取失败，提交时后端会给出清晰提示
      }
    }
  }

  async function runAiAnalyze() {
    if (aiLoading) return;
    setAiLoading(true);
    setAiError('');
    try {
      const res = await apiFetch<{ analysis: TrendAiAnalysisDTO }>('/api/trends/ai-analyze', {
        method: 'POST',
        body: JSON.stringify({
          platform,
          board: boardSlug,
          category: categoryKey,
          focus: aiFocus,
          modelConfigId: selectedModelId || null,
        }),
      });
      setAiResult(res.analysis);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'AI 扫榜分析失败，请确认后台已配置可用模型');
    } finally {
      setAiLoading(false);
    }
  }

  // 内存毫秒级多维筛选与排序
  const filteredBooks = useMemo(() => {
    const books = boardData?.books ?? [];
    const q = searchQuery.trim().toLowerCase();

    const list = books.filter((b) => {
      if (selectedMacro && b.category !== selectedMacro) return false;
      if (selectedSubCatLocal && (b.subCategory || b.category) !== selectedSubCatLocal) {
        return false;
      }
      if (selectedTag) {
        const hay = `${b.title} ${b.tags.join(' ')} ${b.intro}`;
        if (!hay.includes(selectedTag)) return false;
      }
      if (statusFilter === 'hot' && !b.isHotQualified) return false;
      if (statusFilter === 'new' && !b.isNew) return false;
      if (statusFilter === 'rising' && !(b.rankChange !== null && b.rankChange > 0)) {
        return false;
      }
      if (lengthFilter === 'new_book' && !(b.wordCount > 0 && b.wordCount < 300_000)) {
        return false;
      }
      if (lengthFilter === 'mid' && !(b.wordCount >= 300_000 && b.wordCount < 1_000_000)) {
        return false;
      }
      if (lengthFilter === 'million' && b.wordCount < 1_000_000) return false;
      if (lengthFilter === 'completed' && !b.statusText.includes('完结')) return false;

      if (q) {
        const hay =
          `${b.title} ${b.author} ${b.category} ${b.subCategory} ${b.tags.join(' ')} ${b.intro}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const sorted = [...list];
    if (sortMode === 'metric') {
      sorted.sort((a, b) => b.metricValue - a.metricValue || a.rank - b.rank);
    } else if (sortMode === 'rise') {
      sorted.sort(
        (a, b) =>
          (b.rankChange ?? (b.isNew ? 50 : -999)) - (a.rankChange ?? (a.isNew ? 50 : -999)) ||
          a.rank - b.rank,
      );
    } else if (sortMode === 'words') {
      sorted.sort((a, b) => b.wordCount - a.wordCount || a.rank - b.rank);
    } else {
      sorted.sort((a, b) => a.rank - b.rank);
    }
    return sorted;
  }, [
    boardData?.books,
    searchQuery,
    selectedMacro,
    selectedSubCatLocal,
    selectedTag,
    statusFilter,
    lengthFilter,
    sortMode,
  ]);

  const hasActiveLocalFilter = Boolean(
    selectedMacro ||
      selectedSubCatLocal ||
      selectedTag ||
      searchQuery.trim() ||
      statusFilter !== 'all' ||
      lengthFilter !== 'all',
  );

  return (
    <div className="flex-1 p-5 sm:p-7 max-w-[1440px] w-full mx-auto space-y-5">
      {/* 顶部标题与全局实时控制 */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-semibold tracking-tight text-ink flex items-center gap-2">
            <Flame className="w-5 h-5 text-orange-500" />
            <span>网文风向标</span>
            <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-brand-soft text-brand border border-brand-border">
              5 平台实时同步
            </span>
          </h1>
          <p className="text-xs text-ink-muted mt-1">
            直连番茄、起点、七猫、纵横、书旗公开榜单 · 实时追踪热度与升降异动，支持多维雷达筛选与一键建书
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {boardData && (
            <span className="text-[11px] text-ink-muted bg-paper border border-line rounded-lg px-2.5 py-1.5 tabular-nums">
              {boardData.sourceLabel} · {formatSyncTime(boardData.fetchedAt)}
              {boardData.compareDate ? ` · 对比 ${boardData.compareDate}` : ''}
            </span>
          )}
          <button
            type="button"
            disabled={refreshing}
            onClick={() =>
              void loadBoard({
                platform,
                boardSlug,
                categoryKey,
                period,
                force: true,
              })
            }
            className="px-3 py-1.5 text-xs font-medium rounded-lg bg-paper border border-line hover:border-brand-border hover:text-brand text-ink-secondary flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin text-brand' : ''}`} />
            <span>{refreshing ? '刷新中...' : '刷新本榜'}</span>
          </button>
          <button
            type="button"
            disabled={syncingAll}
            onClick={() => void handleSyncAllPlatforms()}
            className="px-3 py-1.5 text-xs font-medium rounded-lg bg-paper border border-line hover:border-brand-border hover:text-brand text-ink-secondary flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
            title="强制重新拉取五大平台最新实时数据"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncingAll ? 'animate-spin text-brand' : ''}`} />
            <span>{syncingAll ? '同步中...' : '全平台同步'}</span>
          </button>
          <button
            type="button"
            onClick={() => void openAiModal()}
            className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand flex items-center gap-1.5 shadow-xs transition cursor-pointer"
          >
            <Bot className="w-3.5 h-3.5" />
            <span>AI 扫榜选题</span>
          </button>
        </div>
      </div>

      {/* Toast 轻提示 */}
      {toast && (
        <div className="fixed bottom-5 right-5 z-50 px-3.5 py-2 rounded-xl bg-[#1b1f2e] text-white text-xs shadow-xl flex items-center gap-2">
          <Check className="w-3.5 h-3.5 text-emerald-400" />
          <span>{toast}</span>
        </div>
      )}

      {/* 五大平台实时雷达概览卡片条（点击 0ms 瞬切） */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
        {(summaries.length > 0
          ? summaries
          : ([
              { platform: 'fanqie', name: '番茄小说' },
              { platform: 'qidian', name: '起点中文网' },
              { platform: 'qimao', name: '七猫中文网' },
              { platform: 'zongheng', name: '纵横中文网' },
              { platform: 'shuqi', name: '书旗小说' },
            ] as Array<Partial<TrendPlatformSummaryDTO> & { platform: TrendPlatform; name: string }>)
        ).map((item) => {
          const isActive = platform === item.platform;
          const accent = PLATFORM_ACCENT[item.platform];
          const count = item.cachedBookCount ?? 0;
          const hotCount = item.hotQualifiedCount ?? 0;
          return (
            <button
              key={item.platform}
              type="button"
              onClick={() => handleSelectPlatform(item.platform)}
              className={`text-left rounded-xl p-3 border transition cursor-pointer bg-paper shadow-card ${
                isActive
                  ? accent.activeRing
                  : 'border-line hover:border-brand-border'
              }`}
            >
              <div className="flex items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className={`w-2 h-2 rounded-full shrink-0 ${accent.dot}`} />
                  <span className="text-xs font-semibold text-ink truncate">{item.name}</span>
                </div>
                <span className="hidden sm:inline text-[10.5px] text-ink-muted tabular-nums shrink-0">
                  {item.syncStatus === 'syncing'
                    ? '同步中'
                    : item.lastSyncedAt
                      ? formatSyncTime(item.lastSyncedAt)
                      : '点击即抓'}
                </span>
              </div>
              <div className="mt-2 flex items-baseline justify-between gap-1.5">
                <div className="tabular-nums whitespace-nowrap">
                  <span className="text-base font-bold text-ink">{count > 0 ? count : '—'}</span>
                  <span className="text-[11px] text-ink-muted ml-1">本</span>
                </div>
                {hotCount > 0 && (
                  <span className={`text-[10.5px] px-1.5 py-0.5 rounded font-medium tabular-nums whitespace-nowrap shrink-0 ${accent.badge}`}>
                    高热 {hotCount}
                  </span>
                )}
              </div>
              {count > 0 && (
                <div className="mt-2 w-full h-1 rounded-full bg-subtle overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${accent.dot}`}
                    style={{ width: `${Math.max(8, Math.round((hotCount / count) * 100))}%` }}
                  />
                </div>
              )}
            </button>
          );
        })}
      </div>

      {/* 榜单胶囊 + 周期切换 */}
      {boardData && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {boardData.boards.map((b) => {
              const active = b.slug === boardSlug;
              return (
                <button
                  key={b.slug}
                  type="button"
                  onClick={() => handleSelectBoard(b.slug)}
                  className={`px-3 py-1.5 text-xs rounded-full border transition cursor-pointer flex items-center gap-1.5 ${
                    active
                      ? 'bg-brand-soft border-brand-border text-brand font-semibold'
                      : 'bg-paper border-line text-ink-secondary hover:border-brand-border hover:text-ink'
                  }`}
                >
                  {active && refreshing && (
                    <Loader2 className="w-3 h-3 animate-spin text-brand shrink-0" />
                  )}
                  <span>{b.name}</span>
                  {b.channel !== 'all' && (
                    <span className="text-[10px] opacity-75">
                      {b.channel === 'female' ? '女频' : '男频'}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="inline-flex items-center p-0.5 rounded-lg bg-subtle border border-line">
            {PERIOD_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => handleSelectPeriod(opt.value)}
                className={`px-2.5 py-1 text-[11px] rounded-md transition cursor-pointer inline-flex items-center gap-1 ${
                  period === opt.value
                    ? 'bg-paper text-brand font-semibold shadow-xs'
                    : 'text-ink-secondary hover:text-ink'
                }`}
              >
                <span>{opt.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 周期统计口径与归档进度说明（切换近 7/14/30 日时清晰反馈） */}
      {boardData?.periodNote && (
        <div className="rounded-xl bg-brand-soft/65 border border-brand-border/70 px-3.5 py-2 text-xs text-ink-secondary flex items-center gap-2">
          <CalendarClock className="w-3.5 h-3.5 text-brand shrink-0" />
          <span className="leading-relaxed">{boardData.periodNote}</span>
        </div>
      )}

      {/* 异常提醒或降级提示 */}
      {error && (
        <div className="rounded-xl bg-red-500/10 border border-red-500/25 px-4 py-3 text-xs text-red-600 dark:text-red-300 flex items-center justify-between gap-3">
          <span>{error}</span>
          <button
            type="button"
            onClick={() =>
              void loadBoard({
                platform,
                boardSlug,
                categoryKey,
                period,
                force: true,
              })
            }
            className="px-2.5 py-1 rounded-lg bg-paper border border-red-500/30 text-red-600 dark:text-red-300 hover:bg-red-500/10 shrink-0 cursor-pointer"
          >
            重试
          </button>
        </div>
      )}
      {boardData?.notice && (
        <div className="rounded-xl bg-amber-500/10 border border-amber-500/25 px-4 py-2.5 text-xs text-amber-700 dark:text-amber-300">
          {boardData.notice}
        </div>
      )}

      {/* 首屏加载态 */}
      {loading && !boardData ? (
        <div className="bg-paper rounded-2xl border border-line py-20 flex flex-col items-center justify-center gap-2.5 text-xs text-ink-muted">
          <Loader2 className="w-6 h-6 animate-spin text-brand" />
          <span>正在直连官网同步最新实时榜单...</span>
        </div>
      ) : boardData ? (
        <>
          {/* 可视化风向对比图表（顶部仪表带 + 热门大类环形/柱图对比 + 高频元素词排行柱图） */}
          <TrendsChartsPanel
            boardData={boardData}
            period={period}
            selectedMacro={selectedMacro}
            selectedTag={selectedTag}
            onToggleMacro={(name) => {
              setSelectedMacro((prev) => (prev === name ? '' : name));
              setSelectedSubCatLocal('');
            }}
            onToggleTag={(tag) => setSelectedTag((prev) => (prev === tag ? '' : tag))}
          />

          {/* 细分赛道胶囊条 */}
          {boardData.categories.length > 1 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {boardData.categories.map((cat) => {
                const isRemoteCat = platform === 'qidian' || platform === 'fanqie';
                const active = isRemoteCat
                  ? categoryKey === cat.key
                  : cat.key === 'all'
                    ? !selectedSubCatLocal
                    : selectedSubCatLocal === cat.name;
                return (
                  <button
                    key={cat.key}
                    type="button"
                    onClick={() => handleSelectCategory(cat.key, cat.name)}
                    className={`px-2.5 py-1 text-xs rounded-lg border transition cursor-pointer tabular-nums ${
                      active
                        ? 'bg-brand-soft border-brand-border text-brand font-medium'
                        : 'bg-paper border-line text-ink-secondary hover:border-brand-border hover:text-ink'
                    }`}
                  >
                    {cat.name}
                    {typeof cat.count === 'number' && cat.count > 0 ? ` ${cat.count}` : ''}
                  </button>
                );
              })}
            </div>
          )}

          {/* 巨豹雷达级多维筛选 + 双视图切换条 */}
          <div className="bg-paper rounded-2xl border border-line shadow-card p-3 flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-3.5 h-3.5 text-ink-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="秒搜书名、作者、分类、元素词或简介..."
                className="w-full pl-8 pr-7 py-1.5 text-xs bg-surface border border-line-strong rounded-lg text-ink placeholder:text-ink-muted focus:bg-paper focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="清空搜索"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-muted hover:text-ink cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
              aria-label="热度与状态筛选"
              className="text-xs px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong text-ink focus:outline-none focus:border-brand"
            >
              <option value="all">全部在榜</option>
              <option value="hot">仅看高热达标</option>
              <option value="new">仅看本期新上榜</option>
              <option value="rising">仅看排名飙升</option>
            </select>

            <select
              value={lengthFilter}
              onChange={(e) => setLengthFilter(e.target.value as LengthFilter)}
              aria-label="篇幅筛选"
              className="text-xs px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong text-ink focus:outline-none focus:border-brand"
            >
              <option value="all">全部篇幅</option>
              <option value="new_book">新书潜力（&lt;30万字）</option>
              <option value="mid">连载主力（30-100万字）</option>
              <option value="million">百万大作（≥100万字）</option>
              <option value="completed">已完结作品</option>
            </select>

            <select
              value={sortMode}
              onChange={(e) => setSortMode(e.target.value as SortMode)}
              aria-label="排序方式"
              className="text-xs px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong text-ink focus:outline-none focus:border-brand"
            >
              <option value="rank">按榜单顺序</option>
              <option value="metric">按在读 / 热度</option>
              <option value="rise">按飙升幅度</option>
              <option value="words">按字数规模</option>
            </select>

            {hasActiveLocalFilter && (
              <button
                type="button"
                onClick={resetLocalFilters}
                className="px-2.5 py-1.5 text-xs rounded-lg text-brand hover:bg-brand-soft transition cursor-pointer"
              >
                清空筛选
              </button>
            )}

            <div className="ml-auto inline-flex items-center p-0.5 rounded-lg bg-subtle border border-line">
              <button
                type="button"
                onClick={() => setViewMode('cards')}
                className={`px-2.5 py-1 text-xs rounded-md flex items-center gap-1 transition cursor-pointer ${
                  viewMode === 'cards'
                    ? 'bg-paper text-brand font-medium shadow-xs'
                    : 'text-ink-secondary hover:text-ink'
                }`}
                title="精选书卡视图"
              >
                <LayoutGrid className="w-3.5 h-3.5" />
                <span>书卡</span>
              </button>
              <button
                type="button"
                onClick={() => setViewMode('table')}
                className={`px-2.5 py-1 text-xs rounded-md flex items-center gap-1 transition cursor-pointer ${
                  viewMode === 'table'
                    ? 'bg-paper text-brand font-medium shadow-xs'
                    : 'text-ink-secondary hover:text-ink'
                }`}
                title="高密度雷达表格视图"
              >
                <Table2 className="w-3.5 h-3.5" />
                <span>雷达表</span>
              </button>
            </div>
          </div>

          {/* 主体书单（有界独立滚动框） + 右侧固定异动追踪栏 */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <div className="lg:col-span-8 xl:col-span-9 bg-paper rounded-2xl border border-line shadow-card flex flex-col overflow-hidden">
              <div className="px-4 py-2.5 border-b border-line bg-surface/70 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted tabular-nums shrink-0">
                <span>
                  当前展示 <strong className="text-ink">{filteredBooks.length}</strong> /{' '}
                  {boardData.totalBooks} 本
                  {selectedMacro ? ` · 大类：${selectedMacro}` : ''}
                  {selectedSubCatLocal ? ` · 赛道：${selectedSubCatLocal}` : ''}
                  {selectedTag ? ` · 元素：${selectedTag}` : ''}
                </span>
                <div className="flex items-center gap-3">
                  {refreshing && (
                    <span className="inline-flex items-center gap-1 text-brand">
                      <Loader2 className="w-3 h-3 animate-spin" />
                      正在刷新实时数据...
                    </span>
                  )}
                  {filteredBooks.length > 0 && (
                    <span className="text-[11px] text-ink-muted hidden sm:inline">
                      框内滚动浏览
                    </span>
                  )}
                </div>
              </div>

              {filteredBooks.length === 0 ? (
                <div className="py-16 text-center space-y-2">
                  <p className="text-xs text-ink-muted">当前筛选条件下没有匹配的上榜作品</p>
                  <button
                    type="button"
                    onClick={resetLocalFilters}
                    className="text-xs text-brand hover:underline cursor-pointer"
                  >
                    重置全部筛选条件
                  </button>
                </div>
              ) : viewMode === 'cards' ? (
                <div
                  ref={bookListScrollRef}
                  className="max-h-[70vh] lg:h-[min(74vh,780px)] min-h-[420px] overflow-y-auto overscroll-contain p-3.5 space-y-3 bg-surface/40"
                >
                  {filteredBooks.map((book) => {
                    const expanded = Boolean(expandedIntroIds[book.bookId]);
                    return (
                      <div
                        key={`${book.platform}-${book.bookId}`}
                        className="bg-paper rounded-2xl border border-line hover:border-brand-border shadow-card p-4 transition"
                      >
                        <div className="flex items-start gap-3.5">
                          <div className="flex flex-col items-center gap-1.5 shrink-0 pt-0.5">
                            <span
                              className={`w-7 h-7 rounded-lg text-xs font-bold flex items-center justify-center tabular-nums ${
                                book.rank === 1
                                  ? 'bg-amber-500/18 text-amber-700 dark:text-amber-300'
                                  : book.rank === 2
                                    ? 'bg-slate-400/20 text-slate-700 dark:text-slate-200'
                                    : book.rank === 3
                                      ? 'bg-orange-500/15 text-orange-700 dark:text-orange-300'
                                      : 'bg-subtle text-ink-secondary'
                              }`}
                            >
                              {book.rank}
                            </span>
                            {book.isNew ? (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-semibold">
                                新榜
                              </span>
                            ) : book.rankChange !== null && book.rankChange !== 0 ? (
                              <span
                                className={`text-[10.5px] font-semibold tabular-nums inline-flex items-center ${
                                  book.rankChange > 0
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : 'text-red-500 dark:text-red-400'
                                }`}
                              >
                                {book.rankChange > 0 ? `↑${book.rankChange}` : `↓${Math.abs(book.rankChange)}`}
                              </span>
                            ) : null}
                          </div>

                          <BookCover cover={book.cover} title={book.title} />

                          <div className="min-w-0 flex-1 space-y-1.5">
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                                <h3 className="text-sm font-semibold text-ink break-words">
                                  {book.title}
                                </h3>
                                {book.isHotQualified && (
                                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-orange-500/12 text-orange-600 dark:text-orange-300 font-medium">
                                    高热达标
                                  </span>
                                )}
                                {book.streakDays && book.streakDays >= 2 && (
                                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-brand-soft text-brand font-medium tabular-nums">
                                    连榜 {book.streakDays} 天
                                  </span>
                                )}
                              </div>
                              {book.metricText && (
                                <div className="text-xs font-semibold text-brand tabular-nums shrink-0">
                                  <span className="text-ink-muted font-normal mr-1">
                                    {book.metricLabel}
                                  </span>
                                  {book.metricText}
                                </div>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-ink-secondary">
                              <span>作者：{book.author}</span>
                              <span>赛道：{book.subCategory || book.category}</span>
                              {book.wordDisplay && <span>字数：{book.wordDisplay}</span>}
                              <span>状态：{book.statusText}</span>
                              <span className="text-ink-muted">来源：{book.boardName}</span>
                            </div>

                            {book.tags.length > 0 && (
                              <div className="flex flex-wrap gap-1">
                                {book.tags.slice(0, 6).map((t) => (
                                  <button
                                    key={t}
                                    type="button"
                                    onClick={() =>
                                      setSelectedTag((prev) => (prev === t ? '' : t))
                                    }
                                    className="text-[10.5px] px-2 py-0.5 rounded bg-surface border border-line text-ink-secondary hover:border-brand-border hover:text-brand cursor-pointer transition"
                                  >
                                    {t}
                                  </button>
                                ))}
                              </div>
                            )}

                            {book.intro && (
                              <div className="text-xs text-ink-secondary leading-relaxed pt-0.5">
                                <p className={expanded ? 'whitespace-pre-wrap' : 'line-clamp-2'}>
                                  {book.intro}
                                </p>
                                {book.intro.length > 90 && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedIntroIds((prev) => ({
                                        ...prev,
                                        [book.bookId]: !prev[book.bookId],
                                      }))
                                    }
                                    className="text-[11px] text-brand hover:underline mt-0.5 cursor-pointer"
                                  >
                                    {expanded ? '收起简介' : '展开完整简介'}
                                  </button>
                                )}
                              </div>
                            )}

                            <div className="flex flex-wrap items-center gap-2 pt-1.5">
                              <button
                                type="button"
                                onClick={() => openBorrowModal(book)}
                                className="px-2.5 py-1 text-[11.5px] font-medium rounded-lg bg-brand-soft text-brand border border-brand-border hover:bg-brand-solid hover:text-on-brand flex items-center gap-1 transition cursor-pointer"
                              >
                                <Plus className="w-3.5 h-3.5" />
                                <span>借此题材建书</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleCopyIntro(book)}
                                className="px-2.5 py-1 text-[11.5px] rounded-lg bg-surface border border-line text-ink-secondary hover:border-brand-border hover:text-ink flex items-center gap-1 transition cursor-pointer"
                              >
                                {copiedId === book.bookId ? (
                                  <>
                                    <Check className="w-3.5 h-3.5 text-emerald-500" />
                                    <span>已复制</span>
                                  </>
                                ) : (
                                  <>
                                    <Copy className="w-3.5 h-3.5" />
                                    <span>复制简介</span>
                                  </>
                                )}
                              </button>
                              {getSafeHttpHref(book.url) && (
                                <a
                                  href={getSafeHttpHref(book.url)!}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="px-2.5 py-1 text-[11.5px] rounded-lg bg-surface border border-line text-ink-secondary hover:border-brand-border hover:text-brand flex items-center gap-1 transition"
                                >
                                  <ExternalLink className="w-3.5 h-3.5" />
                                  <span>原站直达</span>
                                </a>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                /* 雷达表格视图（有界滚动 + 表头吸顶，借鉴巨豹雷达高密度速览效率） */
                <div
                  ref={bookListScrollRef}
                  className="max-h-[70vh] lg:h-[min(74vh,780px)] min-h-[420px] overflow-auto overscroll-contain"
                >
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="sticky top-0 z-10">
                      <tr className="border-b border-line bg-surface text-ink-secondary">
                          <th className="py-2.5 px-3 font-semibold w-14">排名</th>
                          <th className="py-2.5 px-3 font-semibold min-w-[210px]">书名 / 作者</th>
                          <th className="py-2.5 px-3 font-semibold min-w-[160px]">分类 / 元素标签</th>
                          <th className="py-2.5 px-3 font-semibold whitespace-nowrap">热度 / 字数</th>
                          <th className="py-2.5 px-3 font-semibold whitespace-nowrap">榜单来源</th>
                          <th className="py-2.5 px-3 font-semibold text-right whitespace-nowrap">操作</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line">
                        {filteredBooks.map((book) => (
                          <tr
                            key={`${book.platform}-${book.bookId}`}
                            className="hover:bg-surface/80 transition"
                          >
                            <td className="py-2.5 px-3 tabular-nums align-top">
                              <div className="font-semibold text-ink">
                                {String(book.rank).padStart(2, '0')}
                              </div>
                              {book.isNew ? (
                                <span className="text-[10px] text-emerald-600 dark:text-emerald-400 font-semibold">
                                  NEW
                                </span>
                              ) : book.rankChange !== null && book.rankChange !== 0 ? (
                                <span
                                  className={`text-[10px] font-semibold ${
                                    book.rankChange > 0
                                      ? 'text-emerald-600 dark:text-emerald-400'
                                      : 'text-red-500'
                                  }`}
                                >
                                  {book.rankChange > 0
                                    ? `↑${book.rankChange}`
                                    : `↓${Math.abs(book.rankChange)}`}
                                </span>
                              ) : null}
                            </td>
                            <td className="py-2.5 px-3 align-top">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="font-semibold text-ink">{book.title}</span>
                                {book.isHotQualified && (
                                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-orange-500/12 text-orange-600 dark:text-orange-300 font-medium">
                                    达标
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] text-ink-muted mt-0.5">
                                {book.author} 著 · {book.statusText}
                              </div>
                            </td>
                            <td className="py-2.5 px-3 align-top text-ink-secondary">
                              <div className="font-medium text-ink">
                                {book.subCategory || book.category}
                              </div>
                              {book.tags.length > 0 && (
                                <div className="text-[11px] text-ink-muted line-clamp-1 mt-0.5">
                                  {book.tags.slice(0, 5).join(' / ')}
                                </div>
                              )}
                            </td>
                            <td className="py-2.5 px-3 align-top tabular-nums whitespace-nowrap">
                              <div className="font-semibold text-brand">
                                {book.metricText ? `${book.metricLabel} ${book.metricText}` : `TOP ${book.rank}`}
                              </div>
                              {book.wordDisplay && (
                                <div className="text-[11px] text-ink-muted mt-0.5">
                                  {book.wordDisplay}
                                </div>
                              )}
                            </td>
                            <td className="py-2.5 px-3 align-top text-ink-secondary whitespace-nowrap">
                              {book.boardName}
                            </td>
                            <td className="py-2.5 px-3 align-top text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => openBorrowModal(book)}
                                  className="px-2 py-1 rounded-md bg-brand-soft text-brand hover:bg-brand-solid hover:text-on-brand transition cursor-pointer"
                                >
                                  借题建书
                                </button>
                                {getSafeHttpHref(book.url) && (
                                  <a
                                    href={getSafeHttpHref(book.url)!}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="px-2 py-1 rounded-md bg-surface border border-line text-ink-secondary hover:text-brand transition"
                                  >
                                    原站
                                  </a>
                                )}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                </div>
              )}
            </div>

            {/* 右侧异动追踪栏（固定不动，不随左侧书单滚动留白） */}
            <aside className="lg:col-span-4 xl:col-span-3 lg:sticky lg:top-5 lg:max-h-[calc(100vh-40px)] lg:overflow-y-auto space-y-3">
              <div className="bg-paper rounded-2xl border border-line shadow-card p-4 space-y-2.5">
                <h3 className="text-xs font-semibold text-ink flex items-center gap-1.5">
                  <TrendingUp className="w-3.5 h-3.5 text-emerald-500" />
                  <span>排名飙升</span>
                </h3>
                {boardData.topRisers.length === 0 ? (
                  <p className="text-[11px] text-ink-muted leading-relaxed">
                    {boardData.compareDate
                      ? '本榜暂无明显排名飙升作品'
                      : '首日快照已归档，次日同步后自动追踪每日飙升黑马'}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {boardData.topRisers.map((m) => {
                      const safeUrl = getSafeHttpHref(m.url);
                      const inner = (
                        <>
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-ink group-hover:text-brand truncate">
                              {m.title}
                            </div>
                            <div className="text-[10.5px] text-ink-muted truncate">
                              #{m.rank} · {m.category} · {m.metricText}
                            </div>
                          </div>
                          <span className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400 tabular-nums shrink-0 inline-flex items-center">
                            <ArrowUpRight className="w-3 h-3" />+{m.rankChange}
                          </span>
                        </>
                      );
                      return safeUrl ? (
                        <a
                          key={m.bookId}
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-start justify-between gap-2 group"
                        >
                          {inner}
                        </a>
                      ) : (
                        <div key={m.bookId} className="flex items-start justify-between gap-2">
                          {inner}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="bg-paper rounded-2xl border border-line shadow-card p-4 space-y-2.5">
                <h3 className="text-xs font-semibold text-ink flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-brand" />
                  <span>本期新上榜</span>
                </h3>
                {boardData.newEntries.length === 0 ? (
                  <p className="text-[11px] text-ink-muted leading-relaxed">
                    {boardData.compareDate
                      ? '较上一快照日暂无新进榜单作品'
                      : '当前为首期实时基准快照，后续新冲榜黑马将在此高亮标记'}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {boardData.newEntries.map((m) => {
                      const safeUrl = getSafeHttpHref(m.url);
                      const inner = (
                        <>
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-ink group-hover:text-brand truncate">
                              {m.title}
                            </div>
                            <div className="text-[10.5px] text-ink-muted truncate">
                              #{m.rank} · {m.category}
                            </div>
                          </div>
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-semibold shrink-0">
                            NEW
                          </span>
                        </>
                      );
                      return safeUrl ? (
                        <a
                          key={m.bookId}
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-start justify-between gap-2 group"
                        >
                          {inner}
                        </a>
                      ) : (
                        <div key={m.bookId} className="flex items-start justify-between gap-2">
                          {inner}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {boardData.topFallers.length > 0 && (
                <div className="bg-paper rounded-2xl border border-line shadow-card p-4 space-y-2.5">
                  <h3 className="text-xs font-semibold text-ink flex items-center gap-1.5">
                    <TrendingDown className="w-3.5 h-3.5 text-red-500" />
                    <span>排名下滑</span>
                  </h3>
                  <div className="space-y-2">
                    {boardData.topFallers.map((m) => {
                      const safeUrl = getSafeHttpHref(m.url);
                      const inner = (
                        <>
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-ink group-hover:text-brand truncate">
                              {m.title}
                            </div>
                            <div className="text-[10.5px] text-ink-muted truncate">
                              #{m.rank} · {m.category}
                            </div>
                          </div>
                          <span className="text-[11px] font-semibold text-red-500 dark:text-red-400 tabular-nums shrink-0 inline-flex items-center">
                            <ArrowDownRight className="w-3 h-3" />
                            {m.rankChange}
                          </span>
                        </>
                      );
                      return safeUrl ? (
                        <a
                          key={m.bookId}
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-start justify-between gap-2 group"
                        >
                          {inner}
                        </a>
                      ) : (
                        <div key={m.bookId} className="flex items-start justify-between gap-2">
                          {inner}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </aside>
          </div>
        </>
      ) : null}

      {/* 一键「借此题材建书」弹窗 */}
      {borrowDraft && (
        <ModalPortal>
          <div
            className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
            onClick={() => !creatingWork && setBorrowDraft(null)}
          >
            <div
              className="luobi-modal-enter bg-paper text-ink rounded-2xl border border-line shadow-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto p-6"
              onClick={(e) => e.stopPropagation()}
            >
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-semibold">借热榜风向快速建书</h3>
              <button
                type="button"
                onClick={() => setBorrowDraft(null)}
                className="text-ink-muted hover:text-ink cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleConfirmCreateWork} className="space-y-3.5">
              <div>
                <label className="block text-xs text-ink-secondary mb-1">原创书名</label>
                <input
                  type="text"
                  required
                  value={borrowDraft.title}
                  onChange={(e) =>
                    setBorrowDraft((prev) => (prev ? { ...prev, title: e.target.value } : null))
                  }
                  className="w-full px-3 py-2 text-xs bg-surface border border-line-strong rounded-lg text-ink focus:bg-paper focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-ink-secondary mb-1">作品篇幅</label>
                  <select
                    value={borrowDraft.workType}
                    onChange={(e) =>
                      setBorrowDraft((prev) =>
                        prev ? { ...prev, workType: e.target.value as WorkType } : null,
                      )
                    }
                    className="w-full px-3 py-2 text-xs bg-surface border border-line-strong rounded-lg text-ink focus:outline-none focus:border-brand"
                  >
                    <option value="long">长篇连载</option>
                    <option value="short">精品短篇</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-ink-secondary mb-1">目标频道</label>
                  <select
                    value={borrowDraft.audience}
                    onChange={(e) =>
                      setBorrowDraft((prev) =>
                        prev ? { ...prev, audience: e.target.value as WorkAudience } : null,
                      )
                    }
                    className="w-full px-3 py-2 text-xs bg-surface border border-line-strong rounded-lg text-ink focus:outline-none focus:border-brand"
                  >
                    <option value="female">女频</option>
                    <option value="male">男频</option>
                    <option value="all">全频</option>
                  </select>
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between gap-2 mb-1">
                  <label className="block text-xs text-ink-secondary">
                    标签（已按题材自动匹配，最多 2 个）
                  </label>
                  {borrowDraft.tags.length > 0 && (
                    <span className="text-[11px] font-medium text-brand truncate">
                      已选：{borrowDraft.tags.join(' / ')}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto p-2 rounded-lg bg-surface border border-line">
                  {[
                    ...borrowDraft.tags,
                    ...NOVEL_TAGS.filter((t) => !borrowDraft.tags.includes(t)),
                  ].map((tag) => {
                    const selected = borrowDraft.tags.includes(tag);
                    return (
                      <button
                        key={tag}
                        type="button"
                        onClick={() =>
                          setBorrowDraft((prev) => {
                            if (!prev) return null;
                            if (prev.tags.includes(tag)) {
                              return { ...prev, tags: prev.tags.filter((t) => t !== tag) };
                            }
                            if (prev.tags.length >= 2) {
                              return { ...prev, tags: [prev.tags[1]!, tag] };
                            }
                            return { ...prev, tags: [...prev.tags, tag] };
                          })
                        }
                        className={`px-2 py-0.5 text-[11px] rounded border transition cursor-pointer ${
                          selected
                            ? 'bg-brand-solid text-on-brand border-brand-solid'
                            : 'bg-paper border-line text-ink-secondary hover:border-brand-border'
                        }`}
                      >
                        {tag}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <label className="block text-xs text-ink-secondary mb-1">初始简介与选题定位</label>
                <textarea
                  rows={4}
                  value={borrowDraft.synopsis}
                  onChange={(e) =>
                    setBorrowDraft((prev) =>
                      prev ? { ...prev, synopsis: e.target.value } : null,
                    )
                  }
                  className="w-full px-3 py-2 text-xs bg-surface border border-line-strong rounded-lg text-ink focus:bg-paper focus:outline-none focus:border-brand leading-relaxed"
                />
              </div>

              {createWorkErr && (
                <div className="text-xs text-red-600 dark:text-red-300 bg-red-500/10 border border-red-500/25 rounded-lg px-3 py-2">
                  {createWorkErr}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setBorrowDraft(null)}
                  className="px-4 py-2 text-xs rounded-lg border border-line-strong text-ink-secondary hover:bg-subtle cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={creatingWork}
                  className="px-5 py-2 text-xs font-medium rounded-lg bg-brand-solid text-on-brand hover:bg-brand-solid-hover disabled:opacity-50 transition cursor-pointer"
                >
                  {creatingWork ? '创建中...' : '建书并进入工作台'}
                </button>
              </div>
            </form>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* AI 扫榜选题弹窗 */}
      {aiModalOpen && (
        <ModalPortal>
          <div
            className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
            onClick={() => !aiLoading && setAiModalOpen(false)}
          >
            <div
              className="luobi-modal-enter bg-paper text-ink rounded-2xl border border-line shadow-2xl w-full max-w-3xl max-h-[86vh] flex flex-col overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
            <div className="px-6 py-4 border-b border-line flex items-center justify-between">
              <div>
                <h3 className="text-base font-semibold flex items-center gap-2">
                  <Bot className="w-4 h-4 text-brand" />
                  <span>AI 扫榜选题 · 从榜单到新书</span>
                </h3>
                <p className="text-xs text-ink-muted mt-0.5">
                  分析范围：{boardData?.platformName} · {boardData?.boardName}（实时抽样前{' '}
                  {Math.min(20, boardData?.totalBooks ?? 0)} 本）
                </p>
              </div>
              <button
                type="button"
                onClick={() => !aiLoading && setAiModalOpen(false)}
                className="text-ink-muted hover:text-ink cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 overflow-y-auto space-y-5 flex-1">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                {AI_FOCUS_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    disabled={aiLoading}
                    onClick={() => setAiFocus(opt.value)}
                    className={`text-left p-3 rounded-xl border transition cursor-pointer ${
                      aiFocus === opt.value
                        ? 'bg-brand-soft border-brand text-brand'
                        : 'bg-surface border-line text-ink-secondary hover:border-brand-border'
                    }`}
                  >
                    <div className="text-xs font-semibold text-ink">{opt.label}</div>
                    <div className="text-[11px] text-ink-muted mt-1 leading-relaxed">
                      {opt.desc}
                    </div>
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs text-ink-secondary">分析模型：</span>
                  <select
                    value={selectedModelId}
                    onChange={(e) => setSelectedModelId(e.target.value)}
                    disabled={aiLoading || models.length === 0}
                    className="text-xs px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong text-ink focus:outline-none focus:border-brand"
                  >
                    {models.length === 0 ? (
                      <option value="">暂未配置写作模型</option>
                    ) : (
                      models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.displayName}
                        </option>
                      ))
                    )}
                  </select>
                </div>

                <button
                  type="button"
                  disabled={aiLoading || !boardData || boardData.totalBooks === 0}
                  onClick={() => void runAiAnalyze()}
                  className="px-4 py-2 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand flex items-center gap-1.5 disabled:opacity-50 transition cursor-pointer"
                >
                  {aiLoading ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>正在拆解热榜与生成原创选题...</span>
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>{aiResult ? '重新生成扫榜选题' : '开始 AI 扫榜分析'}</span>
                    </>
                  )}
                </button>
              </div>

              {aiError && (
                <div className="text-xs text-red-600 dark:text-red-300 bg-red-500/10 border border-red-500/25 rounded-xl px-3.5 py-2.5">
                  {aiError}
                </div>
              )}

              {aiResult && (
                <div className="space-y-4">
                  <div className="rounded-xl bg-surface border border-line p-4 space-y-1.5">
                    <div className="text-xs font-semibold text-ink">市场风向总结</div>
                    <p className="text-xs text-ink-secondary leading-relaxed">
                      {aiResult.marketSummary}
                    </p>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="rounded-xl bg-surface border border-line p-4 space-y-2">
                      <div className="text-xs font-semibold text-ink">书名与简介钩子规律</div>
                      <ul className="space-y-1.5 text-xs text-ink-secondary list-disc pl-4">
                        {aiResult.titleAndHookPatterns.map((p, i) => (
                          <li key={i} className="leading-relaxed">
                            {p}
                          </li>
                        ))}
                      </ul>
                    </div>
                    <div className="rounded-xl bg-surface border border-line p-4 space-y-2">
                      <div className="text-xs font-semibold text-ink">主角人设与情绪爽点模型</div>
                      <ul className="space-y-1.5 text-xs text-ink-secondary list-disc pl-4">
                        {aiResult.characterAndPleasureModel.map((p, i) => (
                          <li key={i} className="leading-relaxed">
                            {p}
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>

                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between">
                      <h4 className="text-xs font-semibold text-ink">
                        原创差异化选题方向（点击可直接带入建书）
                      </h4>
                      <span className="text-[11px] text-ink-muted">
                        由 {aiResult.modelDisplayName} 生成
                      </span>
                    </div>
                    <div className="space-y-3">
                      {aiResult.ideas.map((idea, idx) => (
                        <div
                          key={idx}
                          className="rounded-xl border border-line bg-surface p-4 space-y-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-sm font-semibold text-ink">
                                《{idea.title}》
                              </span>
                              <span className="text-[10.5px] px-2 py-0.5 rounded bg-brand-soft text-brand font-medium">
                                {idea.workType === 'short' ? '建议短篇' : '建议长篇'}
                              </span>
                              {idea.tags.map((t) => (
                                <span
                                  key={t}
                                  className="text-[10.5px] px-2 py-0.5 rounded bg-paper border border-line text-ink-secondary"
                                >
                                  {t}
                                </span>
                              ))}
                            </div>
                            <button
                              type="button"
                              onClick={() => openIdeaCreateModal(idea)}
                              className="px-3 py-1 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand flex items-center gap-1 transition cursor-pointer"
                            >
                              <Plus className="w-3.5 h-3.5" />
                              <span>用此方向建书</span>
                            </button>
                          </div>
                          <div className="text-xs text-ink-secondary space-y-1 leading-relaxed">
                            <div>
                              <strong className="text-ink">读者承诺：</strong>
                              {idea.readerPromise}
                            </div>
                            <div>
                              <strong className="text-ink">主角设定：</strong>
                              {idea.protagonist}
                            </div>
                            <div>
                              <strong className="text-ink">差异化切入：</strong>
                              {idea.differentiation}
                            </div>
                            <div className="pt-1 text-ink">{idea.synopsis}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
        </ModalPortal>
      )}
    </div>
  );
}
