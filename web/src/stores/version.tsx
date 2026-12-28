import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  DEFAULT_APP_VERSION,
  formatDisplayVersion,
  isVersionCompatible,
  normalizeVersion,
  type AppVersionInfoDTO,
} from '@luobi/shared';
import { subscribeServerBuildId } from '../lib/api';

/** 更新前安全钩子返回值：允许页面在刷新前完成自动保存或保护进行中的对话 */
export type BeforeUpdateResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'streaming' | 'save_failed' | 'conflict' | 'hard_blocked';
      message: string;
    };

export type BeforeUpdateHook = (options: {
  allowWhileStreaming: boolean;
  allowLocalFallback: boolean;
}) => Promise<BeforeUpdateResult>;

export interface CheckUpdateResult {
  checked: boolean;
  hasUpdate: boolean;
  mustUpdate: boolean;
  latest: AppVersionInfoDTO | null;
}

interface VersionContextValue {
  /** 当前浏览器已加载的语义化版本号，如 "1.0.0" */
  currentVersion: string;
  /** 当前浏览器已加载的展示版本号，如 "V1.0.0" */
  displayVersion: string;
  /** 当前浏览器已加载的构建标识 */
  currentBuildId: string;
  /** 服务端最新发布的版本信息 */
  latestInfo: AppVersionInfoDTO | null;
  /** 是否有新版本可更新 */
  hasUpdate: boolean;
  /** 当前版本是否低于服务端最低兼容版本（极少数底层大改或安全修复时为 true） */
  mustUpdate: boolean;
  /** 是否应展示页面顶部浮出的轻提示条 */
  bannerVisible: boolean;
  /** 是否正在保存并更新 */
  updating: boolean;
  /** 懒加载模块重试后仍失败的温和提示（保留本地草稿并引导刷新） */
  preloadFailedMessage: string | null;
  /** 最近一次点击更新时的保护提示（如小豹正在回复中、本地兜底确认，或无法安全保稿时的硬拦截） */
  updateNotice: {
    kind: 'streaming' | 'save_failed' | 'conflict' | 'hard_blocked';
    message: string;
  } | null;
  /** 手动或定时检查更新 */
  checkNow: () => Promise<CheckUpdateResult>;
  /** 员工点击「稍后」暂收轻提示条（设置菜单与写作台顶栏仍保留入口） */
  dismissBanner: () => void;
  /** 从顶栏或设置菜单重新展开更新提示条 */
  reopenBanner: () => void;
  /** 清除更新前拦截提示 */
  clearUpdateNotice: () => void;
  /** 清除按需模块加载失败提示 */
  clearPreloadFailedMessage: () => void;
  /** 执行「保存并更新」 */
  applyUpdate: (options?: {
    allowWhileStreaming?: boolean;
    allowLocalFallback?: boolean;
  }) => Promise<void>;
  /** 由工作台注册更新前自动保存/流式对话保护钩子 */
  registerBeforeUpdateHook: (hook: BeforeUpdateHook) => () => void;
}

const VersionContext = createContext<VersionContextValue | null>(null);
/** 独立拆分 checking 状态，避免每 2 分钟静默轮询触发工作台/导航壳整树重渲染 */
const VersionCheckingContext = createContext<boolean>(false);

const CHUNK_LOAD_FAILED_EVENT = 'luobi:chunk-load-failed';
const lazyResetListeners = new Set<() => void>();

/** 仅在用户显式点击「重试恢复」或切换 ErrorBoundary resetKey 时重置已失败的懒加载实例，防止自动死循环重试 */
export function resetFailedLazyComponents(): void {
  for (const reset of lazyResetListeners) {
    reset();
  }
}

export type PreloadableLazyComponent<T extends React.ComponentType<any>> =
  React.FC<React.ComponentProps<T>> & {
    preload: () => Promise<{ default: T }>;
    reset: () => void;
  };

/**
 * 带有限 1 次重试 + 同步直出预加载的懒加载包装器：
 * 1. 调用 `.preload()` 提前加载模块后，组件实例直接缓存到闭包中；后续渲染同步直出，彻底消除 React 19 Suspense 300ms 防闪烁节流延迟；
 * 2. 若预加载尚未完成时就被渲染，平滑回退到 React.lazy + Suspense，首次失败短暂退避 300ms 重试 1 次；
 * 3. 若仍失败则保持拒绝态让局部 ErrorBoundary 捕获并展示恢复入口（不自动循环重试），仅在用户显式点击「重试恢复」调用 resetFailedLazyComponents 后才重建实例。
 */
