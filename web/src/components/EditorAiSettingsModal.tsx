import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  CheckCircle2,
  FileCheck,
  Loader2,
  Replace,
  RotateCcw,
  Settings2,
  Sparkles,
  Wand2,
  X,
} from 'lucide-react';
import {
  DEFAULT_EDITOR_AI_PREFERRED_MODEL,
  EDITOR_AI_ACTION_META,
  type EditorAiSettingsDTO,
  type PublicModelDTO,
  type QuickAiAction,
  type UpdateEditorAiSettingsInput,
} from '@luobi/shared';
import { apiFetch } from '../lib/api';
import { ModalPortal } from './ModalPortal';
import { CustomSelect } from './CustomSelect';

const ACTION_ICONS: Record<QuickAiAction, React.ReactNode> = {
  continue_text: <Wand2 className="w-3.5 h-3.5" />,
  continue_plot: <Sparkles className="w-3.5 h-3.5" />,
  proofread: <CheckCircle2 className="w-3.5 h-3.5" />,
  review: <FileCheck className="w-3.5 h-3.5" />,
  replace: <Replace className="w-3.5 h-3.5" />,
};

/** 特殊选择值：个人模式下表示不覆盖、继续继承管理员全站默认 */
const INHERIT_VALUE = '__INHERIT__';
/** 特殊选择值：显式选择自动匹配（优先 Gemini4hy）或跟随工具默认 */
const AUTO_VALUE = '__AUTO__';

interface DraftActionForm {
  /** INHERIT_VALUE | AUTO_VALUE | 具体 modelConfigId */
  modelSelect: string;
  modelDirty: boolean;
  prompt: string;
  promptDirty: boolean;
}

interface EditorAiSettingsFormProps {
  mode: 'user' | 'admin';
  models?: PublicModelDTO[];
  onSaved?: (settings: EditorAiSettingsDTO) => void;
  onClose?: () => void;
}

