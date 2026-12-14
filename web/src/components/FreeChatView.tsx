import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AtSign,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Globe,
  History,
  Image as ImageIcon,
  Lightbulb,
  Loader2,
  MessageSquare,
  Paperclip,
  Plus,
  RefreshCw,
  Send,
  SlidersHorizontal,
  Square,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AttachmentRef,
  FreeChatMessageDTO,
  FreeChatSessionDTO,
  MentionRef,
  PublicModelDTO,
  WebSearchSourceDTO,
  WebSearchStatusDTO,
  WorkDetailDTO,
  WorkSummaryDTO,
} from '@luobi/shared';
import {
  ApiError,
  apiFetch,
  createFreeChatSession,
  deleteFreeChatAttachment,
  deleteFreeChatSession,
  getFreeWebSearchStatus,
  isAbortError,
  listFreeChatMessages,
  listFreeChatSessions,
  setFreeChatFeedback,
  streamFreeChat,
  updateFreeChatSession,
  uploadFreeChatAttachment,
} from '../lib/api';
import { useAppVersion } from '../stores/version';
import { CustomSelect } from './CustomSelect';
import { ModalPortal } from './ModalPortal';

const LAST_INSPIRATION_WORK_KEY = 'luobi_free_chat_last_inspiration_work_id';
const MAX_ATTACHMENTS_PER_MESSAGE = 10;
const MAX_IMAGES_PER_MESSAGE = 6;
const MAX_INSPIRATION_TITLE_LEN = 120;
const DOC_UPLOAD_ACCEPT =
  '.txt,.md,.markdown,.docx,.doc,.wps,.pdf,.xlsx,.xls,.xlsm,.et,.ods,.csv,.tsv,.pptx,.dps,.rtf,.html,.htm,.json,.xml';

