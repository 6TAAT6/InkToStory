import React, { useMemo, useState } from 'react';
import {
  ArrowDownToLine,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCheck,
  GitCompareArrows,
  Loader2,
  Plus,
  RefreshCw,
  Replace,
  Settings2,
  Sparkles,
  Square,
  Wand2,
  X,
} from 'lucide-react';
import {
  countNovelWords,
  extractEditorDraft,
  extractStrictProofreadDraft,
  formatWordCount,
  splitDraftDisplaySegments,
  type PublicModelDTO,
  type QuickAiAction,
} from '@luobi/shared';
import { CustomSelect } from './CustomSelect';
import { FormattedAiText } from './FormattedAiText';

const ACTION_META: Record<
  QuickAiAction,
  { label: string; icon: React.ReactNode; isContinuation: boolean; isRewrite: boolean }
> = {
  continue_text: {
    label: '续写正文',
    icon: <Wand2 className="w-3.5 h-3.5" />,
    isContinuation: true,
    isRewrite: false,
  },
  continue_plot: {
    label: '推进剧情',
    icon: <Sparkles className="w-3.5 h-3.5" />,
    isContinuation: true,
    isRewrite: false,
  },
  proofread: {
    label: '纠错润色',
    icon: <CheckCircle2 className="w-3.5 h-3.5" />,
    isContinuation: false,
    isRewrite: true,
  },
  review: {
    label: '防吃书审稿',
    icon: <FileCheck className="w-3.5 h-3.5" />,
    isContinuation: false,
    isRewrite: false,
  },
  replace: {
    label: '润色选段',
    icon: <Replace className="w-3.5 h-3.5" />,
    isContinuation: false,
    isRewrite: true,
  },
};

export interface EditorAiRunState {
  action: QuickAiAction;
  chapterId: string;
  /** 发起时绑定的编辑器文档标识、实例代次、编辑序号、章节版本与正文纯文本基线（支持切走再切回后精确校验原稿未变动） */
  boundDocKey: string;
  boundInstanceEpoch: number;
  boundEditSeq: number;
  boundChapterVersion?: number;
  boundPlainText: string;
  streaming: boolean;
  /** 服务端确认完整正常结束（未报错、未中断、未因 length/格式不完整截断） */
  completed: boolean;
  /** 是否触发模型长度截断或缺少完整闭合精修稿标记 */
  truncated: boolean;
  /** 若生成期间正文发生变动或恢复版本导致基线过期，记录明确阻断说明 */
  staleReason: string | null;
  modelConfigId: string | null;
  modelDisplayName: string;
  contentText: string;
  reasoningText: string;
  retryNotice: string | null;
  errorMessage: string | null;
  extraInstruction: string;
  /** 触发时冻结的选区快照，按章节独立留存用于润色选段对比替换 */
  frozenSelection: { text: string; from: number; to: number };
  frozenSelectionText: string;
  /** 触发时章节末尾片段，用于续写衔接对比预览 */
  chapterTailPreview: string;
  /** 是否已展开正文对比，以及展开时对应的编辑器实例代次（切回章节重建编辑器时自动恢复对照，同章手动关闭不重复弹出） */
  diffOpened: boolean;
  diffOpenedEpoch?: number;
  /** 续写/插入已写入编辑区但上次云端保存失败，按章隔离防跨章串态 */
  alreadyInserted?: boolean;
  lastSaveReason?: string;
}

interface EditorAiPanelProps {
  state: EditorAiRunState;
  models: PublicModelDTO[];
  defaultModelLabel: string;
  /** 正在写入并等待云端保存（锁定所有落稿按钮防重复提交） */
  applying?: boolean;
  /** 续写内容已写入编辑区但上次云端保存失败，重试时仅刷盘不重复插入 */
  alreadyInserted?: boolean;
  onChangeExtraInstruction: (value: string) => void;
  onChangeModelOverride: (modelConfigId: string | null) => void;
  onRerun: (overrideModelId?: string | null) => void;
  onStop: () => void;
  onClose: () => void;
  onOpenSettings: () => void;
  onAppendToEnd: (cleanText: string, reason: string) => void;
  onInsertAtCursor: (cleanText: string, reason: string) => void;
  onRetrySaveInserted?: () => void;
  onOpenDocumentDiff: (cleanText: string, title: string, reason: string) => void;
  onOpenSelectionDiff: (cleanText: string, title: string, reason: string) => void;
}

