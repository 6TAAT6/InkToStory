import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Globe,
  Loader2,
  Minimize2,
  RefreshCw,
  Sparkles,
  UserRound,
  X,
} from 'lucide-react';
import type {
  ApplyCharacterItemInput,
  ApplyWorldSettingItemInput,
  BatchApplySettingsResponseDTO,
  ExtractSettingsResponseDTO,
  SettingApplyMode,
  SettingExtractScope,
  SettingExtractSource,
} from '@luobi/shared';
import { apiFetch, isAbortError } from '../lib/api';
import { ModalPortal } from './ModalPortal';

export interface SettingsExtractRequest {
  source: SettingExtractSource;
  scope: SettingExtractScope;
  sourceText?: string;
  modelConfigId?: string | null;
}

interface EditableCharacterItem {
  key: string;
  selected: boolean;
  mode: SettingApplyMode;
  matchedExistingId: string | null;
  matchedExistingName: string | null;
  name: string;
  aliasesText: string;
  roleType: string;
  profileText: string;
  currentStateText: string;
}

interface EditableWorldItem {
  key: string;
  selected: boolean;
  mode: SettingApplyMode;
  matchedExistingId: string | null;
  matchedExistingTitle: string | null;
  category: string;
  title: string;
  contentText: string;
}

export interface SettingsExtractTaskStatus {
  phase: 'loading' | 'ready' | 'error';
  totalCount: number;
  characterCount: number;
  worldCount: number;
  errorMsg: string;
}

export interface SettingsExtractModalProps {
  workId: string;
  request: SettingsExtractRequest;
  minimized?: boolean;
  onMinimize?: () => void;
  onStatusChange?: (status: SettingsExtractTaskStatus) => void;
  onClose: () => void;
  onApplied: (result: BatchApplySettingsResponseDTO) => Promise<void> | void;
}

function getModalTitle(request: SettingsExtractRequest): string {
  if (request.source === 'outline') {
    if (request.scope === 'characters') return '从大纲提取人物卡片';
    if (request.scope === 'world_settings') return '从大纲提取世界观设定';
    return '从大纲提取人物与世界观';
  }
  return '存入人物卡与世界观';
}

function getLoadingLabel(request: SettingsExtractRequest): string {
  if (request.source === 'outline') {
    if (request.scope === 'characters') return '正在梳理本书大纲中的主要人物…';
    if (request.scope === 'world_settings') return '正在梳理本书大纲中的世界观设定…';
    return '正在从本书大纲提取人物与世界观…';
  }
  return '正在结合本书大纲整理人物卡与世界观…';
}

