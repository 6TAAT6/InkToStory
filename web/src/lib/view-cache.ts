export interface ViewCacheSessionToken {
  readonly userId: string;
  readonly epoch: number;
}

interface CacheEntry<T> {
  userId: string;
  epoch: number;
  data: T;
  storedAtMs: number;
}

let activeSession: ViewCacheSessionToken | null = null;
let sessionEpochCounter = 0;
const store = new Map<string, CacheEntry<unknown>>();
const prefetchedImages = new Set<string>();
const MAX_CACHE_ENTRIES = 60;
const MAX_PREFETCHED_IMAGES = 200;

/**
 * 绑定当前已验证登录会话：
 * - 切换账号或显式重新登录（forceNew）时递增会话代次并立即清空所有旧缓存；
 * - 任何携带旧代次令牌的迟到响应都无法回写缓存或覆盖当前视图。
 */
export function beginAuthSession(
  userId: string,
  options?: { forceNew?: boolean },
): ViewCacheSessionToken {
  if (!options?.forceNew && activeSession && activeSession.userId === userId) {
    return activeSession;
  }
  sessionEpochCounter += 1;
  activeSession = { userId, epoch: sessionEpochCounter };
  store.clear();
  prefetchedImages.clear();
  return activeSession;
}

/** 登出、401 登录失效或会话校验失败时立即使当前会话与全部在途令牌失效，并清空缓存 */
export function invalidateAuthSession(): void {
  sessionEpochCounter += 1;
  activeSession = null;
  store.clear();
  prefetchedImages.clear();
}

export function getViewCacheToken(): ViewCacheSessionToken | null {
  return activeSession;
}

export function getVerifiedSessionUserId(): string | null {
  return activeSession?.userId ?? null;
}

export function isViewCacheTokenValid(
  token: ViewCacheSessionToken | null | undefined,
): boolean {
  if (!token || !activeSession) return false;
  return activeSession.userId === token.userId && activeSession.epoch === token.epoch;
}

/**
 * 读取当前登录会话隔离的视图缓存（切页瞬间渲染旧快照，后台静默刷新保持数据最新）。
 * 若账号切换、重新登录、401 失效或超出有效期自动视为未命中，绝不跨账号或失效后泄露数据。
 */
export function getViewCache<T>(key: string, maxAgeMs = 60_000): T | null {
  if (!activeSession) return null;
  const entry = store.get(key);
  if (!entry) return null;
  if (entry.userId !== activeSession.userId || entry.epoch !== activeSession.epoch) {
    store.delete(key);
    return null;
  }
  if (Date.now() - entry.storedAtMs > maxAgeMs) {
    return null;
  }
  return entry.data as T;
}

/**
 * 写入视图缓存，必须传入发起请求前捕获的会话令牌。
 * 若请求返回时会话已切换、重新登录或失效，直接丢弃写入并返回 false。
 */
export function setViewCache<T>(
  key: string,
  data: T,
  token: ViewCacheSessionToken | null,
): boolean {
  if (!token || !isViewCacheTokenValid(token)) return false;
  if (store.has(key)) store.delete(key);
  store.set(key, {
    userId: token.userId,
    epoch: token.epoch,
    data,
    storedAtMs: Date.now(),
  });
  while (store.size > MAX_CACHE_ENTRIES) {
    const oldest = store.keys().next().value;
    if (!oldest) break;
    store.delete(oldest);
  }
  return true;
}

export function clearViewCache(): void {
  store.clear();
  prefetchedImages.clear();
}

/** 去重预加载图片 URL 到浏览器缓存（用于封面悬停预热预览图、首屏加速等） */
export function prefetchImageUrl(url: string | null | undefined): void {
  if (!url || typeof window === 'undefined') return;
  if (prefetchedImages.has(url)) return;
  if (prefetchedImages.size >= MAX_PREFETCHED_IMAGES) {
    const oldest = prefetchedImages.values().next().value;
    if (oldest) prefetchedImages.delete(oldest);
  }
  prefetchedImages.add(url);
  const img = new Image();
  img.decoding = 'async';
  img.src = url;
}