export function lazyWithRetry<T extends React.ComponentType<any>>(
  importer: () => Promise<{ default: T }>,
): PreloadableLazyComponent<T> {
  let resolved: T | null = null;
  let inflight: Promise<{ default: T }> | null = null;
  let failed = false;
  let LazyInner: React.LazyExoticComponent<T> | null = null;

  const loadWithRetry = async (): Promise<{ default: T }> => {
    if (resolved) return { default: resolved };
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const mod = await importer();
        resolved = mod.default;
        failed = false;
        return mod;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 300));
        try {
          const mod = await importer();
          resolved = mod.default;
          failed = false;
          return mod;
        } catch (retryErr) {
          failed = true;
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent(CHUNK_LOAD_FAILED_EVENT));
          }
          throw retryErr;
        }
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  };

  const reset = () => {
    if (failed && !resolved) {
      failed = false;
      LazyInner = React.lazy(loadWithRetry);
    }
  };
  lazyResetListeners.add(reset);

  LazyInner = React.lazy(loadWithRetry);
  const Wrapper: PreloadableLazyComponent<T> = Object.assign(
    function PreloadableLazyWrapper(props: React.ComponentProps<T>) {
      if (resolved) {
        return React.createElement(resolved, props);
      }
      return React.createElement(LazyInner!, props);
    },
    { preload: loadWithRetry, reset },
  );
  return Wrapper;
}

const POLL_INTERVAL_MS = 2 * 60 * 1000; // 每 2 分钟静默核对一次
const MIN_CHECK_GAP_MS = 10 * 1000; // 避免切屏或并发响应头触发过于频繁的请求
const DISMISSED_BUILD_KEY = 'luobi_dismissed_update_build';

const CLIENT_VERSION = normalizeVersion(
  typeof __LUOBI_APP_VERSION__ === 'string' ? __LUOBI_APP_VERSION__ : DEFAULT_APP_VERSION,
  DEFAULT_APP_VERSION,
);
export const CLIENT_DISPLAY_VERSION = formatDisplayVersion(CLIENT_VERSION);
const CLIENT_BUILD_ID =
  typeof __LUOBI_BUILD_ID__ === 'string' && __LUOBI_BUILD_ID__.trim()
    ? __LUOBI_BUILD_ID__.trim()
    : 'dev';

function isSameVersionInfo(a: AppVersionInfoDTO | null, b: AppVersionInfoDTO): boolean {
  if (!a) return false;
  return (
    a.version === b.version &&
    a.displayVersion === b.displayVersion &&
    a.buildId === b.buildId &&
    a.builtAt === b.builtAt &&
    a.minCompatibleVersion === b.minCompatibleVersion &&
    a.releaseNotes === b.releaseNotes
  );
}

function readDismissedBuildId(): string | null {
  try {
    return localStorage.getItem(DISMISSED_BUILD_KEY);
  } catch {
    return null;
  }
}

function saveDismissedBuildId(buildId: string | null): void {
  try {
    if (buildId) localStorage.setItem(DISMISSED_BUILD_KEY, buildId);
    else localStorage.removeItem(DISMISSED_BUILD_KEY);
  } catch {
    // 忽略浏览器存储受限
  }
}

function isRealNewBuild(clientBuildId: string, serverInfo: AppVersionInfoDTO): boolean {
  if (!serverInfo.buildId || serverInfo.buildId === 'dev') return false;
  if (!clientBuildId || clientBuildId === 'dev') return false;
  return serverInfo.buildId !== clientBuildId;
}

