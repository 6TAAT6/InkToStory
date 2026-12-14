import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  BookmarkCheck,
  Brain,
  Lock,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import type {
  ChapterMemoryDTO,
  ChapterSummaryDTO,
  ForeshadowingDTO,
  MemoryQueueStatsDTO,
  VolumeMemoryDTO,
} from '@luobi/shared';
import { apiFetch, isAbortError } from '../lib/api';
import { DialogModal, type DialogConfig } from './DialogModal';
import { ModalPortal } from './ModalPortal';

interface MemoryDrawerProps {
  workId: string;
  chapters: ChapterSummaryDTO[];
  darkMode?: boolean;
  refreshToken?: number;
  onClose: () => void;
}

export function MemoryDrawer({
  workId,
  chapters,
  refreshToken = 0,
  onClose,
}: MemoryDrawerProps) {
  const [tab, setTab] = useState<'chapters' | 'volumes' | 'hooks'>('chapters');
  const [chapterMemories, setChapterMemories] = useState<ChapterMemoryDTO[]>([]);
  const [volumeMemories, setVolumeMemories] = useState<VolumeMemoryDTO[]>([]);
  const [hooks, setHooks] = useState<ForeshadowingDTO[]>([]);
  const [queue, setQueue] = useState<MemoryQueueStatsDTO>({
    pending: 0,
    running: 0,
    failed: 0,
    paused: false,
  });
  const [lastError, setLastError] = useState<string | null>(null);
  const [failedChapterTitles, setFailedChapterTitles] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [retrying, setRetrying] = useState(false);
  const [extractingAll, setExtractingAll] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editSummary, setEditSummary] = useState('');
  const [newHookTitle, setNewHookTitle] = useState('');
  const [newHookDetail, setNewHookDetail] = useState('');
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [dialog, setDialog] = useState<DialogConfig | null>(null);

  const fgAbortRef = useRef<AbortController | null>(null);
  const fgSeqRef = useRef(0);
  const fgInflightRef = useRef(false);
  const pollAbortRef = useRef<AbortController | null>(null);
  const pollInflightRef = useRef(false);
  const pendingSilentRefreshRef = useRef(false);
  const boundWorkIdRef = useRef(workId);
  boundWorkIdRef.current = workId;

  const load = useCallback(
    async (silent = false) => {
      // 静默轮询绝不取消前台加载或上一轮未完成轮询，但记下待补刷标记待当前查询结束后立刻补拉
      if (silent && (fgInflightRef.current || pollInflightRef.current)) {
        pendingSilentRefreshRef.current = true;
        return;
      }

      const reqWorkId = workId;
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
        const res = await apiFetch<{
          chapterMemories: ChapterMemoryDTO[];
          volumeMemories: VolumeMemoryDTO[];
          foreshadowings: ForeshadowingDTO[];
          queue: MemoryQueueStatsDTO;
          lastError?: string | null;
          failedChapterTitles?: string[];
        }>(`/api/memory/${reqWorkId}`, { signal: controller.signal });
        if (controller.signal.aborted || boundWorkIdRef.current !== reqWorkId) return;
        if (!silent && myFgSeq !== fgSeqRef.current) return;
        setChapterMemories(res.chapterMemories);
        setVolumeMemories(res.volumeMemories);
        setHooks(res.foreshadowings);
        setQueue(res.queue);
        setLastError(res.lastError ?? null);
        setFailedChapterTitles(res.failedChapterTitles ?? []);
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) return;
        if (!silent && myFgSeq === fgSeqRef.current) {
          setNotice({
            type: 'error',
            message: err instanceof Error ? err.message : '加载长篇记忆失败',
          });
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
          setLoading(false);
        }
        if (
          pendingSilentRefreshRef.current &&
          !fgInflightRef.current &&
          !pollInflightRef.current &&
          boundWorkIdRef.current === reqWorkId
        ) {
          pendingSilentRefreshRef.current = false;
          void load(true);
        }
      }
    },
    [workId],
  );

  useEffect(() => {
    void load(false);
    return () => {
      fgAbortRef.current?.abort();
    };
  }, [load]);

  useEffect(() => {
    if (refreshToken > 0) {
      void load(true);
    }
  }, [refreshToken, load]);

  // 后台有待整理或正在整理的章节时串行轻轮询（完成后再排下一轮，隐藏暂停、切回立即补检）
  useEffect(() => {
    if (queue.paused || (queue.pending === 0 && queue.running === 0)) return;
    let disposed = false;
    let nextTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleNext = () => {
      if (disposed || document.hidden) return;
      if (nextTimer) clearTimeout(nextTimer);
      nextTimer = setTimeout(() => {
        nextTimer = null;
        void tick();
      }, 2500);
    };

    const tick = async () => {
      if (disposed || document.hidden) return;
      await load(true);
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
  }, [queue.paused, queue.pending, queue.running, load]);

  async function toggleQueue() {
    try {
      const res = await apiFetch<{ queue: MemoryQueueStatsDTO }>(
        `/api/memory/${workId}/queue/toggle`,
        { method: 'POST' },
      );
      setQueue(res.queue);
      setNotice({
        type: 'success',
        message: res.queue.paused ? '已暂停本作品的自动记忆整理' : '已恢复本作品的自动记忆整理',
      });
    } catch (err) {
      setNotice({
        type: 'error',
        message: err instanceof Error ? err.message : '切换状态失败',
      });
    }
  }

  async function retryFailedJobs() {
    setRetrying(true);
    try {
      const res = await apiFetch<{ queue: MemoryQueueStatsDTO }>(
        `/api/memory/${workId}/queue/retry-failed`,
        { method: 'POST' },
      );
      setQueue(res.queue);
      setLastError(null);
      setFailedChapterTitles([]);
      setNotice({ type: 'success', message: '已重新安排失败章节进入后台整理' });
      void load();
    } catch (err) {
      setNotice({
        type: 'error',
        message: err instanceof Error ? err.message : '重试失败',
      });
    } finally {
      setRetrying(false);
    }
  }

  async function saveChapterMemory(mem: ChapterMemoryDTO, summaryText: string, isLocked: boolean) {
    try {
      await apiFetch(`/api/memory/${workId}/chapters/${mem.chapterId}`, {
        method: 'PUT',
        body: JSON.stringify({ summaryText, isLocked }),
      });
      setEditingId(null);
      setNotice({ type: 'success', message: '章节摘要已保存' });
      void load();
    } catch (err) {
      setNotice({
        type: 'error',
        message: err instanceof Error ? err.message : '保存摘要失败',
      });
    }
  }

  async function triggerExtractAll() {
    setExtractingAll(true);
    try {
      const res = await apiFetch<{ enqueuedCount: number; queue: MemoryQueueStatsDTO }>(
        `/api/memory/${workId}/extract-all`,
        { method: 'POST' },
      );
      setQueue(res.queue);
      setLastError(null);
      setFailedChapterTitles([]);
      setNotice({
        type: 'success',
        message:
          res.enqueuedCount > 0
            ? `已安排 ${res.enqueuedCount} 篇章节进入后台整理，完成后会自动刷新`
            : '所有满 50 字的章节均已有最新摘要',
      });
      void load(true);
    } catch (err) {
      setNotice({
        type: 'error',
        message: err instanceof Error ? err.message : '安排整理失败',
      });
    } finally {
      setExtractingAll(false);
    }
  }

  async function triggerExtractChapter(chapterId: string, title: string) {
    try {
      const res = await apiFetch<{ queue: MemoryQueueStatsDTO }>(
        `/api/memory/${workId}/chapters/${chapterId}/extract`,
        { method: 'POST' },
      );
      setQueue(res.queue);
      setNotice({
        type: 'success',
        message: `已安排重新提取《${title}》的摘要，完成后会自动刷新`,
      });
      void load(true);
    } catch (err) {
      setNotice({
        type: 'error',
        message: err instanceof Error ? err.message : '安排整理失败',
      });
    }
  }

  async function addHook(e: React.FormEvent) {
    e.preventDefault();
    if (!newHookTitle.trim()) return;
    try {
      await apiFetch(`/api/memory/${workId}/foreshadowings`, {
        method: 'POST',
        body: JSON.stringify({
          title: newHookTitle.trim(),
          detail: newHookDetail.trim(),
          status: 'open',
        }),
      });
      setNewHookTitle('');
      setNewHookDetail('');
      setNotice({ type: 'success', message: '已记入伏笔清单' });
      void load();
    } catch (err) {
      setNotice({
        type: 'error',
        message: err instanceof Error ? err.message : '添加伏笔失败',
      });
    }
  }

  function requestDeleteHook(hook: ForeshadowingDTO) {
    setDialog({
      mode: 'confirm',
      danger: true,
      title: `删除伏笔「${hook.title}」？`,
      description: '删除后该伏笔将不再提醒小豹关注，确定删除吗？',
      confirmLabel: '确认删除',
      onConfirm: async () => {
        await apiFetch(`/api/memory/${workId}/foreshadowings/${hook.id}`, {
          method: 'DELETE',
        });
        void load();
      },
    });
  }

  const statusText = queue.paused
    ? '已暂停（仅本作品）'
    : queue.running > 0 || queue.pending > 0
      ? `后台整理中（待整理 ${queue.pending} 章 · 进行中 ${queue.running} 章）`
      : '空闲';

  return (
    <ModalPortal>
      <div
        className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex justify-end"
        onClick={onClose}
      >
      <div
        className="luobi-drawer-enter w-full max-w-xl h-full shadow-2xl border-l border-line bg-paper text-ink flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-line flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold flex items-center gap-1.5">
              <Brain className="w-4 h-4 text-ai-accent" />
              <span>长篇记忆与伏笔本</span>
            </h3>
            <p className="text-[11px] mt-0.5 text-ink-muted">
              小豹写长篇时会自动参考这些摘要和未回收伏笔；锁定后系统不会自动改动
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-ink-muted hover:text-ink cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* 本作品自动整理状态栏 */}
        <div className="px-5 py-2.5 border-b border-line bg-surface flex flex-wrap items-center justify-between gap-2 text-xs text-ink-secondary">
          <div className="flex items-center gap-2 flex-wrap tabular-nums">
            <span>
              自动整理状态：<strong className="text-ink font-medium">{statusText}</strong>
            </span>
            {queue.failed > 0 && (
              <span className="text-red-500 font-medium">· 失败 {queue.failed} 章</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {queue.failed > 0 && (
              <button
                type="button"
                disabled={retrying}
                onClick={() => void retryFailedJobs()}
                className="px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white text-[11px] flex items-center gap-1 disabled:opacity-50 cursor-pointer"
              >
                <RotateCw className={`w-3 h-3 ${retrying ? 'animate-spin' : ''}`} />
                <span>重试失败任务</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void toggleQueue()}
              className="px-2.5 py-1 rounded-lg border border-line-strong bg-paper text-ink-secondary hover:text-ink text-[11px] flex items-center gap-1 cursor-pointer"
            >
              {queue.paused ? (
                <Play className="w-3 h-3 text-emerald-500" />
              ) : (
                <Pause className="w-3 h-3 text-amber-500" />
              )}
              <span>{queue.paused ? '继续自动整理' : '暂停自动整理'}</span>
            </button>
            <button
              type="button"
              onClick={() => void load()}
              className="p-1.5 rounded-lg border border-line-strong bg-paper text-ink-secondary hover:text-ink cursor-pointer"
              title="刷新"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* 失败原因展示（明确列出未同步成功的章节名称） */}
        {queue.failed > 0 && (lastError || failedChapterTitles.length > 0) && (
          <div className="px-5 py-2 bg-red-500/10 border-b border-red-500/25 text-xs text-red-600 dark:text-red-300 flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <div className="min-w-0 break-words space-y-0.5">
              {failedChapterTitles.length > 0 && (
                <div className="font-medium">
                  待重试章节：
                  {failedChapterTitles.slice(0, 3).map((t) => `《${t}》`).join('、')}
                  {failedChapterTitles.length > 3 ? ` 等 ${failedChapterTitles.length} 章` : ''}
                </div>
              )}
              {lastError && <div>最近一次整理失败原因：{lastError}</div>}
            </div>
          </div>
        )}

        {notice && (
          <div
            className={`px-5 py-2 text-xs flex justify-between items-center ${
              notice.type === 'error'
                ? 'bg-red-500/12 text-red-600 dark:text-red-300'
                : 'bg-brand-soft text-brand'
            }`}
          >
            <span>{notice.message}</span>
            <button type="button" onClick={() => setNotice(null)} className="cursor-pointer">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* 标签栏 */}
        <div className="px-5 pt-3 flex gap-4 border-b border-line">
          {([
            ['chapters', `章节摘要 (${chapterMemories.length})`],
            ['volumes', `分卷汇总 (${volumeMemories.length})`],
            ['hooks', `伏笔清单 (${hooks.filter((h) => h.status === 'open').length} 未回收)`],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`pb-2.5 px-1 text-xs font-medium border-b-2 transition cursor-pointer tabular-nums ${
                tab === key
                  ? 'border-brand text-brand'
                  : 'border-transparent text-ink-secondary hover:text-ink'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-3">
          {tab === 'chapters' && (() => {
            const eligibleChapters = chapters.filter((c) => c.wordCount >= 50);
            const memoryIds = new Set(chapterMemories.map((m) => m.chapterId));
            const coveredEligibleCount = eligibleChapters.filter((c) => memoryIds.has(c.id)).length;
            const hasPendingOrMissing =
              eligibleChapters.length > 0 &&
              (coveredEligibleCount < eligibleChapters.length || queue.failed > 0);
            return (
            <>
              {eligibleChapters.length > 0 && (
                <div className="text-[11px] border border-line bg-surface text-ink-secondary rounded-xl p-3 flex items-center justify-between gap-2">
                  <span>
                    已有 <strong className="text-ink tabular-nums">{coveredEligibleCount}/{eligibleChapters.length}</strong> 篇满 50 字章节生成摘要（共 {chapters.length} 章，正文保存后自动整理）。
                  </span>
                  <button
                    type="button"
                    disabled={extractingAll}
                    onClick={() => void triggerExtractAll()}
                    className="px-2.5 py-1 rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand disabled:opacity-50 shrink-0 cursor-pointer transition"
                  >
                    {extractingAll
                      ? '安排中...'
                      : hasPendingOrMissing
                        ? '一键整理全部'
                        : '检查并补全'}
                  </button>
                </div>
              )}

              {chapterMemories.length === 0 ? (
                <p className="text-xs text-ink-muted text-center py-10 leading-relaxed">
                  {queue.running > 0 || queue.pending > 0
                    ? '正在后台整理章节记忆，请稍候片刻，完成后会自动显示…'
                    : '还没有章节摘要。写满 50 字保存或导入作品后会自动整理；也可点击上方「一键整理全部」立即提取。'}
                </p>
              ) : (
                chapterMemories.map((m) => (
                  <div key={m.id} className="border border-line bg-surface rounded-xl p-3.5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-ink">{m.chapterTitle}</span>
                      <div className="flex items-center gap-1.5">
                        {!m.isLocked && (
                          <button
                            type="button"
                            onClick={() =>
                              void triggerExtractChapter(m.chapterId, m.chapterTitle || '当前章节')
                            }
                            className="px-2 py-0.5 rounded text-[11px] border border-line-strong bg-paper text-ink-secondary hover:text-brand hover:border-brand-border cursor-pointer transition"
                            title="按最新正文重新提取本章记忆"
                          >
                            重新提取
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void saveChapterMemory(m, m.summaryText, !m.isLocked)}
                          className={`px-2 py-0.5 rounded text-[11px] flex items-center gap-1 cursor-pointer ${
                            m.isLocked
                              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30'
                              : 'border border-line-strong bg-paper text-ink-secondary hover:text-ink'
                          }`}
                          title="锁定后系统不会自动覆盖此条摘要"
                        >
                          {m.isLocked ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
                          <span>{m.isLocked ? '已锁定' : '自动更新'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingId(m.id);
                            setEditSummary(m.summaryText);
                          }}
                          className="px-2 py-0.5 rounded text-[11px] border border-line-strong bg-paper text-ink-secondary hover:text-ink cursor-pointer"
                        >
                          编辑
                        </button>
                      </div>
                    </div>

                    {editingId === m.id ? (
                      <div className="space-y-2">
                        <textarea
                          rows={4}
                          value={editSummary}
                          onChange={(e) => setEditSummary(e.target.value)}
                          className="w-full p-2 text-xs bg-paper border border-brand rounded-lg text-ink focus:outline-none focus:ring-2 focus:ring-brand/15"
                        />
                        <div className="flex justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setEditingId(null)}
                            className="px-2.5 py-1 text-[11px] rounded border border-line-strong bg-paper text-ink-secondary cursor-pointer"
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            onClick={() => void saveChapterMemory(m, editSummary, true)}
                            className="px-3 py-1 text-[11px] rounded bg-brand-solid hover:bg-brand-solid-hover text-on-brand cursor-pointer"
                          >
                            保存并锁定
                          </button>
                        </div>
                      </div>
                    ) : (
                      <p className="text-xs leading-relaxed whitespace-pre-wrap text-ink-secondary">
                        {m.summaryText || '暂无摘要内容'}
                      </p>
                    )}

                    {m.keyFacts.length > 0 && (
                      <div className="text-[11px] text-ink-secondary">
                        <span className="font-medium text-ink">关键事实：</span>
                        {m.keyFacts.join('；')}
                      </div>
                    )}
                    {m.characterChanges.length > 0 && (
                      <div className="text-[11px] text-ink-secondary">
                        <span className="font-medium text-ink">人物状态变化：</span>
                        {m.characterChanges.map((c) => `${c.name}（${c.change}）`).join('；')}
                      </div>
                    )}
                  </div>
                ))
              )}
            </>
            );
          })()}

          {tab === 'volumes' &&
            (volumeMemories.length === 0 ? (
              <p className="text-xs text-ink-muted text-center py-10">
                随着章节摘要积累，系统会自动归并各卷阶段汇总。
              </p>
            ) : (
              volumeMemories.map((vm) => (
                <div key={vm.id} className="border border-line bg-surface rounded-xl p-3.5 space-y-1.5">
                  <div className="text-xs font-semibold text-ink">{vm.volumeTitle}</div>
                  <p className="text-xs leading-relaxed whitespace-pre-wrap text-ink-secondary">
                    {vm.summaryText || '暂无分卷汇总'}
                  </p>
                </div>
              ))
            ))}

          {tab === 'hooks' && (
            <div className="space-y-4">
              <form onSubmit={addHook} className="border border-line bg-surface rounded-xl p-3 space-y-2">
                <input
                  type="text"
                  required
                  value={newHookTitle}
                  onChange={(e) => setNewHookTitle(e.target.value)}
                  placeholder="新增伏笔标题（例如：后院枯井银箱去向）"
                  className="w-full px-2.5 py-1.5 text-xs bg-paper border border-line-strong rounded-lg text-ink placeholder:text-ink-muted focus:outline-none focus:border-brand"
                />
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={newHookDetail}
                    onChange={(e) => setNewHookDetail(e.target.value)}
                    placeholder="补充线索说明（可选）"
                    className="flex-1 px-2.5 py-1.5 text-xs bg-paper border border-line-strong rounded-lg text-ink placeholder:text-ink-muted focus:outline-none focus:border-brand"
                  />
                  <button
                    type="submit"
                    className="px-3 py-1.5 text-xs rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand flex items-center gap-1 shrink-0 transition cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>记录伏笔</span>
                  </button>
                </div>
              </form>

              {hooks.length === 0 ? (
                <p className="text-xs text-ink-muted text-center py-8">暂无记录的伏笔线索。</p>
              ) : (
                hooks.map((h) => (
                  <div
                    key={h.id}
                    className="border border-line bg-surface rounded-xl p-3 flex items-start justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span
                          className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                            h.status === 'resolved'
                              ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300'
                              : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          }`}
                        >
                          {h.status === 'resolved' ? '已回收' : '未回收'}
                        </span>
                        <span className="text-xs font-semibold text-ink">{h.title}</span>
                      </div>
                      {h.detail && (
                        <p className="text-[11px] mt-1 text-ink-secondary">
                          {h.detail}
                        </p>
                      )}
                      {h.plantedChapterTitle && (
                        <p className="text-[10px] text-ink-muted mt-1">
                          埋设于：{h.plantedChapterTitle}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={async () => {
                          await apiFetch(`/api/memory/${workId}/foreshadowings/${h.id}`, {
                            method: 'PATCH',
                            body: JSON.stringify({
                              status: h.status === 'resolved' ? 'open' : 'resolved',
                            }),
                          });
                          void load();
                        }}
                        className="px-2 py-1 text-[11px] rounded border border-line-strong bg-paper text-ink-secondary hover:border-brand-border hover:text-brand flex items-center gap-1 transition cursor-pointer"
                      >
                        <BookmarkCheck className="w-3 h-3" />
                        <span>{h.status === 'resolved' ? '标为未回收' : '标为已回收'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => requestDeleteHook(h)}
                        className="p-1 text-ink-muted hover:text-red-500 cursor-pointer"
                        title="删除伏笔"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>

      <DialogModal config={dialog} onClose={() => setDialog(null)} />
    </div>
    </ModalPortal>
  );
}
