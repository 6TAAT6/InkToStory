import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Placeholder from '@tiptap/extension-placeholder';
import Mention from '@tiptap/extension-mention';
import {
  AlertCircle,
  AlertTriangle,
  AtSign,
  BookOpen,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  FilePlus2,
  FileText,
  Globe,
  History,
  ImagePlus,
  Info,
  Lightbulb,
  ListTree,
  Loader2,
  Paperclip,
  Plus,
  RefreshCw,
  Send,
  SlidersHorizontal,
  Sparkles,
  Square,
  Tag,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  UserRound,
  X,
} from 'lucide-react';
import {
  countNovelWords,
  createChatScrollState,
  formatWordCount,
  groupSkillsBySlot,
  normalizeSessionSkillSelection,
  reduceChatScrollOnContentResize,
  reduceChatScrollOnJumpToAnchor,
  reduceChatScrollOnProgrammaticBottom,
  reduceChatScrollOnResetToBottom,
  reduceChatScrollOnScroll,
  reduceChatScrollOnUserIntentDown,
  reduceChatScrollOnUserIntentUp,
  stripLeakedWorkspaceActionLog,
  type AgentActionItemDTO,
  type AgentAffectedTargetDTO,
  type AgentWorkChangeScope,
  type AttachmentRef,
  type ChatActiveRunSummaryDTO,
  type ChatMessageDTO,
  type ChatMode,
  type ChatScrollMetrics,
  type ChatScrollState,
  type ChatSessionDTO,
  type MentionRef,
  type MentionType,
  type PublicModelDTO,
  type QuickAiAction,
  type SkillDTO,
  type WorkDetailDTO,
} from '@luobi/shared';
import {
  ApiError,
  apiFetch,
  decideXiaobaoDeleteAction,
  generateClientRequestId,
  isAbortError,
  stopXiaobaoRun,
  stopXiaobaoSession,
  streamXiaobaoChat,
  streamXiaobaoRun,
  undoXiaobaoMessageActions,
  withCoverVariant,
  type StreamChatEvent,
} from '../lib/api';
import { prefetchImageUrl } from '../lib/view-cache';
import { AgentActionsCard } from './AgentActionsCard';
import { FormattedAiText } from './FormattedAiText';
import {
  cleanAiOutputForEditor,
  extractEditorDraft,
  splitDraftDisplaySegments,
  type DraftTargetMode,
  type ExtractedDraftResult,
} from '../lib/tiptap-utils';
import { DialogModal, type DialogConfig } from './DialogModal';
import { CustomSelect } from './CustomSelect';
import { ModalPortal } from './ModalPortal';

const MAX_IMAGE_ATTACHMENTS_PER_MSG = 6;
const IMAGE_UPLOAD_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,.png,.jpg,.jpeg,.webp,.gif';
const IMAGE_COMPRESS_MAX_DIM = 2048;
const IMAGE_COMPRESS_TRIGGER_BYTES = 1.8 * 1024 * 1024;

function isImageFileCandidate(file: File): boolean {
  if (file.type && file.type.toLowerCase().startsWith('image/')) return true;
  return /\.(png|jpe?g|webp|gif|bmp|heic|heif|avif|svg)$/i.test(file.name);
}

function buildPastedScreenshotName(file: File): string {
  const raw = (file.name || '').trim();
  if (raw && raw.toLowerCase() !== 'image.png' && raw.toLowerCase() !== 'blob') {
    return raw;
  }
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const ext =
    file.type === 'image/jpeg'
      ? 'jpg'
      : file.type === 'image/webp'
        ? 'webp'
        : file.type === 'image/gif'
          ? 'gif'
          : 'png';
  return `截图-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.${ext}`;
}

/** 对超大分辨率/体积的位图截图做轻量等比缩放压缩（保文字清晰，GIF 保持原样，异常时静默回退原文件） */
async function compressImageIfNeeded(file: File): Promise<File> {
  if (
    !file.type.startsWith('image/') ||
    file.type === 'image/gif' ||
    file.type === 'image/svg+xml'
  ) {
    return file;
  }
  if (file.size <= IMAGE_COMPRESS_TRIGGER_BYTES && typeof createImageBitmap !== 'function') {
    return file;
  }
  let cleanup: (() => void) | null = null;
  try {
    let width = 0;
    let height = 0;
    let drawSource: CanvasImageSource | null = null;

    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(file);
      width = bitmap.width;
      height = bitmap.height;
      drawSource = bitmap;
      cleanup = () => bitmap.close();
    } else {
      const url = URL.createObjectURL(file);
      cleanup = () => URL.revokeObjectURL(url);
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('load failed'));
        el.src = url;
      });
      width = img.naturalWidth;
      height = img.naturalHeight;
      drawSource = img;
    }

    const longest = Math.max(width, height);
    const needResize = longest > IMAGE_COMPRESS_MAX_DIM;
    const needReencode = file.size > IMAGE_COMPRESS_TRIGGER_BYTES;
    if (!needResize && !needReencode) {
      return file;
    }
    const scale = needResize ? IMAGE_COMPRESS_MAX_DIM / longest : 1;
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx || !drawSource) return file;

    const targetMime =
      file.type === 'image/png' && file.size > 2.5 * 1024 * 1024
        ? 'image/jpeg'
        : file.type === 'image/jpeg' || file.type === 'image/webp'
          ? file.type
          : 'image/png';
    // 透明 PNG 转 JPEG 前先铺实色白底，防止透明背景变黑导致深色文字丢失
    if (targetMime === 'image/jpeg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetW, targetH);
    }
    ctx.drawImage(drawSource, 0, 0, targetW, targetH);

    const quality = targetMime === 'image/png' ? undefined : 0.9;
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), targetMime, quality),
    );
    if (!blob || blob.size === 0 || (!needResize && blob.size >= file.size)) {
      return file;
    }
    const ext = targetMime === 'image/jpeg' ? 'jpg' : targetMime === 'image/webp' ? 'webp' : 'png';
    const nextName = file.name.replace(/\.[^.]+$/, '') + '.' + ext;
    return new File([blob], nextName, { type: targetMime });
  } catch {
    return file;
  } finally {
    cleanup?.();
  }
}

function readScrollMetrics(el: HTMLElement): ChatScrollMetrics {
  return {
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  };
}

/** 判断事件起点是否位于消息列表内部仍可朝指定方向滚动的子容器内（如思考过程框） */
function hasScrollableAncestorInDirection(
  target: EventTarget | null,
  boundary: HTMLElement,
  direction: 'up' | 'down',
): boolean {
  let node = target instanceof HTMLElement ? target : null;
  while (node && node !== boundary) {
    if (node.scrollHeight > node.clientHeight + 1) {
      const overflowY = window.getComputedStyle(node).overflowY;
      if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
        if (direction === 'up' && node.scrollTop > 1) return true;
        if (direction === 'down' && node.scrollTop + node.clientHeight < node.scrollHeight - 1) {
          return true;
        }
      }
    }
    node = node.parentElement;
  }
  return false;
}

const MAX_PROMPT_WORDS = 50000;
type SendKeyMode = 'enter' | 'shift_enter' | 'ctrl_enter';

const SEND_KEY_STORAGE = 'luobi_send_key_mode';
const COLLAPSE_REASONING_STORAGE = 'luobi_collapse_reasoning';

function readStoredSendKeyMode(): SendKeyMode {
  try {
    const raw = localStorage.getItem(SEND_KEY_STORAGE);
    if (raw === 'enter' || raw === 'shift_enter' || raw === 'ctrl_enter') return raw;
  } catch {
    // 忽略本地存储异常
  }
  return 'enter';
}

function readStoredCollapseReasoning(): boolean {
  try {
    const raw = localStorage.getItem(COLLAPSE_REASONING_STORAGE);
    if (raw === 'false') return false;
  } catch {
    // 忽略
  }
  return true;
}

export interface XiaobaoPanelHandle {
  triggerQuickAction: (params: {
    action: QuickAiAction;
    customPrompt?: string;
    selectedText?: string;
    currentChapterId?: string | null;
    workId?: string;
  }) => void;
  /** 返回小豹当前是否正在流式回复，供更新前安全保护检查使用 */
  isStreaming: () => boolean;
}

type DraftApplyAction = 'append' | 'insert' | 'replace' | 'new_chapter';

interface DraftApplyMeta {
  strippedNoise?: boolean;
}

interface DraftConfirmModalState {
  rawText: string;
  action: DraftApplyAction;
  mode: DraftTargetMode;
  extracted: ExtractedDraftResult;
  selectedBlockIndices: number[];
  editedText: string;
  usingRaw: boolean;
  submitting: boolean;
}

export interface AgentWorkMutationEvent {
  scopes: AgentWorkChangeScope[];
  chapterIds?: string[];
  entityIds?: string[];
  deletedChapterIds?: string[];
  deletedVolumeIds?: string[];
}

interface XiaobaoPanelProps {
  work: WorkDetailDTO;
  currentChapterId: string | null;
  currentChapterTitle?: string;
  draftTargetMode?: DraftTargetMode;
  editorTargetLabel?: string;
  hasEditorSelection: boolean;
  /** 侧栏当前是否可见（CSS hidden 保活收起时为 false，跳过滚底计算，重显时自动校正） */
  isVisible?: boolean;
  /** 嵌入工作台右侧双 Tab 面板时由外层渲染「小豹创作 | 自由对话」切换栏，避免重复顶栏标题 */
  embeddedInTabbedPanel?: boolean;
  darkMode?: boolean;
  onInsertAtCursor: (text: string, meta?: DraftApplyMeta) => void;
  onAppendToEnd: (text: string, meta?: DraftApplyMeta) => void;
  onReplaceSelection: (text: string, meta?: DraftApplyMeta) => void;
  onSaveAsNewChapter: (text: string, meta?: DraftApplyMeta) => Promise<void>;
  onOpenMemoryDrawer: () => void;
  onExtractSettingsFromReply: (replyText: string, modelConfigId?: string | null) => void;
  /** 发送/重生成前强制将编辑区最新正文保存落库，并返回已确认落库的章节 ID 与版本号 */
  onBeforeSend?: () => Promise<{
    ok: boolean;
    error?: string;
    chapterId?: string | null;
    expectedChapterVersion?: number;
  }>;
  /** 小豹直接写入、一键撤销或确认删除后通知工作台实时同步刷新 */
  onWorkMutated?: (event: AgentWorkMutationEvent) => void | Promise<void>;
  /** 点击小豹操作卡片中的章节/大纲/人物/设定/伏笔标签时跳转查看 */
  onNavigateAgentTarget?: (target: AgentAffectedTargetDTO) => void;
  /** 收到删除确认请求时在工作台顶层弹出确认弹窗（侧栏收起时也能看到） */
  onRequestDeleteConfirm?: (
    action: AgentActionItemDTO,
    onConfirm: () => Promise<void>,
    onCancel: () => Promise<void>,
  ) => void;
  /** 同步本作品小豹后台运行态与待确认删除数给工作台顶栏 */
  onRunningStateChange?: (state: { running: boolean; pendingDeleteCount: number }) => void;
}

interface StreamingMsgState {
  id: string;
  modelDisplayName: string;
  reasoningText: string;
  contentText: string;
  contextPreview: string[];
  agentActions: AgentActionItemDTO[];
  runningTool?: { toolCallId: string; toolName: string; label: string } | null;
  retryNotice?: string | null;
}

interface AssistantBodyProps {
  rawText: string;
  isStreaming: boolean;
  msgId?: string;
  draftTargetMode: DraftTargetMode;
  hasEditorSelection: boolean;
  copiedId: string;
  onCopy: (id: string, rawText: string, directCleanText?: string) => void;
  onTriggerDraftApply: (
    rawText: string,
    action: DraftApplyAction,
    options?: { forcePreview?: boolean; directCleanBlock?: string; blockLabel?: string },
  ) => void;
}

/** 缓存 splitDraftDisplaySegments 正则解析结果，避免流式期间历史消息反复解析 */
const AssistantBody = React.memo(function AssistantBody({
  rawText,
  isStreaming,
  msgId,
  draftTargetMode,
  hasEditorSelection,
  copiedId,
  onCopy,
  onTriggerDraftApply,
}: AssistantBodyProps) {
  const segments = useMemo(
    () => splitDraftDisplaySegments(rawText, { isStreaming }),
    [rawText, isStreaming],
  );

  if (segments.length === 0) {
    return null;
  }

  const hasDraftCard = segments.some((s) => s.kind === 'draft');
  if (!hasDraftCard) {
    return (
      <FormattedAiText
        text={segments.map((s) => s.content).join('\n\n')}
        isStreaming={isStreaming}
        stripWorkspaceActionLog
        className="text-[13.5px] leading-[1.82] text-ink"
      />
    );
  }

  return (
    <div className="space-y-2.5 text-[13.5px] leading-[1.82] break-words text-ink">
      {segments.map((seg, idx) => {
        if (seg.kind === 'text') {
          return (
            <FormattedAiText
              key={`t-${idx}`}
              text={seg.content}
              isStreaming={isStreaming && idx === segments.length - 1}
              stripWorkspaceActionLog
              className="text-[13.5px] leading-[1.82] text-ink"
            />
          );
        }
        const copyKey = `${msgId || 'stream'}-draft-${idx}`;
        const cardLabel =
          seg.label || (draftTargetMode === 'manuscript' ? '可入稿正文' : '可入稿内容');
        return (
          <div
            key={`d-${idx}`}
            className="rounded-xl border border-brand-border/75 bg-brand-soft/30 overflow-hidden"
          >
            <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-brand-border/45 bg-brand-soft/45">
              <span className="text-[11px] font-medium text-brand truncate">{cardLabel}</span>
              {!isStreaming && (
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => onCopy(copyKey, rawText, seg.content)}
                    title="仅复制此段"
                    className="px-1.5 py-0.5 rounded text-[10.5px] text-ink-secondary hover:text-brand hover:bg-paper/80 transition cursor-pointer flex items-center gap-0.5"
                  >
                    {copiedId === copyKey ? (
                      <>
                        <Check className="w-3 h-3 text-emerald-500" />
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3 h-3" />
                        <span>复制</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      onTriggerDraftApply(rawText, hasEditorSelection ? 'replace' : 'append', {
                        directCleanBlock: seg.content,
                        blockLabel: cardLabel,
                      })
                    }
                    className="px-2 py-0.5 rounded text-[10.5px] font-medium bg-brand-solid hover:bg-brand-solid-hover text-on-brand transition cursor-pointer flex items-center gap-0.5"
                  >
                    <FilePlus2 className="w-3 h-3" />
                    <span>入稿此段</span>
                  </button>
                </div>
              )}
            </div>
            <div className="px-3 py-2.5 whitespace-pre-wrap text-[13.5px] leading-[1.82] text-ink">
              {seg.content}
            </div>
          </div>
        );
      })}
    </div>
  );
});

/**
 * 流式思考阶段状态卡（独立计时器，每秒仅重渲染本卡片，绝不触发整列消息重渲染）：
 * - 有思考流时实时滚动展示思考过程并计时；
 * - 模型静默思考尚未吐字时展示明确动态「小豹正在思考 + 弹跳点 + 已思考秒数」，避免误以为卡死。
 */
