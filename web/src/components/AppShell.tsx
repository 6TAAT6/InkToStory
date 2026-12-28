import React, { useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Feather,
  Flame,
  KeyRound,
  LogOut,
  MessageSquare,
  Moon,
  RefreshCw,
  Send,
  Settings,
  Settings2,
  Sparkles,
  Sun,
  X,
} from 'lucide-react';
import { useAuth } from '../stores/auth';
import { useTheme } from '../stores/theme';
import { useAppVersion, useVersionChecking } from '../stores/version';
import { apiFetch } from '../lib/api';
import { DialogModal, type DialogConfig } from './DialogModal';
import { EditorAiSettingsModal } from './EditorAiSettingsModal';
import { ModalPortal } from './ModalPortal';

export type NavSection = 'works' | 'chat' | 'skills' | 'trends' | 'submissions' | 'admin';

interface AppShellProps {
  active: NavSection;
  onNavigate: (section: NavSection) => void;
  onPreloadSection?: (section: NavSection) => void;
  children: React.ReactNode;
}

interface VersionCheckMenuItemProps {
  versionTip: string;
  onVersionTipChange: (tip: string) => void;
}

/** 独立订阅 checking 状态，避免每 2 分钟后台轮询引发整棵 AppShell 重渲染 */
function VersionCheckMenuItem({ versionTip, onVersionTipChange }: VersionCheckMenuItemProps) {
  const {
    displayVersion,
    latestInfo,
    hasUpdate,
    mustUpdate,
    updating,
    checkNow,
    applyUpdate,
  } = useAppVersion();
  const checking = useVersionChecking();

  return (
    <button
      type="button"
      role="menuitem"
      disabled={checking || updating}
      onClick={() => {
        if (hasUpdate) {
          void applyUpdate();
          return;
        }
        onVersionTipChange('');
        void checkNow().then((res) => {
          if (res.hasUpdate) {
            onVersionTipChange('');
          } else if (res.checked) {
            onVersionTipChange('已是最新');
          } else {
            onVersionTipChange('检查失败');
          }
        });
      }}
      className="w-full px-2.5 py-2 rounded-xl text-xs text-ink hover:bg-subtle/80 flex items-center justify-between gap-2 transition cursor-pointer disabled:opacity-60"
    >
      <span className="flex items-center gap-2 min-w-0">
        <RefreshCw
          className={`w-3.5 h-3.5 shrink-0 ${
            hasUpdate
              ? mustUpdate
                ? 'text-amber-600 dark:text-amber-400'
                : 'text-brand'
              : 'text-ink-secondary'
          } ${checking || updating ? 'animate-spin' : ''}`}
        />
        <span
          className={
            hasUpdate
              ? mustUpdate
                ? 'text-amber-700 dark:text-amber-300 font-medium truncate'
                : 'text-brand font-medium truncate'
              : 'truncate'
          }
        >
          {updating
            ? '正在更新…'
            : hasUpdate
              ? latestInfo && latestInfo.displayVersion !== displayVersion
                ? `更新至 ${latestInfo.displayVersion}`
                : '更新到新版'
              : '检查更新'}
        </span>
      </span>
      {hasUpdate ? (
        <span
          aria-hidden="true"
          className={`w-2 h-2 rounded-full shrink-0 ${
            mustUpdate ? 'bg-amber-500' : 'bg-brand'
          }`}
        />
      ) : (
        <span className="text-[10.5px] text-ink-muted shrink-0 tabular-nums">
          {checking ? '检查中…' : versionTip || displayVersion}
        </span>
      )}
    </button>
  );
}

