import React, { useEffect, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { ModalPortal } from './ModalPortal';

export interface ConfirmDialogConfig {
  mode: 'confirm';
  title: string;
  description: string;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void | Promise<void>;
}

export interface PromptDialogConfig {
  mode: 'prompt';
  title: string;
  description?: string;
  label: string;
  placeholder?: string;
  defaultValue?: string;
  required?: boolean;
  confirmLabel?: string;
  onSubmit: (value: string) => void | Promise<void>;
}

export interface PasswordDialogConfig {
  mode: 'password';
  title: string;
  description?: string;
  confirmLabel?: string;
  onSubmit: (password: string) => void | Promise<void>;
}

export type DialogConfig = ConfirmDialogConfig | PromptDialogConfig | PasswordDialogConfig;

interface DialogModalProps {
  config: DialogConfig | null;
  onClose: () => void;
}

export function DialogModal({ config, onClose }: DialogModalProps) {
  const [value, setValue] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!config) return;
    setError('');
    setBusy(false);
    setConfirmPwd('');
    setValue(config.mode === 'prompt' ? config.defaultValue ?? '' : '');
  }, [config]);

  useEffect(() => {
    if (!config) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [config, busy, onClose]);

  if (!config) return null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!config || busy) return;
    setError('');

    if (config.mode === 'prompt') {
      if (config.required !== false && !value.trim()) {
        setError(`请填写${config.label}`);
        return;
      }
      setBusy(true);
      try {
        await config.onSubmit(value.trim());
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : '操作失败，请重试');
      } finally {
        setBusy(false);
      }
      return;
    }

    if (config.mode === 'password') {
      if (value.length < 6) {
        setError('新密码至少需要 6 位');
        return;
      }
      if (value !== confirmPwd) {
        setError('两次输入的密码不一致');
        return;
      }
      setBusy(true);
      try {
        await config.onSubmit(value);
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : '操作失败，请重试');
      } finally {
        setBusy(false);
      }
      return;
    }

    setBusy(true);
    try {
      await config.onConfirm();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalPortal>
      <div
        className="luobi-backdrop-enter fixed inset-0 z-[70] bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
        onClick={() => !busy && onClose()}
      >
        <div
          className="luobi-modal-enter bg-paper text-ink rounded-2xl border border-line shadow-2xl w-full max-w-md max-h-[90vh] overflow-y-auto p-6"
          onClick={(e) => e.stopPropagation()}
        >
        <div className="flex items-start justify-between gap-3 mb-3">
          <div className="flex items-center gap-2">
            {config.mode === 'confirm' && config.danger && (
              <AlertTriangle className="w-5 h-5 text-red-500 shrink-0" />
            )}
            <h3 className="text-base font-semibold">{config.title}</h3>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="text-ink-muted hover:text-ink cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {config.description && (
          <p className="text-xs text-ink-secondary leading-relaxed mb-4 whitespace-pre-wrap">
            {config.description}
          </p>
        )}

        <form onSubmit={handleSubmit} className="space-y-3.5">
          {config.mode === 'prompt' && (
            <div>
              <label className="block text-xs text-ink-secondary mb-1">{config.label}</label>
              <input
                type="text"
                autoFocus
                value={value}
                onChange={(e) => setValue(e.target.value)}
                placeholder={config.placeholder}
                className="w-full px-3 py-2 text-sm bg-surface border border-line-strong rounded-xl text-ink placeholder:text-ink-muted focus:bg-paper focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15 transition"
              />
            </div>
          )}

          {config.mode === 'password' && (
            <>
              <div>
                <label className="block text-xs text-ink-secondary mb-1">新密码（至少 6 位）</label>
                <input
                  type="password"
                  autoFocus
                  required
                  minLength={6}
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-surface border border-line-strong rounded-xl text-ink focus:bg-paper focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15 transition"
                />
              </div>
              <div>
                <label className="block text-xs text-ink-secondary mb-1">再次确认新密码</label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={confirmPwd}
                  onChange={(e) => setConfirmPwd(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-surface border border-line-strong rounded-xl text-ink focus:bg-paper focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15 transition"
                />
              </div>
            </>
          )}

          {error && (
            <div className="text-xs text-red-600 dark:text-red-300 bg-red-500/10 border border-red-500/25 rounded-lg px-3 py-2">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="px-4 py-2 text-xs rounded-lg border border-line-strong text-ink-secondary hover:bg-subtle cursor-pointer"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={busy}
              className={`px-5 py-2 text-xs font-medium rounded-lg disabled:opacity-50 transition cursor-pointer ${
                config.mode === 'confirm' && config.danger
                  ? 'bg-red-600 hover:bg-red-700 text-white'
                  : 'bg-brand-solid hover:bg-brand-solid-hover text-on-brand'
              }`}
            >
              {busy ? '处理中...' : config.confirmLabel || '确定'}
            </button>
          </div>
        </form>
      </div>
    </div>
    </ModalPortal>
  );
}