function StreamingThinkingCard({
  reasoningText,
  hasContent,
}: {
  reasoningText: string;
  hasContent: boolean;
}) {
  const [elapsedSec, setElapsedSec] = useState(0);
  const [collapsed, setCollapsed] = useState(false);
  const reasoningScrollRef = useRef<HTMLDivElement | null>(null);
  const stickReasoningBottomRef = useRef(true);

  useEffect(() => {
    if (hasContent) return;
    const start = Date.now();
    const timer = window.setInterval(() => {
      setElapsedSec(Math.max(1, Math.floor((Date.now() - start) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasContent]);

  useEffect(() => {
    const el = reasoningScrollRef.current;
    if (el && !collapsed && stickReasoningBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [reasoningText, collapsed]);

  const handleReasoningScroll = () => {
    const el = reasoningScrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickReasoningBottomRef.current = distance <= 16;
  };

  if (reasoningText) {
    return (
      <div className="rounded-xl border border-brand-border/70 bg-paper/95 overflow-hidden shadow-xs">
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          className="w-full px-3 py-2 flex items-center justify-between gap-2 text-[11.5px] text-ink-secondary hover:bg-subtle/60 transition cursor-pointer"
        >
          <span className="flex items-center gap-1.5 min-w-0">
            {!hasContent ? (
              <Loader2 className="w-3.5 h-3.5 text-brand animate-spin shrink-0" />
            ) : (
              <Brain className="w-3.5 h-3.5 text-ai-accent shrink-0" />
            )}
            <span className="font-medium text-brand truncate">
              {!hasContent ? '小豹正在思考' : '已完成思考'}
            </span>
            {!hasContent && (
              <span className="inline-flex items-center gap-0.5 ml-0.5" aria-hidden="true">
                <span
                  className="luobi-thinking-dot w-1 h-1 rounded-full bg-brand"
                  style={{ animationDelay: '0ms' }}
                />
                <span
                  className="luobi-thinking-dot w-1 h-1 rounded-full bg-brand"
                  style={{ animationDelay: '180ms' }}
                />
                <span
                  className="luobi-thinking-dot w-1 h-1 rounded-full bg-brand"
                  style={{ animationDelay: '360ms' }}
                />
              </span>
            )}
          </span>
          <span className="flex items-center gap-1.5 shrink-0 text-[10.5px] text-ink-muted tabular-nums">
            {elapsedSec > 0 && <span>{hasContent ? `用时 ${elapsedSec}s` : `已思考 ${elapsedSec}s`}</span>}
            <ChevronRight
              className={`w-3.5 h-3.5 transition-transform duration-200 ease-out ${
                collapsed ? '' : 'rotate-90'
              }`}
            />
          </span>
        </button>
        {!collapsed && (
          <div
            ref={reasoningScrollRef}
            onScroll={handleReasoningScroll}
            className="px-3 pb-2.5 pt-1 text-[11.5px] text-ink-muted leading-relaxed whitespace-pre-wrap max-h-44 overflow-y-auto border-t border-line/70"
          >
            {reasoningText}
          </div>
        )}
      </div>
    );
  }

  if (hasContent) {
    return null;
  }

  return (
    <div className="space-y-1.5 py-0.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-medium text-brand">
          <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
          <span>小豹正在思考</span>
          <span className="inline-flex items-center gap-1 ml-0.5" aria-hidden="true">
            <span
              className="luobi-thinking-dot w-1 h-1 rounded-full bg-brand"
              style={{ animationDelay: '0ms' }}
            />
            <span
              className="luobi-thinking-dot w-1 h-1 rounded-full bg-brand"
              style={{ animationDelay: '180ms' }}
            />
            <span
              className="luobi-thinking-dot w-1 h-1 rounded-full bg-brand"
              style={{ animationDelay: '360ms' }}
            />
          </span>
        </div>
        <span className="text-[11px] text-ink-muted tabular-nums">
          {elapsedSec > 0 ? `已思考 ${elapsedSec}s` : '连接中…'}
        </span>
      </div>
      <p className="text-[11px] text-ink-muted">
        {elapsedSec < 5
          ? '正在结合书库设定与上下文构思中…'
          : elapsedSec < 15
            ? '正在深度思考并组织行文，请稍候…'
            : '内容较长或处于深度思考阶段，小豹仍在持续推演中…'}
      </p>
    </div>
  );
}

interface TurnAnchorItem {
  id: string;
  index: number;
  preview: string;
}

/**
 * 左侧丝滑对话锚点导航条：
 * - 常态极简刻度短横线停靠在聊天区左侧，当前可见对话刻度平滑拉长并高亮品牌蓝紫；
 * - 鼠标移入丝滑滑出对话目录浮层，点击任一刻度或条目平滑定位至该轮提问。
 */
const ChatTurnAnchorRail = React.memo(function ChatTurnAnchorRail({
  turns,
  activeTurnId,
  onJumpToTurn,
}: {
  turns: TurnAnchorItem[];
  activeTurnId: string | null;
  onJumpToTurn: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const closeTimerRef = useRef<number | null>(null);

  const handleEnter = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setOpen(true);
  };

  const handleLeave = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
      closeTimerRef.current = null;
    }, 150);
  };

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  if (turns.length < 2) return null;

  const visibleTicks = turns.length > 26 ? turns.slice(-26) : turns;

  return (
    <div
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
      className="absolute left-1 top-1/2 -translate-y-1/2 z-20 flex items-center"
    >
      {/* 极简刻度竖轨 */}
      <div
        role="navigation"
        aria-label="对话快速定位"
        className="py-2 px-1 flex flex-col items-start gap-[7px] rounded-full cursor-pointer select-none"
      >
        {visibleTicks.map((turn) => {
          const isActive = turn.id === activeTurnId;
          return (
            <button
              key={turn.id}
              type="button"
              onClick={() => onJumpToTurn(turn.id)}
              title={`第 ${turn.index} 轮：${turn.preview}`}
              aria-label={`跳到第 ${turn.index} 轮对话`}
              className="py-0.5 flex items-center cursor-pointer group"
            >
              <span
                className={`block h-[2.5px] rounded-full transition-all duration-250 ease-out ${
                  isActive
                    ? 'w-4 bg-brand shadow-[0_0_8px_rgba(64,73,200,0.45)]'
                    : 'w-2 bg-ink-muted/35 group-hover:w-3 group-hover:bg-brand/70'
                }`}
              />
            </button>
          );
        })}
      </div>

      {/* 悬停丝滑滑出的对话目录卡片 */}
      <div
        className={`absolute left-6 top-1/2 -translate-y-1/2 w-56 max-h-[58vh] overflow-y-auto rounded-2xl border border-line bg-paper/96 backdrop-blur-md shadow-popover p-1.5 space-y-0.5 origin-left transition-all duration-200 ease-out ${
          open
            ? 'opacity-100 translate-x-0 scale-100 pointer-events-auto'
            : 'opacity-0 -translate-x-2 scale-[0.96] pointer-events-none'
        }`}
      >
        <div className="px-2 py-1 text-[10.5px] font-medium text-ink-muted flex items-center justify-between">
          <span>对话定位</span>
          <span className="tabular-nums">{turns.length} 轮</span>
        </div>
        {turns.map((turn) => {
          const isActive = turn.id === activeTurnId;
          return (
            <button
              key={turn.id}
              type="button"
              onClick={() => {
                onJumpToTurn(turn.id);
                setOpen(false);
              }}
              className={`w-full px-2 py-1.5 rounded-xl text-left text-[11.5px] flex items-center gap-2 luobi-press cursor-pointer ${
                isActive
                  ? 'bg-brand-soft text-brand font-medium'
                  : 'text-ink-secondary hover:bg-subtle/80 hover:text-ink'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full shrink-0 transition-transform duration-200 ${
                  isActive ? 'bg-brand scale-110' : 'bg-ink-muted/40'
                }`}
              />
              <span className="truncate">{turn.preview}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
});

interface ChatMessageItemProps {
  msg: ChatMessageDTO;
  hasFollowingMessages: boolean;
  isReasoningCollapsed: boolean;
  isMsgCollapsed: boolean;
  isContextExpanded: boolean;
  isWriteMenuOpen: boolean;
  copiedKeyForMsg: string;
  isHighlighted: boolean;
  streaming: boolean;
  hasEditorSelection: boolean;
  draftTargetMode: DraftTargetMode;
  onToggleReasoning: (msgId: string, nextCollapsed: boolean) => void;
  onToggleMessageCollapse: (msgId: string, nextCollapsed: boolean) => void;
  onToggleContextExpand: (msgId: string, nextExpanded: boolean) => void;
  onToggleWriteMenu: (msgId: string) => void;
  onCloseWriteMenu: () => void;
  onCopy: (id: string, rawText: string, directCleanText?: string) => void;
  onRegenerate: (msg: ChatMessageDTO, hasFollowingMessages: boolean) => void;
  onTriggerDraftApply: (
    rawText: string,
    action: DraftApplyAction,
    options?: { forcePreview?: boolean; directCleanBlock?: string; blockLabel?: string },
  ) => void;
  onExtractSettings: (replyText: string) => void;
  onFeedback: (msg: ChatMessageDTO, val: 'up' | 'down') => void;
  undoingMsgId: string | null;
  decidingActionId: string | null;
  onUndoMessageActions: (msgId: string) => void;
  onDecideDeleteAction: (action: AgentActionItemDTO, decision: 'confirm' | 'cancel') => void;
  onNavigateAgentTarget?: (target: AgentAffectedTargetDTO) => void;
  onPreviewImage: (att: AttachmentRef) => void;
}

/** 独立记忆化历史消息节点：流式输出期间历史消息 0 重渲染、0 重复正则拆段 */
const ChatMessageItem = React.memo(function ChatMessageItem({
  msg,
  hasFollowingMessages,
  isReasoningCollapsed,
  isMsgCollapsed,
  isContextExpanded,
  isWriteMenuOpen,
  copiedKeyForMsg,
  isHighlighted,
  streaming,
  hasEditorSelection,
  draftTargetMode,
  onToggleReasoning,
  onToggleMessageCollapse,
  onToggleContextExpand,
  onToggleWriteMenu,
  onCloseWriteMenu,
  onCopy,
  onRegenerate,
  onTriggerDraftApply,
  onExtractSettings,
  onFeedback,
  undoingMsgId,
  decidingActionId,
  onUndoMessageActions,
  onDecideDeleteAction,
  onNavigateAgentTarget,
  onPreviewImage,
}: ChatMessageItemProps) {
  const collapsedPreview = useMemo(() => {
    if (!isMsgCollapsed || msg.role === 'user') return '';
    const sanitized = stripLeakedWorkspaceActionLog(msg.contentText);
    return cleanAiOutputForEditor(sanitized, draftTargetMode) || sanitized;
  }, [isMsgCollapsed, msg.role, msg.contentText, draftTargetMode]);

  if (msg.role === 'user') {
    const imageAttachments = msg.attachments.filter((att) => att.kind === 'image');
    const docAttachments = msg.attachments.filter((att) => att.kind !== 'image');
    return (
      <div data-turn-id={msg.id} className="flex flex-col items-end gap-1.5 scroll-mt-3">
        {(msg.mentions.length > 0 || docAttachments.length > 0) && (
          <div className="flex flex-wrap justify-end gap-1 max-w-[92%]">
            {msg.mentions.map((m, idx) => (
              <span
                key={`${m.type}-${m.id || idx}`}
                className="text-[10.5px] px-2 py-0.5 rounded-md border bg-brand-soft text-brand border-brand-border"
              >
                @{m.label}
              </span>
            ))}
            {docAttachments.map((att) => (
              <span
                key={att.id}
                className="text-[10.5px] px-2 py-0.5 rounded-md border border-line bg-paper text-ink-secondary"
              >
                📎 {att.fileName}
              </span>
            ))}
          </div>
        )}
        {imageAttachments.length > 0 && (
          <div
            className={`max-w-[90%] grid gap-1.5 ${
              imageAttachments.length === 1
                ? 'grid-cols-1'
                : imageAttachments.length === 2
                  ? 'grid-cols-2'
                  : 'grid-cols-3'
            }`}
          >
            {imageAttachments.map((att) => {
              const imgUrl = att.url || `/api/chat/attachments/${encodeURIComponent(att.id)}/content`;
              const thumbUrl = withCoverVariant(imgUrl, 'thumb');
              const previewUrl = withCoverVariant(imgUrl, 'preview');
              return (
                <button
                  key={att.id}
                  type="button"
                  onClick={() => onPreviewImage(att)}
                  onPointerEnter={() => prefetchImageUrl(previewUrl)}
                  title={`点击查看大图：${att.fileName}`}
                  className={`group relative overflow-hidden rounded-xl border border-line bg-paper/80 shadow-xs hover:border-brand/60 transition cursor-pointer ${
                    imageAttachments.length === 1 ? 'max-w-[220px] max-h-[180px]' : 'w-20 h-20'
                  }`}
                >
                  <img
                    src={thumbUrl}
                    alt={att.fileName}
                    loading="eager"
                    decoding="async"
                    className={`w-full h-full object-cover transition duration-200 group-hover:scale-[1.03] ${
                      imageAttachments.length === 1 ? 'max-h-[180px]' : ''
                    }`}
                  />
                  <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/55 to-transparent px-1.5 py-0.5 text-[10px] text-white/95 truncate text-left opacity-0 group-hover:opacity-100 transition">
                    {att.fileName}
                  </span>
                </button>
              );
            })}
          </div>
        )}
        <div
          className={`max-w-[90%] rounded-2xl rounded-tr-sm px-3.5 py-2.5 text-[13.5px] leading-relaxed whitespace-pre-wrap border bg-brand-soft text-ink border-brand-border/80 transition-shadow duration-300 ${
            isHighlighted ? 'ring-2 ring-brand/55 shadow-md' : ''
          }`}
        >
          {msg.contentText}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      {/* 思考过程折叠块 */}
      {msg.reasoningText && (
        <div className="rounded-xl border border-line bg-paper/80 overflow-hidden">
          <button
            type="button"
            onClick={() => onToggleReasoning(msg.id, !isReasoningCollapsed)}
            className="w-full px-3 py-1.5 text-[11px] flex items-center justify-between text-ink-secondary hover:bg-subtle/60 transition cursor-pointer"
          >
            <span className="font-medium">思考过程</span>
            {isReasoningCollapsed ? (
              <ChevronDown className="w-3.5 h-3.5" />
            ) : (
              <ChevronUp className="w-3.5 h-3.5" />
            )}
          </button>
          {!isReasoningCollapsed && (
            <div className="px-3 pb-2.5 text-[11.5px] leading-relaxed whitespace-pre-wrap border-t border-line pt-2 max-h-56 overflow-y-auto text-ink-secondary">
              {msg.reasoningText}
            </div>
          )}
        </div>
      )}

      {/* 小豹深度工作台操作记录 + 一键撤销 + 待确认删除 */}
      {msg.agentActions && msg.agentActions.length > 0 && !isMsgCollapsed && (
        <AgentActionsCard
          actions={msg.agentActions}
          isStreaming={streaming}
          undoing={undoingMsgId === msg.id}
          decidingActionId={decidingActionId}
          onUndo={() => onUndoMessageActions(msg.id)}
          onDecideDelete={onDecideDeleteAction}
          onNavigateTarget={onNavigateAgentTarget}
        />
      )}

      {/* 小豹正文回复轻卡片 */}
      <div className="rounded-xl border border-line bg-paper px-3.5 py-3 shadow-card relative">
        {isMsgCollapsed ? (
          <div className="text-xs text-ink-muted line-clamp-2">{collapsedPreview}</div>
        ) : (
          <AssistantBody
            rawText={msg.contentText}
            isStreaming={false}
            msgId={msg.id}
            draftTargetMode={draftTargetMode}
            hasEditorSelection={hasEditorSelection}
            copiedId={copiedKeyForMsg}
            onCopy={onCopy}
            onTriggerDraftApply={onTriggerDraftApply}
          />
        )}

        {/* 本条回复参考的资料（默认折叠） */}
        {msg.contextPreview && msg.contextPreview.length > 0 && !isMsgCollapsed && (
          <div className="mt-2.5 pt-2 border-t border-line">
            <button
              type="button"
              onClick={() => onToggleContextExpand(msg.id, !isContextExpanded)}
              className="text-[10.5px] text-ink-muted hover:text-brand flex items-center gap-1 cursor-pointer"
            >
              <span>本次参考了 {msg.contextPreview.length} 项资料</span>
              {isContextExpanded ? (
                <ChevronUp className="w-3 h-3" />
              ) : (
                <ChevronDown className="w-3 h-3" />
              )}
            </button>
            {isContextExpanded && (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {msg.contextPreview.map((item, idx) => (
                  <span
                    key={`${item}-${idx}`}
                    className="text-[10px] px-1.5 py-0.5 rounded bg-subtle text-ink-secondary"
                  >
                    {item}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 底部操作栏：模型标识 + 复制/重生成/一键入稿/赞踩/折叠 */}
      <div className="flex items-center justify-between px-0.5 relative">
        <div className="flex items-center gap-1">
          {msg.modelDisplayName && (
            <span className="text-[10.5px] text-ink-muted mr-1.5 truncate max-w-[105px]">
              {msg.modelDisplayName}
            </span>
          )}
          <button
            type="button"
            onClick={() => onCopy(msg.id, msg.contentText)}
            title="复制纯正文（不含思考过程）"
            className="p-1 rounded text-ink-muted hover:text-brand hover:bg-brand-soft transition cursor-pointer"
          >
            {copiedKeyForMsg === msg.id ? (
              <Check className="w-3.5 h-3.5 text-emerald-500" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
          </button>
          <button
            type="button"
            disabled={streaming}
            onClick={() => onRegenerate(msg, hasFollowingMessages)}
            title="重新生成"
            className="p-1 rounded text-ink-muted hover:text-brand hover:bg-brand-soft disabled:opacity-40 transition cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>

          {/* 唯一的一键入稿菜单（有选区时高亮，并将对比替换置于首项） */}
          <div className="relative">
            <button
              type="button"
              onClick={() => onToggleWriteMenu(msg.id)}
              title={
                hasEditorSelection
                  ? '一键写入中间编辑区（可对比替换已选段落）'
                  : '一键写入中间编辑区'
              }
              className={`px-2 py-0.5 rounded-md text-[11px] font-medium flex items-center gap-1 transition cursor-pointer ${
                hasEditorSelection
                  ? 'bg-brand-solid text-on-brand hover:bg-brand-solid-hover shadow-xs'
                  : 'text-brand bg-brand-soft border border-brand-border/70 hover:bg-brand-solid hover:text-on-brand'
              }`}
            >
              <FilePlus2 className="w-3.5 h-3.5" />
              <span>{hasEditorSelection ? '入稿 · 可替换' : '入稿'}</span>
            </button>

            {isWriteMenuOpen && (
              <div className="absolute left-0 bottom-7 z-30 w-52 rounded-xl border border-line bg-paper text-ink shadow-popover py-1 text-xs">
                {hasEditorSelection && (
                  <button
                    type="button"
                    onClick={() => {
                      onCloseWriteMenu();
                      onTriggerDraftApply(msg.contentText, 'replace');
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-brand-soft text-brand font-medium flex items-center justify-between cursor-pointer"
                  >
                    <span>对比替换选中段落</span>
                    <span className="text-[10px] text-emerald-600 dark:text-emerald-400">推荐</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    onCloseWriteMenu();
                    onTriggerDraftApply(msg.contentText, 'append');
                  }}
                  className="w-full px-3 py-1.5 text-left hover:bg-brand-soft hover:text-brand cursor-pointer"
                >
                  追加到当前文末
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onCloseWriteMenu();
                    onTriggerDraftApply(msg.contentText, 'insert');
                  }}
                  className="w-full px-3 py-1.5 text-left hover:bg-brand-soft hover:text-brand cursor-pointer"
                >
                  插入到光标位置
                </button>
                {!hasEditorSelection && (
                  <button
                    type="button"
                    onClick={() => {
                      onCloseWriteMenu();
                      onTriggerDraftApply(msg.contentText, 'replace');
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-brand-soft hover:text-brand cursor-pointer"
                  >
                    对比替换选中段落
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    onCloseWriteMenu();
                    onTriggerDraftApply(msg.contentText, 'new_chapter');
                  }}
                  className="w-full px-3 py-1.5 text-left hover:bg-brand-soft hover:text-brand border-t border-line cursor-pointer"
                >
                  直接存为新章节
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onCloseWriteMenu();
                    onTriggerDraftApply(
                      msg.contentText,
                      hasEditorSelection ? 'replace' : 'append',
                      { forcePreview: true },
                    );
                  }}
                  className="w-full px-3 py-1.5 text-left hover:bg-brand-soft text-ink-secondary hover:text-brand border-t border-line cursor-pointer"
                >
                  筛选 / 编辑后再入稿…
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            disabled={streaming || !msg.contentText.trim()}
            onClick={() => {
              onCloseWriteMenu();
              onExtractSettings(msg.contentText);
            }}
            title="结合本书大纲，将本条回复里的人物与世界观整理存入左侧设定库"
            className="px-2 py-0.5 rounded-md text-[11px] font-medium flex items-center gap-1 border border-line bg-paper text-ink-secondary hover:text-brand hover:border-brand-border hover:bg-brand-soft/60 disabled:opacity-40 transition cursor-pointer"
          >
            <Sparkles className="w-3 h-3" />
            <span>存设定</span>
          </button>

          <button
            type="button"
            onClick={() => onFeedback(msg, 'up')}
            title="有帮助"
            className={`p-1 rounded transition cursor-pointer ${
              msg.feedback === 'up'
                ? 'text-brand bg-brand-soft'
                : 'text-ink-muted hover:text-brand'
            }`}
          >
            <ThumbsUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => onFeedback(msg, 'down')}
            title="需改进"
            className={`p-1 rounded transition cursor-pointer ${
              msg.feedback === 'down'
                ? 'text-red-500 bg-red-500/12'
                : 'text-ink-muted hover:text-red-500'
            }`}
          >
            <ThumbsDown className="w-3.5 h-3.5" />
          </button>
        </div>

        <button
          type="button"
          onClick={() => onToggleMessageCollapse(msg.id, !isMsgCollapsed)}
          title={isMsgCollapsed ? '展开回复' : '收起回复'}
          className="p-1 rounded text-ink-muted hover:text-brand cursor-pointer"
        >
          {isMsgCollapsed ? (
            <ChevronDown className="w-3.5 h-3.5" />
          ) : (
            <ChevronUp className="w-3.5 h-3.5" />
          )}
        </button>
      </div>
    </div>
  );
});

interface MentionCategoryItem {
  type: MentionType;
  label: string;
  hasSubmenu: boolean;
  icon: React.ReactNode;
}

const MENTION_CATEGORIES: MentionCategoryItem[] = [
  { type: 'tags', label: '作品标签', hasSubmenu: false, icon: <Tag className="w-3.5 h-3.5" /> },
  { type: 'outline', label: '本书总纲', hasSubmenu: false, icon: <ListTree className="w-3.5 h-3.5" /> },
  { type: 'inspiration', label: '灵感笔记', hasSubmenu: true, icon: <Lightbulb className="w-3.5 h-3.5" /> },
  { type: 'chapter', label: '章节正文', hasSubmenu: true, icon: <FileText className="w-3.5 h-3.5" /> },
  { type: 'chapter_outline', label: '章节大纲', hasSubmenu: true, icon: <BookOpen className="w-3.5 h-3.5" /> },
  { type: 'volume_outline', label: '分卷大纲', hasSubmenu: true, icon: <BookOpen className="w-3.5 h-3.5" /> },
  { type: 'character', label: '人物卡片', hasSubmenu: true, icon: <UserRound className="w-3.5 h-3.5" /> },
  { type: 'worldview', label: '世界观设定', hasSubmenu: true, icon: <Globe className="w-3.5 h-3.5" /> },
];

/** 从轻量 Tiptap Mention 输入框提取纯文本与所有 @ 引用对象 */
function extractInputPayload(doc: unknown): { text: string; mentions: MentionRef[] } {
  const mentions: MentionRef[] = [];
  const lines: string[] = [];

  const walkInline = (node: Record<string, unknown>): string => {
    if (node.type === 'mention') {
      const attrs = (node.attrs || {}) as Record<string, unknown>;
      const rawId = String(attrs.id || '');
      const label = String(attrs.label || '');
      const sepIdx = rawId.indexOf(':');
      if (sepIdx > 0) {
        const type = rawId.slice(0, sepIdx) as MentionType;
        const itemId = rawId.slice(sepIdx + 1) || undefined;
        mentions.push({ type, id: itemId, label });
      }
      return `@${label}`;
    }
    if (typeof node.text === 'string') return node.text;
    if (Array.isArray(node.content)) {
      return (node.content as Record<string, unknown>[]).map(walkInline).join('');
    }
    return '';
  };

  if (doc && typeof doc === 'object' && Array.isArray((doc as Record<string, unknown>).content)) {
    for (const block of (doc as Record<string, unknown>).content as Record<string, unknown>[]) {
      lines.push(walkInline(block));
    }
  }

  return { text: lines.join('\n').trim(), mentions };
}

export const XiaobaoPanel = React.memo(
  forwardRef<XiaobaoPanelHandle, XiaobaoPanelProps>(function XiaobaoPanel(
  {
    work,
    currentChapterId,
    currentChapterTitle,
    draftTargetMode = 'manuscript',
    editorTargetLabel,
    hasEditorSelection,
    isVisible = true,
    embeddedInTabbedPanel = false,
    onInsertAtCursor,
    onAppendToEnd,
    onReplaceSelection,
    onSaveAsNewChapter,
    onOpenMemoryDrawer,
    onExtractSettingsFromReply,
    onBeforeSend,
    onWorkMutated,
    onNavigateAgentTarget,
    onRequestDeleteConfirm,
    onRunningStateChange,
  },
  ref,
) {
  const onBeforeSendRef = useRef(onBeforeSend);
  onBeforeSendRef.current = onBeforeSend;
  const onWorkMutatedRef = useRef(onWorkMutated);
  onWorkMutatedRef.current = onWorkMutated;
  const onRequestDeleteConfirmRef = useRef(onRequestDeleteConfirm);
  onRequestDeleteConfirmRef.current = onRequestDeleteConfirm;
  const onRunningStateChangeRef = useRef(onRunningStateChange);
  onRunningStateChangeRef.current = onRunningStateChange;
  const [undoingMsgId, setUndoingMsgId] = useState<string | null>(null);
  const [decidingActionId, setDecidingActionId] = useState<string | null>(null);
  const undoingMsgIdRef = useRef<string | null>(null);
  undoingMsgIdRef.current = undoingMsgId;
  const decidingActionIdRef = useRef<string | null>(null);
  decidingActionIdRef.current = decidingActionId;
  const preSyncingRef = useRef(false);
  const [models, setModels] = useState<PublicModelDTO[]>([]);
  const [modelsLoaded, setModelsLoaded] = useState(false);
  const [skills, setSkills] = useState<SkillDTO[]>([]);
  const [sessions, setSessions] = useState<ChatSessionDTO[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageDTO[]>([]);
  const messagesRef = useRef<ChatMessageDTO[]>([]);
  messagesRef.current = messages;

  // 当前对话配置
  const [mode, setMode] = useState<ChatMode>('novel_assistant');
  const modeRef = useRef<ChatMode>(mode);
  modeRef.current = mode;
  const [selectedModelId, setSelectedModelId] = useState<string>('');
  const [selectedSkillId, setSelectedSkillId] = useState<string>('');
  const [selectedStyleSkillId, setSelectedStyleSkillId] = useState<string>('');
  const [temperature, setTemperature] = useState<number>(0.7);
  const [temperatureEnabled, setTemperatureEnabled] = useState<boolean>(true);
  const [contextTurns, setContextTurns] = useState<number>(50);

  // 本地交互与显示偏好（持久化于浏览器）
  const [sendKeyMode, setSendKeyMode] = useState<SendKeyMode>(() => readStoredSendKeyMode());
  const [defaultCollapseReasoning, setDefaultCollapseReasoning] = useState<boolean>(() =>
    readStoredCollapseReasoning(),
  );
  const sendKeyModeRef = useRef<SendKeyMode>(sendKeyMode);
  sendKeyModeRef.current = sendKeyMode;

  // 设置弹窗草稿态（点取消不污染当前值）
  const [settingsTab, setSettingsTab] = useState<'params' | 'display'>('params');
  const [draftTemp, setDraftTemp] = useState<number>(0.7);
  const [draftTempEnabled, setDraftTempEnabled] = useState<boolean>(true);
  const [draftContextTurns, setDraftContextTurns] = useState<number>(50);
  const [draftSendKeyMode, setDraftSendKeyMode] = useState<SendKeyMode>(sendKeyMode);
  const [draftCollapseReasoning, setDraftCollapseReasoning] = useState<boolean>(
    defaultCollapseReasoning,
  );

  // UI 状态
  const [historyOpen, setHistoryOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionSubType, setMentionSubType] = useState<MentionType | null>(null);
  const [mentionSearch, setMentionSearch] = useState('');
  const [attachments, setAttachments] = useState<AttachmentRef[]>([]);
  const attachmentsRef = useRef<AttachmentRef[]>(attachments);
  attachmentsRef.current = attachments;
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [waitingUploadsForSend, setWaitingUploadsForSend] = useState(false);
  const waitingUploadsForSendRef = useRef(false);
  waitingUploadsForSendRef.current = waitingUploadsForSend;
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const dragCounterRef = useRef(0);
  const [previewImage, setPreviewImage] = useState<AttachmentRef | null>(null);
  const previewCloseBtnRef = useRef<HTMLButtonElement | null>(null);
  const previewTriggerElRef = useRef<HTMLElement | null>(null);
  /** 单调递增草稿世代号：显式切换作品/模式/会话/新建对话时递增，彻底隔离在途上传回调（不拦截首发自动建会话） */
  const draftEpochRef = useRef(0);
  const inFlightUploadsRef = useRef<{ total: number; images: number }>({ total: 0, images: 0 });
  const activeUploadPromisesRef = useRef<Set<Promise<{ ok: boolean }>>>(new Set());
  const activeUploadAbortsRef = useRef<Set<AbortController>>(new Set());
  const [inputWordCount, setInputWordCount] = useState(0);
  const [streaming, setStreaming] = useState(false);
  const streamingRef = useRef(false);
  streamingRef.current = streaming;
  const [stopping, setStopping] = useState(false);
  const stoppingRef = useRef(false);
  stoppingRef.current = stopping;
  const [workActiveRun, setWorkActiveRun] = useState<ChatActiveRunSummaryDTO | null>(null);
  const workActiveRunRef = useRef<ChatActiveRunSummaryDTO | null>(null);
  workActiveRunRef.current = workActiveRun;
  const activeRunIdRef = useRef<string | null>(null);
  const sendPhaseRef = useRef<'idle' | 'preparing' | 'submitting' | 'streaming'>('idle');
  const stopRequestedSeqRef = useRef<number | null>(null);
  const submittingSessionIdRef = useRef<string | null>(null);
  const submittingClientReqIdRef = useRef<string | null>(null);
  /** 独立于订阅生命周期的显式停止键集合（切会话解绑后仍确保本轮停止请求准确送达，绝不误停别处任务） */
  const stoppedClientReqIdsRef = useRef<Set<string>>(new Set());
  const userStoppedRef = useRef(false);
  const stopFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopSubmittingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attachToRunRef = useRef<(run: ChatActiveRunSummaryDTO) => Promise<void>>(
    async () => {},
  );
  const [messagesError, setMessagesError] = useState('');
  const [streamingMsg, setStreamingMsg] = useState<StreamingMsgState | null>(null);
  const [interruptedDraftsBySession, setInterruptedDraftsBySession] = useState<
    Record<string, { streamId: string; text: string; reason: string }>
  >({});
  const activeInterruptedDraft = activeSessionId
    ? interruptedDraftsBySession[activeSessionId] ?? null
    : null;
  const streamSeqRef = useRef(0);
  const activeStreamIdRef = useRef<string | null>(null);
  const streamBufferRef = useRef<StreamingMsgState | null>(null);
  const streamRafRef = useRef<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const inputWordTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const isVisibleRef = useRef(isVisible);
  isVisibleRef.current = isVisible;
  const modelsLoadedRef = useRef(modelsLoaded);
  modelsLoadedRef.current = modelsLoaded;
  const bootstrapAbortRef = useRef<AbortController | null>(null);
  const messagesAbortRef = useRef<AbortController | null>(null);
  const sessionsRefreshAbortRef = useRef<AbortController | null>(null);
  const workIdRef = useRef<string>(work.id);
  workIdRef.current = work.id;
  const queuedQuickActionRef = useRef<{
    action: QuickAiAction;
    customPrompt?: string;
    selectedText?: string;
    currentChapterId?: string | null;
    workId?: string;
  } | null>(null);
  const [errorBanner, setErrorBanner] = useState('');
  const [infoBanner, setInfoBanner] = useState('');
  const [copiedId, setCopiedId] = useState('');
  const [collapsedReasoning, setCollapsedReasoning] = useState<Record<string, boolean>>({});
  const [collapsedMessages, setCollapsedMessages] = useState<Record<string, boolean>>({});
  const [expandedContextMsg, setExpandedContextMsg] = useState<Record<string, boolean>>({});
  const [writeMenuMsgId, setWriteMenuMsgId] = useState<string | null>(null);
  const [draftModal, setDraftModal] = useState<DraftConfirmModalState | null>(null);
  const [dialog, setDialog] = useState<DialogConfig | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollContentRef = useRef<HTMLDivElement | null>(null);
  const scrollStateRef = useRef<ChatScrollState>(createChatScrollState());
  const isDraggingScrollbarRef = useRef(false);
  const touchStartYRef = useRef<number | null>(null);
  const skipNextSessionLoadIdRef = useRef<string | null>(null);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const inputBoxRef = useRef<HTMLDivElement | null>(null);
  const uploadFilesRef = useRef<(files: File[]) => Promise<{ ok: boolean }>>(async () => ({ ok: true }));
  const sessionLoadSeqRef = useRef(0);
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const activeSessionByModeRef = useRef<Record<ChatMode, string | null>>({
    free: null,
    novel_assistant: null,
  });
  const sessionsRef = useRef<ChatSessionDTO[]>([]);
  sessionsRef.current = sessions;

  const modeSessions = useMemo(
    () => sessions.filter((s) => s.mode === mode),
    [sessions, mode],
  );

  // 当前选中模型元数据（与后端排序保持完全一致：首项即为默认回退）
  const activeModel = useMemo(
    () => models.find((m) => m.id === selectedModelId) || models[0] || null,
    [models, selectedModelId],
  );

  // 将启用技能拆分为「正文写作要求」与「写作风格」两个独立槽位，支持自由单选或叠加组合
  const { writingGroups, styleGroups } = useMemo(() => groupSkillsBySlot(skills), [skills]);

  const activeWritingSkill = useMemo(
    () => skills.find((s) => s.id === selectedSkillId) || null,
    [skills, selectedSkillId],
  );

  const activeStyleSkill = useMemo(
    () => skills.find((s) => s.id === selectedStyleSkillId) || null,
    [skills, selectedStyleSkillId],
  );

  // 切换模型时自动钳制温度上限
  useEffect(() => {
    if (activeModel && activeModel.supportsTemperature && temperature > activeModel.maxTemperature) {
      setTemperature(activeModel.maxTemperature);
    }
  }, [activeModel, temperature]);

  // 点击外部或按 Esc 关闭 @ 面板和入稿下拉菜单
  useEffect(() => {
    const onDocMouseDown = (e: MouseEvent) => {
      if (mentionOpen && inputBoxRef.current && !inputBoxRef.current.contains(e.target as Node)) {
        setMentionOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMentionOpen(false);
        setWriteMenuMsgId(null);
      }
    };
    document.addEventListener('mousedown', onDocMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [mentionOpen]);

  // 轻量 Tiptap Mention 输入框（关闭事务整树重渲染 + 120ms 字数防抖）
  const inputEditor = useEditor({
    shouldRerenderOnTransaction: false,
    extensions: [
      StarterKit.configure({
        heading: false,
        bulletList: false,
        orderedList: false,
        blockquote: false,
        codeBlock: false,
        horizontalRule: false,
      }),
      Placeholder.configure({
        placeholder: '向小豹提问，输入 @ 引用资料，支持直接粘贴截图…',
      }),
      Mention.configure({
        HTMLAttributes: { class: 'xiaobao-mention-chip' },
        renderText: ({ node }) => `@${node.attrs.label ?? ''}`,
      }),
    ],
    content: '',
    onUpdate: ({ editor }) => {
      if (inputWordTimerRef.current) clearTimeout(inputWordTimerRef.current);
      inputWordTimerRef.current = setTimeout(() => {
        inputWordTimerRef.current = null;
        if (!mountedRef.current || editor.isDestroyed) return;
        const { text } = extractInputPayload(editor.getJSON());
        setInputWordCount(countNovelWords(text));
      }, 120);
    },
    editorProps: {
      handleKeyDown: (_view, event) => {
        if (event.isComposing || event.keyCode === 229) {
          return false;
        }
        if (event.key === 'Enter') {
          const modeNow = sendKeyModeRef.current;
          const isMod = event.ctrlKey || event.metaKey;
          const shouldSend =
            isMod ||
            (modeNow === 'enter' && !event.shiftKey && !event.altKey) ||
            (modeNow === 'shift_enter' && event.shiftKey && !event.altKey);
          if (shouldSend) {
            event.preventDefault();
            void handleSendRef.current();
            return true;
          }
        }
        if (event.key === '@') {
          setTimeout(() => {
            setMentionOpen(true);
            setMentionSubType(null);
            setMentionSearch('');
          }, 10);
        }
        return false;
      },
      handlePaste: (view, event) => {
        const dt = event.clipboardData;
        if (!dt) return false;
        const pastedImages: File[] = [];
        if (dt.items && dt.items.length > 0) {
          for (const item of Array.from(dt.items)) {
            if (item.kind === 'file' && item.type.startsWith('image/')) {
              const rawFile = item.getAsFile();
              if (rawFile) {
                pastedImages.push(
                  new File([rawFile], buildPastedScreenshotName(rawFile), {
                    type: rawFile.type || 'image/png',
                  }),
                );
              }
            }
          }
        } else if (dt.files && dt.files.length > 0) {
          for (const rawFile of Array.from(dt.files)) {
            if (rawFile.type.startsWith('image/')) {
              pastedImages.push(
                new File([rawFile], buildPastedScreenshotName(rawFile), {
                  type: rawFile.type || 'image/png',
                }),
              );
            }
          }
        }
        if (pastedImages.length > 0) {
          event.preventDefault();
          // 图文混合粘贴时保留纯文本并替换当前选区，避免丢失作者的文字限制条件
          const plainText = dt.getData('text/plain');
          if (plainText) {
            const { from, to } = view.state.selection;
            view.dispatch(view.state.tr.insertText(plainText, from, to));
          }
          void uploadFilesRef.current(pastedImages);
          return true;
        }
        return false;
      },
      handleDrop: (_view, event) => {
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (files.length > 0) {
          // 阻止事件继续冒泡到外层容器 onDrop，保证一次拖放严格只触发一次上传
          event.preventDefault();
          event.stopPropagation();
          dragCounterRef.current = 0;
          setIsDraggingFile(false);
          void uploadFilesRef.current(files);
          return true;
        }
        return false;
      },
    },
  });

  // 统一解析有效模型 ID（若历史会话指向的模型已被管理员停用，自动回退并提示）
  const resolveEffectiveModelId = useCallback(
    (preferredId: string | null | undefined, availableModels: PublicModelDTO[]) => {
      if (availableModels.length === 0) return '';
      if (preferredId && availableModels.some((m) => m.id === preferredId)) {
        return preferredId;
      }
      const fallback = availableModels.find((m) => m.isDefaultChat) || availableModels[0];
      if (preferredId && fallback) {
        setInfoBanner(`原会话使用的模型已停用，已自动切换为「${fallback.displayName}」`);
      }
      return fallback?.id || '';
    },
    [],
  );

  // 加载模型、技能与本作品会话列表（自由对话与小豹长篇按各自模式完全隔离）
  const loadBootstrap = useCallback(async () => {
    bootstrapAbortRef.current?.abort();
    const controller = new AbortController();
    bootstrapAbortRef.current = controller;
    try {
      const [mRes, sRes, sessRes] = await Promise.all([
        apiFetch<{ models: PublicModelDTO[] }>('/api/models', { signal: controller.signal }),
        apiFetch<{ skills: SkillDTO[] }>('/api/skills', { signal: controller.signal }),
        apiFetch<{
          sessions: ChatSessionDTO[];
          activeRun?: ChatActiveRunSummaryDTO | null;
          pendingDeleteCount?: number;
        }>(`/api/chat/works/${work.id}/sessions`, {
          signal: controller.signal,
        }),
      ]);
      if (controller.signal.aborted || !mountedRef.current) return;
      const enabledSkills = sRes.skills.filter((s) => s.enabled);
      // 自由对话已独立至全局与书内抽屉；右侧小豹栏只展示、创建并发送 novel_assistant 创作会话
      const novelSessions = sessRes.sessions.filter((s) => s.mode === 'novel_assistant');
      setModels(mRes.models);
      setModelsLoaded(true);
      setSkills(enabledSkills);
      setSessions(novelSessions);

      const activeRun = sessRes.activeRun ?? null;
      const isLegacyFreeRun = activeRun?.mode === 'free';
      setWorkActiveRun(activeRun);
      if (isLegacyFreeRun) {
        setInfoBanner('当前作品有一条旧版自由对话正在收尾，完成后即可正常发起小豹创作。');
      }

      const novelLatest = novelSessions[0] ?? null;
      activeSessionByModeRef.current = {
        novel_assistant:
          activeRun?.mode === 'novel_assistant' ? activeRun.sessionId : novelLatest?.id ?? null,
        free: null,
      };

      const activeNovelRunSession =
        activeRun && activeRun.mode === 'novel_assistant'
          ? novelSessions.find((s) => s.id === activeRun.sessionId) ?? null
          : null;
      const initialSession = activeNovelRunSession ?? novelLatest;
      setMode('novel_assistant');

      if (initialSession) {
        if (activeNovelRunSession && activeRun && activeRun.sessionId === initialSession.id) {
          skipNextSessionLoadIdRef.current = initialSession.id;
        }
        activeSessionIdRef.current = initialSession.id;
        setActiveSessionId(initialSession.id);
        setSelectedModelId(resolveEffectiveModelId(initialSession.modelConfigId, mRes.models));
        const normalizedSkills = normalizeSessionSkillSelection(
          initialSession.skillId,
          initialSession.styleSkillId,
          enabledSkills,
        );
        setSelectedSkillId(normalizedSkills.writingSkillId);
        setSelectedStyleSkillId(normalizedSkills.styleSkillId);
        setTemperature(initialSession.temperature);
        setTemperatureEnabled(initialSession.temperatureEnabled ?? true);
        setContextTurns(initialSession.contextTurns);
        if (activeNovelRunSession && activeRun && activeRun.sessionId === initialSession.id) {
          void attachToRunRef.current(activeRun);
        }
      } else {
        activeSessionIdRef.current = null;
        setSelectedModelId(resolveEffectiveModelId(null, mRes.models));
        setSelectedSkillId('');
        setSelectedStyleSkillId('');
        setActiveSessionId(null);
        setMessages([]);
      }
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted || !mountedRef.current) return;
      setModelsLoaded(true);
      setErrorBanner(err instanceof Error ? err.message : '加载小豹会话失败');
    }
  }, [work.id, resolveEffectiveModelId]);

  useEffect(() => {
    void loadBootstrap();
    return () => {
      bootstrapAbortRef.current?.abort();
    };
  }, [loadBootstrap]);

  // 组件真正卸载（切换作品或离开工作台）时仅断开前端 SSE 监听与辅助请求，绝不停止服务端后台小豹创作
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeStreamIdRef.current = null;
      activeRunIdRef.current = null;
      sendPhaseRef.current = 'idle';
      stopRequestedSeqRef.current = null;
      submittingSessionIdRef.current = null;
      submittingClientReqIdRef.current = null;
      userStoppedRef.current = false;
      if (stopFallbackTimerRef.current) {
        clearTimeout(stopFallbackTimerRef.current);
        stopFallbackTimerRef.current = null;
      }
      if (stopSubmittingTimerRef.current) {
        clearTimeout(stopSubmittingTimerRef.current);
        stopSubmittingTimerRef.current = null;
      }
      abortRef.current?.abort();
      bootstrapAbortRef.current?.abort();
      messagesAbortRef.current?.abort();
      sessionsRefreshAbortRef.current?.abort();
      draftEpochRef.current += 1;
      for (const ac of activeUploadAbortsRef.current) {
        ac.abort();
      }
      activeUploadAbortsRef.current.clear();
      activeUploadPromisesRef.current.clear();
      inFlightUploadsRef.current = { total: 0, images: 0 };
      if (streamRafRef.current !== null) {
        cancelAnimationFrame(streamRafRef.current);
        streamRafRef.current = null;
      }
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
      if (inputWordTimerRef.current) {
        clearTimeout(inputWordTimerRef.current);
        inputWordTimerRef.current = null;
      }
    };
  }, []);

  // 记录最近一次空闲同步到的 sessionId:updatedAt，避免无变化时每 15 秒重复全量覆盖消息列表
  const lastSilentSyncStampRef = useRef<string>('');

  // 加载指定会话消息（带序号与 AbortController 防串台；支持 onCommit 与 silent 静默轮询）
  const loadMessages = useCallback(
    async (
      sessionId: string,
      options?: { onCommit?: (loaded: ChatMessageDTO[]) => void; silent?: boolean },
    ): Promise<ChatMessageDTO[] | null> => {
      messagesAbortRef.current?.abort();
      const controller = new AbortController();
      messagesAbortRef.current = controller;
      const seq = ++sessionLoadSeqRef.current;
      if (!options?.silent) {
        setMessagesError('');
      }
      try {
        const res = await apiFetch<{ messages: ChatMessageDTO[] }>(
          `/api/chat/sessions/${sessionId}/messages`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted || !mountedRef.current) return null;
        if (sessionLoadSeqRef.current !== seq) return null;
        if (activeSessionIdRef.current !== sessionId) return null;
        setMessagesError('');
        setMessages(res.messages);
        options?.onCommit?.(res.messages);
        return res.messages;
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted || !mountedRef.current) return null;
        if (
          !options?.silent &&
          sessionLoadSeqRef.current === seq &&
          activeSessionIdRef.current === sessionId
        ) {
          const msg = err instanceof Error ? err.message : '加载历史消息失败';
          setMessagesError(msg);
          setErrorBanner(msg);
        }
        return null;
      }
    },
    [],
  );

  const cancelPendingScrollRaf = useCallback(() => {
    if (scrollRafRef.current !== null) {
      cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
  }, []);

  const commitScrollState = useCallback((next: ChatScrollState) => {
    scrollStateRef.current = next;
    setShowJumpToBottom((prev) => (prev === next.showJumpToBottom ? prev : next.showJumpToBottom));
  }, []);

  const scrollToBottomImmediate = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !isVisibleRef.current || el.clientHeight <= 0) return;
    el.scrollTop = el.scrollHeight;
    commitScrollState(
      reduceChatScrollOnProgrammaticBottom(scrollStateRef.current, readScrollMetrics(el)),
    );
  }, [commitScrollState]);

  const resetScrollToBottom = useCallback(() => {
    cancelPendingScrollRaf();
    commitScrollState(reduceChatScrollOnResetToBottom(scrollStateRef.current));
    scrollToBottomImmediate();
  }, [cancelPendingScrollRaf, commitScrollState, scrollToBottomImmediate]);

  const scrollToBottom = useCallback(() => {
    resetScrollToBottom();
  }, [resetScrollToBottom]);

  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [highlightedTurnId, setHighlightedTurnId] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const turnTrackRafRef = useRef<number | null>(null);

  const userTurns = useMemo<TurnAnchorItem[]>(() => {
    const list: TurnAnchorItem[] = [];
    for (const m of messages) {
      if (m.role !== 'user') continue;
      const clean = m.contentText.replace(/\s+/g, ' ').trim();
      list.push({
        id: m.id,
        index: list.length + 1,
        preview: clean || '（附件/引用提问）',
      });
    }
    return list;
  }, [messages]);

  const syncActiveTurnFromScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nodes = el.querySelectorAll<HTMLElement>('[data-turn-id]');
    if (nodes.length === 0) {
      setActiveTurnId(null);
      return;
    }
    const containerRect = el.getBoundingClientRect();
    const anchorY = containerRect.top + Math.min(120, containerRect.height * 0.28);
    let currentId: string | null = nodes[0]?.dataset.turnId ?? null;
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      if (rect.top <= anchorY) {
        currentId = node.dataset.turnId ?? currentId;
      } else {
        break;
      }
    }
    setActiveTurnId((prev) => (prev === currentId ? prev : currentId));
  }, []);

  const scheduleTurnTrack = useCallback(() => {
    if (turnTrackRafRef.current !== null) return;
    turnTrackRafRef.current = requestAnimationFrame(() => {
      turnTrackRafRef.current = null;
      syncActiveTurnFromScroll();
    });
  }, [syncActiveTurnFromScroll]);

  useEffect(() => {
    if (userTurns.length === 0) {
      setActiveTurnId(null);
      return;
    }
    const lastId = userTurns[userTurns.length - 1]?.id ?? null;
    setActiveTurnId((prev) =>
      prev && userTurns.some((t) => t.id === prev) ? prev : lastId,
    );
    scheduleTurnTrack();
  }, [userTurns, scheduleTurnTrack]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      if (turnTrackRafRef.current !== null) cancelAnimationFrame(turnTrackRafRef.current);
    };
  }, []);

  const handleJumpToTurn = useCallback(
    (turnId: string) => {
      const el = scrollRef.current;
      if (!el) return;
      const target = Array.from(el.querySelectorAll<HTMLElement>('[data-turn-id]')).find(
        (node) => node.dataset.turnId === turnId,
      );
      if (!target) return;
      cancelPendingScrollRaf();
      const containerRect = el.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const nextTop = Math.max(0, el.scrollTop + (targetRect.top - containerRect.top) - 14);
      commitScrollState(
        reduceChatScrollOnJumpToAnchor(scrollStateRef.current, nextTop, readScrollMetrics(el)),
      );
      setActiveTurnId(turnId);
      el.scrollTo({ top: nextTop, behavior: 'smooth' });
      setHighlightedTurnId(turnId);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedTurnId((prev) => (prev === turnId ? null : prev));
        highlightTimerRef.current = null;
      }, 950);
    },
    [cancelPendingScrollRaf, commitScrollState],
  );

  const handleMessagesScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !isVisibleRef.current || el.clientHeight <= 0) return;
    const next = reduceChatScrollOnScroll(scrollStateRef.current, readScrollMetrics(el), {
      isDraggingScrollbar: isDraggingScrollbarRef.current,
    });
    if (!next.stickToBottom) {
      cancelPendingScrollRaf();
    }
    commitScrollState(next);
    scheduleTurnTrack();
  }, [cancelPendingScrollRaf, commitScrollState, scheduleTurnTrack]);

  const handleMessagesWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      const el = scrollRef.current;
      if (!el || !isVisibleRef.current || el.clientHeight <= 0) return;
      // 向上滚轮瞬间立即释放自动跟随，绝不在流式输出期间抢滚动条
      if (e.deltaY < 0) {
        if (hasScrollableAncestorInDirection(e.target, el, 'up')) return;
        cancelPendingScrollRaf();
        commitScrollState(
          reduceChatScrollOnUserIntentUp(scrollStateRef.current, readScrollMetrics(el)),
        );
      } else if (e.deltaY > 0) {
        if (hasScrollableAncestorInDirection(e.target, el, 'down')) return;
        commitScrollState(
          reduceChatScrollOnUserIntentDown(scrollStateRef.current, readScrollMetrics(el)),
        );
      }
    },
    [cancelPendingScrollRaf, commitScrollState],
  );

  const handleMessagesTouchStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    touchStartYRef.current = e.touches[0]?.clientY ?? null;
  }, []);

  const handleMessagesTouchMove = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const el = scrollRef.current;
      const startY = touchStartYRef.current;
      const currentY = e.touches[0]?.clientY;
      if (!el || startY === null || currentY === undefined || !isVisibleRef.current) return;
      const dy = currentY - startY;
      // 手指向下划动即向上翻看历史内容
      if (dy > 6) {
        if (hasScrollableAncestorInDirection(e.target, el, 'up')) return;
        cancelPendingScrollRaf();
        commitScrollState(
          reduceChatScrollOnUserIntentUp(scrollStateRef.current, readScrollMetrics(el)),
        );
      } else if (dy < -6) {
        if (hasScrollableAncestorInDirection(e.target, el, 'down')) return;
        commitScrollState(
          reduceChatScrollOnUserIntentDown(scrollStateRef.current, readScrollMetrics(el)),
        );
      }
    },
    [cancelPendingScrollRaf, commitScrollState],
  );

  const handleMessagesTouchEnd = useCallback(() => {
    touchStartYRef.current = null;
  }, []);

  const handleMessagesPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const el = scrollRef.current;
      if (!el || e.pointerType !== 'mouse') return;
      const rect = el.getBoundingClientRect();
      // 鼠标点击在容器右侧原生滚动条轨道/滑块区域时，拖动期间暂停自动贴底抢条
      if (e.clientX - rect.left >= el.clientWidth) {
        isDraggingScrollbarRef.current = true;
        cancelPendingScrollRaf();
        const onPointerRelease = () => {
          isDraggingScrollbarRef.current = false;
          window.removeEventListener('pointerup', onPointerRelease);
          window.removeEventListener('pointercancel', onPointerRelease);
          const container = scrollRef.current;
          if (!container || !isVisibleRef.current || container.clientHeight <= 0) return;
          commitScrollState(
            reduceChatScrollOnScroll(scrollStateRef.current, readScrollMetrics(container), {
              isDraggingScrollbar: true,
            }),
          );
        };
        window.addEventListener('pointerup', onPointerRelease);
        window.addEventListener('pointercancel', onPointerRelease);
      }
    },
    [cancelPendingScrollRaf, commitScrollState],
  );

  const handleMessagesKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key !== 'ArrowUp' && e.key !== 'PageUp' && e.key !== 'Home') return;
      const el = scrollRef.current;
      if (!el || !isVisibleRef.current || el.clientHeight <= 0) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }
      cancelPendingScrollRaf();
      commitScrollState(
        reduceChatScrollOnUserIntentUp(scrollStateRef.current, readScrollMetrics(el)),
      );
    },
    [cancelPendingScrollRaf, commitScrollState],
  );

  useEffect(() => {
    cancelPendingScrollRaf();
    commitScrollState(reduceChatScrollOnResetToBottom(scrollStateRef.current));
    setMessagesError('');
    if (activeSessionId) {
      if (skipNextSessionLoadIdRef.current === activeSessionId) {
        skipNextSessionLoadIdRef.current = null;
        setMessages((prev) =>
          prev.every((m) => m.sessionId === activeSessionId) ? prev : [],
        );
        return;
      }
      // 切换会话时立刻清空旧会话列表，防止慢加载或失败时残留旧消息与旧待确认删除单
      setMessages((prev) =>
        prev.every((m) => m.sessionId === activeSessionId) ? prev : [],
      );
      void loadMessages(activeSessionId);
    } else {
      sessionLoadSeqRef.current += 1;
      setMessages([]);
    }
  }, [activeSessionId, loadMessages, cancelPendingScrollRaf, commitScrollState]);

  // 滚底合并至 rAF；侧栏 CSS hidden 收起或拖动滚动条时跳过布局计算，重显时自动校正
  const scheduleScrollToBottom = useCallback(() => {
    if (
      !isVisibleRef.current ||
      !scrollStateRef.current.stickToBottom ||
      isDraggingScrollbarRef.current
    ) {
      return;
    }
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (
        !isVisibleRef.current ||
        !scrollStateRef.current.stickToBottom ||
        isDraggingScrollbarRef.current
      ) {
        return;
      }
      scrollToBottomImmediate();
    });
  }, [scrollToBottomImmediate]);

  const prevIsVisibleRef = useRef(isVisible);

  // 消息变更或完成切换后在绘制前同步贴底（用户上翻时绝不打断；侧栏从 hidden 切回时恢复贴底或原阅读位置）
  useLayoutEffect(() => {
    const becameVisible = isVisible && !prevIsVisibleRef.current;
    prevIsVisibleRef.current = isVisible;
    const el = scrollRef.current;
    if (!isVisible || !el || el.clientHeight <= 0) return;

    if (scrollStateRef.current.stickToBottom && !isDraggingScrollbarRef.current) {
      scrollToBottomImmediate();
      if (becameVisible) {
        scheduleScrollToBottom();
      }
      return;
    }

    if (becameVisible && el.scrollTop === 0 && scrollStateRef.current.lastScrollTop > 0) {
      el.scrollTop = scrollStateRef.current.lastScrollTop;
    }
    commitScrollState(
      reduceChatScrollOnContentResize(scrollStateRef.current, readScrollMetrics(el)),
    );
  }, [
    messages,
    streamingMsg,
    activeInterruptedDraft,
    streaming,
    isVisible,
    scrollToBottomImmediate,
    scheduleScrollToBottom,
    commitScrollState,
  ]);

  // 监听消息内容与容器尺寸变化（含工具卡片展开、完成出现底部操作栏、输入框换行缩放、拖拽侧栏宽度）
  useEffect(() => {
    const container = scrollRef.current;
    const content = scrollContentRef.current;
    if (!container || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!isVisibleRef.current || container.clientHeight <= 0) return;
      if (scrollStateRef.current.stickToBottom && !isDraggingScrollbarRef.current) {
        scrollToBottomImmediate();
      } else {
        commitScrollState(
          reduceChatScrollOnContentResize(scrollStateRef.current, readScrollMetrics(container)),
        );
      }
    });
    observer.observe(container);
    observer.observe(content);
    return () => observer.disconnect();
  }, [scrollToBottomImmediate, commitScrollState]);

  const applySessionSettings = useCallback(
    (s: ChatSessionDTO) => {
      setSelectedModelId(resolveEffectiveModelId(s.modelConfigId, models));
      const normalizedSkills = normalizeSessionSkillSelection(s.skillId, s.styleSkillId, skills);
      setSelectedSkillId(normalizedSkills.writingSkillId);
      setSelectedStyleSkillId(normalizedSkills.styleSkillId);
      setTemperature(s.temperature);
      setTemperatureEnabled(s.temperatureEnabled ?? true);
      setContextTurns(s.contextTurns);
    },
    [models, skills, resolveEffectiveModelId],
  );

  // 切换正文写作要求或写作风格时即时同步当前激活会话，确保切会话或刷新后保留选择
  const persistActiveSessionSkillPatch = useCallback(
    (nextWritingId: string, nextStyleId: string) => {
      const sid = activeSessionIdRef.current;
      if (!sid) return;
      const patch = {
        skillId: nextWritingId || null,
        styleSkillId: nextStyleId || null,
      };
      setSessions((prev) => prev.map((s) => (s.id === sid ? { ...s, ...patch } : s)));
      void apiFetch(`/api/chat/sessions/${sid}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }).catch(() => {});
    },
    [],
  );

  const handleSelectWritingSkill = useCallback(
    (nextSkillId: string) => {
      setSelectedSkillId(nextSkillId);
      persistActiveSessionSkillPatch(nextSkillId, selectedStyleSkillId);
    },
    [persistActiveSessionSkillPatch, selectedStyleSkillId],
  );

  const handleSelectStyleSkill = useCallback(
    (nextStyleSkillId: string) => {
      setSelectedStyleSkillId(nextStyleSkillId);
      persistActiveSessionSkillPatch(selectedSkillId, nextStyleSkillId);
    },
    [persistActiveSessionSkillPatch, selectedSkillId],
  );

  /** 显式切换作品/模式/历史会话/新建对话时重置待发送附件草稿并中止旧在途上传（不用于首发自动建会话） */
  const resetComposerDraft = useCallback(() => {
    draftEpochRef.current += 1;
    for (const ac of activeUploadAbortsRef.current) {
      ac.abort();
    }
    activeUploadAbortsRef.current.clear();
    activeUploadPromisesRef.current.clear();
    inFlightUploadsRef.current = { total: 0, images: 0 };
    dragCounterRef.current = 0;
    setIsDraggingFile(false);
    setUploadingAttachment(false);
    setWaitingUploadsForSend(false);
    setAttachments([]);
    setPreviewImage(null);
  }, []);

  /** 仅断开前端当前 SSE 订阅并清理本地流式气泡，绝不停止服务端后台运行中的小豹任务 */
  const detachCurrentStream = useCallback(() => {
    streamSeqRef.current += 1;
    activeStreamIdRef.current = null;
    activeRunIdRef.current = null;
    sendPhaseRef.current = 'idle';
    stopRequestedSeqRef.current = null;
    submittingSessionIdRef.current = null;
    submittingClientReqIdRef.current = null;
    userStoppedRef.current = false;
    if (stopFallbackTimerRef.current) {
      clearTimeout(stopFallbackTimerRef.current);
      stopFallbackTimerRef.current = null;
    }
    if (stopSubmittingTimerRef.current) {
      clearTimeout(stopSubmittingTimerRef.current);
      stopSubmittingTimerRef.current = null;
    }
    if (streamRafRef.current !== null) {
      cancelAnimationFrame(streamRafRef.current);
      streamRafRef.current = null;
    }
    streamBufferRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    setStreamingMsg(null);
    setStreaming(false);
    setStopping(false);
  }, []);

  // 切换模式：彻底隔离「自由对话」与「小豹长篇」各自的会话和历史，后台创作期间也允许切换只读浏览
  const handleSwitchMode = useCallback(
    (nextMode: ChatMode) => {
      if (nextMode === mode) return;
      if (streamingRef.current) {
        detachCurrentStream();
      }
      resetComposerDraft();
      activeSessionByModeRef.current[mode] = activeSessionIdRef.current;
      setHistoryOpen(false);
      setErrorBanner('');
      setInfoBanner('');
      setMode(nextMode);

      const modeList = sessionsRef.current.filter((s) => s.mode === nextMode);
      const rememberedId = activeSessionByModeRef.current[nextMode];
      const targetSession =
        (rememberedId ? modeList.find((s) => s.id === rememberedId) : undefined) ??
        modeList[0] ??
        null;

      sessionLoadSeqRef.current += 1;
      if (targetSession) {
        const activeRun = workActiveRunRef.current;
        const shouldAttach = Boolean(activeRun && activeRun.sessionId === targetSession.id);
        if (shouldAttach) {
          skipNextSessionLoadIdRef.current = targetSession.id;
        }
        activeSessionByModeRef.current[nextMode] = targetSession.id;
        activeSessionIdRef.current = targetSession.id;
        setActiveSessionId(targetSession.id);
        applySessionSettings(targetSession);
        if (shouldAttach && activeRun) {
          void attachToRunRef.current(activeRun);
        }
      } else {
        activeSessionByModeRef.current[nextMode] = null;
        activeSessionIdRef.current = null;
        setActiveSessionId(null);
        setMessages([]);
      }
    },
    [mode, applySessionSettings, detachCurrentStream, resetComposerDraft],
  );

  async function ensureActiveSession(
    overrideMode?: ChatMode,
    guard?: { workId: string; streamSeq: number; signal: AbortSignal },
  ): Promise<string | null> {
    const targetMode = overrideMode ?? mode;
    const currentId = activeSessionIdRef.current;
    const currentSess = currentId
      ? sessionsRef.current.find((s) => s.id === currentId && s.mode === targetMode)
      : undefined;
    if (currentSess) return currentSess.id;

    // 若指定模式与当前激活会话不一致，优先复用该模式下记忆/最新的独立会话
    const targetModeSessions = sessionsRef.current.filter((s) => s.mode === targetMode);
    const rememberedId = activeSessionByModeRef.current[targetMode];
    const existingTarget =
      (rememberedId ? targetModeSessions.find((s) => s.id === rememberedId) : undefined) ??
      targetModeSessions[0];
    if (existingTarget && overrideMode && overrideMode !== mode) {
      activeSessionByModeRef.current[targetMode] = existingTarget.id;
      activeSessionIdRef.current = existingTarget.id;
      setMode(targetMode);
      setActiveSessionId(existingTarget.id);
      return existingTarget.id;
    }

    const createWorkId = guard?.workId ?? workIdRef.current;
    const createEpoch = draftEpochRef.current;
    const res = await apiFetch<{ session: ChatSessionDTO }>(
      `/api/chat/works/${createWorkId}/sessions`,
      {
        method: 'POST',
        body: JSON.stringify({
          mode: targetMode,
          modelConfigId: selectedModelId || null,
          skillId: selectedSkillId || null,
          styleSkillId: selectedStyleSkillId || null,
          temperature,
          temperatureEnabled,
          contextTurns,
        }),
        signal: guard?.signal,
      },
    );
    const created = res.session;
    if (!mountedRef.current || workIdRef.current !== createWorkId) {
      return null;
    }
    setSessions((prev) => (prev.some((s) => s.id === created.id) ? prev : [created, ...prev]));
    // 迟到建会话响应核对发起世代号、流序号与取消信号，绝不强行切回已离开的会话
    if (
      guard?.signal.aborted ||
      (guard && streamSeqRef.current !== guard.streamSeq) ||
      draftEpochRef.current !== createEpoch ||
      modeRef.current !== targetMode
    ) {
      return null;
    }
    skipNextSessionLoadIdRef.current = created.id;
    activeSessionByModeRef.current[targetMode] = created.id;
    activeSessionIdRef.current = created.id;
    setActiveSessionId(created.id);
    return created.id;
  }

  async function handleNewChat() {
    if (streaming) return;
    resetComposerDraft();
    const createWorkId = workIdRef.current;
    // 右侧小豹面板永久锁定 novel_assistant，绝不落入旧 free 模式
    const createMode: ChatMode = 'novel_assistant';
    const createEpoch = draftEpochRef.current;
    setErrorBanner('');
    try {
      const res = await apiFetch<{ session: ChatSessionDTO }>(`/api/chat/works/${createWorkId}/sessions`, {
        method: 'POST',
        body: JSON.stringify({
          mode: createMode,
          modelConfigId: selectedModelId || null,
          skillId: selectedSkillId || null,
          styleSkillId: selectedStyleSkillId || null,
          temperature,
          temperatureEnabled,
          contextTurns,
        }),
      });
      if (!mountedRef.current || workIdRef.current !== createWorkId) {
        return;
      }
      setSessions((prev) => (prev.some((s) => s.id === res.session.id) ? prev : [res.session, ...prev]));
      // 若请求挂起期间作者已切换到其他历史会话或模式，迟到的新建响应绝不覆盖当前选择与草稿
      if (modeRef.current !== createMode || draftEpochRef.current !== createEpoch) {
        return;
      }
      skipNextSessionLoadIdRef.current = res.session.id;
      activeSessionByModeRef.current[createMode] = res.session.id;
      activeSessionIdRef.current = res.session.id;
      setActiveSessionId(res.session.id);
      setMessages([]);
      setHistoryOpen(false);
    } catch (err) {
      if (
        mountedRef.current &&
        workIdRef.current === createWorkId &&
        modeRef.current === createMode &&
        draftEpochRef.current === createEpoch
      ) {
        setErrorBanner(err instanceof Error ? err.message : '新建对话失败');
      }
    }
  }

  function insertMentionChip(type: MentionType, id: string | undefined, label: string) {
    if (!inputEditor) return;
    const { from } = inputEditor.state.selection;
    if (from > 1) {
      const charBefore = inputEditor.state.doc.textBetween(from - 1, from);
      if (charBefore === '@') {
        inputEditor.chain().focus().deleteRange({ from: from - 1, to: from }).run();
      }
    }
    inputEditor
      .chain()
      .focus()
      .insertContent([
        {
          type: 'mention',
          attrs: { id: `${type}:${id || ''}`, label },
        },
        { type: 'text', text: ' ' },
      ])
      .run();
    setMentionOpen(false);
    setMentionSubType(null);
    setMentionSearch('');
  }

  const openPreviewImage = useCallback((att: AttachmentRef) => {
    previewTriggerElRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPreviewImage(att);
  }, []);

  const closePreviewImage = useCallback(() => {
    setPreviewImage(null);
    const trigger = previewTriggerElRef.current;
    previewTriggerElRef.current = null;
    if (trigger && trigger.isConnected) {
      setTimeout(() => trigger.focus(), 0);
    }
  }, []);

  const uploadAttachmentFiles = useCallback(async (rawFiles: File[]): Promise<{ ok: boolean }> => {
    if (rawFiles.length === 0) return { ok: true };
    const uploadWorkId = workIdRef.current;
    const uploadEpoch = draftEpochRef.current;
    const currentList = attachmentsRef.current;
    const inFlight = inFlightUploadsRef.current;
    const remainingTotal = Math.max(0, 10 - currentList.length - inFlight.total);
    if (remainingTotal === 0) {
      setErrorBanner('单条对话最多附加 10 份附件（含截图与参考文档），请先移除部分后再上传');
      return { ok: false };
    }

    let remainingImages = Math.max(
      0,
      MAX_IMAGE_ATTACHMENTS_PER_MSG -
        currentList.filter((a) => a.kind === 'image').length -
        inFlight.images,
    );
    const targets: Array<{ file: File; isImage: boolean }> = [];
    const errors: string[] = [];
    let skippedByTotal = false;
    let skippedByImageCap = false;

    for (const file of rawFiles) {
      if (targets.length >= remainingTotal) {
        skippedByTotal = true;
        break;
      }
      const isImg = isImageFileCandidate(file);
      if (isImg) {
        if (remainingImages <= 0) {
          skippedByImageCap = true;
          continue;
        }
        remainingImages -= 1;
      }
      targets.push({ file, isImage: isImg });
    }

    if (targets.length === 0) {
      if (skippedByImageCap) {
        setErrorBanner(
          `单条消息最多发送 ${MAX_IMAGE_ATTACHMENTS_PER_MSG} 张图片或截图，请先移除部分图片后再上传`,
        );
      }
      return { ok: false };
    }

    // 同步预占名额，防止并发连续拖放/粘贴突破 6 图 / 10 附件上限
    const reservedTotal = targets.length;
    const reservedImages = targets.filter((t) => t.isImage).length;
    inFlightUploadsRef.current.total += reservedTotal;
    inFlightUploadsRef.current.images += reservedImages;

    const batchAbort = new AbortController();
    activeUploadAbortsRef.current.add(batchAbort);
    setErrorBanner('');
    setUploadingAttachment(true);

    let taskPromise!: Promise<{ ok: boolean }>;
    taskPromise = (async (): Promise<{ ok: boolean }> => {
      let remainingReservedTotal = reservedTotal;
      let remainingReservedImages = reservedImages;
      let hadFailure = false;
      const releaseOne = (isImg: boolean) => {
        if (draftEpochRef.current !== uploadEpoch) return;
        if (remainingReservedTotal > 0) {
          remainingReservedTotal -= 1;
          inFlightUploadsRef.current.total = Math.max(0, inFlightUploadsRef.current.total - 1);
        }
        if (isImg && remainingReservedImages > 0) {
          remainingReservedImages -= 1;
          inFlightUploadsRef.current.images = Math.max(0, inFlightUploadsRef.current.images - 1);
        }
      };

      try {
        for (const { file, isImage } of targets) {
          if (draftEpochRef.current !== uploadEpoch || workIdRef.current !== uploadWorkId) {
            return { ok: false };
          }
          try {
            const prepared = isImage ? await compressImageIfNeeded(file) : file;
            if (draftEpochRef.current !== uploadEpoch || workIdRef.current !== uploadWorkId) {
              return { ok: false };
            }
            const fd = new FormData();
            fd.append('file', prepared, prepared.name || buildPastedScreenshotName(prepared));
            const res = await apiFetch<{ attachment: AttachmentRef }>(
              `/api/chat/works/${uploadWorkId}/attachments`,
              { method: 'POST', body: fd, signal: batchAbort.signal },
            );
            if (draftEpochRef.current !== uploadEpoch || workIdRef.current !== uploadWorkId) {
              return { ok: false };
            }
            // 先写入 attachments 状态并同步更新 ref，再释放本项在途占位，避免短暂空窗
            attachmentsRef.current = [...attachmentsRef.current, res.attachment];
            setAttachments((prev) =>
              prev.some((a) => a.id === res.attachment.id) ? prev : [...prev, res.attachment],
            );
            releaseOne(isImage);
          } catch (err) {
            releaseOne(isImage);
            if (isAbortError(err) || draftEpochRef.current !== uploadEpoch) {
              return { ok: false };
            }
            hadFailure = true;
            const msg = err instanceof Error ? err.message : '附件上传失败';
            errors.push(targets.length > 1 ? `《${file.name}》：${msg}` : msg);
          }
        }
        if (draftEpochRef.current !== uploadEpoch || workIdRef.current !== uploadWorkId) {
          return { ok: false };
        }
        if (skippedByImageCap) {
          errors.push(`单条消息最多发送 ${MAX_IMAGE_ATTACHMENTS_PER_MSG} 张截图，超出部分已略过`);
        }
        if (skippedByTotal) {
          errors.push('单条对话最多附加 10 份附件，超出部分已自动略过');
        }
        if (errors.length > 0) {
          setErrorBanner(errors.join('；'));
        }
        return { ok: !hadFailure };
      } finally {
        activeUploadAbortsRef.current.delete(batchAbort);
        if (draftEpochRef.current === uploadEpoch) {
          if (remainingReservedTotal > 0) {
            inFlightUploadsRef.current.total = Math.max(
              0,
              inFlightUploadsRef.current.total - remainingReservedTotal,
            );
          }
          if (remainingReservedImages > 0) {
            inFlightUploadsRef.current.images = Math.max(
              0,
              inFlightUploadsRef.current.images - remainingReservedImages,
            );
          }
        }
        activeUploadPromisesRef.current.delete(taskPromise);
        if (mountedRef.current && draftEpochRef.current === uploadEpoch) {
          setUploadingAttachment(activeUploadPromisesRef.current.size > 0);
        }
      }
    })();

    activeUploadPromisesRef.current.add(taskPromise);
    return await taskPromise;
  }, []);

  uploadFilesRef.current = uploadAttachmentFiles;

  useEffect(() => {
    if (!previewImage) return;
    previewCloseBtnRef.current?.focus();
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        closePreviewImage();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewImage, closePreviewImage]);

  useEffect(() => {
    resetComposerDraft();
  }, [work.id, resetComposerDraft]);

  async function handleUploadAttachment(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;
    await uploadAttachmentFiles(files);
  }

  const refreshWorkSessions = useCallback(async (targetWorkId: string) => {
    sessionsRefreshAbortRef.current?.abort();
    const sessCtrl = new AbortController();
    sessionsRefreshAbortRef.current = sessCtrl;
    const sessRes = await apiFetch<{
      sessions: ChatSessionDTO[];
      activeRun?: ChatActiveRunSummaryDTO | null;
      lastRun?: {
        runId: string;
        sessionId: string;
        status: string;
        changedScopes: AgentWorkChangeScope[];
        changedChapterIds: string[];
        changedEntityIds: string[];
      } | null;
      pendingDeleteCount?: number;
    }>(`/api/chat/works/${targetWorkId}/sessions`, { signal: sessCtrl.signal }).catch(() => null);
    if (sessRes && !sessCtrl.signal.aborted && mountedRef.current && workIdRef.current === targetWorkId) {
      setSessions(sessRes.sessions.filter((s) => s.mode === 'novel_assistant'));
      setWorkActiveRun(sessRes.activeRun ?? null);
      return sessRes;
    }
    return null;
  }, []);

  /** 附着到当前作品正在服务端后台运行的小豹任务（支持切回自动接流、刷新重连与同书多会话切回） */
  const attachToRun = useCallback(
    async (run: ChatActiveRunSummaryDTO) => {
      if (!mountedRef.current || workIdRef.current !== run.workId) return;
      // 严禁在右侧小豹面板接管或附着旧版 free 模式在途任务
      if (run.mode !== 'novel_assistant') return;
      detachCurrentStream();

      const boundWorkId = run.workId;
      const boundSessionId = run.sessionId;
      const myStreamSeq = ++streamSeqRef.current;
      const streamId = `attach-${myStreamSeq}-${Date.now()}`;
      activeStreamIdRef.current = streamId;
      activeRunIdRef.current = run.runId;
      sendPhaseRef.current = 'streaming';
      stopRequestedSeqRef.current = null;
      submittingSessionIdRef.current = boundSessionId;
      userStoppedRef.current = false;

      setErrorBanner('');
      setStopping(false);
      setStreaming(true);
      setWorkActiveRun(run);
      resetScrollToBottom();

      let accText = '';
      let accReasoning = '';
      let currentMeta = {
        assistantMessageId: run.assistantMessageId || `attach-a-${Date.now()}`,
        modelDisplayName: run.modelDisplayName || '小豹',
        contextPreview: [] as string[],
      };

      const cancelPendingStreamRaf = () => {
        if (streamRafRef.current !== null) {
          cancelAnimationFrame(streamRafRef.current);
          streamRafRef.current = null;
        }
      };

      const flushStreamFrame = () => {
        cancelPendingStreamRaf();
        if (!mountedRef.current || activeStreamIdRef.current !== streamId) return;
        const buf = streamBufferRef.current;
        if (buf) setStreamingMsg({ ...buf });
      };

      const scheduleStreamFrame = () => {
        if (streamRafRef.current !== null) return;
        streamRafRef.current = requestAnimationFrame(() => {
          streamRafRef.current = null;
          if (!mountedRef.current || activeStreamIdRef.current !== streamId) return;
          const buf = streamBufferRef.current;
          if (buf) setStreamingMsg({ ...buf });
        });
      };

      const controller = new AbortController();
      abortRef.current = controller;
      const pendingDeleteQueue: AgentActionItemDTO[] = [];
      const seenPendingDeleteIds = new Set<string>();
      let streamHadAgentActions = false;
      let receivedTerminalDone = false;

      streamBufferRef.current = {
        id: currentMeta.assistantMessageId,
        modelDisplayName: currentMeta.modelDisplayName,
        reasoningText: '',
        contentText: '',
        contextPreview: [],
        agentActions: [],
        runningTool: null,
        retryNotice: null,
      };
      flushStreamFrame();

      try {
        await loadMessages(boundSessionId);
        if (!mountedRef.current || controller.signal.aborted || streamSeqRef.current !== myStreamSeq) {
          return;
        }

        const summary = await streamXiaobaoRun(
          run.runId,
          (ev: StreamChatEvent) => {
            if (!mountedRef.current || activeStreamIdRef.current !== streamId) return;
            if (ev.type === 'snapshot') {
              if (ev.runId) activeRunIdRef.current = ev.runId;
              accReasoning = ev.reasoningText ?? '';
              accText = ev.contentText ?? '';
              currentMeta = {
                assistantMessageId: ev.assistantMessageId || currentMeta.assistantMessageId,
                modelDisplayName: ev.modelDisplayName || currentMeta.modelDisplayName,
                contextPreview: ev.contextPreview ?? currentMeta.contextPreview,
              };
              const snapActions = Array.isArray(ev.agentActions) ? ev.agentActions : [];
              if (snapActions.length > 0) {
                streamHadAgentActions = true;
              }
              for (const act of snapActions) {
                if (
                  act.kind === 'delete_request' &&
                  act.status === 'pending_confirm' &&
                  !seenPendingDeleteIds.has(act.id)
                ) {
                  seenPendingDeleteIds.add(act.id);
                  pendingDeleteQueue.push(act);
                }
              }
              if (streamBufferRef.current) {
                streamBufferRef.current = {
                  id: currentMeta.assistantMessageId,
                  modelDisplayName: currentMeta.modelDisplayName,
                  reasoningText: accReasoning,
                  contentText: accText,
                  contextPreview: currentMeta.contextPreview,
                  agentActions: snapActions,
                  runningTool: ev.runningTool ?? null,
                  retryNotice: ev.retryNotice ?? null,
                };
                flushStreamFrame();
              }
              if (ev.toolFallbackMessage) {
                setInfoBanner(ev.toolFallbackMessage);
              }
              if (ev.changedScopes && ev.changedScopes.length > 0) {
                void onWorkMutatedRef.current?.({
                  scopes: ev.changedScopes,
                  chapterIds: ev.changedChapterIds,
                  entityIds: ev.changedEntityIds,
                });
              }
            } else if (ev.type === 'meta') {
              if (ev.runId) activeRunIdRef.current = ev.runId;
              currentMeta = {
                assistantMessageId: ev.assistantMessageId || currentMeta.assistantMessageId,
                modelDisplayName: ev.modelDisplayName || currentMeta.modelDisplayName,
                contextPreview: ev.contextPreview || currentMeta.contextPreview,
              };
              if (streamBufferRef.current) {
                streamBufferRef.current.id = currentMeta.assistantMessageId;
                streamBufferRef.current.modelDisplayName = currentMeta.modelDisplayName;
                streamBufferRef.current.contextPreview = currentMeta.contextPreview;
                flushStreamFrame();
              }
            } else if (ev.type === 'retry') {
              if (ev.resetReasoning) {
                accReasoning = '';
              }
              if (streamBufferRef.current) {
                if (ev.resetReasoning) {
                  streamBufferRef.current.reasoningText = '';
                }
                streamBufferRef.current.retryNotice =
                  ev.message || `网络波动，正在第 ${ev.attempt ?? 1}/${ev.maxRetries ?? 5} 次重连…`;
                flushStreamFrame();
              }
            } else if (ev.type === 'reasoning' && ev.delta) {
              accReasoning += ev.delta;
              if (streamBufferRef.current) {
                streamBufferRef.current.reasoningText = accReasoning;
                streamBufferRef.current.retryNotice = null;
                scheduleStreamFrame();
              }
            } else if (ev.type === 'text' && ev.delta) {
              accText += ev.delta;
              if (streamBufferRef.current) {
                streamBufferRef.current.contentText = accText;
                streamBufferRef.current.retryNotice = null;
                scheduleStreamFrame();
              }
            } else if (ev.type === 'tool_start' && ev.toolCallId && ev.toolName) {
              if (streamBufferRef.current) {
                streamBufferRef.current.runningTool = {
                  toolCallId: ev.toolCallId,
                  toolName: ev.toolName,
                  label: ev.label || '正在操作工作台…',
                };
                streamBufferRef.current.retryNotice = null;
                flushStreamFrame();
              }
            } else if (ev.type === 'tool_end' && ev.action && typeof ev.action === 'object') {
              streamHadAgentActions = true;
              const finishedAction = ev.action as AgentActionItemDTO;
              if (streamBufferRef.current) {
                if (streamBufferRef.current.runningTool?.toolCallId === finishedAction.toolCallId) {
                  streamBufferRef.current.runningTool = null;
                }
                const existingIdx = streamBufferRef.current.agentActions.findIndex(
                  (a) => a.toolCallId === finishedAction.toolCallId,
                );
                streamBufferRef.current.agentActions =
                  existingIdx >= 0
                    ? streamBufferRef.current.agentActions.map((a, idx) =>
                        idx === existingIdx ? finishedAction : a,
                      )
                    : [...streamBufferRef.current.agentActions, finishedAction];
                flushStreamFrame();
              }
              if (
                finishedAction.kind === 'delete_request' &&
                finishedAction.status === 'pending_confirm' &&
                !seenPendingDeleteIds.has(finishedAction.id)
              ) {
                seenPendingDeleteIds.add(finishedAction.id);
                pendingDeleteQueue.push(finishedAction);
              }
            } else if (ev.type === 'work_changed' && ev.scopes && ev.scopes.length > 0) {
              void onWorkMutatedRef.current?.({
                scopes: ev.scopes,
                chapterIds: ev.chapterIds,
                entityIds: ev.entityIds,
              });
            } else if (ev.type === 'tool_fallback' && ev.message) {
              setInfoBanner(ev.message);
            } else if (ev.type === 'error' && ev.message) {
              if (streamBufferRef.current) {
                streamBufferRef.current.retryNotice = null;
                streamBufferRef.current.runningTool = null;
                flushStreamFrame();
              }
              setErrorBanner(ev.message);
            } else if (ev.type === 'done') {
              receivedTerminalDone = true;
              if (streamBufferRef.current) {
                streamBufferRef.current.runningTool = null;
              }
              flushStreamFrame();
            }
          },
          controller.signal,
        );

        if (mountedRef.current && summary.hadError && !summary.aborted) {
          setErrorBanner(summary.errorMessage || '小豹响应中断，请检查网络或稍后重试');
        }
      } catch (err) {
        if (mountedRef.current && !controller.signal.aborted) {
          setErrorBanner(err instanceof Error ? err.message : '重连小豹后台进度失败');
        }
      } finally {
        const isCurrentStream =
          mountedRef.current &&
          workIdRef.current === boundWorkId &&
          streamSeqRef.current === myStreamSeq;
        if (!isCurrentStream) {
          if (abortRef.current === controller) {
            abortRef.current = null;
          }
          return;
        }
        const wasExplicitStop = userStoppedRef.current || stopRequestedSeqRef.current === myStreamSeq;
        if (stopFallbackTimerRef.current) {
          clearTimeout(stopFallbackTimerRef.current);
          stopFallbackTimerRef.current = null;
        }
        if (stopSubmittingTimerRef.current) {
          clearTimeout(stopSubmittingTimerRef.current);
          stopSubmittingTimerRef.current = null;
        }
        cancelPendingStreamRaf();
        if (activeStreamIdRef.current === streamId) {
          activeStreamIdRef.current = null;
        }
        if (activeRunIdRef.current === run.runId) {
          activeRunIdRef.current = null;
        }
        sendPhaseRef.current = 'idle';
        stopRequestedSeqRef.current = null;
        submittingSessionIdRef.current = null;
        submittingClientReqIdRef.current = null;
        streamBufferRef.current = null;
        if (abortRef.current === controller) {
          abortRef.current = null;
        }

        userStoppedRef.current = false;
        setStopping(false);
        if (receivedTerminalDone) {
          setWorkActiveRun((prev) => (prev?.runId === run.runId ? null : prev));
        }
        setStreamingMsg((prev) =>
          prev ? { ...prev, runningTool: null, retryNotice: null } : null,
        );

        let streamingCleared = false;
        const recordInterruptedDraftIfNeeded = (loadedMsgs: ChatMessageDTO[] | null) => {
          if (!accText.trim()) return;
          const persisted = Boolean(
            loadedMsgs?.some(
              (m) => m.role === 'assistant' && m.id === currentMeta.assistantMessageId,
            ),
          );
          if (!persisted && (wasExplicitStop || receivedTerminalDone)) {
            setInterruptedDraftsBySession((prev) => ({
              ...prev,
              [boundSessionId]: {
                streamId,
                text: accText,
                reason: wasExplicitStop
                  ? '你已停止生成，以下为中断前已生成的片段（原历史记录完好未变，可随时复制留存）：'
                  : '本次回复因异常中断未写入历史，以下为已收到的片段（可先复制留存）：',
              },
            }));
          }
        };

        try {
          if ((wasExplicitStop || streamHadAgentActions) && (accText.trim() || streamHadAgentActions)) {
            await new Promise((r) => setTimeout(r, 150));
          }
          if (
            !mountedRef.current ||
            workIdRef.current !== boundWorkId ||
            streamSeqRef.current !== myStreamSeq
          ) {
            return;
          }
          const loaded = await loadMessages(boundSessionId, {
            onCommit: (loadedMsgs) => {
              streamingCleared = true;
              setStreamingMsg(null);
              recordInterruptedDraftIfNeeded(loadedMsgs);
            },
          });
          if (
            !mountedRef.current ||
            workIdRef.current !== boundWorkId ||
            streamSeqRef.current !== myStreamSeq
          ) {
            return;
          }
          if (!streamingCleared) {
            streamingCleared = true;
            setStreamingMsg(null);
            recordInterruptedDraftIfNeeded(loaded);
          }
          // 统一在权威历史消息回查后，按服务端最新持久化状态去重弹出待确认删除框，避免另一端已处理仍重弹
          const latestPendingById = new Map<string, AgentActionItemDTO>();
          for (const msg of loaded ?? []) {
            for (const act of msg.agentActions ?? []) {
              if (act.kind === 'delete_request' && act.status === 'pending_confirm') {
                latestPendingById.set(act.id, act);
              }
            }
          }
          const promptedIds = new Set<string>();
          for (const pendingDel of pendingDeleteQueue.splice(0)) {
            const freshPending = latestPendingById.get(pendingDel.id);
            if (!freshPending || promptedIds.has(freshPending.id)) continue;
            promptedIds.add(freshPending.id);
            onRequestDeleteConfirmRef.current?.(
              freshPending,
              async () => {
                await handleDecideDeleteActionRef.current(freshPending, 'confirm');
              },
              async () => {
                await handleDecideDeleteActionRef.current(freshPending, 'cancel');
              },
            );
          }
          const refreshed = await refreshWorkSessions(boundWorkId);
          if (
            wasExplicitStop &&
            !receivedTerminalDone &&
            refreshed?.activeRun?.runId === run.runId &&
            mountedRef.current &&
            workIdRef.current === boundWorkId
          ) {
            setInfoBanner('已发送停止请求，正在等待服务端完成收尾…');
          }
        } finally {
          if (
            mountedRef.current &&
            workIdRef.current === boundWorkId &&
            streamSeqRef.current === myStreamSeq
          ) {
            if (!streamingCleared) {
              setStreamingMsg(null);
            }
            setStreaming(false);
          }
        }
      }
    },
    [detachCurrentStream, loadMessages, refreshWorkSessions, resetScrollToBottom],
  );
  attachToRunRef.current = attachToRun;

  /** 一键切回本作品正在后台创作的对话并接回实时流 */
  const jumpToActiveRunSession = useCallback(
    (targetRun?: ChatActiveRunSummaryDTO | null) => {
      const run = targetRun ?? workActiveRunRef.current;
      if (!run) return;
      if (run.mode !== 'novel_assistant') {
        setInfoBanner('当前作品有一条旧版自由对话正在收尾，完成后即可正常发起小豹创作。');
        return;
      }
      const targetSession = sessionsRef.current.find((s) => s.id === run.sessionId);
      setHistoryOpen(false);
      setErrorBanner('');
      if (modeRef.current !== 'novel_assistant') {
        setMode('novel_assistant');
      }
      skipNextSessionLoadIdRef.current = run.sessionId;
      activeSessionByModeRef.current.novel_assistant = run.sessionId;
      activeSessionIdRef.current = run.sessionId;
      setActiveSessionId(run.sessionId);
      if (targetSession) {
        applySessionSettings(targetSession);
      }
      void attachToRun(run);
    },
    [applySessionSettings, attachToRun],
  );

  const executeStream = useCallback(
    async (params: {
      prompt: string;
      mentions: MentionRef[];
      attachmentRefs: AttachmentRef[];
      selectedText?: string;
      quickAction?: QuickAiAction;
      regenerateFromMessageId?: string;
      overrideChapterId?: string | null;
      overrideMode?: ChatMode;
      onAccepted?: () => void;
    }) => {
      if (streaming || preSyncingRef.current) return;
      if (workActiveRunRef.current) {
        if (workActiveRunRef.current.mode === 'novel_assistant') {
          setInfoBanner('当前作品小豹正在后台创作中，已为你切回实时进度');
          jumpToActiveRunSession(workActiveRunRef.current);
        } else {
          setInfoBanner('当前作品有一条旧版自由对话正在收尾，完成后即可正常发起小豹创作。');
        }
        return;
      }
      if (models.length === 0) {
        setErrorBanner('当前还没有可用的写作模型，请联系管理员在后台添加后再使用小豹。');
        return;
      }

      // 右侧小豹面板永久锁定 novel_assistant 模式
      const effectiveMode: ChatMode = 'novel_assistant';
      setErrorBanner('');
      setStopping(false);
      userStoppedRef.current = false;
      setStreaming(true);
      // 发起新一轮对话瞬间默认贴底跟随；若随后等待或流式期间用户主动上翻看历史，则绝不再拉回
      resetScrollToBottom();

      const myStreamSeq = ++streamSeqRef.current;
      const streamId = `stream-${myStreamSeq}-${Date.now()}`;
      const boundWorkId = work.id;
      activeStreamIdRef.current = streamId;
      activeRunIdRef.current = null;
      sendPhaseRef.current = 'preparing';
      stopRequestedSeqRef.current = null;
      submittingSessionIdRef.current = null;
      let sessionId: string | null = null;
      let accepted = false;
      let accText = '';
      let accReasoning = '';
      let receivedTerminalDone = false;
      let workBusyHit = false;
      let currentMeta = {
        assistantMessageId: `temp-a-${Date.now()}`,
        modelDisplayName: activeModel?.displayName || '小豹',
        contextPreview: [] as string[],
      };

      const cancelPendingStreamRaf = () => {
        if (streamRafRef.current !== null) {
          cancelAnimationFrame(streamRafRef.current);
          streamRafRef.current = null;
        }
      };

      const flushStreamFrame = () => {
        cancelPendingStreamRaf();
        if (!mountedRef.current || activeStreamIdRef.current !== streamId) return;
        const buf = streamBufferRef.current;
        if (buf) setStreamingMsg({ ...buf });
      };

      const scheduleStreamFrame = () => {
        if (streamRafRef.current !== null) return;
        streamRafRef.current = requestAnimationFrame(() => {
          streamRafRef.current = null;
          if (!mountedRef.current || activeStreamIdRef.current !== streamId) return;
          const buf = streamBufferRef.current;
          if (buf) setStreamingMsg({ ...buf });
        });
      };

      const controller = new AbortController();
      abortRef.current = controller;
      const pendingDeleteQueue: AgentActionItemDTO[] = [];
      let streamHadAgentActions = false;

      try {
        // 统一将建会话纳入 try/catch/finally，任何失败都会正常复位发送态并保留作者输入
        if (params.overrideMode && params.overrideMode !== mode) {
          handleSwitchMode(params.overrideMode);
        }
        const ensuredId = await ensureActiveSession(effectiveMode, {
          workId: boundWorkId,
          streamSeq: myStreamSeq,
          signal: controller.signal,
        });
        if (
          !ensuredId ||
          !mountedRef.current ||
          controller.signal.aborted ||
          streamSeqRef.current !== myStreamSeq ||
          stopRequestedSeqRef.current === myStreamSeq
        ) {
          return;
        }
        sessionId = ensuredId;

        // 建完会话后、真正发起请求前的最后一步执行强制刷盘与版本绑定，消除建会话等待期的新编辑竞态
        let resolvedChapterId: string | null =
          params.overrideChapterId !== undefined ? params.overrideChapterId : currentChapterId;
        let expectedChapterVersion: number | undefined;
        if (onBeforeSendRef.current) {
          preSyncingRef.current = true;
          try {
            const syncRes = await onBeforeSendRef.current();
            if (
              !mountedRef.current ||
              controller.signal.aborted ||
              streamSeqRef.current !== myStreamSeq ||
              stopRequestedSeqRef.current === myStreamSeq
            ) {
              return;
            }
            if (!syncRes.ok) {
              setErrorBanner(syncRes.error || '最新正文保存失败，请待保存成功后再调用小豹。');
              return;
            }
            if (params.overrideChapterId === undefined && syncRes.chapterId !== undefined) {
              resolvedChapterId = syncRes.chapterId;
            }
            if (
              resolvedChapterId &&
              syncRes.chapterId === resolvedChapterId &&
              syncRes.expectedChapterVersion !== undefined
            ) {
              expectedChapterVersion = syncRes.expectedChapterVersion;
            }
          } finally {
            preSyncingRef.current = false;
          }
        }

        // 发起 POST 前做最后一次停止与归属复核，确保准备阶段点停止绝不会继续发出生成请求
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          streamSeqRef.current !== myStreamSeq ||
          stopRequestedSeqRef.current === myStreamSeq
        ) {
          return;
        }

        const targetSessionId = sessionId;
        const myClientRequestId = generateClientRequestId();
        sendPhaseRef.current = 'submitting';
        submittingSessionIdRef.current = targetSessionId;
        submittingClientReqIdRef.current = myClientRequestId;
        setInterruptedDraftsBySession((prev) => {
          if (!prev[targetSessionId]) return prev;
          const next = { ...prev };
          delete next[targetSessionId];
          return next;
        });

        streamBufferRef.current = {
          id: currentMeta.assistantMessageId,
          modelDisplayName: currentMeta.modelDisplayName,
          reasoningText: '',
          contentText: '',
          contextPreview: [],
          agentActions: [],
          runningTool: null,
          retryNotice: null,
        };
        flushStreamFrame();

        const summary = await streamXiaobaoChat(
          sessionId,
          {
            clientRequestId: myClientRequestId,
            prompt: params.prompt,
            mentions: params.mentions,
            attachmentIds: params.attachmentRefs.map((a) => a.id),
            currentChapterId: resolvedChapterId,
            expectedChapterVersion,
            selectedText: params.selectedText || null,
            quickAction: params.quickAction,
            regenerateFromMessageId: params.regenerateFromMessageId,
            mode: effectiveMode,
            modelConfigId: selectedModelId || null,
            skillId: selectedSkillId || null,
            styleSkillId: selectedStyleSkillId || null,
            temperature,
            temperatureEnabled,
            contextTurns,
          },
          (ev) => {
            if (!mountedRef.current || activeStreamIdRef.current !== streamId) return;
            if (ev.type === 'snapshot') {
              if (!accepted) {
                accepted = true;
                params.onAccepted?.();
              }
              if (ev.runId) {
                activeRunIdRef.current = ev.runId;
                sendPhaseRef.current = 'streaming';
                if (stopSubmittingTimerRef.current) {
                  clearTimeout(stopSubmittingTimerRef.current);
                  stopSubmittingTimerRef.current = null;
                }
                if (
                  stopRequestedSeqRef.current === myStreamSeq ||
                  stoppedClientReqIdsRef.current.has(myClientRequestId)
                ) {
                  void stopXiaobaoRun(ev.runId).catch((stopErr) => {
                    if (mountedRef.current) {
                      setErrorBanner(
                        stopErr instanceof Error ? stopErr.message : '停止小豹失败，请重试',
                      );
                    }
                  });
                }
                const nowIso = new Date().toISOString();
                setWorkActiveRun({
                  runId: ev.runId,
                  workId: boundWorkId,
                  sessionId: ev.sessionId || sessionId || '',
                  mode: effectiveMode,
                  userMessageId: ev.userMessageId || '',
                  assistantMessageId: ev.assistantMessageId || currentMeta.assistantMessageId,
                  modelDisplayName: ev.modelDisplayName || currentMeta.modelDisplayName,
                  status: 'running',
                  startedAt: nowIso,
                  updatedAt: nowIso,
                });
              }
              accReasoning = ev.reasoningText ?? '';
              accText = ev.contentText ?? '';
              currentMeta = {
                assistantMessageId: ev.assistantMessageId || currentMeta.assistantMessageId,
                modelDisplayName: ev.modelDisplayName || currentMeta.modelDisplayName,
                contextPreview: ev.contextPreview ?? currentMeta.contextPreview,
              };
              const snapActions = Array.isArray(ev.agentActions) ? ev.agentActions : [];
              if (snapActions.length > 0) streamHadAgentActions = true;
              for (const act of snapActions) {
                if (
                  act.kind === 'delete_request' &&
                  act.status === 'pending_confirm' &&
                  !pendingDeleteQueue.some((p) => p.id === act.id)
                ) {
                  pendingDeleteQueue.push(act);
                }
              }
              if (streamBufferRef.current) {
                streamBufferRef.current = {
                  id: currentMeta.assistantMessageId,
                  modelDisplayName: currentMeta.modelDisplayName,
                  reasoningText: accReasoning,
                  contentText: accText,
                  contextPreview: currentMeta.contextPreview,
                  agentActions: snapActions,
                  runningTool: ev.runningTool ?? null,
                  retryNotice: ev.retryNotice ?? null,
                };
                flushStreamFrame();
              }
              if (ev.toolFallbackMessage) setInfoBanner(ev.toolFallbackMessage);
              if (ev.changedScopes && ev.changedScopes.length > 0) {
                void onWorkMutatedRef.current?.({
                  scopes: ev.changedScopes,
                  chapterIds: ev.changedChapterIds,
                  entityIds: ev.changedEntityIds,
                });
              }
            } else if (ev.type === 'meta') {
              if (!accepted) {
                accepted = true;
                params.onAccepted?.();
                if (!params.regenerateFromMessageId && sessionId) {
                  const tempUserMsg: ChatMessageDTO = {
                    id: ev.userMessageId || `temp-u-${Date.now()}`,
                    sessionId,
                    role: 'user',
                    contentText: params.prompt,
                    reasoningText: '',
                    modelDisplayName: '',
                    mentions: params.mentions,
                    attachments: params.attachmentRefs,
                    feedback: null,
                    createdAt: new Date().toISOString(),
                  };
                  setMessages((prev) =>
                    prev.some((m) => m.id === tempUserMsg.id) ? prev : [...prev, tempUserMsg],
                  );
                }
              }
              if (ev.runId && sessionId) {
                activeRunIdRef.current = ev.runId;
                sendPhaseRef.current = 'streaming';
                if (stopSubmittingTimerRef.current) {
                  clearTimeout(stopSubmittingTimerRef.current);
                  stopSubmittingTimerRef.current = null;
                }
                if (
                  stopRequestedSeqRef.current === myStreamSeq ||
                  stoppedClientReqIdsRef.current.has(myClientRequestId)
                ) {
                  void stopXiaobaoRun(ev.runId).catch((stopErr) => {
                    if (mountedRef.current) {
                      setErrorBanner(
                        stopErr instanceof Error ? stopErr.message : '停止小豹失败，请重试',
                      );
                    }
                  });
                }
                const nowIso = new Date().toISOString();
                setWorkActiveRun({
                  runId: ev.runId,
                  workId: boundWorkId,
                  sessionId,
                  mode: effectiveMode,
                  userMessageId: ev.userMessageId || '',
                  assistantMessageId: ev.assistantMessageId || currentMeta.assistantMessageId,
                  modelDisplayName: ev.modelDisplayName || currentMeta.modelDisplayName,
                  status: 'running',
                  startedAt: nowIso,
                  updatedAt: nowIso,
                });
              }
              currentMeta = {
                assistantMessageId: ev.assistantMessageId || currentMeta.assistantMessageId,
                modelDisplayName: ev.modelDisplayName || currentMeta.modelDisplayName,
                contextPreview: ev.contextPreview || [],
              };
              if (streamBufferRef.current) {
                streamBufferRef.current.id = currentMeta.assistantMessageId;
                streamBufferRef.current.modelDisplayName = currentMeta.modelDisplayName;
                streamBufferRef.current.contextPreview = currentMeta.contextPreview;
                flushStreamFrame();
              }
            } else if (ev.type === 'retry') {
              if (ev.resetReasoning) {
                accReasoning = '';
              }
              if (streamBufferRef.current) {
                if (ev.resetReasoning) {
                  streamBufferRef.current.reasoningText = '';
                }
                streamBufferRef.current.retryNotice =
                  ev.message ||
                  `网络延迟，正在第 ${ev.attempt ?? 1}/${ev.maxRetries ?? 5} 次重连…`;
                flushStreamFrame();
              }
            } else if (ev.type === 'reasoning' && ev.delta) {
              if (!accepted) {
                accepted = true;
                params.onAccepted?.();
              }
              accReasoning += ev.delta;
              if (streamBufferRef.current) {
                streamBufferRef.current.reasoningText = accReasoning;
                streamBufferRef.current.retryNotice = null;
                scheduleStreamFrame();
              }
            } else if (ev.type === 'text' && ev.delta) {
              if (!accepted) {
                accepted = true;
                params.onAccepted?.();
              }
              accText += ev.delta;
              if (streamBufferRef.current) {
                streamBufferRef.current.contentText = accText;
                streamBufferRef.current.retryNotice = null;
                scheduleStreamFrame();
              }
            } else if (ev.type === 'tool_start' && ev.toolCallId && ev.toolName) {
              if (!accepted) {
                accepted = true;
                params.onAccepted?.();
              }
              if (streamBufferRef.current) {
                streamBufferRef.current.runningTool = {
                  toolCallId: ev.toolCallId,
                  toolName: ev.toolName,
                  label: ev.label || '正在操作工作台…',
                };
                streamBufferRef.current.retryNotice = null;
                flushStreamFrame();
              }
            } else if (ev.type === 'tool_end' && ev.action && typeof ev.action === 'object') {
              streamHadAgentActions = true;
              const finishedAction = ev.action as AgentActionItemDTO;
              if (streamBufferRef.current) {
                if (streamBufferRef.current.runningTool?.toolCallId === finishedAction.toolCallId) {
                  streamBufferRef.current.runningTool = null;
                }
                const existingIdx = streamBufferRef.current.agentActions.findIndex(
                  (a) => a.toolCallId === finishedAction.toolCallId,
                );
                streamBufferRef.current.agentActions =
                  existingIdx >= 0
                    ? streamBufferRef.current.agentActions.map((a, idx) =>
                        idx === existingIdx ? finishedAction : a,
                      )
                    : [...streamBufferRef.current.agentActions, finishedAction];
                flushStreamFrame();
              }
              if (
                finishedAction.kind === 'delete_request' &&
                finishedAction.status === 'pending_confirm'
              ) {
                pendingDeleteQueue.push(finishedAction);
              }
            } else if (ev.type === 'work_changed' && ev.scopes && ev.scopes.length > 0) {
              void onWorkMutatedRef.current?.({
                scopes: ev.scopes,
                chapterIds: ev.chapterIds,
                entityIds: ev.entityIds,
              });
            } else if (ev.type === 'tool_fallback' && ev.message) {
              setInfoBanner(ev.message);
            } else if (ev.type === 'error' && ev.message) {
              if (streamBufferRef.current) {
                streamBufferRef.current.retryNotice = null;
                streamBufferRef.current.runningTool = null;
                flushStreamFrame();
              }
              setErrorBanner(ev.message);
            } else if (ev.type === 'done') {
              receivedTerminalDone = true;
              if (streamBufferRef.current) {
                streamBufferRef.current.runningTool = null;
              }
              flushStreamFrame();
            }
          },
          controller.signal,
        );

        if (mountedRef.current && summary.hadError && !summary.aborted) {
          setErrorBanner(summary.errorMessage || '小豹响应中断，请检查网络或稍后重试');
        }
      } catch (err) {
        if (mountedRef.current && !controller.signal.aborted) {
          if (err instanceof ApiError && err.status === 409 && err.code === 'WORK_BUSY') {
            workBusyHit = true;
          } else {
            setErrorBanner(err instanceof Error ? err.message : '小豹响应中断，请稍后重试');
          }
        }
      } finally {
        const isCurrentStream =
          mountedRef.current &&
          workIdRef.current === boundWorkId &&
          streamSeqRef.current === myStreamSeq;
        if (!isCurrentStream) {
          if (abortRef.current === controller) {
            abortRef.current = null;
          }
          return;
        }
        const wasExplicitStop = userStoppedRef.current || stopRequestedSeqRef.current === myStreamSeq;
        if (stopFallbackTimerRef.current) {
          clearTimeout(stopFallbackTimerRef.current);
          stopFallbackTimerRef.current = null;
        }
        if (stopSubmittingTimerRef.current) {
          clearTimeout(stopSubmittingTimerRef.current);
          stopSubmittingTimerRef.current = null;
        }
        cancelPendingStreamRaf();
        if (activeStreamIdRef.current === streamId) {
          activeStreamIdRef.current = null;
        }
        const finishedRunId = activeRunIdRef.current;
        activeRunIdRef.current = null;
        sendPhaseRef.current = 'idle';
        stopRequestedSeqRef.current = null;
        submittingSessionIdRef.current = null;
        submittingClientReqIdRef.current = null;
        streamBufferRef.current = null;
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        userStoppedRef.current = false;
        setStopping(false);
        if (receivedTerminalDone) {
          setWorkActiveRun((prev) =>
            !finishedRunId || prev?.runId === finishedRunId ? null : prev,
          );
        }
        // 流结束后先保留临时回复气泡在原位（仅清除运行中/重试提示），
        // 待权威历史拉回后在同一渲染批次中原子切换，避免高度骤降塌陷回提问处或闪烁
        if (!sessionId || workBusyHit) {
          setStreamingMsg(null);
        } else {
          setStreamingMsg((prev) =>
            prev ? { ...prev, runningTool: null, retryNotice: null } : null,
          );
        }

        let streamingCleared = !sessionId || workBusyHit;
        const recordInterruptedDraftIfNeeded = (loadedMsgs: ChatMessageDTO[] | null) => {
          if (!sessionId || !accText.trim()) return;
          const persisted = Boolean(
            loadedMsgs?.some(
              (m) => m.role === 'assistant' && m.id === currentMeta.assistantMessageId,
            ),
          );
          if (!persisted && (wasExplicitStop || receivedTerminalDone)) {
            const targetId = sessionId;
            setInterruptedDraftsBySession((prev) => ({
              ...prev,
              [targetId]: {
                streamId,
                text: accText,
                reason: wasExplicitStop
                  ? '你已停止生成，以下为中断前已生成的片段（原历史记录完好未变，可随时复制留存）：'
                  : '本次回复因异常中断未写入历史，以下为已收到的片段（可先复制留存）：',
              },
            }));
          }
        };

        let redirectedToActiveRun: ChatActiveRunSummaryDTO | null = null;
        try {
          if (workBusyHit) {
            const refreshed = await refreshWorkSessions(boundWorkId);
            if (
              mountedRef.current &&
              workIdRef.current === boundWorkId &&
              streamSeqRef.current === myStreamSeq
            ) {
              if (refreshed?.activeRun?.mode === 'novel_assistant') {
                redirectedToActiveRun = refreshed.activeRun;
                setInfoBanner('当前作品小豹正在后台创作中，已为你接回实时进度');
              } else if (refreshed?.activeRun?.mode === 'free') {
                setInfoBanner('当前作品有一条旧版自由对话正在收尾，完成后即可正常发起小豹创作。');
              } else {
                setInfoBanner('当前作品小豹正在创作中，请稍候片刻再查看');
              }
            }
          } else if (sessionId) {
            const boundSessionId = sessionId;
            // 中断或异常断流时（含仅有工具写入但无正文总结的轮次），稍等 180ms 让服务端完成收尾再回查权威记录
            if (
              (wasExplicitStop || streamHadAgentActions) &&
              (accText.trim() || streamHadAgentActions)
            ) {
              await new Promise((r) => setTimeout(r, 180));
            }
            if (
              !mountedRef.current ||
              workIdRef.current !== boundWorkId ||
              streamSeqRef.current !== myStreamSeq
            ) {
              return;
            }
            const loaded = await loadMessages(boundSessionId, {
              onCommit: (loadedMsgs) => {
                streamingCleared = true;
                setStreamingMsg(null);
                recordInterruptedDraftIfNeeded(loadedMsgs);
              },
            });
            if (
              !mountedRef.current ||
              workIdRef.current !== boundWorkId ||
              streamSeqRef.current !== myStreamSeq
            ) {
              return;
            }
            if (!streamingCleared) {
              streamingCleared = true;
              setStreamingMsg(null);
              recordInterruptedDraftIfNeeded(loaded);
            }
            // 统一在权威历史拉回后按最新持久化状态与 ID 去重弹出待确认删除框
            const latestPendingById = new Map<string, AgentActionItemDTO>();
            for (const msg of loaded ?? []) {
              for (const act of msg.agentActions ?? []) {
                if (act.kind === 'delete_request' && act.status === 'pending_confirm') {
                  latestPendingById.set(act.id, act);
                }
              }
            }
            const promptedIds = new Set<string>();
            for (const pendingDel of pendingDeleteQueue.splice(0)) {
              const freshPending = latestPendingById.get(pendingDel.id);
              if (!freshPending || promptedIds.has(freshPending.id)) continue;
              promptedIds.add(freshPending.id);
              onRequestDeleteConfirmRef.current?.(
                freshPending,
                async () => {
                  await handleDecideDeleteActionRef.current(freshPending, 'confirm');
                },
                async () => {
                  await handleDecideDeleteActionRef.current(freshPending, 'cancel');
                },
              );
            }

            const refreshed = await refreshWorkSessions(boundWorkId);
            if (
              wasExplicitStop &&
              !receivedTerminalDone &&
              finishedRunId &&
              refreshed?.activeRun?.runId === finishedRunId &&
              mountedRef.current &&
              workIdRef.current === boundWorkId
            ) {
              setInfoBanner('已发送停止请求，正在等待服务端完成收尾…');
            }
          }
        } finally {
          if (
            mountedRef.current &&
            workIdRef.current === boundWorkId &&
            streamSeqRef.current === myStreamSeq
          ) {
            if (!streamingCleared) {
              setStreamingMsg(null);
            }
            setStreaming(false);
            if (redirectedToActiveRun) {
              jumpToActiveRunSession(redirectedToActiveRun);
            }
          }
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      streaming,
      models.length,
      mode,
      selectedModelId,
      selectedSkillId,
      selectedStyleSkillId,
      temperature,
      temperatureEnabled,
      contextTurns,
      currentChapterId,
      activeModel,
      work.id,
      loadMessages,
    ],
  );

  async function handleSend() {
    if (!inputEditor || streaming || waitingUploadsForSendRef.current) return;
    const sendEpoch = draftEpochRef.current;
    const sendWorkId = workIdRef.current;
    const sendMode = modeRef.current;
    const sendTargetSessionId = activeSessionIdRef.current;

    // 若当前仍有在途上传，先统一等待上传全部落地；只要任一批次存在上传失败，即中止本次自动发送，保留文字、已传附件与错误提示
    if (activeUploadPromisesRef.current.size > 0) {
      setWaitingUploadsForSend(true);
      let hadUploadFailure = false;
      try {
        while (activeUploadPromisesRef.current.size > 0 && draftEpochRef.current === sendEpoch) {
          const batch = [...activeUploadPromisesRef.current];
          const results = await Promise.allSettled(batch);
          for (const r of results) {
            if (r.status === 'rejected' || !r.value?.ok) {
              hadUploadFailure = true;
            }
          }
        }
      } finally {
        if (mountedRef.current) {
          setWaitingUploadsForSend(false);
        }
      }
      if (
        !mountedRef.current ||
        workIdRef.current !== sendWorkId ||
        modeRef.current !== sendMode ||
        draftEpochRef.current !== sendEpoch ||
        activeSessionIdRef.current !== sendTargetSessionId ||
        streamingRef.current ||
        hadUploadFailure
      ) {
        return;
      }
    }

    const sentEditorJson = JSON.stringify(inputEditor.getJSON());
    const { text, mentions } = extractInputPayload(inputEditor.getJSON());
    const currentAttachments = [...attachmentsRef.current];
    if (!text && currentAttachments.length === 0) return;
    if (countNovelWords(text) > MAX_PROMPT_WORDS) {
      setErrorBanner(`单次输入不能超过 ${MAX_PROMPT_WORDS} 字，请精简后再发送`);
      return;
    }

    const hasImages = currentAttachments.some((a) => a.kind === 'image');
    const sentAttachmentIds = new Set(currentAttachments.map((a) => a.id));
    await executeStream({
      // 纯图无文字时由前端传空 prompt，交由服务端统一按只读识图语义处理，绝不越权自动写书
      prompt: text || (hasImages ? '' : '请结合我上传的参考文档进行分析与创作建议。'),
      mentions,
      attachmentRefs: currentAttachments,
      onAccepted: () => {
        // 仅清理本轮已被服务端接收的快照内容与附件，保留发送等待期间作者新输入或新上传的内容
        if (JSON.stringify(inputEditor.getJSON()) === sentEditorJson) {
          inputEditor.commands.clearContent();
          setInputWordCount(0);
        }
        attachmentsRef.current = attachmentsRef.current.filter((a) => !sentAttachmentIds.has(a.id));
        setAttachments((prev) => prev.filter((a) => !sentAttachmentIds.has(a.id)));
      },
    });
  }

  const handleSendRef = useRef(handleSend);
  handleSendRef.current = handleSend;

  const dispatchQuickAction = useCallback(
    ({
      action,
      customPrompt,
      selectedText,
      currentChapterId: chId,
      workId: reqWorkId,
    }: {
      action: QuickAiAction;
      customPrompt?: string;
      selectedText?: string;
      currentChapterId?: string | null;
      workId?: string;
    }) => {
      if (reqWorkId && reqWorkId !== workIdRef.current) return;
      const labels: Record<QuickAiAction, string> = {
        continue_text: '请紧密衔接当前章节末尾续写接下来的正文内容',
        continue_plot: '请结合当前伏笔与冲突推进下一段核心情节',
        proofread: '请对当前内容进行纠错润色并给出可直接替换的修正稿',
        review: '请对照总纲、人物设定和前文记忆对当前内容进行防吃书审稿',
        replace: '请润色改写我选中的段落，直接给出可替换原文的精修版',
      };
      const promptText = customPrompt?.trim() || labels[action];
      void executeStream({
        prompt: promptText,
        mentions: [],
        attachmentRefs: [],
        selectedText,
        quickAction: action,
        overrideChapterId: chId,
        overrideMode: 'novel_assistant',
      });
    },
    [executeStream],
  );

  // 窄屏首次懒挂载小豹并触发快捷指令时，等待模型初始化完成后自动消费队列
  useEffect(() => {
    if (!modelsLoaded || !queuedQuickActionRef.current) return;
    const queued = queuedQuickActionRef.current;
    queuedQuickActionRef.current = null;
    dispatchQuickAction(queued);
  }, [modelsLoaded, dispatchQuickAction]);

  useImperativeHandle(
    ref,
    () => ({
      triggerQuickAction: (req) => {
        if (!modelsLoadedRef.current) {
          queuedQuickActionRef.current = req;
          return;
        }
        dispatchQuickAction(req);
      },
      isStreaming: () =>
        Boolean(
          streamingRef.current ||
            workActiveRunRef.current ||
            undoingMsgIdRef.current ||
            decidingActionIdRef.current,
        ),
    }),
    [dispatchQuickAction],
  );

  const handleUndoMessageActions = useCallback(async (messageId: string) => {
    if (streamingRef.current || workActiveRunRef.current || undoingMsgIdRef.current) return;
    setUndoingMsgId(messageId);
    setErrorBanner('');
    try {
      const res = await undoXiaobaoMessageActions(messageId);
      if (!mountedRef.current) return;
      const statusById = new Map(res.actionStatuses.map((s) => [s.id, s.status]));
      setMessages((prev) =>
        prev.map((m) =>
          m.id === messageId && m.agentActions
            ? {
                ...m,
                agentActions: m.agentActions.map((a) => {
                  const nextStatus = statusById.get(a.id);
                  return nextStatus ? { ...a, status: nextStatus } : a;
                }),
              }
            : m,
        ),
      );
      if (res.warnings.length > 0) {
        setInfoBanner(`${res.summary}：${res.warnings[0]}`);
      } else {
        setInfoBanner(res.summary);
      }
      if (res.changedScopes.length > 0) {
        await onWorkMutatedRef.current?.({
          scopes: res.changedScopes,
          chapterIds: res.changedChapterIds,
          entityIds: res.changedEntityIds,
          deletedChapterIds: res.deletedChapterIds,
          deletedVolumeIds: res.deletedVolumeIds,
        });
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrorBanner(err instanceof Error ? err.message : '撤销本次修改失败，请稍后重试');
      }
    } finally {
      if (mountedRef.current) {
        setUndoingMsgId(null);
      }
    }
  }, []);

  const handleDecideDeleteAction = useCallback(
    async (action: AgentActionItemDTO, decision: 'confirm' | 'cancel') => {
      if (decidingActionIdRef.current) return;
      setDecidingActionId(action.id);
      setErrorBanner('');
      try {
        const res = await decideXiaobaoDeleteAction(action.id, decision);
        if (!mountedRef.current) return;
        setMessages((prev) =>
          prev.map((m) =>
            m.agentActions
              ? {
                  ...m,
                  agentActions: m.agentActions.map((a) =>
                    a.id === action.id ? res.action : a,
                  ),
                }
              : m,
          ),
        );
        setInfoBanner(res.summary);
        void refreshWorkSessions(workIdRef.current);
        if (decision === 'confirm' && res.changedScopes.length > 0) {
          await onWorkMutatedRef.current?.({
            scopes: res.changedScopes,
            entityIds: res.changedEntityIds,
            deletedChapterIds: res.deletedChapterIds,
            deletedVolumeIds: res.deletedVolumeIds,
          });
        }
      } catch (err) {
        if (!mountedRef.current) return;
        // 若待确认删除清单在确认前已变化（409），自动替换为服务端刷新后的新清单并重新弹窗提醒确认
        if (err instanceof ApiError && err.status === 409 && err.code === 'STALE_DELETE_CONFIRM') {
          const payload = err.data as {
            action?: AgentActionItemDTO;
            refreshedAction?: AgentActionItemDTO;
          } | null;
          setMessages((prev) =>
            prev.map((m) => {
              if (!m.agentActions?.some((a) => a.id === action.id)) return m;
              const nextActions = m.agentActions.map((a) =>
                a.id === action.id && payload?.action ? payload.action : a,
              );
              if (payload?.refreshedAction) {
                nextActions.push(payload.refreshedAction);
              }
              return { ...m, agentActions: nextActions };
            }),
          );
          setInfoBanner(err.message);
          if (payload?.refreshedAction) {
            const refreshed = payload.refreshedAction;
            onRequestDeleteConfirmRef.current?.(
              refreshed,
              async () => {
                await handleDecideDeleteActionRef.current(refreshed, 'confirm');
              },
              async () => {
                await handleDecideDeleteActionRef.current(refreshed, 'cancel');
              },
            );
          }
          return;
        }
        setErrorBanner(err instanceof Error ? err.message : '处理删除请求失败，请重试');
      } finally {
        if (mountedRef.current) {
          setDecidingActionId(null);
        }
      }
    },
    [],
  );

  const handleDecideDeleteActionRef = useRef(handleDecideDeleteAction);
  handleDecideDeleteActionRef.current = handleDecideDeleteAction;

  /** 独立于订阅生命周期的显式停止请求：切会话解绑后仍保证本轮停止意图准确送达服务端，绝不误停别处任务 */
  const dispatchExplicitStop = useCallback(
    async (opts: { runId: string | null; sessionId: string | null; clientRequestId: string | null }) => {
      try {
        if (opts.runId) {
          await stopXiaobaoRun(opts.runId);
          return;
        }
        if (opts.sessionId && opts.clientRequestId) {
          // POST 刚发出尚未落库时，按本轮 clientRequestId 精确短重试，绝不误伤同会话其他请求
          const retryDelays = [0, 250, 600, 1200];
          for (const delay of retryDelays) {
            if (delay > 0) {
              await new Promise((r) => setTimeout(r, delay));
            }
            const res = await stopXiaobaoSession(opts.sessionId, {
              clientRequestId: opts.clientRequestId,
            });
            if (res.status !== 'idle') {
              return;
            }
          }
          return;
        }
        if (opts.sessionId) {
          await stopXiaobaoSession(opts.sessionId);
        }
      } catch (err) {
        if (mountedRef.current) {
          setErrorBanner(err instanceof Error ? err.message : '停止小豹失败，请重试');
        }
        throw err;
      }
    },
    [],
  );

  async function handleStop() {
    if (stoppingRef.current) return;
    const targetSeq = streamSeqRef.current;
    const targetController = abortRef.current;
    const phase = sendPhaseRef.current;
    const runId = activeRunIdRef.current;
    const submittingSid = submittingSessionIdRef.current;
    const submittingClientReqId = submittingClientReqIdRef.current;
    userStoppedRef.current = true;
    stopRequestedSeqRef.current = targetSeq;

    // 准备阶段（仍在建会话或等待编辑区保存落盘）：直接取消本地准备流程，绝不发出 POST，也不按会话误停别处任务
    if (phase === 'preparing') {
      targetController?.abort();
      return;
    }

    if (!runId && phase !== 'submitting') {
      targetController?.abort();
      return;
    }

    if (submittingClientReqId) {
      stoppedClientReqIdsRef.current.add(submittingClientReqId);
    }

    setStopping(true);
    if (stopFallbackTimerRef.current) {
      clearTimeout(stopFallbackTimerRef.current);
    }
    // 延迟保底只作用于本次发起停止的原控制器，避免误杀后续新建订阅
    stopFallbackTimerRef.current = setTimeout(() => {
      stopFallbackTimerRef.current = null;
      if (abortRef.current === targetController && streamSeqRef.current === targetSeq) {
        targetController?.abort();
      }
    }, 3500);

    try {
      await dispatchExplicitStop({
        runId,
        sessionId: submittingSid,
        clientRequestId: submittingClientReqId,
      });
    } catch {
      if (abortRef.current === targetController && streamSeqRef.current === targetSeq) {
        targetController?.abort();
      }
    }
  }

  const handleCopy = useCallback(
    async (id: string, rawText: string, directCleanText?: string) => {
      const sanitizedRaw = stripLeakedWorkspaceActionLog(rawText);
      const clean =
        directCleanText !== undefined
          ? directCleanText.trim()
          : cleanAiOutputForEditor(sanitizedRaw, draftTargetMode);
      await navigator.clipboard.writeText(clean || sanitizedRaw.trim());
      setCopiedId(id);
      setTimeout(() => {
        setCopiedId((prev) => (prev === id ? '' : prev));
      }, 1500);
    },
    [draftTargetMode],
  );

  const selectedModelIdRef = useRef<string>(selectedModelId);
  selectedModelIdRef.current = selectedModelId;

  const handleExtractSettingsFromMsg = useCallback(
    (replyText: string) => {
      onExtractSettingsFromReply(
        stripLeakedWorkspaceActionLog(replyText),
        selectedModelIdRef.current || null,
      );
    },
    [onExtractSettingsFromReply],
  );

  const executeDraftAction = useCallback(
    async (action: DraftApplyAction, cleanText: string, meta?: DraftApplyMeta) => {
      const trimmed = cleanText.trim();
      if (!trimmed) {
        setErrorBanner('没有可写入编辑区的有效内容');
        return;
      }
      if (action === 'replace') {
        onReplaceSelection(trimmed, meta);
      } else if (action === 'insert') {
        onInsertAtCursor(trimmed, meta);
      } else if (action === 'new_chapter') {
        await onSaveAsNewChapter(trimmed, meta);
      } else {
        onAppendToEnd(trimmed, meta);
      }
    },
    [onReplaceSelection, onInsertAtCursor, onSaveAsNewChapter, onAppendToEnd],
  );

  const triggerDraftApply = useCallback(
    (
      rawText: string,
      action: DraftApplyAction,
      options?: { forcePreview?: boolean; directCleanBlock?: string; blockLabel?: string },
    ) => {
      const modeForAction: DraftTargetMode =
        action === 'new_chapter' ? 'manuscript' : draftTargetMode;

      if (options?.directCleanBlock !== undefined) {
        const cleanedBlock = cleanAiOutputForEditor(options.directCleanBlock, modeForAction);
        const synthetic: ExtractedDraftResult = {
          text: cleanedBlock,
          source: 'tagged',
          strippedNoise: true,
          looksLikeCommentaryOnly: false,
          blocks: [{ label: options.blockLabel || '可入稿内容', text: cleanedBlock }],
        };
        setDraftModal({
          rawText,
          action,
          mode: modeForAction,
          extracted: synthetic,
          selectedBlockIndices: [0],
          editedText: cleanedBlock,
          usingRaw: false,
          submitting: false,
        });
        return;
      }

      const extracted = extractEditorDraft(rawText, modeForAction);
      const needsConfirm =
        Boolean(options?.forcePreview) ||
        !extracted.text.trim() ||
        extracted.looksLikeCommentaryOnly ||
        extracted.blocks.length > 1 ||
        extracted.source === 'blockquote_drafts';

      if (!needsConfirm) {
        void executeDraftAction(action, extracted.text, { strippedNoise: extracted.strippedNoise });
        return;
      }

      setDraftModal({
        rawText,
        action,
        mode: modeForAction,
        extracted,
        selectedBlockIndices: extracted.blocks.map((_, i) => i),
        editedText: extracted.text || rawText.trim(),
        usingRaw: !extracted.text.trim(),
        submitting: false,
      });
    },
    [draftTargetMode, executeDraftAction],
  );

  const handleFeedback = useCallback(async (msg: ChatMessageDTO, val: 'up' | 'down') => {
    const next = msg.feedback === val ? null : val;
    setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, feedback: next } : m)));
    await apiFetch(`/api/chat/messages/${msg.id}/feedback`, {
      method: 'POST',
      body: JSON.stringify({ feedback: next }),
    }).catch(() => {});
  }, []);

  const requestRegenerate = useCallback(
    (msg: ChatMessageDTO, hasFollowingMessages: boolean) => {
      if (streamingRef.current) return;
      const doRun = () =>
        void executeStream({
          prompt: '',
          mentions: [],
          attachmentRefs: [],
          regenerateFromMessageId: msg.id,
        });

      const allMsgs = messagesRef.current;
      const startIdx = allMsgs.findIndex((m) => m.id === msg.id);
      const affectedSlice = startIdx >= 0 ? allMsgs.slice(startIdx) : [msg];
      const hasAppliedWritesInRange = affectedSlice.some((m) =>
        m.agentActions?.some((a) => a.kind === 'write' && a.status === 'applied'),
      );
      if (hasAppliedWritesInRange) {
        setErrorBanner(
          '当前或后续回复包含小豹已写入作品的修改记录，请先点击对应回复上的「一键撤销本次修改」后再重新生成。',
        );
        return;
      }
      if (!hasFollowingMessages) {
        doRun();
        return;
      }

      setDialog({
        mode: 'confirm',
        danger: true,
        title: '重新生成这条回复？',
        description:
          '新回复生成成功后，这条回复后面的对话记录将被替换清除；若本次生成失败或中断，原有对话记录会完整保留。',
        confirmLabel: '确认重新生成',
        onConfirm: () => {
          doRun();
        },
      });
    },
    [executeStream],
  );

  const handleToggleReasoning = useCallback((msgId: string, nextCollapsed: boolean) => {
    setCollapsedReasoning((prev) => ({ ...prev, [msgId]: nextCollapsed }));
  }, []);

  const handleToggleMessageCollapse = useCallback((msgId: string, nextCollapsed: boolean) => {
    setCollapsedMessages((prev) => ({ ...prev, [msgId]: nextCollapsed }));
  }, []);

  const handleToggleContextExpand = useCallback((msgId: string, nextExpanded: boolean) => {
    setExpandedContextMsg((prev) => ({ ...prev, [msgId]: nextExpanded }));
  }, []);

  const handleToggleWriteMenu = useCallback((msgId: string) => {
    setWriteMenuMsgId((prev) => (prev === msgId ? null : msgId));
  }, []);

  const handleCloseWriteMenu = useCallback(() => {
    setWriteMenuMsgId(null);
  }, []);

  function requestDeleteSession(s: ChatSessionDTO) {
    if (workActiveRunRef.current?.sessionId === s.id || s.isRunning) {
      setInfoBanner('小豹正在该对话中后台创作，请先停止后再删除');
      return;
    }
    setDialog({
      mode: 'confirm',
      danger: true,
      title: `删除历史对话「${s.title}」？`,
      description: '删除后该次对话的所有记录将无法恢复。',
      confirmLabel: '确认删除',
      onConfirm: async () => {
        await apiFetch(`/api/chat/sessions/${s.id}`, { method: 'DELETE' });
        const remaining = sessionsRef.current.filter((item) => item.id !== s.id);
        setSessions(remaining);
        if (activeSessionByModeRef.current[s.mode] === s.id) {
          const nextInMode = remaining.find((item) => item.mode === s.mode) ?? null;
          activeSessionByModeRef.current[s.mode] = nextInMode?.id ?? null;
        }
        if (activeSessionIdRef.current === s.id) {
          resetComposerDraft();
          const nextInMode = remaining.find((item) => item.mode === s.mode) ?? null;
          activeSessionIdRef.current = nextInMode?.id ?? null;
          setActiveSessionId(nextInMode?.id ?? null);
          if (nextInMode) {
            applySessionSettings(nextInMode);
          } else {
            setMessages([]);
          }
        }
      },
    });
  }

  // 每类 @ 引用的实时数量
  const categoryCountMap = useMemo<Record<MentionType, string>>(
    () => ({
      tags: work.tags.length > 0 ? `${work.tags.length} 个` : '未设',
      outline: work.outlineText.trim() ? formatWordCount(countNovelWords(work.outlineText)) : '未写',
      inspiration: `${work.inspirations.length} 条`,
      chapter: `${work.chapters.length} 章`,
      chapter_outline: `${work.chapters.filter((c) => c.outlineText.trim()).length}/${work.chapters.length} 章`,
      volume_outline: `${work.volumes.length} 卷`,
      character: `${work.characters.length} 人`,
      worldview: `${work.worldSettings.length} 条`,
    }),
    [work],
  );

  // 构建 8 类 @ 分级菜单的二级条目
  const subMentionItems = useMemo(() => {
    const q = mentionSearch.trim().toLowerCase();
    if (!mentionSubType) return [];
    const match = (label: string) => !q || label.toLowerCase().includes(q);

    if (mentionSubType === 'inspiration') {
      return work.inspirations
        .filter((i) => match(i.title))
        .map((i) => ({ id: i.id, label: i.title, sub: `${countNovelWords(i.contentText)} 字` }));
    }
    if (mentionSubType === 'chapter') {
      const volMap = new Map(work.volumes.map((v) => [v.id, v.title]));
      return work.chapters
        .filter((c) => match(c.title) || match(volMap.get(c.volumeId) || ''))
        .map((c) => ({
          id: c.id,
          label: c.title,
          sub: `${volMap.get(c.volumeId) || ''} · ${formatWordCount(c.wordCount)}`,
        }));
    }
    if (mentionSubType === 'chapter_outline') {
      return work.chapters
        .filter((c) => match(c.title))
        .map((c) => ({
          id: c.id,
          label: `${c.title}·章纲`,
          sub: c.outlineText ? `${countNovelWords(c.outlineText)} 字` : '暂无章纲',
        }));
    }
    if (mentionSubType === 'volume_outline') {
      return work.volumes
        .filter((v) => match(v.title))
        .map((v) => ({
          id: v.id,
          label: `${v.title}·卷纲`,
          sub: v.outlineText ? `${countNovelWords(v.outlineText)} 字` : '暂无卷纲',
        }));
    }
    if (mentionSubType === 'character') {
      return work.characters
        .filter((c) => match(c.name) || c.aliases.some((a) => match(a)))
        .map((c) => ({
          id: c.id,
          label: c.name,
          sub: c.roleType,
        }));
    }
    if (mentionSubType === 'worldview') {
      return [
        { id: '', label: '全部世界观设定', sub: `${work.worldSettings.length} 条` },
        ...work.worldSettings
          .filter((w) => match(w.title) || match(w.category))
          .map((w) => ({ id: w.id, label: w.title, sub: w.category })),
      ];
    }
    return [];
  }, [mentionSubType, mentionSearch, work]);

  const isOverWordLimit = inputWordCount > MAX_PROMPT_WORDS;
  const isLegacyFreeRunActive = workActiveRun?.mode === 'free';
  const isWorkRunningElsewhere = Boolean(
    workActiveRun &&
      workActiveRun.mode === 'novel_assistant' &&
      (!activeSessionId || workActiveRun.sessionId !== activeSessionId),
  );
  const visibleSessionMessages = useMemo(
    () =>
      activeSessionId
        ? messages.filter((m) => m.sessionId === activeSessionId)
        : [],
    [messages, activeSessionId],
  );
  const pendingDeletesInCurrentSession = useMemo(() => {
    const list: AgentActionItemDTO[] = [];
    for (const m of visibleSessionMessages) {
      if (!m.agentActions) continue;
      for (const act of m.agentActions) {
        if (act.kind === 'delete_request' && act.status === 'pending_confirm') {
          list.push(act);
        }
      }
    }
    return list;
  }, [visibleSessionMessages]);
  const totalPendingDeleteCount = useMemo(() => {
    const otherSessionsCount = sessions.reduce(
      (sum, s) => (s.id === activeSessionId ? sum : sum + (s.pendingDeleteCount ?? 0)),
      0,
    );
    return otherSessionsCount + pendingDeletesInCurrentSession.length;
  }, [sessions, activeSessionId, pendingDeletesInCurrentSession.length]);
  const hasOtherSessionPendingDeletes = useMemo(
    () => sessions.some((s) => s.id !== activeSessionId && (s.pendingDeleteCount ?? 0) > 0),
    [sessions, activeSessionId],
  );

  // 解绑后若本作品仍有已知在途任务（如切去只读浏览其他历史会话），3 秒轻轮询直到终态；
  // 页面恢复可见或侧栏重新展开时也轻量核对一次，及时同步他端启动、停止或删除决策
  const prevSyncVisibleRef = useRef(isVisible);
  useEffect(() => {
    const boundWorkId = work.id;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const syncFromServer = async () => {
      if (disposed || document.hidden || streamingRef.current || workIdRef.current !== boundWorkId) {
        return;
      }
      const prevActiveRun = workActiveRunRef.current;
      const res = await refreshWorkSessions(boundWorkId);
      if (
        disposed ||
        !res ||
        streamingRef.current ||
        workIdRef.current !== boundWorkId
      ) {
        return;
      }
      // 已知在途任务在解绑期间转为结束：按原任务变更范围调用工作台现有防冲突同步（刷新目录与正文，保留当前浏览会话与未保存手稿）
      if (prevActiveRun && !res.activeRun) {
        const matchedLast = res.lastRun?.runId === prevActiveRun.runId ? res.lastRun : null;
        if (matchedLast && matchedLast.changedScopes.length > 0) {
          void onWorkMutatedRef.current?.({
            scopes: matchedLast.changedScopes,
            chapterIds: matchedLast.changedChapterIds,
            entityIds: matchedLast.changedEntityIds,
          });
        } else if (!matchedLast) {
          void onWorkMutatedRef.current?.({
            scopes: ['catalog', 'chapter', 'work'],
          });
        }
      }
      // 若他端正在当前所看会话里启动了新任务且面板可见，自动接回实时流；
      // 空闲静默轮询仅在上一轮有任务结束或当前会话 updatedAt 发生变化时才重拉消息，且静默失败绝不弹红条
      if (res.activeRun && activeSessionIdRef.current === res.activeRun.sessionId && isVisibleRef.current) {
        void attachToRunRef.current(res.activeRun);
      } else if (!res.activeRun && activeSessionIdRef.current && isVisibleRef.current) {
        const curSid = activeSessionIdRef.current;
        const remoteSess = res.sessions.find((s) => s.id === curSid);
        const remoteStamp = remoteSess?.updatedAt ?? '';
        const stampKey = `${curSid}:${remoteStamp}`;
        const prevStampKey = lastSilentSyncStampRef.current;
        if (prevActiveRun || (remoteStamp && prevStampKey !== stampKey)) {
          void loadMessages(curSid, {
            silent: true,
            onCommit: () => {
              if (remoteStamp) lastSilentSyncStampRef.current = stampKey;
            },
          });
        }
      }
    };

    const becameVisible = isVisible && !prevSyncVisibleRef.current;
    prevSyncVisibleRef.current = isVisible;
    if (becameVisible && !streamingRef.current) {
      void syncFromServer();
    }

    const schedule = () => {
      if (disposed || document.hidden || streamingRef.current) return;
      // 已知任务在途但当前解绑看别的会话：每 3s 核对；空闲且面板可见：每 15s 轻量同步他端启动或删除处理
      const intervalMs = workActiveRunRef.current ? 3000 : isVisibleRef.current ? 15000 : 0;
      if (!intervalMs) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void syncFromServer().then(schedule);
      }, intervalMs);
    };

    if (!streaming && (workActiveRun || isVisible)) {
      schedule();
    }

    const onVisibility = () => {
      if (document.hidden) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      } else if (!streamingRef.current) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        void syncFromServer().then(schedule);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [work.id, isVisible, workActiveRun, streaming, refreshWorkSessions, loadMessages]);

  useEffect(() => {
    onRunningStateChangeRef.current?.({
      running: Boolean(streaming || workActiveRun),
      pendingDeleteCount: totalPendingDeleteCount,
    });
  }, [streaming, workActiveRun, totalPendingDeleteCount]);

  return (
    <div
      className={`w-full h-full ${
        embeddedInTabbedPanel ? '' : 'border-l border-line '
      }bg-surface text-ink flex flex-col overflow-hidden relative transition-colors duration-200`}
    >
      {/* 顶部小豹创作栏头 */}
      <div className={`${embeddedInTabbedPanel ? 'px-3 pb-3 pt-2' : 'p-3'} border-b border-line space-y-2`}>
        {!embeddedInTabbedPanel && (
          <div className="flex items-center gap-1.5 px-1 min-w-0">
            <Bot className="w-4 h-4 text-brand shrink-0" />
            <span className="text-xs font-semibold text-ink truncate">小豹创作</span>
          </div>
        )}

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={streaming || Boolean(workActiveRun)}
            onClick={() => void handleNewChat()}
            className="py-1.5 text-xs rounded-lg border border-line bg-paper text-ink-secondary hover:border-brand-border hover:text-ink flex items-center justify-center gap-1 transition cursor-pointer disabled:opacity-50"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>新对话</span>
          </button>
          <button
            type="button"
            onClick={() => setHistoryOpen((v) => !v)}
            className={`py-1.5 text-xs rounded-lg border flex items-center justify-center gap-1 transition cursor-pointer tabular-nums relative ${
              historyOpen
                ? 'border-brand-border bg-brand-soft text-brand font-medium'
                : 'border-line bg-paper text-ink-secondary hover:border-brand-border hover:text-ink'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span>历史 ({modeSessions.length})</span>
            {hasOtherSessionPendingDeletes && (
              <span
                title="其他历史对话中有待确认的删除请求"
                className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0"
              />
            )}
          </button>
        </div>

        {/* 长篇模式轻状态条（自由对话保持极简不额外占行） */}
        {mode === 'novel_assistant' && (
          <div className="flex items-center justify-between gap-2 px-1 pt-0.5 text-[11px] text-ink-muted">
            <span className="truncate flex items-center gap-1.5">
              <span className="w-1.5 h-1.5 rounded-full bg-ai-accent shrink-0" />
              <span className="truncate">
                {currentChapterTitle ? `《${currentChapterTitle}》` : '长篇记忆'}
              </span>
            </span>
            <button
              type="button"
              onClick={onOpenMemoryDrawer}
              className="shrink-0 flex items-center gap-1 text-brand hover:underline font-medium cursor-pointer"
            >
              <Brain className="w-3 h-3" />
              <span>查看记忆</span>
            </button>
          </div>
        )}

        {/* 本作品另一会话后台创作提示条 */}
        {isWorkRunningElsewhere && workActiveRun && (
          <div className="rounded-lg border border-brand-border/80 bg-brand-soft/75 px-2.5 py-1.5 text-[11px] text-brand flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 min-w-0">
              <Loader2 className="w-3 h-3 animate-spin shrink-0" />
              <span className="truncate">小豹正在另一段对话中后台创作</span>
            </span>
            <button
              type="button"
              onClick={() => jumpToActiveRunSession(workActiveRun)}
              className="shrink-0 font-medium underline hover:opacity-80 cursor-pointer"
            >
              查看进度
            </button>
          </div>
        )}
        {isLegacyFreeRunActive && (
          <div className="rounded-lg border border-line bg-paper/80 px-2.5 py-1.5 text-[11px] text-ink-secondary flex items-center gap-1.5">
            <Loader2 className="w-3 h-3 animate-spin shrink-0 text-ink-muted" />
            <span className="truncate">当前作品有一条旧版自由对话正在收尾，完成后即可正常发起小豹创作</span>
          </div>
        )}
      </div>

      {/* 历史会话折叠列表（仅展示当前模式的历史记录） */}
      {historyOpen && (
        <div className="border-b border-line bg-paper/75 max-h-56 overflow-y-auto divide-y divide-line">
          {modeSessions.length === 0 ? (
            <div className="p-4 text-xs text-center text-ink-muted">
              暂无小豹创作历史记录
            </div>
          ) : (
            modeSessions.map((s) => {
              const isSessionRunning =
                workActiveRun?.sessionId === s.id || Boolean(s.isRunning);
              const pendingDelCount =
                s.id === activeSessionId
                  ? pendingDeletesInCurrentSession.length
                  : s.pendingDeleteCount ?? 0;
              return (
                <div
                  key={s.id}
                  onClick={() => {
                    if (activeSessionIdRef.current === s.id) {
                      setHistoryOpen(false);
                      return;
                    }
                    if (streamingRef.current) {
                      detachCurrentStream();
                    }
                    resetComposerDraft();
                    const activeRun = workActiveRunRef.current;
                    const shouldAttach = Boolean(activeRun && activeRun.sessionId === s.id);
                    if (shouldAttach) {
                      skipNextSessionLoadIdRef.current = s.id;
                    }
                    activeSessionByModeRef.current[s.mode] = s.id;
                    activeSessionIdRef.current = s.id;
                    setActiveSessionId(s.id);
                    applySessionSettings(s);
                    setHistoryOpen(false);
                    if (shouldAttach && activeRun) {
                      void attachToRunRef.current(activeRun);
                    }
                  }}
                  className={`px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs transition cursor-pointer ${
                    s.id === activeSessionId
                      ? 'bg-brand-soft text-brand font-medium'
                      : 'hover:bg-subtle/70'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="truncate">{s.title}</span>
                      {isSessionRunning && (
                        <span className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-brand-soft border border-brand-border/60 text-[10px] text-brand font-medium">
                          <Loader2 className="w-2.5 h-2.5 animate-spin" />
                          创作中
                        </span>
                      )}
                      {pendingDelCount > 0 && (
                        <span className="shrink-0 px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px] font-medium">
                          待确认 {pendingDelCount}
                        </span>
                      )}
                    </div>
                    <div className="text-[10px] text-ink-muted tabular-nums">
                      {new Date(s.updatedAt).toLocaleString('zh-CN', {
                        month: '2-digit',
                        day: '2-digit',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={isSessionRunning}
                    onClick={(e) => {
                      e.stopPropagation();
                      requestDeleteSession(s);
                    }}
                    title={isSessionRunning ? '小豹正在该对话创作中，请先停止后再删除' : '删除对话'}
                    className="text-ink-muted hover:text-red-500 p-1 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* 待确认删除固定快捷条（外置在滚动容器上方，长对话滚到底部也能一眼看到并处理） */}
      {!streaming && pendingDeletesInCurrentSession.length > 0 && (
        <div className="px-3 py-2 border-b border-amber-500/35 bg-amber-500/10 text-[11.5px] text-amber-800 dark:text-amber-200 flex items-center justify-between gap-2 shrink-0">
          <span className="flex items-center gap-1.5 min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-600 dark:text-amber-300" />
            <span className="truncate">
              有 {pendingDeletesInCurrentSession.length} 项删除操作等待你确认
            </span>
          </span>
          <button
            type="button"
            onClick={() => {
              const targetAct = pendingDeletesInCurrentSession[0];
              if (!targetAct) return;
              onRequestDeleteConfirmRef.current?.(
                targetAct,
                async () => {
                  await handleDecideDeleteActionRef.current(targetAct, 'confirm');
                },
                async () => {
                  await handleDecideDeleteActionRef.current(targetAct, 'cancel');
                },
              );
            }}
            className="shrink-0 px-2 py-0.5 rounded-md bg-amber-600 hover:bg-amber-700 text-white text-[11px] font-medium transition cursor-pointer"
          >
            立即处理
          </button>
        </div>
      )}

      {/* 消息滚动流（支持流式期间自由上滑浏览，附左侧丝滑对话锚点条与回到底部悬浮按钮） */}
      <div className="relative flex-1 min-h-0 flex flex-col">
      <ChatTurnAnchorRail
        turns={userTurns}
        activeTurnId={activeTurnId}
        onJumpToTurn={handleJumpToTurn}
      />
      <div
        ref={scrollRef}
        onScroll={handleMessagesScroll}
        onWheel={handleMessagesWheel}
        onTouchStart={handleMessagesTouchStart}
        onTouchMove={handleMessagesTouchMove}
        onTouchEnd={handleMessagesTouchEnd}
        onTouchCancel={handleMessagesTouchEnd}
        onPointerDown={handleMessagesPointerDown}
        onKeyDown={handleMessagesKeyDown}
        style={{ overflowAnchor: 'none' }}
        className={`flex-1 overflow-y-auto py-3.5 pr-3.5 bg-app/55 ${
          userTurns.length >= 2 ? 'pl-6' : 'pl-3.5'
        }`}
      >
        <div ref={scrollContentRef} className="space-y-4">
        {/* 未配置任何模型时的显式指引 */}
        {modelsLoaded && models.length === 0 && (
          <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300 flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
            <span>
              当前还没有可用的写作模型，请联系管理员在「后台配置」添加模型通道后再使用小豹。
            </span>
          </div>
        )}

        {messagesError && activeSessionId && (
          <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-3 py-2.5 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-2">
            <span className="truncate">{messagesError}</span>
            <button
              type="button"
              onClick={() => void loadMessages(activeSessionId)}
              className="shrink-0 px-2 py-0.5 rounded-md border border-red-500/40 bg-paper hover:bg-subtle text-red-600 dark:text-red-300 text-[11px] font-medium cursor-pointer transition"
            >
              重试
            </button>
          </div>
        )}

        {infoBanner && (
          <div className="rounded-xl border border-brand-border bg-brand-soft px-3 py-2 text-[11px] text-brand flex items-center justify-between gap-2">
            <span>{infoBanner}</span>
            <button type="button" onClick={() => setInfoBanner('')} className="cursor-pointer">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {visibleSessionMessages.length === 0 && !messagesError && !streamingMsg && !activeInterruptedDraft && (
          <div className="py-12 px-4 text-center space-y-2">
            <div className="w-11 h-11 mx-auto rounded-2xl bg-ai-soft border border-ai-border text-ai-accent flex items-center justify-center">
              <Bot className="w-5.5 h-5.5" />
            </div>
            <div className="text-sm font-semibold text-ink">
              {mode === 'novel_assistant' ? '你好，我是小豹' : '自由对话'}
            </div>
            <p className="text-xs text-ink-muted">
              {mode === 'novel_assistant'
                ? '自动衔接全书设定与前文'
                : '随时聊脑洞，可 @ 引用资料'}
            </p>
          </div>
        )}

        {visibleSessionMessages
          .filter((msg) => !(streaming && streamingMsg && msg.role === 'assistant' && msg.id === streamingMsg.id))
          .map((msg, msgIndex, visibleList) => {
          const isReasoningCollapsed = collapsedReasoning[msg.id] ?? defaultCollapseReasoning;
          const isMsgCollapsed = collapsedMessages[msg.id] ?? false;
          const isContextExpanded = expandedContextMsg[msg.id] ?? false;
          const isWriteMenuOpen = writeMenuMsgId === msg.id;
          const copiedKeyForMsg =
            copiedId && (copiedId === msg.id || copiedId.startsWith(`${msg.id}-draft-`))
              ? copiedId
              : '';
          return (
            <ChatMessageItem
              key={msg.id}
              msg={msg}
              hasFollowingMessages={msgIndex < visibleList.length - 1}
              isReasoningCollapsed={isReasoningCollapsed}
              isMsgCollapsed={isMsgCollapsed}
              isContextExpanded={isContextExpanded}
              isWriteMenuOpen={isWriteMenuOpen}
              copiedKeyForMsg={copiedKeyForMsg}
              isHighlighted={highlightedTurnId === msg.id}
              streaming={streaming || Boolean(workActiveRun)}
              hasEditorSelection={hasEditorSelection}
              draftTargetMode={draftTargetMode}
              onToggleReasoning={handleToggleReasoning}
              onToggleMessageCollapse={handleToggleMessageCollapse}
              onToggleContextExpand={handleToggleContextExpand}
              onToggleWriteMenu={handleToggleWriteMenu}
              onCloseWriteMenu={handleCloseWriteMenu}
              onCopy={handleCopy}
              onRegenerate={requestRegenerate}
              onTriggerDraftApply={triggerDraftApply}
              onExtractSettings={handleExtractSettingsFromMsg}
              onFeedback={handleFeedback}
              undoingMsgId={undoingMsgId}
              decidingActionId={decidingActionId}
              onUndoMessageActions={handleUndoMessageActions}
              onDecideDeleteAction={handleDecideDeleteAction}
              onNavigateAgentTarget={onNavigateAgentTarget}
              onPreviewImage={openPreviewImage}
            />
          );
        })}

        {/* 正在流式生成中的小豹气泡 */}
        {streamingMsg && (
          <div className="space-y-1.5">
            {streamingMsg.reasoningText && (
              <StreamingThinkingCard
                key={`${streamingMsg.id}-reasoning`}
                reasoningText={streamingMsg.reasoningText}
                hasContent={Boolean(
                  streamingMsg.contentText ||
                    streamingMsg.runningTool ||
                    streamingMsg.agentActions.length > 0,
                )}
              />
            )}
            {(streamingMsg.runningTool || streamingMsg.agentActions.length > 0) && (
              <AgentActionsCard
                actions={streamingMsg.agentActions}
                runningTool={streamingMsg.runningTool}
                isStreaming={true}
                onNavigateTarget={onNavigateAgentTarget}
              />
            )}
            {(streamingMsg.contentText ||
              streamingMsg.retryNotice ||
              (!streamingMsg.reasoningText &&
                !streamingMsg.runningTool &&
                streamingMsg.agentActions.length === 0)) && (
              <div className="rounded-xl border border-brand-border bg-paper px-3.5 py-3 shadow-card space-y-2">
                {streamingMsg.retryNotice && (
                  <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-[11.5px] text-amber-700 dark:text-amber-300 flex items-center gap-1.5">
                    <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
                    <span>{streamingMsg.retryNotice}</span>
                  </div>
                )}
                {!streamingMsg.contentText &&
                !streamingMsg.reasoningText &&
                !streamingMsg.runningTool &&
                streamingMsg.agentActions.length === 0 ? (
                  <StreamingThinkingCard
                    key={`${streamingMsg.id}-waiting`}
                    reasoningText=""
                    hasContent={false}
                  />
                ) : streamingMsg.contentText ? (
                  <AssistantBody
                    rawText={streamingMsg.contentText}
                    isStreaming={true}
                    draftTargetMode={draftTargetMode}
                    hasEditorSelection={hasEditorSelection}
                    copiedId=""
                    onCopy={handleCopy}
                    onTriggerDraftApply={triggerDraftApply}
                  />
                ) : null}
              </div>
            )}
          </div>
        )}

        {/* 中断/异常前未落库的已生成片段保留卡片 */}
        {activeInterruptedDraft && !streaming && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 space-y-2">
            <div className="flex items-start justify-between gap-2 text-[11px] text-amber-700 dark:text-amber-300">
              <span>{activeInterruptedDraft.reason}</span>
              <button
                type="button"
                onClick={() => {
                  if (!activeSessionId) return;
                  setInterruptedDraftsBySession((prev) => {
                    const next = { ...prev };
                    delete next[activeSessionId];
                    return next;
                  });
                }}
                className="shrink-0 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="rounded-lg p-2.5 text-xs leading-relaxed whitespace-pre-wrap max-h-48 overflow-y-auto border border-line bg-paper text-ink">
              {activeInterruptedDraft.text}
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() =>
                  triggerDraftApply(
                    activeInterruptedDraft.text,
                    hasEditorSelection ? 'replace' : 'append',
                    { forcePreview: true },
                  )
                }
                className="px-2.5 py-1 text-[11px] rounded-lg border border-brand-border bg-paper hover:bg-brand-soft text-brand flex items-center gap-1 cursor-pointer transition"
              >
                <FilePlus2 className="w-3 h-3" />
                <span>入稿此段</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const tailSnippet = activeInterruptedDraft.text.slice(-500).trim();
                  void executeStream({
                    prompt: `上一轮生成在以下位置意外中断，请紧接末尾最后一个字继续往下写完剩余内容（不要重复已输出的部分）：\n\n……${tailSnippet}`,
                    mentions: [],
                    attachmentRefs: [],
                  });
                }}
                className="px-2.5 py-1 text-[11px] rounded-lg border border-line-strong bg-paper hover:border-brand hover:text-brand text-ink-secondary flex items-center gap-1 cursor-pointer transition"
              >
                <RefreshCw className="w-3 h-3" />
                <span>接着续写</span>
              </button>
              <button
                type="button"
                onClick={() => void handleCopy(activeInterruptedDraft.streamId, activeInterruptedDraft.text)}
                className="px-2.5 py-1 text-[11px] rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand flex items-center gap-1 cursor-pointer transition"
              >
                {copiedId === activeInterruptedDraft.streamId ? (
                  <>
                    <Check className="w-3 h-3" />
                    <span>已复制</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3 h-3" />
                    <span>复制此段</span>
                  </>
                )}
              </button>
            </div>
          </div>
        )}
        </div>
      </div>

      {showJumpToBottom && (
        <button
          type="button"
          onClick={() => scrollToBottom()}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 z-20 px-3 py-1 rounded-full bg-paper/95 hover:bg-brand-soft text-ink-secondary hover:text-brand border border-line-strong hover:border-brand-border shadow-md text-[11px] font-medium flex items-center gap-1.5 transition cursor-pointer backdrop-blur-xs"
        >
          {streaming && <span className="w-1.5 h-1.5 rounded-full bg-brand animate-pulse" />}
          <span>{streaming ? '回到最新生成' : '回到底部'}</span>
          <ChevronDown className="w-3.5 h-3.5" />
        </button>
      )}
      </div>

      {errorBanner && (
        <div className="mx-3 mb-2 px-3 py-2 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-600 dark:text-red-300 flex items-center justify-between gap-2">
          <span className="break-words">{errorBanner}</span>
          <button type="button" onClick={() => setErrorBanner('')} className="shrink-0 cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 底部输入盒（@ 弹窗锚定在相对输入容器正上方 bottom-full mb-2，绝不遮挡工具栏） */}
      <div
        ref={inputBoxRef}
        className="p-3 border-t border-line bg-surface relative"
      >
        {/* @ 8 类分级引用弹窗 */}
        {mentionOpen && (
          <div className="absolute left-3 right-3 bottom-full mb-2 z-40 rounded-xl border border-line bg-paper text-ink shadow-popover overflow-hidden">
            <div className="px-3.5 py-2.5 border-b border-line flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-semibold">
                {mentionSubType && (
                  <button
                    type="button"
                    onClick={() => {
                      setMentionSubType(null);
                      setMentionSearch('');
                    }}
                    className="text-brand hover:underline mr-1 cursor-pointer"
                  >
                    ← 返回
                  </button>
                )}
                <span>
                  {mentionSubType
                    ? `选择${MENTION_CATEGORIES.find((c) => c.type === mentionSubType)?.label}`
                    : '引用本书资料'}
                </span>
              </div>
              <button type="button" onClick={() => setMentionOpen(false)} className="cursor-pointer">
                <X className="w-4 h-4 text-ink-muted hover:text-ink" />
              </button>
            </div>

            {!mentionSubType ? (
              <div className="p-1.5 max-h-72 overflow-y-auto">
                {MENTION_CATEGORIES.map((cat) => (
                  <button
                    key={cat.type}
                    type="button"
                    onClick={() => {
                      if (!cat.hasSubmenu) {
                        insertMentionChip(
                          cat.type,
                          undefined,
                          cat.type === 'tags' ? '作品标签' : '本书总纲',
                        );
                      } else {
                        setMentionSubType(cat.type);
                        setMentionSearch('');
                      }
                    }}
                    className="w-full px-3 py-2 rounded-lg flex items-center justify-between text-xs hover:bg-brand-soft transition cursor-pointer"
                  >
                    <div className="flex items-center gap-2.5">
                      <span className="text-ai-accent">{cat.icon}</span>
                      <span className="font-medium text-ink">{cat.label}</span>
                    </div>
                    <div className="flex items-center gap-1.5 text-[11px] text-ink-muted tabular-nums">
                      <span>{categoryCountMap[cat.type]}</span>
                      {cat.hasSubmenu && <ChevronRight className="w-3.5 h-3.5" />}
                    </div>
                  </button>
                ))}
              </div>
            ) : (
              <div className="p-2 space-y-2">
                <input
                  type="text"
                  autoFocus
                  value={mentionSearch}
                  onChange={(e) => setMentionSearch(e.target.value)}
                  placeholder="输入关键词快速筛选..."
                  className="w-full px-2.5 py-1.5 text-xs bg-surface border border-line-strong rounded-lg text-ink placeholder:text-ink-muted focus:bg-paper focus:outline-none focus:border-brand"
                />
                <div className="max-h-56 overflow-y-auto divide-y divide-line">
                  {subMentionItems.length === 0 ? (
                    <div className="py-6 text-center text-xs text-ink-muted">暂无可引用条目</div>
                  ) : (
                    subMentionItems.map((item) => (
                      <button
                        key={`${mentionSubType}-${item.id || 'all'}`}
                        type="button"
                        onClick={() =>
                          insertMentionChip(mentionSubType, item.id || undefined, item.label)
                        }
                        className="w-full px-2.5 py-2 text-left rounded-lg flex items-center justify-between gap-2 text-xs hover:bg-brand-soft transition cursor-pointer"
                      >
                        <span className="font-medium text-ink truncate">{item.label}</span>
                        <span className="text-[10.5px] text-ink-muted shrink-0 tabular-nums">{item.sub}</span>
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {attachments.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 mb-2">
            {attachments.map((att) =>
              att.kind === 'image' ? (
                <div
                  key={att.id}
                  className="group relative w-14 h-14 rounded-xl border border-line bg-paper overflow-hidden shrink-0 shadow-xs"
                >
                  <button
                    type="button"
                    onClick={() => openPreviewImage(att)}
                    onPointerEnter={() =>
                      prefetchImageUrl(
                        withCoverVariant(
                          att.url || `/api/chat/attachments/${encodeURIComponent(att.id)}/content`,
                          'preview',
                        ),
                      )
                    }
                    title={`点击查看大图：${att.fileName}`}
                    className="w-full h-full block cursor-pointer"
                  >
                    <img
                      src={withCoverVariant(
                        att.url || `/api/chat/attachments/${encodeURIComponent(att.id)}/content`,
                        'thumb',
                      )}
                      alt={att.fileName}
                      decoding="async"
                      className="w-full h-full object-cover"
                    />
                  </button>
                  <button
                    type="button"
                    aria-label={`移除截图 ${att.fileName}`}
                    onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
                    className="absolute top-0.5 right-0.5 w-5 h-5 rounded-full bg-black/70 hover:bg-red-600 text-white flex items-center justify-center transition cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ) : (
                <span
                  key={att.id}
                  className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-lg border border-line bg-paper text-ink-secondary"
                >
                  <span>📎 {att.fileName}</span>
                  <span className="text-ink-muted tabular-nums">({formatWordCount(att.wordCount)})</span>
                  <button
                    type="button"
                    aria-label={`移除附件 ${att.fileName}`}
                    onClick={() => setAttachments((prev) => prev.filter((a) => a.id !== att.id))}
                    className="text-ink-muted hover:text-red-500 cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ),
            )}
          </div>
        )}

        <div
          onDragEnter={(e) => {
            if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) {
              e.preventDefault();
              dragCounterRef.current += 1;
              setIsDraggingFile(true);
            }
          }}
          onDragOver={(e) => {
            if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
            }
          }}
          onDragLeave={(e) => {
            if (Array.from(e.dataTransfer?.types ?? []).includes('Files')) {
              e.preventDefault();
              dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
              if (dragCounterRef.current === 0) {
                setIsDraggingFile(false);
              }
            }
          }}
          onDragEnd={() => {
            dragCounterRef.current = 0;
            setIsDraggingFile(false);
          }}
          onDrop={(e) => {
            dragCounterRef.current = 0;
            setIsDraggingFile(false);
            const files = Array.from(e.dataTransfer?.files ?? []);
            if (files.length === 0) return;
            e.preventDefault();
            void uploadAttachmentFiles(files);
          }}
          className={`relative rounded-xl border bg-paper shadow-card transition p-2.5 ${
            isDraggingFile
              ? 'border-brand ring-2 ring-brand/25 bg-brand-soft/20'
              : 'border-line-strong focus-within:border-brand focus-within:ring-2 focus-within:ring-brand/15'
          }`}
        >
          {isDraggingFile && (
            <div className="pointer-events-none absolute inset-0 z-10 rounded-xl bg-brand-soft/80 backdrop-blur-[1px] flex items-center justify-center">
              <span className="text-xs font-medium text-brand px-3 py-1.5 rounded-lg bg-paper/90 border border-brand-border shadow-xs">
                松手添加截图或参考文档
              </span>
            </div>
          )}
          {/* 顶部小图标栏 */}
          <div className="flex items-center justify-between mb-1.5 pb-1.5 border-b border-line">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setDraftTemp(temperature);
                  setDraftTempEnabled(temperatureEnabled);
                  setDraftContextTurns(contextTurns);
                  setDraftSendKeyMode(sendKeyMode);
                  setDraftCollapseReasoning(defaultCollapseReasoning);
                  setSettingsTab('params');
                  setSettingsOpen(true);
                }}
                title="AI 对话设置"
                className="p-1.5 rounded-lg text-ink-muted hover:bg-brand-soft hover:text-brand transition cursor-pointer"
              >
                <SlidersHorizontal className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setMentionOpen((v) => !v);
                  setMentionSubType(null);
                  setMentionSearch('');
                }}
                title="引用本书资料（标签/大纲/章节/人物/世界观）"
                className={`p-1.5 rounded-lg transition cursor-pointer ${
                  mentionOpen
                    ? 'bg-brand-soft text-brand'
                    : 'text-ink-muted hover:bg-brand-soft hover:text-brand'
                }`}
              >
                <AtSign className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={uploadingAttachment}
                onClick={() => imageInputRef.current?.click()}
                title="上传截图或图片（PNG/JPG/WebP/GIF，单张最大 10 MB，最多 6 张；也支持直接粘贴或拖拽）"
                aria-label="上传截图或图片"
                className="p-1.5 rounded-lg text-ink-muted hover:bg-brand-soft hover:text-brand disabled:opacity-60 transition cursor-pointer"
              >
                <ImagePlus className="w-3.5 h-3.5" />
              </button>
              <input
                ref={imageInputRef}
                type="file"
                multiple
                accept={IMAGE_UPLOAD_ACCEPT}
                onChange={(e) => void handleUploadAttachment(e)}
                className="hidden"
              />
              <button
                type="button"
                disabled={uploadingAttachment}
                onClick={() => fileInputRef.current?.click()}
                title="上传参考文档或图片（文档最大 20 MB；单张图片最大 10 MB）"
                aria-label="上传参考资料"
                className="p-1.5 rounded-lg text-ink-muted hover:bg-brand-soft hover:text-brand disabled:opacity-60 transition cursor-pointer"
              >
                {uploadingAttachment ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-brand" />
                ) : (
                  <Paperclip className="w-3.5 h-3.5" />
                )}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={`.txt,.md,.markdown,.docx,.doc,.wps,.pdf,.xlsx,.xls,.xlsm,.et,.ods,.csv,.tsv,.pptx,.dps,.rtf,.html,.htm,.json,.xml,${IMAGE_UPLOAD_ACCEPT}`}
                onChange={(e) => void handleUploadAttachment(e)}
                className="hidden"
              />
            </div>
            <span className={`text-[10.5px] tabular-nums ${isOverWordLimit ? 'text-red-500 font-medium' : 'text-ink-muted'}`}>
              {inputWordCount}/{MAX_PROMPT_WORDS} 字
            </span>
          </div>

          {/* Tiptap Mention 输入区 */}
          <div className="xiaobao-input">
            <EditorContent editor={inputEditor} />
          </div>

          {/* 底部轻量双技能芯片 + 极简模型与发送栏 */}
          <div className="mt-1.5 pt-1.5 border-t border-line/60 space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              <CustomSelect
                variant="pill"
                activeTone="brand"
                placement="up"
                align="left"
                minMenuWidth={240}
                maxMenuWidth={300}
                active={Boolean(activeWritingSkill)}
                value={selectedSkillId}
                onChange={handleSelectWritingSkill}
                disabled={streaming}
                placeholder="写作要求"
                ariaLabel="正文写作要求"
                prefix={
                  <BookOpen
                    className={`w-3 h-3 ${activeWritingSkill ? 'text-brand' : 'text-ink-muted'}`}
                  />
                }
                title={
                  activeWritingSkill
                    ? `正文写作要求：${activeWritingSkill.name}${activeWritingSkill.description ? ` — ${activeWritingSkill.description}` : ''}`
                    : '选择正文写作要求（长短篇主笔、沉浸网文等）'
                }
                className="max-w-[calc(50%-3px)]"
                options={[
                  { value: '', label: '不使用（默认）', triggerLabel: '写作要求' },
                  ...writingGroups.flatMap((group) =>
                    group.items.map((s) => ({
                      value: s.id,
                      label: s.name,
                      group: group.label,
                    })),
                  ),
                ]}
              />

              <CustomSelect
                variant="pill"
                activeTone="ai"
                placement="up"
                align="right"
                minMenuWidth={250}
                maxMenuWidth={310}
                active={Boolean(activeStyleSkill)}
                value={selectedStyleSkillId}
                onChange={handleSelectStyleSkill}
                disabled={streaming}
                placeholder="写作风格"
                ariaLabel="写作风格"
                prefix={
                  <Sparkles
                    className={`w-3 h-3 ${activeStyleSkill ? 'text-ai-accent' : 'text-ink-muted'}`}
                  />
                }
                title={
                  activeStyleSkill
                    ? `写作风格：${activeStyleSkill.name}${activeStyleSkill.description ? ` — ${activeStyleSkill.description}` : ''}`
                    : '选择写作风格（去 AI 味、特色文风、情感与节奏等）'
                }
                className="max-w-[calc(50%-3px)]"
                options={[
                  { value: '', label: '不使用（默认）', triggerLabel: '写作风格' },
                  ...styleGroups.flatMap((group) =>
                    group.items.map((s) => ({
                      value: s.id,
                      label: s.name,
                      group: group.label,
                    })),
                  ),
                ]}
              />
            </div>

            <div className="flex items-center justify-between gap-2">
              <CustomSelect
                variant="ghost"
                placement="up"
                align="left"
                minMenuWidth={248}
                maxMenuWidth={320}
                value={selectedModelId}
                onChange={(nextModelId) => {
                  setSelectedModelId(nextModelId);
                  const sid = activeSessionIdRef.current;
                  if (sid) {
                    setSessions((prev) =>
                      prev.map((s) => (s.id === sid ? { ...s, modelConfigId: nextModelId || null } : s)),
                    );
                    void apiFetch<{ session: ChatSessionDTO }>(`/api/chat/sessions/${sid}`, {
                      method: 'PATCH',
                      body: JSON.stringify({ modelConfigId: nextModelId || null }),
                    })
                      .then((res) => {
                        if (mountedRef.current && res.session) {
                          // 仅合并服务端确认的会话配置字段，保留列表中的 hasActiveRun / pendingDeleteCount 等运行态标记
                          setSessions((prev) =>
                            prev.map((s) =>
                              s.id === res.session.id
                                ? {
                                    ...s,
                                    modelConfigId: res.session.modelConfigId,
                                    updatedAt: res.session.updatedAt,
                                  }
                                : s,
                            ),
                          );
                        }
                      })
                      .catch((err) => {
                        if (mountedRef.current) {
                          setErrorBanner(
                            err instanceof Error ? err.message : '保存所选写作模型失败，请重试',
                          );
                        }
                      });
                  }
                }}
                disabled={streaming || models.length === 0}
                placeholder="暂无可用模型"
                ariaLabel="写作模型"
                prefix={<Bot className="w-3.5 h-3.5 text-ink-muted" />}
                title="选择写作模型"
                className="-ml-1 h-7 rounded-lg max-w-[220px] font-medium"
                options={models.map((m) => ({
                  value: m.id,
                  label: m.displayName,
                  badge: m.supportsReasoning ? '思考' : undefined,
                }))}
              />

              {streaming ? (
                <button
                  type="button"
                  disabled={stopping}
                  onClick={() => void handleStop()}
                  className="h-7 px-3 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-60 text-white text-xs font-medium flex items-center gap-1.5 shrink-0 shadow-xs transition cursor-pointer"
                >
                  {stopping ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Square className="w-3 h-3 fill-current" />
                  )}
                  <span>{stopping ? '正在停止…' : '停止'}</span>
                </button>
              ) : isWorkRunningElsewhere && workActiveRun ? (
                <button
                  type="button"
                  onClick={() => jumpToActiveRunSession(workActiveRun)}
                  className="h-7 px-3 rounded-lg bg-brand-soft hover:bg-brand-solid text-brand hover:text-on-brand border border-brand-border text-xs font-medium flex items-center gap-1.5 shrink-0 transition cursor-pointer"
                >
                  <Loader2 className="w-3 h-3 animate-spin" />
                  <span>查看进度</span>
                </button>
              ) : isLegacyFreeRunActive ? (
                <button
                  type="button"
                  disabled
                  className="h-7 px-3 rounded-lg bg-panel-muted text-ink-muted border border-line text-xs font-medium flex items-center gap-1.5 shrink-0 cursor-not-allowed"
                >
                  <Loader2 className="w-3 h-3 animate-spin" />
                  <span>旧任务收尾中…</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={models.length === 0 || isOverWordLimit || waitingUploadsForSend}
                  onClick={() => void handleSend()}
                  className="h-7 px-3 rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand text-xs font-medium flex items-center gap-1.5 shrink-0 shadow-xs disabled:opacity-40 transition cursor-pointer"
                >
                  {waitingUploadsForSend || uploadingAttachment ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Send className="w-3 h-3" />
                  )}
                  <span>{waitingUploadsForSend ? '上传中…' : '发送'}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* AI 对话设置弹窗（对齐极简参考布局，说明收进问号浮层） */}
      {settingsOpen && (
        <ModalPortal>
          <div
            className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
            onClick={() => setSettingsOpen(false)}
          >
            <div
              className="luobi-modal-enter bg-paper text-ink rounded-2xl border border-line shadow-2xl w-full max-w-[420px] max-h-[90vh] overflow-y-auto p-6 space-y-5"
              onClick={(e) => e.stopPropagation()}
            >
            {/* 居中标题 + 右上关闭 */}
            <div className="relative flex items-center justify-center">
              <h3 className="text-[15px] font-semibold">AI 对话设置</h3>
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                className="absolute right-0 text-ink-muted hover:text-ink transition cursor-pointer"
                title="关闭"
              >
                <X className="w-4.5 h-4.5" />
              </button>
            </div>

            {/* 柔雾分段标签：模型参数 | 显示设置 */}
            <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-subtle">
              <button
                type="button"
                onClick={() => setSettingsTab('params')}
                className={`py-1.5 text-xs rounded-lg transition cursor-pointer ${
                  settingsTab === 'params'
                    ? 'bg-paper text-ink font-semibold shadow-xs'
                    : 'text-ink-secondary hover:text-ink font-medium'
                }`}
              >
                模型参数
              </button>
              <button
                type="button"
                onClick={() => setSettingsTab('display')}
                className={`py-1.5 text-xs rounded-lg transition cursor-pointer ${
                  settingsTab === 'display'
                    ? 'bg-paper text-ink font-semibold shadow-xs'
                    : 'text-ink-secondary hover:text-ink font-medium'
                }`}
              >
                显示设置
              </button>
            </div>

            {settingsTab === 'params' ? (
              <div className="space-y-6 pt-1">
                {/* 模型温度 */}
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-medium text-ink">模型温度</span>
                      <div className="relative group inline-flex items-center">
                        <button
                          type="button"
                          aria-label="模型温度说明"
                          className="text-ink-muted hover:text-brand focus:text-brand focus:outline-none cursor-help"
                        >
                          <Info className="w-3.5 h-3.5" />
                        </button>
                        <div className="pointer-events-none opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition duration-150 absolute left-0 bottom-full mb-2 z-50 w-60 rounded-xl bg-[#1b1f2e] text-white/95 text-[11px] leading-relaxed px-3 py-2.5 shadow-xl">
                          模型生成文本的随机程度。值越大，回复内容越富有创意与多样性；设为 0 更严谨贴合设定。日常写作建议 0.7，部分模型不支持调节温度。
                        </div>
                      </div>
                      {activeModel && !activeModel.supportsTemperature ? (
                        <span className="text-[11px] text-ink-muted ml-1">当前模型不支持</span>
                      ) : (
                        draftTempEnabled && (
                          <span className="text-[11px] text-brand font-semibold tabular-nums ml-1">
                            {draftTemp.toFixed(1)}
                          </span>
                        )
                      )}
                    </div>

                    <button
                      type="button"
                      role="switch"
                      aria-checked={draftTempEnabled && (!activeModel || activeModel.supportsTemperature)}
                      disabled={Boolean(activeModel && !activeModel.supportsTemperature)}
                      onClick={() => setDraftTempEnabled((v) => !v)}
                      className={`w-9 h-5 rounded-full transition relative cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                        draftTempEnabled && (!activeModel || activeModel.supportsTemperature)
                          ? 'bg-brand-solid'
                          : 'bg-line-strong'
                      }`}
                    >
                      <span
                        className={`w-4 h-4 rounded-full bg-white absolute top-0.5 transition-all shadow-xs ${
                          draftTempEnabled && (!activeModel || activeModel.supportsTemperature)
                            ? 'left-4.5'
                            : 'left-0.5'
                        }`}
                      />
                    </button>
                  </div>

                  <div
                    className={
                      !draftTempEnabled || (activeModel && !activeModel.supportsTemperature)
                        ? 'opacity-40 pointer-events-none'
                        : ''
                    }
                  >
                    {(() => {
                      const maxTemp = activeModel?.maxTemperature ?? 2;
                      const balancedTemp = Math.min(0.7, maxTemp);
                      const balancedPct = maxTemp > 0 ? (balancedTemp / maxTemp) * 100 : 50;
                      const showBalancedTick = maxTemp > 0.75;
                      const balancedOffsetPx = (8 - (balancedPct / 100) * 16).toFixed(2);
                      return (
                        <>
                          <input
                            type="range"
                            min={0}
                            max={maxTemp}
                            step={0.1}
                            disabled={
                              !draftTempEnabled ||
                              Boolean(activeModel && !activeModel.supportsTemperature)
                            }
                            value={Math.min(draftTemp, maxTemp)}
                            onChange={(e) => setDraftTemp(Number(e.target.value))}
                            className="w-full accent-brand cursor-pointer"
                          />
                          <div className="relative h-8 text-[11px] text-ink-secondary tabular-nums mt-1">
                            <div className="absolute left-0 top-0 flex flex-col items-start leading-tight">
                              <span>0</span>
                              <span className="text-[10px] text-ink-muted">稳定</span>
                            </div>
                            {showBalancedTick && (
                              <div
                                style={{
                                  left: `calc(${balancedPct}% + ${balancedOffsetPx}px)`,
                                }}
                                className="absolute top-0 -translate-x-1/2 flex flex-col items-center leading-tight"
                              >
                                <span>{balancedTemp.toFixed(1)}</span>
                                <span className="text-[10px] text-ink-muted">平衡</span>
                              </div>
                            )}
                            <div className="absolute right-0 top-0 flex flex-col items-end leading-tight">
                              <span>{maxTemp.toFixed(1)}</span>
                              <span className="text-[10px] text-ink-muted">创意</span>
                            </div>
                          </div>
                        </>
                      );
                    })()}
                  </div>
                </div>

                {/* AI 上下文 */}
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-medium text-ink">AI 上下文</span>
                      <div className="relative group inline-flex items-center">
                        <button
                          type="button"
                          aria-label="AI 上下文说明"
                          className="text-ink-muted hover:text-brand focus:text-brand focus:outline-none cursor-help"
                        >
                          <Info className="w-3.5 h-3.5" />
                        </button>
                        <div className="pointer-events-none opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition duration-150 absolute left-0 bottom-full mb-2 z-50 w-60 rounded-xl bg-[#1b1f2e] text-white/95 text-[11px] leading-relaxed px-3 py-2.5 shadow-xl">
                          小豹回复时参考的近期历史对话轮数。数值越大上下文越连贯，最右侧为「不限」（最多携带 100 轮）。
                        </div>
                      </div>
                    </div>
                    <span className="text-[11px] text-brand font-semibold tabular-nums">
                      {draftContextTurns >= 100 ? '不限' : `${draftContextTurns} 轮`}
                    </span>
                  </div>

                  <div>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={5}
                      value={draftContextTurns}
                      onChange={(e) => setDraftContextTurns(Number(e.target.value))}
                      className="w-full accent-brand cursor-pointer"
                    />
                    <div className="relative h-4 text-[11px] text-ink-secondary tabular-nums mt-1">
                      <span className="absolute left-0 top-0">0</span>
                      <span
                        style={{ left: 'calc(25% + 4px)' }}
                        className="absolute top-0 -translate-x-1/2"
                      >
                        25
                      </span>
                      <span
                        style={{ left: '50%' }}
                        className="absolute top-0 -translate-x-1/2"
                      >
                        50
                      </span>
                      <span
                        style={{ left: 'calc(75% - 4px)' }}
                        className="absolute top-0 -translate-x-1/2"
                      >
                        75
                      </span>
                      <span className="absolute right-0 top-0">不限</span>
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-5 pt-1">
                <div className="space-y-2">
                  <div className="text-xs font-medium text-ink">发送消息快捷键</div>
                  <div className="grid grid-cols-1 gap-1.5">
                    {([
                      ['enter', 'Enter 发送', 'Shift + Enter 换行'],
                      ['shift_enter', 'Shift + Enter 发送', 'Enter 换行'],
                      ['ctrl_enter', 'Ctrl / ⌘ + Enter 发送', 'Enter 换行'],
                    ] as const).map(([val, title, sub]) => (
                      <button
                        key={val}
                        type="button"
                        onClick={() => setDraftSendKeyMode(val)}
                        className={`w-full px-3 py-2 rounded-xl border text-left flex items-center justify-between transition cursor-pointer ${
                          draftSendKeyMode === val
                            ? 'bg-brand-soft border-brand-border text-brand font-medium'
                            : 'bg-surface border-line text-ink-secondary hover:border-brand-border'
                        }`}
                      >
                        <span className="text-xs">{title}</span>
                        <span className="text-[10.5px] text-ink-muted">{sub}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <label className="flex items-center justify-between gap-3 cursor-pointer pt-1">
                  <span className="text-xs font-medium text-ink">默认折叠思考过程</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={draftCollapseReasoning}
                    onClick={() => setDraftCollapseReasoning((v) => !v)}
                    className={`w-9 h-5 rounded-full transition relative cursor-pointer ${
                      draftCollapseReasoning ? 'bg-brand-solid' : 'bg-line-strong'
                    }`}
                  >
                    <span
                      className={`w-4 h-4 rounded-full bg-white absolute top-0.5 transition-all shadow-xs ${
                        draftCollapseReasoning ? 'left-4.5' : 'left-0.5'
                      }`}
                    />
                  </button>
                </label>
              </div>
            )}

            <div className="flex items-center justify-center gap-3 pt-2">
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                className="px-5 py-2 text-xs font-medium rounded-lg bg-subtle hover:bg-line text-ink-secondary transition cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={async () => {
                  const clampedTemp = Math.min(draftTemp, activeModel?.maxTemperature ?? 2);
                  setTemperature(clampedTemp);
                  setTemperatureEnabled(draftTempEnabled);
                  setContextTurns(draftContextTurns);
                  setSendKeyMode(draftSendKeyMode);
                  setDefaultCollapseReasoning(draftCollapseReasoning);
                  try {
                    localStorage.setItem(SEND_KEY_STORAGE, draftSendKeyMode);
                    localStorage.setItem(
                      COLLAPSE_REASONING_STORAGE,
                      draftCollapseReasoning ? 'true' : 'false',
                    );
                  } catch {
                    // 忽略
                  }
                  const sid = activeSessionIdRef.current;
                  if (sid) {
                    try {
                      const res = await apiFetch<{ session: ChatSessionDTO }>(
                        `/api/chat/sessions/${sid}`,
                        {
                          method: 'PATCH',
                          body: JSON.stringify({
                            temperature: clampedTemp,
                            temperatureEnabled: draftTempEnabled,
                            contextTurns: draftContextTurns,
                          }),
                        },
                      );
                      if (mountedRef.current && res.session) {
                        // 仅合并服务端确认的参数字段，保留 hasActiveRun / pendingDeleteCount 等列表运行态标记
                        setSessions((prev) =>
                          prev.map((s) =>
                            s.id === res.session.id
                              ? {
                                  ...s,
                                  temperature: res.session.temperature,
                                  temperatureEnabled: res.session.temperatureEnabled,
                                  contextTurns: res.session.contextTurns,
                                  updatedAt: res.session.updatedAt,
                                }
                              : s,
                          ),
                        );
                      }
                    } catch (err) {
                      if (mountedRef.current) {
                        setErrorBanner(
                          err instanceof Error ? err.message : '保存高级参数失败，请稍后重试',
                        );
                      }
                      return;
                    }
                  }
                  setSettingsOpen(false);
                }}
                className="px-5 py-2 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand transition cursor-pointer shadow-xs"
              >
                保存设置
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {/* 入稿内容筛选与确认弹窗（审稿/多段修改/手动预览时弹出，避免把多余对话写进稿件） */}
      {draftModal && (
        <ModalPortal>
          <div
            className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
            onClick={() => !draftModal.submitting && setDraftModal(null)}
          >
            <div
              className="luobi-modal-enter bg-paper text-ink rounded-2xl border border-line shadow-2xl w-full max-w-2xl max-h-[86vh] flex flex-col overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-line">
              <div className="flex items-center gap-2 min-w-0">
                <h3 className="text-sm font-semibold text-ink truncate">确认入稿内容</h3>
                {editorTargetLabel && (
                  <span className="text-[11px] px-2 py-0.5 rounded-md bg-brand-soft text-brand shrink-0">
                    写入：{draftModal.action === 'new_chapter' ? '新章节' : editorTargetLabel}
                  </span>
                )}
              </div>
              <button
                type="button"
                disabled={draftModal.submitting}
                onClick={() => setDraftModal(null)}
                className="p-1 rounded-lg text-ink-muted hover:text-ink hover:bg-subtle transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-3 flex-1">
              {draftModal.extracted.looksLikeCommentaryOnly ? (
                <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200 leading-relaxed">
                  这条回复主要是审稿或分析说明，未识别到独立成段的纯净正文。已为你去掉前后寒暄，请在下方只保留真正需要写入的内容后再确认。
                </div>
              ) : draftModal.extracted.strippedNoise ? (
                <div className="rounded-xl border border-brand-border/60 bg-brand-soft/40 px-3 py-2 text-xs text-ink-secondary leading-relaxed">
                  已自动过滤审稿清单与多余对话说明，仅保留可写入的正文片段，你也可以直接修改后再入稿。
                </div>
              ) : null}

              {draftModal.extracted.blocks.length > 1 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] text-ink-muted">勾选需要入稿的片段：</div>
                  <div className="flex flex-wrap gap-1.5">
                    {draftModal.extracted.blocks.map((block, idx) => {
                      const checked = draftModal.selectedBlockIndices.includes(idx);
                      return (
                        <button
                          key={`${block.label}-${idx}`}
                          type="button"
                          onClick={() => {
                            setDraftModal((prev) => {
                              if (!prev) return null;
                              const nextIndices = checked
                                ? prev.selectedBlockIndices.filter((i) => i !== idx)
                                : [...prev.selectedBlockIndices, idx].sort((a, b) => a - b);
                              const nextText = nextIndices
                                .map((i) => prev.extracted.blocks[i]?.text || '')
                                .filter(Boolean)
                                .join('\n\n');
                              return {
                                ...prev,
                                selectedBlockIndices: nextIndices,
                                editedText: nextText,
                                usingRaw: false,
                              };
                            });
                          }}
                          className={`px-2.5 py-1 rounded-lg text-[11px] border transition cursor-pointer flex items-center gap-1 max-w-full ${
                            checked
                              ? 'border-brand bg-brand-soft text-brand font-medium'
                              : 'border-line bg-surface text-ink-secondary hover:border-line-strong'
                          }`}
                        >
                          {checked && <Check className="w-3 h-3 shrink-0" />}
                          <span className="truncate max-w-[240px]">{block.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] text-ink-muted">
                  <span className="tabular-nums">
                    即将写入 {formatWordCount(countNovelWords(draftModal.editedText))}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setDraftModal((prev) => {
                        if (!prev) return null;
                        if (prev.usingRaw) {
                          const nextText = prev.selectedBlockIndices
                            .map((i) => prev.extracted.blocks[i]?.text || '')
                            .filter(Boolean)
                            .join('\n\n');
                          return {
                            ...prev,
                            editedText: nextText || prev.extracted.text,
                            usingRaw: false,
                          };
                        }
                        return {
                          ...prev,
                          editedText: prev.rawText.trim(),
                          usingRaw: true,
                        };
                      })
                    }
                    className="text-brand hover:underline cursor-pointer"
                  >
                    {draftModal.usingRaw ? '恢复智能提取内容' : '查看完整原回复'}
                  </button>
                </div>
                <textarea
                  value={draftModal.editedText}
                  onChange={(e) =>
                    setDraftModal((prev) => (prev ? { ...prev, editedText: e.target.value } : null))
                  }
                  rows={12}
                  placeholder="在这里删改或调整准备写入编辑区的内容..."
                  className="w-full rounded-xl border border-line-strong bg-surface px-3.5 py-3 text-[13px] leading-[1.8] text-ink focus:outline-none focus:border-brand resize-y"
                />
              </div>

              {/* 写入方式切换 */}
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                <span className="text-[11px] text-ink-muted mr-1">写入方式：</span>
                {(
                  [
                    { id: 'append', label: '追加到当前文末' },
                    { id: 'insert', label: '插入到光标位置' },
                    { id: 'replace', label: '对比替换选中段落' },
                    { id: 'new_chapter', label: '存为新章节' },
                  ] as Array<{ id: DraftApplyAction; label: string }>
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() =>
                      setDraftModal((prev) => (prev ? { ...prev, action: opt.id } : null))
                    }
                    className={`px-2.5 py-1 rounded-lg text-[11px] border transition cursor-pointer ${
                      draftModal.action === opt.id
                        ? 'border-brand bg-brand-soft text-brand font-medium'
                        : 'border-line bg-paper text-ink-secondary hover:border-line-strong'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 px-5 py-3.5 border-t border-line bg-surface">
              <button
                type="button"
                disabled={draftModal.submitting}
                onClick={() => setDraftModal(null)}
                className="px-4 py-1.5 text-xs rounded-lg border border-line-strong text-ink-secondary hover:bg-subtle transition cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                disabled={draftModal.submitting || !draftModal.editedText.trim()}
                onClick={async () => {
                  if (!draftModal || !draftModal.editedText.trim()) return;
                  setDraftModal((prev) => (prev ? { ...prev, submitting: true } : null));
                  try {
                    await executeDraftAction(draftModal.action, draftModal.editedText, {
                      strippedNoise: !draftModal.usingRaw && draftModal.extracted.strippedNoise,
                    });
                    setDraftModal(null);
                  } finally {
                    setDraftModal((prev) => (prev ? { ...prev, submitting: false } : null));
                  }
                }}
                className="px-5 py-1.5 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand disabled:opacity-50 transition cursor-pointer shadow-xs"
              >
                {draftModal.submitting ? '写入中...' : '确认入稿'}
              </button>
            </div>
          </div>
        </div>
        </ModalPortal>
      )}

      {previewImage && (
        <ModalPortal>
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`图片预览：${previewImage.fileName}`}
            className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-4"
            onClick={closePreviewImage}
          >
            <div
              className="relative max-w-[92vw] max-h-[90vh] flex flex-col items-center gap-2.5"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="w-full flex items-center justify-between gap-4 text-white/90 text-xs px-1">
                <span className="truncate max-w-[70vw]">
                  {previewImage.fileName}
                  {previewImage.width && previewImage.height
                    ? ` · ${previewImage.width}×${previewImage.height}`
                    : ''}
                </span>
                <button
                  ref={previewCloseBtnRef}
                  type="button"
                  aria-label="关闭大图预览"
                  onClick={closePreviewImage}
                  className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white transition cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <img
                src={withCoverVariant(
                  previewImage.url ||
                    `/api/chat/attachments/${encodeURIComponent(previewImage.id)}/content`,
                  'preview',
                )}
                alt={previewImage.fileName}
                fetchPriority="high"
                decoding="async"
                className="max-w-[92vw] max-h-[82vh] object-contain rounded-xl border border-white/15 bg-black/40 shadow-2xl"
              />
            </div>
          </div>
        </ModalPortal>
      )}

      <DialogModal config={dialog} onClose={() => setDialog(null)} />
    </div>
  );
  }),
);
