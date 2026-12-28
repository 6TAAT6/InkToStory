import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookMarked,
  BookOpen,
  Check,
  Eye,
  FileText,
  FileUp,
  Loader2,
  Plus,
  Search,
  Send,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  formatWordCount,
  type WorkSummaryDTO,
  type WorkType,
} from '@luobi/shared';
import { apiFetch, isAbortError, withCoverVariant } from '../lib/api';
import {
  getViewCache,
  getViewCacheToken,
  isViewCacheTokenValid,
  prefetchImageUrl,
  setViewCache,
} from '../lib/view-cache';
import { ModalPortal } from '../components/ModalPortal';
import { lazyWithRetry } from '../stores/version';
import { preloadWorkspaceChunk } from '../App';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { DialogModal, type DialogConfig } from '../components/DialogModal';
import { CustomSelect } from '../components/CustomSelect';

const loadImportModal = () =>
  import('../components/ImportModal').then((m) => ({ default: m.ImportModal }));
const loadCoverModal = () =>
  import('../components/CoverModal').then((m) => ({ default: m.CoverModal }));

const ImportModal = lazyWithRetry(loadImportModal);
const CoverModal = lazyWithRetry(loadCoverModal);

interface WorksCachePayload {
  works: WorkSummaryDTO[];
  coverGenEnabled: boolean;
  runningXiaobaoTotal: number;
}

interface WorksPageProps {
  onOpenWork: (
    workId: string,
    initialTab?: 'info' | 'content',
    options?: { openXiaobao?: boolean },
  ) => void;
  onGoSubmissions: () => void;
}

/* 现代精装低饱和书封色板（按作品 ID 稳定分配，同时适配日间与夜间） */
const COVER_STYLES = [
  'from-[#e3e7fd] via-[#d5dcfb] to-[#c6cef8] dark:from-[#283054] dark:via-[#222947] dark:to-[#1b2038] border-[#cdd4f8] dark:border-[#394575] text-[#28307a] dark:text-[#d7dcff]',
  'from-[#e1f0eb] via-[#d2e7e0] to-[#c2ddd4] dark:from-[#1f3b36] dark:via-[#1b322e] dark:to-[#162925] border-[#c8e2d9] dark:border-[#2e524b] text-[#214b41] dark:text-[#cdeae0]',
  'from-[#eae5fa] via-[#ded6f7] to-[#d0c5f4] dark:from-[#30284e] dark:via-[#282242] dark:to-[#201b36] border-[#d8cef5] dark:border-[#473b70] text-[#3f3175] dark:text-[#dfd7ff]',
  'from-[#e6ecf3] via-[#d9e2ec] to-[#cbd7e4] dark:from-[#263140] dark:via-[#202a37] dark:to-[#1a222d] border-[#cfd9e6] dark:border-[#39485c] text-[#2b3c52] dark:text-[#d6e2f0]',
  'from-[#f3e8e6] via-[#ebdcdb] to-[#e2cecc] dark:from-[#3f2c2f] dark:via-[#352527] dark:to-[#2c1e20] border-[#e6d3d0] dark:border-[#583e42] text-[#63363b] dark:text-[#f0d8dc]',
];

function getCoverStyle(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  return COVER_STYLES[hash % COVER_STYLES.length]!;
}

