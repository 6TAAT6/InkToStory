import React, { useEffect, useState } from 'react';
import { AlertTriangle, Loader2, RefreshCw, Sparkles } from 'lucide-react';
import { useAppVersion } from '../stores/version';

export interface UpdateNoticeBarProps {
  /** workspace：创作工作台（先存正文再更新）；app：书架/技能库等非写作页 */
  scene: 'workspace' | 'app';
}

export const UpdateNoticeBar = React.memo(function UpdateNoticeBar({
  scene,
}: UpdateNoticeBarProps) {
  const {
    displayVersion,
    latestInfo,
    hasUpdate,
    mustUpdate,
    bannerVisible,
    updating,
    preloadFailedMessage,
    updateNotice,
    dismissBanner,
    clearUpdateNotice,
    clearPreloadFailedMessage,
    applyUpdate,
  } = useAppVersion();

  const isWorkspace = scene === 'workspace';
  const actionLabel = isWorkspace ? '保存并更新' : '立即更新';
  const loadingLabel = isWorkspace ? '正在保存…' : '正在更新…';
  // 同一轮更新中累计记录用户已确认的“中断生成”同意，避免 streaming <-> save_failed/conflict 双拦截死循环
  const [consentedStreaming, setConsentedStreaming] = useState(false);

  useEffect(() => {
    setConsentedStreaming(false);
  }, [latestInfo?.buildId]);

  const handleDismissNotice = () => {
    setConsentedStreaming(false);
    clearUpdateNotice();
  };

  const handleConfirmNoticeAction = () => {
    if (!updateNotice || updateNotice.kind === 'hard_blocked') return;
    const nextAllowStreaming = consentedStreaming || updateNotice.kind === 'streaming';
    if (nextAllowStreaming) setConsentedStreaming(true);
    void applyUpdate({
      allowWhileStreaming: nextAllowStreaming,
      allowLocalFallback:
        updateNotice.kind === 'save_failed' || updateNotice.kind === 'conflict',
    });
  };

  // 若按需加载模块重试失败且尚未拉到常规更新条，给出保留本地草稿的温和刷新引导
  if ((!hasUpdate || !latestInfo || (!bannerVisible && !updateNotice)) && preloadFailedMessage) {
    return (
      <div
        role="alert"
        className={`fixed left-1/2 -translate-x-1/2 z-[55] w-[calc(100%-24px)] max-w-[440px] pointer-events-auto ${
          isWorkspace ? 'top-13' : 'top-4'
        }`}
      >
        <div className="rounded-2xl border border-amber-500/35 bg-paper text-ink shadow-popover px-3.5 py-3">
          <div className="flex items-start gap-2.5">
            <div className="w-7 h-7 rounded-xl shrink-0 flex items-center justify-center mt-0.5 bg-amber-500/12 text-amber-600 dark:text-amber-400">
              <AlertTriangle className="w-4 h-4" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-ink">页面资源需要刷新</p>
              <p className="text-[11.5px] leading-relaxed text-ink-secondary mt-0.5">
                {preloadFailedMessage}
              </p>
              <div className="flex items-center justify-end gap-2 mt-2.5">
                <button
                  type="button"
                  disabled={updating}
                  onClick={clearPreloadFailedMessage}
                  className="px-3 py-1.5 rounded-lg text-xs text-ink-secondary hover:text-ink hover:bg-subtle/80 transition cursor-pointer disabled:opacity-50"
                >
                  稍后
                </button>
                <button
                  type="button"
                  disabled={updating}
                  onClick={() => void applyUpdate()}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 bg-brand-solid hover:bg-brand-solid-hover text-on-brand transition cursor-pointer disabled:opacity-60"
                >
                  {updating ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>{loadingLabel}</span>
                    </>
                  ) : (
                    <>
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>{isWorkspace ? '保存并刷新' : '刷新页面'}</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!hasUpdate || !latestInfo || (!bannerVisible && !updateNotice)) {
    return null;
  }

  const sameVersionHotfix = latestInfo.displayVersion === displayVersion;

  // 极少数跨大版本不兼容时：使用流内单行常驻条，不悬浮遮挡正文与小豹输入区
  if (mustUpdate) {
    return (
      <div
        role="alert"
        className="w-full shrink-0 bg-amber-500/12 border-b border-amber-500/35 text-ink px-3 sm:px-4 py-2 z-40"
      >
        <div className="max-w-5xl mx-auto flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0 text-xs">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            <span className="font-medium text-ink">
              {isWorkspace
                ? '页面版本过旧，更新后才能继续正常保存（会先存好正文，不会丢稿）'
                : '页面版本过旧，请更新后再继续使用'}
            </span>
          </div>

          {!updateNotice && (
            <button
              type="button"
              disabled={updating}
              onClick={() => void applyUpdate()}
              className="px-3 py-1 rounded-lg text-xs font-medium bg-amber-600 hover:bg-amber-700 text-white inline-flex items-center gap-1.5 transition cursor-pointer shrink-0 disabled:opacity-60"
            >
              {updating ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>{loadingLabel}</span>
                </>
              ) : (
                <>
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>{actionLabel}</span>
                </>
              )}
            </button>
          )}
        </div>

        {updateNotice && (
          <div className="max-w-5xl mx-auto mt-2 rounded-xl bg-paper border border-amber-500/35 px-3 py-2 text-[11.5px] text-ink flex flex-wrap items-center justify-between gap-2">
            <span className="text-amber-800 dark:text-amber-200">{updateNotice.message}</span>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={updating}
                onClick={handleDismissNotice}
                className="px-2.5 py-1 rounded-lg text-[11px] border border-line-strong text-ink-secondary hover:bg-subtle cursor-pointer transition"
              >
                {updateNotice.kind === 'streaming'
                  ? '先等它写完'
                  : updateNotice.kind === 'hard_blocked'
                    ? '知道了'
                    : '暂不更新'}
              </button>
              {updateNotice.kind !== 'hard_blocked' && (
                <button
                  type="button"
                  disabled={updating}
                  onClick={handleConfirmNoticeAction}
                  className="px-2.5 py-1 rounded-lg text-[11px] font-medium bg-amber-600 hover:bg-amber-700 text-white cursor-pointer transition disabled:opacity-50"
                >
                  {updateNotice.kind === 'streaming'
                    ? '中断并更新'
                    : updateNotice.kind === 'conflict'
                      ? '仍要刷新'
                      : '继续更新'}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  // 常规自愿更新：顶部居中克制轻浮条（避开 44px 顶栏、底部 Toast、小豹输入区与手机软键盘）
  const title = sameVersionHotfix
    ? '工作台有新优化'
    : `有新版本（${latestInfo.displayVersion}）`;
  const subtitle = latestInfo.releaseNotes
    ? latestInfo.releaseNotes
    : isWorkspace
      ? '不着急，写完这段再更，更新前会先存好正文。'
      : '刷新页面即可使用新版。';

  return (
    <div
      role="status"
      aria-live="polite"
      className={`fixed left-1/2 -translate-x-1/2 z-[55] w-[calc(100%-24px)] max-w-[440px] pointer-events-auto ${
        isWorkspace ? 'top-13' : 'top-4'
      }`}
    >
      <div className="rounded-2xl border border-brand-border bg-paper text-ink shadow-popover px-3.5 py-3 transition-colors">
        <div className="flex items-start gap-2.5">
          <div className="w-7 h-7 rounded-xl shrink-0 flex items-center justify-center mt-0.5 bg-brand-soft text-brand">
            <Sparkles className="w-4 h-4" />
          </div>

          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-ink truncate">{title}</p>
            <p className="text-[11.5px] leading-relaxed text-ink-secondary mt-0.5 line-clamp-2">
              {subtitle}
            </p>

            {updateNotice && (
              <div className="mt-2 rounded-xl bg-amber-500/10 border border-amber-500/30 px-2.5 py-2 text-[11.5px] text-amber-800 dark:text-amber-200">
                <p>{updateNotice.message}</p>
                <div className="flex items-center justify-end gap-2 mt-2">
                  <button
                    type="button"
                    disabled={updating}
                    onClick={handleDismissNotice}
                    className="px-2.5 py-1 rounded-lg text-[11px] border border-amber-500/35 text-amber-800 dark:text-amber-200 hover:bg-amber-500/10 cursor-pointer transition"
                  >
                    {updateNotice.kind === 'streaming'
                      ? '先等它写完'
                      : updateNotice.kind === 'hard_blocked'
                        ? '知道了'
                        : '暂不更新'}
                  </button>
                  {updateNotice.kind !== 'hard_blocked' && (
                    <button
                      type="button"
                      disabled={updating}
                      onClick={handleConfirmNoticeAction}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-medium bg-amber-600 hover:bg-amber-700 text-white cursor-pointer transition disabled:opacity-50"
                    >
                      {updateNotice.kind === 'streaming'
                        ? '中断并更新'
                        : updateNotice.kind === 'conflict'
                          ? '仍要刷新'
                          : '继续更新'}
                    </button>
                  )}
                </div>
              </div>
            )}

            {!updateNotice && (
              <div className="flex items-center justify-end gap-2 mt-2.5">
                <button
                  type="button"
                  disabled={updating}
                  onClick={dismissBanner}
                  className="px-3 py-1.5 rounded-lg text-xs text-ink-secondary hover:text-ink hover:bg-subtle/80 transition cursor-pointer disabled:opacity-50"
                >
                  稍后
                </button>
                <button
                  type="button"
                  disabled={updating}
                  onClick={() => void applyUpdate()}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 bg-brand-solid hover:bg-brand-solid-hover text-on-brand transition cursor-pointer disabled:opacity-60"
                >
                  {updating ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>{loadingLabel}</span>
                    </>
                  ) : (
                    <>
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>{actionLabel}</span>
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