export function EditorAiSettingsForm({
  mode,
  models: externalModels,
  onSaved,
  onClose,
}: EditorAiSettingsFormProps) {
  const [models, setModels] = useState<PublicModelDTO[]>(externalModels ?? []);
  const [settings, setSettings] = useState<EditorAiSettingsDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [activeAction, setActiveAction] = useState<QuickAiAction>('proofread');
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // 本地表单草稿（严格记录 dirty 标记，绝不将未改动的继承值冻结为个人覆盖）
  const [defaultModelSelect, setDefaultModelSelect] = useState<string>(INHERIT_VALUE);
  const [defaultModelDirty, setDefaultModelDirty] = useState(false);

  const [temperature, setTemperature] = useState(0.65);
  const [temperatureEnabled, setTemperatureEnabled] = useState(true);
  const [temperatureInherit, setTemperatureInherit] = useState(false);
  const [temperatureDirty, setTemperatureDirty] = useState(false);

  const [actionForms, setActionForms] = useState<Record<QuickAiAction, DraftActionForm>>({
    continue_text: { modelSelect: INHERIT_VALUE, modelDirty: false, prompt: '', promptDirty: false },
    continue_plot: { modelSelect: INHERIT_VALUE, modelDirty: false, prompt: '', promptDirty: false },
    proofread: { modelSelect: INHERIT_VALUE, modelDirty: false, prompt: '', promptDirty: false },
    review: { modelSelect: INHERIT_VALUE, modelDirty: false, prompt: '', promptDirty: false },
    replace: { modelSelect: INHERIT_VALUE, modelDirty: false, prompt: '', promptDirty: false },
  });

  const hydrateFromSettings = useCallback(
    (cfg: EditorAiSettingsDTO) => {
      setSettings(cfg);

      if (mode === 'user') {
        if (cfg.defaultModelSource === 'user') {
          setDefaultModelSelect(cfg.defaultModelConfigId ?? AUTO_VALUE);
        } else {
          setDefaultModelSelect(INHERIT_VALUE);
        }
      } else {
        setDefaultModelSelect(cfg.defaultModelConfigId ?? AUTO_VALUE);
      }
      setDefaultModelDirty(false);

      setTemperature(cfg.temperature);
      setTemperatureEnabled(cfg.temperatureEnabled);
      setTemperatureInherit(mode === 'user' && cfg.temperatureSource !== 'user');
      setTemperatureDirty(false);

      const nextActions = {} as Record<QuickAiAction, DraftActionForm>;
      for (const meta of EDITOR_AI_ACTION_META) {
        const ac = cfg.actions[meta.action];
        let modelSelect = AUTO_VALUE;
        if (mode === 'user') {
          if (ac.modelSource === 'user') {
            modelSelect = ac.modelConfigId ?? AUTO_VALUE;
          } else {
            modelSelect = INHERIT_VALUE;
          }
        } else {
          modelSelect = ac.modelConfigId ?? AUTO_VALUE;
        }
        nextActions[meta.action] = {
          modelSelect,
          modelDirty: false,
          prompt: ac.prompt,
          promptDirty: false,
        };
      }
      setActionForms(nextActions);
    },
    [mode],
  );

  const loadData = useCallback(async () => {
    setLoading(true);
    setNotice(null);
    try {
      const endpoint =
        mode === 'admin' ? '/api/admin/editor-ai-settings' : '/api/editor-ai/settings';
      const tasks: Promise<unknown>[] = [
        apiFetch<{ settings: EditorAiSettingsDTO }>(endpoint).then((res) => {
          hydrateFromSettings(res.settings);
        }),
      ];
      if (!externalModels) {
        tasks.push(
          apiFetch<{ models: PublicModelDTO[] }>('/api/models').then((res) => {
            setModels(res.models);
          }),
        );
      }
      await Promise.all(tasks);
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '加载正文工具设置失败',
      });
    } finally {
      setLoading(false);
    }
  }, [mode, externalModels, hydrateFromSettings]);

  useEffect(() => {
    if (externalModels) {
      setModels(externalModels);
    }
  }, [externalModels]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const autoDefaultLabel = useMemo(() => {
    const resolved = settings?.resolvedDefaultModel;
    if (!resolved) {
      return `自动默认（优先 ${DEFAULT_EDITOR_AI_PREFERRED_MODEL}，暂无可用模型）`;
    }
    if (resolved.matchedPreferred) {
      return `自动默认（优先 ${DEFAULT_EDITOR_AI_PREFERRED_MODEL} · 当前：${resolved.displayName}）`;
    }
    return `自动默认（优先 ${DEFAULT_EDITOR_AI_PREFERRED_MODEL}，当前回退：${resolved.displayName}）`;
  }, [settings?.resolvedDefaultModel]);

  const defaultModelOptions = useMemo(() => {
    const list: Array<{ value: string; label: string }> = [];
    if (mode === 'user') {
      const globalLabel = settings?.globalDefaultModel?.displayName || DEFAULT_EDITOR_AI_PREFERRED_MODEL;
      list.push({
        value: INHERIT_VALUE,
        label: `跟随全站默认（当前：${globalLabel}）`,
      });
    }
    list.push({ value: AUTO_VALUE, label: autoDefaultLabel });
    for (const m of models) {
      list.push({ value: m.id, label: `${m.displayName} (${m.modelId})` });
    }
    return list;
  }, [mode, settings?.globalDefaultModel?.displayName, autoDefaultLabel, models]);

  const actionModelOptions = useMemo(() => {
    const list: Array<{ value: string; label: string }> = [];
    if (mode === 'user') {
      const ac = settings?.actions[activeAction];
      const inheritedGlobalModel =
        ac?.modelSource === 'global' && ac.modelConfigId
          ? models.find((m) => m.id === ac.modelConfigId)?.displayName
          : null;
      list.push({
        value: INHERIT_VALUE,
        label: inheritedGlobalModel
          ? `跟随全站默认（${inheritedGlobalModel}）`
          : '跟随默认（未单独指定）',
      });
    }
    list.push({ value: AUTO_VALUE, label: '跟随上方工具默认模型' });
    for (const m of models) {
      list.push({ value: m.id, label: `${m.displayName} (${m.modelId})` });
    }
    return list;
  }, [mode, settings, activeAction, models]);

  const currentMeta = useMemo(
    () => EDITOR_AI_ACTION_META.find((m) => m.action === activeAction)!,
    [activeAction],
  );
  const currentForm = actionForms[activeAction];
  const currentServerAction = settings?.actions[activeAction];
  const inheritedPrompt = currentServerAction?.inheritedPrompt ?? '';

  function updateActionForm(action: QuickAiAction, patch: Partial<DraftActionForm>) {
    setActionForms((prev) => ({
      ...prev,
      [action]: { ...prev[action], ...patch },
    }));
  }

  async function handleSave() {
    if (!settings) return;
    setSaving(true);
    setNotice(null);
    try {
      const payload: UpdateEditorAiSettingsInput = {};

      if (defaultModelDirty) {
        if (mode === 'user' && defaultModelSelect === INHERIT_VALUE) {
          payload.inheritDefaultModel = true;
        } else {
          payload.defaultModelConfigId =
            defaultModelSelect === AUTO_VALUE ? null : defaultModelSelect;
        }
      }

      if (temperatureDirty) {
        if (mode === 'user' && temperatureInherit) {
          payload.inheritTemperature = true;
        } else {
          payload.temperature = temperature;
          payload.temperatureEnabled = temperatureEnabled;
        }
      }

      const actionsPayload: NonNullable<UpdateEditorAiSettingsInput['actions']> = {};
      let hasActionChanges = false;
      for (const meta of EDITOR_AI_ACTION_META) {
        const draft = actionForms[meta.action];
        const serverAction = settings.actions[meta.action];
        const patch: {
          modelConfigId?: string | null;
          inheritModel?: boolean;
          prompt?: string | null;
        } = {};
        if (draft.modelDirty) {
          if (mode === 'user' && draft.modelSelect === INHERIT_VALUE) {
            patch.inheritModel = true;
          } else {
            patch.modelConfigId = draft.modelSelect === AUTO_VALUE ? null : draft.modelSelect;
          }
        }
        if (draft.promptDirty) {
          const trimmed = draft.prompt.trim();
          const baseline = serverAction.inheritedPrompt.trim();
          // 与继承基准一致或留空时传 null 清除当前层覆盖，保持后续动态继承
          patch.prompt = !trimmed || trimmed === baseline ? null : trimmed;
        }
        if (Object.keys(patch).length > 0) {
          actionsPayload[meta.action] = patch;
          hasActionChanges = true;
        }
      }
      if (hasActionChanges) {
        payload.actions = actionsPayload;
      }

      const endpoint =
        mode === 'admin' ? '/api/admin/editor-ai-settings' : '/api/editor-ai/settings';
      const res = await apiFetch<{ settings: EditorAiSettingsDTO }>(endpoint, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      hydrateFromSettings(res.settings);
      onSaved?.(res.settings);
      setNotice({
        type: 'success',
        text: mode === 'admin' ? '已保存全站默认正文工具设置' : '已保存正文工具设置，立即生效',
      });
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '保存设置失败',
      });
    } finally {
      setSaving(false);
    }
  }

  async function handleResetAll() {
    if (!settings) return;
    setResetting(true);
    setNotice(null);
    try {
      if (mode === 'user') {
        const res = await apiFetch<{ settings: EditorAiSettingsDTO }>(
          '/api/editor-ai/settings/reset',
          {
            method: 'POST',
            body: JSON.stringify({}),
          },
        );
        hydrateFromSettings(res.settings);
        onSaved?.(res.settings);
      } else {
        const emptyActions = {} as Record<QuickAiAction, { modelConfigId: null; prompt: null }>;
        for (const meta of EDITOR_AI_ACTION_META) {
          emptyActions[meta.action] = { modelConfigId: null, prompt: null };
        }
        const res = await apiFetch<{ settings: EditorAiSettingsDTO }>(
          '/api/admin/editor-ai-settings',
          {
            method: 'PUT',
            body: JSON.stringify({
              defaultModelConfigId: null,
              temperature: 0.65,
              temperatureEnabled: true,
              actions: emptyActions,
            }),
          },
        );
        hydrateFromSettings(res.settings);
        onSaved?.(res.settings);
      }
      setNotice({
        type: 'success',
        text:
          mode === 'user'
            ? '已清除全部个人覆盖，恢复继承全站默认设置'
            : '已恢复默认模型（优先 Gemini4hy）与内置提示词',
      });
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : '恢复默认失败',
      });
    } finally {
      setResetting(false);
    }
  }

  if (loading) {
    return (
      <div className="py-12 flex items-center justify-center gap-2 text-xs text-ink-muted">
        <Loader2 className="w-4 h-4 animate-spin text-brand" />
        <span>正在加载正文工具配置…</span>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {notice && (
        <div
          className={`px-3.5 py-2 rounded-xl text-xs border flex items-center justify-between gap-2 ${
            notice.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
              : 'bg-red-500/10 border-red-500/30 text-red-700 dark:text-red-300'
          }`}
        >
          <span>{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="opacity-70 hover:opacity-100 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 默认模型与温度参数 */}
      <div className="rounded-xl border border-line bg-surface/60 p-4 space-y-3.5">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          <div>
            <label className="block text-xs font-medium text-ink mb-1.5">
              正文工具默认模型
            </label>
            <CustomSelect
              value={defaultModelSelect}
              onChange={(val) => {
                setDefaultModelSelect(val);
                setDefaultModelDirty(true);
              }}
              options={defaultModelOptions}
              title="正文工具默认模型"
            />
            <p className="mt-1.5 text-[11px] text-ink-muted">
              独立于右侧小豹对话模型；未单独指定时优先匹配 {DEFAULT_EDITOR_AI_PREFERRED_MODEL}。
            </p>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <div className="flex items-center gap-2">
                <label className="text-xs font-medium text-ink">生成创意度（温度）</label>
                {mode === 'user' && !temperatureInherit && (
                  <button
                    type="button"
                    onClick={() => {
                      setTemperatureInherit(true);
                      setTemperatureDirty(true);
                    }}
                    className="text-[11px] text-ink-muted hover:text-brand cursor-pointer"
                  >
                    恢复继承全站
                  </button>
                )}
              </div>
              <label className="inline-flex items-center gap-1.5 text-[11px] text-ink-secondary cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={temperatureEnabled}
                  onChange={(e) => {
                    setTemperatureEnabled(e.target.checked);
                    setTemperatureInherit(false);
                    setTemperatureDirty(true);
                  }}
                  className="rounded border-line-strong accent-brand cursor-pointer"
                />
                <span>
                  {temperatureEnabled ? `已开启（${temperature.toFixed(2)}）` : '不发送温度'}
                  {mode === 'user' && temperatureInherit ? ' · 继承全站' : ''}
                </span>
              </label>
            </div>
            <div className="flex items-center gap-3 pt-1">
              <input
                type="range"
                min={0}
                max={1.5}
                step={0.05}
                disabled={!temperatureEnabled}
                value={temperature}
                onChange={(e) => {
                  setTemperature(Number(e.target.value));
                  setTemperatureInherit(false);
                  setTemperatureDirty(true);
                }}
                className="flex-1 accent-brand disabled:opacity-40 cursor-pointer"
              />
              <span className="text-xs font-medium tabular-nums w-10 text-right text-ink-secondary">
                {temperature.toFixed(2)}
              </span>
            </div>
            <p className="mt-1.5 text-[11px] text-ink-muted">
              润色与审稿建议偏低（0.4–0.7），续写与推进剧情可适当调高。
            </p>
          </div>
        </div>
      </div>

      {/* 5 项独立功能各自的模型与提示词 */}
      <div className="rounded-xl border border-line bg-paper overflow-hidden">
        <div className="px-3 py-2 border-b border-line bg-surface/70 flex items-center gap-1 overflow-x-auto no-scrollbar">
          {EDITOR_AI_ACTION_META.map((item) => {
            const isActive = activeAction === item.action;
            const form = actionForms[item.action];
            const serverAc = settings?.actions[item.action];
            const isCustomized =
              (mode === 'user' ? form.modelSelect !== INHERIT_VALUE : form.modelSelect !== AUTO_VALUE) ||
              (Boolean(serverAc) && form.prompt.trim() !== serverAc!.inheritedPrompt.trim());
            return (
              <button
                key={item.action}
                type="button"
                onClick={() => setActiveAction(item.action)}
                className={`relative px-3 py-1.5 text-xs rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap transition cursor-pointer ${
                  isActive
                    ? 'bg-brand-soft text-brand font-semibold'
                    : 'text-ink-secondary hover:bg-subtle hover:text-ink'
                }`}
              >
                <span>{ACTION_ICONS[item.action]}</span>
                <span>{item.label}</span>
                {isCustomized && (
                  <span
                    className="w-1.5 h-1.5 rounded-full bg-brand shrink-0"
                    title="当前层已自定义"
                  />
                )}
              </button>
            );
          })}
        </div>

        <div className="p-4 space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-sm font-semibold text-ink">{currentMeta.label}</div>
              <p className="text-xs text-ink-muted mt-0.5">{currentMeta.description}</p>
            </div>
            <div className="w-full sm:w-64">
              <CustomSelect
                value={currentForm.modelSelect}
                onChange={(val) =>
                  updateActionForm(activeAction, { modelSelect: val, modelDirty: true })
                }
                options={actionModelOptions}
                title={`${currentMeta.label}专用模型`}
                variant="compact"
              />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-medium text-ink">
                功能提示词（
                {currentForm.prompt.trim() === inheritedPrompt.trim()
                  ? mode === 'user'
                    ? '当前继承默认'
                    : '当前为内置默认'
                  : '当前已自定义'}
                ）
              </label>
              <button
                type="button"
                onClick={() =>
                  updateActionForm(activeAction, {
                    prompt: inheritedPrompt,
                    promptDirty: true,
                  })
                }
                className="text-[11px] text-ink-secondary hover:text-brand inline-flex items-center gap-1 cursor-pointer transition"
              >
                <RotateCcw className="w-3 h-3" />
                <span>{mode === 'user' ? '恢复继承默认提示词' : '恢复内置默认提示词'}</span>
              </button>
            </div>
            <textarea
              rows={8}
              value={currentForm.prompt}
              onChange={(e) =>
                updateActionForm(activeAction, { prompt: e.target.value, promptDirty: true })
              }
              placeholder="请输入该功能执行时使用的系统提示词…"
              className="w-full px-3.5 py-2.5 text-xs leading-relaxed rounded-xl border border-line-strong bg-surface/50 focus:bg-paper text-ink placeholder:text-ink-muted focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15 transition resize-y"
            />
          </div>
        </div>
      </div>

      {/* 底部操作栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <button
          type="button"
          disabled={saving || resetting}
          onClick={() => void handleResetAll()}
          className="px-3 py-2 text-xs rounded-lg border border-line-strong text-ink-secondary hover:bg-subtle disabled:opacity-50 inline-flex items-center gap-1.5 transition cursor-pointer"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          <span>{resetting ? '恢复中…' : '恢复全部默认'}</span>
        </button>

        <div className="flex items-center gap-2">
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs rounded-lg border border-line-strong text-ink-secondary hover:bg-subtle transition cursor-pointer"
            >
              关闭
            </button>
          )}
          <button
            type="button"
            disabled={saving || resetting}
            onClick={() => void handleSave()}
            className="px-4 py-2 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand disabled:opacity-50 inline-flex items-center gap-1.5 transition cursor-pointer shadow-xs"
          >
            {saving ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Check className="w-3.5 h-3.5" />
            )}
            <span>{saving ? '保存中…' : '保存设置'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

interface EditorAiSettingsModalProps {
  open: boolean;
  models?: PublicModelDTO[];
  onSaved?: (settings: EditorAiSettingsDTO) => void;
  onClose: () => void;
}

export function EditorAiSettingsModal({
  open,
  models,
  onSaved,
  onClose,
}: EditorAiSettingsModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <ModalPortal>
      <div className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-5">
        <div className="luobi-modal-enter bg-paper text-ink rounded-2xl border border-line shadow-2xl w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden">
        <div className="px-5 py-3.5 border-b border-line flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-brand-soft text-brand flex items-center justify-center shrink-0">
              <Settings2 className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-ink truncate">正文工具设置（独立模型与提示词）</h3>
              <p className="text-[11px] text-ink-muted truncate">
                用于续写正文、推进剧情、纠错润色、防吃书审稿与润色选段，独立于右侧小豹对话
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-ink-muted hover:bg-subtle hover:text-ink cursor-pointer"
            aria-label="关闭设置弹窗"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto flex-1">
          <EditorAiSettingsForm mode="user" models={models} onSaved={onSaved} onClose={onClose} />
        </div>
      </div>
    </div>
    </ModalPortal>
  );
}