export function WorksPage({ onOpenWork, onGoSubmissions }: WorksPageProps) {
  const initialCache = getViewCache<WorksCachePayload>('works:default', 120_000);
  const [works, setWorks] = useState<WorkSummaryDTO[]>(() => initialCache?.works ?? []);
  const [runningXiaobaoTotal, setRunningXiaobaoTotal] = useState(
    () => initialCache?.runningXiaobaoTotal ?? 0,
  );
  const [coverGenEnabled, setCoverGenEnabled] = useState(
    () => initialCache?.coverGenEnabled ?? false,
  );
  const [loading, setLoading] = useState(() => !initialCache);
  const [search, setSearch] = useState('');
  const [workTypeFilter, setWorkTypeFilter] = useState<'all' | WorkType>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'writing' | 'completed'>('all');
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [newWorkType, setNewWorkType] = useState<WorkType>('long');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const [coverPreviewWorkId, setCoverPreviewWorkId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [dialog, setDialog] = useState<DialogConfig | null>(null);

  const coverPreviewWork = coverPreviewWorkId
    ? works.find((w) => w.id === coverPreviewWorkId) ?? null
    : null;

  const showToast = useCallback((type: 'success' | 'error', message: string) => {
    setToast({ type, message });
  }, []);

  useEffect(() => {
    if (!toast || toast.type === 'error') return;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  const fgAbortRef = useRef<AbortController | null>(null);
  const fgSeqRef = useRef(0);
  const fgInflightRef = useRef(false);
  const pollAbortRef = useRef<AbortController | null>(null);
  const pollInflightRef = useRef(false);
  const worksRef = useRef<WorkSummaryDTO[]>([]);
  worksRef.current = works;

  const loadWorks = useCallback(
    async (silent = false) => {
      // 静默轮询不与前台加载或上一轮未完成轮询互相取消，避免卡死 loading 状态
      if (silent && (fgInflightRef.current || pollInflightRef.current)) {
        return;
      }

      const reqToken = getViewCacheToken();
      const controller = new AbortController();
      let myFgSeq = 0;
      if (silent) {
        pollAbortRef.current = controller;
        pollInflightRef.current = true;
      } else {
        fgAbortRef.current?.abort();
        fgAbortRef.current = controller;
        myFgSeq = ++fgSeqRef.current;
        fgInflightRef.current = true;
        setLoading(true);
      }

      try {
        const qs = new URLSearchParams();
        if (search.trim()) qs.set('q', search.trim());
        if (statusFilter !== 'all') qs.set('status', statusFilter);
        if (workTypeFilter !== 'all') qs.set('workType', workTypeFilter);
        const res = await apiFetch<{
          works: WorkSummaryDTO[];
          coverGenEnabled?: boolean;
          runningXiaobaoTotal?: number;
        }>(
          `/api/works?${qs.toString()}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted || !isViewCacheTokenValid(reqToken)) return;
        if (!silent && myFgSeq !== fgSeqRef.current) return;
        const prevList = worksRef.current;
        const pendingToasts: Array<{ kind: 'success' | 'error'; text: string }> = [];
        if (silent && prevList.length > 0) {
          const prevMap = new Map(prevList.map((w) => [w.id, w]));
          for (const nextWork of res.works) {
            const oldWork = prevMap.get(nextWork.id);
            if (oldWork?.coverGenerating && !nextWork.coverGenerating) {
              if (nextWork.coverError) {
                pendingToasts.push({
                  kind: 'error',
                  text: `《${nextWork.title}》封面生成失败：${nextWork.coverError}`,
                });
              } else if (nextWork.coverNotice) {
                pendingToasts.push({
                  kind: 'success',
                  text: `《${nextWork.title}》：${nextWork.coverNotice}`,
                });
              } else if (nextWork.coverUrl) {
                pendingToasts.push({
                  kind: 'success',
                  text: `《${nextWork.title}》封面已绘制完成`,
                });
              }
            }
            if (oldWork?.xiaobaoRunning && !nextWork.xiaobaoRunning) {
              const matchedStatus =
                oldWork.xiaobaoRunningRunId &&
                nextWork.xiaobaoLastRunId === oldWork.xiaobaoRunningRunId
                  ? nextWork.xiaobaoLastRunStatus
                  : null;
              if (matchedStatus === 'completed') {
                if ((nextWork.xiaobaoPendingDeleteCount ?? 0) > 0) {
                  pendingToasts.push({
                    kind: 'success',
                    text: `《${nextWork.title}》小豹已完成本轮创作，另有 ${nextWork.xiaobaoPendingDeleteCount} 项删除待你确认`,
                  });
                } else {
                  pendingToasts.push({
                    kind: 'success',
                    text: `《${nextWork.title}》小豹已完成本轮创作`,
                  });
                }
              } else if (matchedStatus === 'stopped') {
                pendingToasts.push({
                  kind: 'success',
                  text: `《${nextWork.title}》小豹已停止创作`,
                });
              } else if (matchedStatus === 'failed') {
                pendingToasts.push({
                  kind: 'error',
                  text: `《${nextWork.title}》小豹本轮创作异常中断，请进入作品查看`,
                });
              } else {
                pendingToasts.push({
                  kind: 'success',
                  text: `《${nextWork.title}》小豹本轮已结束，可进入作品查看结果`,
                });
              }
            }
          }
        }
        setWorks(res.works);
        for (const item of pendingToasts) {
          showToast(item.kind, item.text);
        }
        const nextRunning =
          typeof res.runningXiaobaoTotal === 'number'
            ? res.runningXiaobaoTotal
            : res.works.filter((w) => w.xiaobaoRunning).length;
        setRunningXiaobaoTotal(nextRunning);
        const nextCoverGenEnabled =
          typeof res.coverGenEnabled === 'boolean' ? res.coverGenEnabled : coverGenEnabled;
        if (typeof res.coverGenEnabled === 'boolean') {
          setCoverGenEnabled(res.coverGenEnabled);
        }
        if (!search.trim() && statusFilter === 'all' && workTypeFilter === 'all') {
          setViewCache<WorksCachePayload>(
            'works:default',
            {
              works: res.works,
              coverGenEnabled: nextCoverGenEnabled,
              runningXiaobaoTotal: nextRunning,
            },
            reqToken,
          );
        }
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted || !isViewCacheTokenValid(reqToken)) {
          return;
        }
        if (!silent && myFgSeq === fgSeqRef.current) {
          showToast('error', err instanceof Error ? err.message : '加载作品列表失败');
        }
      } finally {
        if (silent) {
          if (pollAbortRef.current === controller) {
            pollAbortRef.current = null;
          }
          pollInflightRef.current = false;
        } else if (myFgSeq === fgSeqRef.current) {
          if (fgAbortRef.current === controller) {
            fgAbortRef.current = null;
          }
          fgInflightRef.current = false;
          if (isViewCacheTokenValid(reqToken)) {
            setLoading(false);
          }
        }
      }
    },
    [search, statusFilter, workTypeFilter, showToast],
  );

  const prevSearchRef = useRef(search);
  const initialMountSilentHitRef = useRef(Boolean(initialCache));
  useEffect(() => {
    const searchChanged = prevSearchRef.current !== search;
    prevSearchRef.current = search;
    const isDefaultFilter = !search.trim() && statusFilter === 'all' && workTypeFilter === 'all';
    // 仅首次挂载命中同一默认筛选缓存时走静默刷新；后续任意筛选切回全部都立即走前台请求
    const shouldSilentRefresh = initialMountSilentHitRef.current && isDefaultFilter;
    initialMountSilentHitRef.current = false;
    // 仅当搜索框文字变化时防抖 150ms；首屏挂载与筛选按钮点击立刻请求
    if (searchChanged) {
      const timer = setTimeout(() => void loadWorks(false), 150);
      return () => {
        clearTimeout(timer);
        fgAbortRef.current?.abort();
        fgInflightRef.current = false;
      };
    }
    void loadWorks(shouldSilentRefresh);
    return () => {
      fgAbortRef.current?.abort();
      fgInflightRef.current = false;
    };
  }, [loadWorks, search, statusFilter, workTypeFilter]);

  // 书架空闲时预加载封面预览与导入弹窗分包，保证点击弹窗零等待（同步直出跳过 Suspense 300ms 节流）
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void CoverModal.preload().catch(() => {});
      void ImportModal.preload().catch(() => {});
    }, 80);
    return () => window.clearTimeout(timer);
  }, []);

  // 有作品正在后台绘制封面或小豹正在后台创作时 2.5s 串行轻轮询；空闲可见时每 15s 轻量同步且切回前台立刻拉一次
  const hasGeneratingCover = works.some((w) => w.coverGenerating);
  const runningXiaobaoCount = Math.max(
    runningXiaobaoTotal,
    works.filter((w) => w.xiaobaoRunning).length,
  );
  const hasActiveBackgroundTasks = hasGeneratingCover || runningXiaobaoCount > 0;
  useEffect(() => {
    let disposed = false;
    let nextTimer: ReturnType<typeof setTimeout> | null = null;
    const pollIntervalMs = hasActiveBackgroundTasks ? 2500 : 15000;

    const scheduleNext = () => {
      if (disposed || document.hidden) return;
      if (nextTimer) clearTimeout(nextTimer);
      nextTimer = setTimeout(() => {
        nextTimer = null;
        void tick();
      }, pollIntervalMs);
    };

    const tick = async () => {
      if (disposed || document.hidden) return;
      await loadWorks(true);
      scheduleNext();
    };

    scheduleNext();

    const onVisibilityChange = () => {
      if (document.hidden) {
        if (nextTimer) {
          clearTimeout(nextTimer);
          nextTimer = null;
        }
      } else {
        if (nextTimer) {
          clearTimeout(nextTimer);
          nextTimer = null;
        }
        void tick();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      disposed = true;
      if (nextTimer) clearTimeout(nextTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      pollAbortRef.current?.abort();
    };
  }, [hasActiveBackgroundTasks, loadWorks]);

  async function handleStartBackgroundCover(work: WorkSummaryDTO) {
    if (work.coverGenerating) return;
    try {
      await apiFetch<{ ok: boolean; coverGenerating: boolean }>(
        `/api/works/${work.id}/cover/generate`,
        { method: 'POST' },
      );
      setWorks((prev) =>
        prev.map((w) =>
          w.id === work.id ? { ...w, coverGenerating: true, coverError: null } : w,
        ),
      );
      showToast('success', `已开始后台绘制《${work.title}》封面，可放心继续写作`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : '启动封面生成失败');
    }
  }

  async function handleConfirmCreateWork() {
    if (creating) return;
    const prefix = newWorkType === 'short' ? '短篇作品' : '长篇作品';
    const sameTypeCount = works.filter((w) => w.workType === newWorkType).length;
    const title = `${prefix} ${sameTypeCount + 1}`;
    setCreating(true);
    setCreateError('');
    try {
      const res = await apiFetch<{ workId: string }>('/api/works', {
        method: 'POST',
        body: JSON.stringify({
          title,
          workType: newWorkType,
          pov: 'third_person',
          audience: 'female',
          tags: [],
          synopsis: '',
        }),
      });
      setCreateOpen(false);
      onOpenWork(res.workId, 'info');
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : '新建作品失败');
    } finally {
      setCreating(false);
    }
  }

  function requestQuickSubmit(work: WorkSummaryDTO) {
    const runningHint = work.xiaobaoRunning
      ? '提示：小豹当前正在后台创作本书，建议等待本轮完成后再交稿，以免导出半成品。\n\n'
      : '';
    setDialog({
      mode: 'prompt',
      title: `交稿存档《${work.title}》`,
      description: `${runningHint}共 ${work.chapterCount} 章 · ${formatWordCount(work.totalWords)}，将生成整书 TXT / Word 存档。`,
      label: '交稿备注（可选）',
      placeholder: '例如：前十章初稿 / 第一卷定稿',
      defaultValue: '阶段定稿',
      required: false,
      confirmLabel: '确认交稿',
      onSubmit: async (note) => {
        await apiFetch(`/api/submissions/works/${work.id}`, {
          method: 'POST',
          body: JSON.stringify({ note }),
        });
        showToast('success', `《${work.title}》已交稿存档，可前往「交稿中心」下载 TXT 或 Word`);
        void loadWorks();
      },
    });
  }

  function requestDeleteWork(work: WorkSummaryDTO) {
    if (work.xiaobaoRunning) {
      showToast('error', `小豹正在后台创作《${work.title}》，请先进入作品停止后再删除`);
      return;
    }
    setDialog({
      mode: 'confirm',
      danger: true,
      title: `永久删除《${work.title}》？`,
      description: `该作品共 ${work.chapterCount} 章、${formatWordCount(work.totalWords)}。\n删除后将一并清除全部章节、人物与世界观设定、小豹对话记录以及本作品的历史交稿存档文件，且无法恢复。`,
      confirmLabel: '确认永久删除',
      onConfirm: async () => {
        await apiFetch(`/api/works/${work.id}`, { method: 'DELETE' });
        showToast('success', `已删除《${work.title}》`);
        void loadWorks();
      },
    });
  }

  return (
    <div className="flex-1 flex flex-col p-6 sm:p-7 max-w-[1440px] w-full mx-auto">
      {/* 顶部栏 */}
      <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
        <div className="flex items-center gap-4 flex-wrap">
          <h1 className="text-[20px] font-semibold tracking-tight text-ink flex items-center gap-2">
            <BookMarked className="w-5 h-5 text-brand" />
            <span>我的作品</span>
          </h1>
          {runningXiaobaoCount > 0 && (
            <span
              title="小豹可在后台同时为最多 3 部作品持续创作，离开作品页或切书都不会中断"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-brand-border bg-brand-soft text-brand text-[11px] font-medium tabular-nums"
            >
              <Loader2 className="w-3 h-3 animate-spin shrink-0" />
              <span>小豹后台创作中 {runningXiaobaoCount}/3</span>
            </span>
          )}
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-ink-muted absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索作品名称或简介"
              className="w-56 sm:w-64 pl-8.5 pr-3 py-1.5 text-xs bg-paper border border-line rounded-lg text-ink placeholder:text-ink-muted focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15 transition"
            />
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {/* 全部 / 长篇 / 短篇 分段筛选 */}
          <div className="flex items-center p-0.5 rounded-lg bg-subtle border border-line text-xs">
            {([
              ['all', '全部'],
              ['long', '长篇'],
              ['short', '短篇'],
            ] as const).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setWorkTypeFilter(val)}
                className={`px-2.5 py-1 rounded-md luobi-press cursor-pointer ${
                  workTypeFilter === val
                    ? 'bg-paper text-brand font-semibold shadow-xs'
                    : 'text-ink-secondary hover:text-ink'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <CustomSelect
            value={statusFilter}
            onChange={(val) => setStatusFilter(val as 'all' | 'writing' | 'completed')}
            minMenuWidth={112}
            className="py-1.5 bg-paper border-line text-ink-secondary"
            options={[
              { value: 'all', label: '全部状态' },
              { value: 'writing', label: '连载中' },
              { value: 'completed', label: '已完结' },
            ]}
          />

          <button
            type="button"
            onClick={() => {
              setCreateError('');
              setNewWorkType(workTypeFilter === 'short' ? 'short' : 'long');
              setCreateOpen(true);
            }}
            className="px-4 py-1.5 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand flex items-center gap-1.5 shadow-xs luobi-press cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>新建作品</span>
          </button>

          <button
            type="button"
            onClick={() => setImportOpen(true)}
            className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-paper border border-line hover:border-brand-border hover:text-brand text-ink-secondary flex items-center gap-1.5 luobi-press cursor-pointer"
          >
            <FileUp className="w-3.5 h-3.5 text-brand" />
            <span>导入作品</span>
          </button>
        </div>
      </div>

      {toast && (
        <div
          className={`luobi-toast-enter mb-4 px-4 py-2.5 rounded-xl border text-xs flex items-center justify-between gap-3 ${
            toast.type === 'error'
              ? 'bg-red-500/10 border-red-500/25 text-red-600 dark:text-red-300'
              : 'bg-brand-soft border-brand-border text-brand'
          }`}
        >
          <span>{toast.message}</span>
          <div className="flex items-center gap-3 shrink-0">
            {toast.type === 'success' && toast.message.includes('交稿中心') && (
              <button
                type="button"
                onClick={onGoSubmissions}
                className="underline font-medium cursor-pointer"
              >
                去查看
              </button>
            )}
            <button type="button" onClick={() => setToast(null)} className="cursor-pointer">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* 作品卡片网格 */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
        {/* 首卡：新建作品 */}
        <button
          type="button"
          onClick={() => {
            setCreateError('');
            setNewWorkType(workTypeFilter === 'short' ? 'short' : 'long');
            setCreateOpen(true);
          }}
          className="group h-[176px] rounded-xl border border-dashed border-line-strong hover:border-brand bg-surface/75 hover:bg-paper flex flex-col items-center justify-center gap-2 text-ink-secondary hover:text-brand luobi-card-interactive cursor-pointer"
        >
          <div className="w-9 h-9 rounded-full bg-brand-soft text-brand flex items-center justify-center group-hover:scale-110 transition-transform duration-200 ease-out">
            <Plus className="w-4.5 h-4.5 group-hover:rotate-90 transition-transform duration-250 ease-out" />
          </div>
          <span className="text-sm font-medium">新建作品</span>
        </button>

        {loading && works.length === 0 && (
          <div className="col-span-full py-12 text-center text-xs text-ink-muted">
            正在加载作品...
          </div>
        )}

        {works.map((work, idx) => {
          const isBlank = work.totalWords === 0;
          const coverStyle = getCoverStyle(work.id);
          const hasCoverMaterial = Boolean(
            work.hasOutline || work.synopsis.trim() || work.totalWords > 0,
          );
          return (
            <div
              key={work.id}
              onPointerEnter={() => {
                preloadWorkspaceChunk();
                if (work.coverUrl) {
                  prefetchImageUrl(withCoverVariant(work.coverUrl, 'preview'));
                }
              }}
              style={{ animationDelay: `${Math.min(idx, 7) * 26}ms` }}
              className="luobi-stagger-item luobi-card-interactive h-[176px] bg-paper rounded-xl border border-line hover:border-brand-border shadow-card p-3.5 flex gap-3.5 relative group"
            >
              {/* 作品封面：已有大纲或剧情且未生成封面时显示「生成封面」按钮；未写内容时不展示；生成后只展示成品封面 */}
              <div
                onClick={() => {
                  if (work.coverUrl || work.coverGenerating) {
                    setCoverPreviewWorkId(work.id);
                  }
                }}
                title={
                  work.coverUrl
                    ? '点击查看大图与下载封面'
                    : work.coverGenerating
                      ? '正在后台绘制封面，点击查看进度'
                      : hasCoverMaterial
                        ? work.title
                        : '填写大纲、简介或剧情后可生成封面'
                }
                className={`w-[92px] shrink-0 rounded-lg border overflow-hidden relative group/cover text-left ${
                  work.coverUrl
                    ? 'border-line bg-surface cursor-pointer'
                    : `book-cover-spine bg-gradient-to-br flex flex-col justify-between p-2 pl-2.5 ${coverStyle} ${
                        work.coverGenerating ? 'cursor-pointer' : ''
                      }`
                }`}
              >
                {work.coverUrl ? (
                  <>
                    <img
                      src={withCoverVariant(work.coverUrl, 'thumb')}
                      alt={work.title}
                      loading={idx < 12 ? 'eager' : 'lazy'}
                      fetchPriority={idx < 6 ? 'high' : 'auto'}
                      decoding="async"
                      className="w-full h-full object-cover transition-transform duration-300 ease-out group-hover/cover:scale-[1.04]"
                    />
                    {!work.coverGenerating && (
                      <div className="absolute inset-0 bg-black/55 backdrop-blur-[1px] text-white opacity-0 group-hover/cover:opacity-100 transition flex flex-col items-center justify-center gap-1 text-[11px] font-medium">
                        <Eye className="w-4 h-4" />
                        <span>查看封面</span>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <div className="space-y-1.5">
                      <span
                        className={`inline-block text-[9.5px] px-1.5 py-0.5 rounded font-medium ${
                          work.status === 'completed'
                            ? 'bg-emerald-600/90 text-white'
                            : 'bg-white/75 dark:bg-black/30 text-current'
                        }`}
                      >
                        {work.status === 'completed' ? '已完结' : '连载中'}
                      </span>
                      <div className="text-[11px] font-semibold line-clamp-2 leading-snug">
                        {work.title}
                      </div>
                    </div>

                    {!work.coverGenerating && hasCoverMaterial && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleStartBackgroundCover(work);
                        }}
                        className="w-full py-1 px-1.5 rounded-md bg-paper/92 hover:bg-brand-solid text-brand hover:text-on-brand border border-brand-border/80 shadow-xs text-[10px] font-medium flex items-center justify-center gap-1 transition cursor-pointer"
                      >
                        <Sparkles className="w-3 h-3 shrink-0" />
                        <span>生成封面</span>
                      </button>
                    )}
                  </>
                )}

                {work.coverGenerating && (
                  <div className="absolute inset-0 bg-black/55 backdrop-blur-[1px] text-white flex flex-col items-center justify-center gap-1 text-[10.5px] px-1 text-center">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>后台绘制中…</span>
                  </div>
                )}
              </div>

              {/* 信息与操作 */}
              <div className="flex-1 min-w-0 flex flex-col justify-between">
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <h2
                      onClick={() => onOpenWork(work.id, 'content')}
                      className="text-[14.5px] font-semibold text-ink truncate cursor-pointer hover:text-brand transition"
                      title={work.title}
                    >
                      {work.title}
                    </h2>
                    <button
                      type="button"
                      onClick={() => requestDeleteWork(work)}
                      className="opacity-70 sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 text-ink-muted hover:text-red-500 p-0.5 transition cursor-pointer"
                      title="删除作品"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  <div className="flex items-center gap-1.5 mt-1.5 flex-wrap text-[10.5px] text-ink-muted">
                    <span className="px-1.5 py-0.5 rounded bg-brand-soft text-brand font-medium">
                      {work.workType === 'short' ? '短篇' : '长篇'}
                    </span>
                    <span className="px-1.5 py-0.5 rounded bg-subtle text-ink-secondary">
                      {work.audience === 'male' ? '男频' : work.audience === 'female' ? '女频' : '全频'}
                    </span>
                    {work.tags[0] && !work.xiaobaoRunning && (
                      <span className="px-1.5 py-0.5 rounded bg-subtle text-ink-secondary truncate max-w-[68px]">
                        {work.tags[0]}
                      </span>
                    )}
                    <span className="tabular-nums">{work.chapterCount} 章</span>
                  </div>

                  {(work.xiaobaoRunning || (work.xiaobaoPendingDeleteCount ?? 0) > 0) && (
                    <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                      {work.xiaobaoRunning && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-brand-soft border border-brand-border/70 text-brand text-[10.5px] font-medium">
                          <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                          <span>小豹创作中</span>
                        </span>
                      )}
                      {(work.xiaobaoPendingDeleteCount ?? 0) > 0 && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-amber-500/12 border border-amber-500/35 text-amber-700 dark:text-amber-300 text-[10.5px] font-medium">
                          <AlertTriangle className="w-3 h-3 shrink-0" />
                          <span>待确认删除</span>
                        </span>
                      )}
                    </div>
                  )}
                </div>

                <div>
                  <div className="flex items-baseline justify-between mb-2.5 tabular-nums">
                    <span className="text-[15px] font-semibold text-ink">
                      {formatWordCount(work.totalWords, true)}
                    </span>
                    <span className="text-[10.5px] text-ink-muted">
                      {new Date(work.updatedAt).toLocaleString('zh-CN', {
                        month: '2-digit',
                        day: '2-digit',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => requestQuickSubmit(work)}
                      className="py-1.5 text-xs rounded-lg border border-line text-ink-secondary hover:border-brand-border hover:text-brand flex items-center justify-center gap-1 luobi-press cursor-pointer"
                    >
                      <Send className="w-3 h-3" />
                      <span>交稿</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        onOpenWork(work.id, 'content', {
                          openXiaobao: Boolean(
                            work.xiaobaoRunning || (work.xiaobaoPendingDeleteCount ?? 0) > 0,
                          ),
                        })
                      }
                      className="py-1.5 text-xs font-medium rounded-lg bg-brand-soft text-brand hover:bg-brand-solid hover:text-on-brand luobi-press cursor-pointer"
                    >
                      {work.xiaobaoRunning ? '查看进度' : isBlank ? '开始写作' : '继续写作'}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* 新建作品弹窗：先选长篇创作 / 短篇创作，确认后直入作品详情配置标签与信息 */}
      {createOpen && (
        <ModalPortal>
          <div
            className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
            onClick={() => !creating && setCreateOpen(false)}
          >
            <div
              className="luobi-modal-enter bg-paper text-ink rounded-2xl border border-line shadow-2xl w-full max-w-[640px] max-h-[90vh] overflow-y-auto p-6 sm:p-7 space-y-5"
              onClick={(e) => e.stopPropagation()}
            >
            <div className="relative flex items-center justify-center">
              <h3 className="text-base font-semibold">新建作品</h3>
              <button
                type="button"
                onClick={() => !creating && setCreateOpen(false)}
                className="absolute right-0 text-ink-muted hover:text-ink transition cursor-pointer"
                title="关闭"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {([
                {
                  type: 'long' as const,
                  title: '长篇创作',
                  desc: '多卷章节连载',
                  icon: <BookOpen className="w-5 h-5" />,
                },
                {
                  type: 'short' as const,
                  title: '短篇创作',
                  desc: '单篇快速成稿',
                  icon: <FileText className="w-5 h-5" />,
                },
              ]).map((card) => {
                const selected = newWorkType === card.type;
                return (
                  <button
                    key={card.type}
                    type="button"
                    onClick={() => setNewWorkType(card.type)}
                    className={`rounded-2xl border p-5 text-center space-y-2.5 transition cursor-pointer ${
                      selected
                        ? 'border-brand bg-brand-soft/35 ring-2 ring-brand/15'
                        : 'border-line bg-surface/40 hover:border-brand-border hover:bg-surface'
                    }`}
                  >
                    <div
                      className={`w-11 h-11 mx-auto rounded-full flex items-center justify-center transition ${
                        selected
                          ? 'bg-brand-soft text-brand'
                          : 'bg-subtle text-ink-secondary'
                      }`}
                    >
                      {card.icon}
                    </div>
                    <div className="text-[15px] font-semibold text-ink">{card.title}</div>
                    <p className="text-xs text-ink-muted">{card.desc}</p>
                  </button>
                );
              })}
            </div>

            {createError && (
              <div className="text-xs text-red-600 dark:text-red-300 bg-red-500/10 border border-red-500/25 rounded-lg px-3 py-2">
                {createError}
              </div>
            )}

            <div className="flex items-center justify-center gap-3 pt-1">
              <button
                type="button"
                disabled={creating}
                onClick={() => setCreateOpen(false)}
                className="px-6 py-2 text-xs font-medium rounded-lg bg-subtle hover:bg-line text-ink-secondary transition cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                disabled={creating}
                onClick={() => void handleConfirmCreateWork()}
                className="px-7 py-2 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand disabled:opacity-50 transition cursor-pointer shadow-xs"
              >
                {creating ? '创建中...' : '确认'}
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {coverPreviewWork && (
        <ErrorBoundary
          level="section"
          title="封面预览弹窗加载异常"
          onDismiss={() => setCoverPreviewWorkId(null)}
        >
          <Suspense fallback={null}>
            <CoverModal
              workId={coverPreviewWork.id}
              workTitle={coverPreviewWork.title}
              coverUrl={coverPreviewWork.coverUrl}
              coverGenerating={coverPreviewWork.coverGenerating}
              coverError={coverPreviewWork.coverError}
              coverNotice={coverPreviewWork.coverNotice}
              coverGenEnabled={coverGenEnabled}
              onClose={() => setCoverPreviewWorkId(null)}
              onGenerationStarted={() => {
                setWorks((prev) =>
                  prev.map((w) =>
                    w.id === coverPreviewWork.id
                      ? { ...w, coverGenerating: true, coverError: null }
                      : w,
                  ),
                );
              }}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {importOpen && (
        <ErrorBoundary
          level="section"
          title="导入弹窗加载异常"
          onDismiss={() => setImportOpen(false)}
        >
          <Suspense fallback={null}>
            <ImportModal
              onClose={() => setImportOpen(false)}
              onImported={(workId) => {
                setImportOpen(false);
                onOpenWork(workId, 'content');
              }}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      <DialogModal config={dialog} onClose={() => setDialog(null)} />
    </div>
  );
}