export function EditorAiPanel({
  state,
  models,
  defaultModelLabel,
  applying = false,
  alreadyInserted = false,
  onChangeExtraInstruction,
  onChangeModelOverride,
  onRerun,
  onStop,
  onClose,
  onOpenSettings,
  onAppendToEnd,
  onInsertAtCursor,
  onRetrySaveInserted,
  onOpenDocumentDiff,
  onOpenSelectionDiff,
}: EditorAiPanelProps) {
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [bodyExpanded, setBodyExpanded] = useState(true);

  const meta = ACTION_META[state.action];

  const extracted = useMemo(
    () => extractEditorDraft(state.contentText, 'manuscript'),
    [state.contentText],
  );
  const strictProofread = useMemo(
    () => (state.action === 'proofread' ? extractStrictProofreadDraft(state.contentText) : null),
    [state.action, state.contentText],
  );
  const displaySegments = useMemo(
    () => splitDraftDisplaySegments(state.contentText, { isStreaming: state.streaming }),
    [state.contentText, state.streaming],
  );

  // 纠错润色中若附带修改要点（<<<DRAFT>>> 之前的分析段落），单独提炼展示
  const commentaryText = useMemo(() => {
    const notes = displaySegments
      .filter((s) => s.kind === 'text')
      .map((s) => s.content.trim())
      .filter(Boolean);
    return notes.join('\n\n');
  }, [displaySegments]);

  const cleanDraftText =
    state.action === 'proofread'
      ? strictProofread?.ok
        ? strictProofread.text
        : ''
      : extracted.text.trim();
  const draftWords = useMemo(() => countNovelWords(cleanDraftText), [cleanDraftText]);
  const rawWords = useMemo(() => countNovelWords(state.contentText), [state.contentText]);

  const modelOptions = useMemo(
    () => [
      { value: '', label: defaultModelLabel ? `默认（${defaultModelLabel}）` : '工具默认模型' },
      ...models.map((m) => ({ value: m.id, label: m.displayName })),
    ],
    [models, defaultModelLabel],
  );

  async function handleCopy() {
    const textToCopy =
      state.action === 'review' ? state.contentText.trim() : cleanDraftText || state.contentText.trim();
    if (!textToCopy) return;
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // 剪贴板权限受限时忽略
    }
  }

  const hasResult = Boolean(state.contentText.trim());
  const isFinished = !state.streaming && hasResult;
  // 严格门禁：仅服务端确认完整结束、未截断、无错误、基线未过期（且整章纠错通过单一闭合块校验）才允许覆盖替换
  const canApplyRewriteDiff =
    isFinished &&
    state.completed &&
    !state.truncated &&
    !state.errorMessage &&
    !state.staleReason &&
    (state.action !== 'proofread' || Boolean(strictProofread?.ok));
  // 正文对比视图已展开时默认折叠结果预览框，留出充足稿纸阅读空间
  const showDetailBody =
    state.streaming ||
    !state.diffOpened ||
    !meta.isRewrite ||
    bodyExpanded;

  return (
    <div className="border-b border-brand-border/80 bg-surface/95 text-ink">
      {/* 顶栏：动作名称 + 状态 + 模型快捷切换 + 操作 */}
      <div className="px-3 sm:px-4 py-2 flex flex-wrap items-center justify-between gap-2 border-b border-line/70">
        <div className="flex items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-brand-soft text-brand text-xs font-semibold shrink-0">
            {meta.icon}
            <span>{meta.label}</span>
          </span>
          {state.streaming ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-brand truncate">
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
              <span className="truncate">
                {state.retryNotice || `正在使用 ${state.modelDisplayName || defaultModelLabel || '模型'} 处理…`}
              </span>
            </span>
          ) : state.errorMessage ? (
            <span className="text-xs text-red-600 dark:text-red-400 truncate">
              {state.errorMessage}
            </span>
          ) : hasResult ? (
            <span className="text-xs text-ink-muted tabular-nums truncate">
              {state.modelDisplayName} · {formatWordCount(state.action === 'review' ? rawWords : draftWords)}
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {models.length > 0 && (
            <div className="w-[155px] sm:w-[175px]">
              <CustomSelect
                value={state.modelConfigId ?? ''}
                onChange={(val) => {
                  const nextId = val || null;
                  onChangeModelOverride(nextId);
                }}
                options={modelOptions}
                disabled={state.streaming}
                title="选择本次正文工具模型"
                variant="compact"
              />
            </div>
          )}

          {state.streaming ? (
            <button
              type="button"
              onClick={onStop}
              className="px-2.5 py-1 text-xs font-medium rounded-lg border border-red-500/40 bg-red-500/10 text-red-600 dark:text-red-300 hover:bg-red-500/15 inline-flex items-center gap-1 transition cursor-pointer"
            >
              <Square className="w-3 h-3 fill-current" />
              <span>停止</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={applying}
              onClick={() => onRerun(state.modelConfigId)}
              className="px-2.5 py-1 text-xs rounded-lg border border-line-strong bg-paper text-ink-secondary hover:text-brand hover:border-brand-border inline-flex items-center gap-1 transition cursor-pointer disabled:opacity-50"
              title="按当前模型与补充要求重新生成"
            >
              <RefreshCw className="w-3 h-3" />
              <span>重新生成</span>
            </button>
          )}

          <button
            type="button"
            onClick={onOpenSettings}
            className="p-1.5 rounded-lg text-ink-muted hover:bg-subtle hover:text-ink transition cursor-pointer"
            title="设置正文工具模型与提示词"
            aria-label="正文工具设置"
          >
            <Settings2 className="w-3.5 h-3.5" />
          </button>

          {meta.isRewrite && state.diffOpened && isFinished && (
            <button
              type="button"
              onClick={() => setBodyExpanded((v) => !v)}
              className="px-2 py-1 text-[11px] rounded-lg text-ink-muted hover:bg-subtle hover:text-ink transition cursor-pointer"
            >
              {bodyExpanded ? '收起说明' : '展开说明'}
            </button>
          )}

          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-ink-muted hover:bg-subtle hover:text-ink transition cursor-pointer"
            title="关闭正文工具面板"
            aria-label="关闭正文工具面板"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* 轻量临时要求输入框：随手微调语气/方向并回车重跑 */}
      <div className="px-3 sm:px-4 py-1.5 border-b border-line/60 flex items-center gap-2 bg-paper/55">
        <input
          type="text"
          value={state.extraInstruction}
          disabled={state.streaming}
          onChange={(e) => onChangeExtraInstruction(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !state.streaming) {
              onRerun(state.modelConfigId);
            }
          }}
          placeholder="可选：补充一句本次要求（如“节奏再紧凑一点”“少用心理描写”），按回车重新运行"
          className="flex-1 min-w-0 px-2.5 py-1 text-xs rounded-lg border border-line bg-paper text-ink placeholder:text-ink-muted focus:outline-none focus:border-brand transition disabled:opacity-60"
        />
        {state.extraInstruction.trim() && !state.streaming && (
          <button
            type="button"
            onClick={() => onRerun(state.modelConfigId)}
            className="px-2.5 py-1 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand shrink-0 cursor-pointer transition"
          >
            按要求重跑
          </button>
        )}
      </div>

      {/* 思考过程（默认折叠） */}
      {state.reasoningText.trim() && (
        <div className="px-3 sm:px-4 py-1.5 border-b border-line/60 bg-subtle/40">
          <button
            type="button"
            onClick={() => setReasoningOpen((v) => !v)}
            className="flex items-center gap-1 text-[11px] text-ink-muted hover:text-ink cursor-pointer"
          >
            {reasoningOpen ? (
              <ChevronDown className="w-3 h-3" />
            ) : (
              <ChevronRight className="w-3 h-3" />
            )}
            <span>查看思考过程（{formatWordCount(countNovelWords(state.reasoningText))}）</span>
          </button>
          {reasoningOpen && (
            <div className="mt-1.5 max-h-36 overflow-y-auto text-xs text-ink-secondary whitespace-pre-wrap leading-relaxed pl-3 border-l-2 border-line-strong">
              {state.reasoningText}
            </div>
          )}
        </div>
      )}

      {/* 内容预览与结果落地操作 */}
      {showDetailBody && (
        <div className="px-3 sm:px-4 py-2.5 space-y-2.5">
          {state.errorMessage && !hasResult ? (
            <div className="text-xs text-red-600 dark:text-red-400 bg-red-500/8 border border-red-500/20 rounded-xl px-3 py-2.5">
              {state.errorMessage}
            </div>
          ) : !hasResult && state.streaming ? (
            <div className="text-xs text-ink-muted py-3 flex items-center gap-2">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-brand" />
              <span>正在阅读当前章节与设定，即将输出…</span>
            </div>
          ) : hasResult ? (
            <>
              {/* 续写正文 / 推进剧情：展示前文末尾衔接对比预览 */}
              {meta.isContinuation && (
                <div className="max-h-64 overflow-y-auto rounded-xl border border-line bg-paper px-4 py-3 text-sm leading-[1.85] space-y-2.5">
                  {state.chapterTailPreview.trim() && (
                    <div className="text-ink-muted text-xs pb-2 border-b border-dashed border-line space-y-1">
                      <div className="text-[11px] font-medium text-ink-secondary">
                        当前正文末尾（衔接参考）
                      </div>
                      <p className="whitespace-pre-wrap leading-relaxed">
                        {state.chapterTailPreview}
                      </p>
                    </div>
                  )}
                  <div className="whitespace-pre-wrap break-words text-ink">
                    <span className="luobi-diff-add rounded px-0.5">
                      {state.streaming ? state.contentText : cleanDraftText || state.contentText}
                    </span>
                  </div>
                </div>
              )}

              {/* 纠错润色 / 润色选段：已进入稿纸对比时仅展示修改要点，未进入对比或流式时展示实时文本 */}
              {meta.isRewrite && (
                <>
                  {state.diffOpened && isFinished ? (
                    commentaryText ? (
                      <div className="max-h-40 overflow-y-auto rounded-xl border border-line bg-paper px-3.5 py-2.5 text-xs text-ink-secondary leading-relaxed">
                        <div className="font-semibold text-ink mb-1.5">修改要点</div>
                        <FormattedAiText
                          text={commentaryText}
                          className="text-xs leading-relaxed text-ink-secondary"
                        />
                      </div>
                    ) : (
                      <div className="text-xs text-ink-secondary">
                        已在下方正文稿纸中展开红绿差异对比，核对无误后点击「确认应用」即可替换并自动备份历史版本。
                      </div>
                    )
                  ) : (
                    <div className="max-h-56 overflow-y-auto rounded-xl border border-line bg-paper px-4 py-3 text-sm text-ink whitespace-pre-wrap leading-[1.85]">
                      {state.contentText}
                    </div>
                  )}
                </>
              )}

              {/* 防吃书审稿：完整审稿报告 + 可选修改示范 */}
              {state.action === 'review' && (
                <div className="max-h-72 overflow-y-auto rounded-xl border border-line bg-paper px-4 py-3 text-xs sm:text-[13px] text-ink leading-[1.8] space-y-2.5">
                  {displaySegments.map((seg, i) =>
                    seg.kind === 'draft' ? (
                      <div
                        key={`d-${i}`}
                        className="rounded-lg border border-brand-border bg-brand-soft/25 px-3 py-2 space-y-1"
                      >
                        <div className="text-[11px] font-semibold text-brand">
                          {seg.label || '修改示范'}
                        </div>
                        <div className="whitespace-pre-wrap text-ink">{seg.content}</div>
                      </div>
                    ) : (
                      <FormattedAiText
                        key={`t-${i}`}
                        text={seg.content}
                        isStreaming={state.streaming && i === displaySegments.length - 1}
                        className="text-xs sm:text-[13px] leading-[1.8] text-ink"
                      />
                    ),
                  )}
                </div>
              )}

              {/* 截断 / 报错 / 基线过期保护横幅（有部分结果时依然清晰提示原因） */}
              {isFinished && (state.truncated || state.staleReason || !state.completed) && (
                <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                  {state.staleReason ||
                    state.errorMessage ||
                    '本次生成未完整结束，为避免覆盖丢字已禁用直接替换；你可以复制内容参考或点击「重新生成」。'}
                </div>
              )}

              {/* 底部落地操作栏 */}
              {isFinished && (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {meta.isContinuation && cleanDraftText && !state.staleReason && (
                      alreadyInserted ? (
                        <button
                          type="button"
                          disabled={applying}
                          onClick={() => onRetrySaveInserted?.()}
                          className="px-3 py-1.5 text-xs font-medium rounded-lg bg-amber-600 hover:bg-amber-700 text-white inline-flex items-center gap-1 transition cursor-pointer disabled:opacity-50"
                        >
                          {applying ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <RefreshCw className="w-3.5 h-3.5" />
                          )}
                          <span>{applying ? '正在保存…' : '重试保存到云端'}</span>
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            disabled={applying}
                            onClick={() =>
                              onAppendToEnd(cleanDraftText, `正文工具${meta.label}追加到文末`)
                            }
                            className="px-3 py-1.5 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand inline-flex items-center gap-1 transition cursor-pointer shadow-xs disabled:opacity-50"
                          >
                            {applying ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <ArrowDownToLine className="w-3.5 h-3.5" />
                            )}
                            <span>{applying ? '保存中…' : '追加到文末'}</span>
                          </button>
                          <button
                            type="button"
                            disabled={applying}
                            onClick={() =>
                              onInsertAtCursor(cleanDraftText, `正文工具${meta.label}插入光标处`)
                            }
                            className="px-2.5 py-1.5 text-xs rounded-lg border border-line-strong bg-paper text-ink hover:bg-subtle inline-flex items-center gap-1 transition cursor-pointer disabled:opacity-50"
                          >
                            <Plus className="w-3.5 h-3.5" />
                            <span>插入光标处</span>
                          </button>
                        </>
                      )
                    )}

                    {state.action === 'proofread' && cleanDraftText && canApplyRewriteDiff && (
                      <button
                        type="button"
                        disabled={applying}
                        onClick={() =>
                          onOpenDocumentDiff(
                            cleanDraftText,
                            '整章纠错润色对比',
                            '正文工具纠错润色替换整章',
                          )
                        }
                        className="px-3 py-1.5 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand inline-flex items-center gap-1 transition cursor-pointer shadow-xs disabled:opacity-50"
                      >
                        <GitCompareArrows className="w-3.5 h-3.5" />
                        <span>{state.diffOpened ? '定位到整章对比' : '与正文对比替换'}</span>
                      </button>
                    )}

                    {state.action === 'replace' && cleanDraftText && canApplyRewriteDiff && (
                      <button
                        type="button"
                        disabled={applying}
                        onClick={() =>
                          onOpenSelectionDiff(
                            cleanDraftText,
                            '润色选段对比',
                            '正文工具润色选段替换',
                          )
                        }
                        className="px-3 py-1.5 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand inline-flex items-center gap-1 transition cursor-pointer shadow-xs disabled:opacity-50"
                      >
                        <GitCompareArrows className="w-3.5 h-3.5" />
                        <span>{state.diffOpened ? '定位到选段对比' : '与选中段落对比'}</span>
                      </button>
                    )}

                    {state.action === 'review' && extracted.source === 'tagged' && cleanDraftText && (
                      <>
                        {state.frozenSelectionText.trim() && canApplyRewriteDiff && (
                          <button
                            type="button"
                            disabled={applying}
                            onClick={() =>
                              onOpenSelectionDiff(
                                cleanDraftText,
                                '审稿修改示范对比',
                                '防吃书审稿示范替换选段',
                              )
                            }
                            className="px-3 py-1.5 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand inline-flex items-center gap-1 transition cursor-pointer disabled:opacity-50"
                          >
                            <GitCompareArrows className="w-3.5 h-3.5" />
                            <span>对比替换选段</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={applying}
                          onClick={() =>
                            onInsertAtCursor(cleanDraftText, '防吃书审稿修改示范插入光标处')
                          }
                          className="px-2.5 py-1.5 text-xs rounded-lg border border-line-strong bg-paper text-ink hover:bg-subtle inline-flex items-center gap-1 transition cursor-pointer disabled:opacity-50"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>{applying ? '保存中…' : '插入修改示范'}</span>
                        </button>
                      </>
                    )}

                    <button
                      type="button"
                      onClick={() => void handleCopy()}
                      className="px-2.5 py-1.5 text-xs rounded-lg border border-line-strong bg-paper text-ink-secondary hover:bg-subtle inline-flex items-center gap-1 transition cursor-pointer"
                    >
                      {copied ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-500" />
                          <span>已复制</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          <span>复制</span>
                        </>
                      )}
                    </button>
                  </div>

                  <span className="text-[11px] text-ink-muted">
                    独立运行，不写入右侧小豹对话；修改正文后小豹下轮将自动按最新正文续写
                  </span>
                </div>
              )}
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}