export function VersionProvider({ children }: { children: React.ReactNode }) {
  const [latestInfo, setLatestInfo] = useState<AppVersionInfoDTO | null>(null);
  const [dismissedBuildId, setDismissedBuildId] = useState<string | null>(() =>
    readDismissedBuildId(),
  );
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [preloadFailedMessage, setPreloadFailedMessage] = useState<string | null>(null);
  const [updateNotice, setUpdateNotice] = useState<{
    kind: 'streaming' | 'save_failed' | 'conflict' | 'hard_blocked';
    message: string;
  } | null>(null);

  const hooksRef = useRef<Set<BeforeUpdateHook>>(new Set());
  const latestInfoRef = useRef<AppVersionInfoDTO | null>(null);
  latestInfoRef.current = latestInfo;
  const lastCheckAtRef = useRef<number>(0);
  const inflightCheckRef = useRef<Promise<CheckUpdateResult> | null>(null);

  const computeFlags = useCallback((info: AppVersionInfoDTO | null) => {
    if (!info) return { hasUpdate: false, mustUpdate: false };
    const compatible = isVersionCompatible(CLIENT_VERSION, info.minCompatibleVersion);
    const mustUpdate = !compatible;
    const hasUpdate = mustUpdate || isRealNewBuild(CLIENT_BUILD_ID, info);
    return { hasUpdate, mustUpdate };
  }, []);

  const checkNow = useCallback(async (force = true): Promise<CheckUpdateResult> => {
    const now = Date.now();
    const prevLatest = latestInfoRef.current;
    if (!force && now - lastCheckAtRef.current < MIN_CHECK_GAP_MS && prevLatest) {
      const flags = computeFlags(prevLatest);
      return { checked: false, ...flags, latest: prevLatest };
    }
    if (inflightCheckRef.current) {
      return inflightCheckRef.current;
    }

    const task = (async (): Promise<CheckUpdateResult> => {
      setChecking(true);
      lastCheckAtRef.current = Date.now();
      try {
        const resp = await fetch('/api/version', {
          method: 'GET',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: { 'Cache-Control': 'no-cache' },
        });
        if (!resp.ok) {
          const flags = computeFlags(latestInfoRef.current);
          return { checked: false, ...flags, latest: latestInfoRef.current };
        }
        const data = (await resp.json()) as Partial<AppVersionInfoDTO>;
        if (typeof data.version !== 'string' || typeof data.buildId !== 'string') {
          const flags = computeFlags(latestInfoRef.current);
          return { checked: false, ...flags, latest: latestInfoRef.current };
        }
        const normalized: AppVersionInfoDTO = {
          version: normalizeVersion(data.version, DEFAULT_APP_VERSION),
          displayVersion:
            typeof data.displayVersion === 'string' && data.displayVersion.trim()
              ? data.displayVersion.trim()
              : formatDisplayVersion(data.version),
          buildId: data.buildId.trim(),
          builtAt: typeof data.builtAt === 'string' ? data.builtAt : '',
          minCompatibleVersion: normalizeVersion(
            data.minCompatibleVersion,
            DEFAULT_APP_VERSION,
          ),
          releaseNotes: typeof data.releaseNotes === 'string' ? data.releaseNotes.trim() : '',
        };
        latestInfoRef.current = normalized;
        setLatestInfo((prev) => (isSameVersionInfo(prev, normalized) ? prev : normalized));
        const flags = computeFlags(normalized);
        return { checked: true, ...flags, latest: normalized };
      } catch {
        // 网络临时抖动时保持静默，绝不打断写作
        const flags = computeFlags(latestInfoRef.current);
        return { checked: false, ...flags, latest: latestInfoRef.current };
      } finally {
        setChecking(false);
        inflightCheckRef.current = null;
      }
    })();

    inflightCheckRef.current = task;
    return task;
  }, [computeFlags]);

  // 启动检查 + 每 2 分钟静默轮询 + 回到标签页补检
  useEffect(() => {
    void checkNow(true);

    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void checkNow(false);
      }
    }, POLL_INTERVAL_MS);

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void checkNow(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    // 响应头中检测到服务端构建号已变化且尚未拉取该构建详情时，立即静默核对完整版本信息
    const unsubscribeHeader = subscribeServerBuildId((serverBuildId) => {
      if (
        serverBuildId &&
        serverBuildId !== 'dev' &&
        CLIENT_BUILD_ID !== 'dev' &&
        serverBuildId !== CLIENT_BUILD_ID &&
        latestInfoRef.current?.buildId !== serverBuildId
      ) {
        void checkNow(true);
      }
    });

    // 极长期未刷新导致按需加载模块失效时：不调用 preventDefault 吞错，让 lazyWithRetry 正常接管 1 次重试与局部降级，同时拉取最新构建信息
    const onPreloadError = () => {
      void checkNow(true);
    };
    window.addEventListener('vite:preloadError', onPreloadError);

    const onChunkLoadFailed = () => {
      setPreloadFailedMessage(
        '部分页面模块加载失败（可能刚刚发布了新版本），本地草稿已保留，刷新页面即可恢复。',
      );
      void checkNow(true);
    };
    window.addEventListener(CHUNK_LOAD_FAILED_EVENT, onChunkLoadFailed);

    // 多标签页「稍后」联动：任一窗口收起本次更新提示，其他窗口同步收起不重复打扰
    const onStorage = (event: StorageEvent) => {
      if (event.key === DISMISSED_BUILD_KEY) {
        setDismissedBuildId(event.newValue);
      }
    };
    window.addEventListener('storage', onStorage);

    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      unsubscribeHeader();
      window.removeEventListener('vite:preloadError', onPreloadError);
      window.removeEventListener(CHUNK_LOAD_FAILED_EVENT, onChunkLoadFailed);
      window.removeEventListener('storage', onStorage);
    };
  }, [checkNow]);

  const { hasUpdate, mustUpdate } = useMemo(
    () => computeFlags(latestInfo),
    [computeFlags, latestInfo],
  );

  const bannerVisible = useMemo(() => {
    if (!hasUpdate || !latestInfo) return false;
    if (mustUpdate) return true;
    return dismissedBuildId !== latestInfo.buildId;
  }, [hasUpdate, mustUpdate, latestInfo, dismissedBuildId]);

  const dismissBanner = useCallback(() => {
    if (!latestInfo || mustUpdate) return;
    saveDismissedBuildId(latestInfo.buildId);
    setDismissedBuildId(latestInfo.buildId);
    setUpdateNotice(null);
  }, [latestInfo, mustUpdate]);

  const reopenBanner = useCallback(() => {
    saveDismissedBuildId(null);
    setDismissedBuildId(null);
  }, []);

  const clearUpdateNotice = useCallback(() => {
    setUpdateNotice(null);
  }, []);

  const clearPreloadFailedMessage = useCallback(() => {
    setPreloadFailedMessage(null);
  }, []);

  const checkNowManual = useCallback(() => checkNow(true), [checkNow]);

  const registerBeforeUpdateHook = useCallback((hook: BeforeUpdateHook) => {
    hooksRef.current.add(hook);
    return () => {
      hooksRef.current.delete(hook);
    };
  }, []);

  const applyUpdate = useCallback(
    async (options?: { allowWhileStreaming?: boolean; allowLocalFallback?: boolean }) => {
      if (updating) return;
      setUpdating(true);
      setUpdateNotice(null);
      const allowWhileStreaming = Boolean(options?.allowWhileStreaming);
      const allowLocalFallback = Boolean(options?.allowLocalFallback);
      try {
        for (const hook of Array.from(hooksRef.current)) {
          const result = await hook({ allowWhileStreaming, allowLocalFallback });
          if (!result.ok) {
            setUpdateNotice({
              kind: result.reason,
              message: result.message,
            });
            setUpdating(false);
            return;
          }
        }
        // 所有草稿已安全落库（或已验证可读回本机草稿副本并由用户确认），重新加载获取新版页面
        window.location.reload();
      } catch {
        setUpdateNotice({
          kind: 'hard_blocked',
          message: '更新前保存检查发生异常，已留在当前页防止丢稿，请先手动确认内容已保存再重试。',
        });
        setUpdating(false);
      }
    },
    [updating],
  );

  const value = useMemo<VersionContextValue>(
    () => ({
      currentVersion: CLIENT_VERSION,
      displayVersion: CLIENT_DISPLAY_VERSION,
      currentBuildId: CLIENT_BUILD_ID,
      latestInfo,
      hasUpdate,
      mustUpdate,
      bannerVisible,
      updating,
      preloadFailedMessage,
      updateNotice,
      checkNow: checkNowManual,
      dismissBanner,
      reopenBanner,
      clearUpdateNotice,
      clearPreloadFailedMessage,
      applyUpdate,
      registerBeforeUpdateHook,
    }),
    [
      latestInfo,
      hasUpdate,
      mustUpdate,
      bannerVisible,
      updating,
      preloadFailedMessage,
      updateNotice,
      checkNowManual,
      dismissBanner,
      reopenBanner,
      clearUpdateNotice,
      clearPreloadFailedMessage,
      applyUpdate,
      registerBeforeUpdateHook,
    ],
  );

  return (
    <VersionContext.Provider value={value}>
      <VersionCheckingContext.Provider value={checking}>
        {children}
      </VersionCheckingContext.Provider>
    </VersionContext.Provider>
  );
}

export function useAppVersion(): VersionContextValue {
  const ctx = useContext(VersionContext);
  if (!ctx) {
    throw new Error('useAppVersion 必须在 VersionProvider 内使用');
  }
  return ctx;
}

/** 仅用于设置菜单等需要展示「检查中…」旋转图标的局部组件，避免定时轮询引发整树重渲染 */
export function useVersionChecking(): boolean {
  return useContext(VersionCheckingContext);
}
