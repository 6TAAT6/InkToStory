import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { UserDTO } from '@luobi/shared';
import { ApiError, apiFetch } from '../lib/api';

interface AuthContextValue {
  user: UserDTO | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<UserDTO>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/** 仅由服务端 /api/auth/me 或 /api/auth/login 校验通过后写入的当前登录用户 ID（纯内存，供根级 ErrorBoundary 严格隔离草稿） */
let verifiedCurrentUserId: string | null = null;

export function getVerifiedAuthUserId(): string | null {
  return verifiedCurrentUserId;
}

/** 退出登录或会话失效时清除本地暂存草稿，避免公用电脑遗留作者稿件 */
export function clearLocalNovelDrafts(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('luobi_draft_')) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    // 忽略浏览器存储受限异常
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<UserDTO | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const res = await apiFetch<{ user: UserDTO }>('/api/auth/me');
      verifiedCurrentUserId = res.user.id;
      setUser(res.user);
    } catch (err) {
      verifiedCurrentUserId = null;
      setUser(null);
      // 仅在服务端明确返回 401 登录失效时清除本机草稿，断网或 5xx 临时波动绝不删草稿
      if (err instanceof ApiError && err.status === 401) {
        clearLocalNovelDrafts();
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const login = useCallback(async (username: string, password: string) => {
    const res = await apiFetch<{ user: UserDTO }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    verifiedCurrentUserId = res.user.id;
    setUser(res.user);
    return res.user;
  }, []);

  const logout = useCallback(async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } finally {
      verifiedCurrentUserId = null;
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