export function AppShell({ active, onNavigate, onPreloadSection, children }: AppShellProps) {
  const { user, logout } = useAuth();
  const { darkMode, toggleDarkMode } = useTheme();
  const {
    displayVersion,
    latestInfo,
    hasUpdate,
    mustUpdate,
    reopenBanner,
  } = useAppVersion();
  const [pwdOpen, setPwdOpen] = useState(false);
  const [editorAiSettingsOpen, setEditorAiSettingsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [versionTip, setVersionTip] = useState('');
  const settingsAnchorRef = useRef<HTMLDivElement | null>(null);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [pwdMsg, setPwdMsg] = useState('');
  const [pwdSaving, setPwdSaving] = useState(false);
  const [dialog, setDialog] = useState<DialogConfig | null>(null);

  useEffect(() => {
    if (!settingsOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        settingsAnchorRef.current &&
        !settingsAnchorRef.current.contains(e.target as Node)
      ) {
        setSettingsOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSettingsOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [settingsOpen]);

  const navItems: Array<{
    key: NavSection;
    label: string;
    icon: React.ReactNode;
    adminOnly?: boolean;
  }> = [
    { key: 'works', label: '我的作品', icon: <BookOpen className="w-5 h-5" /> },
    { key: 'chat', label: '自由对话', icon: <MessageSquare className="w-5 h-5" /> },
    { key: 'skills', label: '技能库', icon: <Sparkles className="w-5 h-5" /> },
    { key: 'trends', label: '风向标', icon: <Flame className="w-5 h-5" /> },
    { key: 'submissions', label: '交稿中心', icon: <Send className="w-5 h-5" /> },
    {
      key: 'admin',
      label: '后台配置',
      icon: <Settings className="w-5 h-5" />,
      adminOnly: true,
    },
  ];

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault();
    setPwdMsg('');
    if (newPassword !== confirmPassword) {
      setPwdMsg('两次输入的新密码不一致');
      return;
    }
    setPwdSaving(true);
    try {
      await apiFetch('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      setPwdMsg('密码已修改，其他已登录设备需重新登录');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setTimeout(() => {
        setPwdOpen(false);
        setPwdMsg('');
      }, 1000);
    } catch (err) {
      setPwdMsg(err instanceof Error ? err.message : '修改密码失败');
    } finally {
      setPwdSaving(false);
    }
  }

  return (
    <div className="min-h-screen flex bg-app text-ink transition-colors duration-200">
      <aside className="sticky top-0 h-screen w-[68px] shrink-0 bg-surface border-r border-line flex flex-col items-center py-4 justify-between select-none z-30">
        <div className="shrink-0 flex flex-col items-center gap-1.5">
          <button
            type="button"
            onClick={() => onNavigate('works')}
            className="flex flex-col items-center gap-1.5 group cursor-pointer"
            title="落笔成章"
          >
            <div className="w-9 h-9 rounded-[10px] bg-gradient-to-br from-[#4049c8] to-[#5e68e6] text-white flex items-center justify-center shadow-[0_3px_10px_rgba(64,73,200,0.26)] group-hover:scale-105 group-active:scale-95 transition-transform duration-200 ease-out">
              <Feather className="w-[18px] h-[18px] group-hover:-rotate-6 transition-transform duration-200 ease-out" />
            </div>
            <span className="text-[10.5px] font-semibold text-ink-secondary tracking-tight">
              落笔成章
            </span>
          </button>

          <button
            type="button"
            onClick={() => {
              if (hasUpdate) {
                reopenBanner();
              } else {
                setSettingsOpen(true);
              }
            }}
            title={
              hasUpdate
                ? `当前版本 ${displayVersion}（有新版本 ${latestInfo?.displayVersion || ''} 可更新，点击查看）`
                : `当前版本 ${displayVersion}`
            }
            className="relative inline-flex items-center justify-center px-2 py-[3px] rounded-full bg-[#e8f1ff] text-[#2563eb] dark:bg-brand-soft dark:text-brand text-[9.5px] font-semibold leading-none tabular-nums tracking-tight hover:opacity-90 transition cursor-pointer"
          >
            <span>{displayVersion}</span>
            {hasUpdate && (
              <span
                aria-hidden="true"
                className={`absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full ring-2 ring-surface ${
                  mustUpdate ? 'bg-amber-500' : 'bg-[#2563eb] dark:bg-brand'
                }`}
              />
            )}
          </button>
        </div>

        <nav className="flex-1 flex flex-col items-center justify-center gap-1.5 w-full px-1.5 my-2">
          {navItems
            .filter((item) => !item.adminOnly || user?.role === 'admin')
            .map((item) => {
              const isActive = active === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => onNavigate(item.key)}
                  onPointerEnter={() => onPreloadSection?.(item.key)}
                  onFocus={() => onPreloadSection?.(item.key)}
                  className={`relative group w-full py-2.5 rounded-xl flex flex-col items-center gap-1 luobi-press cursor-pointer ${
                    isActive
                      ? 'bg-brand-soft text-brand font-semibold'
                      : 'text-ink-secondary hover:bg-subtle/80 hover:text-ink'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`absolute left-0 top-1/2 -translate-y-1/2 w-[3px] rounded-r-full bg-brand transition-all duration-200 ease-out ${
                      isActive ? 'h-5 opacity-100' : 'h-0 opacity-0'
                    }`}
                  />
                  <span className="transition-transform duration-200 ease-out group-hover:-translate-y-0.5">
                    {item.icon}
                  </span>
                  <span className="text-[10.5px] leading-none">{item.label}</span>
                </button>
              );
            })}
        </nav>

        <div
          ref={settingsAnchorRef}
          className="relative flex flex-col items-center w-full px-1.5"
        >
          {/* 底部用户头像（点击弹出设置与账号菜单：主题 / 改密 / 版本 / 退出登录） */}
          <button
            type="button"
            onClick={() => {
              setVersionTip('');
              setSettingsOpen((v) => !v);
            }}
            aria-expanded={settingsOpen}
            aria-haspopup="menu"
            className="relative flex flex-col items-center group cursor-pointer"
            title={
              hasUpdate
                ? `${user?.displayName || user?.username || '用户'}（有新版本可更新，点击打开设置）`
                : `${user?.displayName || user?.username || '用户'}（${user?.role === 'admin' ? '管理员' : '作者'} · 点击打开设置）`
            }
          >
            <div
              className={`w-9 h-9 rounded-full bg-brand-solid text-on-brand text-xs font-semibold flex items-center justify-center shadow-xs ring-2 transition ${
                settingsOpen
                  ? 'ring-brand/45'
                  : 'ring-transparent group-hover:ring-brand/30'
              }`}
            >
              {(user?.displayName || user?.username || '我').slice(0, 1)}
            </div>
            {hasUpdate && (
              <span
                aria-hidden="true"
                className={`absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full ring-2 ring-surface ${
                  mustUpdate ? 'bg-amber-500' : 'bg-brand'
                }`}
              />
            )}
          </button>

          {/* 设置弹出菜单 */}
          {settingsOpen && (
            <div
              role="menu"
              className="luobi-popover-enter origin-bottom-left absolute left-[66px] bottom-0 z-50 w-52 rounded-2xl bg-paper border border-line shadow-popover p-1.5 text-left"
            >
              <div className="px-2.5 py-2 flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-full bg-brand-solid text-on-brand text-xs font-semibold flex items-center justify-center shrink-0">
                  {(user?.displayName || user?.username || '我').slice(0, 1)}
                </div>
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-ink truncate">
                    {user?.displayName || user?.username}
                  </div>
                  <div className="text-[10.5px] text-ink-muted">
                    {user?.role === 'admin' ? '管理员' : '作者'}
                  </div>
                </div>
              </div>

              <div className="my-1 border-t border-line" />

              <button
                type="button"
                role="menuitem"
                onClick={toggleDarkMode}
                className="w-full px-2.5 py-2 rounded-xl text-xs text-ink hover:bg-subtle/80 flex items-center justify-between gap-2 transition cursor-pointer"
              >
                <span className="flex items-center gap-2">
                  {darkMode ? (
                    <Sun className="w-3.5 h-3.5 text-amber-400" />
                  ) : (
                    <Moon className="w-3.5 h-3.5 text-ink-secondary" />
                  )}
                  <span>{darkMode ? '切换日间模式' : '切换夜间模式'}</span>
                </span>
                <span className="text-[10.5px] text-ink-muted">
                  {darkMode ? '夜间' : '日间'}
                </span>
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setSettingsOpen(false);
                  setEditorAiSettingsOpen(true);
                }}
                className="w-full px-2.5 py-2 rounded-xl text-xs text-ink hover:bg-subtle/80 flex items-center gap-2 transition cursor-pointer"
              >
                <Settings2 className="w-3.5 h-3.5 text-ink-secondary" />
                <span>正文工具设置</span>
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setSettingsOpen(false);
                  setPwdOpen(true);
                }}
                className="w-full px-2.5 py-2 rounded-xl text-xs text-ink hover:bg-subtle/80 flex items-center gap-2 transition cursor-pointer"
              >
                <KeyRound className="w-3.5 h-3.5 text-ink-secondary" />
                <span>修改密码</span>
              </button>

              <VersionCheckMenuItem
                versionTip={versionTip}
                onVersionTipChange={setVersionTip}
              />

              <div className="my-1 border-t border-line" />

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setSettingsOpen(false);
                  setDialog({
                    mode: 'confirm',
                    title: '退出登录',
                    description:
                      '退出后将清除本机浏览器暂存草稿，未同步云端的内容不会保留。确定退出吗？',
                    confirmLabel: '确认退出',
                    onConfirm: () => logout(),
                  });
                }}
                className="w-full px-2.5 py-2 rounded-xl text-xs text-red-600 dark:text-red-400 hover:bg-red-500/10 flex items-center gap-2 transition cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>退出登录</span>
              </button>
            </div>
          )}
        </div>
      </aside>

      <main className="flex-1 min-w-0 flex flex-col overflow-x-clip">{children}</main>

      {pwdOpen && (
        <ModalPortal>
          <div className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4">
            <div className="luobi-modal-enter bg-paper text-ink rounded-2xl border border-line shadow-2xl w-full max-w-sm max-h-[90vh] overflow-y-auto p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-base font-semibold">修改登录密码</h3>
              <button
                type="button"
                onClick={() => setPwdOpen(false)}
                className="text-ink-muted hover:text-ink cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleChangePassword} className="space-y-3">
              <div>
                <label className="block text-xs text-ink-secondary mb-1">当前密码</label>
                <input
                  type="password"
                  required
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-surface border border-line-strong rounded-lg text-ink focus:bg-paper focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15 transition"
                />
              </div>
              <div>
                <label className="block text-xs text-ink-secondary mb-1">新密码（至少 6 位）</label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-surface border border-line-strong rounded-lg text-ink focus:bg-paper focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15 transition"
                />
              </div>
              <div>
                <label className="block text-xs text-ink-secondary mb-1">确认新密码</label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-surface border border-line-strong rounded-lg text-ink focus:bg-paper focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15 transition"
                />
              </div>
              {pwdMsg && (
                <p
                  className={`text-xs ${
                    pwdMsg.includes('已修改')
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-red-600 dark:text-red-400'
                  }`}
                >
                  {pwdMsg}
                </p>
              )}
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setPwdOpen(false)}
                  className="px-4 py-2 text-xs rounded-lg border border-line-strong text-ink-secondary hover:bg-subtle cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={pwdSaving}
                  className="px-4 py-2 text-xs font-medium rounded-lg bg-brand-solid text-on-brand hover:bg-brand-solid-hover disabled:opacity-50 cursor-pointer transition"
                >
                  {pwdSaving ? '保存中...' : '确认修改'}
                </button>
              </div>
            </form>
          </div>
        </div>
        </ModalPortal>
      )}

      <EditorAiSettingsModal
        open={editorAiSettingsOpen}
        onClose={() => setEditorAiSettingsOpen(false)}
      />

      <DialogModal config={dialog} onClose={() => setDialog(null)} />
    </div>
  );
}