export function SettingsExtractModal({
  workId,
  request,
  minimized = false,
  onMinimize,
  onStatusChange,
  onClose,
  onApplied,
}: SettingsExtractModalProps) {
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [errorMsg, setErrorMsg] = useState('');
  const [modelName, setModelName] = useState('');
  const [characters, setCharacters] = useState<EditableCharacterItem[]>([]);
  const [worldSettings, setWorldSettings] = useState<EditableWorldItem[]>([]);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState('');
  const abortRef = useRef<AbortController | null>(null);

  const runExtract = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase('loading');
    setErrorMsg('');
    setApplyError('');
    try {
      const res = await apiFetch<ExtractSettingsResponseDTO>(
        `/api/works/${workId}/settings/extract`,
        {
          method: 'POST',
          signal: controller.signal,
          body: JSON.stringify({
            source: request.source,
            scope: request.scope,
            sourceText: request.sourceText,
            modelConfigId: request.modelConfigId ?? null,
          }),
        },
      );
      if (controller.signal.aborted) return;
      setModelName(res.modelDisplayName);
      setCharacters(
        res.characters.map((ch, idx) => ({
          key: `char-${idx}-${ch.name}`,
          selected: true,
          mode: ch.matchedExistingId ? 'append' : 'create',
          matchedExistingId: ch.matchedExistingId,
          matchedExistingName: ch.matchedExistingName,
          name: ch.name,
          aliasesText: ch.aliases.join('、'),
          roleType: ch.roleType,
          profileText: ch.profileText,
          currentStateText: ch.currentStateText,
        })),
      );
      setWorldSettings(
        res.worldSettings.map((ws, idx) => ({
          key: `world-${idx}-${ws.title}`,
          selected: true,
          mode: ws.matchedExistingId ? 'append' : 'create',
          matchedExistingId: ws.matchedExistingId,
          matchedExistingTitle: ws.matchedExistingTitle,
          category: ws.category,
          title: ws.title,
          contentText: ws.contentText,
        })),
      );
      setPhase('ready');
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setErrorMsg(err instanceof Error ? err.message : '提取失败，请稍后重试');
      setPhase('error');
    }
  }, [workId, request.source, request.scope, request.sourceText, request.modelConfigId]);

  useEffect(() => {
    void runExtract();
    return () => {
      abortRef.current?.abort();
    };
  }, [runExtract]);

  const characterCount = characters.length;
  const worldCount = worldSettings.length;
  const totalCount = characterCount + worldCount;
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  useEffect(() => {
    onStatusChangeRef.current?.({ phase, totalCount, characterCount, worldCount, errorMsg });
  }, [phase, totalCount, characterCount, worldCount, errorMsg]);

  const stats = useMemo(() => {
    let selectedChars = 0;
    let selectedWorlds = 0;
    let createCount = 0;
    let appendCount = 0;
    let overwriteCount = 0;
    for (const c of characters) {
      if (!c.selected) continue;
      selectedChars += 1;
      if (c.matchedExistingId && c.mode === 'overwrite') overwriteCount += 1;
      else if (c.matchedExistingId && c.mode === 'append') appendCount += 1;
      else createCount += 1;
    }
    for (const w of worldSettings) {
      if (!w.selected) continue;
      selectedWorlds += 1;
      if (w.matchedExistingId && w.mode === 'overwrite') overwriteCount += 1;
      else if (w.matchedExistingId && w.mode === 'append') appendCount += 1;
      else createCount += 1;
    }
    return {
      selectedTotal: selectedChars + selectedWorlds,
      selectedChars,
      selectedWorlds,
      createCount,
      appendCount,
      overwriteCount,
    };
  }, [characters, worldSettings]);

  const allSelected = totalCount > 0 && stats.selectedTotal === totalCount;

  function toggleAll(next: boolean) {
    setCharacters((prev) => prev.map((c) => ({ ...c, selected: next })));
    setWorldSettings((prev) => prev.map((w) => ({ ...w, selected: next })));
  }

  async function handleConfirmApply() {
    if (applying || stats.selectedTotal === 0) return;
    setApplyError('');

    const selectedCharacters: ApplyCharacterItemInput[] = [];
    for (const c of characters) {
      if (!c.selected) continue;
      const trimmedName = c.name.trim();
      if (!trimmedName) {
        setApplyError('有已勾选的人物未填写姓名，请补全或取消勾选后再存入。');
        return;
      }
      const aliases = c.aliasesText
        .split(/[、,，/；;\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      selectedCharacters.push({
        mode: c.matchedExistingId ? c.mode : 'create',
        existingId: c.matchedExistingId,
        name: trimmedName,
        aliases,
        roleType: c.roleType.trim() || '主要角色',
        profileText: c.profileText.trim(),
        currentStateText: c.currentStateText.trim(),
      });
    }

    const selectedWorlds: ApplyWorldSettingItemInput[] = [];
    for (const w of worldSettings) {
      if (!w.selected) continue;
      const trimmedTitle = w.title.trim();
      if (!trimmedTitle) {
        setApplyError('有已勾选的世界观设定未填写标题，请补全或取消勾选后再存入。');
        return;
      }
      selectedWorlds.push({
        mode: w.matchedExistingId ? w.mode : 'create',
        existingId: w.matchedExistingId,
        category: w.category.trim() || '世界规则',
        title: trimmedTitle,
        contentText: w.contentText.trim(),
      });
    }

    setApplying(true);
    try {
      const res = await apiFetch<BatchApplySettingsResponseDTO>(
        `/api/works/${workId}/settings/apply`,
        {
          method: 'POST',
          body: JSON.stringify({
            characters: selectedCharacters,
            worldSettings: selectedWorlds,
          }),
        },
      );
      await onApplied(res);
      onClose();
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : '存入失败，请稍后重试');
    } finally {
      setApplying(false);
    }
  }

  const inputSurface =
    'bg-surface border-line-strong text-ink placeholder:text-ink-muted focus:bg-paper focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15 transition';

  if (minimized) {
    return null;
  }

  return (
    <ModalPortal>
      <div
        className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/50 backdrop-blur-[1px] flex items-center justify-center p-3 sm:p-5"
        onClick={() => {
        if (applying) return;
        // 提取进行中点遮罩优先缩小到后台，避免误触中断耗时的后台整理
        if (phase === 'loading' && onMinimize) {
          onMinimize();
          return;
        }
        onClose();
      }}
    >
      <div
        className="luobi-modal-enter w-full max-w-3xl max-h-[88vh] rounded-2xl border border-line bg-paper text-ink shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶栏 */}
        <div className="px-4 sm:px-5 py-3.5 border-b border-line flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-7 h-7 rounded-lg bg-brand-soft text-brand flex items-center justify-center shrink-0">
              <Sparkles className="w-4 h-4" />
            </span>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-ink truncate">{getModalTitle(request)}</h3>
              <p className="text-[11px] text-ink-muted truncate">
                {request.source === 'chat_reply'
                  ? '已结合本书大纲整理候选设定，勾选确认后才会写入左侧书库'
                  : '仅提取大纲中已出现的核心设定，勾选确认后才会写入左侧书库'}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {onMinimize && !applying && (
              <button
                type="button"
                onClick={onMinimize}
                title="缩小到后台继续生成"
                aria-label="缩小到后台"
                className="px-2 py-1 rounded-lg text-xs text-ink-secondary hover:text-brand hover:bg-brand-soft flex items-center gap-1 luobi-press cursor-pointer"
              >
                <Minimize2 className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">缩小到后台</span>
              </button>
            )}
            <button
              type="button"
              disabled={applying}
              onClick={onClose}
              aria-label="关闭弹窗"
              className="p-1.5 rounded-lg text-ink-muted hover:text-ink hover:bg-subtle disabled:opacity-40 cursor-pointer transition"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* 主体区域 */}
        <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-5">
          {phase === 'loading' && (
            <div className="py-16 flex flex-col items-center justify-center text-center gap-3">
              <Loader2 className="w-7 h-7 text-brand animate-spin" />
              <div className="text-sm font-medium text-ink">{getLoadingLabel(request)}</div>
              <div className="text-xs text-ink-muted">
                大纲较长或使用深度思考模型可能需要数十秒，可先缩小到后台继续写作
              </div>
              {onMinimize && (
                <button
                  type="button"
                  onClick={onMinimize}
                  className="mt-1 px-3.5 py-1.5 rounded-lg bg-brand-soft text-brand hover:bg-brand-solid hover:text-on-brand text-xs font-medium flex items-center gap-1.5 luobi-press cursor-pointer"
                >
                  <Minimize2 className="w-3.5 h-3.5" />
                  <span>缩小到后台，边写边等</span>
                </button>
              )}
            </div>
          )}

          {phase === 'error' && (
            <div className="py-12 flex flex-col items-center justify-center text-center gap-3 max-w-md mx-auto">
              <div className="w-10 h-10 rounded-full bg-red-500/10 text-red-500 flex items-center justify-center">
                <AlertCircle className="w-5 h-5" />
              </div>
              <div className="text-sm font-medium text-ink">暂时没能整理出设定</div>
              <p className="text-xs text-ink-secondary leading-relaxed">{errorMsg}</p>
              <button
                type="button"
                onClick={() => void runExtract()}
                className="mt-1 px-3.5 py-1.5 rounded-lg bg-brand-soft text-brand hover:bg-brand-solid hover:text-on-brand text-xs font-medium flex items-center gap-1.5 transition cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>重新提取</span>
              </button>
            </div>
          )}

          {phase === 'ready' && totalCount === 0 && (
            <div className="py-12 flex flex-col items-center justify-center text-center gap-3 max-w-md mx-auto">
              <div className="w-10 h-10 rounded-full bg-subtle text-ink-muted flex items-center justify-center">
                <Sparkles className="w-5 h-5" />
              </div>
              <div className="text-sm font-medium text-ink">暂未识别出可入库的设定</div>
              <p className="text-xs text-ink-secondary leading-relaxed">
                {request.source === 'chat_reply'
                  ? '这条回复里没有明确的人物设定或世界观条目。你可以让小豹展开具体人物小传或世界观规则后再点「存设定」。'
                  : '当前大纲中暂未识别出明确的人物姓名或世界观规则。补充总纲或卷章纲后再试即可。'}
              </p>
              <button
                type="button"
                onClick={() => void runExtract()}
                className="mt-1 px-3.5 py-1.5 rounded-lg border border-line hover:border-brand-border text-xs text-ink-secondary hover:text-brand flex items-center gap-1.5 transition cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>再识别一次</span>
              </button>
            </div>
          )}

          {phase === 'ready' && totalCount > 0 && (
            <div className="space-y-5">
              {/* 顶部汇总与全选 */}
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-line text-xs">
                <div className="text-ink-secondary">
                  共整理出{' '}
                  {request.scope !== 'world_settings' && (
                    <>
                      <strong className="text-ink tabular-nums">{characters.length}</strong> 张人物卡
                    </>
                  )}
                  {request.scope === 'both' && '、'}
                  {request.scope !== 'characters' && (
                    <>
                      <strong className="text-ink tabular-nums">{worldSettings.length}</strong> 条世界观
                    </>
                  )}
                  {modelName && <span className="text-ink-muted ml-2">· {modelName}</span>}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => toggleAll(!allSelected)}
                    className="px-2.5 py-1 rounded-lg border border-line hover:border-brand-border text-ink-secondary hover:text-brand transition cursor-pointer"
                  >
                    {allSelected ? '取消全选' : '全选'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void runExtract()}
                    className="px-2.5 py-1 rounded-lg border border-line hover:border-brand-border text-ink-secondary hover:text-brand flex items-center gap-1 transition cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" />
                    <span>重新整理</span>
                  </button>
                </div>
              </div>

              {/* 人物卡片列表 */}
              {characters.length > 0 && (
                <div className="space-y-2.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                    <UserRound className="w-3.5 h-3.5 text-brand" />
                    <span>人物卡片 ({stats.selectedChars}/{characters.length})</span>
                  </div>
                  {characters.map((ch, idx) => (
                    <div
                      key={ch.key}
                      className={`rounded-xl border p-3 sm:p-3.5 space-y-2.5 transition ${
                        ch.selected
                          ? 'border-brand-border/80 bg-surface/60'
                          : 'border-line bg-subtle/30 opacity-65'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="flex items-center gap-2 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={ch.selected}
                            onChange={(e) =>
                              setCharacters((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, selected: e.target.checked } : item,
                                ),
                              )
                            }
                            className="w-4 h-4 accent-brand rounded cursor-pointer"
                          />
                          <span className="text-xs font-semibold text-ink">
                            {ch.matchedExistingId ? '更新已有人物' : '新建人物卡'}
                          </span>
                        </label>

                        {ch.matchedExistingId && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="px-2 py-0.5 rounded-full text-[11px] bg-amber-500/12 text-amber-700 dark:text-amber-300 border border-amber-500/30">
                              已有同名：{ch.matchedExistingName}
                            </span>
                            {ch.selected && (
                              <div className="inline-flex rounded-lg border border-line bg-paper p-0.5 text-[11px]">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setCharacters((prev) =>
                                      prev.map((item, i) =>
                                        i === idx ? { ...item, mode: 'append' } : item,
                                      ),
                                    )
                                  }
                                  className={`px-2 py-0.5 rounded-md transition cursor-pointer ${
                                    ch.mode === 'append'
                                      ? 'bg-brand-soft text-brand font-medium'
                                      : 'text-ink-muted hover:text-ink'
                                  }`}
                                >
                                  补充合并
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setCharacters((prev) =>
                                      prev.map((item, i) =>
                                        i === idx ? { ...item, mode: 'overwrite' } : item,
                                      ),
                                    )
                                  }
                                  className={`px-2 py-0.5 rounded-md transition cursor-pointer ${
                                    ch.mode === 'overwrite'
                                      ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium'
                                      : 'text-ink-muted hover:text-ink'
                                  }`}
                                >
                                  覆盖原卡
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <div>
                          <label className="block text-[11px] text-ink-muted mb-1">人物姓名</label>
                          <input
                            type="text"
                            value={ch.name}
                            onChange={(e) =>
                              setCharacters((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, name: e.target.value } : item,
                                ),
                              )
                            }
                            placeholder="人物姓名"
                            className={`w-full px-2.5 py-1.5 text-xs border rounded-lg ${inputSurface}`}
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] text-ink-muted mb-1">角色定位</label>
                          <input
                            type="text"
                            value={ch.roleType}
                            onChange={(e) =>
                              setCharacters((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, roleType: e.target.value } : item,
                                ),
                              )
                            }
                            placeholder="如：主角 / 女主 / 反派"
                            className={`w-full px-2.5 py-1.5 text-xs border rounded-lg ${inputSurface}`}
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] text-ink-muted mb-1">别名 / 称呼</label>
                          <input
                            type="text"
                            value={ch.aliasesText}
                            onChange={(e) =>
                              setCharacters((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, aliasesText: e.target.value } : item,
                                ),
                              )
                            }
                            placeholder="多个用顿号分隔（可选）"
                            className={`w-full px-2.5 py-1.5 text-xs border rounded-lg ${inputSurface}`}
                          />
                        </div>
                      </div>

                      <div>
                        <label className="block text-[11px] text-ink-muted mb-1">
                          人物小传与大纲关系
                        </label>
                        <textarea
                          rows={3}
                          value={ch.profileText}
                          onChange={(e) =>
                            setCharacters((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, profileText: e.target.value } : item,
                              ),
                            )
                          }
                          placeholder="身份、性格、人际关系与核心冲突..."
                          className={`w-full px-2.5 py-1.5 text-xs leading-relaxed border rounded-lg resize-y ${inputSurface}`}
                        />
                      </div>

                      <div>
                        <label className="block text-[11px] text-ink-muted mb-1">
                          现阶段状态 / 目标（可选）
                        </label>
                        <input
                          type="text"
                          value={ch.currentStateText}
                          onChange={(e) =>
                            setCharacters((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, currentStateText: e.target.value } : item,
                              ),
                            )
                          }
                          placeholder="开篇处境或当前目标（留空亦可）"
                          className={`w-full px-2.5 py-1.5 text-xs border rounded-lg ${inputSurface}`}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* 世界观设定列表 */}
              {worldSettings.length > 0 && (
                <div className="space-y-2.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                    <Globe className="w-3.5 h-3.5 text-brand" />
                    <span>世界观设定 ({stats.selectedWorlds}/{worldSettings.length})</span>
                  </div>
                  {worldSettings.map((ws, idx) => (
                    <div
                      key={ws.key}
                      className={`rounded-xl border p-3 sm:p-3.5 space-y-2.5 transition ${
                        ws.selected
                          ? 'border-brand-border/80 bg-surface/60'
                          : 'border-line bg-subtle/30 opacity-65'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="flex items-center gap-2 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={ws.selected}
                            onChange={(e) =>
                              setWorldSettings((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, selected: e.target.checked } : item,
                                ),
                              )
                            }
                            className="w-4 h-4 accent-brand rounded cursor-pointer"
                          />
                          <span className="text-xs font-semibold text-ink">
                            {ws.matchedExistingId ? '更新已有世界观' : '新建世界观设定'}
                          </span>
                        </label>

                        {ws.matchedExistingId && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="px-2 py-0.5 rounded-full text-[11px] bg-amber-500/12 text-amber-700 dark:text-amber-300 border border-amber-500/30">
                              已有同名：{ws.matchedExistingTitle}
                            </span>
                            {ws.selected && (
                              <div className="inline-flex rounded-lg border border-line bg-paper p-0.5 text-[11px]">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setWorldSettings((prev) =>
                                      prev.map((item, i) =>
                                        i === idx ? { ...item, mode: 'append' } : item,
                                      ),
                                    )
                                  }
                                  className={`px-2 py-0.5 rounded-md transition cursor-pointer ${
                                    ws.mode === 'append'
                                      ? 'bg-brand-soft text-brand font-medium'
                                      : 'text-ink-muted hover:text-ink'
                                  }`}
                                >
                                  补充合并
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setWorldSettings((prev) =>
                                      prev.map((item, i) =>
                                        i === idx ? { ...item, mode: 'overwrite' } : item,
                                      ),
                                    )
                                  }
                                  className={`px-2 py-0.5 rounded-md transition cursor-pointer ${
                                    ws.mode === 'overwrite'
                                      ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium'
                                      : 'text-ink-muted hover:text-ink'
                                  }`}
                                >
                                  覆盖原卡
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <div className="sm:col-span-2">
                          <label className="block text-[11px] text-ink-muted mb-1">设定标题</label>
                          <input
                            type="text"
                            value={ws.title}
                            onChange={(e) =>
                              setWorldSettings((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, title: e.target.value } : item,
                                ),
                              )
                            }
                            placeholder="设定条目标题"
                            className={`w-full px-2.5 py-1.5 text-xs border rounded-lg ${inputSurface}`}
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] text-ink-muted mb-1">设定分类</label>
                          <input
                            type="text"
                            value={ws.category}
                            onChange={(e) =>
                              setWorldSettings((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, category: e.target.value } : item,
                                ),
                              )
                            }
                            placeholder="如：势力组织 / 修炼体系"
                            className={`w-full px-2.5 py-1.5 text-xs border rounded-lg ${inputSurface}`}
                          />
                        </div>
                      </div>

                      <div>
                        <label className="block text-[11px] text-ink-muted mb-1">设定内容</label>
                        <textarea
                          rows={3}
                          value={ws.contentText}
                          onChange={(e) =>
                            setWorldSettings((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, contentText: e.target.value } : item,
                              ),
                            )
                          }
                          placeholder="详细世界观规则、背景或体系说明..."
                          className={`w-full px-2.5 py-1.5 text-xs leading-relaxed border rounded-lg resize-y ${inputSurface}`}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {applyError && (
                <div className="px-3 py-2 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-600 dark:text-red-400">
                  {applyError}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 底部操作栏 */}
        <div className="px-4 sm:px-5 py-3 border-t border-line bg-surface/60 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="text-xs text-ink-muted">
            {phase === 'ready' && totalCount > 0 ? (
              stats.selectedTotal === 0 ? (
                <span>未勾选任何条目</span>
              ) : (
                <span>
                  将新建 <strong className="text-ink tabular-nums">{stats.createCount}</strong> 项
                  {stats.appendCount > 0 && (
                    <>
                      、补充合并{' '}
                      <strong className="text-ink tabular-nums">{stats.appendCount}</strong> 项
                    </>
                  )}
                  {stats.overwriteCount > 0 && (
                    <span className="text-amber-600 dark:text-amber-400 font-medium">
                      （含 {stats.overwriteCount} 项覆盖原卡）
                    </span>
                  )}
                </span>
              )
            ) : (
              <span>确认前不会改动书库内容</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={applying}
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-lg border border-line text-xs text-ink-secondary hover:bg-subtle disabled:opacity-40 cursor-pointer transition"
            >
              取消
            </button>
            {phase === 'ready' && totalCount > 0 && (
              <button
                type="button"
                disabled={applying || stats.selectedTotal === 0}
                onClick={() => void handleConfirmApply()}
                className="px-4 py-1.5 rounded-lg bg-brand-solid text-on-brand hover:bg-brand-solid-hover disabled:opacity-45 text-xs font-medium flex items-center gap-1.5 cursor-pointer transition"
              >
                {applying ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>正在存入…</span>
                  </>
                ) : (
                  <>
                    <Check className="w-3.5 h-3.5" />
                    <span>确认存入（已选 {stats.selectedTotal} 项）</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
    </ModalPortal>
  );
}

export default SettingsExtractModal;
