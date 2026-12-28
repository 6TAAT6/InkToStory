import React, { useState } from 'react';
import { Download, Image as ImageIcon, Loader2, RefreshCw, Sparkles, X } from 'lucide-react';
import { apiFetch, withCoverVariant } from '../lib/api';
import { ModalPortal } from './ModalPortal';

interface CoverModalProps {
  workId: string;
  workTitle: string;
  coverUrl: string | null;
  coverGenerating?: boolean;
  coverError?: string | null;
  coverNotice?: string | null;
  coverGenEnabled?: boolean;
  onClose: () => void;
  onGenerationStarted: () => void;
}

function isSafeCoverApiPath(url: string): boolean {
  return /^\/api\/works\/[^/?#]+\/cover(?:\?[^#]*)?$/.test(url);
}

export function CoverModal({
  workId,
  workTitle,
  coverUrl,
  coverGenerating = false,
  coverError = null,
  coverNotice = null,
  coverGenEnabled = true,
  onClose,
  onGenerationStarted,
}: CoverModalProps) {
  const [starting, setStarting] = useState(false);
  const [localError, setLocalError] = useState('');

  const isBusy = starting || coverGenerating;
  const displayError = localError || (!isBusy ? coverError : null);

  async function handleStartGenerate() {
    if (isBusy) return;
    setStarting(true);
    setLocalError('');
    try {
      await apiFetch<{ ok: boolean; coverGenerating: boolean }>(
        `/api/works/${workId}/cover/generate`,
        { method: 'POST' },
      );
      onGenerationStarted();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : '启动封面生成失败，请检查生图接口配置');
    } finally {
      setStarting(false);
    }
  }

  function handleDownload() {
    if (!coverUrl || !isSafeCoverApiPath(coverUrl)) return;
    const sep = coverUrl.includes('?') ? '&' : '?';
    const a = document.createElement('a');
    a.href = `${coverUrl}${sep}download=1`;
    a.download = `${workTitle}-封面.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  return (
    <ModalPortal>
      <div
        className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] flex items-center justify-center p-4"
        onClick={onClose}
      >
        <div
          className="luobi-modal-enter bg-paper text-ink rounded-2xl border border-line shadow-2xl w-full max-w-[440px] max-h-[90vh] overflow-y-auto flex flex-col"
          onClick={(e) => e.stopPropagation()}
        >
        {/* 顶栏 */}
        <div className="px-5 py-4 flex items-center justify-between border-b border-line">
          <h3 className="text-[15px] font-semibold truncate pr-4">《{workTitle}》作品封面</h3>
          <button
            type="button"
            onClick={onClose}
            className="text-ink-muted hover:text-ink transition cursor-pointer shrink-0"
            title={isBusy ? '关闭窗口（后台继续生成）' : '关闭'}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* 主画布：以已缓存的 thumb 缩略图作 0ms 渐进底图，叠加高优先加载的 preview 预览图 */}
        <div className="p-5 flex flex-col items-center gap-3">
          <div
            className="w-full max-w-[340px] aspect-[3/4] rounded-xl overflow-hidden border border-line bg-surface bg-cover bg-center shadow-card relative flex items-center justify-center"
            style={
              coverUrl && isSafeCoverApiPath(coverUrl)
                ? { backgroundImage: `url("${withCoverVariant(coverUrl, 'thumb')}")` }
                : undefined
            }
          >
            {coverUrl && isSafeCoverApiPath(coverUrl) ? (
              <img
                src={withCoverVariant(coverUrl, 'preview')}
                alt={`《${workTitle}》作品封面`}
                fetchPriority="high"
                decoding="async"
                className={`w-full h-full object-cover transition duration-300 ${
                  isBusy ? 'opacity-35 scale-[1.01]' : ''
                }`}
              />
            ) : (
              !isBusy && (
                <div className="p-6 text-center space-y-2.5">
                  <div className="w-12 h-12 mx-auto rounded-2xl bg-brand-soft text-brand flex items-center justify-center">
                    <ImageIcon className="w-6 h-6" />
                  </div>
                  <div className="text-sm font-medium text-ink">暂未生成作品封面</div>
                </div>
              )
            )}

            {isBusy && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-paper/80 dark:bg-app/80 backdrop-blur-[2px] p-6 text-center">
                <Loader2 className="w-8 h-8 text-brand animate-spin" />
                <div className="text-xs font-medium text-ink">正在后台绘制封面…</div>
                <div className="text-[11px] text-ink-muted">关闭窗口不影响生成</div>
              </div>
            )}
          </div>

          {coverNotice && !displayError && !isBusy && (
            <div className="w-full text-[11px] text-brand bg-brand-soft border border-brand-border rounded-xl px-3.5 py-2 leading-relaxed">
              {coverNotice}
            </div>
          )}

          {displayError && (
            <div className="w-full text-xs text-red-600 dark:text-red-300 bg-red-500/10 border border-red-500/25 rounded-xl px-3.5 py-2.5 leading-relaxed">
              {displayError}
            </div>
          )}

          {!coverGenEnabled && !displayError && !coverUrl && !isBusy && (
            <div className="w-full text-[11px] text-amber-700 dark:text-amber-300 bg-amber-500/10 border border-amber-500/25 rounded-xl px-3.5 py-2 leading-relaxed">
              当前尚未配置专用生图接口，管理员可在「后台配置 → 封面生图」填入接口后一键生成。
            </div>
          )}
        </div>

        {/* 底部操作栏：未生成可点生成，已生成支持下载/重画；生成中随时可点「后台运行」关闭弹窗不中断 */}
        <div className="px-5 py-3.5 border-t border-line bg-surface/60 flex items-center justify-between gap-2">
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void handleStartGenerate()}
            className="px-3.5 py-2 text-xs font-medium rounded-lg border border-line-strong bg-paper hover:border-brand-border hover:text-brand text-ink-secondary disabled:opacity-50 flex items-center gap-1.5 transition cursor-pointer"
          >
            {coverUrl ? (
              <RefreshCw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} />
            ) : (
              <Sparkles className="w-3.5 h-3.5 text-brand" />
            )}
            <span>
              {isBusy ? '后台绘制中…' : coverUrl ? '重新生成封面' : '生成封面'}
            </span>
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!coverUrl || isBusy}
              onClick={handleDownload}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand disabled:opacity-45 flex items-center gap-1.5 transition cursor-pointer shadow-xs"
            >
              <Download className="w-3.5 h-3.5" />
              <span>下载封面</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 text-xs rounded-lg border border-line-strong bg-paper text-ink-secondary hover:bg-subtle transition cursor-pointer"
            >
              {isBusy ? '后台运行' : '关闭'}
            </button>
          </div>
        </div>
      </div>
    </div>
    </ModalPortal>
  );
}
