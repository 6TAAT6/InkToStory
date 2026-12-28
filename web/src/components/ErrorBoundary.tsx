import React from 'react';
import { AlertTriangle, Check, Copy, Download, RefreshCw } from 'lucide-react';
import { getVerifiedAuthUserId } from '../stores/auth';
import { resetFailedLazyComponents } from '../stores/version';

export interface FallbackDraftSnapshot {
  title?: string;
  text: string;
  updatedAt?: string;
}

export interface ErrorBoundaryProps {
  /** root：最外层防全屏白屏；section：路由/工作台分块级，保留其余区域正常使用 */
  level?: 'root' | 'section';
  /** 异常卡片标题 */
  title?: string;
  /** 异常卡片说明 */
  description?: string;
  /** 当该值变化时自动重置错误状态（例如切换路由、作品或章节） */
  resetKey?: string | number;
  /** 点击「重试」时的额外回调 */
  onReset?: () => void;
  /** 可选关闭/返回动作（如弹窗或工作台返回书架） */
  onDismiss?: () => void;
  dismissLabel?: string;
  /** 从边界外读取正文快照或本机草稿，故障时可一键复制/导出，绝不丢稿 */
  getFallbackDraft?: () => FallbackDraftSnapshot | null;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  copied: boolean;
  exportTip: string;
}

function isChunkLoadError(err: Error | null): boolean {
  if (!err) return false;
  const msg = `${err.name} ${err.message}`.toLowerCase();
  return (
    msg.includes('failed to fetch dynamically imported module') ||
    msg.includes('importing a module script failed') ||
    msg.includes('chunkloaderror') ||
    msg.includes('loading chunk') ||
    msg.includes('dynamically imported module')
  );
}