function isImageFileCandidate(file: File): boolean {
  if (file.type && file.type.toLowerCase().startsWith('image/')) return true;
  return /\.(png|jpe?g|webp|gif)$/i.test(file.name);
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function buildInspirationTitle(userPrompt: string, assistantText: string): string {
  const seed = (userPrompt || assistantText)
    .replace(/[#*`>\-\s]+/g, ' ')
    .trim();
  if (!seed) return '自由对话灵感';
  return seed.length > 28 ? `${seed.slice(0, 28)}…` : seed;
}

function resolveModelId(
  preferredId: string | null | undefined,
  models: PublicModelDTO[],
): string {
  if (preferredId && models.some((m) => m.id === preferredId)) {
    return preferredId;
  }
  const def = models.find((m) => m.isDefaultChat) ?? models[0];
  return def?.id ?? '';
}

/** 轻量安全的纯文本段落与粗体/代码行内渲染，不引入 dangerouslySetInnerHTML */
function renderFormattedLine(line: string, lineKey: string) {
  const tokens = line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return (
    <React.Fragment key={lineKey}>
      {tokens.map((part, idx) => {
        if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
          return (
            <strong key={idx} className="font-semibold text-ink">
              {part.slice(2, -2)}
            </strong>
          );
        }
        if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
          return (
            <code
              key={idx}
              className="px-1 py-0.5 rounded bg-paper border border-line text-[12px] font-mono text-ink"
            >
              {part.slice(1, -1)}
            </code>
          );
        }
        return <React.Fragment key={idx}>{part}</React.Fragment>;
      })}
    </React.Fragment>
  );
}

const MessageContent = React.memo(function MessageContent({ text }: { text: string }) {
  const lines = text.split('\n');
  return (
    <div className="space-y-1.5 text-[13.5px] leading-relaxed text-ink whitespace-pre-wrap break-words">
      {lines.map((line, i) => {
        const trimmed = line.trim();
        if (!trimmed) return <div key={i} className="h-1.5" />;
        const headingMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
        if (headingMatch) {
          return (
            <div key={i} className="font-semibold text-ink pt-1">
              {renderFormattedLine(headingMatch[2]!, `h-${i}`)}
            </div>
          );
        }
        return <div key={i}>{renderFormattedLine(line, `l-${i}`)}</div>;
      })}
    </div>
  );
});

function SourcesCard({ sources }: { sources: WebSearchSourceDTO[] }) {
  const [open, setOpen] = useState(false);
  const validSources = useMemo(
    () => sources.filter((s) => isSafeHttpUrl(s.url)),
    [sources],
  );
  if (validSources.length === 0) return null;

  return (
    <div className="mt-2.5 rounded-xl border border-line bg-paper/70 overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full px-3 py-2 flex items-center justify-between text-xs text-ink-secondary hover:text-ink transition cursor-pointer"
      >
        <span className="flex items-center gap-1.5 font-medium">
          <Globe className="w-3.5 h-3.5 text-brand" />
          <span>参考来源（{validSources.length}）</span>
        </span>
        {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
      </button>
      {open && (
        <div className="px-3 pb-2.5 space-y-1.5 border-t border-line/70 pt-2">
          {validSources.map((src, idx) => (
            <a
              key={`${src.url}-${idx}`}
              href={src.url}
              target="_blank"
              rel="noopener noreferrer"
              className="block p-2 rounded-lg bg-surface border border-line/80 hover:border-brand-border transition group"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="text-xs font-medium text-ink group-hover:text-brand line-clamp-1">
                  [{idx + 1}] {src.title || src.siteName || src.url}
                </div>
                <ExternalLink className="w-3 h-3 text-ink-muted shrink-0 mt-0.5" />
              </div>
              <div className="text-[11px] text-ink-muted mt-0.5 flex items-center gap-2">
                <span>{src.siteName}</span>
                {src.publishedAt && <span>· {src.publishedAt}</span>}
              </div>
              {src.snippet && (
                <p className="text-[11.5px] text-ink-secondary mt-1 line-clamp-2 leading-relaxed">
                  {src.snippet}
                </p>
              )}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

interface FreeChatViewProps {
  /** page：全局独立一级页面；drawer：工作台右侧面板内嵌视图 */
  variant: 'page' | 'drawer';
  /** 嵌入工作台右侧双 Tab 面板时为 true，顶部直接与「小豹创作」对齐为「新对话 / 历史」按钮行 */
  embeddedInPanel?: boolean;
  /** 书内传入当前作品，支持按需 @ 引用与一键直存本书灵感；全局页不传 */
  contextWork?: WorkDetailDTO | null;
  onCloseDrawer?: () => void;
  onInspirationSaved?: (workId: string, workTitle: string) => void;
  onStreamingChange?: (streaming: boolean) => void;
}

export function FreeChatView({
  variant,
  embeddedInPanel = false,
  contextWork = null,
  onCloseDrawer,
  onInspirationSaved,
  onStreamingChange,
}: FreeChatViewProps) {
  const { registerBeforeUpdateHook } = useAppVersion();

  const [sessions, setSessions] = useState<FreeChatSessionDTO[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<FreeChatMessageDTO[]>([]);
  const [models, setModels] = useState<PublicModelDTO[]>([]);
  const [selectedModelId, setSelectedModelId] = useState<string>('');
  const [webSearchStatus, setWebSearchStatus] = useState<WebSearchStatusDTO | null>(null);
  const [webSearchEnabled, setWebSearchEnabled] = useState(false);
  const [contextTurns, setContextTurns] = useState(12);
  const [temperature, setTemperature] = useState<number | null>(null);

  const [loadingInit, setLoadingInit] = useState(true);
  const [loadingMsgs, setLoadingMsgs] = useState(false);
  const [creatingSession, setCreatingSession] = useState(false);
  const [recoverablePrompt, setRecoverablePrompt] = useState<{
    text: string;
    mentions: MentionRef[];
    attachments: AttachmentRef[];
  } | null>(null);
  // 窄屏默认收起左侧历史栏，防止 375px 视口下挤压主输入区
  const [isNarrow, setIsNarrow] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 1024 : false,
  );
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    variant === 'page' && (typeof window === 'undefined' ? true : window.innerWidth >= 1024),
  );
  const [historyOpen, setHistoryOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionFilter, setMentionFilter] = useState('');

  const [inputText, setInputText] = useState('');
  const [mentions, setMentions] = useState<MentionRef[]>([]);
  const [attachments, setAttachments] = useState<AttachmentRef[]>([]);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [isDraggingFile, setIsDraggingFile] = useState(false);

  const [streaming, setStreaming] = useState(false);
  const [streamingMsg, setStreamingMsg] = useState<{
    id: string;
    reasoningText: string;
    contentText: string;
    modelDisplayName: string;
    sources: WebSearchSourceDTO[];
  } | null>(null);
  const [searchBanner, setSearchBanner] = useState<string>('');
  const [errorBanner, setErrorBanner] = useState<string>('');
  const [toastMsg, setToastMsg] = useState<string>('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [savingInspirationId, setSavingInspirationId] = useState<string | null>(null);
  const [expandedReasoning, setExpandedReasoning] = useState<Record<string, boolean>>({});

  // 全局页存灵感选书弹窗
  const [pickWorkModal, setPickWorkModal] = useState<{
    messageId: string;
    title: string;
    content: string;
    error?: string;
  } | null>(null);
  const [availableWorks, setAvailableWorks] = useState<WorkSummaryDTO[]>([]);
  const [loadingWorks, setLoadingWorks] = useState(false);
  const [pickedWorkId, setPickedWorkId] = useState<string>(() => {
    try {
      return localStorage.getItem(LAST_INSPIRATION_WORK_KEY) || '';
    } catch {
      return '';
    }
  });

  // 严谨状态与竞态守卫 ref
  const mountedRef = useRef(true);
  const modelsRef = useRef<PublicModelDTO[]>([]);
  modelsRef.current = models;
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const streamingRef = useRef(false);
  streamingRef.current = streaming;
  const inputTextRef = useRef('');
  inputTextRef.current = inputText;
  const attachmentsRef = useRef<AttachmentRef[]>([]);
  attachmentsRef.current = attachments;
  const uploadingCountRef = useRef(0);
  uploadingCountRef.current = uploadingCount;
  const creatingSessionRef = useRef(false);
  creatingSessionRef.current = creatingSession;
  const messagesRef = useRef<FreeChatMessageDTO[]>([]);
  messagesRef.current = messages;
  const inputVersionRef = useRef(0);

  /** 会话切换/新建/删会话/卸载单调递增序号：让一切过期的加载、上传、流事件、回读自然失效 */
  const sessionEpochRef = useRef(0);
  const msgLoadSeqRef = useRef(0);
  const activeStreamIdRef = useRef<number | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  const stopInPlaceRef = useRef(false);
  const msgLoadAbortRef = useRef<AbortController | null>(null);
  const ensureSessionPromiseRef = useRef<{ epoch: number; promise: Promise<string> } | null>(null);
  const sessionPatchSeqMapRef = useRef<Map<string, number>>(new Map());
  const inFlightUploadRef = useRef({ total: 0, images: 0 });
  const unsubmittedAttachmentIdsRef = useRef<Set<string>>(new Set());
  const worksLoadSeqRef = useRef(0);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const docInputRef = useRef<HTMLInputElement | null>(null);
  const imgInputRef = useRef<HTMLInputElement | null>(null);
  const dragCounterRef = useRef(0);
  const toastTimerRef = useRef<number | null>(null);

  const uploading = uploadingCount > 0;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => {
      const narrow = window.innerWidth < 1024;
      setIsNarrow(narrow);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const showNotice = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToastMsg('');
      toastTimerRef.current = null;
    }, 3200);
  }, []);

  useEffect(() => {
    onStreamingChange?.(streaming);
  }, [streaming, onStreamingChange]);

  // 注册版本更新前保护钩子：自由对话正在生成时弹出“先等它写完 / 中断并更新”，防止误刷新丢失回答
  useEffect(() => {
    return registerBeforeUpdateHook(async ({ allowWhileStreaming }) => {
      if (!streamingRef.current) return { ok: true };
      if (!allowWhileStreaming) {
        return {
          ok: false,
          reason: 'streaming',
          message: '自由对话正在生成回答，立即更新会中断本次回复。建议等回答完成后再更新，或直接中断更新。',
        };
      }
      stopInPlaceRef.current = false;
      streamAbortRef.current?.abort();
      return { ok: true };
    });
  }, [registerBeforeUpdateHook]);

  const cleanupUnsubmittedAttachments = useCallback(() => {
    if (unsubmittedAttachmentIdsRef.current.size === 0) return;
    const ids = Array.from(unsubmittedAttachmentIdsRef.current);
    unsubmittedAttachmentIdsRef.current.clear();
    for (const id of ids) {
      void deleteFreeChatAttachment(id).catch(() => {});
    }
  }, []);

  const sessionsRef = useRef<FreeChatSessionDTO[]>([]);
  sessionsRef.current = sessions;
  const messageScrollRef = useRef<HTMLDivElement | null>(null);
  const autoStickBottomRef = useRef(true);
  const sliderPatchTimerRef = useRef<number | null>(null);
  const pendingSliderPatchRef = useRef<{
    sessionId: string;
    patch: Partial<{ contextTurns: number; temperature: number | null }>;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (sliderPatchTimerRef.current !== null) {
        window.clearTimeout(sliderPatchTimerRef.current);
        sliderPatchTimerRef.current = null;
      }
      sessionEpochRef.current += 1;
      msgLoadSeqRef.current += 1;
      activeStreamIdRef.current = null;
      streamAbortRef.current?.abort();
      msgLoadAbortRef.current?.abort();
      cleanupUnsubmittedAttachments();
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, [cleanupUnsubmittedAttachments]);

  const handleMessageListScroll = useCallback(() => {
    const el = messageScrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    autoStickBottomRef.current = dist <= 72;
  }, []);

  useEffect(() => {
    if (!autoStickBottomRef.current) return;
    const el = messageScrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    } else {
      messagesEndRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' });
    }
  }, [messages.length, streamingMsg?.contentText, searchBanner]);

  /** 统一恢复某个会话的全部设置（用 ?? 严格保留 0 轮，无可用模型时回退默认） */
  const applySessionSettings = useCallback(
    (sess: FreeChatSessionDTO | null, modelList: PublicModelDTO[]) => {
      if (sess) {
        setSelectedModelId(resolveModelId(sess.modelConfigId, modelList));
        setWebSearchEnabled(Boolean(sess.webSearchEnabled));
        setContextTurns(sess.contextTurns ?? 12);
        setTemperature(sess.temperature ?? null);
      } else {
        setSelectedModelId(resolveModelId(null, modelList));
        setWebSearchEnabled(false);
        setContextTurns(12);
        setTemperature(null);
      }
    },
    [],
  );

  const loadMessagesForEpoch = useCallback(async (sessionId: string, epoch: number) => {
    msgLoadAbortRef.current?.abort();
    const ctrl = new AbortController();
    msgLoadAbortRef.current = ctrl;
    const reqSeq = ++msgLoadSeqRef.current;
    setLoadingMsgs(true);
    try {
      const res = await listFreeChatMessages(sessionId, ctrl.signal);
      if (
        !mountedRef.current ||
        ctrl.signal.aborted ||
        sessionEpochRef.current !== epoch ||
        activeSessionIdRef.current !== sessionId ||
        msgLoadSeqRef.current !== reqSeq
      ) {
        return;
      }
      setMessages(res.messages);
    } catch (err) {
      if (
        !mountedRef.current ||
        isAbortError(err) ||
        sessionEpochRef.current !== epoch ||
        msgLoadSeqRef.current !== reqSeq
      ) {
        return;
      }
      setErrorBanner(err instanceof Error ? err.message : '加载对话记录失败');
    } finally {
      if (mountedRef.current && msgLoadSeqRef.current === reqSeq) {
        setLoadingMsgs(false);
      }
    }
  }, []);

  /** 切换/重置会话前推进 epoch，立即失效并中止一切旧会话在途流、消息拉取、待建会话并回收未发送附件 */
  const resetToEpoch = useCallback(() => {
    const nextEpoch = ++sessionEpochRef.current;
    msgLoadSeqRef.current += 1;
    stopInPlaceRef.current = false;
    activeStreamIdRef.current = null;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    msgLoadAbortRef.current?.abort();
    msgLoadAbortRef.current = null;
    ensureSessionPromiseRef.current = null;
    inFlightUploadRef.current = { total: 0, images: 0 };
    dragCounterRef.current = 0;
    setIsDraggingFile(false);
    cleanupUnsubmittedAttachments();
    inputVersionRef.current += 1;
    setCreatingSession(false);
    creatingSessionRef.current = false;
    setLoadingMsgs(false);
    setStreaming(false);
    setStreamingMsg(null);
    setSearchBanner('');
    setErrorBanner('');
    setRecoverablePrompt(null);
    setInputText('');
    setMentions([]);
    setAttachments([]);
    setUploadingCount(0);
    setMentionOpen(false);
    setHistoryOpen(false);
    return nextEpoch;
  }, [cleanupUnsubmittedAttachments]);

  // 初始化：使用公开模型接口 /api/models，基础数据就绪后立即结束 loadingInit，避免切换会话卡死加载态
  useEffect(() => {
    const controller = new AbortController();
    const initEpoch = ++sessionEpochRef.current;
    (async () => {
      setLoadingInit(true);
      try {
        const [modelsRes, statusRes, sessRes] = await Promise.all([
          apiFetch<{ models: PublicModelDTO[] }>('/api/models', { signal: controller.signal }),
          getFreeWebSearchStatus(controller.signal).catch(() => null),
          listFreeChatSessions(controller.signal),
        ]);
        if (!mountedRef.current || controller.signal.aborted) {
          return;
        }

        setModels(modelsRes.models);
        modelsRef.current = modelsRes.models;
        setWebSearchStatus(statusRes);
        setSessions(sessRes.sessions);
        // 基础数据就绪即结束初始化态，后续会话消息加载交由 loadingMsgs 独立管理
        setLoadingInit(false);

        if (sessionEpochRef.current !== initEpoch) {
          return;
        }
        if (sessRes.sessions.length > 0) {
          const first = sessRes.sessions[0]!;
          activeSessionIdRef.current = first.id;
          setActiveSessionId(first.id);
          applySessionSettings(first, modelsRes.models);
          await loadMessagesForEpoch(first.id, initEpoch);
        } else {
          activeSessionIdRef.current = null;
          setActiveSessionId(null);
          applySessionSettings(null, modelsRes.models);
        }
      } catch (err) {
        if (!mountedRef.current || isAbortError(err)) return;
        if (sessionEpochRef.current === initEpoch) {
          setErrorBanner(err instanceof Error ? err.message : '初始化自由对话失败');
        }
      } finally {
        if (mountedRef.current) {
          setLoadingInit(false);
        }
      }
    })();
    return () => controller.abort();
  }, [applySessionSettings, loadMessagesForEpoch]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );

  const canUseWebSearch = Boolean(webSearchStatus?.enabled && webSearchStatus?.configured);

  /** 按会话维度乐观更新并有序持久化设置：切走后仍保留该会话最新回执，不覆盖其他会话当前控件 */
  const persistSessionPatch = useCallback(
    async (
      patch: Partial<{
        modelConfigId: string | null;
        webSearchEnabled: boolean;
        contextTurns: number;
        temperature: number | null;
      }>,
      explicitSessionId?: string | null,
    ) => {
      const sid = explicitSessionId ?? activeSessionIdRef.current;
      if (!sid) return;
      const nextSeq = (sessionPatchSeqMapRef.current.get(sid) ?? 0) + 1;
      sessionPatchSeqMapRef.current.set(sid, nextSeq);
      // 立即同步更新本地会话列表副本，防止改完立刻切走再切回时读到旧设置
      setSessions((prev) =>
        prev.map((s) => (s.id === sid ? { ...s, ...patch } : s)),
      );
      try {
        const { session } = await updateFreeChatSession(sid, patch);
        if (!mountedRef.current || sessionPatchSeqMapRef.current.get(sid) !== nextSeq) {
          return;
        }
        setSessions((prev) => prev.map((s) => (s.id === session.id ? session : s)));
      } catch {
        // 忽略轻量偏好落盘失败，发消息时仍会以最新界面状态提交并持久化
      }
    },
    [],
  );

  const flushPendingSliderPatch = useCallback(() => {
    if (sliderPatchTimerRef.current !== null) {
      window.clearTimeout(sliderPatchTimerRef.current);
      sliderPatchTimerRef.current = null;
    }
    const pending = pendingSliderPatchRef.current;
    pendingSliderPatchRef.current = null;
    if (pending) {
      void persistSessionPatch(pending.patch, pending.sessionId);
    }
  }, [persistSessionPatch]);

  const scheduleSliderPatch = useCallback(
    (patch: Partial<{ contextTurns: number; temperature: number | null }>) => {
      const sid = activeSessionIdRef.current;
      if (!sid) return;
      setSessions((prev) => prev.map((s) => (s.id === sid ? { ...s, ...patch } : s)));
      if (pendingSliderPatchRef.current && pendingSliderPatchRef.current.sessionId !== sid) {
        flushPendingSliderPatch();
      }
      pendingSliderPatchRef.current = {
        sessionId: sid,
        patch: { ...(pendingSliderPatchRef.current?.patch ?? {}), ...patch },
      };
      if (sliderPatchTimerRef.current !== null) {
        window.clearTimeout(sliderPatchTimerRef.current);
      }
      sliderPatchTimerRef.current = window.setTimeout(() => {
        flushPendingSliderPatch();
      }, 260);
    },
    [flushPendingSliderPatch],
  );

  const selectSession = useCallback(
    async (sess: FreeChatSessionDTO) => {
      flushPendingSliderPatch();
      autoStickBottomRef.current = true;
      const epoch = resetToEpoch();
      activeSessionIdRef.current = sess.id;
      setActiveSessionId(sess.id);
      setMessages([]);
      applySessionSettings(sess, modelsRef.current);
      if (isNarrow) setSidebarOpen(false);
      await loadMessagesForEpoch(sess.id, epoch);
    },
    [flushPendingSliderPatch, resetToEpoch, applySessionSettings, loadMessagesForEpoch, isNarrow],
  );

  const handleNewSession = useCallback(async () => {
    flushPendingSliderPatch();
    autoStickBottomRef.current = true;
    const epoch = resetToEpoch();
    activeSessionIdRef.current = null;
    setActiveSessionId(null);
    setMessages([]);
    applySessionSettings(null, modelsRef.current);
    setCreatingSession(true);
    creatingSessionRef.current = true;
    const nextModelId = resolveModelId(selectedModelId, modelsRef.current) || null;
    const promise = createFreeChatSession({
      modelConfigId: nextModelId,
      webSearchEnabled: false,
      contextTurns: 12,
      temperature: null,
    }).then(({ session }) => {
      if (mountedRef.current) {
        setSessions((prev) =>
          prev.some((s) => s.id === session.id) ? prev : [session, ...prev],
        );
        if (sessionEpochRef.current === epoch) {
          activeSessionIdRef.current = session.id;
          setActiveSessionId(session.id);
          setMessages([]);
          applySessionSettings(session, modelsRef.current);
          if (isNarrow) setSidebarOpen(false);
        }
      }
      return session.id;
    });
    ensureSessionPromiseRef.current = { epoch, promise };
    try {
      await promise;
    } catch (err) {
      if (mountedRef.current && sessionEpochRef.current === epoch) {
        setErrorBanner(err instanceof Error ? err.message : '新建对话失败');
      }
    } finally {
      if (ensureSessionPromiseRef.current?.promise === promise) {
        ensureSessionPromiseRef.current = null;
      }
      if (mountedRef.current && sessionEpochRef.current === epoch) {
        setCreatingSession(false);
        creatingSessionRef.current = false;
      }
    }
  }, [flushPendingSliderPatch, resetToEpoch, selectedModelId, applySessionSettings, isNarrow]);

  const handleDeleteSession = useCallback(
    async (sessionId: string, e: React.MouseEvent) => {
      e.stopPropagation();
      if (streamingRef.current && sessionId === activeSessionIdRef.current) {
        setErrorBanner('请先停止当前回复后再删除对话');
        return;
      }
      if (pendingSliderPatchRef.current?.sessionId === sessionId) {
        if (sliderPatchTimerRef.current !== null) {
          window.clearTimeout(sliderPatchTimerRef.current);
          sliderPatchTimerRef.current = null;
        }
        pendingSliderPatchRef.current = null;
      }
      try {
        await deleteFreeChatSession(sessionId);
        if (!mountedRef.current) return;
        const remaining = sessionsRef.current.filter((s) => s.id !== sessionId);
        setSessions((prev) => prev.filter((s) => s.id !== sessionId));
        if (activeSessionIdRef.current === sessionId) {
          const epoch = resetToEpoch();
          const fallback = remaining[0] ?? null;
          activeSessionIdRef.current = fallback?.id ?? null;
          setActiveSessionId(fallback?.id ?? null);
          setMessages([]);
          // 删除当前会话后立即按下一会话完整恢复其联网开关、模型、轮数与温度，并清空旧草稿/附件/引用
          applySessionSettings(fallback, modelsRef.current);
          if (fallback) {
            await loadMessagesForEpoch(fallback.id, epoch);
          }
        }
      } catch (err) {
        if (mountedRef.current) {
          setErrorBanner(err instanceof Error ? err.message : '删除对话失败');
        }
      }
    },
    [resetToEpoch, applySessionSettings, loadMessagesForEpoch],
  );

  /** 复用同一在途建会话 Promise，防止上传、手动新建与发送同时建出重复会话 */
  const ensureSessionIdForEpoch = useCallback(
    async (epoch: number): Promise<string | null> => {
      if (sessionEpochRef.current !== epoch) return null;
      if (activeSessionIdRef.current) return activeSessionIdRef.current;
      const inflight = ensureSessionPromiseRef.current;
      if (inflight && inflight.epoch === epoch) {
        const sid = await inflight.promise;
        return sessionEpochRef.current === epoch ? sid : null;
      }
      const promise = createFreeChatSession({
        modelConfigId: resolveModelId(selectedModelId, modelsRef.current) || null,
        webSearchEnabled: canUseWebSearch ? webSearchEnabled : false,
        contextTurns,
        temperature,
      }).then(({ session }) => {
        if (mountedRef.current) {
          setSessions((prev) =>
            prev.some((s) => s.id === session.id) ? prev : [session, ...prev],
          );
          if (sessionEpochRef.current === epoch) {
            setActiveSessionId(session.id);
            activeSessionIdRef.current = session.id;
          }
        }
        return session.id;
      });
      ensureSessionPromiseRef.current = { epoch, promise };
      try {
        const sid = await promise;
        return sessionEpochRef.current === epoch ? sid : null;
      } finally {
        if (ensureSessionPromiseRef.current?.promise === promise) {
          ensureSessionPromiseRef.current = null;
        }
      }
    },
    [selectedModelId, canUseWebSearch, webSearchEnabled, contextTurns, temperature],
  );

  const handleToggleWebSearch = useCallback(() => {
    if (!canUseWebSearch || streamingRef.current || creatingSessionRef.current) return;
    const next = !webSearchEnabled;
    setWebSearchEnabled(next);
    void persistSessionPatch({ webSearchEnabled: next });
  }, [canUseWebSearch, webSearchEnabled, persistSessionPatch]);

  const handleModelChange = useCallback(
    (nextModelId: string) => {
      setSelectedModelId(nextModelId);
      void persistSessionPatch({ modelConfigId: nextModelId || null });
    },
    [persistSessionPatch],
  );

  const handleContextTurnsChange = useCallback(
    (nextTurns: number) => {
      setContextTurns(nextTurns);
      scheduleSliderPatch({ contextTurns: nextTurns });
    },
    [scheduleSliderPatch],
  );

  const handleTemperatureChange = useCallback(
    (nextTemp: number | null) => {
      setTemperature(nextTemp);
      scheduleSliderPatch({ temperature: nextTemp });
    },
    [scheduleSliderPatch],
  );

  const handleUploadFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0 || loadingInit || creatingSessionRef.current || streamingRef.current) {
        return;
      }

      // 按「已完成 + 在途上传」联合校验数量，拦住连续快速粘贴突破 6 图 / 10 附件上限
      const curList = attachmentsRef.current;
      const curImages = curList.filter((a) => a.kind === 'image').length;
      const incomingImages = list.filter((f) => isImageFileCandidate(f)).length;
      const inflight = inFlightUploadRef.current;
      if (curList.length + inflight.total + list.length > MAX_ATTACHMENTS_PER_MESSAGE) {
        setErrorBanner(`单次提问最多附带 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`);
        return;
      }
      if (curImages + inflight.images + incomingImages > MAX_IMAGES_PER_MESSAGE) {
        setErrorBanner(`单次提问最多附带 ${MAX_IMAGES_PER_MESSAGE} 张图片`);
        return;
      }

      const myEpoch = sessionEpochRef.current;
      let remainingTotal = list.length;
      let remainingImages = incomingImages;
      inFlightUploadRef.current = {
        total: inflight.total + remainingTotal,
        images: inflight.images + remainingImages,
      };
      setUploadingCount((c) => c + 1);
      setErrorBanner('');
      try {
        const sid = await ensureSessionIdForEpoch(myEpoch);
        if (!sid || !mountedRef.current || sessionEpochRef.current !== myEpoch) return;
        for (const file of list) {
          const isImg = isImageFileCandidate(file);
          if (!mountedRef.current || sessionEpochRef.current !== myEpoch) return;
          const { attachment } = await uploadFreeChatAttachment(sid, file);
          if (!mountedRef.current || sessionEpochRef.current !== myEpoch) {
            // 切走会话后迟到上传的附件立刻回收，避免孤儿文件堆积
            void deleteFreeChatAttachment(attachment.id).catch(() => {});
            return;
          }
          // 单个文件成功后立刻将占位转为已挂附件，避免并发计数重复计算
          remainingTotal -= 1;
          if (isImg) remainingImages -= 1;
          inFlightUploadRef.current = {
            total: Math.max(0, inFlightUploadRef.current.total - 1),
            images: Math.max(0, inFlightUploadRef.current.images - (isImg ? 1 : 0)),
          };
          unsubmittedAttachmentIdsRef.current.add(attachment.id);
          setAttachments((prev) => [...prev, attachment]);
        }
      } catch (err) {
        if (mountedRef.current && sessionEpochRef.current === myEpoch) {
          setErrorBanner(err instanceof Error ? err.message : '上传附件失败');
        }
      } finally {
        if (sessionEpochRef.current === myEpoch) {
          inFlightUploadRef.current = {
            total: Math.max(0, inFlightUploadRef.current.total - remainingTotal),
            images: Math.max(0, inFlightUploadRef.current.images - remainingImages),
          };
        }
        if (mountedRef.current && sessionEpochRef.current === myEpoch) {
          setUploadingCount((c) => Math.max(0, c - 1));
        }
      }
    },
    [loadingInit, ensureSessionIdForEpoch],
  );

  const handleRemoveAttachment = useCallback((attId: string) => {
    unsubmittedAttachmentIdsRef.current.delete(attId);
    setAttachments((prev) => prev.filter((a) => a.id !== attId));
    // 回收未发送的临时附件（已绑定历史消息的附件会被服务端安全忽略）
    void deleteFreeChatAttachment(attId).catch(() => {});
  }, []);

  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const items = Array.from(e.clipboardData?.items ?? []);
      const imageFiles = items
        .filter((item) => item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter((f): f is File => Boolean(f));
      if (imageFiles.length > 0) {
        e.preventDefault();
        void handleUploadFiles(imageFiles);
      }
    },
    [handleUploadFiles],
  );

  // 书内按需 @ 候选清单（与后端 resolveMentionEntry 语义完全一致）
  const mentionCandidates = useMemo<MentionRef[]>(() => {
    if (!contextWork) return [];
    const list: MentionRef[] = [
      { type: 'tags', id: contextWork.id, label: '作品标签' },
      { type: 'outline', id: contextWork.id, label: '全书总纲' },
      ...contextWork.volumes.map((v) => ({
        type: 'volume_outline' as const,
        id: v.id,
        label: `卷纲：${v.title}`,
      })),
      ...contextWork.chapters.map((c) => ({ type: 'chapter' as const, id: c.id, label: c.title })),
      ...contextWork.characters.map((c) => ({
        type: 'character' as const,
        id: c.id,
        label: `人物：${c.name}`,
      })),
      ...contextWork.worldSettings.map((w) => ({
        type: 'worldview' as const,
        id: w.id,
        label: `设定：${w.title}`,
      })),
      ...contextWork.inspirations.map((i) => ({
        type: 'inspiration' as const,
        id: i.id,
        label: `灵感：${i.title}`,
      })),
    ];
    const q = mentionFilter.trim().toLowerCase();
    if (!q) return list.slice(0, 60);
    return list.filter((item) => item.label.toLowerCase().includes(q)).slice(0, 60);
  }, [contextWork, mentionFilter]);

  const addMention = (item: MentionRef) => {
    setMentions((prev) =>
      prev.some((m) => m.type === item.type && m.id === item.id) ? prev : [...prev, item],
    );
    setMentionOpen(false);
    setMentionFilter('');
  };

  const handleSend = useCallback(
    async (opts?: { regenerateFromMessageId?: string }) => {
      // 初始化未完成、正在新建会话、上传中或已有流在跑时统一拦截，防止发残缺提问或串会话
      if (
        loadingInit ||
        creatingSessionRef.current ||
        uploadingCountRef.current > 0 ||
        streamingRef.current
      ) {
        return;
      }
      const isRegen = Boolean(opts?.regenerateFromMessageId);
      const trimmed = inputTextRef.current.trim();
      const submittedInputVersion = inputVersionRef.current;
      const sentMentions = isRegen ? [] : [...mentions];
      const sentAttachments = isRegen ? [] : [...attachmentsRef.current];
      if (!isRegen && !trimmed && sentAttachments.length === 0) return;

      const myEpoch = sessionEpochRef.current;
      // 发起发送即作废当前会话更早的在途历史拉取，防止旧空列表迟到覆盖新回复
      msgLoadAbortRef.current?.abort();
      msgLoadSeqRef.current += 1;
      setLoadingMsgs(false);

      const myStreamId = Date.now() + Math.random();
      activeStreamIdRef.current = myStreamId;
      stopInPlaceRef.current = false;

      const controller = new AbortController();
      streamAbortRef.current = controller;

      setErrorBanner('');
      setRecoverablePrompt(null);
      setSearchBanner('');
      setStreaming(true);

      const optimisticUserId = `temp-user-${Date.now()}`;
      const baseMessagesSnapshot = messagesRef.current;
      const baseMessageIds = new Set(baseMessagesSnapshot.map((m) => m.id));
      const isStillMine = () =>
        mountedRef.current &&
        sessionEpochRef.current === myEpoch &&
        activeStreamIdRef.current === myStreamId;

      const restoreDraftIfSafe = () => {
        if (isRegen || !isStillMine()) return;
        // 仅当用户还没输入下一条新草稿时才恢复，绝不覆盖新输入
        if (!inputTextRef.current.trim()) {
          inputVersionRef.current += 1;
          setInputText(trimmed);
          setMentions(sentMentions);
          setAttachments(sentAttachments);
          for (const a of sentAttachments) {
            unsubmittedAttachmentIdsRef.current.add(a.id);
          }
        }
        setMessages((prev) => prev.filter((m) => m.id !== optimisticUserId));
      };

      const stashRecoverablePrompt = () => {
        if (isRegen || !isStillMine()) return;
        setRecoverablePrompt({
          text: trimmed,
          mentions: sentMentions,
          attachments: sentAttachments,
        });
      };

      let boundSessionId: string | null = null;
      let requestDispatched = false;
      let streamConfirmedSaved = false;
      let metaUserId: string | null = null;
      let metaAssistantId: string | null = null;

      /** 针对未知终态（断流、首字前原地停止或网络异常）先回读权威历史并用消息 ID 核对，再决定保留还是恢复草稿 */
      const reconcileHistoryAfterUnknownOutcome = async (
        sid: string,
        optsReconcile: { waitBeforeReadMs?: number; fallbackError: string },
      ) => {
        if (optsReconcile.waitBeforeReadMs) {
          await new Promise((r) => setTimeout(r, optsReconcile.waitBeforeReadMs));
          if (!isStillMine()) return;
        }
        const readSeq = ++msgLoadSeqRef.current;
        try {
          const [msgRes, sessRes] = await Promise.all([
            listFreeChatMessages(sid),
            listFreeChatSessions(),
          ]);
          if (!isStillMine() || msgLoadSeqRef.current !== readSeq) return;
          setMessages(msgRes.messages);
          setSessions(sessRes.sessions);

          const hasPersistedTurn = (() => {
            if (metaAssistantId && msgRes.messages.some((m) => m.id === metaAssistantId)) return true;
            if (metaUserId && msgRes.messages.some((m) => m.id === metaUserId)) return true;
            if (isRegen) {
              return Boolean(
                opts?.regenerateFromMessageId &&
                  !msgRes.messages.some((m) => m.id === opts.regenerateFromMessageId),
              );
            }
            return msgRes.messages.some((m) => !baseMessageIds.has(m.id) && m.role === 'user');
          })();

          if (!hasPersistedTurn && !isRegen) {
            restoreDraftIfSafe();
          }
        } catch {
          if (!isStillMine()) return;
          setErrorBanner(optsReconcile.fallbackError);
          // 状态真正未知时绝不直接填回输入框引发误重发，改为提供「恢复原提问」按钮由用户核对后触发
          stashRecoverablePrompt();
        }
      };

      try {
        const sid = await ensureSessionIdForEpoch(myEpoch);
        if (!sid || !isStillMine() || controller.signal.aborted) return;
        boundSessionId = sid;

        if (!isRegen) {
          for (const a of sentAttachments) {
            unsubmittedAttachmentIdsRef.current.delete(a.id);
          }
          // 仅清理本次提交的那一版输入，若等待建会话期间用户继续输入了新草稿则予以保留
          if (inputVersionRef.current === submittedInputVersion) {
            inputVersionRef.current += 1;
            setInputText('');
            setMentions([]);
            setAttachments([]);
          }
          const optimisticUser: FreeChatMessageDTO = {
            id: optimisticUserId,
            sessionId: sid,
            role: 'user',
            contentText: trimmed || (sentAttachments.length > 0 ? '[附件提问]' : ''),
            reasoningText: '',
            modelDisplayName: '',
            mentions: sentMentions,
            attachments: sentAttachments,
            sources: [],
            feedback: null,
            createdAt: new Date().toISOString(),
          };
          setMessages((prev) => [...prev, optimisticUser]);
        }

        const effectiveModelId = resolveModelId(selectedModelId, modelsRef.current);
        const currentModelName =
          modelsRef.current.find((m) => m.id === effectiveModelId)?.displayName || '自由对话';

        let liveReasoning = '';
        let liveContent = '';
        let liveSources: WebSearchSourceDTO[] = [];
        let liveAssistantId = `temp-ai-${Date.now()}`;
        let liveModelName = currentModelName;

        setStreamingMsg({
          id: liveAssistantId,
          reasoningText: '',
          contentText: '',
          modelDisplayName: liveModelName,
          sources: [],
        });

        const payload: Record<string, unknown> = {
          modelConfigId: effectiveModelId || undefined,
          webSearchEnabled: canUseWebSearch ? webSearchEnabled : false,
          contextTurns,
          temperature,
        };
        if (isRegen) {
          payload.regenerateFromMessageId = opts!.regenerateFromMessageId;
        } else {
          payload.prompt = trimmed;
          if (sentAttachments.length > 0) {
            payload.attachmentIds = sentAttachments.map((a) => a.id);
          }
          if (contextWork && sentMentions.length > 0) {
            payload.contextWorkId = contextWork.id;
            payload.mentions = sentMentions;
          }
        }

        requestDispatched = true;
        const summary = await streamFreeChat(
          sid,
          payload,
          (ev) => {
            if (!isStillMine()) return;
            if (ev.type === 'meta') {
              if (ev.userMessageId) metaUserId = ev.userMessageId;
              if (ev.assistantMessageId) {
                metaAssistantId = ev.assistantMessageId;
                liveAssistantId = ev.assistantMessageId;
              }
              if (ev.modelDisplayName) liveModelName = ev.modelDisplayName;
              setStreamingMsg({
                id: liveAssistantId,
                reasoningText: liveReasoning,
                contentText: liveContent,
                modelDisplayName: liveModelName,
                sources: liveSources,
              });
            } else if (ev.type === 'search_status') {
              if (ev.status === 'searching') {
                setSearchBanner(`正在联网搜索：${ev.query || '相关资料'}…`);
              } else if (ev.status === 'done') {
                setSearchBanner(
                  ev.count && ev.count > 0
                    ? `已检索到 ${ev.count} 条参考资料，正在整理回答…`
                    : '未命中外部资料，继续结合已有知识回答…',
                );
              } else if (ev.status === 'fallback' || ev.status === 'error') {
                setSearchBanner(ev.message || '联网检索暂不可用，已转为离线回答');
              }
            } else if (ev.type === 'sources' && Array.isArray(ev.sources)) {
              liveSources = ev.sources;
              setStreamingMsg({
                id: liveAssistantId,
                reasoningText: liveReasoning,
                contentText: liveContent,
                modelDisplayName: liveModelName,
                sources: liveSources,
              });
            } else if (ev.type === 'reasoning' && ev.delta) {
              liveReasoning += ev.delta;
              setStreamingMsg({
                id: liveAssistantId,
                reasoningText: liveReasoning,
                contentText: liveContent,
                modelDisplayName: liveModelName,
                sources: liveSources,
              });
            } else if (ev.type === 'text' && ev.delta) {
              setSearchBanner('');
              liveContent += ev.delta;
              setStreamingMsg({
                id: liveAssistantId,
                reasoningText: liveReasoning,
                contentText: liveContent,
                modelDisplayName: liveModelName,
                sources: liveSources,
              });
            } else if (ev.type === 'retry' && ev.message) {
              setSearchBanner(ev.message);
            } else if (ev.type === 'error' && ev.message) {
              setErrorBanner(ev.message);
            }
          },
          controller.signal,
        );

        // 若已经切走会话，绝不再回读旧会话覆盖新会话！
        if (!isStillMine()) return;

        if (summary.hadError && summary.errorMessage) {
          setErrorBanner(summary.errorMessage);
        }

        // 情况 A：明确收到服务端终帧且未保存 → 安全恢复草稿
        if (summary.receivedDone && !summary.saved) {
          restoreDraftIfSafe();
          return;
        }
        // 切走导致的中止不做当前会话回写
        if (summary.aborted && !stopInPlaceRef.current) {
          return;
        }

        // 情况 B：明确收到服务端终帧且已保存 → 刷历史，回读失败绝不重填草稿
        if (summary.receivedDone && summary.saved) {
          streamConfirmedSaved = true;
          const readSeq = ++msgLoadSeqRef.current;
          try {
            const [msgRes, sessRes] = await Promise.all([
              listFreeChatMessages(sid),
              listFreeChatSessions(),
            ]);
            if (!isStillMine() || msgLoadSeqRef.current !== readSeq) return;
            setMessages(msgRes.messages);
            setSessions(sessRes.sessions);
          } catch {
            if (!isStillMine()) return;
            setErrorBanner('回答已保存，但刷新历史记录失败，请稍后刷新页面查看');
          }
          return;
        }

        // 情况 C：未收到终帧（断流，或点击停止无论客户端是否见到首字）→ 回读权威历史按消息 ID 核对
        await reconcileHistoryAfterUnknownOutcome(sid, {
          waitBeforeReadMs: stopInPlaceRef.current ? 120 : 0,
          fallbackError: '连接中断且核对历史失败，请刷新确认是否已保存；如未保存可点右侧恢复原提问',
        });
      } catch (err) {
        if (!isStillMine()) return;
        if (isAbortError(err)) return;
        const errMsg = err instanceof Error ? err.message : '发送失败，请稍后重试';
        setErrorBanner(errMsg);
        if (streamConfirmedSaved) return;
        if (!requestDispatched || !boundSessionId) {
          // 建会话阶段失败、请求尚未发出，确定未落库，直接安全恢复草稿
          restoreDraftIfSafe();
          return;
        }
        // 已发出请求后遇 4xx/5xx 明确拒绝（ApiError status > 0）肯定未落库；若 status === 0（网络层未拿到响应）则必须回读核对
        if (err instanceof ApiError && err.status > 0) {
          restoreDraftIfSafe();
        } else {
          await reconcileHistoryAfterUnknownOutcome(boundSessionId, {
            fallbackError: `${errMsg}（暂无法确认是否已送达，可刷新核对或点右侧恢复原提问）`,
          });
        }
      } finally {
        // 仅允许当前流清理自身状态，绝不误清已切换的新流控制器
        if (mountedRef.current && activeStreamIdRef.current === myStreamId) {
          activeStreamIdRef.current = null;
          streamAbortRef.current = null;
          stopInPlaceRef.current = false;
          setStreaming(false);
          setStreamingMsg(null);
          setSearchBanner('');
        }
      }
    },
    [
      loadingInit,
      mentions,
      ensureSessionIdForEpoch,
      selectedModelId,
      canUseWebSearch,
      webSearchEnabled,
      contextTurns,
      temperature,
      contextWork,
    ],
  );

  const handleStop = () => {
    stopInPlaceRef.current = true;
    streamAbortRef.current?.abort();
  };

  const handleCopy = async (msg: FreeChatMessageDTO) => {
    try {
      await navigator.clipboard.writeText(msg.contentText);
      setCopiedId(msg.id);
      showNotice('已复制到剪贴板');
      window.setTimeout(() => setCopiedId((cur) => (cur === msg.id ? null : cur)), 1600);
    } catch {
      setErrorBanner('复制失败，请手动选中复制');
    }
  };

  const handleFeedback = async (msg: FreeChatMessageDTO, next: 'up' | 'down') => {
    const val = msg.feedback === next ? null : next;
    try {
      await setFreeChatFeedback(msg.id, val);
      setMessages((prev) => prev.map((m) => (m.id === msg.id ? { ...m, feedback: val } : m)));
    } catch {
      // 忽略轻量反馈错误
    }
  };

  const saveInspirationToWork = async (
    targetWorkId: string,
    targetWorkTitle: string,
    rawTitle: string,
    content: string,
    messageId: string,
    fromModal: boolean,
  ) => {
    const title = rawTitle.trim().slice(0, MAX_INSPIRATION_TITLE_LEN) || '自由对话灵感';
    setSavingInspirationId(messageId);
    if (fromModal) {
      setPickWorkModal((prev) => (prev ? { ...prev, error: undefined } : null));
    }
    try {
      await apiFetch(`/api/works/${encodeURIComponent(targetWorkId)}/inspirations`, {
        method: 'POST',
        body: JSON.stringify({ title, contentText: content }),
      });
      try {
        localStorage.setItem(LAST_INSPIRATION_WORK_KEY, targetWorkId);
      } catch {
        // 忽略存储不可用
      }
      setPickedWorkId(targetWorkId);
      onInspirationSaved?.(targetWorkId, targetWorkTitle);
      showNotice(`已存入《${targetWorkTitle}》灵感笔记`);
      setPickWorkModal(null);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : '保存灵感失败';
      if (fromModal) {
        // 选书弹窗内直接显示错误原因并保留弹窗，不藏到遮罩后面
        setPickWorkModal((prev) => (prev ? { ...prev, error: errMsg } : null));
      } else {
        setErrorBanner(errMsg);
      }
    } finally {
      if (mountedRef.current) setSavingInspirationId(null);
    }
  };

  const handleSaveInspirationClick = async (msg: FreeChatMessageDTO, idx: number) => {
    const prevUser = [...messages.slice(0, idx)].reverse().find((m) => m.role === 'user');
    const title = buildInspirationTitle(prevUser?.contentText || '', msg.contentText);
    const sourcesNote =
      msg.sources.length > 0
        ? `\n\n参考来源：\n${msg.sources
            .filter((s) => isSafeHttpUrl(s.url))
            .map((s, i) => `[${i + 1}] ${s.title || s.siteName} ${s.url}`)
            .join('\n')}`
        : '';
    const content = `${msg.contentText.trim()}${sourcesNote}`;

    if (contextWork) {
      await saveInspirationToWork(contextWork.id, contextWork.title, title, content, msg.id, false);
      return;
    }

    // 全局页：重开前清空旧列表并用序号防旧请求结果覆盖
    const myWorksSeq = ++worksLoadSeqRef.current;
    setAvailableWorks([]);
    setPickWorkModal({ messageId: msg.id, title, content });
    setLoadingWorks(true);
    try {
      const res = await apiFetch<{ works: WorkSummaryDTO[] }>('/api/works');
      if (!mountedRef.current || worksLoadSeqRef.current !== myWorksSeq) return;
      setAvailableWorks(res.works);
      if (res.works.length > 0) {
        const preferred = res.works.find((w) => w.id === pickedWorkId) ?? res.works[0]!;
        setPickedWorkId(preferred.id);
      }
    } catch (err) {
      if (!mountedRef.current || worksLoadSeqRef.current !== myWorksSeq) return;
      setPickWorkModal((prev) =>
        prev
          ? { ...prev, error: err instanceof Error ? err.message : '加载作品列表失败' }
          : null,
      );
    } finally {
      if (mountedRef.current && worksLoadSeqRef.current === myWorksSeq) {
        setLoadingWorks(false);
      }
    }
  };

  const showPrivacyHint =
    canUseWebSearch &&
    webSearchEnabled &&
    (mentions.length > 0 || attachments.some((a) => a.kind === 'document'));

  const isPage = variant === 'page';

  const renderHistorySidebarContent = () => (
    <>
      <div className="p-3 border-b border-line flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <MessageSquare className="w-4 h-4 text-brand shrink-0" />
          <span className="text-sm font-semibold text-ink truncate">自由对话</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => void handleNewSession()}
            className="px-2.5 py-1 rounded-lg bg-brand-soft text-brand hover:bg-brand-solid hover:text-on-brand text-xs font-medium flex items-center gap-1 transition cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>新对话</span>
          </button>
          {isNarrow && (
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              className="p-1 rounded-lg text-ink-muted hover:text-ink hover:bg-hover cursor-pointer"
              aria-label="收起历史列表"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>
      <div className="flex-1 overflow-y-auto p-2 space-y-1">
        {sessions.length === 0 ? (
          <div className="text-xs text-ink-muted text-center py-8 px-3">
            暂无历史记录，直接在右侧发问即可开始
          </div>
        ) : (
          sessions.map((sess) => {
            const active = sess.id === activeSessionId;
            return (
              <div
                key={sess.id}
                onClick={() => void selectSession(sess)}
                className={`group flex items-center justify-between gap-2 px-2.5 py-2 rounded-xl text-xs cursor-pointer transition ${
                  active
                    ? 'bg-brand-soft text-brand font-medium'
                    : 'text-ink-secondary hover:bg-hover hover:text-ink'
                }`}
              >
                <span className="truncate flex-1">{sess.title || '新自由对话'}</span>
                <button
                  type="button"
                  onClick={(e) => void handleDeleteSession(sess.id, e)}
                  className="opacity-70 sm:opacity-0 sm:group-hover:opacity-100 p-1 rounded hover:bg-red-500/15 hover:text-red-500 transition cursor-pointer shrink-0"
                  title="删除该对话"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            );
          })
        )}
      </div>
    </>
  );

  return (
    <div className="flex h-full w-full bg-surface text-ink overflow-hidden relative">
      {/* 宽屏全局页：常驻/可折叠左侧历史栏 */}
      {isPage && !isNarrow && (
        <aside
          className={`${
            sidebarOpen ? 'w-64 border-r' : 'w-0'
          } shrink-0 border-line bg-paper/70 flex flex-col transition-all duration-200 overflow-hidden`}
        >
          {sidebarOpen && renderHistorySidebarContent()}
        </aside>
      )}

      {/* 窄屏全局页：覆盖式历史抽屉，避免挤压 375px 视口下的主对话与发送栏 */}
      {isPage && isNarrow && sidebarOpen && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 bg-black/40 flex"
            onClick={() => setSidebarOpen(false)}
          >
            <aside
              className="w-72 max-w-[82vw] h-full bg-surface border-r border-line shadow-2xl flex flex-col text-ink"
              onClick={(e) => e.stopPropagation()}
            >
              {renderHistorySidebarContent()}
            </aside>
          </div>
        </ModalPortal>
      )}

      {/* 主对话区域（支持直接拖入图片或参考文档上传） */}
      <div
        className="flex-1 min-w-0 flex flex-col h-full relative"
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
          void handleUploadFiles(files);
        }}
      >
        {isDraggingFile && (
          <div className="pointer-events-none absolute inset-2 z-20 rounded-2xl border-2 border-dashed border-brand bg-brand-soft/80 backdrop-blur-[1px] flex items-center justify-center">
            <span className="text-xs font-medium text-brand px-3.5 py-2 rounded-xl bg-paper/95 border border-brand-border shadow-sm">
              松手上传图片或参考文档
            </span>
          </div>
        )}
        {/* 顶部条 */}
        {embeddedInPanel ? (
          <div className="px-3 pb-3 pt-2 border-b border-line shrink-0 bg-surface">
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={streaming || creatingSession}
                onClick={() => void handleNewSession()}
                className="py-1.5 text-xs rounded-lg border border-line bg-paper text-ink-secondary hover:border-brand-border hover:text-ink flex items-center justify-center gap-1 transition cursor-pointer disabled:opacity-50"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>新对话</span>
              </button>
              <button
                type="button"
                onClick={() => setHistoryOpen((v) => !v)}
                className={`py-1.5 text-xs rounded-lg border flex items-center justify-center gap-1 transition cursor-pointer tabular-nums ${
                  historyOpen
                    ? 'border-brand-border bg-brand-soft text-brand font-medium'
                    : 'border-line bg-paper text-ink-secondary hover:border-brand-border hover:text-ink'
                }`}
              >
                <History className="w-3.5 h-3.5" />
                <span>历史 ({sessions.length})</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="px-3.5 py-2.5 border-b border-line flex items-center justify-between gap-2 shrink-0 bg-surface">
            <div className="flex items-center gap-2 min-w-0">
              {isPage ? (
                <button
                  type="button"
                  onClick={() => setSidebarOpen((v) => !v)}
                  className="p-1.5 rounded-lg border border-line bg-paper hover:bg-hover text-ink-secondary cursor-pointer shrink-0"
                  title={sidebarOpen ? '收起历史记录' : '展开历史记录'}
                >
                  <History className="w-4 h-4" />
                </button>
              ) : (
                <div className="w-7 h-7 rounded-lg bg-brand-soft text-brand flex items-center justify-center shrink-0">
                  <Globe className="w-4 h-4" />
                </div>
              )}
              <div className="min-w-0">
                <div className="text-sm font-semibold text-ink truncate">
                  {activeSession?.title || '自由对话'}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {isPage && isNarrow && (
                <button
                  type="button"
                  onClick={() => void handleNewSession()}
                  className="px-2 py-1 rounded-lg bg-brand-soft text-brand text-xs font-medium flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>新对话</span>
                </button>
              )}
              {!isPage && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleNewSession()}
                    className="px-2 py-1 rounded-lg border border-line bg-paper hover:bg-hover text-xs text-ink-secondary hover:text-ink flex items-center gap-1 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>新对话</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setHistoryOpen((v) => !v)}
                    className="px-2 py-1 rounded-lg border border-line bg-paper hover:bg-hover text-xs text-ink-secondary hover:text-ink flex items-center gap-1 cursor-pointer"
                  >
                    <History className="w-3.5 h-3.5" />
                    <span>历史 ({sessions.length})</span>
                  </button>
                </>
              )}
              {onCloseDrawer && (
                <button
                  type="button"
                  onClick={onCloseDrawer}
                  className="p-1.5 rounded-lg text-ink-muted hover:text-ink hover:bg-hover cursor-pointer"
                  aria-label="关闭自由对话"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        )}

        {/* 抽屉模式下的历史下拉 */}
        {!isPage && historyOpen && (
          <div className="border-b border-line bg-paper/90 max-h-56 overflow-y-auto p-2 space-y-1 shrink-0">
            {sessions.length === 0 ? (
              <div className="text-xs text-ink-muted text-center py-4">暂无历史对话</div>
            ) : (
              sessions.map((sess) => (
                <div
                  key={sess.id}
                  onClick={() => void selectSession(sess)}
                  className={`group flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-xs cursor-pointer ${
                    sess.id === activeSessionId
                      ? 'bg-brand-soft text-brand font-medium'
                      : 'text-ink-secondary hover:bg-hover'
                  }`}
                >
                  <span className="truncate">{sess.title || '新自由对话'}</span>
                  <button
                    type="button"
                    onClick={(e) => void handleDeleteSession(sess.id, e)}
                    className="opacity-70 sm:opacity-0 sm:group-hover:opacity-100 p-1 rounded hover:text-red-500 cursor-pointer"
                    title="删除该对话"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              ))
            )}
          </div>
        )}

        {/* 轻提示与报错条 */}
        {toastMsg && (
          <div className="mx-4 mt-2 px-3 py-1.5 rounded-lg bg-emerald-500/12 border border-emerald-500/30 text-xs text-emerald-600 dark:text-emerald-400">
            {toastMsg}
          </div>
        )}
        {errorBanner && (
          <div className="mx-4 mt-2 px-3 py-2 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-500 flex items-center justify-between gap-2">
            <span className="min-w-0">{errorBanner}</span>
            <div className="flex items-center gap-2 shrink-0">
              {recoverablePrompt && (
                <button
                  type="button"
                  onClick={() => {
                    inputVersionRef.current += 1;
                    setInputText(recoverablePrompt.text);
                    setMentions(recoverablePrompt.mentions);
                    setAttachments(recoverablePrompt.attachments);
                    setRecoverablePrompt(null);
                  }}
                  className="px-2 py-0.5 rounded border border-red-400/50 hover:bg-red-500/10 text-[11px] font-medium cursor-pointer"
                >
                  恢复原提问
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setErrorBanner('');
                  setRecoverablePrompt(null);
                }}
                className="p-0.5 hover:opacity-75 cursor-pointer shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* 消息流 */}
        <div
          ref={messageScrollRef}
          onScroll={handleMessageListScroll}
          className="flex-1 overflow-y-auto px-3 sm:px-4 py-4"
        >
          <div className={isPage ? 'max-w-3xl mx-auto space-y-4' : 'space-y-4'}>
            {loadingInit || loadingMsgs ? (
              <div className="py-12 flex items-center justify-center gap-2 text-xs text-ink-muted">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>正在加载对话…</span>
              </div>
            ) : messages.length === 0 && !streamingMsg ? (
              <div className="py-10 text-center space-y-3">
                <div className="w-11 h-11 rounded-2xl bg-brand-soft text-brand mx-auto flex items-center justify-center">
                  <Lightbulb className="w-5 h-5" />
                </div>
                <div className="space-y-1">
                  <h2 className="text-base font-semibold text-ink">自由对话 · 灵感与资料助手</h2>
                  <p className="text-xs text-ink-muted max-w-md mx-auto leading-relaxed">
                    和小豹创作完全独立：不占用写书并发、不主动改动稿件。
                    {canUseWebSearch ? '打开下方「联网搜索」即可实时查阅资料，' : ''}
                    聊出好点子可直接点「存灵感」收进书库。
                  </p>
                </div>
                <div className="flex flex-wrap justify-center gap-2 pt-2">
                  {[
                    '明朝锦衣卫各层级官职和日常职责是什么？',
                    '帮我想 5 个高反差的玄幻开篇金手指脑洞',
                    '古言权谋里有哪些常见的朝堂政斗博弈套路？',
                  ].map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => {
                        inputVersionRef.current += 1;
                        setInputText(prompt);
                      }}
                      className="px-3 py-1.5 rounded-xl border border-line bg-paper hover:border-brand-border text-xs text-ink-secondary hover:text-ink transition cursor-pointer"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <>
                {messages.map((msg, idx) => {
                  const isUser = msg.role === 'user';
                  if (isUser) {
                    return (
                      <div key={msg.id} className="flex justify-end">
                        <div className="max-w-[85%] rounded-2xl rounded-tr-sm bg-brand-soft border border-brand-border/50 px-3.5 py-2.5 text-[13.5px] text-ink space-y-1.5">
                          {(msg.mentions.length > 0 || msg.attachments.length > 0) && (
                            <div className="flex flex-wrap gap-1">
                              {msg.mentions.map((m) => (
                                <span
                                  key={`${m.type}-${m.id}`}
                                  className="px-1.5 py-0.5 rounded-md bg-surface/80 border border-line text-[11px] text-brand"
                                >
                                  @{m.label}
                                </span>
                              ))}
                              {msg.attachments.map((att) => (
                                <span
                                  key={att.id}
                                  className="px-1.5 py-0.5 rounded-md bg-surface/80 border border-line text-[11px] text-ink-secondary"
                                >
                                  {att.kind === 'image' ? '🖼' : '📄'} {att.fileName}
                                </span>
                              ))}
                            </div>
                          )}
                          <div className="whitespace-pre-wrap break-words leading-relaxed">
                            {msg.contentText}
                          </div>
                        </div>
                      </div>
                    );
                  }

                  const reasoningOpen = Boolean(expandedReasoning[msg.id]);
                  return (
                    <div key={msg.id} className="space-y-1.5">
                      <div className="rounded-2xl rounded-tl-sm bg-paper border border-line px-4 py-3">
                        {msg.reasoningText && (
                          <div className="mb-2.5">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedReasoning((prev) => ({
                                  ...prev,
                                  [msg.id]: !prev[msg.id],
                                }))
                              }
                              className="text-[11.5px] text-ink-muted hover:text-ink flex items-center gap-1 cursor-pointer"
                            >
                              {reasoningOpen ? (
                                <ChevronDown className="w-3 h-3" />
                              ) : (
                                <ChevronRight className="w-3 h-3" />
                              )}
                              <span>查看思考过程</span>
                            </button>
                            {reasoningOpen && (
                              <div className="mt-1.5 pl-2.5 border-l-2 border-line text-xs text-ink-muted whitespace-pre-wrap leading-relaxed">
                                {msg.reasoningText}
                              </div>
                            )}
                          </div>
                        )}
                        <MessageContent text={msg.contentText} />
                        <SourcesCard sources={msg.sources} />
                      </div>

                      {/* 回复底部精简操作：复制 / 重新生成 / 一键存灵感 / 赞踩 */}
                      <div className="flex flex-wrap items-center gap-1.5 pl-1 text-[11.5px] text-ink-muted">
                        {msg.modelDisplayName && (
                          <span className="mr-1">{msg.modelDisplayName}</span>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleCopy(msg)}
                          className="px-2 py-1 rounded-md hover:bg-hover hover:text-ink flex items-center gap-1 transition cursor-pointer"
                          title="复制回答"
                        >
                          {copiedId === msg.id ? (
                            <Check className="w-3 h-3 text-emerald-500" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                          <span>复制</span>
                        </button>
                        <button
                          type="button"
                          disabled={streaming || loadingInit || creatingSession || uploading}
                          onClick={() => void handleSend({ regenerateFromMessageId: msg.id })}
                          className="px-2 py-1 rounded-md hover:bg-hover hover:text-ink flex items-center gap-1 transition cursor-pointer disabled:opacity-40"
                          title="重新生成"
                        >
                          <RefreshCw className="w-3 h-3" />
                          <span>重新生成</span>
                        </button>
                        <button
                          type="button"
                          disabled={savingInspirationId === msg.id}
                          onClick={() => void handleSaveInspirationClick(msg, idx)}
                          className="px-2 py-1 rounded-md bg-brand-soft/70 text-brand hover:bg-brand-soft flex items-center gap-1 font-medium transition cursor-pointer disabled:opacity-40"
                          title={
                            contextWork
                              ? `一键存入《${contextWork.title}》灵感笔记`
                              : '选择作品并存入灵感笔记'
                          }
                        >
                          {savingInspirationId === msg.id ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Lightbulb className="w-3 h-3" />
                          )}
                          <span>存灵感</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleFeedback(msg, 'up')}
                          className={`p-1 rounded-md hover:bg-hover cursor-pointer ${
                            msg.feedback === 'up' ? 'text-brand' : ''
                          }`}
                          title="有帮助"
                        >
                          <ThumbsUp className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleFeedback(msg, 'down')}
                          className={`p-1 rounded-md hover:bg-hover cursor-pointer ${
                            msg.feedback === 'down' ? 'text-red-500' : ''
                          }`}
                          title="需改进"
                        >
                          <ThumbsDown className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}

                {/* 流式实时消息 */}
                {streamingMsg && (
                  <div className="rounded-2xl rounded-tl-sm bg-paper border border-brand-border/50 px-4 py-3 space-y-2">
                    {searchBanner && (
                      <div className="flex items-center gap-1.5 text-xs text-brand">
                        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                        <span>{searchBanner}</span>
                      </div>
                    )}
                    {streamingMsg.reasoningText && (
                      <div className="pl-2.5 border-l-2 border-line text-xs text-ink-muted whitespace-pre-wrap leading-relaxed max-h-36 overflow-y-auto">
                        {streamingMsg.reasoningText}
                      </div>
                    )}
                    {streamingMsg.contentText ? (
                      <MessageContent text={streamingMsg.contentText} />
                    ) : (
                      !searchBanner && (
                        <div className="flex items-center gap-2 text-xs text-ink-muted">
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          <span>正在思考回答…</span>
                        </div>
                      )
                    )}
                    <SourcesCard sources={streamingMsg.sources} />
                  </div>
                )}
              </>
            )}
            <div ref={messagesEndRef} />
          </div>
        </div>

        {/* 底部输入区 */}
        <div className="px-3 sm:px-3.5 py-3 border-t border-line bg-surface shrink-0">
          <div className={isPage ? 'max-w-3xl mx-auto space-y-2' : 'space-y-2'}>
            {showPrivacyHint && (
              <div className="px-2.5 py-1 rounded-lg bg-brand-soft/60 text-[11px] text-ink-secondary">
                联网仅检索外部公开资料，服务端已自动隔离书稿与文档原文，绝不外发正文。
              </div>
            )}

            {/* 已选 @ 引用与附件 */}
            {(mentions.length > 0 || attachments.length > 0) && (
              <div className="flex flex-wrap gap-1.5">
                {mentions.map((m) => (
                  <span
                    key={`${m.type}-${m.id}`}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-brand-soft text-brand text-[11px]"
                  >
                    <span>@{m.label}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setMentions((prev) =>
                          prev.filter((x) => !(x.type === m.type && x.id === m.id)),
                        )
                      }
                      className="hover:opacity-75 cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
                {attachments.map((att) => (
                  <span
                    key={att.id}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-paper border border-line text-[11px] text-ink-secondary"
                  >
                    <span>
                      {att.kind === 'image' ? '🖼' : '📄'} {att.fileName}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleRemoveAttachment(att.id)}
                      className="hover:text-red-500 cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {/* 书内 @ 选择面板 */}
            {contextWork && mentionOpen && (
              <div className="rounded-xl border border-line bg-paper p-2 space-y-1.5 shadow-lg">
                <input
                  type="text"
                  value={mentionFilter}
                  onChange={(e) => setMentionFilter(e.target.value)}
                  placeholder="筛选本书总纲、章节、人物、设定、灵感…"
                  className="w-full px-2.5 py-1 text-xs rounded-lg bg-surface border border-line text-ink focus:outline-none focus:border-brand-border"
                  autoFocus
                />
                <div className="max-h-40 overflow-y-auto space-y-0.5">
                  {mentionCandidates.length === 0 ? (
                    <div className="text-xs text-ink-muted py-3 text-center">无匹配资料</div>
                  ) : (
                    mentionCandidates.map((item) => (
                      <button
                        key={`${item.type}-${item.id}`}
                        type="button"
                        onClick={() => addMention(item)}
                        className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs text-ink-secondary hover:bg-hover hover:text-ink truncate cursor-pointer"
                      >
                        {item.label}
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}

            {/* 轻量对话参数设置（实时持久化） */}
            {settingsOpen && (
              <div className="rounded-xl border border-line bg-paper p-3 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <label className="space-y-1">
                  <span className="text-ink-muted block">上下文记忆轮数：{contextTurns} 轮</span>
                  <input
                    type="range"
                    min={0}
                    max={30}
                    value={contextTurns}
                    onChange={(e) => handleContextTurnsChange(Number(e.target.value))}
                    className="w-full accent-indigo-600"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-ink-muted block">
                    发散度：{temperature === null ? '模型默认' : temperature.toFixed(1)}
                  </span>
                  <div className="flex items-center gap-2">
                    <input
                      type="range"
                      min={0}
                      max={1.5}
                      step={0.1}
                      value={temperature ?? 0.7}
                      onChange={(e) => handleTemperatureChange(Number(e.target.value))}
                      className="flex-1 accent-indigo-600"
                    />
                    {temperature !== null && (
                      <button
                        type="button"
                        onClick={() => handleTemperatureChange(null)}
                        className="text-[11px] text-brand hover:underline cursor-pointer"
                      >
                        重置
                      </button>
                    )}
                  </div>
                </label>
              </div>
            )}

            {/* 输入框卡片 */}
            <div className="rounded-2xl border border-line bg-paper focus-within:border-brand-border transition p-2.5 space-y-2">
              <textarea
                rows={isPage ? 3 : 2}
                value={inputText}
                onChange={(e) => {
                  inputVersionRef.current += 1;
                  setInputText(e.target.value);
                }}
                onPaste={handlePaste}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
                placeholder={
                  contextWork
                    ? '随便聊灵感、查资料或问问题，点 @ 可按需引用本书资料…'
                    : '随便聊灵感、查历史考据或专业知识，Enter 发送，Shift+Enter 换行…'
                }
                className="w-full resize-none bg-transparent text-[13.5px] text-ink placeholder:text-ink-muted focus:outline-none leading-relaxed"
              />

              {/* 工具栏与发送（支持窄屏优雅换行不裁切） */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-line/60">
                <div className="flex flex-wrap items-center gap-1">
                  {canUseWebSearch && (
                    <button
                      type="button"
                      onClick={handleToggleWebSearch}
                      disabled={streaming || loadingInit || creatingSession}
                      className={`px-2.5 py-1 rounded-lg text-xs font-medium flex items-center gap-1 border transition cursor-pointer disabled:opacity-40 ${
                        webSearchEnabled
                          ? 'bg-brand-soft border-brand-border text-brand'
                          : 'bg-surface border-line text-ink-secondary hover:text-ink'
                      }`}
                      title={`联网搜索通道：${webSearchStatus?.providerLabel || '已就绪'}`}
                    >
                      <Globe className="w-3.5 h-3.5" />
                      <span>联网搜索</span>
                    </button>
                  )}

                  {contextWork && (
                    <button
                      type="button"
                      onClick={() => setMentionOpen((v) => !v)}
                      disabled={streaming || loadingInit || creatingSession}
                      className="p-1.5 rounded-lg text-ink-secondary hover:text-ink hover:bg-hover transition cursor-pointer disabled:opacity-40"
                      title="按需 @ 引用当前作品资料"
                    >
                      <AtSign className="w-3.5 h-3.5" />
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => imgInputRef.current?.click()}
                    disabled={streaming || uploading || loadingInit || creatingSession}
                    className="p-1.5 rounded-lg text-ink-secondary hover:text-ink hover:bg-hover transition cursor-pointer disabled:opacity-40"
                    title="上传图片或截图"
                  >
                    <ImageIcon className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => docInputRef.current?.click()}
                    disabled={streaming || uploading || loadingInit || creatingSession}
                    className="p-1.5 rounded-lg text-ink-secondary hover:text-ink hover:bg-hover transition cursor-pointer disabled:opacity-40"
                    title="上传参考资料文档"
                  >
                    {uploading ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Paperclip className="w-3.5 h-3.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSettingsOpen((v) => !v)}
                    className={`p-1.5 rounded-lg transition cursor-pointer ${
                      settingsOpen
                        ? 'bg-brand-soft text-brand'
                        : 'text-ink-secondary hover:text-ink hover:bg-hover'
                    }`}
                    title="对话参数设置"
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                  </button>

                  <input
                    ref={imgInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files) void handleUploadFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />
                  <input
                    ref={docInputRef}
                    type="file"
                    accept={DOC_UPLOAD_ACCEPT}
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files) void handleUploadFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-1.5 ml-auto">
                  {models.length > 0 && (
                    <div className="min-w-[100px] max-w-[170px]">
                      <CustomSelect
                        value={selectedModelId}
                        onChange={handleModelChange}
                        disabled={streaming || loadingInit || creatingSession}
                        options={models.map((m) => ({ value: m.id, label: m.displayName }))}
                        placeholder="选择模型"
                        variant="compact"
                        placement="up"
                        align="right"
                      />
                    </div>
                  )}

                  {streaming ? (
                    <button
                      type="button"
                      onClick={handleStop}
                      className="px-3 py-1.5 rounded-lg bg-red-500/90 hover:bg-red-500 text-white text-xs font-medium flex items-center gap-1 cursor-pointer shrink-0"
                    >
                      <Square className="w-3 h-3 fill-current" />
                      <span>停止</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={
                        loadingInit ||
                        creatingSession ||
                        uploading ||
                        (!inputText.trim() && attachments.length === 0)
                      }
                      onClick={() => void handleSend()}
                      className="px-3 py-1.5 rounded-lg bg-brand-solid hover:opacity-95 text-on-brand text-xs font-medium flex items-center gap-1 transition cursor-pointer disabled:opacity-40 shrink-0"
                    >
                      <Send className="w-3 h-3" />
                      <span>{creatingSession ? '创建中…' : uploading ? '上传中…' : '发送'}</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 全局页：存灵感选书弹窗（限高可滚动、弹窗内显错、防旧列表生效） */}
      {pickWorkModal && (
        <ModalPortal>
          <div
            className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4"
            onClick={() => {
              if (!savingInspirationId) setPickWorkModal(null);
            }}
          >
            <div
              className="w-full max-w-md max-h-[85vh] flex flex-col rounded-2xl bg-surface border border-line shadow-2xl overflow-hidden text-ink"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="px-5 py-4 border-b border-line flex items-center justify-between shrink-0">
                <div className="flex items-center gap-2">
                  <Lightbulb className="w-4 h-4 text-brand" />
                  <h3 className="text-sm font-semibold">存入灵感笔记</h3>
                </div>
                <button
                  type="button"
                  disabled={Boolean(savingInspirationId)}
                  onClick={() => setPickWorkModal(null)}
                  className="p-1 rounded-lg text-ink-muted hover:text-ink cursor-pointer disabled:opacity-40"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-5 overflow-y-auto space-y-3 flex-1">
                {loadingWorks ? (
                  <div className="py-6 flex items-center justify-center gap-2 text-xs text-ink-muted">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>正在加载作品列表…</span>
                  </div>
                ) : availableWorks.length === 0 ? (
                  <div className="py-4 text-xs text-ink-muted">
                    {pickWorkModal.error
                      ? '未能加载作品列表，请稍后重试。'
                      : '你还没有创建作品，先到「我的作品」建一本书就可以存灵感了。'}
                  </div>
                ) : (
                  <>
                    <div className="space-y-1">
                      <span className="text-xs text-ink-secondary block">选择要存入的作品</span>
                      <div className="max-h-48 overflow-y-auto rounded-xl border border-line bg-paper divide-y divide-line">
                        {availableWorks.map((w) => {
                          const selected = pickedWorkId === w.id;
                          return (
                            <button
                              key={w.id}
                              type="button"
                              onClick={() => setPickedWorkId(w.id)}
                              className={`w-full px-3 py-2 text-left text-xs flex items-center justify-between cursor-pointer ${
                                selected ? 'bg-brand-soft text-brand font-medium' : 'hover:bg-hover'
                              }`}
                            >
                              <span className="flex items-center gap-2 truncate">
                                <BookOpen className="w-3.5 h-3.5 shrink-0" />
                                <span className="truncate">{w.title}</span>
                              </span>
                              {selected && <Check className="w-3.5 h-3.5 shrink-0" />}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <label className="block space-y-1">
                      <span className="text-xs text-ink-secondary">灵感标题（最多 120 字）</span>
                      <input
                        type="text"
                        maxLength={MAX_INSPIRATION_TITLE_LEN}
                        value={pickWorkModal.title}
                        onChange={(e) =>
                          setPickWorkModal((prev) =>
                            prev ? { ...prev, title: e.target.value } : null,
                          )
                        }
                        className="w-full px-3 py-1.5 text-xs rounded-lg bg-paper border border-line text-ink focus:outline-none focus:border-brand-border"
                      />
                    </label>
                  </>
                )}

                {pickWorkModal.error && (
                  <div className="px-3 py-2 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-500">
                    {pickWorkModal.error}
                  </div>
                )}
              </div>

              <div className="px-5 py-3.5 border-t border-line bg-paper/60 flex justify-end gap-2 shrink-0">
                <button
                  type="button"
                  disabled={Boolean(savingInspirationId)}
                  onClick={() => setPickWorkModal(null)}
                  className="px-3 py-1.5 rounded-lg border border-line bg-surface text-xs text-ink-secondary cursor-pointer disabled:opacity-40"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={
                    loadingWorks ||
                    !pickedWorkId ||
                    availableWorks.length === 0 ||
                    Boolean(savingInspirationId)
                  }
                  onClick={() => {
                    const target = availableWorks.find((w) => w.id === pickedWorkId);
                    if (!target) return;
                    void saveInspirationToWork(
                      target.id,
                      target.title,
                      pickWorkModal.title,
                      pickWorkModal.content,
                      pickWorkModal.messageId,
                      true,
                    );
                  }}
                  className="px-4 py-1.5 rounded-lg bg-brand-solid text-on-brand text-xs font-medium cursor-pointer disabled:opacity-40"
                >
                  {savingInspirationId ? '存入中…' : '确认存入'}
                </button>
              </div>
            </div>
          </div>
        </ModalPortal>
      )}
    </div>
  );
}
