import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { UserDTO } from '@luobi/shared';
import { ApiError, apiFetch, subscribeUnauthorized } from '../lib/api';
import {
  beginAuthSession,
  getVerifiedSessionUserId,
  invalidateAuthSession,
} from '../lib/view-cache';

interface AuthContextValue {
  user: UserDTO | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<UserDTO>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function getVerifiedAuthUserId(): string | null {
  return getVerifiedSessionUserId();
}

/** 退出登录或会话校验失效时清除本地暂存草稿；可传入 keepUserId 在切号时仅清除其他账号草稿 */
export function clearLocalNovelDrafts(keepUserId?: string): void {
  try {
    const keepPrefix = keepUserId ? `luobi_draft_${keepUserId}_` : null;
    const keepReceiptKey = keepUserId ? `luobi_draft_sync_receipts_${keepUserId}` : null;
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith('luobi_draft_')) continue;
      if (keepPrefix && (k.startsWith(keepPrefix) || k === keepReceiptKey)) continue;
      keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    // 忽略浏览器存储受限异常
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<UserDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const authOpSeqRef = useRef(0);

  useEffect(() => {
    return subscribeUnauthorized(() => {
      authOpSeqRef.current += 1;
      invalidateAuthSession();
      // 普通业务 401 立即销毁内存缓存并退回登录页，但保留按 userId 严格隔离的本机未同步草稿，避免作者在写稿件因会话过期丢失；若后续换号登录会自动清理旧账号草稿
      setUser(null);
      setLoading(false);
    });
  }, []);

  const refresh = useCallback(async () => {
    const mySeq = ++authOpSeqRef.current;
    try {
      const res = await apiFetch<{ user: UserDTO }>('/api/auth/me');
      if (authOpSeqRef.current !== mySeq) return;
      beginAuthSession(res.user.id);
      setUser(res.user);
    } catch (err) {
      if (authOpSeqRef.current !== mySeq) return;
      invalidateAuthSession();
      setUser(null);
      // 仅在服务端明确返回 401 登录失效时清除本机草稿，断网或 5xx 临时波动绝不删草稿
      if (err instanceof ApiError && err.status === 401) {
        clearLocalNovelDrafts();
      }
    } finally {
      if (authOpSeqRef.current === mySeq) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const login = useCallback(async (username: string, password: string) => {
    const mySeq = ++authOpSeqRef.current;
    const res = await apiFetch<{ user: UserDTO }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    if (authOpSeqRef.current !== mySeq) return res.user;
    // 每次重新登录（含同账号重新登录）都生成全新会话代次，使所有旧在途请求自然失效；并清理其他账号遗留草稿
    clearLocalNovelDrafts(res.user.id);
    beginAuthSession(res.user.id, { forceNew: true });
    setUser(res.user);
    return res.user;
  }, []);

  const logout = useCallback(async () => {
    authOpSeqRef.current += 1;
    invalidateAuthSession();
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } finally {
      invalidateAuthSession();
      clearLocalNovelDrafts();
      setUser(null);
    }
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ user, loading, login, logout, refresh }),
    [user, loading, login, logout, refresh],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth 必须在 AuthProvider 内使用');
  return ctx;
}