/** 仅在已通过服务端鉴权确认当前登录用户时，按账号隔离扫描属于当前用户的未同步本地草稿（绝不跨账号读取，且排除同步回执） */
function readLatestLocalDraftFallback(): FallbackDraftSnapshot | null {
  const verifiedUserId = getVerifiedAuthUserId();
  if (!verifiedUserId) return null;
  const userDraftPrefix = `luobi_draft_${verifiedUserId}_`;
  const receiptKeyPrefix = 'luobi_draft_sync_receipts_';
  try {
    let best: { text: string; updatedAt: string; title?: string } | null = null;
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || key.startsWith(receiptKeyPrefix) || !key.startsWith(userDraftPrefix)) continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as {
          userId?: unknown;
          contentText?: unknown;
          updatedAt?: unknown;
          docKey?: unknown;
        };
        if (parsed.userId !== verifiedUserId) continue;
        if (typeof parsed.contentText !== 'string' || !parsed.contentText.trim()) continue;
        const updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '';
        if (!best || updatedAt > best.updatedAt) {
          best = {
            title: typeof parsed.docKey === 'string' ? parsed.docKey : '本机暂存草稿',
            text: parsed.contentText,
            updatedAt,
          };
        }
      } catch {
        // 忽略单条损坏草稿
      }
    }
    return best;
  } catch {
    return null;
  }
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    hasError: false,
    error: null,
    copied: false,
    exportTip: '',
  };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    // 仅在开发或控制台留存最小排障信息，避免干扰作者
    console.error('[ErrorBoundary] 捕获渲染异常:', error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      resetFailedLazyComponents();
      this.setState({ hasError: false, error: null, copied: false, exportTip: '' });
    }
  }

  private resolveDraft(): FallbackDraftSnapshot | null {
    try {
      const external = this.props.getFallbackDraft?.();
      if (external && external.text.trim()) return external;
    } catch {
      // 外部读取失败时继续尝试兜底扫描本机草稿
    }
    if (this.props.level === 'root') {
      return readLatestLocalDraftFallback();
    }
    return null;
  }

  private handleRetry = (): void => {
    resetFailedLazyComponents();
    this.setState({ hasError: false, error: null, copied: false, exportTip: '' });
    this.props.onReset?.();
  };

  private handleCopyDraft = async (): Promise<void> => {
    const snap = this.resolveDraft();
    if (!snap || !snap.text.trim()) {
      this.setState({ exportTip: '当前暂无可复制的本地正文内容' });
      return;
    }
    try {
      await navigator.clipboard.writeText(snap.text);
      this.setState({ copied: true, exportTip: '已复制当前正文到剪贴板' });
      setTimeout(() => {
        this.setState({ copied: false });
      }, 2000);
    } catch {
      this.setState({ exportTip: '剪贴板不可用，请点击「导出 TXT 备份」下载留存' });
    }
  };

  private handleDownloadDraft = (): void => {
    const snap = this.resolveDraft();
    if (!snap || !snap.text.trim()) {
      this.setState({ exportTip: '当前暂无可导出的本地正文内容' });
      return;
    }
    try {
      const safeTitle = (snap.title || '落笔成章草稿').replace(/[\\/:*?"<>|]/g, '_');
      const blob = new Blob([snap.text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${safeTitle}-应急备份.txt`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 3000);
      this.setState({ exportTip: '已下载应急备份文件（.txt）' });
    } catch {
      this.setState({ exportTip: '导出失败，请尝试「复制正文」' });
    }
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const level = this.props.level ?? 'section';
    const chunkErr = isChunkLoadError(this.state.error);
    const draft = this.resolveDraft();

    const heading =
      this.props.title ||
      (chunkErr
        ? '页面资源需要刷新'
        : level === 'root'
          ? '页面遇到意外异常'
          : '当前模块临时出现异常');

    const desc =
      this.props.description ||
      (chunkErr
        ? '系统可能刚刚发布了新版本，旧页面模块已失效。你的已保存内容和本机草稿均完好保留，刷新页面即可恢复。'
        : level === 'root'
          ? '别担心，已保存到云端的内容和本机暂存草稿都不会丢失。你可以先重试恢复或刷新页面。'
          : '该区域已自动隔离，不会影响页面其他功能。你可以重试恢复该区域，或先导出本机正文备份。');

    const card = (
      <div
        role="alert"
        className="w-full max-w-md rounded-2xl border border-line bg-paper text-ink shadow-paper p-5 space-y-4"
      >
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 rounded-xl bg-amber-500/12 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div className="min-w-0 space-y-1">
            <h3 className="text-sm font-semibold text-ink">{heading}</h3>
            <p className="text-xs leading-relaxed text-ink-secondary">{desc}</p>
          </div>
        </div>

        {draft && draft.text.trim() && (
          <div className="rounded-xl border border-brand-border/70 bg-brand-soft/35 p-3 space-y-2">
            <div className="text-[11.5px] font-medium text-brand">
              已检测到可应急备份的正文（约 {draft.text.trim().length} 字符）
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void this.handleCopyDraft()}
                className="px-2.5 py-1.5 rounded-lg text-xs border border-brand-border bg-paper text-brand hover:bg-brand-soft inline-flex items-center gap-1 transition cursor-pointer"
              >
                {this.state.copied ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-500" />
                    <span>已复制</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>复制正文</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={this.handleDownloadDraft}
                className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-brand-solid hover:bg-brand-solid-hover text-on-brand inline-flex items-center gap-1 transition cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>导出 TXT 备份</span>
              </button>
            </div>
            {this.state.exportTip && (
              <p className="text-[11px] text-ink-secondary">{this.state.exportTip}</p>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {this.props.onDismiss && (
            <button
              type="button"
              onClick={this.props.onDismiss}
              className="px-3.5 py-1.5 rounded-lg text-xs border border-line-strong text-ink-secondary hover:bg-subtle transition cursor-pointer"
            >
              {this.props.dismissLabel || '关闭'}
            </button>
          )}
          <button
            type="button"
            onClick={this.handleRetry}
            className="px-3.5 py-1.5 rounded-lg text-xs border border-line-strong text-ink hover:bg-subtle inline-flex items-center gap-1.5 transition cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>重试恢复</span>
          </button>
          {(level === 'root' || chunkErr) && (
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-4 py-1.5 rounded-lg text-xs font-medium bg-brand-solid hover:bg-brand-solid-hover text-on-brand transition cursor-pointer"
            >
              刷新页面
            </button>
          )}
        </div>
      </div>
    );

    if (level === 'root') {
      return (
        <div className="min-h-screen w-full flex items-center justify-center p-4 bg-app text-ink">
          {card}
        </div>
      );
    }

    return (
      <div className="flex-1 min-h-[220px] w-full flex items-center justify-center p-4 bg-app/70 text-ink">
        {card}
      </div>
    );
  }
}
