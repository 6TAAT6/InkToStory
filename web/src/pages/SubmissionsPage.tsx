import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Download, FileText, RefreshCw, Send } from 'lucide-react';
import { formatWordCount, type SubmissionDTO, type SubmissionStatus } from '@luobi/shared';
import { apiFetch, isAbortError } from '../lib/api';
import {
  getViewCache,
  getViewCacheToken,
  isViewCacheTokenValid,
  setViewCache,
} from '../lib/view-cache';

const STATUS_BADGE: Record<SubmissionStatus, { label: string; dot: string; text: string }> = {
  local_archived: { label: '已存档', dot: 'bg-brand', text: 'text-brand' },
  pushing: { label: '推送中', dot: 'bg-amber-500', text: 'text-amber-700 dark:text-amber-300' },
  submitted: { label: '已提交审稿', dot: 'bg-sky-500', text: 'text-sky-700 dark:text-sky-300' },
  approved: { label: '审稿通过', dot: 'bg-emerald-500', text: 'text-emerald-700 dark:text-emerald-300' },
  rejected: { label: '已退回修改', dot: 'bg-red-500', text: 'text-red-600 dark:text-red-300' },
  failed: {
    label: '同步审稿系统失败（本地稿件已保存）',
    dot: 'bg-orange-500',
    text: 'text-orange-700 dark:text-orange-300',
  },
};

export function SubmissionsPage() {
  const cachedItems = getViewCache<SubmissionDTO[]>('submissions:all', 120_000);
  const [items, setItems] = useState<SubmissionDTO[]>(() => cachedItems ?? []);
  const [loading, setLoading] = useState(() => !cachedItems);
  const [error, setError] = useState('');

  const loadAbortRef = useRef<AbortController | null>(null);
  const loadSeqRef = useRef(0);

  const load = useCallback(async (silent = false) => {
    const reqToken = getViewCacheToken();
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const mySeq = ++loadSeqRef.current;
    if (!silent) setLoading(true);
    setError('');
    try {
      const res = await apiFetch<{ submissions: SubmissionDTO[] }>('/api/submissions', {
        signal: controller.signal,
      });
      if (
        controller.signal.aborted ||
        loadSeqRef.current !== mySeq ||
        !isViewCacheTokenValid(reqToken)
      ) {
        return;
      }
      setItems(res.submissions);
      setViewCache('submissions:all', res.submissions, reqToken);
    } catch (err) {
      if (
        isAbortError(err) ||
        controller.signal.aborted ||
        loadSeqRef.current !== mySeq ||
        !isViewCacheTokenValid(reqToken)
      ) {
        return;
      }
      setError(err instanceof Error ? err.message : '加载交稿记录失败');
    } finally {
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
      }
      if (
        !silent &&
        !controller.signal.aborted &&
        loadSeqRef.current === mySeq &&
        isViewCacheTokenValid(reqToken)
      ) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void load(Boolean(getViewCache<SubmissionDTO[]>('submissions:all', 120_000)));
    return () => {
      loadAbortRef.current?.abort();
    };
  }, [load]);

  return (
    <div className="flex-1 p-6 sm:p-7 max-w-[1200px] w-full mx-auto space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-semibold tracking-tight text-ink flex items-center gap-2">
            <Send className="w-5 h-5 text-brand" />
            <span>交稿中心</span>
          </h1>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="px-3.5 py-1.5 text-xs rounded-lg bg-paper border border-line text-ink-secondary hover:border-brand-border hover:text-ink flex items-center gap-1.5 transition cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>刷新记录</span>
        </button>
      </div>

      {error && (
        <div className="px-4 py-2.5 rounded-xl bg-red-500/10 border border-red-500/25 text-xs text-red-600 dark:text-red-300">
          {error}
        </div>
      )}

      {loading ? (
        <div className="text-xs text-ink-muted py-12 text-center">加载交稿记录...</div>
      ) : items.length === 0 ? (
        <div className="bg-paper rounded-xl border border-dashed border-line-strong py-16 text-center space-y-2 shadow-card">
          <FileText className="w-8 h-8 text-brand/40 mx-auto" />
          <p className="text-sm text-ink-secondary font-medium">还没有交稿记录</p>
          <p className="text-xs text-ink-muted">
            在作品卡片或写作台点击「交稿」即可生成存档
          </p>
        </div>
      ) : (
        <div className="bg-paper rounded-xl border border-line shadow-card overflow-x-auto">
          <table className="w-full min-w-[640px] text-left border-collapse">
            <thead>
              <tr className="bg-surface border-b border-line text-[11.5px] text-ink-muted">
                <th className="py-3 px-4 font-medium">作品与版本</th>
                <th className="py-3 px-4 font-medium">规模</th>
                <th className="py-3 px-4 font-medium">状态与说明</th>
                <th className="py-3 px-4 font-medium">交稿时间</th>
                <th className="py-3 px-4 font-medium text-right">下载整书</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line text-xs">
              {items.map((sub) => {
                const badge = STATUS_BADGE[sub.status] || STATUS_BADGE.local_archived;
                return (
                  <tr key={sub.id} className="hover:bg-surface/80 transition">
                    <td className="py-3 px-4">
                      <div className="font-semibold text-ink">{sub.workTitle}</div>
                      <div className="text-[11px] text-ink-muted mt-0.5 tabular-nums">
                        版本 {sub.versionLabel}
                        {sub.note ? ` · ${sub.note}` : ''}
                      </div>
                    </td>
                    <td className="py-3 px-4 text-ink-secondary whitespace-nowrap tabular-nums">
                      <div>{formatWordCount(sub.wordCount)}</div>
                      <div className="text-[11px] text-ink-muted">{sub.chapterCount} 章</div>
                    </td>
                    <td className="py-3 px-4">
                      <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${badge.text}`}>
                        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${badge.dot}`} />
                        <span>{badge.label}</span>
                      </span>
                      {sub.externalMessage && (
                        <div className="text-[11px] text-ink-muted mt-1 max-w-xs">
                          {sub.externalMessage}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 text-ink-secondary whitespace-nowrap tabular-nums">
                      {new Date(sub.createdAt).toLocaleString('zh-CN')}
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <div className="inline-flex gap-2">
                        {sub.hasTxtExport && (
                          <a
                            href={`/api/submissions/${sub.id}/download/txt`}
                            className="px-2.5 py-1.5 rounded-lg border border-line-strong text-ink-secondary hover:border-brand-border hover:text-brand inline-flex items-center gap-1 transition"
                          >
                            <Download className="w-3 h-3" />
                            <span>TXT</span>
                          </a>
                        )}
                        {sub.hasDocxExport && (
                          <a
                            href={`/api/submissions/${sub.id}/download/docx`}
                            className="px-2.5 py-1.5 rounded-lg bg-brand-soft text-brand hover:bg-brand-solid hover:text-on-brand inline-flex items-center gap-1 transition"
                          >
                            <Download className="w-3 h-3" />
                            <span>Word</span>
                          </a>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
