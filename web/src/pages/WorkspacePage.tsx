import React, {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  AlertCircle,
  ArrowLeft,
  BookOpen,
  Bot,
  Brain,
  Check,
  ChevronRight,
  Download,
  Eye,
  FileText,
  Globe,
  Image as ImageIcon,
  Lightbulb,
  ListTree,
  Loader2,
  Maximize2,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
  UserRound,
  X,
} from 'lucide-react';
import {
  NOVEL_TAGS,
  extractEditorDraft,
  extractStrictProofreadDraft,
  formatWordCount,
  resolveBatchDeleteNavigationAction,
  resolvePostDeleteChapterAction,
  resolvePostDeleteVolumeAction,
  resolveTargetVolumeId,
  splitCharacterStateText,
  type AgentActionItemDTO,
  type AgentAffectedTargetDTO,
  type AgentWorkChangeScope,
  type BatchApplySettingsResponseDTO,
  type ChapterDTO,
  type ChapterRevisionDTO,
  type ChapterSummaryDTO,
  type EditorAiSettingsDTO,
  type PublicModelDTO,
  type QuickAiAction,
  type VolumeDTO,
  type WorkAudience,
  type WorkDetailDTO,
  type WorkExportScope,
  type WorkPov,
  type WorkStatus,
  type WorkType,
} from '@luobi/shared';
import { ApiError, apiFetch, getWorkCoverStatus, isAbortError, streamEditorAiRun, withCoverVariant } from '../lib/api';
import { extractSuggestedChapterFromAi } from '../lib/tiptap-utils';
import { useAuth } from '../stores/auth';
import { useTheme } from '../stores/theme';
import { lazyWithRetry, useAppVersion } from '../stores/version';
import { ErrorBoundary, type FallbackDraftSnapshot } from '../components/ErrorBoundary';
import {
  NovelEditor,
  type EditorMemorySnapshot,
  type EditorSaveTarget,
  type NovelEditorHandle,
  type SaveOutcome,
  type SaveResult,
  type SelectionSnapshot,
} from '../components/NovelEditor';
import {
  XiaobaoPanel,
  type AgentWorkMutationEvent,
  type XiaobaoPanelHandle,
} from '../components/XiaobaoPanel';
import { EditorAiPanel, type EditorAiRunState } from '../components/EditorAiPanel';
import { EditorAiSettingsModal } from '../components/EditorAiSettingsModal';
import { DialogModal, type DialogConfig } from '../components/DialogModal';
import { ExportModal } from '../components/ExportModal';
import { FreeChatView } from '../components/FreeChatView';
import { ModalPortal } from '../components/ModalPortal';
import { UpdateNoticeBar } from '../components/UpdateNoticeBar';
import type {
  SettingsExtractRequest,
  SettingsExtractTaskStatus,
} from '../components/SettingsExtractModal';

interface WorkspaceExtractTask {
  id: string;
  request: SettingsExtractRequest;
  minimized: boolean;
  /** 后台提取完成后待在屏幕正中央弹窗提醒用户确认入库 */
  readyPromptPending: boolean;
  status: SettingsExtractTaskStatus;
}

function getExtractTaskShortLabel(req: SettingsExtractRequest): string {
  if (req.source === 'outline') {
    if (req.scope === 'characters') return '人物卡片';
    if (req.scope === 'world_settings') return '世界观设定';
    return '大纲设定';
  }
  return '回复设定';
}

function formatExtractReadySummary(status: SettingsExtractTaskStatus): string {
  const parts: string[] = [];
  if (status.characterCount > 0) parts.push(`${status.characterCount} 张人物卡`);
  if (status.worldCount > 0) parts.push(`${status.worldCount} 条世界观`);
  return parts.length > 0 ? parts.join('、') : `${status.totalCount} 项设定`;
}

const MemoryDrawer = lazyWithRetry(() =>
  import('../components/MemoryDrawer').then((m) => ({ default: m.MemoryDrawer })),
);
const CoverModal = lazyWithRetry(() =>
  import('../components/CoverModal').then((m) => ({ default: m.CoverModal })),
);
const SettingsExtractModal = lazyWithRetry(() =>
  import('../components/SettingsExtractModal').then((m) => ({ default: m.SettingsExtractModal })),
);

interface WordStatsSnapshot {
  docWords: number;
  selectedWords: number;
}

interface WordStatsStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => WordStatsSnapshot;
  set: (next: WordStatsSnapshot) => void;
}

function createWordStatsStore(): WordStatsStore {
  let current: WordStatsSnapshot = { docWords: 0, selectedWords: 0 };
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return current;
    },
    set(next) {
      if (current.docWords === next.docWords && current.selectedWords === next.selectedWords) {
        return;
      }
      current = next;
      for (const fn of listeners) fn();
    },
  };
}

/** 顶栏字数与选区独立订阅组件：敲字/移光标仅更新本小块，绝不触发 2900 行工作台重渲染 */
const HeaderWordStats = React.memo(function HeaderWordStats({
  store,
  showChapterStats,
  totalWords,
}: {
  store: WordStatsStore;
  showChapterStats: boolean;
  totalWords: number;
}) {
  const stats = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return (
    <div className="flex items-center gap-2 sm:gap-2.5 text-[11px] text-ink-muted pl-2.5 border-l border-line shrink-0 tabular-nums">
      {showChapterStats && (
        <>
          <span>本章 {formatWordCount(stats.docWords)}</span>
          {stats.selectedWords > 0 && (
            <span className="hidden sm:inline text-brand font-medium">
              选中 {formatWordCount(stats.selectedWords)}
            </span>
          )}
        </>
      )}
      <span className="hidden md:inline">全书 {formatWordCount(totalWords)}</span>
    </div>
  );
});

const MAX_ADJACENT_CHAPTERS = 10;

function upsertAdjacentChapters(
  prev: Record<string, ChapterDTO>,
  incoming: ChapterDTO[],
  knownVersions?: Map<string, number>,
  lruOrder?: string[],
): Record<string, ChapterDTO> {
  if (incoming.length === 0) return prev;
  const map = new Map<string, ChapterDTO>();
  // 优先按最近访问顺序重建 Map，使命中刷新过的热点邻章排在队尾不易被淘汰
  if (lruOrder && lruOrder.length > 0) {
    for (const key of lruOrder) {
      if (prev[key]) map.set(key, prev[key]!);
    }
  }
  for (const [k, v] of Object.entries(prev)) {
    if (!map.has(k)) map.set(k, v);
  }

  let changed = false;
  for (const ch of incoming) {
    const existing = map.get(ch.id);
    const knownVer = knownVersions?.get(ch.id);
    // 拒绝比本地已知或已缓存版本更旧的响应，防止旧响应覆盖新正文
    if (existing && ch.version < existing.version) continue;
    if (knownVer !== undefined && ch.version < knownVer) continue;
    map.delete(ch.id);
    map.set(ch.id, ch);
    changed = true;
  }
  if (!changed) return prev;

  while (map.size > MAX_ADJACENT_CHAPTERS) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
  return Object.fromEntries(map);
}

interface ChapterAiBadgeStatus {
  status: 'running' | 'ready' | 'error';
  action: QuickAiAction;
}

const CHAPTER_AI_ACTION_LABELS: Record<QuickAiAction, string> = {
  continue_text: '续写正文',
  continue_plot: '推进剧情',
  proofread: '纠错润色',
  review: '防吃书审稿',
  replace: '润色选段',
};

const MAX_CONCURRENT_EDITOR_AI_CHAPTERS = 3;

interface WorkspaceContentCatalogProps {
  volumes: WorkDetailDTO['volumes'];
  chaptersByVolume: Map<string, ChapterSummaryDTO[]>;
  collapsedVolumes: Record<string, boolean>;
  activeChapterContentId: string | null;
  chapterAiStatusMap?: Record<string, ChapterAiBadgeStatus>;
  onToggleVolume: (volumeId: string) => void;
  onOpenChapter: (chapterId: string) => void;
  onAddChapterInVolume: (volumeId: string) => void;
  onRequestDeleteVolume: (volume: VolumeDTO) => void;
  onRequestDeleteChapter: (chapter: ChapterSummaryDTO) => void;
  onExportChapter: (chapter: ChapterSummaryDTO) => void;
}

/** 独立记忆化正文目录树：父级保存/弹窗/提示状态变动时，百章千章目录零重渲染 */
const WorkspaceContentCatalog = React.memo(function WorkspaceContentCatalog({
  volumes,
  chaptersByVolume,
  collapsedVolumes,
  activeChapterContentId,
  chapterAiStatusMap,
  onToggleVolume,
  onOpenChapter,
  onAddChapterInVolume,
  onRequestDeleteVolume,
  onRequestDeleteChapter,
  onExportChapter,
}: WorkspaceContentCatalogProps) {
  const navActive = 'bg-brand-soft text-brand font-semibold';
  const navIdle = 'text-ink-secondary hover:bg-subtle/80 hover:text-ink';
  return (
    <div className="space-y-2">
      {volumes.map((v) => {
        const vChapters = chaptersByVolume.get(v.id) ?? [];
        const isCollapsed = collapsedVolumes[v.id] ?? false;

        return (
          <div key={v.id} className="space-y-0.5">
            <div
              onClick={() => onToggleVolume(v.id)}
              aria-expanded={!isCollapsed}
              className="px-2 py-1.5 rounded-lg group flex items-center justify-between gap-1 cursor-pointer bg-subtle/60 hover:bg-subtle transition"
            >
              <div className="flex items-center gap-1 min-w-0">
                <ChevronRight
                  className={`w-3.5 h-3.5 text-ink-muted shrink-0 transition-transform duration-200 ease-out ${
                    isCollapsed ? '' : 'rotate-90'
                  }`}
                />
                <span className="font-semibold text-ink truncate">{v.title}</span>
              </div>
              <div className="flex items-center gap-1 shrink-0 ml-1">
                <span className="text-[10px] text-ink-muted tabular-nums">
                  {vChapters.length}章 · {formatWordCount(v.wordCount)}
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onAddChapterInVolume(v.id);
                  }}
                  title={`在「${v.title}」下新增章`}
                  aria-label={`在${v.title}下新增章`}
                  className="opacity-70 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 text-ink-muted hover:text-brand cursor-pointer p-0.5"
                >
                  <Plus className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onRequestDeleteVolume(v);
                  }}
                  title={`删除分卷「${v.title}」`}
                  aria-label={`删除分卷${v.title}`}
                  className="opacity-70 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 text-ink-muted hover:text-red-500 cursor-pointer p-0.5"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            </div>

            {!isCollapsed && (
              <div className="pl-1.5 space-y-0.5">
                {vChapters.map((ch) => {
                  const isActive = activeChapterContentId === ch.id;
                  const aiBadge = chapterAiStatusMap?.[ch.id];
                  const aiActionLabel = aiBadge ? CHAPTER_AI_ACTION_LABELS[aiBadge.action] : '';
                  return (
                    <div
                      key={ch.id}
                      onClick={() => onOpenChapter(ch.id)}
                      className={`px-2.5 py-1.5 rounded-lg group cursor-pointer transition flex items-center justify-between gap-2 ${
                        isActive ? navActive : navIdle
                      }`}
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        {ch.hasMemory && (
                          <span
                            className="w-1.5 h-1.5 rounded-full bg-brand shrink-0"
                            title="已整理章节摘要"
                          />
                        )}
                        <span className="truncate font-medium">{ch.title}</span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {aiBadge?.status === 'running' && (
                          <span
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-brand-soft text-brand text-[10px] font-medium leading-none shrink-0"
                            title={`${aiActionLabel}处理中…`}
                          >
                            <Loader2 className="w-2.5 h-2.5 animate-spin shrink-0" />
                            <span>处理中</span>
                          </span>
                        )}
                        {aiBadge?.status === 'ready' && (
                          <span
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[10px] font-medium leading-none shrink-0"
                            title={`${aiActionLabel}已完成，点击查看并采纳`}
                          >
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                            <span>待查看</span>
                          </span>
                        )}
                        {aiBadge?.status === 'error' && (
                          <span
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-red-500/12 text-red-600 dark:text-red-300 text-[10px] font-medium leading-none shrink-0"
                            title={`${aiActionLabel}处理未完成，点击查看`}
                          >
                            <span className="w-1.5 h-1.5 rounded-full bg-red-500 shrink-0" />
                            <span>失败</span>
                          </span>
                        )}
                        <span
                          className={`text-[10.5px] tabular-nums ${
                            isActive ? 'text-brand/80' : 'text-ink-muted'
                          }`}
                        >
                          {ch.wordCount > 0 ? formatWordCount(ch.wordCount) : '未写'}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onExportChapter(ch);
                          }}
                          title="导出本章"
                          aria-label={`导出章节${ch.title}`}
                          className="opacity-70 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 text-ink-muted hover:text-brand cursor-pointer p-0.5"
                        >
                          <Download className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onRequestDeleteChapter(ch);
                          }}
                          title="删除章节"
                          aria-label={`删除章节${ch.title}`}
                          className="opacity-70 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 text-ink-muted hover:text-red-500 cursor-pointer p-0.5"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
});

type LeftTab = 'info' | 'content' | 'inspiration';
type CenterTarget =
  | { kind: 'work_detail' }
  | { kind: 'work_outline' }
  | { kind: 'volume_outline'; id: string }
  | { kind: 'chapter_outline'; id: string }
  | { kind: 'chapter_content'; id: string }
  | { kind: 'character'; id: string }
  | { kind: 'world_setting'; id: string }
  | { kind: 'inspiration'; id: string }
  | { kind: 'inspiration_empty' };

function isInfoCenterTarget(t: CenterTarget): boolean {
  return (
    t.kind === 'work_detail' ||
    t.kind === 'work_outline' ||
    t.kind === 'volume_outline' ||
    t.kind === 'chapter_outline' ||
    t.kind === 'character' ||
    t.kind === 'world_setting'
  );
}

function isCenterTargetValidInWork(t: CenterTarget, w: WorkDetailDTO): boolean {
  if (t.kind === 'work_detail' || t.kind === 'work_outline' || t.kind === 'inspiration_empty') {
    return true;
  }
  if (t.kind === 'volume_outline') return w.volumes.some((v) => v.id === t.id);
  if (t.kind === 'chapter_outline' || t.kind === 'chapter_content') {
    return w.chapters.some((c) => c.id === t.id);
  }
  if (t.kind === 'character') return w.characters.some((c) => c.id === t.id);
  if (t.kind === 'world_setting') return w.worldSettings.some((s) => s.id === t.id);
  if (t.kind === 'inspiration') return w.inspirations.some((i) => i.id === t.id);
  return false;
}

type NonChapterDocBaseline =
  | {
      kind: 'work_outline';
      docKey: string;
      outlineJson: string;
      outlineText: string;
    }
  | {
      kind: 'volume_outline';
      docKey: string;
      id: string;
      updatedAt: string;
      title: string;
      outlineJson: string;
      outlineText: string;
    }
  | {
      kind: 'character';
      docKey: string;
      id: string;
      updatedAt: string;
      name: string;
      roleType: string;
      aliasesKey: string;
      currentStateText: string;
      profileJson: string;
      profileText: string;
    }
  | {
      kind: 'world_setting';
      docKey: string;
      id: string;
      updatedAt: string;
      category: string;
      title: string;
      contentJson: string;
      contentText: string;
    }
  | {
      kind: 'inspiration';
      docKey: string;
      id: string;
      updatedAt: string;
      title: string;
      contentJson: string;
      contentText: string;
    };

function extractNonChapterBaseline(
  w: WorkDetailDTO | null | undefined,
  t: CenterTarget,
): NonChapterDocBaseline | null {
  if (!w) return null;
  if (t.kind === 'work_outline') {
    return {
      kind: 'work_outline',
      docKey: `work-outline-${w.id}`,
      outlineJson: w.outlineJson,
      outlineText: w.outlineText,
    };
  }
  if (t.kind === 'volume_outline') {
    const vol = w.volumes.find((v) => v.id === t.id);
    if (!vol) return null;
    return {
      kind: 'volume_outline',
      docKey: `vol-outline-${vol.id}`,
      id: vol.id,
      updatedAt: vol.updatedAt,
      title: vol.title,
      outlineJson: vol.outlineJson,
      outlineText: vol.outlineText,
    };
  }
  if (t.kind === 'character') {
    const ch = w.characters.find((c) => c.id === t.id);
    if (!ch) return null;
    return {
      kind: 'character',
      docKey: `char-${ch.id}`,
      id: ch.id,
      updatedAt: ch.updatedAt,
      name: ch.name,
      roleType: ch.roleType,
      aliasesKey: ch.aliases.join('\u0000'),
      currentStateText: ch.currentStateText,
      profileJson: ch.profileJson,
      profileText: ch.profileText,
    };
  }
  if (t.kind === 'world_setting') {
    const ws = w.worldSettings.find((item) => item.id === t.id);
    if (!ws) return null;
    return {
      kind: 'world_setting',
      docKey: `world-${ws.id}`,
      id: ws.id,
      updatedAt: ws.updatedAt,
      category: ws.category,
      title: ws.title,
      contentJson: ws.contentJson,
      contentText: ws.contentText,
    };
  }
  if (t.kind === 'inspiration') {
    const ins = w.inspirations.find((item) => item.id === t.id);
    if (!ins) return null;
    return {
      kind: 'inspiration',
      docKey: `insp-${ins.id}`,
      id: ins.id,
      updatedAt: ins.updatedAt,
      title: ins.title,
      contentJson: ins.contentJson,
      contentText: ins.contentText,
    };
  }
  return null;
}

function isSameNonChapterBaseline(a: NonChapterDocBaseline, b: NonChapterDocBaseline): boolean {
  if (a.kind !== b.kind || a.docKey !== b.docKey) return false;
  if (a.kind === 'work_outline' && b.kind === 'work_outline') {
    return a.outlineJson === b.outlineJson && a.outlineText === b.outlineText;
  }
  if (a.kind === 'volume_outline' && b.kind === 'volume_outline') {
    return (
      a.updatedAt === b.updatedAt &&
      a.title === b.title &&
      a.outlineJson === b.outlineJson &&
      a.outlineText === b.outlineText
    );
  }
  if (a.kind === 'character' && b.kind === 'character') {
    return (
      a.updatedAt === b.updatedAt &&
      a.name === b.name &&
      a.roleType === b.roleType &&
      a.aliasesKey === b.aliasesKey &&
      a.currentStateText === b.currentStateText &&
      a.profileJson === b.profileJson &&
      a.profileText === b.profileText
    );
  }
  if (a.kind === 'world_setting' && b.kind === 'world_setting') {
    return (
      a.updatedAt === b.updatedAt &&
      a.category === b.category &&
      a.title === b.title &&
      a.contentJson === b.contentJson &&
      a.contentText === b.contentText
    );
  }
  if (a.kind === 'inspiration' && b.kind === 'inspiration') {
    return (
      a.updatedAt === b.updatedAt &&
      a.title === b.title &&
      a.contentJson === b.contentJson &&
      a.contentText === b.contentText
    );
  }
  return false;
}

interface WorkspacePageProps {
  workId: string;
  initialTab?: 'info' | 'content';
  initialOpenXiaobao?: boolean;
  onBack: () => void;
  onGoSubmissions: () => void;
  registerBeforeRouteLeave?: (
    guard: (
      actionLabel: string,
      onConfirmedLeave: () => void | Promise<void>,
    ) => Promise<boolean>,
  ) => () => void;
}

const LEFT_COMPACT_BREAKPOINT = 1280;
const RIGHT_COMPACT_BREAKPOINT = 1024;
const RIGHT_WIDTH_STORAGE = 'luobi_xiaobao_width';
const DEFAULT_RIGHT_WIDTH = 400;
const MIN_RIGHT_WIDTH = 300;
const MAX_RIGHT_WIDTH = 720;

function clampRightWidth(raw: number): number {
  const vwMax =
    typeof window !== 'undefined'
      ? Math.max(MIN_RIGHT_WIDTH, Math.min(MAX_RIGHT_WIDTH, Math.floor(window.innerWidth * 0.58)))
      : MAX_RIGHT_WIDTH;
  return Math.max(MIN_RIGHT_WIDTH, Math.min(vwMax, Math.round(raw)));
}

function readStoredRightWidth(): number {
  try {
    const raw = Number(localStorage.getItem(RIGHT_WIDTH_STORAGE));
    if (Number.isFinite(raw) && raw >= MIN_RIGHT_WIDTH) {
      return clampRightWidth(raw);
    }
  } catch {
    // 忽略本地存储异常
  }
  return clampRightWidth(DEFAULT_RIGHT_WIDTH);
}

export function WorkspacePage({
  workId,
  initialTab = 'content',
  initialOpenXiaobao = false,
  onBack,
  onGoSubmissions,
  registerBeforeRouteLeave,
}: WorkspacePageProps) {
  const { user } = useAuth();
  const { darkMode, toggleDarkMode } = useTheme();
  const {
    hasUpdate,
    bannerVisible: updateBannerVisible,
    latestInfo: latestVersionInfo,
    updating: appUpdating,
    reopenBanner,
    registerBeforeUpdateHook,
  } = useAppVersion();
  const [work, setWork] = useState<WorkDetailDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [leftTab, setLeftTab] = useState<LeftTab>(initialTab);
  const [target, setTarget] = useState<CenterTarget>({ kind: 'work_detail' });
  const [activeChapter, setActiveChapter] = useState<ChapterDTO | null>(null);
  const [adjacentMap, setAdjacentMap] = useState<Record<string, ChapterDTO>>({});
  const [revisions, setRevisions] = useState<ChapterRevisionDTO[]>([]);
  const [reloadNonce, setReloadNonce] = useState(0);

  // 响应式布局：1024~1279px 左栏自动收为抽屉保障正文+小豹核心循环，<1024px 双侧栏互斥抽屉
  const [isLeftCompact, setIsLeftCompact] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < LEFT_COMPACT_BREAKPOINT,
  );
  const [isCompact, setIsCompact] = useState(
    () => typeof window !== 'undefined' && window.innerWidth < RIGHT_COMPACT_BREAKPOINT,
  );
  const [leftOpen, setLeftOpen] = useState(
    () => typeof window === 'undefined' || window.innerWidth >= LEFT_COMPACT_BREAKPOINT,
  );
  const [rightOpen, setRightOpen] = useState(
    () =>
      initialOpenXiaobao ||
      typeof window === 'undefined' ||
      window.innerWidth >= RIGHT_COMPACT_BREAKPOINT,
  );
  // 首次打开小豹前绝不挂载（窄屏默认关时 0 次面板请求）；首次打开后 CSS hidden 保活不断流
  const [xiaobaoMounted, setXiaobaoMounted] = useState(
    () =>
      initialOpenXiaobao ||
      typeof window === 'undefined' ||
      window.innerWidth >= RIGHT_COMPACT_BREAKPOINT,
  );
  const [xiaobaoBgStatus, setXiaobaoBgStatus] = useState<{
    running: boolean;
    pendingDeleteCount: number;
  }>({ running: false, pendingDeleteCount: 0 });
  const xiaobaoBgStatusRef = useRef(xiaobaoBgStatus);
  xiaobaoBgStatusRef.current = xiaobaoBgStatus;
  const handleXiaobaoRunningStateChange = useCallback(
    (next: { running: boolean; pendingDeleteCount: number }) => {
      setXiaobaoBgStatus((prev) =>
        prev.running === next.running && prev.pendingDeleteCount === next.pendingDeleteCount
          ? prev
          : next,
      );
    },
    [],
  );
  const [rightWidth, setRightWidth] = useState<number>(() => readStoredRightWidth());
  const rightWidthRef = useRef(rightWidth);
  rightWidthRef.current = rightWidth;
  const rightAsideRef = useRef<HTMLElement | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const [isResizingRight, setIsResizingRight] = useState(false);
  const [crossChapter, setCrossChapter] = useState(false);
  const [memoryDrawerOpen, setMemoryDrawerOpen] = useState(false);
  const [exportModal, setExportModal] = useState<{
    open: boolean;
    initialScope?: WorkExportScope;
    initialSingleChapterId?: string | null;
  }>({ open: false });
  const [rightPanelTab, setRightPanelTab] = useState<'xiaobao' | 'free'>('xiaobao');
  const [freeTabMounted, setFreeTabMounted] = useState(false);
  const [freeChatStreaming, setFreeChatStreaming] = useState(false);
  const [memoryRefreshToken, setMemoryRefreshToken] = useState(0);
  const [coverGenEnabled, setCoverGenEnabled] = useState(false);
  const [coverModalOpen, setCoverModalOpen] = useState(false);
  const [extractTasks, setExtractTasks] = useState<WorkspaceExtractTask[]>([]);
  const [collapsedVolumes, setCollapsedVolumes] = useState<Record<string, boolean>>({});
  const [collapsedInfoSections, setCollapsedInfoSections] = useState<{
    outlines: boolean;
    characters: boolean;
    worldSettings: boolean;
  }>({
    outlines: false,
    characters: false,
    worldSettings: false,
  });
  const [selectedVolumeId, setSelectedVolumeId] = useState<string | null>(null);

  // 切换作品时清理旧作品的后台提取任务与各标签页记忆位置，避免串书
  useEffect(() => {
    setExtractTasks([]);
    lastTabTargetRef.current = {};
  }, [workId]);

  // 字数与保存状态（字数通过独立订阅 store 隔离，选区原文仅存 ref，仅在「有无选区」布尔变化时更新）
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'dirty' | 'conflict' | 'error'>('saved');
  const [saveError, setSaveError] = useState('');
  const wordStatsStoreRef = useRef<WordStatsStore | null>(null);
  if (!wordStatsStoreRef.current) {
    wordStatsStoreRef.current = createWordStatsStore();
  }
  const selectionRef = useRef<SelectionSnapshot>({ text: '', from: 0, to: 0 });
  const [hasEditorSelection, setHasEditorSelection] = useState(false);
  const liveEditorSnapshotRef = useRef<EditorMemorySnapshot | null>(null);
  const [toast, setToast] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [dialog, setDialog] = useState<DialogConfig | null>(null);

  // 右栏收起时 Ctrl+/ 唤起小豹的待派发指令队列（绑定发起作品防跨作品串发）
  const [pendingQuickAction, setPendingQuickAction] = useState<{
    action: QuickAiAction;
    customPrompt?: string;
    selectedText: string;
    currentChapterId: string | null;
    workId: string;
  } | null>(null);

  // 独立正文 AI 工具按章节并行任务池（与右侧小豹对话并发额度完全隔离，同作品支持最多 5 章同时后台运行，切章保留运行与修订结果）
  const [editorAiModels, setEditorAiModels] = useState<PublicModelDTO[]>([]);
  const [editorAiSettings, setEditorAiSettings] = useState<EditorAiSettingsDTO | null>(null);
  const [editorAiSettingsOpen, setEditorAiSettingsOpen] = useState(false);
  const [editorAiRunsByChapter, setEditorAiRunsByChapter] = useState<
    Record<string, EditorAiRunState>
  >({});
  const editorAiRunsRef = useRef<Record<string, EditorAiRunState>>({});
  editorAiRunsRef.current = editorAiRunsByChapter;
  const editorAiAbortsRef = useRef<Map<string, AbortController>>(new Map());
  const editorAiRunSeqMapRef = useRef<Map<string, number>>(new Map());
  const editorAiMountedRef = useRef(true);
  const [editorAiApplying, setEditorAiApplying] = useState(false);
  const editorAiApplyingRef = useRef(false);
  const prevChapterAiStatusRef = useRef<Record<string, ChapterAiBadgeStatus>>({});

  const updateChapterEditorAiRun = useCallback(
    (
      chapterId: string,
      updater: (prev: EditorAiRunState | undefined) => EditorAiRunState | null,
    ) => {
      setEditorAiRunsByChapter((prev) => {
        const nextVal = updater(prev[chapterId]);
        if (nextVal === null) {
          if (!(chapterId in prev)) return prev;
          const copy = { ...prev };
          delete copy[chapterId];
          editorAiRunsRef.current = copy;
          return copy;
        }
        const next = { ...prev, [chapterId]: nextVal };
        editorAiRunsRef.current = next;
        return next;
      });
    },
    [],
  );

  const abortAndClearEditorAiChapter = useCallback(
    (chapterId: string) => {
      const prevSeq = editorAiRunSeqMapRef.current.get(chapterId) ?? 0;
      editorAiRunSeqMapRef.current.set(chapterId, prevSeq + 1);
      const ctrl = editorAiAbortsRef.current.get(chapterId);
      if (ctrl) {
        ctrl.abort();
        editorAiAbortsRef.current.delete(chapterId);
      }
      if (targetRef.current.kind === 'chapter_content' && targetRef.current.id === chapterId) {
        editorRef.current?.clearPendingDiff('editor_ai');
      }
      updateChapterEditorAiRun(chapterId, () => null);
    },
    [updateChapterEditorAiRun],
  );

  const abortAllEditorAiRuns = useCallback(() => {
    for (const [cid, ctrl] of editorAiAbortsRef.current.entries()) {
      const prevSeq = editorAiRunSeqMapRef.current.get(cid) ?? 0;
      editorAiRunSeqMapRef.current.set(cid, prevSeq + 1);
      ctrl.abort();
    }
    editorAiAbortsRef.current.clear();
    editorRef.current?.clearPendingDiff('editor_ai');
    editorAiRunsRef.current = {};
    setEditorAiRunsByChapter({});
  }, []);

  useEffect(() => {
    editorAiMountedRef.current = true;
    return () => {
      editorAiMountedRef.current = false;
      for (const ctrl of editorAiAbortsRef.current.values()) {
        ctrl.abort();
      }
      editorAiAbortsRef.current.clear();
    };
  }, []);

  // 加载可用模型列表与当前作者生效的正文工具配置（默认自动优先 Gemini4hy）
  const loadEditorAiConfig = useCallback(async () => {
    try {
      const [mRes, sRes] = await Promise.all([
        apiFetch<{ models: PublicModelDTO[] }>('/api/models'),
        apiFetch<{ settings: EditorAiSettingsDTO }>('/api/editor-ai/settings'),
      ]);
      if (!editorAiMountedRef.current) return;
      setEditorAiModels(mRes.models);
      setEditorAiSettings(sRes.settings);
    } catch {
      // 弱网失败时不影响主写作区加载，打开设置或触发工具时会重试
    }
  }, []);

  useEffect(() => {
    void loadEditorAiConfig();
  }, [loadEditorAiConfig]);

  // 仅在切换作品时清空上一部作品的全部后台正文工具任务；同作品内切换章节保留后台运行与修订对照结果
  useEffect(() => {
    abortAllEditorAiRuns();
  }, [workId, abortAllEditorAiRuns]);

  const activeEditorAiRun: EditorAiRunState | null =
    target.kind === 'chapter_content' ? (editorAiRunsByChapter[target.id] ?? null) : null;

  // 记忆化派生各章目录状态标（浅比较防流式增量打字期间引发百章目录重渲染）
  const chapterAiStatusMap = useMemo(() => {
    const next: Record<string, ChapterAiBadgeStatus> = {};
    for (const [cid, run] of Object.entries(editorAiRunsByChapter)) {
      if (run.streaming) {
        next[cid] = { status: 'running', action: run.action };
      } else if (run.errorMessage && !run.contentText.trim()) {
        next[cid] = { status: 'error', action: run.action };
      } else if (run.contentText.trim()) {
        next[cid] = { status: 'ready', action: run.action };
      }
    }
    const prev = prevChapterAiStatusRef.current;
    const prevKeys = Object.keys(prev);
    const nextKeys = Object.keys(next);
    if (
      prevKeys.length === nextKeys.length &&
      nextKeys.every(
        (k) => prev[k] && prev[k]!.status === next[k]!.status && prev[k]!.action === next[k]!.action,
      )
    ) {
      return prev;
    }
    prevChapterAiStatusRef.current = next;
    return next;
  }, [editorAiRunsByChapter]);

  // 作品详情表单受控值与字段级编辑基线（防热刷丢编辑，也防保存时旧字段覆盖小豹新写简介）
  const [formTitle, setFormTitle] = useState('');
  const [formWorkType, setFormWorkType] = useState<WorkType>('long');
  const [formPov, setFormPov] = useState<WorkPov>('third_person');
  const [formAudience, setFormAudience] = useState<WorkAudience>('female');
  const [formTags, setFormTags] = useState<string[]>([]);
  const [customTagOpen, setCustomTagOpen] = useState(false);
  const [customTagInput, setCustomTagInput] = useState('');
  const [formSynopsis, setFormSynopsis] = useState('');
  const [formStatus, setFormStatus] = useState<WorkStatus>('writing');
  type WorkDetailFieldKey =
    | 'title'
    | 'workType'
    | 'pov'
    | 'audience'
    | 'tags'
    | 'synopsis'
    | 'status';
  const workDetailBaselineRef = useRef<{
    title: string;
    workType: WorkType;
    pov: WorkPov;
    audience: WorkAudience;
    tags: string[];
    synopsis: string;
    status: WorkStatus;
  } | null>(null);
  /** 作品详情已被用户修改且同时被小豹在服务端改动的重叠字段集合（保存前弹确认，绝不静默覆盖） */
  const workDetailOverlapFieldsRef = useRef<Set<WorkDetailFieldKey>>(new Set());
  const workDetailFormRef = useRef({
    title: formTitle,
    workType: formWorkType,
    pov: formPov,
    audience: formAudience,
    tags: formTags,
    synopsis: formSynopsis,
    status: formStatus,
  });
  workDetailFormRef.current = {
    title: formTitle,
    workType: formWorkType,
    pov: formPov,
    audience: formAudience,
    tags: formTags,
    synopsis: formSynopsis,
    status: formStatus,
  };
  /** 非章节文档被小豹热更新后若处于脏态，进入冲突门控集合，硬拦截后续定时自动保存防覆写 */
  const conflictedDocKeysRef = useRef<Set<string>>(new Set());
  /** 非章节文档在编辑器加载或最后一次成功保存时的服务端基线快照（精确冲突检测与服务端乐观锁依据） */
  const nonChapterBaselineRef = useRef<Map<string, NonChapterDocBaseline>>(new Map());
  /** loadWork 单调请求序号：写入任何作品/目录/表单基线状态前前置校验，杜绝迟到响应覆写 */
  const workLoadSeqRef = useRef(0);
  /** 最新一轮在途 loadWork 请求引用：被取代的并发刷新可等待其返回真正的新快照，绝不吞掉冲突检测 */
  const latestWorkLoadPromiseRef = useRef<Promise<WorkDetailDTO | null> | null>(null);
  /** 热刷新单调代次：杜绝并发/倒序热刷用旧响应覆写新文档或新基线 */
  const agentSyncSeqRef = useRef(0);
  /** 并发工具变更累积桶：同轮/连续工具事件合并作用域后串行排空，避免漏检当前文档冲突 */
  const pendingAgentMutationRef = useRef<{
    workId: string;
    scopes: Set<AgentWorkChangeScope>;
    chapterIds: Set<string>;
    entityIds: Set<string>;
    deletedChapterIds: Set<string>;
    deletedVolumeIds: Set<string>;
  } | null>(null);
  const agentMutationRunningRef = useRef(false);
  /** 待确认删除弹窗真实队列：同轮多个删除请求逐项出队，不互相覆盖 */
  const agentDeleteQueueRef = useRef<
    Array<{ action: AgentActionItemDTO; onConfirm: () => Promise<void> }>
  >([]);
  /** 弹窗占用同步锁（同步占用与释放，解决同事件循环多张删除单互相覆盖问题） */
  const dialogActiveRef = useRef(false);
  const dialogStateRef = useRef<DialogConfig | null>(dialog);
  dialogStateRef.current = dialog;

  // 人物扩展字段受控值与反馈
  const [charAliasesInput, setCharAliasesInput] = useState('');
  const [charRoleType, setCharRoleType] = useState('主要角色');
  const [charStateText, setCharStateText] = useState('');
  const [charMetaStatus, setCharMetaStatus] = useState('');

  const editorRef = useRef<NovelEditorHandle | null>(null);
  const xiaobaoRef = useRef<XiaobaoPanelHandle | null>(null);

  // 串行保存队列、目录观测版本与编辑器乐观锁写入基线分离（目录刷新绝不抬高编辑区写入基线）
  const docQueueRef = useRef<Map<string, Promise<unknown>>>(new Map());
  /** 仅用于跨章缓存失效与目录观测，绝不作为正文 PATCH 的 expectedVersion */
  const catalogChapterVersionRef = useRef<Map<string, number>>(new Map());
  /** 仅在编辑器真实装载章节正文或同一本地保存队列确认落库返回新版本后推进 */
  const editorBaseVersionRef = useRef<Map<string, number>>(new Map());
  const activeDocKeyRef = useRef<string>('work_detail');
  const activeQueueKeyRef = useRef<string>('work_detail');
  const workRef = useRef<WorkDetailDTO | null>(work);
  workRef.current = work;
  const workIdRef = useRef<string>(workId);
  workIdRef.current = workId;
  const activeChapterRef = useRef<ChapterDTO | null>(activeChapter);
  activeChapterRef.current = activeChapter;
  const targetRef = useRef<CenterTarget>(target);
  targetRef.current = target;
  const selectedVolumeIdRef = useRef<string | null>(selectedVolumeId);
  selectedVolumeIdRef.current = selectedVolumeId;
  const leftTabRef = useRef<LeftTab>(leftTab);
  leftTabRef.current = leftTab;
  // 记录「信息 / 正文 / 灵感」三个标签各自上次停留的中间页面，来回切换时精准回到对应视图
  const lastTabTargetRef = useRef<Partial<Record<LeftTab, CenterTarget>>>({});
  if (target.kind === 'chapter_content') {
    lastTabTargetRef.current.content = target;
  } else if (target.kind === 'inspiration') {
    lastTabTargetRef.current.inspiration = target;
  } else if (isInfoCenterTarget(target)) {
    lastTabTargetRef.current.info = target;
  }
  const rightOpenRef = useRef(rightOpen);
  rightOpenRef.current = rightOpen;
  const isCompactRef = useRef(isCompact);
  isCompactRef.current = isCompact;
  const bypassBeforeUnloadRef = useRef(false);
  const saveStateRef = useRef<'saved' | 'saving' | 'dirty' | 'conflict' | 'error'>('saved');
  saveStateRef.current = saveState;
  const navSeqRef = useRef(0);
  const navAbortRef = useRef<AbortController | null>(null);
  const adjacentMapRef = useRef<Record<string, ChapterDTO>>(adjacentMap);
  adjacentMapRef.current = adjacentMap;
  const adjacentInflightRef = useRef<Map<string, number>>(new Map());
  const adjacentFetchSeqRef = useRef(0);
  const adjacentLruRef = useRef<string[]>([]);
  const titleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingTitleRunRef = useRef<(() => Promise<SaveOutcome>) | null>(null);
  const failedTitleRunRef = useRef<(() => Promise<SaveOutcome>) | null>(null);
  const titleEditSeqRef = useRef(0);
  const titleLatestByDocRef = useRef<Map<string, { seq: number; title: string }>>(new Map());
  const charMetaTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingCharMetaRunRef = useRef<(() => Promise<SaveOutcome>) | null>(null);
  const failedCharMetaRunRef = useRef<(() => Promise<SaveOutcome>) | null>(null);

  // 首次打开右侧小豹时触发懒挂载；切作品时重置挂载态并清理跨章缓存与在途导航读请求
  useEffect(() => {
    if (initialOpenXiaobao) {
      setXiaobaoMounted(true);
      setRightOpen(true);
    }
  }, [initialOpenXiaobao, workId]);

  useEffect(() => {
    setXiaobaoBgStatus({
      running: Boolean(work?.xiaobaoRunning),
      pendingDeleteCount: work?.xiaobaoPendingDeleteCount ?? 0,
    });
  }, [work?.id, work?.xiaobaoRunning, work?.xiaobaoPendingDeleteCount]);

  // 窄屏尚未挂载小豹时，页面切回前台或存在已知后台创作时轻量同步小豹状态，避免停留在旧快照
  useEffect(() => {
    if (xiaobaoMounted || !work?.id) return;
    const boundWorkId = work.id;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const syncLightweight = async () => {
      if (disposed || document.hidden || workIdRef.current !== boundWorkId) return;
      try {
        const res = await apiFetch<{
          activeRun?: { runId: string } | null;
          pendingDeleteCount?: number;
        }>(`/api/chat/works/${boundWorkId}/sessions`);
        if (disposed || workIdRef.current !== boundWorkId) return;
        setXiaobaoBgStatus({
          running: Boolean(res.activeRun),
          pendingDeleteCount: res.pendingDeleteCount ?? 0,
        });
      } catch {
        // 静默忽略网络抖动
      }
    };

    const schedule = () => {
      if (disposed || document.hidden) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void syncLightweight().then(schedule);
      }, xiaobaoBgStatusRef.current.running ? 4000 : 15000);
    };

    schedule();
    const onVisibility = () => {
      if (document.hidden) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      } else {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        void syncLightweight().then(schedule);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [xiaobaoMounted, work?.id, xiaobaoBgStatus.running]);

  useEffect(() => {
    if (rightOpen) {
      setXiaobaoMounted(true);
    }
  }, [rightOpen]);

  useEffect(() => {
    navSeqRef.current += 1;
    workLoadSeqRef.current += 1;
    agentSyncSeqRef.current += 1;
    navAbortRef.current?.abort();
    catalogChapterVersionRef.current.clear();
    editorBaseVersionRef.current.clear();
    conflictedDocKeysRef.current.clear();
    nonChapterBaselineRef.current.clear();
    latestWorkLoadPromiseRef.current = null;
    workDetailOverlapFieldsRef.current.clear();
    pendingAgentMutationRef.current = null;
    agentDeleteQueueRef.current = [];
    dialogActiveRef.current = false;
    setAdjacentMap({});
    adjacentInflightRef.current.clear();
    adjacentLruRef.current = [];
    liveEditorSnapshotRef.current = null;
    setPendingQuickAction(null);
    setXiaobaoMounted(rightOpenRef.current);
    return () => {
      navSeqRef.current += 1;
      workLoadSeqRef.current += 1;
      agentSyncSeqRef.current += 1;
      navAbortRef.current?.abort();
      resizeCleanupRef.current?.();
    };
  }, [workId]);

  const showToast = useCallback((type: 'success' | 'error', message: string) => {
    setToast({ type, message });
  }, []);

  useEffect(() => {
    if (!toast || toast.type === 'error') return;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  // 监听视口尺寸，分档收敛侧栏，确保正文编辑区始终舒展
  useEffect(() => {
    const onResize = () => {
      const leftCompact = window.innerWidth < LEFT_COMPACT_BREAKPOINT;
      const rightCompact = window.innerWidth < RIGHT_COMPACT_BREAKPOINT;
      setIsLeftCompact((prev) => {
        if (leftCompact && !prev) setLeftOpen(false);
        return leftCompact;
      });
      setIsCompact((prev) => {
        if (rightCompact && !prev) {
          setLeftOpen(false);
          setRightOpen(false);
        }
        return rightCompact;
      });
      setRightWidth((prev) => clampRightWidth(prev));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 右侧小豹栏宽度拖拽调节（拖拽期间仅用 rAF 直改 DOM 宽度零 React 重渲染，松手一次性落 state 与持久化）
  const handleRightResizeStart = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (isCompactRef.current) return;
      e.preventDefault();
      resizeCleanupRef.current?.();
      const startX = e.clientX;
      const startW = rightWidthRef.current;
      let latestW = startW;
      let rafId: number | null = null;
      setIsResizingRight(true);
      const prevCursor = document.body.style.cursor;
      const prevSelect = document.body.style.userSelect;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const applyDomWidth = () => {
        rafId = null;
        if (rightAsideRef.current) {
          rightAsideRef.current.style.width = `${latestW}px`;
        }
      };

      const onMove = (ev: PointerEvent) => {
        latestW = clampRightWidth(startW + (startX - ev.clientX));
        if (rafId === null) {
          rafId = requestAnimationFrame(applyDomWidth);
        }
      };

      const cleanup = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevSelect;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        resizeCleanupRef.current = null;
      };

      const onUp = () => {
        cleanup();
        setIsResizingRight(false);
        setRightWidth(latestW);
        try {
          localStorage.setItem(RIGHT_WIDTH_STORAGE, String(latestW));
        } catch {
          // 忽略
        }
      };

      resizeCleanupRef.current = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [],
  );

  const resetRightWidth = useCallback(() => {
    const next = clampRightWidth(DEFAULT_RIGHT_WIDTH);
    setRightWidth(next);
    try {
      localStorage.setItem(RIGHT_WIDTH_STORAGE, String(next));
    } catch {
      // 忽略
    }
  }, []);

  // 动态同步浏览器标签页标题
  useEffect(() => {
    if (work?.title) {
      document.title = `${work.title} - 落笔成章`;
    }
  }, [work?.title]);

  const isWorkDetailDirty = useMemo(() => {
    if (target.kind !== 'work_detail' || !work) return false;
    const base = workDetailBaselineRef.current;
    const sameTags = (a: string[], b: string[]) =>
      a.length === b.length && a.every((v, i) => v === b[i]);
    const refTitle = base ? base.title : work.title;
    const refWorkType = base ? base.workType : work.workType;
    const refPov = base ? base.pov : work.pov;
    const refAudience = base ? base.audience : work.audience;
    const refTags = base ? base.tags : work.tags;
    const refSynopsis = base ? base.synopsis : work.synopsis;
    const refStatus = base ? base.status : work.status;
    return (
      (formTitle.trim() || work.title) !== refTitle ||
      formWorkType !== refWorkType ||
      formPov !== refPov ||
      formAudience !== refAudience ||
      !sameTags(formTags, refTags) ||
      formSynopsis !== refSynopsis ||
      formStatus !== refStatus
    );
  }, [
    target.kind,
    work,
    formTitle,
    formWorkType,
    formPov,
    formAudience,
    formTags,
    formSynopsis,
    formStatus,
  ]);
  const isWorkDetailDirtyRef = useRef(false);
  isWorkDetailDirtyRef.current = isWorkDetailDirty;
  const invalidEmptyTitleDocsRef = useRef<Set<string>>(new Set());
  const deletedDocEpochMapRef = useRef<Map<string, number>>(new Map());
  const revLoadSeqRef = useRef(0);

  /** 直接基于最新实时表单 ref 与基线 ref 判定作品详情 7 字段是否有未保存改动（避免 React 渲染滞后漏判） */
  const hasDirtyWorkDetailForm = useCallback((): boolean => {
    const curWork = workRef.current;
    if (!curWork) return false;
    const curForm = workDetailFormRef.current;
    const base = workDetailBaselineRef.current;
    const sameTags = (a: string[], b: string[]) =>
      a.length === b.length && a.every((v, i) => v === b[i]);
    const refTitle = base ? base.title : curWork.title;
    const refWorkType = base ? base.workType : curWork.workType;
    const refPov = base ? base.pov : curWork.pov;
    const refAudience = base ? base.audience : curWork.audience;
    const refTags = base ? base.tags : curWork.tags;
    const refSynopsis = base ? base.synopsis : curWork.synopsis;
    const refStatus = base ? base.status : curWork.status;
    return (
      (curForm.title.trim() || curWork.title) !== refTitle ||
      curForm.workType !== refWorkType ||
      curForm.pov !== refPov ||
      curForm.audience !== refAudience ||
      !sameTags(curForm.tags, refTags) ||
      curForm.synopsis !== refSynopsis ||
      curForm.status !== refStatus
    );
  }, []);

  // 未保存离开页面警告（涵盖正文与作品基础信息 7 字段；用户主动确认版本更新刷新时放行）
  useEffect(() => {
    if (saveState !== 'dirty' && saveState !== 'saving' && !isWorkDetailDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (bypassBeforeUnloadRef.current) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [saveState, isWorkDetailDirty]);

  // 按文档串行化所有写入请求，杜绝并发覆盖和自造 409
  const enqueueDocTask = useCallback(
    <T,>(queueKey: string, task: () => Promise<T>): Promise<T> => {
      const prev = docQueueRef.current.get(queueKey) ?? Promise.resolve();
      const next = prev.catch(() => undefined).then(task);
      docQueueRef.current.set(queueKey, next);
      void next.finally(() => {
        if (docQueueRef.current.get(queueKey) === next) {
          docQueueRef.current.delete(queueKey);
        }
      });
      return next;
    },
    [],
  );

  // 等待某一文档的在途写入全部排空（循环等待直至期间追加的后续写入也全部完成）
  const waitDocQueue = useCallback(async (queueKey: string) => {
    while (true) {
      const pending = docQueueRef.current.get(queueKey);
      if (!pending) break;
      await pending.catch(() => undefined);
      if (docQueueRef.current.get(queueKey) === pending) break;
    }
  }, []);

  /**
   * 作品详情 7 字段严格刷盘与队列排空闸门：
   * 先等待该作品详情队列在途写入全部落库并推进基线，再以实时表单与最新基线复核并做有界补存，
   * 杜绝「保存乙未回时改回甲、跳过补存后放行」或「异步等待期间继续输入」导致的丢稿。
   */
  const flushWorkDetailUntilClean = useCallback(
    async (boundWorkId?: string): Promise<SaveOutcome | 'clean'> => {
      const targetWorkId = boundWorkId ?? workRef.current?.id;
      if (!targetWorkId) return 'clean';
      const queueKey = `${targetWorkId}-work_detail`;
      let worst: SaveOutcome | 'clean' = 'clean';
      const mergeOutcome = (next: SaveOutcome | 'clean') => {
        if (next === 'conflict' || worst === 'conflict') worst = 'conflict';
        else if (next === 'error' || worst === 'error') worst = 'error';
        else if (next === 'saved' && worst === 'clean') worst = 'saved';
      };

      for (let pass = 0; pass < 3; pass += 1) {
        await waitDocQueue(queueKey);
        if (workIdRef.current !== targetWorkId) return 'clean';
        if (!hasDirtyWorkDetailForm()) {
          if (!docQueueRef.current.has(queueKey)) break;
          continue;
        }
        const detailOutcome = await saveWorkDetailsRef.current(undefined, false, { silent: true });
        mergeOutcome(detailOutcome);
        if (detailOutcome === 'conflict' || detailOutcome === 'error') {
          return detailOutcome;
        }
      }

      await waitDocQueue(queueKey);
      if (
        workIdRef.current === targetWorkId &&
        (hasDirtyWorkDetailForm() || docQueueRef.current.has(queueKey))
      ) {
        mergeOutcome('error');
      }
      return worst;
    },
    [waitDocQueue, hasDirtyWorkDetailForm],
  );

  const loadWork = useCallback(
    (options?: {
      preserveWorkDetailForm?: boolean;
      includeInitialChapter?: boolean;
      initialChapterId?: string;
      onInitialChapter?: (chapter: ChapterDTO | null) => void;
    }): Promise<WorkDetailDTO | null> => {
      const boundWorkId = workId;
      const reqSeq = ++workLoadSeqRef.current;
      const task = (async (): Promise<WorkDetailDTO | null> => {
        const qs = new URLSearchParams();
        if (options?.includeInitialChapter) {
          qs.set('includeInitialChapter', '1');
          if (options.initialChapterId) {
            qs.set('initialChapterId', options.initialChapterId);
          }
        }
        const querySuffix = qs.toString() ? `?${qs.toString()}` : '';
        const res = await apiFetch<{
          work: WorkDetailDTO;
          coverGenEnabled?: boolean;
          initialChapter?: ChapterDTO | null;
        }>(`/api/works/${boundWorkId}${querySuffix}`);
        // 任何状态写入前前置校验作品与请求序号：迟到或切书后的旧响应直接丢弃，绝不倒灌目录与表单基线
        if (workIdRef.current !== boundWorkId || workLoadSeqRef.current !== reqSeq) {
          return null;
        }
        if (options?.includeInitialChapter) {
          options.onInitialChapter?.(res.initialChapter ?? null);
        }
        const w = res.work;
        // 目录刷新仅更新观测版本表，绝不推进编辑器当前装载正文的写入乐观锁基线（避免跳过应触发的 409）
        for (const c of w.chapters) {
          const prevVer = catalogChapterVersionRef.current.get(c.id);
          if (prevVer === undefined || c.version > prevVer) {
            catalogChapterVersionRef.current.set(c.id, c.version);
          }
        }
        setWork(w);
        if (typeof res.coverGenEnabled === 'boolean') {
          setCoverGenEnabled(res.coverGenEnabled);
        }
        const preserveDirty =
          Boolean(options?.preserveWorkDetailForm) &&
          targetRef.current.kind === 'work_detail' &&
          workDetailBaselineRef.current !== null;
        const base = workDetailBaselineRef.current;
        const curForm = workDetailFormRef.current;
        const sameTags = (a: string[], b: string[]) =>
          a.length === b.length && a.every((v, i) => v === b[i]);

        if (!preserveDirty || !base) {
          setFormTitle(w.title);
          setFormWorkType(w.workType);
          setFormPov(w.pov);
          setFormAudience(w.audience);
          setFormTags(w.tags);
          setFormSynopsis(w.synopsis);
          setFormStatus(w.status);
          workDetailOverlapFieldsRef.current.clear();
          workDetailBaselineRef.current = {
            title: w.title,
            workType: w.workType,
            pov: w.pov,
            audience: w.audience,
            tags: [...w.tags],
            synopsis: w.synopsis,
            status: w.status,
          };
          return w;
        }

        // 作品详情页热刷新：未编辑字段推进基线并合并最新值；已编辑字段保留起始基线，检测服务端重叠修改并登记冲突
        const nextBaseline = {
          title: base.title,
          workType: base.workType,
          pov: base.pov,
          audience: base.audience,
          tags: [...base.tags],
          synopsis: base.synopsis,
          status: base.status,
        };
        const newlyOverlapped: string[] = [];
        const checkField = <K extends WorkDetailFieldKey>(
          field: K,
        label: string,
        isSameWithBase: boolean,
        isServerSameWithBase: boolean,
        isServerSameWithForm: boolean,
        applyServer: () => void,
      ) => {
        if (isSameWithBase) {
          applyServer();
          workDetailOverlapFieldsRef.current.delete(field);
        } else if (!isServerSameWithBase && !isServerSameWithForm) {
          if (!workDetailOverlapFieldsRef.current.has(field)) {
            newlyOverlapped.push(label);
          }
          workDetailOverlapFieldsRef.current.add(field);
        } else {
          workDetailOverlapFieldsRef.current.delete(field);
        }
      };

      checkField(
        'title',
        '作品名称',
        curForm.title === base.title,
        w.title === base.title,
        w.title === curForm.title,
        () => {
          setFormTitle(w.title);
          nextBaseline.title = w.title;
        },
      );
      checkField(
        'workType',
        '作品篇幅',
        curForm.workType === base.workType,
        w.workType === base.workType,
        w.workType === curForm.workType,
        () => {
          setFormWorkType(w.workType);
          nextBaseline.workType = w.workType;
        },
      );
      checkField(
        'pov',
        '叙事视角',
        curForm.pov === base.pov,
        w.pov === base.pov,
        w.pov === curForm.pov,
        () => {
          setFormPov(w.pov);
          nextBaseline.pov = w.pov;
        },
      );
      checkField(
        'audience',
        '目标读者频道',
        curForm.audience === base.audience,
        w.audience === base.audience,
        w.audience === curForm.audience,
        () => {
          setFormAudience(w.audience);
          nextBaseline.audience = w.audience;
        },
      );
      checkField(
        'tags',
        '题材标签',
        sameTags(curForm.tags, base.tags),
        sameTags(w.tags, base.tags),
        sameTags(w.tags, curForm.tags),
        () => {
          setFormTags(w.tags);
          nextBaseline.tags = [...w.tags];
        },
      );
      checkField(
        'synopsis',
        '作品简介',
        curForm.synopsis === base.synopsis,
        w.synopsis === base.synopsis,
        w.synopsis === curForm.synopsis,
        () => {
          setFormSynopsis(w.synopsis);
          nextBaseline.synopsis = w.synopsis;
        },
      );
      checkField(
        'status',
        '连载状态',
        curForm.status === base.status,
        w.status === base.status,
        w.status === curForm.status,
        () => {
          setFormStatus(w.status);
          nextBaseline.status = w.status;
        },
      );

        workDetailBaselineRef.current = nextBaseline;
        if (newlyOverlapped.length > 0) {
          showToast(
            'error',
            `小豹刚更新了「${newlyOverlapped.join('、')}」，与你当前未保存修改存在重叠；已保留你的输入，保存前会再次请你确认`,
          );
        }
        return w;
      })();
      latestWorkLoadPromiseRef.current = task;
      void task.finally(() => {
        if (latestWorkLoadPromiseRef.current === task) {
          latestWorkLoadPromiseRef.current = null;
        }
      });
      return task;
    },
    [workId, showToast],
  );

  // 每次打开或切入非章节编辑文档时，锁定该编辑器加载的服务端基线快照（后续冲突检测与乐观锁均以此为准）
  const activeNonChapterTargetId = 'id' in target ? target.id : '';
  useEffect(() => {
    const w = workRef.current;
    if (!w) return;
    const base = extractNonChapterBaseline(w, target);
    if (!base) return;
    if (!conflictedDocKeysRef.current.has(base.docKey)) {
      nonChapterBaselineRef.current.set(base.docKey, base);
    }
  }, [work?.id, target.kind, activeNonChapterTargetId]);

  // 后台生成封面时串行轻轮询（完成后再排下一轮，不自杀未完成请求；优先轻量 /cover/status，隐藏暂停、切回补检）
  useEffect(() => {
    if (!work?.coverGenerating) return;
    let disposed = false;
    let inflight = false;
    let nextTimer: ReturnType<typeof setTimeout> | null = null;
    let pollAbort: AbortController | null = null;

    const scheduleNext = () => {
      if (disposed || document.hidden) return;
      if (nextTimer) clearTimeout(nextTimer);
      nextTimer = setTimeout(() => {
        nextTimer = null;
        void pollOnce();
      }, 2500);
    };

    const pollOnce = async () => {
      if (disposed || document.hidden || inflight) return;
      inflight = true;
      const controller = new AbortController();
      pollAbort = controller;
      try {
        const status = await getWorkCoverStatus(workId, controller.signal);
        if (disposed || controller.signal.aborted) return;
        const prevWork = workRef.current;
        const justFinished = Boolean(prevWork?.coverGenerating && !status.coverGenerating);
        setWork((prev) => {
          if (!prev) return prev;
          if (
            prev.coverUrl === status.coverUrl &&
            prev.coverGenerating === status.coverGenerating &&
            prev.coverError === status.coverError &&
            prev.coverNotice === status.coverNotice
          ) {
            return prev;
          }
          return {
            ...prev,
            coverUrl: status.coverUrl,
            coverGenerating: status.coverGenerating,
            coverError: status.coverError,
            coverNotice: status.coverNotice,
          };
        });
        if (justFinished) {
          if (status.coverError) {
            showToast('error', `封面生成失败：${status.coverError}`);
          } else if (status.coverNotice) {
            showToast('success', status.coverNotice);
          } else if (status.coverUrl) {
            showToast('success', '作品封面已绘制完成');
          }
        }
      } catch {
        // 静默容错，待下一轮补检
      } finally {
        if (pollAbort === controller) pollAbort = null;
        inflight = false;
        scheduleNext();
      }
    };

    scheduleNext();
    const onVisibilityChange = () => {
      if (document.hidden) {
        if (nextTimer) {
          clearTimeout(nextTimer);
          nextTimer = null;
        }
      } else {
        if (nextTimer) {
          clearTimeout(nextTimer);
          nextTimer = null;
        }
        void pollOnce();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      disposed = true;
      if (nextTimer) clearTimeout(nextTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      pollAbort?.abort();
    };
  }, [work?.coverGenerating, workId, showToast]);

  const handleStartBackgroundCover = useCallback(async () => {
    if (!work || work.coverGenerating) return;
    try {
      await apiFetch<{ ok: boolean; coverGenerating: boolean }>(
        `/api/works/${work.id}/cover/generate`,
        { method: 'POST' },
      );
      setWork((prev) =>
        prev ? { ...prev, coverGenerating: true, coverError: null } : prev,
      );
      showToast('success', '已开始后台绘制作品封面，可随时继续写正文');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : '启动封面生成失败');
    }
  }, [work, showToast]);

  const flushActiveDocument = useCallback(async (): Promise<SaveOutcome | 'clean'> => {
    let worst: SaveOutcome | 'clean' = 'clean';
    const mergeOutcome = (next: SaveOutcome | 'clean') => {
      if (next === 'conflict' || worst === 'conflict') worst = 'conflict';
      else if (next === 'error' || worst === 'error') worst = 'error';
      else if (next === 'saved' && worst === 'clean') worst = 'saved';
    };

    // 切章/返回/交稿前实际执行所有待保存的防抖标题与人物属性，绝不直接取消丢弃
    if (titleTimerRef.current) {
      clearTimeout(titleTimerRef.current);
      titleTimerRef.current = null;
    }
    if (pendingTitleRunRef.current) {
      const fn = pendingTitleRunRef.current;
      pendingTitleRunRef.current = null;
      mergeOutcome(await fn());
    }

    if (charMetaTimerRef.current) {
      clearTimeout(charMetaTimerRef.current);
      charMetaTimerRef.current = null;
    }
    if (pendingCharMetaRunRef.current) {
      const fn = pendingCharMetaRunRef.current;
      pendingCharMetaRunRef.current = null;
      mergeOutcome(await fn());
    }

    if (editorRef.current) {
      mergeOutcome(await editorRef.current.flushPendingSave());
    }

    // 作品详情页（7 字段）纳入统一刷盘与队列排空：先等在途写入推进基线，再复核实时表单补存，仍有脏字段或后续写则拦截
    if (targetRef.current.kind === 'work_detail') {
      mergeOutcome(await flushWorkDetailUntilClean());
    }

    await waitDocQueue(activeQueueKeyRef.current);
    if (
      targetRef.current.kind === 'work_detail' &&
      workIdRef.current &&
      (hasDirtyWorkDetailForm() || docQueueRef.current.has(`${workIdRef.current}-work_detail`))
    ) {
      mergeOutcome(await flushWorkDetailUntilClean(workIdRef.current));
    }
    if (saveStateRef.current === 'conflict') mergeOutcome('conflict');
    else if (saveStateRef.current === 'error') mergeOutcome('error');
    return worst;
  }, [waitDocQueue, hasDirtyWorkDetailForm, flushWorkDetailUntilClean]);

  const prepareSafeExport = useCallback(
    async (opts?: { checkWorkMetadata?: boolean }): Promise<boolean> => {
      if (opts?.checkWorkMetadata && workRef.current) {
        const base = workDetailBaselineRef.current;
        const curWork = workRef.current;
        const nextTitle = formTitle.trim() || curWork.title;
        const titleChanged = base ? nextTitle !== base.title : nextTitle !== curWork.title;
        const synopsisChanged = base ? formSynopsis !== base.synopsis : formSynopsis !== curWork.synopsis;
        if (titleChanged || synopsisChanged) {
          showToast('error', '作品名称或简介有未保存修改，请先在作品档案中点击「保存作品信息」后再导出');
          return false;
        }
      }

      // 空标题明确拦截，禁止静默回退导出旧章名
      const activeKey = activeDocKeyRef.current;
      const latestTrackedTitle = activeKey ? titleLatestByDocRef.current.get(activeKey) : undefined;
      if (latestTrackedTitle && !latestTrackedTitle.title.trim()) {
        showToast('error', '当前标题不能为空，请先补全标题后再导出');
        return false;
      }
      if (workRef.current?.chapters.some((c) => !c.title.trim())) {
        showToast('error', '存在空白章节标题，请先填写标题后再导出');
        return false;
      }

      const hasFailedTitle = () => failedTitleRunRef.current !== null;
      if (failedTitleRunRef.current) {
        const retryFn = failedTitleRunRef.current;
        const retryOutcome = await retryFn();
        if (retryOutcome === 'error' || retryOutcome === 'conflict' || hasFailedTitle()) {
          showToast('error', '当前标题尚未保存成功，请先解决保存问题后再导出');
          return false;
        }
      }

      const idBefore = editorRef.current?.getIdentity() ?? null;
      const outcome = await flushActiveDocument();
      if (outcome === 'error' || outcome === 'conflict' || hasFailedTitle()) {
        showToast('error', '当前正文或标题尚未成功保存，请先处理保存冲突后再导出');
        return false;
      }

      // 若保存过程中作者继续输入，追加一次刷盘复核；若仍有新输入未落盘则阻止读旧稿
      const idAfter = editorRef.current?.getIdentity() ?? null;
      if (idBefore && idAfter && (idAfter.docKey !== idBefore.docKey || idAfter.editSeq !== idBefore.editSeq)) {
        const secondOutcome = await flushActiveDocument();
        const idFinal = editorRef.current?.getIdentity() ?? null;
        if (
          secondOutcome === 'error' ||
          secondOutcome === 'conflict' ||
          hasFailedTitle() ||
          (idFinal && idFinal.editSeq !== idAfter.editSeq)
        ) {
          showToast('error', '检测到刚刚的新输入仍在保存中，请稍候片刻再点导出');
          return false;
        }
      }
      return true;
    },
    [flushActiveDocument, formTitle, formSynopsis, showToast],
  );

  const openExportModalSafely = useCallback(
    async (initialScope: WorkExportScope, initialSingleChapterId: string | null) => {
      const ready = await prepareSafeExport({ checkWorkMetadata: false });
      if (!ready) return;
      setExportModal({
        open: true,
        initialScope,
        initialSingleChapterId,
      });
    },
    [prepareSafeExport],
  );

  // 注册版本更新前防丢稿钩子：先保护正在回复的小豹对话，再核对所有待保存字段均已落库或经可读回的本机副本兜底，最后通过 URL+sessionStorage 记住当前位置
  useEffect(() => {
    const rememberResumePosition = () => {
      const curTab = leftTabRef.current;
      const curTarget = targetRef.current;
      try {
        const url = new URL(window.location.href);
        url.searchParams.set('resumeTab', curTab);
        url.searchParams.set('resumeKind', curTarget.kind);
        if ('id' in curTarget && curTarget.id) {
          url.searchParams.set('resumeId', curTarget.id);
        } else {
          url.searchParams.delete('resumeId');
        }
        window.history.replaceState(null, '', url.pathname + url.search + url.hash);
      } catch {
        // 忽略 URL 写入异常
      }
      try {
        sessionStorage.setItem(
          `luobi_workspace_resume_${workId}`,
          JSON.stringify({
            leftTab: curTab,
            target: curTarget,
          }),
        );
      } catch {
        // 忽略本地存储受限，URL 参数仍可保证刷新回位
      }
    };

    const flushAuxiliaryOnly = async (): Promise<SaveOutcome | 'clean'> => {
      let worst: SaveOutcome | 'clean' = 'clean';
      const merge = (next: SaveOutcome | 'clean') => {
        if (next === 'conflict' || worst === 'conflict') worst = 'conflict';
        else if (next === 'error' || worst === 'error') worst = 'error';
        else if (next === 'saved' && worst === 'clean') worst = 'saved';
      };
      if (titleTimerRef.current) {
        clearTimeout(titleTimerRef.current);
        titleTimerRef.current = null;
      }
      if (pendingTitleRunRef.current) {
        const fn = pendingTitleRunRef.current;
        pendingTitleRunRef.current = null;
        merge(await fn());
      } else if (failedTitleRunRef.current) {
        merge(await failedTitleRunRef.current());
      }
      if (charMetaTimerRef.current) {
        clearTimeout(charMetaTimerRef.current);
        charMetaTimerRef.current = null;
      }
      if (pendingCharMetaRunRef.current) {
        const fn = pendingCharMetaRunRef.current;
        pendingCharMetaRunRef.current = null;
        merge(await fn());
      } else if (failedCharMetaRunRef.current) {
        merge(await failedCharMetaRunRef.current());
      }
      if (failedTitleRunRef.current || failedCharMetaRunRef.current) {
        merge('error');
      }
      return worst;
    };

    return registerBeforeUpdateHook(async ({ allowWhileStreaming, allowLocalFallback }) => {
      // 小豹已改为服务端后台持续运行，刷新更新不会中断小豹；仅拦截依赖当前页面回填的正文局部工具
      const anyEditorAiStreaming = Object.values(editorAiRunsRef.current).some((r) => r.streaming);
      if (!allowWhileStreaming && anyEditorAiStreaming) {
        return {
          ok: false,
          reason: 'streaming',
          message: '正文工具正在生成润色或续写结果，现在更新会中断本次生成，正文会先自动保存。',
        };
      }

      // 0. 作品基础信息页（7 字段）先等队列排空再复核实时表单与新基线做有界补存；遇冲突、失败或仍有未落库输入一律硬阻断
      if (targetRef.current.kind === 'work_detail') {
        const detailOutcome = await flushWorkDetailUntilClean(workId);
        if (detailOutcome === 'conflict' || detailOutcome === 'error') {
          return {
            ok: false,
            reason: 'hard_blocked',
            message: hasDirtyWorkDetailForm()
              ? '检测到作品基础信息仍有未保存改动（或仍在输入中），请停笔一秒并确认已保存后再更新。'
              : '作品基础信息尚未保存到云端（或存在重叠修改待确认），请先处理后再更新。',
          };
        }
      }

      // 1. 标题（含空白标题校验）与人物属性没有本机草稿恢复通道：若失败必须硬拦截，绝不放行刷新丢改动
      if (activeDocKeyRef.current && invalidEmptyTitleDocsRef.current.has(activeDocKeyRef.current)) {
        return {
          ok: false,
          reason: 'hard_blocked',
          message: '当前标题不能为空，请先补全标题后再更新。',
        };
      }
      const auxOutcome = await flushAuxiliaryOnly();
      if (auxOutcome === 'conflict' || auxOutcome === 'error') {
        return {
          ok: false,
          reason: 'hard_blocked',
          message: '标题或人物设定尚未保存到云端，请先检查网络待保存完成后再更新，避免丢失修改。',
        };
      }

      // 2. 刷盘正文并在保存等待期间检测是否有新输入（最多连续补刷 2 轮，确保最新修订完整落盘）
      let docOutcome: SaveOutcome | 'clean' = 'clean';
      for (let pass = 0; pass < 2; pass++) {
        const seqBefore = editorRef.current?.getEditSeq() ?? 0;
        docOutcome = await flushActiveDocument();
        const seqAfter = editorRef.current?.getEditSeq() ?? 0;
        if (seqAfter === seqBefore) break;
        if (pass === 1) {
          return {
            ok: false,
            reason: 'hard_blocked',
            message: '检测到你仍在输入新内容，请先停笔一秒后再点「保存并更新」，避免刚打的字丢失。',
          };
        }
      }

      // 若刷盘期间又触发了新的防抖或仍有未确认落库的标题/人物属性，再核对一次
      if (
        pendingTitleRunRef.current ||
        pendingCharMetaRunRef.current ||
        failedTitleRunRef.current ||
        failedCharMetaRunRef.current
      ) {
        const secondAux = await flushAuxiliaryOnly();
        if (secondAux === 'conflict' || secondAux === 'error') {
          return {
            ok: false,
            reason: 'hard_blocked',
            message: '标题或人物设定尚未保存到云端，请待保存完成后再更新。',
          };
        }
      }

      if (docOutcome === 'saved' || docOutcome === 'clean') {
        if (
          targetRef.current.kind === 'work_detail' &&
          (hasDirtyWorkDetailForm() || docQueueRef.current.has(`${workId}-work_detail`))
        ) {
          const finalDetail = await flushWorkDetailUntilClean(workId);
          if (finalDetail === 'conflict' || finalDetail === 'error') {
            return {
              ok: false,
              reason: 'hard_blocked',
              message: '作品基础信息仍有未保存改动，已暂停更新以防丢稿，请稍候重试。',
            };
          }
        }
        rememberResumePosition();
        bypassBeforeUnloadRef.current = true;
        return { ok: true };
      }

      // 3. 云端保存失败或冲突时：必须先写入并读回验证本机草稿副本完好，绝不盲目承诺不丢稿
      const backup = editorRef.current?.verifyLocalBackup();
      if (!backup || !backup.backedUp) {
        return {
          ok: false,
          reason: 'hard_blocked',
          message:
            '当前改动暂未能存到云端，且这台设备的临时存储空间受限，为防丢稿已停止更新。请先复制留存正文或待网络恢复后再试。',
        };
      }

      if (allowLocalFallback) {
        // 刷新前再次核对最新编辑序号仍与已读回副本一致
        const latestSeq = editorRef.current?.getEditSeq() ?? 0;
        if (latestSeq !== backup.editSeq) {
          return {
            ok: false,
            reason: 'hard_blocked',
            message: '刚才又有新输入尚未核对备份，请停笔后重新点击更新。',
          };
        }
        rememberResumePosition();
        bypassBeforeUnloadRef.current = true;
        return { ok: true };
      }

      if (docOutcome === 'conflict') {
        return {
          ok: false,
          reason: 'conflict',
          message:
            '本章在别的窗口或设备上刚改过，建议先暂不更新，处理完页顶提示后再更，避免两边内容互相覆盖。',
        };
      }
      return {
        ok: false,
        reason: 'save_failed',
        message:
          '刚才改动暂未传到云端，已核对留在这台设备上，不会丢稿。刷新后点顶部「恢复草稿」即可取回。',
      };
    });
  }, [workId, registerBeforeUpdateHook, flushActiveDocument, flushWorkDetailUntilClean, hasDirtyWorkDetailForm]);

  /**
   * 离开当前编辑文档（切章 / 切非章目标 / 返回书架 / 跳转交稿中心）前的严格防丢稿闸门：
   * 1. 将校验绑定到原账号、原文档键与原编辑序号；
   * 2. 仅在该编辑序号云端保存成功（且标题/人物属性无失败）时直接放行；
   * 3. 若云端保存失败或 409 冲突：必须调用 verifyLocalBackup() 实际写入并回读验证同账号/同文档/同序号的本地草稿；
   *    - 回读失败（如配额满）时硬阻断离开，留在当前编辑器供作者复制/导出内存正文，绝不虚报「已存本机」；
   *    - 回读成功时弹窗由作者显式确认，确认瞬间再次核对编辑序号未发生变化后才执行跳转。
   */
  const ensureSafeToLeaveCurrentDoc = useCallback(
    async (
      actionLabel: string,
      onConfirmedVerifiedLeave: () => void | Promise<void>,
    ): Promise<boolean> => {
      // 作品详情页（7 字段）离开前先排空在途队列再复核实时表单补存；遇冲突、失败或持续输入阻断离开防丢稿
      if (targetRef.current.kind === 'work_detail') {
        const detailRes = await flushWorkDetailUntilClean(workIdRef.current);
        if (detailRes === 'conflict' || detailRes === 'error') {
          showToast(
            'error',
            hasDirtyWorkDetailForm()
              ? `作品基础信息仍有未保存改动，请停笔并确认已保存后再${actionLabel}`
              : `作品基础信息尚未保存，请先处理后再${actionLabel}`,
          );
          return false;
        }
      }

      if (activeDocKeyRef.current && invalidEmptyTitleDocsRef.current.has(activeDocKeyRef.current)) {
        showToast('error', `当前标题不能为空，请先补全标题后再${actionLabel}`);
        return false;
      }

      const idBefore = editorRef.current?.getIdentity() ?? null;
      let flushRes: SaveOutcome | 'clean' = 'clean';

      for (let pass = 0; pass < 2; pass += 1) {
        const seqBefore = editorRef.current?.getEditSeq() ?? 0;
        flushRes = await flushActiveDocument();
        const seqAfter = editorRef.current?.getEditSeq() ?? 0;
        if (seqAfter === seqBefore) break;
        if (pass === 1) {
          showToast('error', `检测到你仍在输入新内容，请停笔片刻后再${actionLabel}`);
          return false;
        }
      }

      const auxFailed = Boolean(failedTitleRunRef.current || failedCharMetaRunRef.current);
      const docFailed =
        flushRes === 'conflict' ||
        flushRes === 'error' ||
        saveStateRef.current === 'conflict' ||
        saveStateRef.current === 'error';

      if (!auxFailed && !docFailed) {
        // 放行离开前再次复核作品详情无脏字段且队列无后续写，堵住异步等待期间的新输入
        if (
          targetRef.current.kind === 'work_detail' &&
          (hasDirtyWorkDetailForm() || docQueueRef.current.has(`${workIdRef.current}-work_detail`))
        ) {
          const finalDetail = await flushWorkDetailUntilClean(workIdRef.current);
          if (finalDetail === 'conflict' || finalDetail === 'error') {
            showToast('error', `作品基础信息仍有未保存改动，请待保存成功后再${actionLabel}`);
            return false;
          }
        }
        return true;
      }

      // 标题或人物属性没有本机草稿恢复通道：若云端保存失败一律硬拦截，避免静默丢失
      if (auxFailed) {
        showToast('error', `标题或人物属性尚未同步到云端，已留在当前页，请待保存成功后再${actionLabel}`);
        return false;
      }

      // 正文保存冲突或失败：先按原账号、文档与编辑序号执行真实写入与回读验证
      const backup = editorRef.current?.verifyLocalBackup();
      const identityMatches =
        Boolean(backup) &&
        (!idBefore || (backup!.userId === idBefore.userId && backup!.docKey === idBefore.docKey));

      if (!backup || !backup.backedUp || !identityMatches) {
        setDialog({
          mode: 'confirm',
          danger: true,
          title: `无法安全${actionLabel}：未同步正文尚未备份`,
          description:
            '当前最新改动尚未同步到云端，且这台设备的临时存储空间已满（系统未删任何未同步旧稿）。为防止丢稿，已留在当前编辑器，请先点击编辑区上方的「复制正文」或「导出 TXT 备份」，或待网络恢复后再试。',
          confirmLabel: '留在此页备份',
          onConfirm: () => {
            // 留在当前页，绝不切走或清空内存正文
          },
        });
        return false;
      }

      const verifiedUserId = backup.userId;
      const verifiedDocKey = backup.docKey;
      const verifiedEditSeq = backup.editSeq;
      const isConflict = flushRes === 'conflict' || saveStateRef.current === 'conflict';

      setDialog({
        mode: 'confirm',
        danger: true,
        title: isConflict ? '当前文档存在版本冲突' : '当前内容尚未同步到云端',
        description: isConflict
          ? `最新改动（第 ${verifiedEditSeq} 次编辑）因版本冲突未能写入云端，已核对可读回本机草稿。确定仍要${actionLabel}吗？`
          : `最新改动（第 ${verifiedEditSeq} 次编辑）暂未传到云端，已核对可读回本机草稿，云端仍是旧版本。确定仍要${actionLabel}吗？`,
        confirmLabel: `仍然${actionLabel}`,
        onConfirm: async () => {
          const latestId = editorRef.current?.getIdentity();
          if (
            latestId &&
            (latestId.userId !== verifiedUserId ||
              latestId.docKey !== verifiedDocKey ||
              latestId.editSeq !== verifiedEditSeq)
          ) {
            showToast('error', `检测到又有新输入尚未核对备份，已取消${actionLabel}，请重新操作`);
            return;
          }
          await onConfirmedVerifiedLeave();
        },
      });
      return false;
    },
    [flushActiveDocument, showToast, flushWorkDetailUntilClean, hasDirtyWorkDetailForm],
  );

  // 注册浏览器后退/前进（popstate）防丢稿守卫，切出当前工作台前必须通过同一离开闸门
  useEffect(() => {
    if (!registerBeforeRouteLeave) return;
    return registerBeforeRouteLeave(ensureSafeToLeaveCurrentDoc);
  }, [registerBeforeRouteLeave, ensureSafeToLeaveCurrentDoc]);

  const openChapter = useCallback(
    async (
      chapterId: string,
      mode: 'content' | 'outline' = 'content',
      options?: {
        forceReloadEditor?: boolean;
        skipFlush?: boolean;
        reuseNavSeq?: number;
        keepLeftOpen?: boolean;
        /** 仅初始化首屏进入目标章节时一次性传入的同响应预载章节快照 */
        preloadedChapter?: ChapterDTO | null;
      },
    ) => {
      // 所有目标切换共用同一导航代次与读请求取消控制器；若由新建章等上层意图传入 reuseNavSeq 则复用同一令牌
      let seq: number;
      const boundWorkId = workIdRef.current;
      if (options?.reuseNavSeq !== undefined) {
        if (navSeqRef.current !== options.reuseNavSeq) {
          return;
        }
        seq = options.reuseNavSeq;
      } else {
        seq = ++navSeqRef.current;
      }
      navAbortRef.current?.abort();

      if (!options?.skipFlush) {
        const canLeave = await ensureSafeToLeaveCurrentDoc('切换章节', () =>
          openChapter(chapterId, mode, {
            ...options,
            skipFlush: true,
            reuseNavSeq: undefined,
            preloadedChapter: undefined,
          }),
        );
        if (!canLeave) return;
      }
      if (navSeqRef.current !== seq || workIdRef.current !== boundWorkId) {
        return;
      }

      const identityBeforeFetch = editorRef.current?.getIdentity() ?? null;
      const controller = new AbortController();
      navAbortRef.current = controller;
      try {
        // 仅首次进入作品由初始化流程显式传入同响应预载快照时复用一次，强制重载/历史恢复/后续切章一律拉云端最新
        const preloaded =
          !options?.forceReloadEditor &&
          options?.preloadedChapter &&
          options.preloadedChapter.workId === boundWorkId &&
          options.preloadedChapter.id === chapterId
            ? options.preloadedChapter
            : null;
        const res = preloaded
          ? { chapter: preloaded }
          : await apiFetch<{ chapter: ChapterDTO }>(
              `/api/works/${boundWorkId}/chapters/${chapterId}`,
              { signal: controller.signal },
            );
        if (
          controller.signal.aborted ||
          navSeqRef.current !== seq ||
          workIdRef.current !== boundWorkId
        ) {
          return;
        }

        // 实际离开旧文档前二次复核：若等待章节 GET 期间用户继续编辑了旧文档或作品详情表单，必须重新保存或停留（覆盖 skipFlush 路径）
        if (!options?.skipFlush) {
          const identityAfterFetch = editorRef.current?.getIdentity() ?? null;
          const editedDuringFetch =
            Boolean(identityAfterFetch) &&
            (!identityBeforeFetch ||
              identityAfterFetch!.userId !== identityBeforeFetch.userId ||
              identityAfterFetch!.docKey !== identityBeforeFetch.docKey ||
              identityAfterFetch!.editSeq !== identityBeforeFetch.editSeq);
          if (editedDuringFetch) {
            const stillSafe = await ensureSafeToLeaveCurrentDoc('切换章节', () =>
              openChapter(chapterId, mode, {
                ...options,
                skipFlush: true,
                reuseNavSeq: undefined,
              }),
            );
            if (!stillSafe) return;
            if (navSeqRef.current !== seq || workIdRef.current !== boundWorkId) {
              return;
            }
          }
        }
        if (
          targetRef.current.kind === 'work_detail' &&
          (hasDirtyWorkDetailForm() || docQueueRef.current.has(`${boundWorkId}-work_detail`))
        ) {
          const detailStillSafe = await flushWorkDetailUntilClean(boundWorkId);
          if (detailStillSafe === 'conflict' || detailStillSafe === 'error') {
            showToast('error', '作品基础信息在加载章节期间有未保存修改，已留在当前页，请先处理后再切换章节');
            return;
          }
          if (navSeqRef.current !== seq || workIdRef.current !== boundWorkId) {
            return;
          }
        }

        // 编辑器实际装载该版本章节后，同步推进目录观测版本与编辑器乐观锁写入基线
        const prevCatalogVer = catalogChapterVersionRef.current.get(res.chapter.id);
        if (prevCatalogVer === undefined || res.chapter.version >= prevCatalogVer) {
          catalogChapterVersionRef.current.set(res.chapter.id, res.chapter.version);
        }
        editorBaseVersionRef.current.set(res.chapter.id, res.chapter.version);
        setActiveChapter(res.chapter);
        setSelectedVolumeId(res.chapter.volumeId);
        setSaveState('saved');
        setSaveError('');
        wordStatsStoreRef.current?.set({ docWords: res.chapter.wordCount, selectedWords: 0 });
        selectionRef.current = { text: '', from: 0, to: 0 };
        setHasEditorSelection(false);
        const nextDocKey =
          mode === 'content' ? `ch-content-${res.chapter.id}` : `ch-outline-${res.chapter.id}`;
        liveEditorSnapshotRef.current = {
          userId: user?.id || 'anon',
          docKey: nextDocKey,
          instanceEpoch: 0,
          editSeq: 0,
          title: res.chapter.title,
          text: mode === 'content' ? res.chapter.contentText : res.chapter.outlineText,
          updatedAt: new Date().toISOString(),
        };
        setTarget({
          kind: mode === 'content' ? 'chapter_content' : 'chapter_outline',
          id: chapterId,
        });
        if (options?.forceReloadEditor) {
          setReloadNonce((n) => n + 1);
        }
        if (isLeftCompact && !options?.keepLeftOpen) setLeftOpen(false);
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) {
          return;
        }
        throw err;
      } finally {
        if (navAbortRef.current === controller) {
          navAbortRef.current = null;
        }
      }
    },
    [ensureSafeToLeaveCurrentDoc, isLeftCompact, user?.id, hasDirtyWorkDetailForm, flushWorkDetailUntilClean, showToast],
  );

  const switchNonChapterTarget = useCallback(
    async (
      nextTarget: CenterTarget,
      options?: { skipFlush?: boolean; keepLeftOpen?: boolean },
    ) => {
      // 切向非章目标时同样递增统一导航代次并中止在途章节读请求，杜绝迟到章节响应把视图拉回章节
      const seq = ++navSeqRef.current;
      const boundWorkId = workIdRef.current;
      navAbortRef.current?.abort();

      if (!options?.skipFlush) {
        const canLeave = await ensureSafeToLeaveCurrentDoc('切换文档', () =>
          switchNonChapterTarget(nextTarget, {
            skipFlush: true,
            keepLeftOpen: options?.keepLeftOpen,
          }),
        );
        if (!canLeave) return;
      }
      if (navSeqRef.current !== seq || workIdRef.current !== boundWorkId) {
        return;
      }
      if (
        targetRef.current.kind === 'work_detail' &&
        nextTarget.kind !== 'work_detail' &&
        (hasDirtyWorkDetailForm() || docQueueRef.current.has(`${boundWorkId}-work_detail`))
      ) {
        const detailStillSafe = await flushWorkDetailUntilClean(boundWorkId);
        if (detailStillSafe === 'conflict' || detailStillSafe === 'error') {
          showToast('error', '作品基础信息尚未保存，已留在当前页，请先处理后再切换文档');
          return;
        }
        if (navSeqRef.current !== seq || workIdRef.current !== boundWorkId) {
          return;
        }
      }
      setSaveState('saved');
      setSaveError('');
      if (nextTarget.kind === 'volume_outline') {
        setSelectedVolumeId(nextTarget.id);
      }
      setTarget(nextTarget);
      if (isLeftCompact && !options?.keepLeftOpen) setLeftOpen(false);
    },
    [ensureSafeToLeaveCurrentDoc, isLeftCompact, hasDirtyWorkDetailForm, flushWorkDetailUntilClean, showToast],
  );

  // 初始化加载工作台（若由版本更新刷新回来，优先从 URL 参数或 sessionStorage 精准恢复原章节与栏位；成功后再清除一次性回位标记）
  useEffect(() => {
    setLoading(true);
    setSelectedVolumeId(null);
    void (async () => {
      const resumeKey = `luobi_workspace_resume_${workId}`;
      const clearResumeState = () => {
        try {
          sessionStorage.removeItem(resumeKey);
        } catch {
          // 忽略
        }
        try {
          const url = new URL(window.location.href);
          if (
            url.searchParams.has('resumeTab') ||
            url.searchParams.has('resumeKind') ||
            url.searchParams.has('resumeId')
          ) {
            url.searchParams.delete('resumeTab');
            url.searchParams.delete('resumeKind');
            url.searchParams.delete('resumeId');
            window.history.replaceState(null, '', url.pathname + url.search + url.hash);
          }
        } catch {
          // 忽略
        }
      };

      const readResumeState = (): { leftTab?: LeftTab; target?: CenterTarget } | null => {
        try {
          const params = new URLSearchParams(window.location.search);
          const kind = params.get('resumeKind');
          const id = params.get('resumeId') || '';
          const tab = params.get('resumeTab');
          const validTab: LeftTab | undefined =
            tab === 'info' || tab === 'content' || tab === 'inspiration' ? tab : undefined;
          if (kind === 'work_detail' || kind === 'work_outline') {
            return { leftTab: validTab, target: { kind } };
          }
          if (
            (kind === 'volume_outline' ||
              kind === 'chapter_outline' ||
              kind === 'chapter_content' ||
              kind === 'character' ||
              kind === 'world_setting' ||
              kind === 'inspiration') &&
            id
          ) {
            return { leftTab: validTab, target: { kind, id } };
          }
        } catch {
          // 忽略 URL 读取异常
        }
        try {
          const raw = sessionStorage.getItem(resumeKey);
          if (raw) {
            return JSON.parse(raw) as { leftTab?: LeftTab; target?: CenterTarget };
          }
        } catch {
          // 忽略存储受限
        }
        return null;
      };

      try {
        // 工作台打开后静默预热封面预览、记忆抽屉与设定提取弹窗分包，点击时同步直出零等待
        window.setTimeout(() => {
          void CoverModal.preload().catch(() => {});
          void MemoryDrawer.preload().catch(() => {});
          void SettingsExtractModal.preload().catch(() => {});
        }, 120);
        const saved = readResumeState();
        const savedTarget = saved?.target;
        const requestedInitialChapterId =
          savedTarget &&
          (savedTarget.kind === 'chapter_content' || savedTarget.kind === 'chapter_outline')
            ? savedTarget.id
            : undefined;
        let preloadedChapter: ChapterDTO | null = null;
        const w = await loadWork({
          includeInitialChapter: initialTab === 'content' || Boolean(requestedInitialChapterId),
          initialChapterId: requestedInitialChapterId,
          onInitialChapter: (ch) => {
            preloadedChapter = ch;
          },
        });
        if (!w) return;
        let resumed = false;

        if (savedTarget && typeof savedTarget.kind === 'string') {
          if (
            (savedTarget.kind === 'chapter_content' || savedTarget.kind === 'chapter_outline') &&
            w.chapters.some((c) => c.id === savedTarget.id)
          ) {
            const restoredTab: LeftTab =
              saved?.leftTab === 'info' ||
              saved?.leftTab === 'content' ||
              saved?.leftTab === 'inspiration'
                ? saved.leftTab
                : 'content';
            const mode = savedTarget.kind === 'chapter_outline' ? 'outline' : 'content';
            // 章节请求遇到切换期短暂波动时自动退避重试 1 次，成功后再消费回位记录；仍失败则保留记录不静默掉回第一章
            let opened = false;
            let lastErr: unknown = null;
            for (let attempt = 0; attempt < 2; attempt++) {
              const chapterSnapshot = attempt === 0 ? preloadedChapter : null;
              preloadedChapter = null;
              try {
                await openChapter(savedTarget.id, mode, {
                  skipFlush: true,
                  preloadedChapter: chapterSnapshot,
                });
                opened = true;
                break;
              } catch (err) {
                lastErr = err;
                if (attempt === 0) {
                  await new Promise((r) => setTimeout(r, 400));
                }
              }
            }
            if (opened) {
              setLeftTab(restoredTab);
              clearResumeState();
              resumed = true;
            } else {
              setLeftTab(restoredTab);
              showToast(
                'error',
                lastErr instanceof Error
                  ? `未能恢复原章节（${lastErr.message}），请刷新页面重试`
                  : '未能恢复原章节，请刷新页面重试',
              );
              return;
            }
          } else if (
            savedTarget.kind === 'work_detail' ||
            savedTarget.kind === 'work_outline' ||
            (savedTarget.kind === 'volume_outline' && w.volumes.some((v) => v.id === savedTarget.id)) ||
            (savedTarget.kind === 'character' && w.characters.some((c) => c.id === savedTarget.id)) ||
            (savedTarget.kind === 'world_setting' && w.worldSettings.some((s) => s.id === savedTarget.id)) ||
            (savedTarget.kind === 'inspiration' && w.inspirations.some((i) => i.id === savedTarget.id))
          ) {
            // 恢复到非章节目标时直接丢弃首章预载快照，绝不留存供后续误用
            preloadedChapter = null;
            if (
              saved?.leftTab === 'info' ||
              saved?.leftTab === 'content' ||
              saved?.leftTab === 'inspiration'
            ) {
              setLeftTab(saved.leftTab);
            }
            if (savedTarget.kind === 'volume_outline') {
              setSelectedVolumeId(savedTarget.id);
            }
            setTarget(savedTarget);
            clearResumeState();
            resumed = true;
          } else {
            // 原章节或条目已被删除，清理失效回位记录
            preloadedChapter = null;
            clearResumeState();
          }
        }

        if (!resumed) {
          if (initialTab === 'content' && w.chapters[0]) {
            setLeftTab('content');
            const chapterSnapshot = preloadedChapter;
            preloadedChapter = null;
            await openChapter(w.chapters[0].id, 'content', {
              skipFlush: true,
              preloadedChapter: chapterSnapshot,
            });
          } else {
            preloadedChapter = null;
            setLeftTab('info');
            setTarget({ kind: 'work_detail' });
          }
        }
      } catch (err) {
        showToast('error', err instanceof Error ? err.message : '加载作品失败');
      } finally {
        setLoading(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workId, initialTab]);

  // 右栏展开后自动派发此前挂起的快捷 AI 指令
  useEffect(() => {
    if (rightOpen && pendingQuickAction && xiaobaoRef.current) {
      xiaobaoRef.current.triggerQuickAction(pendingQuickAction);
      setPendingQuickAction(null);
    }
  }, [rightOpen, pendingQuickAction]);

  // 按卷预分组并按 sortOrder 排好序，彻底消除左栏目录与跨章滚动每次渲染 O(V*C log C) 过滤排序
  const chaptersByVolume = useMemo(() => {
    const map = new Map<string, ChapterSummaryDTO[]>();
    if (!work) return map;
    for (const ch of work.chapters) {
      let list = map.get(ch.volumeId);
      if (!list) {
        list = [];
        map.set(ch.volumeId, list);
      }
      list.push(ch);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.sortOrder - b.sortOrder);
    }
    return map;
  }, [work?.chapters]);

  // 跨章滚动：仅拉取当前章前后各 2 章（LRU 上限 10 章 + 版本失效 + 在途去重 + 避免保存重触发）
  const orderedChapterIds = useMemo(() => {
    if (!work) return [];
    const list: string[] = [];
    for (const v of work.volumes) {
      const chs = chaptersByVolume.get(v.id);
      if (!chs) continue;
      for (const c of chs) list.push(c.id);
    }
    return list;
  }, [work?.volumes, chaptersByVolume]);

  const activeChapterId = activeChapter?.id ?? null;

  useEffect(() => {
    if (!crossChapter || target.kind !== 'chapter_content' || !activeChapterId) return;
    const idx = orderedChapterIds.indexOf(activeChapterId);
    if (idx < 0) return;

    const windowIds = [
      ...orderedChapterIds.slice(Math.max(0, idx - 2), idx),
      ...orderedChapterIds.slice(idx + 1, idx + 3),
    ];
    const cachedMap = adjacentMapRef.current;
    const inflight = adjacentInflightRef.current;

    // 命中邻章缓存时刷新 LRU 活跃顺序，避免常读邻章被过早淘汰
    const lru = adjacentLruRef.current;
    for (const id of windowIds) {
      if (cachedMap[id]) {
        const pos = lru.indexOf(id);
        if (pos >= 0) lru.splice(pos, 1);
        lru.push(id);
      }
    }

    const neighborIds = windowIds.filter((id) => {
      if (inflight.has(id)) return false;
      const cached = cachedMap[id];
      if (!cached || cached.workId !== workId) return true;
      const knownVer = catalogChapterVersionRef.current.get(id);
      return knownVer !== undefined && cached.version < knownVer;
    });
    if (neighborIds.length === 0) return;

    const fetchSeq = ++adjacentFetchSeqRef.current;
    const controller = new AbortController();
    const boundWorkId = workId;
    for (const id of neighborIds) inflight.set(id, fetchSeq);

    const releaseOwnedInflight = () => {
      for (const id of neighborIds) {
        if (inflight.get(id) === fetchSeq) {
          inflight.delete(id);
        }
      }
    };

    void apiFetch<{ chapters: ChapterDTO[] }>(
      `/api/works/${boundWorkId}/chapters-batch?ids=${neighborIds.join(',')}`,
      { signal: controller.signal },
    )
      .then((res) => {
        if (controller.signal.aborted || workIdRef.current !== boundWorkId) return;
        for (const ch of res.chapters) {
          const prevVer = catalogChapterVersionRef.current.get(ch.id);
          if (prevVer === undefined || ch.version > prevVer) {
            catalogChapterVersionRef.current.set(ch.id, ch.version);
          }
          const pos = adjacentLruRef.current.indexOf(ch.id);
          if (pos >= 0) adjacentLruRef.current.splice(pos, 1);
          adjacentLruRef.current.push(ch.id);
        }
        setAdjacentMap((prev) =>
          upsertAdjacentChapters(
            prev,
            res.chapters,
            catalogChapterVersionRef.current,
            adjacentLruRef.current,
          ),
        );
      })
      .catch(() => {})
      .finally(() => {
        releaseOwnedInflight();
      });

    return () => {
      // 清理时同步交还本次请求持有的在途键再 abort，确保下一次 effect 立即可重新拉取共同邻章
      releaseOwnedInflight();
      controller.abort();
    };
  }, [crossChapter, target.kind, activeChapterId, orderedChapterIds, workId]);

  const { prevChapters, nextChapters } = useMemo(() => {
    if (!crossChapter || target.kind !== 'chapter_content' || !activeChapterId) {
      return { prevChapters: [], nextChapters: [] };
    }
    const idx = orderedChapterIds.indexOf(activeChapterId);
    const prevIds = idx > 0 ? orderedChapterIds.slice(Math.max(0, idx - 2), idx) : [];
    const nextIds = idx >= 0 ? orderedChapterIds.slice(idx + 1, idx + 3) : [];
    const mapPreview = (id: string) => {
      const ch = adjacentMap[id];
      if (!ch) return null;
      return {
        id: ch.id,
        title: ch.title,
        wordCount: ch.wordCount,
        contentText: ch.contentText,
      };
    };
    return {
      prevChapters: prevIds.map(mapPreview).filter((x): x is NonNullable<typeof x> => Boolean(x)),
      nextChapters: nextIds.map(mapPreview).filter((x): x is NonNullable<typeof x> => Boolean(x)),
    };
  }, [crossChapter, target.kind, activeChapterId, orderedChapterIds, adjacentMap]);

  // 选中人物卡片时同步额外字段（单行状态框仅编辑作者手动维护段，不覆盖长篇记忆自动动态）
  useEffect(() => {
    if (target.kind === 'character' && work) {
      const ch = work.characters.find((c) => c.id === target.id);
      if (ch) {
        setCharAliasesInput(ch.aliases.join('、'));
        setCharRoleType(ch.roleType);
        setCharStateText(splitCharacterStateText(ch.currentStateText).manual);
        setCharMetaStatus('');
      }
    }
  }, [target, work?.id]);

  /** 删除确认成功后定向清理该实体残留的待存/失败/冲突句柄并递增失效代次，防止在途迟到回包覆写或 404 死锁 */
  const clearDeletedDocsPendingState = useCallback((deletedDocKeys: ReadonlyArray<string>) => {
    if (deletedDocKeys.length === 0) return;
    const keySet = new Set(deletedDocKeys);
    for (const key of keySet) {
      deletedDocEpochMapRef.current.set(key, (deletedDocEpochMapRef.current.get(key) ?? 0) + 1);
      conflictedDocKeysRef.current.delete(key);
      titleLatestByDocRef.current.delete(key);
      nonChapterBaselineRef.current.delete(key);
      invalidEmptyTitleDocsRef.current.delete(key);
    }
    const activeKey = activeDocKeyRef.current;
    if (activeKey && keySet.has(activeKey)) {
      if (titleTimerRef.current) {
        clearTimeout(titleTimerRef.current);
        titleTimerRef.current = null;
      }
      pendingTitleRunRef.current = null;
      failedTitleRunRef.current = null;
      if (charMetaTimerRef.current) {
        clearTimeout(charMetaTimerRef.current);
        charMetaTimerRef.current = null;
      }
      pendingCharMetaRunRef.current = null;
      failedCharMetaRunRef.current = null;
      setCharMetaStatus('');
      setSaveState('saved');
      setSaveError('');
    }
  }, []);

  async function saveWorkDetails(
    e?: React.FormEvent,
    forceOverwriteOverlap = false,
    options?: { silent?: boolean },
  ): Promise<SaveOutcome | 'clean'> {
    e?.preventDefault();
    const currentWork = workRef.current;
    if (!currentWork) return 'clean';
    const curForm = workDetailFormRef.current;
    const base = workDetailBaselineRef.current;
    const sameTags = (a: string[], b: string[]) =>
      a.length === b.length && a.every((v, i) => v === b[i]);
    const patchPayload: Record<string, unknown> = {};
    const changedFieldKeys: WorkDetailFieldKey[] = [];
    const nextTitle = curForm.title.trim() || currentWork.title;
    if (!base || nextTitle !== base.title) {
      patchPayload.title = nextTitle;
      changedFieldKeys.push('title');
    }
    if (!base || curForm.workType !== base.workType) {
      patchPayload.workType = curForm.workType;
      changedFieldKeys.push('workType');
    }
    if (!base || curForm.pov !== base.pov) {
      patchPayload.pov = curForm.pov;
      changedFieldKeys.push('pov');
    }
    if (!base || curForm.audience !== base.audience) {
      patchPayload.audience = curForm.audience;
      changedFieldKeys.push('audience');
    }
    if (!base || !sameTags(curForm.tags, base.tags)) {
      patchPayload.tags = curForm.tags;
      changedFieldKeys.push('tags');
    }
    if (!base || curForm.synopsis !== base.synopsis) {
      patchPayload.synopsis = curForm.synopsis;
      changedFieldKeys.push('synopsis');
    }
    if (!base || curForm.status !== base.status) {
      patchPayload.status = curForm.status;
      changedFieldKeys.push('status');
    }

    if (Object.keys(patchPayload).length === 0) {
      workDetailOverlapFieldsRef.current.clear();
      if (!options?.silent) showToast('success', '作品基础信息已是最新');
      return 'clean';
    }

    const fieldLabelMap: Record<WorkDetailFieldKey, string> = {
      title: '作品名称',
      workType: '作品篇幅',
      pov: '叙事视角',
      audience: '目标读者频道',
      tags: '题材标签',
      synopsis: '作品简介',
      status: '连载状态',
    };
    const overlapLabels = changedFieldKeys
      .filter((k) => workDetailOverlapFieldsRef.current.has(k))
      .map((k) => fieldLabelMap[k]);
    if (!forceOverwriteOverlap && overlapLabels.length > 0) {
      dialogActiveRef.current = true;
      setDialog({
        mode: 'confirm',
        title: '检测到作品信息重叠修改',
        description: `小豹刚才已更新「${overlapLabels.join('、')}」，与你当前的编辑存在重叠。继续保存将以你当前输入覆盖小豹的修改；你也可以点“取消”先查看最新内容。`,
        confirmLabel: '仍以我的内容覆盖',
        onConfirm: () => {
          void saveWorkDetails(undefined, true);
        },
      });
      return 'conflict';
    }

    const committedSnapshot = {
      title: nextTitle,
      workType: curForm.workType,
      pov: curForm.pov,
      audience: curForm.audience,
      tags: [...curForm.tags],
      synopsis: curForm.synopsis,
      status: curForm.status,
    };

    return enqueueDocTask<SaveOutcome>(`${currentWork.id}-work_detail`, async () => {
      setSaveState('saving');
      try {
        await apiFetch<{ ok: boolean }>(`/api/works/${currentWork.id}`, {
          method: 'PATCH',
          body: JSON.stringify(patchPayload),
        });
        // 仅推进本次实际提交成功的字段基线，保留保存期间用户继续打字的新改动，绝不覆写手稿
        const prevBase = workDetailBaselineRef.current ?? committedSnapshot;
        workDetailBaselineRef.current = {
          title: changedFieldKeys.includes('title') ? committedSnapshot.title : prevBase.title,
          workType: changedFieldKeys.includes('workType') ? committedSnapshot.workType : prevBase.workType,
          pov: changedFieldKeys.includes('pov') ? committedSnapshot.pov : prevBase.pov,
          audience: changedFieldKeys.includes('audience') ? committedSnapshot.audience : prevBase.audience,
          tags: changedFieldKeys.includes('tags') ? [...committedSnapshot.tags] : [...prevBase.tags],
          synopsis: changedFieldKeys.includes('synopsis') ? committedSnapshot.synopsis : prevBase.synopsis,
          status: changedFieldKeys.includes('status') ? committedSnapshot.status : prevBase.status,
        };
        for (const k of changedFieldKeys) {
          workDetailOverlapFieldsRef.current.delete(k);
        }
        await loadWork({ preserveWorkDetailForm: true });
        setSaveState('saved');
        if (!options?.silent) showToast('success', '作品基础信息已保存');
        return 'saved';
      } catch (err) {
        setSaveState('error');
        setSaveError(err instanceof Error ? err.message : '保存失败');
        return 'error';
      }
    });
  }
  const saveWorkDetailsRef = useRef(saveWorkDetails);
  saveWorkDetailsRef.current = saveWorkDetails;

  const resolvedAddChapterVolume = useMemo(() => {
    if (!work) return null;
    const vid = resolveTargetVolumeId({
      target,
      volumes: work.volumes,
      chapters: work.chapters,
      selectedVolumeId,
      activeChapterVolumeId: activeChapter?.volumeId,
    });
    return work.volumes.find((v) => v.id === vid) ?? null;
  }, [work, target, selectedVolumeId, activeChapter?.volumeId]);

  function requestAddVolume(options?: { openVolumeOutline?: boolean }) {
    const currentWork = workRef.current;
    if (!currentWork) return;
    setDialog({
      mode: 'prompt',
      title: '新增分卷',
      label: '分卷名称',
      defaultValue: `第${currentWork.volumes.length + 1}卷`,
      placeholder: '例如：第一卷 初入京城',
      confirmLabel: '创建分卷',
      onSubmit: async (title) => {
        const res = await apiFetch<{ volume: VolumeDTO | null }>(
          `/api/works/${currentWork.id}/volumes`,
          {
            method: 'POST',
            body: JSON.stringify({ title }),
          },
        );
        await loadWork({ preserveWorkDetailForm: true });
        const createdVolId = res.volume?.id;
        if (createdVolId) {
          setSelectedVolumeId(createdVolId);
          setCollapsedVolumes((prev) =>
            prev[createdVolId] ? { ...prev, [createdVolId]: false } : prev,
          );
          if (options?.openVolumeOutline) {
            await switchNonChapterTarget({ kind: 'volume_outline', id: createdVolId });
          }
        }
        showToast('success', `已创建分卷「${title}」`);
      },
    });
  }

  async function handleAddChapter(options?: {
    volumeId?: string;
    initialTitle?: string;
    initialContentText?: string;
    openInTab?: 'info' | 'content';
    skipLeaveCheck?: boolean;
  }): Promise<'opened' | 'created_not_opened' | 'aborted'> {
    if (!workRef.current) return 'aborted';
    // 从点击意图开始分配同一导航令牌并贯穿创建、刷新与切章，绝不盖过期间发起的更新导航
    const seq = ++navSeqRef.current;
    const boundWorkId = workIdRef.current;
    navAbortRef.current?.abort();

    if (!options?.skipLeaveCheck) {
      const canLeave = await ensureSafeToLeaveCurrentDoc('新建并切换章节', async () => {
        await handleAddChapter({ ...options, skipLeaveCheck: true });
      });
      if (!canLeave) return 'aborted';
    }
    if (navSeqRef.current !== seq || workIdRef.current !== boundWorkId) {
      return 'aborted';
    }
    const latestWork = workRef.current;
    if (!latestWork) return 'aborted';
    const targetVolId = resolveTargetVolumeId({
      explicitVolumeId: options?.volumeId,
      target: targetRef.current,
      volumes: latestWork.volumes,
      chapters: latestWork.chapters,
      selectedVolumeId: selectedVolumeIdRef.current,
      activeChapterVolumeId: activeChapterRef.current?.volumeId,
    });
    if (!targetVolId) {
      showToast('error', '请先创建一个分卷');
      return 'aborted';
    }
    const chCount = latestWork.chapters.length + 1;
    const title = options?.initialTitle || `第${chCount}章`;
    const identityBeforeCreate = editorRef.current?.getIdentity() ?? null;
    try {
      const res = await apiFetch<{ chapter: ChapterDTO }>(`/api/works/${boundWorkId}/chapters`, {
        method: 'POST',
        body: JSON.stringify({
          volumeId: targetVolId,
          title,
          contentText: options?.initialContentText || '',
        }),
      });
      await loadWork({ preserveWorkDetailForm: true });
      if (navSeqRef.current !== seq || workIdRef.current !== boundWorkId) {
        return res.chapter ? 'created_not_opened' : 'aborted';
      }
      setSelectedVolumeId(targetVolId);
      setCollapsedVolumes((prev) =>
        prev[targetVolId] ? { ...prev, [targetVolId]: false } : prev,
      );
      if (res.chapter) {
        const destTab = options?.openInTab ?? 'content';
        const mode = destTab === 'info' ? 'outline' : 'content';
        // 创建与刷新期间若用户继续编辑了旧文档或作品详情表单，在离开前二次复核并经由离开闸门确认
        const identityAfterCreate = editorRef.current?.getIdentity() ?? null;
        const editedDuringCreate =
          Boolean(identityAfterCreate) &&
          (!identityBeforeCreate ||
            identityAfterCreate!.userId !== identityBeforeCreate.userId ||
            identityAfterCreate!.docKey !== identityBeforeCreate.docKey ||
            identityAfterCreate!.editSeq !== identityBeforeCreate.editSeq);
        const workDetailDirtyDuringCreate =
          targetRef.current.kind === 'work_detail' &&
          (hasDirtyWorkDetailForm() || docQueueRef.current.has(`${boundWorkId}-work_detail`));
        if (editedDuringCreate || workDetailDirtyDuringCreate) {
          const stillSafe = await ensureSafeToLeaveCurrentDoc('切换到新建章节', () => {
            setLeftTab(destTab);
            return openChapter(res.chapter.id, mode, { skipFlush: true });
          });
          if (!stillSafe) return 'created_not_opened';
          if (navSeqRef.current !== seq || workIdRef.current !== boundWorkId) {
            return 'created_not_opened';
          }
        }
        setLeftTab(destTab);
        await openChapter(res.chapter.id, mode, {
          skipFlush: true,
          reuseNavSeq: seq,
        });
        if (
          targetRef.current.kind !== (mode === 'content' ? 'chapter_content' : 'chapter_outline') ||
          ('id' in targetRef.current && targetRef.current.id !== res.chapter.id)
        ) {
          return 'created_not_opened';
        }
        return 'opened';
      }
      return 'aborted';
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : '新建章节失败');
      return 'aborted';
    }
  }

  function requestAddCharacter() {
    if (!work) return;
    setDialog({
      mode: 'prompt',
      title: '新增人物卡片',
      label: '人物姓名',
      placeholder: '例如：林道 / 姬云裳',
      confirmLabel: '创建人物',
      onSubmit: async (name) => {
        const res = await apiFetch<{ character: { id: string } }>(
          `/api/works/${work.id}/characters`,
          {
            method: 'POST',
            body: JSON.stringify({ name, roleType: '主要角色' }),
          },
        );
        await loadWork({ preserveWorkDetailForm: true });
        if (res.character?.id) {
          await switchNonChapterTarget({ kind: 'character', id: res.character.id });
        }
      },
    });
  }

  function requestAddWorldSetting() {
    if (!work) return;
    setDialog({
      mode: 'prompt',
      title: '新增世界观设定',
      label: '设定标题',
      placeholder: '例如：货币与疆域、修炼境界、官职体系',
      confirmLabel: '创建设定',
      onSubmit: async (title) => {
        const res = await apiFetch<{ worldSetting: { id: string } }>(
          `/api/works/${work.id}/world-settings`,
          {
            method: 'POST',
            body: JSON.stringify({ title, category: '世界规则' }),
          },
        );
        await loadWork({ preserveWorkDetailForm: true });
        if (res.worldSetting?.id) {
          await switchNonChapterTarget({ kind: 'world_setting', id: res.worldSetting.id });
        }
      },
    });
  }

  function requestAddInspiration() {
    if (!work) return;
    setDialog({
      mode: 'prompt',
      title: '记录新灵感',
      label: '灵感标题',
      defaultValue: `灵感笔记 ${work.inspirations.length + 1}`,
      placeholder: '例如：大结局反转伏笔、名场面台词',
      confirmLabel: '开始记录',
      onSubmit: async (title) => {
        const res = await apiFetch<{ inspiration: { id: string } }>(
          `/api/works/${work.id}/inspirations`,
          {
            method: 'POST',
            body: JSON.stringify({ title }),
          },
        );
        await loadWork({ preserveWorkDetailForm: true });
        if (res.inspiration?.id) {
          setLeftTab('inspiration');
          await switchNonChapterTarget({ kind: 'inspiration', id: res.inspiration.id });
        }
      },
    });
  }

  async function handleSubmitWork() {
    if (!work) return;
    // 交稿前强制等待当前编辑正文保存落库，有冲突或失败则阻断交稿
    const flushRes = await flushActiveDocument();
    if (flushRes === 'conflict' || saveState === 'conflict') {
      showToast('error', '当前章节存在未解决的版本冲突，请先处理后再交稿，避免存档旧稿');
      return;
    }
    if (flushRes === 'error' || saveState === 'error') {
      showToast('error', '当前改动尚未成功保存到云端，请待保存成功后再交稿');
      return;
    }

    const latestWork = (await loadWork({ preserveWorkDetailForm: true }).catch(() => work)) ?? work;
    const runningHint =
      xiaobaoBgStatusRef.current.running || latestWork.xiaobaoRunning
        ? '提示：小豹当前仍在后台创作本书，建议等待本轮完成后再交稿，以免存档半成品。\n\n'
        : '';
    setDialog({
      mode: 'prompt',
      title: `交稿存档《${latestWork.title}》`,
      description: `${runningHint}共 ${latestWork.chapters.length} 章 · ${formatWordCount(latestWork.totalWords)}，将生成整书 TXT / Word 存档。`,
      label: '本次交稿备注（可选）',
      defaultValue: '阶段定稿',
      placeholder: '例如：第一卷完结稿',
      required: false,
      confirmLabel: '确认交稿',
      onSubmit: async (note) => {
        const recheck = await flushActiveDocument();
        if (
          recheck === 'conflict' ||
          recheck === 'error' ||
          saveStateRef.current === 'conflict' ||
          saveStateRef.current === 'error'
        ) {
          throw new Error('当前内容存在未解决的保存异常或冲突，已中止交稿');
        }
        await apiFetch(`/api/submissions/works/${latestWork.id}`, {
          method: 'POST',
          body: JSON.stringify({ note }),
        });
        showToast('success', '已交稿存档！可前往「交稿中心」随时下载整书 TXT 或 Word');
      },
    });
  }

  const handleBackClick = useCallback(async () => {
    const canLeave = await ensureSafeToLeaveCurrentDoc('返回书架', () => {
      navSeqRef.current += 1;
      navAbortRef.current?.abort();
      onBack();
    });
    if (canLeave) {
      navSeqRef.current += 1;
      navAbortRef.current?.abort();
      onBack();
    }
  }, [ensureSafeToLeaveCurrentDoc, onBack]);

  const handleGoSubmissionsClick = useCallback(async () => {
    const canLeave = await ensureSafeToLeaveCurrentDoc('前往交稿中心', () => {
      navSeqRef.current += 1;
      navAbortRef.current?.abort();
      onGoSubmissions();
    });
    if (canLeave) {
      navSeqRef.current += 1;
      navAbortRef.current?.abort();
      onGoSubmissions();
    }
  }, [ensureSafeToLeaveCurrentDoc, onGoSubmissions]);

  // 防抖更新人物扩展字段并展示状态反馈（支持切页/退出前立即 flush，并与人物正文共用冲突门控）
  const scheduleSaveCharMeta = useCallback(
    (charId: string, nextRole: string, nextAliasesStr: string, nextState: string) => {
      if (!work) return;
      const boundWorkId = work.id;
      const charDocKey = `char-${charId}`;
      if (conflictedDocKeysRef.current.has(charDocKey)) {
        setCharMetaStatus('存在更新冲突，已暂停保存');
        if (workIdRef.current === boundWorkId && activeDocKeyRef.current === charDocKey) {
          setSaveState('conflict');
        }
        return;
      }
      setCharMetaStatus('待保存...');
      if (charMetaTimerRef.current) clearTimeout(charMetaTimerRef.current);
      const capturedDeletedEpoch = deletedDocEpochMapRef.current.get(charDocKey) ?? 0;
      const isCharStillValid = () =>
        workIdRef.current === boundWorkId &&
        (deletedDocEpochMapRef.current.get(charDocKey) ?? 0) === capturedDeletedEpoch;
      const runSave = (): Promise<SaveOutcome> => {
        if (!isCharStillValid()) return Promise.resolve('saved');
        if (conflictedDocKeysRef.current.has(charDocKey)) {
          setCharMetaStatus('存在更新冲突，已暂停保存');
          if (workIdRef.current === boundWorkId && activeDocKeyRef.current === charDocKey) {
            setSaveState('conflict');
          }
          return Promise.resolve('conflict');
        }
        const aliases = nextAliasesStr
          .split(/[、,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        return enqueueDocTask<SaveOutcome>(`${boundWorkId}-${charDocKey}`, async () => {
          if (!isCharStillValid()) return 'saved';
          // 入队后正式发送前再次复核冲突锁，拦住冲突前已排队的防抖保存
          if (conflictedDocKeysRef.current.has(charDocKey)) {
            setCharMetaStatus('存在更新冲突，已暂停保存');
            if (workIdRef.current === boundWorkId && activeDocKeyRef.current === charDocKey) {
              setSaveState('conflict');
            }
            return 'conflict';
          }
          setCharMetaStatus('保存中...');
          try {
            const existingBase = nonChapterBaselineRef.current.get(charDocKey);
            const expectedUpdatedAt =
              existingBase && existingBase.kind === 'character' ? existingBase.updatedAt : undefined;
            const res = await apiFetch<{ ok: boolean; updatedAt?: string; currentStateText?: string }>(
              `/api/works/${boundWorkId}/characters/${charId}`,
              {
                method: 'PATCH',
                body: JSON.stringify({
                  roleType: nextRole,
                  aliases,
                  currentStateText: nextState,
                  expectedUpdatedAt,
                }),
              },
            );
            if (!isCharStillValid()) return 'saved';
            const nextUpdatedAt = res.updatedAt;
            const mergedFullState = res.currentStateText ?? nextState;
            setWork((prev) =>
              prev && prev.id === boundWorkId
                ? {
                    ...prev,
                    characters: prev.characters.map((c) =>
                      c.id === charId
                        ? {
                            ...c,
                            roleType: nextRole,
                            aliases,
                            currentStateText: mergedFullState,
                            ...(nextUpdatedAt ? { updatedAt: nextUpdatedAt } : {}),
                          }
                        : c,
                    ),
                  }
                : prev,
            );
            if (existingBase && existingBase.kind === 'character') {
              nonChapterBaselineRef.current.set(charDocKey, {
                ...existingBase,
                roleType: nextRole,
                aliasesKey: aliases.join('\u0000'),
                currentStateText: mergedFullState,
                ...(nextUpdatedAt ? { updatedAt: nextUpdatedAt } : {}),
              });
            }
            setCharMetaStatus('已保存');
            if (failedCharMetaRunRef.current === runSave) {
              failedCharMetaRunRef.current = null;
            }
            return 'saved';
          } catch (err) {
            if (!isCharStillValid()) return 'saved';
            failedCharMetaRunRef.current = runSave;
            if (err instanceof ApiError && err.code === 'VERSION_CONFLICT') {
              conflictedDocKeysRef.current.add(charDocKey);
              setCharMetaStatus('存在更新冲突，已暂停保存');
              if (workIdRef.current === boundWorkId && activeDocKeyRef.current === charDocKey) {
                setSaveState('conflict');
              }
              return 'conflict';
            }
            setCharMetaStatus(err instanceof Error ? `保存失败：${err.message}` : '保存失败');
            return 'error';
          }
        });
      };
      pendingCharMetaRunRef.current = runSave;
      failedCharMetaRunRef.current = null;
      charMetaTimerRef.current = setTimeout(() => {
        charMetaTimerRef.current = null;
        pendingCharMetaRunRef.current = null;
        void runSave();
      }, 450);
    },
    [work, enqueueDocTask],
  );

  // 防抖更新标题（章节标题纳入同一章节乐观锁串行队列；非章节标题与正文共用冲突门控）
  const scheduleSaveTitle = useCallback(
    (kind: CenterTarget['kind'], itemId: string, docKey: string, nextTitle: string) => {
      const currentWorkId = workRef.current?.id;
      if (!currentWorkId) return;
      const isChapterTitle = kind === 'chapter_content' || kind === 'chapter_outline';
      if (!isChapterTitle && conflictedDocKeysRef.current.has(docKey)) {
        if (workIdRef.current === currentWorkId && activeDocKeyRef.current === docKey) {
          setSaveState('conflict');
        }
        return;
      }
      if (activeDocKeyRef.current === docKey) {
        setSaveState((prev) => (prev === 'conflict' ? prev : 'dirty'));
      }
      if (titleTimerRef.current) clearTimeout(titleTimerRef.current);

      const titleSeq = ++titleEditSeqRef.current;
      const capturedDeletedEpoch = deletedDocEpochMapRef.current.get(docKey) ?? 0;
      titleLatestByDocRef.current.set(docKey, { seq: titleSeq, title: nextTitle });
      if (!nextTitle.trim()) {
        invalidEmptyTitleDocsRef.current.add(docKey);
      } else {
        invalidEmptyTitleDocsRef.current.delete(docKey);
      }
      // 区分“文档已被删除/切书”与“同文档有更新标题待存”：已删文档绝不重建基线，同文档存活时仍需推进服务端版本防 409
      const isDocStillAlive = () =>
        workIdRef.current === currentWorkId &&
        (deletedDocEpochMapRef.current.get(docKey) ?? 0) === capturedDeletedEpoch;
      const isLatestTitleTask = () =>
        isDocStillAlive() && titleLatestByDocRef.current.get(docKey)?.seq === titleSeq;

      const runSave = (): Promise<SaveOutcome> => {
        // 已有更新的标题编辑时，过期任务严禁重放覆盖新标题
        if (!isLatestTitleTask()) return Promise.resolve('saved');
        const trimmed = nextTitle.trim();
        if (!trimmed) {
          invalidEmptyTitleDocsRef.current.add(docKey);
          if (workIdRef.current === currentWorkId && activeDocKeyRef.current === docKey) {
            setSaveState('error');
            setSaveError('标题不能为空，请补充标题');
          }
          return Promise.resolve('error');
        }
        if (!isChapterTitle && conflictedDocKeysRef.current.has(docKey)) {
          if (workIdRef.current === currentWorkId && activeDocKeyRef.current === docKey) {
            setSaveState('conflict');
          }
          return Promise.resolve('conflict');
        }
        const queueKey = isChapterTitle
          ? `chapter-${currentWorkId}-${itemId}`
          : `${currentWorkId}-${docKey}`;

        return enqueueDocTask<SaveOutcome>(queueKey, async () => {
          // 队列真正执行前再次核对是否为该文档最新标题任务，防止过期重试覆盖新章名
          if (!isLatestTitleTask()) return 'saved';
          // 队列回调真正发起 PATCH 前复核非章节冲突锁，拦住冲突发生前已排队的标题保存
          if (!isChapterTitle && conflictedDocKeysRef.current.has(docKey)) {
            if (workIdRef.current === currentWorkId && activeDocKeyRef.current === docKey) {
              setSaveState('conflict');
            }
            return 'conflict';
          }
          if (activeDocKeyRef.current === docKey) {
            setSaveState('saving');
            setSaveError('');
          }
          try {
            if (kind === 'chapter_content' || kind === 'chapter_outline') {
              const expectedVersion = editorBaseVersionRef.current.get(itemId);
              const res = await apiFetch<{ chapter: ChapterDTO }>(
                `/api/works/${currentWorkId}/chapters/${itemId}`,
                {
                  method: 'PATCH',
                  body: JSON.stringify({ title: trimmed, expectedVersion }),
                },
              );
              if (!isDocStillAlive()) return 'saved';
              if (res.chapter) {
                const prevCatalogVer = catalogChapterVersionRef.current.get(res.chapter.id);
                if (prevCatalogVer === undefined || res.chapter.version >= prevCatalogVer) {
                  catalogChapterVersionRef.current.set(res.chapter.id, res.chapter.version);
                }
                editorBaseVersionRef.current.set(res.chapter.id, res.chapter.version);
                setActiveChapter((prev) =>
                  prev && prev.id === res.chapter.id
                    ? { ...prev, title: res.chapter.title, version: res.chapter.version }
                    : prev,
                );
                setWork((prev) =>
                  prev
                    ? {
                        ...prev,
                        chapters: prev.chapters.map((c) =>
                          c.id === res.chapter.id
                            ? { ...c, title: res.chapter.title, version: res.chapter.version }
                            : c,
                        ),
                      }
                    : prev,
                );
              }
            } else if (kind === 'volume_outline') {
              const base = nonChapterBaselineRef.current.get(docKey);
              const res = await apiFetch<{ ok: boolean; updatedAt?: string }>(
                `/api/works/${currentWorkId}/volumes/${itemId}`,
                {
                  method: 'PATCH',
                  body: JSON.stringify({
                    title: trimmed,
                    expectedUpdatedAt: base && base.kind === 'volume_outline' ? base.updatedAt : undefined,
                  }),
                },
              );
              if (!isDocStillAlive()) return 'saved';
              const latestBase = nonChapterBaselineRef.current.get(docKey);
              if (latestBase && latestBase.kind === 'volume_outline') {
                nonChapterBaselineRef.current.set(docKey, {
                  ...latestBase,
                  ...(isLatestTitleTask() ? { title: trimmed } : {}),
                  ...(res.updatedAt ? { updatedAt: res.updatedAt } : {}),
                });
              }
              if (res.updatedAt) {
                setWork((prev) =>
                  prev
                    ? {
                        ...prev,
                        volumes: prev.volumes.map((v) =>
                          v.id === itemId ? { ...v, updatedAt: res.updatedAt! } : v,
                        ),
                      }
                    : prev,
                );
              }
            } else if (kind === 'character') {
              const base = nonChapterBaselineRef.current.get(docKey);
              const res = await apiFetch<{ ok: boolean; updatedAt?: string }>(
                `/api/works/${currentWorkId}/characters/${itemId}`,
                {
                  method: 'PATCH',
                  body: JSON.stringify({
                    name: trimmed,
                    expectedUpdatedAt: base && base.kind === 'character' ? base.updatedAt : undefined,
                  }),
                },
              );
              if (!isDocStillAlive()) return 'saved';
              const latestBase = nonChapterBaselineRef.current.get(docKey);
              if (latestBase && latestBase.kind === 'character') {
                nonChapterBaselineRef.current.set(docKey, {
                  ...latestBase,
                  ...(isLatestTitleTask() ? { name: trimmed } : {}),
                  ...(res.updatedAt ? { updatedAt: res.updatedAt } : {}),
                });
              }
              if (res.updatedAt) {
                setWork((prev) =>
                  prev
                    ? {
                        ...prev,
                        characters: prev.characters.map((c) =>
                          c.id === itemId ? { ...c, updatedAt: res.updatedAt! } : c,
                        ),
                      }
                    : prev,
                );
              }
            } else if (kind === 'world_setting') {
              const base = nonChapterBaselineRef.current.get(docKey);
              const res = await apiFetch<{ ok: boolean; updatedAt?: string }>(
                `/api/works/${currentWorkId}/world-settings/${itemId}`,
                {
                  method: 'PATCH',
                  body: JSON.stringify({
                    title: trimmed,
                    expectedUpdatedAt: base && base.kind === 'world_setting' ? base.updatedAt : undefined,
                  }),
                },
              );
              if (!isDocStillAlive()) return 'saved';
              const latestBase = nonChapterBaselineRef.current.get(docKey);
              if (latestBase && latestBase.kind === 'world_setting') {
                nonChapterBaselineRef.current.set(docKey, {
                  ...latestBase,
                  ...(isLatestTitleTask() ? { title: trimmed } : {}),
                  ...(res.updatedAt ? { updatedAt: res.updatedAt } : {}),
                });
              }
              if (res.updatedAt) {
                setWork((prev) =>
                  prev
                    ? {
                        ...prev,
                        worldSettings: prev.worldSettings.map((w) =>
                          w.id === itemId ? { ...w, updatedAt: res.updatedAt! } : w,
                        ),
                      }
                    : prev,
                );
              }
            } else if (kind === 'inspiration') {
              const base = nonChapterBaselineRef.current.get(docKey);
              const res = await apiFetch<{ ok: boolean; updatedAt?: string }>(
                `/api/works/${currentWorkId}/inspirations/${itemId}`,
                {
                  method: 'PATCH',
                  body: JSON.stringify({
                    title: trimmed,
                    expectedUpdatedAt: base && base.kind === 'inspiration' ? base.updatedAt : undefined,
                  }),
                },
              );
              if (!isDocStillAlive()) return 'saved';
              const latestBase = nonChapterBaselineRef.current.get(docKey);
              if (latestBase && latestBase.kind === 'inspiration') {
                nonChapterBaselineRef.current.set(docKey, {
                  ...latestBase,
                  ...(isLatestTitleTask() ? { title: trimmed } : {}),
                  ...(res.updatedAt ? { updatedAt: res.updatedAt } : {}),
                });
              }
              if (res.updatedAt) {
                setWork((prev) =>
                  prev
                    ? {
                        ...prev,
                        inspirations: prev.inspirations.map((i) =>
                          i.id === itemId ? { ...i, updatedAt: res.updatedAt! } : i,
                        ),
                      }
                    : prev,
                );
              }
            }
            if (isLatestTitleTask()) {
              if (activeDocKeyRef.current === docKey) {
                setSaveState('saved');
              }
              // 新标题成功落库后统一清除更旧的失败重试回调
              failedTitleRunRef.current = null;
            }
            return 'saved';
          } catch (err) {
            // 仅当前最新标题任务失败时才登记重试，过期失败绝不污染重试槽位
            if (!isLatestTitleTask()) {
              return 'saved';
            }
            failedTitleRunRef.current = runSave;
            if (err instanceof ApiError && err.code === 'VERSION_CONFLICT') {
              if (!isChapterTitle) {
                conflictedDocKeysRef.current.add(docKey);
              }
              if (activeDocKeyRef.current === docKey) setSaveState('conflict');
              return 'conflict';
            }
            const msg = err instanceof Error ? err.message : '标题保存失败';
            if (activeDocKeyRef.current === docKey) {
              setSaveState('error');
              setSaveError(msg);
            }
            showToast('error', msg);
            return 'error';
          }
        });
      };

      pendingTitleRunRef.current = runSave;
      failedTitleRunRef.current = null;
      titleTimerRef.current = setTimeout(() => {
        titleTimerRef.current = null;
        pendingTitleRunRef.current = null;
        void runSave();
      }, 450);
    },
    [enqueueDocTask, showToast],
  );

  // 统一保存中间 Tiptap 编辑器内容（从发起时不可变绑定的 saveTarget 构造路径，绝不读可变当前目标，返回服务端真实确认版本）
  const handleEditorSave = useCallback(
    async ({
      docKey,
      saveTarget,
      expectedVersion: boundExpectedVersion,
      contentJson,
      contentText,
      saveRevisionReason,
    }: {
      docKey: string;
      saveTarget: EditorSaveTarget;
      expectedVersion?: number;
      contentJson: string;
      contentText: string;
      saveRevisionReason?: string;
    }): Promise<SaveResult> => {
      const boundWorkId = saveTarget.workId;
      if (!boundWorkId) return { outcome: 'error' };
      const snapChapterId =
        saveTarget.kind === 'chapter_content' || saveTarget.kind === 'chapter_outline'
          ? saveTarget.id
          : null;
      const queueKey = snapChapterId ? `chapter-${boundWorkId}-${snapChapterId}` : `${boundWorkId}-${docKey}`;

      // 非章节文档冲突硬门控：被小豹更新且作者有未保存修改时，拦截后续定时自动保存，防止静默覆写小豹内容
      if (!snapChapterId && conflictedDocKeysRef.current.has(docKey)) {
        if (workIdRef.current === boundWorkId && activeDocKeyRef.current === docKey) {
          setSaveState('conflict');
        }
        return { outcome: 'conflict' };
      }

      return enqueueDocTask<SaveResult>(queueKey, async () => {
        // 队列回调执行前再次复核非章节冲突门控，彻底拦住冲突前已入队的保存任务
        if (!snapChapterId && conflictedDocKeysRef.current.has(docKey)) {
          if (workIdRef.current === boundWorkId && activeDocKeyRef.current === docKey) {
            setSaveState('conflict');
          }
          return { outcome: 'conflict' };
        }
        if (workIdRef.current === boundWorkId && activeDocKeyRef.current === docKey) {
          setSaveState('saving');
          setSaveError('');
        }
        try {
          let savedVersion: number | undefined;
          if (saveTarget.kind === 'chapter_content' && snapChapterId) {
            const expectedVersion =
              editorBaseVersionRef.current.get(snapChapterId) ?? boundExpectedVersion;
            const res = await apiFetch<{ chapter: ChapterDTO; workTotalWords: number }>(
              `/api/works/${boundWorkId}/chapters/${snapChapterId}`,
              {
                method: 'PATCH',
                body: JSON.stringify({
                  contentJson,
                  contentText,
                  expectedVersion,
                  saveRevisionReason,
                }),
              },
            );
            if (res.chapter) {
              savedVersion = res.chapter.version;
              const prevCatalogVer = catalogChapterVersionRef.current.get(res.chapter.id);
              if (prevCatalogVer === undefined || res.chapter.version >= prevCatalogVer) {
                catalogChapterVersionRef.current.set(res.chapter.id, res.chapter.version);
              }
              editorBaseVersionRef.current.set(res.chapter.id, res.chapter.version);
              if (workIdRef.current === boundWorkId) {
                setAdjacentMap((prev) =>
                  upsertAdjacentChapters(
                    prev,
                    [res.chapter],
                    catalogChapterVersionRef.current,
                    adjacentLruRef.current,
                  ),
                );
                if (activeDocKeyRef.current === docKey) {
                  setActiveChapter(res.chapter);
                }
                setWork((prev) =>
                  prev && prev.id === boundWorkId
                    ? {
                        ...prev,
                        totalWords: res.workTotalWords,
                        chapters: prev.chapters.map((c) =>
                          c.id === res.chapter.id
                            ? {
                                ...c,
                                wordCount: res.chapter.wordCount,
                                version: res.chapter.version,
                                status: res.chapter.status,
                              }
                            : c,
                        ),
                        volumes: prev.volumes.map((v) => {
                          if (v.id !== res.chapter.volumeId) return v;
                          const sum = prev.chapters
                            .filter((c) => c.volumeId === v.id)
                            .reduce(
                              (acc, c) =>
                                acc + (c.id === res.chapter.id ? res.chapter.wordCount : c.wordCount),
                              0,
                            );
                          return { ...v, wordCount: sum };
                        }),
                      }
                    : prev,
                );
              }
            }
          } else if (saveTarget.kind === 'chapter_outline' && snapChapterId) {
            const expectedVersion =
              editorBaseVersionRef.current.get(snapChapterId) ?? boundExpectedVersion;
            const res = await apiFetch<{ chapter: ChapterDTO }>(
              `/api/works/${boundWorkId}/chapters/${snapChapterId}`,
              {
                method: 'PATCH',
                body: JSON.stringify({
                  outlineJson: contentJson,
                  outlineText: contentText,
                  expectedVersion,
                }),
              },
            );
            if (res.chapter) {
              savedVersion = res.chapter.version;
              const prevCatalogVer = catalogChapterVersionRef.current.get(res.chapter.id);
              if (prevCatalogVer === undefined || res.chapter.version >= prevCatalogVer) {
                catalogChapterVersionRef.current.set(res.chapter.id, res.chapter.version);
              }
              editorBaseVersionRef.current.set(res.chapter.id, res.chapter.version);
              if (workIdRef.current === boundWorkId) {
                if (activeDocKeyRef.current === docKey) {
                  setActiveChapter(res.chapter);
                }
                setWork((prev) =>
                  prev && prev.id === boundWorkId
                    ? {
                        ...prev,
                        chapters: prev.chapters.map((c) =>
                          c.id === res.chapter.id
                            ? { ...c, outlineText: res.chapter.outlineText, version: res.chapter.version }
                            : c,
                        ),
                      }
                    : prev,
                );
              }
            }
          } else if (saveTarget.kind === 'work_outline') {
            const base = nonChapterBaselineRef.current.get(docKey);
            const res = await apiFetch<{ ok: boolean; updatedAt?: string }>(
              `/api/works/${boundWorkId}`,
              {
                method: 'PATCH',
                body: JSON.stringify({
                  outlineJson: contentJson,
                  outlineText: contentText,
                  expectedOutlineJson:
                    base && base.kind === 'work_outline' ? base.outlineJson : undefined,
                }),
              },
            );
            nonChapterBaselineRef.current.set(docKey, {
              kind: 'work_outline',
              docKey,
              outlineJson: contentJson,
              outlineText: contentText,
            });
            if (workIdRef.current === boundWorkId) {
              setWork((prev) =>
                prev && prev.id === boundWorkId
                  ? {
                      ...prev,
                      outlineJson: contentJson,
                      outlineText: contentText,
                      ...(res.updatedAt ? { updatedAt: res.updatedAt } : {}),
                    }
                  : prev,
              );
            }
          } else if (saveTarget.kind === 'volume_outline') {
            const base = nonChapterBaselineRef.current.get(docKey);
            const res = await apiFetch<{ ok: boolean; updatedAt?: string }>(
              `/api/works/${boundWorkId}/volumes/${saveTarget.id}`,
              {
                method: 'PATCH',
                body: JSON.stringify({
                  outlineJson: contentJson,
                  outlineText: contentText,
                  expectedUpdatedAt:
                    base && base.kind === 'volume_outline' ? base.updatedAt : undefined,
                }),
              },
            );
            if (base && base.kind === 'volume_outline') {
              nonChapterBaselineRef.current.set(docKey, {
                ...base,
                outlineJson: contentJson,
                outlineText: contentText,
                ...(res.updatedAt ? { updatedAt: res.updatedAt } : {}),
              });
            }
            if (workIdRef.current === boundWorkId) {
              setWork((prev) =>
                prev && prev.id === boundWorkId
                  ? {
                      ...prev,
                      volumes: prev.volumes.map((v) =>
                        v.id === saveTarget.id
                          ? {
                              ...v,
                              outlineJson: contentJson,
                              outlineText: contentText,
                              ...(res.updatedAt ? { updatedAt: res.updatedAt } : {}),
                            }
                          : v,
                      ),
                    }
                  : prev,
              );
            }
          } else if (saveTarget.kind === 'character') {
            const base = nonChapterBaselineRef.current.get(docKey);
            const res = await apiFetch<{ ok: boolean; updatedAt?: string }>(
              `/api/works/${boundWorkId}/characters/${saveTarget.id}`,
              {
                method: 'PATCH',
                body: JSON.stringify({
                  profileJson: contentJson,
                  profileText: contentText,
                  expectedUpdatedAt:
                    base && base.kind === 'character' ? base.updatedAt : undefined,
                }),
              },
            );
            if (base && base.kind === 'character') {
              nonChapterBaselineRef.current.set(docKey, {
                ...base,
                profileJson: contentJson,
                profileText: contentText,
                ...(res.updatedAt ? { updatedAt: res.updatedAt } : {}),
              });
            }
            if (workIdRef.current === boundWorkId) {
              setWork((prev) =>
                prev && prev.id === boundWorkId
                  ? {
                      ...prev,
                      characters: prev.characters.map((c) =>
                        c.id === saveTarget.id
                          ? {
                              ...c,
                              profileJson: contentJson,
                              profileText: contentText,
                              ...(res.updatedAt ? { updatedAt: res.updatedAt } : {}),
                            }
                          : c,
                      ),
                    }
                  : prev,
              );
            }
          } else if (saveTarget.kind === 'world_setting') {
            const base = nonChapterBaselineRef.current.get(docKey);
            const res = await apiFetch<{ ok: boolean; updatedAt?: string }>(
              `/api/works/${boundWorkId}/world-settings/${saveTarget.id}`,
              {
                method: 'PATCH',
                body: JSON.stringify({
                  contentJson,
                  contentText,
                  expectedUpdatedAt:
                    base && base.kind === 'world_setting' ? base.updatedAt : undefined,
                }),
              },
            );
            if (base && base.kind === 'world_setting') {
              nonChapterBaselineRef.current.set(docKey, {
                ...base,
                contentJson,
                contentText,
                ...(res.updatedAt ? { updatedAt: res.updatedAt } : {}),
              });
            }
            if (workIdRef.current === boundWorkId) {
              setWork((prev) =>
                prev && prev.id === boundWorkId
                  ? {
                      ...prev,
                      worldSettings: prev.worldSettings.map((w) =>
                        w.id === saveTarget.id
                          ? {
                              ...w,
                              contentJson,
                              contentText,
                              ...(res.updatedAt ? { updatedAt: res.updatedAt } : {}),
                            }
                          : w,
                      ),
                    }
                  : prev,
              );
            }
          } else if (saveTarget.kind === 'inspiration') {
            const base = nonChapterBaselineRef.current.get(docKey);
            const res = await apiFetch<{ ok: boolean; updatedAt?: string }>(
              `/api/works/${boundWorkId}/inspirations/${saveTarget.id}`,
              {
                method: 'PATCH',
                body: JSON.stringify({
                  contentJson,
                  contentText,
                  expectedUpdatedAt:
                    base && base.kind === 'inspiration' ? base.updatedAt : undefined,
                }),
              },
            );
            if (base && base.kind === 'inspiration') {
              nonChapterBaselineRef.current.set(docKey, {
                ...base,
                contentJson,
                contentText,
                ...(res.updatedAt ? { updatedAt: res.updatedAt } : {}),
              });
            }
            if (workIdRef.current === boundWorkId) {
              setWork((prev) =>
                prev && prev.id === boundWorkId
                  ? {
                      ...prev,
                      inspirations: prev.inspirations.map((i) =>
                        i.id === saveTarget.id
                          ? {
                              ...i,
                              contentJson,
                              contentText,
                              ...(res.updatedAt ? { updatedAt: res.updatedAt } : {}),
                            }
                          : i,
                      ),
                    }
                  : prev,
              );
            }
          }

          if (workIdRef.current === boundWorkId && activeDocKeyRef.current === docKey) {
            setSaveState('saved');
          }
          return { outcome: 'saved', savedVersion };
        } catch (err) {
          if (err instanceof ApiError && err.code === 'VERSION_CONFLICT') {
            if (!snapChapterId) {
              conflictedDocKeysRef.current.add(docKey);
            }
            if (workIdRef.current === boundWorkId && activeDocKeyRef.current === docKey) {
              setSaveState('conflict');
            }
            return { outcome: 'conflict' };
          }
          if (workIdRef.current === boundWorkId && activeDocKeyRef.current === docKey) {
            setSaveState('error');
            setSaveError(err instanceof Error ? err.message : '自动保存失败');
          }
          return { outcome: 'error' };
        }
      });
    },
    [enqueueDocTask, showToast],
  );

  // 当前中栏编辑器配置派生（每类文档绑定不可变 saveTarget，彻底切断保存与可变导航 state 的耦合）
  const editorBinding = useMemo(() => {
    if (!work) return null;
    if (target.kind === 'work_outline') {
      return {
        docKey: `work-outline-${work.id}`,
        saveTarget: { kind: 'work_outline', workId: work.id } as EditorSaveTarget,
        title: '本书总纲',
        initialJson: work.outlineJson,
        initialText: work.outlineText,
        placeholder: '写下全书核心主线、大结局方向与核心爽点结构...',
        showQuickAiBar: false,
      };
    }
    if (target.kind === 'volume_outline') {
      const vol = work.volumes.find((v) => v.id === target.id);
      if (!vol) return null;
      const dk = `vol-outline-${vol.id}`;
      return {
        docKey: dk,
        saveTarget: { kind: 'volume_outline', workId: work.id, id: vol.id } as EditorSaveTarget,
        title: vol.title,
        initialJson: vol.outlineJson,
        initialText: vol.outlineText,
        placeholder: '梳理本卷主线冲突、阶段高潮与承上启下的伏笔...',
        showQuickAiBar: false,
        onTitleChange: (t: string) => {
          setWork((prev) =>
            prev
              ? { ...prev, volumes: prev.volumes.map((v) => (v.id === vol.id ? { ...v, title: t } : v)) }
              : prev,
          );
          scheduleSaveTitle('volume_outline', vol.id, dk, t);
        },
      };
    }
    if (target.kind === 'chapter_outline' && activeChapter?.id === target.id) {
      return {
        docKey: `ch-outline-${activeChapter.id}`,
        saveTarget: {
          kind: 'chapter_outline',
          workId: work.id,
          id: activeChapter.id,
        } as EditorSaveTarget,
        baseVersion: activeChapter.version,
        title: `${activeChapter.title} · 章纲`,
        initialJson: activeChapter.outlineJson,
        initialText: activeChapter.outlineText,
        placeholder: '记录本章剧情要点、出场人物与结尾钩子...',
        showQuickAiBar: false,
      };
    }
    if (target.kind === 'chapter_content' && activeChapter?.id === target.id) {
      const dk = `ch-content-${activeChapter.id}`;
      return {
        docKey: dk,
        saveTarget: {
          kind: 'chapter_content',
          workId: work.id,
          id: activeChapter.id,
        } as EditorSaveTarget,
        baseVersion: activeChapter.version,
        title: activeChapter.title,
        initialJson: activeChapter.contentJson,
        initialText: activeChapter.contentText,
        placeholder: undefined,
        showQuickAiBar: true,
        onTitleChange: (t: string) => {
          setActiveChapter((prev) => (prev ? { ...prev, title: t } : prev));
          setWork((prev) =>
            prev
              ? {
                  ...prev,
                  chapters: prev.chapters.map((c) =>
                    c.id === activeChapter.id ? { ...c, title: t } : c,
                  ),
                }
              : prev,
          );
          scheduleSaveTitle('chapter_content', activeChapter.id, dk, t);
        },
      };
    }
    if (target.kind === 'character') {
      const ch = work.characters.find((c) => c.id === target.id);
      if (!ch) return null;
      const dk = `char-${ch.id}`;
      return {
        docKey: dk,
        saveTarget: { kind: 'character', workId: work.id, id: ch.id } as EditorSaveTarget,
        title: ch.name,
        initialJson: ch.profileJson,
        initialText: ch.profileText,
        placeholder: '填写人物外貌、性格、身世背景、说话风格与核心诉求...',
        showQuickAiBar: false,
        onTitleChange: (t: string) => {
          setWork((prev) =>
            prev
              ? {
                  ...prev,
                  characters: prev.characters.map((c) => (c.id === ch.id ? { ...c, name: t } : c)),
                }
              : prev,
          );
          scheduleSaveTitle('character', ch.id, dk, t);
        },
      };
    }
    if (target.kind === 'world_setting') {
      const ws = work.worldSettings.find((w) => w.id === target.id);
      if (!ws) return null;
      const dk = `world-${ws.id}`;
      return {
        docKey: dk,
        saveTarget: { kind: 'world_setting', workId: work.id, id: ws.id } as EditorSaveTarget,
        title: ws.title,
        initialJson: ws.contentJson,
        initialText: ws.contentText,
        placeholder: '写明世界规则、地理势力、时代制度、物品铁律...',
        showQuickAiBar: false,
        onTitleChange: (t: string) => {
          setWork((prev) =>
            prev
              ? {
                  ...prev,
                  worldSettings: prev.worldSettings.map((w) =>
                    w.id === ws.id ? { ...w, title: t } : w,
                  ),
                }
              : prev,
          );
          scheduleSaveTitle('world_setting', ws.id, dk, t);
        },
      };
    }
    if (target.kind === 'inspiration') {
      const ins = work.inspirations.find((i) => i.id === target.id);
      if (!ins) return null;
      const dk = `insp-${ins.id}`;
      return {
        docKey: dk,
        saveTarget: { kind: 'inspiration', workId: work.id, id: ins.id } as EditorSaveTarget,
        title: ins.title,
        initialJson: ins.contentJson,
        initialText: ins.contentText,
        placeholder: '随时记下剧情脑洞、台词金句或名场面构想...',
        showQuickAiBar: false,
        onTitleChange: (t: string) => {
          setWork((prev) =>
            prev
              ? {
                  ...prev,
                  inspirations: prev.inspirations.map((i) =>
                    i.id === ins.id ? { ...i, title: t } : i,
                  ),
                }
              : prev,
          );
          scheduleSaveTitle('inspiration', ins.id, dk, t);
        },
      };
    }
    return null;
  }, [work, target, activeChapter, scheduleSaveTitle]);

  const stableDocKey = editorBinding?.docKey || target.kind;
  activeDocKeyRef.current = stableDocKey;
  activeQueueKeyRef.current =
    target.kind === 'chapter_content' || target.kind === 'chapter_outline'
      ? `chapter-${workId}-${target.id}`
      : `${workId}-${stableDocKey}`;

  // 切换文档时立刻清空历史版本列表并递增请求序号，防止加载失败残留上一章历史快照
  useEffect(() => {
    revLoadSeqRef.current += 1;
    setRevisions([]);
  }, [stableDocKey, workId]);

  // 稳定化传给 NovelEditor 与 XiaobaoPanel 的全部回调（按 docKey 校验拒绝旧编辑器迟到回调）
  const handleWordStatsChange = useCallback(
    ({
      docKey,
      docWords,
      selectedWords,
    }: {
      docKey: string;
      docWords: number;
      selectedWords: number;
    }) => {
      if (activeDocKeyRef.current !== docKey) return;
      wordStatsStoreRef.current?.set({ docWords, selectedWords });
    },
    [],
  );

  const handleSelectionChange = useCallback((snap: SelectionSnapshot, docKey: string) => {
    if (activeDocKeyRef.current !== docKey) return;
    selectionRef.current = snap;
    const nextHas = Boolean(snap.text.trim());
    setHasEditorSelection((prev) => (prev === nextHas ? prev : nextHas));
  }, []);

  const handleEditorSnapshotChange = useCallback((snap: EditorMemorySnapshot | null) => {
    if (snap && snap.docKey !== activeDocKeyRef.current) return;
    liveEditorSnapshotRef.current = snap;
  }, []);

  const handleEditorDirty = useCallback((dk: string) => {
    if (activeDocKeyRef.current === dk) {
      setSaveState((prev) => (prev === 'conflict' ? prev : 'dirty'));
    }
  }, []);

  const handleSwitchChapterContent = useCallback(
    (cid: string) => {
      void openChapter(cid, 'content');
    },
    [openChapter],
  );

  const handleResolveConflictReload = useCallback(() => {
    const cur = targetRef.current;
    const boundWorkId = workIdRef.current;
    const curDocKey = activeDocKeyRef.current;
    if (cur.kind === 'chapter_content') {
      void openChapter(cur.id, 'content', {
        forceReloadEditor: true,
        skipFlush: true,
      });
    } else if (cur.kind === 'chapter_outline') {
      void openChapter(cur.id, 'outline', {
        forceReloadEditor: true,
        skipFlush: true,
      });
    } else {
      // 仅在网络请求成功拿到同一文档最新快照后才移除冲突门控，失败时保持冲突锁防止旧稿继续保存
      void loadWork({ preserveWorkDetailForm: true })
        .then((fresh) => {
          if (!fresh || workIdRef.current !== boundWorkId || activeDocKeyRef.current !== curDocKey) {
            return;
          }
          conflictedDocKeysRef.current.delete(curDocKey);
          const freshBase = extractNonChapterBaseline(fresh, cur);
          if (freshBase) {
            nonChapterBaselineRef.current.set(curDocKey, freshBase);
          }
          if (cur.kind === 'character') {
            const ch = fresh.characters.find((c) => c.id === cur.id);
            if (ch) {
              setCharAliasesInput(ch.aliases.join('、'));
              setCharRoleType(ch.roleType);
              setCharStateText(splitCharacterStateText(ch.currentStateText).manual);
              setCharMetaStatus('');
            }
          }
          setSaveState('saved');
          setSaveError('');
          setReloadNonce((n) => n + 1);
        })
        .catch(() => {
          showToast('error', '载入最新版失败，已继续保持冲突保护，请检查网络后重试');
        });
    }
  }, [openChapter, loadWork, showToast]);

  const resolveEditorAiDefaultModelLabel = useCallback(
    (action?: QuickAiAction): string => {
      if (!editorAiSettings) return 'Gemini4hy';
      const actionModelId = action ? editorAiSettings.actions[action]?.modelConfigId : null;
      if (actionModelId) {
        const found = editorAiModels.find((m) => m.id === actionModelId);
        if (found) return found.displayName;
      }
      return editorAiSettings.resolvedDefaultModel?.displayName || 'Gemini4hy';
    },
    [editorAiSettings, editorAiModels],
  );

  // 统一校验当前编辑区正文与该章正文工具发起时的基线是否仍一致（支持切走去跑别的章再切回来后无缝核对）
  const evaluateEditorAiBaseline = useCallback(
    (
      run: EditorAiRunState,
    ):
      | { valid: true; baselineInstanceEpoch: number; baselineEditSeq: number }
      | { valid: false; notReady?: boolean; staleReason: string } => {
      const liveId = editorRef.current?.getIdentity();
      if (!liveId || liveId.docKey !== run.boundDocKey) {
        return { valid: false, notReady: true, staleReason: '当前编辑器尚未就绪，请稍候重试' };
      }
      const liveVer = editorBaseVersionRef.current.get(run.chapterId);
      const staleMsg =
        run.action === 'replace'
          ? '生成期间正文已发生变动或已恢复历史版本，原选区位置已失效；请重新选中段落或点击「重新生成」。'
          : run.action === 'proofread'
            ? '生成期间正文已发生变动或已恢复历史版本，为避免覆盖最新内容已拦截整章替换；请点击「重新生成」。'
            : '生成期间正文已发生变动，请核对衔接或点击「重新生成」。';

      // 同一次挂载实例内：直接核对 editSeq 与章节版本号
      if (liveId.instanceEpoch === run.boundInstanceEpoch) {
        if (
          liveId.editSeq === run.boundEditSeq &&
          (run.boundChapterVersion === undefined || liveVer === run.boundChapterVersion)
        ) {
          return {
            valid: true,
            baselineInstanceEpoch: liveId.instanceEpoch,
            baselineEditSeq: liveId.editSeq,
          };
        }
        return { valid: false, staleReason: staleMsg };
      }

      // 切走再切回导致编辑器重建：核对无未保存草稿 + 服务端版本未变 + 稿纸全文与发起时一字不差
      const hasUnsaved = Boolean(editorRef.current?.hasUnsavedEdit());
      const livePlain = editorRef.current?.getPlainText() ?? '';
      if (
        !hasUnsaved &&
        run.boundChapterVersion !== undefined &&
        liveVer === run.boundChapterVersion &&
        livePlain === run.boundPlainText
      ) {
        return {
          valid: true,
          baselineInstanceEpoch: liveId.instanceEpoch,
          baselineEditSeq: liveId.editSeq,
        };
      }
      return { valid: false, staleReason: staleMsg };
    },
    [],
  );

  // 切回已在后台完成润色/选段替换的章节时，若原稿未动过且本轮挂载尚未展开对照，自动展开修订对照视图
  useEffect(() => {
    if (target.kind !== 'chapter_content') return;
    const chapterId = target.id;
    if (activeChapter?.id !== chapterId) return;
    const run = editorAiRunsByChapter[chapterId];
    if (
      !run ||
      run.streaming ||
      !run.completed ||
      run.truncated ||
      run.staleReason ||
      (run.action !== 'proofread' && run.action !== 'replace')
    ) {
      return;
    }

    const rafId = requestAnimationFrame(() => {
      if (targetRef.current.kind !== 'chapter_content' || targetRef.current.id !== chapterId) return;
      const latestRun = editorAiRunsRef.current[chapterId];
      if (!latestRun || latestRun.streaming || !latestRun.completed || latestRun.staleReason) return;
      const liveId = editorRef.current?.getIdentity();
      if (!liveId || liveId.docKey !== latestRun.boundDocKey) return;
      // 同一挂载实例上已自动展开过（包括作者主动取消对照）则不再反复弹出
      if (latestRun.diffOpenedEpoch === liveId.instanceEpoch) return;

      const check = evaluateEditorAiBaseline(latestRun);
      if (!check.valid) {
        if (!check.notReady) {
          updateChapterEditorAiRun(chapterId, (prev) =>
            prev ? { ...prev, staleReason: check.staleReason } : null,
          );
        }
        return;
      }

      if (latestRun.action === 'proofread') {
        const strict = extractStrictProofreadDraft(latestRun.contentText);
        if (!strict.ok) return;
        const diffRes = editorRef.current?.proposeReplaceDocument(strict.text, {
          preCleaned: true,
          title: `整章纠错润色对比（${latestRun.modelDisplayName}）`,
          saveReason: '正文工具纠错润色替换整章',
          source: 'editor_ai',
          baselineEditSeq: check.baselineEditSeq,
          baselineInstanceEpoch: check.baselineInstanceEpoch,
          preserveOtherSourceDiff: true,
        });
        if (diffRes?.ok) {
          updateChapterEditorAiRun(chapterId, (prev) =>
            prev
              ? { ...prev, diffOpened: true, diffOpenedEpoch: check.baselineInstanceEpoch }
              : null,
          );
        } else if (diffRes?.stale && diffRes.message) {
          updateChapterEditorAiRun(chapterId, (prev) =>
            prev ? { ...prev, staleReason: diffRes.message || null } : null,
          );
        }
      } else if (latestRun.action === 'replace') {
        const cleanDraft = extractEditorDraft(latestRun.contentText, 'manuscript').text.trim();
        if (!cleanDraft) return;
        const diffRes = editorRef.current?.proposeReplaceSelection(cleanDraft, true, {
          title: `润色选段对比（${latestRun.modelDisplayName}）`,
          saveReason: '正文工具润色选段替换',
          selection: latestRun.frozenSelection,
          source: 'editor_ai',
          baselineEditSeq: check.baselineEditSeq,
          baselineInstanceEpoch: check.baselineInstanceEpoch,
          preserveOtherSourceDiff: true,
        });
        if (diffRes?.ok) {
          updateChapterEditorAiRun(chapterId, (prev) =>
            prev
              ? { ...prev, diffOpened: true, diffOpenedEpoch: check.baselineInstanceEpoch }
              : null,
          );
        } else if (diffRes?.stale && diffRes.message) {
          updateChapterEditorAiRun(chapterId, (prev) =>
            prev ? { ...prev, staleReason: diffRes.message || null } : null,
          );
        }
      }
    });

    return () => cancelAnimationFrame(rafId);
  }, [
    target,
    activeChapter?.id,
    activeChapter?.version,
    editorAiRunsByChapter,
    evaluateEditorAiBaseline,
    updateChapterEditorAiRun,
  ]);

  // 独立运行正文顶部 5 项 AI 工具（按章节独立并行，单人最多 3 章，完全独立于右侧小豹对话）
  const runIndependentEditorAi = useCallback(
    async (
      action: QuickAiAction,
      options?: {
        extraInstruction?: string;
        modelConfigId?: string | null;
        reuseFrozenSelection?: boolean;
      },
    ) => {
      const cur = targetRef.current;
      if (cur.kind !== 'chapter_content') {
        showToast('error', '请先打开具体章节正文后再使用正文工具');
        return;
      }
      const chapterId = cur.id;
      const boundWorkId = workIdRef.current;

      // 并发上限检查：单人同时最多并行 3 章（重跑当前章自身不额外占用名额）
      const otherRunningCount = Object.values(editorAiRunsRef.current).filter(
        (r) => r.streaming && r.chapterId !== chapterId,
      ).length;
      if (otherRunningCount >= MAX_CONCURRENT_EDITOR_AI_CHAPTERS) {
        showToast(
          'error',
          `当前已有 ${MAX_CONCURRENT_EDITOR_AI_CHAPTERS} 章正在后台处理中，请等待其中一章完成后再开启新章节`,
        );
        return;
      }

      const prevChapterRun = editorAiRunsRef.current[chapterId];
      const preSel =
        options?.reuseFrozenSelection && prevChapterRun
          ? prevChapterRun.frozenSelection
          : editorRef.current?.getSelection() || selectionRef.current;
      if (action === 'replace' && !(preSel.text || '').trim()) {
        showToast('error', '请先在正文中用鼠标选中需要润色的段落');
        return;
      }

      const plainBefore = editorRef.current?.getPlainText() ?? '';
      if ((action === 'proofread' || action === 'review') && !plainBefore.trim()) {
        showToast('error', '当前章节还没有正文内容，请先写一段文字或使用续写正文');
        return;
      }

      // 连续最多 2 轮刷盘并核对编辑序号稳定，防止在途输入造成保存竞态
      for (let pass = 0; pass < 2; pass++) {
        const seqBefore = editorRef.current?.getEditSeq() ?? 0;
        const flushRes = await flushActiveDocument();
        if (flushRes === 'conflict') {
          showToast('error', '当前章节存在版本冲突，请先刷新加载最新版后再运行正文工具');
          return;
        }
        if (flushRes === 'error') {
          showToast('error', '最新改动保存失败，请待保存成功后再运行正文工具');
          return;
        }
        const seqAfter = editorRef.current?.getEditSeq() ?? 0;
        if (seqAfter === seqBefore) break;
        if (pass === 1) {
          showToast('error', '检测到你仍在编辑正文，请稍停一秒后再运行正文工具');
          return;
        }
      }

      // 刷盘完成后同一时刻冻结目标、实例代次、编辑序号、确认版本号、纯文本基线与选区坐标
      const latestTarget = targetRef.current;
      if (latestTarget.kind !== 'chapter_content' || latestTarget.id !== chapterId) {
        return;
      }
      if (workIdRef.current !== boundWorkId) return;

      // 再次核对并发上限（防刷盘期间在其他章新启任务导致超额）
      const latestOtherRunning = Object.values(editorAiRunsRef.current).filter(
        (r) => r.streaming && r.chapterId !== chapterId,
      ).length;
      if (latestOtherRunning >= MAX_CONCURRENT_EDITOR_AI_CHAPTERS) {
        showToast(
          'error',
          `当前已有 ${MAX_CONCURRENT_EDITOR_AI_CHAPTERS} 章正在后台处理中，请等待其中一章完成后再开启新章节`,
        );
        return;
      }

      const identity = editorRef.current?.getIdentity();
      const boundDocKey = identity?.docKey ?? activeDocKeyRef.current;
      const boundInstanceEpoch = identity?.instanceEpoch ?? 0;
      const boundEditSeq = identity?.editSeq ?? 0;
      const expectedChapterVersion = editorBaseVersionRef.current.get(chapterId);
      const boundPlainText = editorRef.current?.getPlainText() ?? plainBefore;

      const currentSel =
        options?.reuseFrozenSelection && prevChapterRun
          ? prevChapterRun.frozenSelection
          : editorRef.current?.getSelection() || selectionRef.current;
      const selectedText = currentSel.text || '';
      if (action === 'replace' && !selectedText.trim()) {
        showToast('error', '请先在正文中用鼠标选中需要润色的段落');
        return;
      }

      // 仅中止本章自身之前的在途任务，并清理本章正文工具的旧对比视图（绝不影响其他正在并行处理的章节）
      editorAiAbortsRef.current.get(chapterId)?.abort();
      editorRef.current?.clearPendingDiff('editor_ai');
      const controller = new AbortController();
      editorAiAbortsRef.current.set(chapterId, controller);
      const runSeq = (editorAiRunSeqMapRef.current.get(chapterId) ?? 0) + 1;
      editorAiRunSeqMapRef.current.set(chapterId, runSeq);
      const frozenSelection = { ...currentSel };

      const tailPreview = boundPlainText.trim().slice(-220);
      const modelOverride = options?.modelConfigId ?? null;
      const extraInstruction = options?.extraInstruction ?? '';
      const fallbackModelName = modelOverride
        ? editorAiModels.find((m) => m.id === modelOverride)?.displayName ||
          resolveEditorAiDefaultModelLabel(action)
        : resolveEditorAiDefaultModelLabel(action);

      const initialRunState: EditorAiRunState = {
        action,
        chapterId,
        boundDocKey,
        boundInstanceEpoch,
        boundEditSeq,
        boundChapterVersion: expectedChapterVersion,
        boundPlainText,
        streaming: true,
        completed: false,
        truncated: false,
        staleReason: null,
        modelConfigId: modelOverride,
        modelDisplayName: fallbackModelName,
        contentText: '',
        reasoningText: '',
        retryNotice: null,
        errorMessage: null,
        extraInstruction,
        frozenSelection,
        frozenSelectionText: selectedText,
        chapterTailPreview: tailPreview,
        diffOpened: false,
        diffOpenedEpoch: undefined,
        alreadyInserted: false,
        lastSaveReason: '',
      };
      updateChapterEditorAiRun(chapterId, () => initialRunState);

      let accText = '';
      let accReasoning = '';
      let finalModelName = fallbackModelName;
      const isCurrentChapterRun = () =>
        editorAiMountedRef.current &&
        workIdRef.current === boundWorkId &&
        editorAiRunSeqMapRef.current.get(chapterId) === runSeq;

      try {
        const summary = await streamEditorAiRun(
          boundWorkId,
          {
            action,
            currentChapterId: chapterId,
            expectedChapterVersion,
            selectedText:
              (action === 'replace' || action === 'review') && selectedText.trim()
                ? selectedText
                : null,
            extraInstruction: extraInstruction.trim() || undefined,
            modelConfigId: modelOverride,
          },
          (ev) => {
            if (!isCurrentChapterRun()) return;
            if (ev.type === 'meta') {
              finalModelName = ev.modelDisplayName || finalModelName;
              updateChapterEditorAiRun(chapterId, (prev) =>
                prev ? { ...prev, modelDisplayName: finalModelName } : null,
              );
            } else if (ev.type === 'retry') {
              if (ev.resetReasoning) accReasoning = '';
              updateChapterEditorAiRun(chapterId, (prev) =>
                prev
                  ? {
                      ...prev,
                      reasoningText: ev.resetReasoning ? '' : prev.reasoningText,
                      retryNotice:
                        ev.message || `网络波动，正在第 ${ev.attempt ?? 1}/${ev.maxRetries ?? 5} 次重连…`,
                    }
                  : null,
              );
            } else if (ev.type === 'reasoning' && ev.delta) {
              accReasoning += ev.delta;
              updateChapterEditorAiRun(chapterId, (prev) =>
                prev ? { ...prev, reasoningText: accReasoning, retryNotice: null } : null,
              );
            } else if (ev.type === 'text' && ev.delta) {
              accText += ev.delta;
              updateChapterEditorAiRun(chapterId, (prev) =>
                prev ? { ...prev, contentText: accText, retryNotice: null } : null,
              );
            } else if (ev.type === 'error' && ev.message) {
              updateChapterEditorAiRun(chapterId, (prev) =>
                prev ? { ...prev, retryNotice: null, errorMessage: ev.message || null } : null,
              );
            }
          },
          controller.signal,
        );

        if (!isCurrentChapterRun()) return;

        let isCompleted =
          Boolean(summary.completed) && !summary.aborted && !summary.hadError && !summary.truncated;
        let isTruncated = Boolean(summary.truncated);
        let strictProofreadError: string | null = null;

        // 整章纠错润色使用前后端唯一真源严格校验闭合精修稿，严禁半稿或纯点评覆盖整章
        const strictProofread =
          action === 'proofread' && accText.trim()
            ? extractStrictProofreadDraft(accText)
            : null;
        if (action === 'proofread' && isCompleted && strictProofread && !strictProofread.ok) {
          isCompleted = false;
          isTruncated = true;
          strictProofreadError = strictProofread.reason;
        }

        const isViewingThisChapter =
          targetRef.current.kind === 'chapter_content' && targetRef.current.id === chapterId;
        let staleReason: string | null = null;
        let autoOpenedDiff = false;
        let autoOpenedEpoch: number | undefined;

        // 仅当用户当前正停留在本章时立即核对编辑区并自动展开对照；
        // 若用户已切去别的章，先安静保留结果并在左侧目录标「待查看」，切回本章时再按最新稿纸校验并展开对照
        if (isViewingThisChapter) {
          const check = evaluateEditorAiBaseline({
            ...initialRunState,
            modelDisplayName: finalModelName,
            contentText: accText,
          });
          if (!check.valid) {
            if (!check.notReady) staleReason = check.staleReason;
          } else if (isCompleted && accText.trim()) {
            if (action === 'proofread' && strictProofread?.ok) {
              const diffRes = editorRef.current?.proposeReplaceDocument(strictProofread.text, {
                preCleaned: true,
                title: `整章纠错润色对比（${finalModelName}）`,
                saveReason: '正文工具纠错润色替换整章',
                source: 'editor_ai',
                baselineEditSeq: check.baselineEditSeq,
                baselineInstanceEpoch: check.baselineInstanceEpoch,
                preserveOtherSourceDiff: true,
              });
              autoOpenedDiff = Boolean(diffRes?.ok);
              if (autoOpenedDiff) autoOpenedEpoch = check.baselineInstanceEpoch;
              if (diffRes?.stale && diffRes.message) staleReason = diffRes.message;
            } else if (action === 'replace') {
              const cleanDraft = extractEditorDraft(accText, 'manuscript').text.trim();
              if (cleanDraft) {
                const diffRes = editorRef.current?.proposeReplaceSelection(cleanDraft, true, {
                  title: `润色选段对比（${finalModelName}）`,
                  saveReason: '正文工具润色选段替换',
                  selection: frozenSelection,
                  source: 'editor_ai',
                  baselineEditSeq: check.baselineEditSeq,
                  baselineInstanceEpoch: check.baselineInstanceEpoch,
                  preserveOtherSourceDiff: true,
                });
                autoOpenedDiff = Boolean(diffRes?.ok);
                if (autoOpenedDiff) autoOpenedEpoch = check.baselineInstanceEpoch;
                if (diffRes?.stale && diffRes.message) staleReason = diffRes.message;
              }
            }
          }
        }

        updateChapterEditorAiRun(chapterId, (prev) =>
          prev
            ? {
                ...prev,
                streaming: false,
                completed: isCompleted,
                truncated: isTruncated,
                staleReason,
                retryNotice: null,
                errorMessage:
                  strictProofreadError ||
                  (summary.hadError && !summary.aborted
                    ? summary.errorMessage || prev.errorMessage || '生成中断，请稍后重试'
                    : prev.errorMessage),
                diffOpened: autoOpenedDiff || prev.diffOpened,
                diffOpenedEpoch: autoOpenedEpoch ?? prev.diffOpenedEpoch,
              }
            : null,
        );
      } catch (err) {
        if (!isCurrentChapterRun()) return;
        const msg =
          controller.signal.aborted
            ? null
            : err instanceof Error
              ? err.message
              : '正文工具调用失败，请稍后重试';
        updateChapterEditorAiRun(chapterId, (prev) =>
          prev
            ? {
                ...prev,
                streaming: false,
                completed: false,
                retryNotice: null,
                errorMessage: msg,
              }
            : null,
        );
      } finally {
        if (editorAiAbortsRef.current.get(chapterId) === controller) {
          editorAiAbortsRef.current.delete(chapterId);
        }
      }
    },
    [
      flushActiveDocument,
      showToast,
      editorAiModels,
      resolveEditorAiDefaultModelLabel,
      updateChapterEditorAiRun,
      evaluateEditorAiBaseline,
    ],
  );

  const handleQuickAiAction = useCallback(
    (action: QuickAiAction, customPrompt?: string) => {
      void runIndependentEditorAi(action, {
        extraInstruction: customPrompt || '',
      });
    },
    [runIndependentEditorAi],
  );

  // Ctrl+/ 悬浮条依然唤起右侧小豹，与正文 5 项独立工具互不干扰
  const handleInlineXiaobaoPrompt = useCallback(
    (customPrompt: string) => {
      if (xiaobaoBgStatusRef.current.running || xiaobaoRef.current?.isStreaming()) {
        if (isCompactRef.current) setLeftOpen(false);
        setXiaobaoMounted(true);
        setRightOpen(true);
        showToast('success', '本作品小豹正在后台创作中，已为你展开实时进度');
        return;
      }
      const selectedText = editorRef.current?.getSelection().text || selectionRef.current.text;
      const cur = targetRef.current;
      const chId =
        cur.kind === 'chapter_content' ? cur.id : activeChapterRef.current?.id ?? null;

      void flushActiveDocument().then((flushRes) => {
        if (flushRes === 'conflict') {
          showToast('error', '当前章节存在版本冲突，请先刷新加载最新版后再调用小豹');
          return;
        }
        if (flushRes === 'error') {
          showToast('error', '最新改动保存失败，请待保存成功后再调用小豹');
          return;
        }
        const req = {
          action: 'replace' as QuickAiAction,
          customPrompt,
          selectedText,
          currentChapterId: chId,
          workId: workIdRef.current,
        };
        if (rightOpenRef.current && xiaobaoRef.current) {
          setRightPanelTab('xiaobao');
          xiaobaoRef.current.triggerQuickAction(req);
        } else {
          setPendingQuickAction(req);
          if (isCompactRef.current) setLeftOpen(false);
          setRightPanelTab('xiaobao');
          setXiaobaoMounted(true);
          setRightOpen(true);
        }
      });
    },
    [flushActiveDocument, showToast],
  );

  // 右侧小豹每次发送或重生成前，连续最多 2 轮复核编辑序号并强制落库，返回确认的章节 ID 与版本号防竞态
  const handleBeforeXiaobaoSend = useCallback(async (): Promise<{
    ok: boolean;
    error?: string;
    chapterId?: string | null;
    expectedChapterVersion?: number;
  }> => {
    for (let pass = 0; pass < 2; pass++) {
      const seqBefore = editorRef.current?.getEditSeq() ?? 0;
      const flushRes = await flushActiveDocument();
      if (flushRes === 'conflict') {
        return {
          ok: false,
          error: '当前章节存在版本冲突，请先刷新加载最新版后再让小豹继续创作',
        };
      }
      if (flushRes === 'error') {
        return {
          ok: false,
          error: '最新正文保存失败，请待保存成功后再调用小豹，避免基于旧稿继续生成',
        };
      }
      const seqAfter = editorRef.current?.getEditSeq() ?? 0;
      if (seqAfter === seqBefore) break;
      if (pass === 1) {
        return {
          ok: false,
          error: '检测到你仍在修改正文，请先停笔一秒后再发送，确保小豹读取完整最新版',
        };
      }
    }
    const cur = targetRef.current;
    const chapterId =
      cur.kind === 'chapter_content' ? cur.id : activeChapterRef.current?.id ?? null;
    const expectedChapterVersion =
      chapterId ? editorBaseVersionRef.current.get(chapterId) : undefined;
    return { ok: true, chapterId, expectedChapterVersion };
  }, [flushActiveDocument]);

  const handleStopEditorAi = useCallback(() => {
    const cur = targetRef.current;
    if (cur.kind !== 'chapter_content') return;
    editorAiAbortsRef.current.get(cur.id)?.abort();
  }, []);

  const handleCloseEditorAi = useCallback(() => {
    const cur = targetRef.current;
    if (cur.kind !== 'chapter_content') return;
    abortAndClearEditorAiChapter(cur.id);
  }, [abortAndClearEditorAiChapter]);

  const handleEditorAiAppend = useCallback(
    async (cleanText: string, reason: string) => {
      const cur = targetRef.current;
      if (cur.kind !== 'chapter_content') return;
      const chapterId = cur.id;
      const curRun = editorAiRunsRef.current[chapterId];
      if (editorAiApplyingRef.current || curRun?.alreadyInserted) return;
      editorAiApplyingRef.current = true;
      setEditorAiApplying(true);
      updateChapterEditorAiRun(chapterId, (prev) =>
        prev ? { ...prev, lastSaveReason: reason } : null,
      );
      try {
        const outcome = await editorRef.current?.appendToEnd(cleanText, reason, true);
        if (outcome === 'conflict') {
          updateChapterEditorAiRun(chapterId, (prev) =>
            prev ? { ...prev, alreadyInserted: true, lastSaveReason: reason } : null,
          );
          showToast('error', '追加内容已写入编辑区，但云端发生版本冲突；请处理冲突或点重试保存，不会重复插入');
          return;
        }
        if (outcome === 'error') {
          updateChapterEditorAiRun(chapterId, (prev) =>
            prev ? { ...prev, alreadyInserted: true, lastSaveReason: reason } : null,
          );
          showToast('error', '已写入正文但云端保存失败，可点击「重试保存到云端」，不会重复插入');
          return;
        }
        updateChapterEditorAiRun(chapterId, () => null);
        showToast('success', '已追加到正文末尾并保存成功（旧版本已备份）');
      } finally {
        editorAiApplyingRef.current = false;
        setEditorAiApplying(false);
      }
    },
    [showToast, updateChapterEditorAiRun],
  );

  const handleEditorAiInsert = useCallback(
    async (cleanText: string, reason: string) => {
      const cur = targetRef.current;
      if (cur.kind !== 'chapter_content') return;
      const chapterId = cur.id;
      const curRun = editorAiRunsRef.current[chapterId];
      if (editorAiApplyingRef.current || curRun?.alreadyInserted) return;
      editorAiApplyingRef.current = true;
      setEditorAiApplying(true);
      updateChapterEditorAiRun(chapterId, (prev) =>
        prev ? { ...prev, lastSaveReason: reason } : null,
      );
      try {
        const outcome = await editorRef.current?.insertAtCursor(cleanText, reason, true);
        if (outcome === 'conflict') {
          updateChapterEditorAiRun(chapterId, (prev) =>
            prev ? { ...prev, alreadyInserted: true, lastSaveReason: reason } : null,
          );
          showToast('error', '插入内容已写入编辑区，但云端发生版本冲突；请处理冲突或点重试保存，不会重复插入');
          return;
        }
        if (outcome === 'error') {
          updateChapterEditorAiRun(chapterId, (prev) =>
            prev ? { ...prev, alreadyInserted: true, lastSaveReason: reason } : null,
          );
          showToast('error', '已写入正文但云端保存失败，可点击「重试保存到云端」，不会重复插入');
          return;
        }
        updateChapterEditorAiRun(chapterId, () => null);
        showToast('success', '已插入到光标位置并保存成功（旧版本已备份）');
      } finally {
        editorAiApplyingRef.current = false;
        setEditorAiApplying(false);
      }
    },
    [showToast, updateChapterEditorAiRun],
  );

  const handleEditorAiRetrySave = useCallback(async () => {
    const cur = targetRef.current;
    if (cur.kind !== 'chapter_content') return;
    const chapterId = cur.id;
    const curRun = editorAiRunsRef.current[chapterId];
    if (editorAiApplyingRef.current) return;
    editorAiApplyingRef.current = true;
    setEditorAiApplying(true);
    try {
      const outcome = await editorRef.current?.flushPendingSave(
        curRun?.lastSaveReason || '正文工具续写重试保存',
      );
      if (outcome === 'conflict') {
        showToast('error', '当前章节仍存在版本冲突，请先刷新核对后再保存');
        return;
      }
      if (outcome === 'error') {
        showToast('error', '云端保存仍未成功，请检查网络后重试');
        return;
      }
      updateChapterEditorAiRun(chapterId, () => null);
      showToast('success', '已保存到云端（旧版本已备份）');
    } finally {
      editorAiApplyingRef.current = false;
      setEditorAiApplying(false);
    }
  }, [showToast, updateChapterEditorAiRun]);

  const handleEditorAiOpenDocumentDiff = useCallback(
    (cleanText: string, title: string, reason: string) => {
      const cur = targetRef.current;
      if (cur.kind !== 'chapter_content') return;
      const chapterId = cur.id;
      const curRun = editorAiRunsRef.current[chapterId];
      if (!curRun || !curRun.completed || curRun.truncated || curRun.staleReason) {
        showToast('error', curRun?.staleReason || '本次结果未完整完成，禁止直接整章替换');
        return;
      }
      const strict = extractStrictProofreadDraft(curRun.contentText);
      if (!strict.ok) {
        showToast('error', strict.reason);
        return;
      }
      const check = evaluateEditorAiBaseline(curRun);
      if (!check.valid) {
        if (!check.notReady) {
          updateChapterEditorAiRun(chapterId, (prev) =>
            prev ? { ...prev, staleReason: check.staleReason } : null,
          );
        }
        showToast('error', check.staleReason);
        return;
      }
      const res = editorRef.current?.proposeReplaceDocument(cleanText, {
        preCleaned: true,
        title,
        saveReason: reason,
        source: 'editor_ai',
        baselineEditSeq: check.baselineEditSeq,
        baselineInstanceEpoch: check.baselineInstanceEpoch,
      });
      if (!res?.ok) {
        if (res?.stale && res.message) {
          updateChapterEditorAiRun(chapterId, (prev) =>
            prev ? { ...prev, staleReason: res.message || null } : null,
          );
        }
        showToast('error', res?.message || '无法展开整章对比');
        return;
      }
      updateChapterEditorAiRun(chapterId, (prev) =>
        prev ? { ...prev, diffOpened: true, diffOpenedEpoch: check.baselineInstanceEpoch } : null,
      );
    },
    [showToast, evaluateEditorAiBaseline, updateChapterEditorAiRun],
  );

  const handleEditorAiOpenSelectionDiff = useCallback(
    (cleanText: string, title: string, reason: string) => {
      const cur = targetRef.current;
      if (cur.kind !== 'chapter_content') return;
      const chapterId = cur.id;
      const curRun = editorAiRunsRef.current[chapterId];
      if (!curRun || !curRun.completed || curRun.truncated || curRun.staleReason) {
        showToast('error', curRun?.staleReason || '本次结果未完整完成，无法展开选段替换');
        return;
      }
      const check = evaluateEditorAiBaseline(curRun);
      if (!check.valid) {
        if (!check.notReady) {
          updateChapterEditorAiRun(chapterId, (prev) =>
            prev ? { ...prev, staleReason: check.staleReason } : null,
          );
        }
        showToast('error', check.staleReason);
        return;
      }
      const res = editorRef.current?.proposeReplaceSelection(cleanText, true, {
        title,
        saveReason: reason,
        selection: curRun.frozenSelection,
        source: 'editor_ai',
        baselineEditSeq: check.baselineEditSeq,
        baselineInstanceEpoch: check.baselineInstanceEpoch,
      });
      if (!res?.ok) {
        if (res?.stale && res.message) {
          updateChapterEditorAiRun(chapterId, (prev) =>
            prev ? { ...prev, staleReason: res.message || null } : null,
          );
        }
        showToast('error', res?.message || '无法展开选段对比');
        return;
      }
      updateChapterEditorAiRun(chapterId, (prev) =>
        prev ? { ...prev, diffOpened: true, diffOpenedEpoch: check.baselineInstanceEpoch } : null,
      );
    },
    [showToast, evaluateEditorAiBaseline, updateChapterEditorAiRun],
  );

  const handleDiffConfirmed = useCallback(
    ({ source, outcome }: { source: 'editor_ai' | 'xiaobao'; outcome: SaveOutcome | 'clean' }) => {
      if (outcome === 'conflict') {
        showToast('error', '替换已写入编辑区但云端保存发生版本冲突，请先处理冲突后再继续');
        return;
      }
      if (outcome === 'error') {
        showToast('error', '替换已写入编辑区但云端保存失败，请待保存成功后再调用小豹');
        return;
      }
      if (source === 'editor_ai' && targetRef.current.kind === 'chapter_content') {
        updateChapterEditorAiRun(targetRef.current.id, () => null);
      }
      showToast('success', '已应用正文修改并保存成功，下一次小豹将依据最新正文继续');
    },
    [showToast, updateChapterEditorAiRun],
  );

  const handleLoadRevisions = useCallback(async () => {
    const cur = targetRef.current;
    const w = workRef.current;
    if (!w || cur.kind !== 'chapter_content') return;
    const seq = ++revLoadSeqRef.current;
    const boundWorkId = w.id;
    const boundChapterId = cur.id;
    try {
      const res = await apiFetch<{ revisions: ChapterRevisionDTO[] }>(
        `/api/works/${boundWorkId}/chapters/${boundChapterId}/revisions`,
      );
      if (
        revLoadSeqRef.current !== seq ||
        workIdRef.current !== boundWorkId ||
        targetRef.current.kind !== 'chapter_content' ||
        targetRef.current.id !== boundChapterId
      ) {
        return;
      }
      setRevisions(res.revisions);
    } catch (err) {
      if (revLoadSeqRef.current === seq) {
        showToast('error', err instanceof Error ? err.message : '加载历史版本失败，请稍后重试');
      }
    }
  }, [showToast]);

  const handleRestoreRevision = useCallback(
    async (revisionId: string) => {
      const cur = targetRef.current;
      const w = workRef.current;
      if (!w || cur.kind !== 'chapter_content') return;
      const chapterId = cur.id;
      const boundWorkId = w.id;
      // 先落库在途保存，若存在冲突、空标题或保存失败必须阻断恢复，严禁跳过保存直接覆盖新稿
      if (activeDocKeyRef.current && invalidEmptyTitleDocsRef.current.has(activeDocKeyRef.current)) {
        showToast('error', '当前标题不能为空，请先补全标题后再恢复历史版本');
        return;
      }
      const flushOutcome = await flushActiveDocument();
      if (
        flushOutcome === 'conflict' ||
        flushOutcome === 'error' ||
        failedTitleRunRef.current ||
        saveStateRef.current === 'conflict' ||
        saveStateRef.current === 'error'
      ) {
        showToast('error', '当前正文或标题尚未保存成功（或存在版本冲突），请先解决后再恢复历史版本');
        return;
      }
      const seqBeforeRestore = editorRef.current?.getEditSeq() ?? 0;
      try {
        await enqueueDocTask(`chapter-${boundWorkId}-${chapterId}`, async () => {
          const expectedVersion = editorBaseVersionRef.current.get(chapterId);
          if (expectedVersion === undefined) {
            throw new Error('章节版本尚未同步，请刷新后再尝试恢复');
          }
          await apiFetch(
            `/api/works/${boundWorkId}/chapters/${chapterId}/revisions/${revisionId}/restore`,
            {
              method: 'POST',
              body: JSON.stringify({ expectedVersion }),
            },
          );
        });
      } catch (err) {
        showToast('error', err instanceof Error ? err.message : '恢复历史版本失败，请刷新后重试');
        return;
      }
      await loadWork({ preserveWorkDetailForm: true });
      const stillSameChapter =
        workIdRef.current === boundWorkId &&
        targetRef.current.kind === 'chapter_content' &&
        targetRef.current.id === chapterId;
      const editedDuringRestore = (editorRef.current?.getEditSeq() ?? 0) !== seqBeforeRestore;
      if (stillSameChapter && !editedDuringRestore) {
        await openChapter(chapterId, 'content', {
          forceReloadEditor: true,
          skipFlush: true,
        });
      }
      showToast('success', '已恢复到所选历史版本');
    },
    [flushActiveDocument, enqueueDocTask, openChapter, loadWork, showToast],
  );

  const handleInsertAtCursor = useCallback(
    async (text: string, meta?: { strippedNoise?: boolean }) => {
      if (!editorRef.current) {
        showToast('error', '请先在左侧打开一个可编辑文档（如正文或总纲）');
        return;
      }
      const outcome = await editorRef.current.insertAtCursor(text, undefined, true);
      if (outcome === 'saved') {
        showToast(
          'success',
          meta?.strippedNoise
            ? '已自动过滤多余对话说明，插入光标位置并保存'
            : '已插入到当前光标位置，并自动保存',
        );
      } else if (outcome === 'conflict') {
        showToast('error', '内容已插入编辑区，但云端存在版本冲突，请先处理页顶冲突提示');
      } else if (outcome === 'error') {
        showToast('error', '内容已插入编辑区，但暂未同步到云端，请检查网络后重试保存');
      }
    },
    [showToast],
  );

  const handleAppendToEnd = useCallback(
    async (text: string, meta?: { strippedNoise?: boolean }) => {
      if (!editorRef.current) {
        showToast('error', '请先在左侧打开一个可编辑文档（如正文或总纲）');
        return;
      }
      const outcome = await editorRef.current.appendToEnd(text, undefined, true);
      if (outcome === 'saved') {
        showToast(
          'success',
          meta?.strippedNoise
            ? '已自动过滤多余对话说明，追加到当前文末并保存'
            : '已追加到当前文末并自动保存',
        );
      } else if (outcome === 'conflict') {
        showToast('error', '内容已追加到编辑区，但云端存在版本冲突，请先处理页顶冲突提示');
      } else if (outcome === 'error') {
        showToast('error', '内容已追加到编辑区，但暂未同步到云端，请检查网络后重试保存');
      }
    },
    [showToast],
  );

  const handleReplaceSelection = useCallback(
    (text: string) => {
      if (!editorRef.current) {
        showToast('error', '请先打开章节正文并选中要替换的段落');
        return;
      }
      const res = editorRef.current.proposeReplaceSelection(text, true, { source: 'xiaobao' });
      if (!res.ok && res.message) {
        showToast('error', res.message);
      } else if (isCompactRef.current) {
        setRightOpen(false);
      }
    },
    [showToast],
  );

  const handleAddChapterRef = useRef(handleAddChapter);
  handleAddChapterRef.current = handleAddChapter;

  const handleSaveAsNewChapter = useCallback(
    async (text: string) => {
      const w = workRef.current;
      const { title, body } = extractSuggestedChapterFromAi(
        text,
        (w?.chapters.length ?? 0) + 1,
        true,
      );
      const res = await handleAddChapterRef.current({
        initialTitle: title,
        initialContentText: body,
        openInTab: 'content',
      });
      if (res === 'opened') {
        showToast('success', `已新建章节「${title}」并切换打开`);
      } else if (res === 'created_not_opened') {
        showToast('success', `已新建章节「${title}」（当前页面保留未切换）`);
      }
    },
    [showToast],
  );

  const handleOpenMemoryDrawer = useCallback(() => {
    setMemoryDrawerOpen(true);
  }, []);

  // 小豹直接写入、一键撤销或确认删除后的工作台防冲突实时同步（并发事件合并作用域并串行排空，不丢冲突检测）
  const handleAgentWorkMutated = useCallback(
    async (event: AgentWorkMutationEvent) => {
      const incomingWorkId = workIdRef.current;
      if (!pendingAgentMutationRef.current || pendingAgentMutationRef.current.workId !== incomingWorkId) {
        pendingAgentMutationRef.current = {
          workId: incomingWorkId,
          scopes: new Set(),
          chapterIds: new Set(),
          entityIds: new Set(),
          deletedChapterIds: new Set(),
          deletedVolumeIds: new Set(),
        };
      }
      const bucket = pendingAgentMutationRef.current;
      for (const s of event.scopes) bucket.scopes.add(s);
      for (const cid of event.chapterIds ?? []) bucket.chapterIds.add(cid);
      for (const eid of event.entityIds ?? []) bucket.entityIds.add(eid);
      for (const dcid of event.deletedChapterIds ?? []) bucket.deletedChapterIds.add(dcid);
      for (const dvid of event.deletedVolumeIds ?? []) bucket.deletedVolumeIds.add(dvid);

      if (agentMutationRunningRef.current) {
        return;
      }
      agentMutationRunningRef.current = true;
      try {
        while (
          pendingAgentMutationRef.current &&
          pendingAgentMutationRef.current.workId === workIdRef.current
        ) {
          const batch = pendingAgentMutationRef.current;
          pendingAgentMutationRef.current = null;
          const syncSeq = ++agentSyncSeqRef.current;
          const boundWorkId = batch.workId;
          const prevWork = workRef.current;
          const scopes = batch.scopes;
          const changedChapterIdSet = batch.chapterIds;
          const changedEntityIdSet = batch.entityIds;
          const deletedChapterIdSet = batch.deletedChapterIds;
          const deletedVolumeIdSet = batch.deletedVolumeIds;

          // 1. 清除受影响章节的邻章预览缓存，并同步中止清理已删章节的后台正文工具任务
          if (deletedChapterIdSet.size > 0) {
            for (const cid of deletedChapterIdSet) {
              abortAndClearEditorAiChapter(cid);
            }
          }
          if (changedChapterIdSet.size > 0 || deletedChapterIdSet.size > 0) {
            setAdjacentMap((prev) => {
              let touched = false;
              const next = { ...prev };
              for (const cid of [...changedChapterIdSet, ...deletedChapterIdSet]) {
                if (next[cid]) {
                  delete next[cid];
                  touched = true;
                }
              }
              return touched ? next : prev;
            });
          }

          // 2. 刷新作品全量目录与设定列表：若本次 loadWork 被更新的请求取代返回 null，等待最新在途请求或补拉真快照，绝不拿旧 workRef 吞掉冲突检测
          let freshWork: WorkDetailDTO | null = null;
          try {
            freshWork = await loadWork({ preserveWorkDetailForm: true });
            if (!freshWork && workIdRef.current === boundWorkId) {
              const inflight = latestWorkLoadPromiseRef.current;
              if (inflight) {
                freshWork = await inflight;
              }
            }
            if (!freshWork && workIdRef.current === boundWorkId) {
              freshWork = await loadWork({ preserveWorkDetailForm: true });
            }
          } catch {
            continue;
          }
          if (workIdRef.current !== boundWorkId) return;
          if (!freshWork) continue;

          // 同步清理任何已不在最新目录里的章节后台正文工具任务（如整卷删除/撤销新建）
          const aliveChapterIds = new Set(freshWork.chapters.map((c) => c.id));
          for (const runChapterId of Object.keys(editorAiRunsRef.current)) {
            if (!aliveChapterIds.has(runChapterId)) {
              abortAndClearEditorAiChapter(runChapterId);
            }
          }

          if (scopes.has('foreshadowings') || scopes.has('chapter') || scopes.has('memories')) {
            setMemoryRefreshToken((n) => n + 1);
          }

          // 始终以 await 后的最新目标和文档键核对，绝不跨文档误操作
          const curTarget = targetRef.current;
          const expectedDocKey = activeDocKeyRef.current;

          // 3. 若当前正在查看的实体已被删除（批量确认删除或撤销新建），按目标实体精准安全回位并核对目录存活状态
          const postDeleteNav = resolveBatchDeleteNavigationAction({
            currentTarget: curTarget,
            deletedVolumeIds: deletedVolumeIdSet,
            deletedChapterIds: deletedChapterIdSet,
            previousVolumes: prevWork?.volumes ?? [],
            previousChapters: prevWork?.chapters ?? [],
            remainingVolumes: freshWork.volumes,
            remainingChapters: freshWork.chapters,
          });
          if (postDeleteNav.type === 'open_chapter') {
            clearDeletedDocsPendingState([expectedDocKey]);
            void openChapter(postDeleteNav.chapterId, postDeleteNav.mode, {
              forceReloadEditor: true,
              skipFlush: true,
            });
            continue;
          }
          if (postDeleteNav.type === 'switch_target') {
            clearDeletedDocsPendingState([expectedDocKey]);
            setActiveChapter(null);
            setTarget(postDeleteNav.target);
            continue;
          }

          if (
            (curTarget.kind === 'character' &&
              !freshWork.characters.some((c) => c.id === curTarget.id)) ||
            (curTarget.kind === 'world_setting' &&
              !freshWork.worldSettings.some((w) => w.id === curTarget.id)) ||
            (curTarget.kind === 'inspiration' &&
              !freshWork.inspirations.some((i) => i.id === curTarget.id))
          ) {
            clearDeletedDocsPendingState([expectedDocKey]);
            setTarget({ kind: 'work_detail' });
            continue;
          }

          // 4. 当前中栏打开的文档若被小豹改动，按严格干净态与文档键核对热刷
          if (
            (curTarget.kind === 'chapter_content' || curTarget.kind === 'chapter_outline') &&
            (changedChapterIdSet.has(curTarget.id) || scopes.has('chapter'))
          ) {
            const summaryCh = freshWork.chapters.find((c) => c.id === curTarget.id);
            const curCh = activeChapterRef.current;
            if (!summaryCh || !curCh || summaryCh.version <= curCh.version) {
              continue;
            }
            try {
              const chRes = await apiFetch<{ chapter: ChapterDTO }>(
                `/api/works/${boundWorkId}/chapters/${curTarget.id}`,
              );
              if (
                workIdRef.current !== boundWorkId ||
                agentSyncSeqRef.current !== syncSeq ||
                activeDocKeyRef.current !== expectedDocKey
              ) {
                continue;
              }
              const latestTarget = targetRef.current;
              if (latestTarget.kind !== curTarget.kind || latestTarget.id !== curTarget.id) {
                continue;
              }
              const freshCh = chRes.chapter;
              const latestKnownBase = editorBaseVersionRef.current.get(freshCh.id) ?? 0;
              if (freshCh.version < latestKnownBase) continue;

              const latestCh = activeChapterRef.current;
              // 正文 JSON 与文本均未变化时（小豹仅改了章纲/状态/标题），原位更新元数据与版本基线，不重建编辑器不打断光标
              if (
                curTarget.kind === 'chapter_content' &&
                latestCh &&
                latestCh.id === freshCh.id &&
                freshCh.contentJson === latestCh.contentJson &&
                freshCh.contentText === latestCh.contentText
              ) {
                editorBaseVersionRef.current.set(freshCh.id, freshCh.version);
                catalogChapterVersionRef.current.set(freshCh.id, freshCh.version);
                setActiveChapter((prev) =>
                  prev && prev.id === freshCh.id
                    ? {
                        ...prev,
                        title: freshCh.title,
                        outlineJson: freshCh.outlineJson,
                        outlineText: freshCh.outlineText,
                        status: freshCh.status,
                        version: freshCh.version,
                      }
                    : prev,
                );
                continue;
              }

              // 章纲视图下若章纲 JSON 与文本均未变化（小豹仅改了正文），同样原位推进基线不打断编辑
              if (
                curTarget.kind === 'chapter_outline' &&
                latestCh &&
                latestCh.id === freshCh.id &&
                freshCh.outlineJson === latestCh.outlineJson &&
                freshCh.outlineText === latestCh.outlineText
              ) {
                editorBaseVersionRef.current.set(freshCh.id, freshCh.version);
                catalogChapterVersionRef.current.set(freshCh.id, freshCh.version);
                setActiveChapter((prev) =>
                  prev && prev.id === freshCh.id
                    ? {
                        ...prev,
                        title: freshCh.title,
                        contentJson: freshCh.contentJson,
                        contentText: freshCh.contentText,
                        wordCount: freshCh.wordCount,
                        status: freshCh.status,
                        version: freshCh.version,
                      }
                    : prev,
                );
                continue;
              }

              const stillDirty = Boolean(
                editorRef.current?.hasUnsavedEdit() ||
                  saveStateRef.current === 'dirty' ||
                  pendingTitleRunRef.current,
              );
              const editorId = editorRef.current?.getIdentity();
              const sameEditorDoc = !editorId || editorId.docKey === expectedDocKey;

              if (!stillDirty && sameEditorDoc) {
                editorRef.current?.clearLocalDraft(expectedDocKey);
                editorBaseVersionRef.current.set(freshCh.id, freshCh.version);
                catalogChapterVersionRef.current.set(freshCh.id, freshCh.version);
                setActiveChapter(freshCh);
                setSaveState('saved');
                setSaveError('');
                wordStatsStoreRef.current?.set({ docWords: freshCh.wordCount, selectedWords: 0 });
                setReloadNonce((n) => n + 1);
              } else {
                setSaveState('conflict');
                showToast(
                  'error',
                  '小豹已更新当前章节，因你有未保存编辑已暂停自动保存，可点顶部刷新载入最新版',
                );
              }
            } catch {
              // 忽略单次热刷异常
            }
            continue;
          }

          // 精确判定当前打开的非章节实体相对“编辑器加载/最后保存基线”是否真在服务端发生了变化：
          // 即使前一个并发事件（如改动设定 B）的拉取已包含设定 A 的新值，直接比对 A 的编辑器基线也能 100% 检出冲突，且不误报未改动的实体
          const freshNonChapterBaseline = extractNonChapterBaseline(freshWork, curTarget);
          const storedNonChapterBaseline = freshNonChapterBaseline
            ? nonChapterBaselineRef.current.get(freshNonChapterBaseline.docKey)
            : null;
          const scopeMatchesCurrentNonChapter =
            (curTarget.kind === 'work_outline' && scopes.has('work')) ||
            (curTarget.kind === 'volume_outline' && scopes.has('catalog')) ||
            (curTarget.kind === 'character' && scopes.has('characters')) ||
            (curTarget.kind === 'world_setting' && scopes.has('world_settings')) ||
            (curTarget.kind === 'inspiration' && scopes.has('inspirations'));
          const entityFilterAllowsOrUnscoped =
            changedEntityIdSet.size === 0 ||
            (curTarget.kind === 'work_outline' && changedEntityIdSet.has('work_outline')) ||
            ('id' in curTarget && changedEntityIdSet.has(curTarget.id));
          const didCurrentNonChapterActuallyChange = Boolean(
            freshNonChapterBaseline &&
              (storedNonChapterBaseline
                ? !isSameNonChapterBaseline(storedNonChapterBaseline, freshNonChapterBaseline)
                : scopeMatchesCurrentNonChapter && entityFilterAllowsOrUnscoped),
          );

          if (didCurrentNonChapterActuallyChange && freshNonChapterBaseline) {
            const isEditorDirty = Boolean(
              editorRef.current?.hasUnsavedEdit() ||
                saveStateRef.current === 'dirty' ||
                pendingTitleRunRef.current ||
                pendingCharMetaRunRef.current,
            );
            const editorId = editorRef.current?.getIdentity();
            const sameEditorDoc = !editorId || editorId.docKey === expectedDocKey;

            if (!isEditorDirty && sameEditorDoc) {
              conflictedDocKeysRef.current.delete(expectedDocKey);
              nonChapterBaselineRef.current.set(expectedDocKey, freshNonChapterBaseline);
              editorRef.current?.clearLocalDraft(expectedDocKey);
              if (curTarget.kind === 'character') {
                const freshChar = freshWork.characters.find((c) => c.id === curTarget.id);
                if (freshChar) {
                  setCharAliasesInput(freshChar.aliases.join('、'));
                  setCharRoleType(freshChar.roleType);
                  setCharStateText(splitCharacterStateText(freshChar.currentStateText).manual);
                  setCharMetaStatus('');
                }
              }
              setSaveState('saved');
              setSaveError('');
              setReloadNonce((n) => n + 1);
            } else {
              conflictedDocKeysRef.current.add(expectedDocKey);
              setSaveState('conflict');
              showToast(
                'error',
                '小豹已更新当前文档，已拦截自动保存防止覆写；可点击刷新载入最新版，你的本地改动已暂存',
              );
            }
          }
        }
      } finally {
        agentMutationRunningRef.current = false;
      }
    },
    [loadWork, openChapter, showToast, abortAndClearEditorAiChapter],
  );

  // 点击小豹操作卡片里的目标标签，直接跳转到对应章节/大纲/档案/设定/记忆/伏笔
  const handleNavigateAgentTarget = useCallback(
    (item: AgentAffectedTargetDTO) => {
      if (
        item.kind === 'foreshadowing' ||
        item.kind === 'chapter_memory' ||
        item.kind === 'volume_memory'
      ) {
        setMemoryDrawerOpen(true);
        return;
      }
      if (item.kind === 'work_detail') {
        setLeftTab('info');
        void switchNonChapterTarget({ kind: 'work_detail' });
        return;
      }
      if (item.kind === 'work_outline') {
        setLeftTab('info');
        void switchNonChapterTarget({ kind: 'work_outline' });
        return;
      }
      if (item.kind === 'volume_outline' && item.id) {
        setLeftTab('info');
        void switchNonChapterTarget({ kind: 'volume_outline', id: item.id });
        return;
      }
      if (item.kind === 'chapter_outline' && item.id) {
        setLeftTab('info');
        void openChapter(item.id, 'outline');
        return;
      }
      if (item.kind === 'chapter_content' && item.id) {
        setLeftTab('content');
        void openChapter(item.id, 'content');
        return;
      }
      if (item.kind === 'character' && item.id) {
        setLeftTab('info');
        void switchNonChapterTarget({ kind: 'character', id: item.id });
        return;
      }
      if (item.kind === 'world_setting' && item.id) {
        setLeftTab('info');
        void switchNonChapterTarget({ kind: 'world_setting', id: item.id });
        return;
      }
      if (item.kind === 'inspiration' && item.id) {
        setLeftTab('inspiration');
        void switchNonChapterTarget({ kind: 'inspiration', id: item.id });
      }
    },
    [openChapter, switchNonChapterTarget],
  );

  // 顶层删除确认弹窗队列（出队时同步占锁，关闭后同步释放并出队下一张，彻底杜绝同轮多张删除单互相覆盖）
  const openNextAgentDeleteDialog = useCallback(() => {
    const next = agentDeleteQueueRef.current.shift();
    if (!next) return;
    dialogActiveRef.current = true;
    const { action, onConfirm } = next;
    const targets = action.deleteTargets ?? [];
    const lines = targets
      .map(
        (t, i) =>
          `${i + 1}. 「${t.title}」（${t.impactText}）${t.reason ? ` - ${t.reason}` : ''}`,
      )
      .join('\n');
    setDialog({
      mode: 'confirm',
      danger: true,
      title: `确认删除这 ${targets.length} 项内容？`,
      description: `小豹请求删除以下内容（删除后无法一键撤销，请确认）：\n\n${lines}\n\n若暂不删除，可点“取消”关闭弹窗，对话卡片里也会保留确认/取消按钮。`,
      confirmLabel: '确认删除',
      onConfirm: () => onConfirm(),
    });
  }, []);

  const handleRequestAgentDeleteConfirm = useCallback(
    (
      action: AgentActionItemDTO,
      onConfirm: () => Promise<void>,
      _onCancel: () => Promise<void>,
    ) => {
      if (agentDeleteQueueRef.current.some((item) => item.action.id === action.id)) return;
      agentDeleteQueueRef.current.push({ action, onConfirm });
      if (!dialogActiveRef.current && dialogStateRef.current === null) {
        openNextAgentDeleteDialog();
      }
    },
    [openNextAgentDeleteDialog],
  );

  const openOrRestoreExtractTask = useCallback(
    (taskKey: string, req: SettingsExtractRequest) => {
      setExtractTasks((prev) => {
        const existing = prev.find((t) => t.id === taskKey);
        if (existing) {
          // 已有同类后台任务时直接展开，同时收起其他已展开弹窗
          return prev.map((t) => ({
            ...t,
            minimized: t.id !== taskKey,
            readyPromptPending: t.id === taskKey ? false : t.readyPromptPending,
          }));
        }
        return [
          ...prev.map((t) => ({ ...t, minimized: true })),
          {
            id: taskKey,
            request: req,
            minimized: false,
            readyPromptPending: false,
            status: {
              phase: 'loading',
              totalCount: 0,
              characterCount: 0,
              worldCount: 0,
              errorMsg: '',
            },
          },
        ];
      });
    },
    [],
  );

  const handleExtractSettingsFromReply = useCallback(
    (replyText: string, modelConfigId?: string | null) => {
      if (!replyText.trim()) return;
      const taskKey = `chat_reply:${Date.now()}`;
      openOrRestoreExtractTask(taskKey, {
        source: 'chat_reply',
        scope: 'both',
        sourceText: replyText,
        modelConfigId: modelConfigId ?? null,
      });
    },
    [openOrRestoreExtractTask],
  );

  const handleExtractSettingsFromOutline = useCallback(
    async (scope: 'characters' | 'world_settings') => {
      // 先把正在编辑的大纲/简介落库，确保服务端读到最新大纲内容
      const curTarget = targetRef.current;
      if (
        curTarget.kind === 'work_outline' ||
        curTarget.kind === 'volume_outline' ||
        curTarget.kind === 'chapter_outline'
      ) {
        await flushActiveDocument();
      }
      openOrRestoreExtractTask(`outline:${scope}`, {
        source: 'outline',
        scope,
      });
    },
    [flushActiveDocument, openOrRestoreExtractTask],
  );

  const handleMinimizeExtractTask = useCallback((taskId: string) => {
    setExtractTasks((prev) =>
      prev.map((t) =>
        t.id === taskId ? { ...t, minimized: true, readyPromptPending: false } : t,
      ),
    );
  }, []);

  const handleExpandExtractTask = useCallback((taskId: string) => {
    setExtractTasks((prev) =>
      prev.map((t) => ({
        ...t,
        minimized: t.id !== taskId,
        readyPromptPending: t.id === taskId ? false : t.readyPromptPending,
      })),
    );
  }, []);

  const handleDismissExtractReadyPrompt = useCallback((taskId: string) => {
    setExtractTasks((prev) =>
      prev.map((t) => (t.id === taskId ? { ...t, readyPromptPending: false } : t)),
    );
  }, []);

  const handleCloseExtractTask = useCallback((taskId: string) => {
    setExtractTasks((prev) => prev.filter((t) => t.id !== taskId));
  }, []);

  const handleExtractTaskStatusChange = useCallback(
    (taskId: string, nextStatus: SettingsExtractTaskStatus) => {
      let notify: { type: 'success' | 'error'; message: string } | null = null;
      setExtractTasks((prev) => {
        notify = null;
        let changed = false;
        const next = prev.map((t) => {
          if (t.id !== taskId) return t;
          if (
            t.status.phase === nextStatus.phase &&
            t.status.totalCount === nextStatus.totalCount &&
            t.status.characterCount === nextStatus.characterCount &&
            t.status.worldCount === nextStatus.worldCount &&
            t.status.errorMsg === nextStatus.errorMsg
          ) {
            return t;
          }
          changed = true;
          let nextReadyPromptPending =
            nextStatus.phase === 'loading' ? false : t.readyPromptPending;
          if (t.minimized && t.status.phase === 'loading') {
            const label = getExtractTaskShortLabel(t.request);
            if (nextStatus.phase === 'ready') {
              if (nextStatus.totalCount > 0) {
                nextReadyPromptPending = true;
              } else {
                notify = {
                  type: 'success',
                  message: `${label}后台梳理完成，暂未识别出新条目`,
                };
              }
            } else if (nextStatus.phase === 'error') {
              notify = {
                type: 'error',
                message: `${label}后台提取失败：${nextStatus.errorMsg || '请点击右上角卡片重试'}`,
              };
            }
          }
          return { ...t, status: nextStatus, readyPromptPending: nextReadyPromptPending };
        });
        return changed ? next : prev;
      });
      if (notify) {
        const msg = notify as { type: 'success' | 'error'; message: string };
        showToast(msg.type, msg.message);
      }
    },
    [showToast],
  );

  // 当前待在屏幕正中央提示用户确认入库的后台提取任务（避让已展开的设定弹窗与系统确认框）
  const activeExtractReadyPromptTask =
    !dialog && !extractTasks.some((t) => !t.minimized)
      ? extractTasks.find(
          (t) =>
            t.minimized &&
            t.readyPromptPending &&
            t.status.phase === 'ready' &&
            t.status.totalCount > 0,
        ) ?? null
      : null;

  useEffect(() => {
    if (!activeExtractReadyPromptTask) return;
    const taskId = activeExtractReadyPromptTask.id;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        handleDismissExtractReadyPrompt(taskId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeExtractReadyPromptTask, handleDismissExtractReadyPrompt]);

  const handleSettingsApplied = useCallback(
    async (res: BatchApplySettingsResponseDTO) => {
      const cur = targetRef.current;
      const editingSettingDoc = cur.kind === 'character' || cur.kind === 'world_setting';
      let canReloadCurrentEditor = true;
      if (editingSettingDoc) {
        const flushOutcome = await flushActiveDocument();
        if (
          flushOutcome === 'conflict' ||
          flushOutcome === 'error' ||
          saveStateRef.current === 'dirty' ||
          saveStateRef.current === 'conflict' ||
          saveStateRef.current === 'error'
        ) {
          canReloadCurrentEditor = false;
        }
      }
      await loadWork({ preserveWorkDetailForm: true });
      if (editingSettingDoc && canReloadCurrentEditor) {
        setReloadNonce((n) => n + 1);
      }
      const parts: string[] = [];
      if (res.createdCharacters > 0) parts.push(`新增 ${res.createdCharacters} 张人物卡`);
      if (res.updatedCharacters > 0) parts.push(`更新 ${res.updatedCharacters} 张人物卡`);
      if (res.createdWorldSettings > 0) parts.push(`新增 ${res.createdWorldSettings} 条世界观`);
      if (res.updatedWorldSettings > 0) parts.push(`更新 ${res.updatedWorldSettings} 条世界观`);
      if (res.createdCharacters > 0 || res.updatedCharacters > 0 || res.createdWorldSettings > 0 || res.updatedWorldSettings > 0) {
        setCollapsedInfoSections((prev) => ({
          ...prev,
          characters: res.createdCharacters > 0 || res.updatedCharacters > 0 ? false : prev.characters,
          worldSettings: res.createdWorldSettings > 0 || res.updatedWorldSettings > 0 ? false : prev.worldSettings,
        }));
      }
      const suffix =
        editingSettingDoc && !canReloadCurrentEditor
          ? '（当前卡片尚有未保存手稿，已保留编辑内容未强制覆盖）'
          : '';
      showToast(
        'success',
        (parts.length > 0 ? `已存入：${parts.join('、')}` : '设定已存入左侧书库') + suffix,
      );
    },
    [flushActiveDocument, loadWork, showToast],
  );

  const handleToggleVolume = useCallback((volumeId: string) => {
    setCollapsedVolumes((prev) => ({ ...prev, [volumeId]: !(prev[volumeId] ?? false) }));
  }, []);

  const handleAddChapterInVolume = useCallback((volumeId: string) => {
    void handleAddChapterRef.current({ volumeId, openInTab: 'content' });
  }, []);

  const handleRequestDeleteChapter = useCallback(
    (ch: ChapterSummaryDTO) => {
      const currentWork = workRef.current;
      if (!currentWork) return;
      const currentWorkId = currentWork.id;
      const hasOutline = Boolean(ch.outlineText.trim());
      const description =
        ch.wordCount > 0 && hasOutline
          ? `本章含正文 ${formatWordCount(ch.wordCount)} 与章纲内容，删除后正文和章纲将一并移除且无法恢复。`
          : ch.wordCount > 0
            ? `本章共 ${formatWordCount(ch.wordCount)}，删除后正文和章纲将一并移除且无法恢复。`
            : hasOutline
              ? '本章包含章纲内容，删除后将连同章节一起移除且无法恢复。'
              : '删除后该空章节及章纲将无法恢复。';

      setDialog({
        mode: 'confirm',
        danger: true,
        title: `删除章节「${ch.title}」？`,
        description,
        confirmLabel: '确认删除',
        onConfirm: async () => {
          const previousVolumeChapterIds = (workRef.current?.chapters ?? [])
            .filter((item) => item.volumeId === ch.volumeId)
            .sort((a, b) => a.sortOrder - b.sortOrder)
            .map((item) => item.id);
          await apiFetch(`/api/works/${currentWorkId}/chapters/${ch.id}`, { method: 'DELETE' });
          clearDeletedDocsPendingState([`ch-content-${ch.id}`, `ch-outline-${ch.id}`]);
          abortAndClearEditorAiChapter(ch.id);
          catalogChapterVersionRef.current.delete(ch.id);
          editorBaseVersionRef.current.delete(ch.id);
          setAdjacentMap((prev) => {
            if (!(ch.id in prev)) return prev;
            const next = { ...prev };
            delete next[ch.id];
            return next;
          });
          if (activeChapterRef.current?.id === ch.id) {
            setActiveChapter(null);
          }

          const refreshed = (await loadWork({ preserveWorkDetailForm: true })) ?? workRef.current;
          if (!refreshed) return;
          const postAction = resolvePostDeleteChapterAction({
            currentTarget: targetRef.current,
            deletedChapterId: ch.id,
            deletedVolumeId: ch.volumeId,
            previousVolumeChapterIds,
            remainingVolumes: refreshed.volumes,
            remainingChapters: refreshed.chapters,
          });
          if (postAction.type === 'open_chapter') {
            await openChapter(postAction.chapterId, postAction.mode, { skipFlush: true });
          } else if (postAction.type === 'switch_target') {
            navSeqRef.current += 1;
            navAbortRef.current?.abort();
            setSaveState('saved');
            setSaveError('');
            if (postAction.target.kind === 'volume_outline') {
              setSelectedVolumeId(postAction.target.id);
            }
            setTarget(postAction.target);
          }
          showToast('success', `已删除章节「${ch.title}」`);
        },
      });
    },
    [loadWork, openChapter, showToast, abortAndClearEditorAiChapter, clearDeletedDocsPendingState],
  );

  const handleRequestDeleteVolume = useCallback(
    (vol: VolumeDTO) => {
      const currentWork = workRef.current;
      if (!currentWork) return;
      const currentWorkId = currentWork.id;
      const volChapters = currentWork.chapters.filter((c) => c.volumeId === vol.id);
      const chapterCount = volChapters.length;
      const hasOutline = Boolean(vol.outlineText.trim());
      const description =
        chapterCount > 0
          ? `该卷包含 ${chapterCount} 个章节（共 ${formatWordCount(vol.wordCount)}），删除后分卷大纲及卷内所有章节和章纲将一并移除，且无法恢复。`
          : hasOutline
            ? '该卷包含卷纲内容（当前无章节），删除后将无法恢复。'
            : '该卷当前为空卷，删除后将无法恢复。';

      setDialog({
        mode: 'confirm',
        danger: true,
        title: `删除分卷「${vol.title}」？`,
        description,
        confirmLabel: '确认删除',
        onConfirm: async () => {
          const latestWork = workRef.current;
          const previousVolumeIds = (latestWork?.volumes ?? []).map((v) => v.id);
          const deletedChapterIds = new Set(
            (latestWork?.chapters ?? [])
              .filter((c) => c.volumeId === vol.id)
              .map((c) => c.id),
          );
          await apiFetch(`/api/works/${currentWorkId}/volumes/${vol.id}`, { method: 'DELETE' });
          clearDeletedDocsPendingState([
            `vol-outline-${vol.id}`,
            ...Array.from(deletedChapterIds).flatMap((cid) => [
              `ch-content-${cid}`,
              `ch-outline-${cid}`,
            ]),
          ]);
          for (const cid of deletedChapterIds) {
            abortAndClearEditorAiChapter(cid);
            catalogChapterVersionRef.current.delete(cid);
            editorBaseVersionRef.current.delete(cid);
          }
          if (deletedChapterIds.size > 0) {
            setAdjacentMap((prev) => {
              let changed = false;
              const next = { ...prev };
              for (const cid of deletedChapterIds) {
                if (cid in next) {
                  delete next[cid];
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
          }
          setCollapsedVolumes((prev) => {
            if (!(vol.id in prev)) return prev;
            const next = { ...prev };
            delete next[vol.id];
            return next;
          });
          if (activeChapterRef.current?.volumeId === vol.id) {
            setActiveChapter(null);
          }
          if (selectedVolumeIdRef.current === vol.id) {
            setSelectedVolumeId(null);
          }

          const refreshed = (await loadWork({ preserveWorkDetailForm: true })) ?? workRef.current;
          if (!refreshed) return;
          const postAction = resolvePostDeleteVolumeAction({
            currentTarget: targetRef.current,
            deletedVolumeId: vol.id,
            deletedChapterIds,
            previousVolumeIds,
            remainingVolumes: refreshed.volumes,
            remainingChapters: refreshed.chapters,
          });
          if (postAction.type === 'open_chapter') {
            await openChapter(postAction.chapterId, postAction.mode, { skipFlush: true });
          } else if (postAction.type === 'switch_target') {
            navSeqRef.current += 1;
            navAbortRef.current?.abort();
            setSaveState('saved');
            setSaveError('');
            if (postAction.target.kind === 'volume_outline') {
              setSelectedVolumeId(postAction.target.id);
            }
            setTarget(postAction.target);
          }
          showToast('success', `已删除分卷「${vol.title}」`);
        },
      });
    },
    [loadWork, openChapter, showToast, abortAndClearEditorAiChapter],
  );

  /**
   * 从 ErrorBoundary 边界外读取最新正文副本供应急导出：
   * 仅比对同账号、同 docKey 的实时内存快照、外部内存快照与磁盘草稿：
   * 优先比较编辑实例代次（instanceEpoch）与采样时间戳（updatedAtMs），
   * 同实例代次内再比较 editSeq，杜绝重载归零后旧磁盘高 editSeq 覆盖新实例内存正文。
   */
  const getEditorFallbackDraft = useCallback((): FallbackDraftSnapshot | null => {
    const dk = activeDocKeyRef.current;
    const uid = user?.id || 'anon';
    const candidates: Array<{
      instanceEpoch: number;
      updatedAtMs: number;
      editSeq: number;
      updatedAt: string;
      title: string;
      text: string;
    }> = [];

    const parseTimeMs = (iso: string): number => {
      const t = Date.parse(iso);
      return Number.isFinite(t) ? t : 0;
    };

    const liveFromEditor = editorRef.current?.getLiveSnapshot();
    if (
      liveFromEditor &&
      liveFromEditor.userId === uid &&
      liveFromEditor.docKey === dk &&
      liveFromEditor.text.trim()
    ) {
      candidates.push({
        ...liveFromEditor,
        updatedAtMs: parseTimeMs(liveFromEditor.updatedAt),
      });
    }

    const cachedMem = liveEditorSnapshotRef.current;
    if (cachedMem && cachedMem.userId === uid && cachedMem.docKey === dk && cachedMem.text.trim()) {
      candidates.push({
        ...cachedMem,
        updatedAtMs: parseTimeMs(cachedMem.updatedAt),
      });
    }

    try {
      const raw = localStorage.getItem(`luobi_draft_${uid}_${dk}`);
      if (raw) {
        const parsed = JSON.parse(raw) as {
          userId?: unknown;
          docKey?: unknown;
          instanceEpoch?: unknown;
          contentText?: unknown;
          updatedAt?: unknown;
          editSeq?: unknown;
        };
        const ownerMatches =
          (parsed.userId === undefined || parsed.userId === uid) &&
          (parsed.docKey === undefined || parsed.docKey === dk);
        if (ownerMatches && typeof parsed.contentText === 'string' && parsed.contentText.trim()) {
          const updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '';
          candidates.push({
            instanceEpoch: typeof parsed.instanceEpoch === 'number' ? parsed.instanceEpoch : 0,
            updatedAtMs: parseTimeMs(updatedAt),
            editSeq: typeof parsed.editSeq === 'number' ? parsed.editSeq : 0,
            updatedAt,
            title: cachedMem?.title || activeChapterRef.current?.title || '正文草稿',
            text: parsed.contentText,
          });
        }
      }
    } catch {
      // 忽略读取异常，回退内存快照
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      // 若双方均有有效实例代次且代次不同，较新实例代次严格优先
      if (a.instanceEpoch > 0 && b.instanceEpoch > 0 && a.instanceEpoch !== b.instanceEpoch) {
        return b.instanceEpoch - a.instanceEpoch;
      }
      // 同一实例代次内，按 editSeq 从大到小；跨代次或旧版无代次草稿优先比较采样时间戳
      if (a.instanceEpoch === b.instanceEpoch && a.editSeq !== b.editSeq) {
        return b.editSeq - a.editSeq;
      }
      if (a.updatedAtMs !== b.updatedAtMs) {
        return b.updatedAtMs - a.updatedAtMs;
      }
      return b.editSeq - a.editSeq;
    });
    const newest = candidates[0]!;
    return {
      title: newest.title,
      text: newest.text,
      updatedAt: newest.updatedAt || undefined,
    };
  }, [user?.id]);

  if (loading || !work) {
    return (
      <div className="h-screen flex items-center justify-center text-sm bg-app text-ink-muted">
        正在打开「落笔成章」写作台...
      </div>
    );
  }

  const navActive = 'bg-brand-soft text-brand font-semibold';
  const navIdle = 'text-ink-secondary hover:bg-subtle/80 hover:text-ink';
  const inputSurface =
    'bg-surface border-line-strong text-ink placeholder:text-ink-muted focus:bg-paper focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15 transition';

  return (
    <div className="h-screen flex flex-col overflow-hidden bg-app text-ink transition-colors duration-200">
      {/* 顶部全局状态栏（精简 44px，弱化边框干扰） */}
      <header className="h-11 shrink-0 bg-surface border-b border-line px-2.5 sm:px-4 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0">
          <button
            type="button"
            onClick={() => void handleBackClick()}
            className="text-xs text-ink-muted hover:text-brand flex items-center gap-1 cursor-pointer shrink-0 transition"
          >
            <ArrowLeft className="w-4 h-4" />
            <span className="hidden sm:inline">返回</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setLeftOpen((v) => {
                const next = !v;
                if (next && isCompact) setRightOpen(false);
                return next;
              });
            }}
            className="p-1.5 rounded-lg text-ink-muted hover:text-brand hover:bg-subtle/70 cursor-pointer shrink-0 transition"
            title={leftOpen ? '收起左侧目录' : '展开左侧目录'}
          >
            {leftOpen ? <PanelLeftClose className="w-4 h-4" /> : <PanelLeftOpen className="w-4 h-4" />}
          </button>

          <h1 className="text-[13.5px] font-semibold tracking-tight truncate max-w-[120px] sm:max-w-[220px]" title={work.title}>
            {work.title}
          </h1>

          <div className="hidden lg:inline-flex items-center gap-1 shrink-0">
            <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-brand-soft text-brand font-medium">
              {work.workType === 'short' ? '短篇' : '长篇'}
            </span>
            <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-subtle text-ink-secondary">
              {work.pov === 'first_person' ? '第一人称' : '第三人称'}
            </span>
            <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-subtle text-ink-secondary">
              {work.audience === 'male' ? '男频' : work.audience === 'female' ? '女频' : '全频'}
            </span>
          </div>

          {/* 精简等宽字数统计（独立外部订阅，敲字不触发整页重渲染） */}
          <HeaderWordStats
            store={wordStatsStoreRef.current}
            showChapterStats={target.kind === 'chapter_content'}
            totalWords={work.totalWords}
          />
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          {hasUpdate && !updateBannerVisible && (
            <button
              type="button"
              disabled={appUpdating}
              onClick={reopenBanner}
              className="relative px-1.5 sm:px-2.5 py-1 text-xs rounded-lg border border-brand-border bg-brand-soft/80 text-brand hover:bg-brand-solid hover:text-on-brand flex items-center gap-1.5 transition cursor-pointer disabled:opacity-60"
              title={`有新版本 ${latestVersionInfo?.displayVersion || ''} 可用，点击查看更新`}
              aria-label="查看新版本更新"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${appUpdating ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">有新版</span>
              <span
                aria-hidden="true"
                className="sm:hidden absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-brand ring-2 ring-surface"
              />
            </button>
          )}

          <button
            type="button"
            onClick={() => setMemoryDrawerOpen(true)}
            className="px-2 sm:px-2.5 py-1 text-xs rounded-lg border border-line bg-paper hover:border-brand-border text-ink-secondary hover:text-ink flex items-center gap-1.5 transition cursor-pointer"
            title="查看长篇记忆与伏笔本"
          >
            <Brain className="w-3.5 h-3.5 text-ai-accent" />
            <span className="hidden sm:inline">长篇记忆</span>
          </button>

          <button
            type="button"
            onClick={() =>
              void openExportModalSafely(activeChapterId ? 'single' : 'all', activeChapterId)
            }
            className="px-2 sm:px-2.5 py-1 text-xs rounded-lg border border-line bg-paper hover:border-brand-border text-ink-secondary hover:text-ink flex items-center gap-1.5 transition cursor-pointer"
            title="导出单章、自选多章或整本书（Word / TXT）"
          >
            <Download className="w-3.5 h-3.5 text-ink-secondary" />
            <span className="hidden sm:inline">导出</span>
          </button>

          <button
            type="button"
            onClick={() => void handleSubmitWork()}
            className="px-2.5 sm:px-3 py-1 text-xs font-medium rounded-lg border border-brand-border bg-brand-soft text-brand hover:bg-brand-solid hover:text-on-brand flex items-center gap-1 transition cursor-pointer"
          >
            <Send className="w-3 h-3" />
            <span>交稿</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setRightOpen((v) => {
                const next = !v;
                if (next && isCompact) setLeftOpen(false);
                return next;
              });
            }}
            className={`relative rounded-lg cursor-pointer transition inline-flex items-center gap-1.5 ${
              !rightOpen && xiaobaoBgStatus.running
                ? 'px-2 py-1 text-[11px] font-medium border border-brand-border bg-brand-soft text-brand hover:bg-brand-solid hover:text-on-brand'
                : !rightOpen && xiaobaoBgStatus.pendingDeleteCount > 0
                  ? 'px-2 py-1 text-[11px] font-medium border border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300 hover:bg-amber-500/20'
                  : 'p-1.5 text-ink-muted hover:text-brand hover:bg-subtle/70'
            }`}
            title={
              rightOpen
                ? '收起右侧小豹'
                : xiaobaoBgStatus.running
                  ? '小豹正在后台创作，点击展开查看实时进度'
                  : xiaobaoBgStatus.pendingDeleteCount > 0
                    ? `小豹有 ${xiaobaoBgStatus.pendingDeleteCount} 项删除待确认，点击展开处理`
                    : '展开右侧小豹'
            }
          >
            {rightOpen ? (
              <PanelRightClose className="w-4 h-4" />
            ) : xiaobaoBgStatus.running ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                <span>创作中</span>
              </>
            ) : xiaobaoBgStatus.pendingDeleteCount > 0 ? (
              <>
                <PanelRightOpen className="w-3.5 h-3.5 shrink-0" />
                <span>待确认 {xiaobaoBgStatus.pendingDeleteCount}</span>
              </>
            ) : (
              <PanelRightOpen className="w-4 h-4" />
            )}
          </button>
        </div>
      </header>

      {/* 必须更新时在顶栏下方占流展示单行条，常规自愿更新时顶部居中轻量悬浮 */}
      <UpdateNoticeBar scene="workspace" />

      {/* 轻量浮动提示条（悬浮于底部居中，不挤推稿纸造成页面跳动） */}
      {toast && (
        <div
          className={`fixed bottom-5 left-1/2 -translate-x-1/2 z-[60] max-w-[92vw] px-4 py-2 rounded-xl border shadow-popover text-xs flex items-center gap-3 backdrop-blur-sm ${
            toast.type === 'error'
              ? 'bg-paper border-red-500/40 text-red-600 dark:text-red-300'
              : 'bg-paper border-brand-border text-ink'
          }`}
        >
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              toast.type === 'error' ? 'bg-red-500' : 'bg-brand'
            }`}
          />
          <span>{toast.message}</span>
          <div className="flex items-center gap-2.5 shrink-0">
            {toast.type === 'success' && toast.message.includes('交稿中心') && (
              <button
                type="button"
                onClick={() => void handleGoSubmissionsClick()}
                className="text-brand underline font-medium cursor-pointer"
              >
                去查看
              </button>
            )}
            <button
              type="button"
              onClick={() => setToast(null)}
              className="text-ink-muted hover:text-ink cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* 三栏主工作区 */}
      <div className="flex-1 min-h-0 flex overflow-hidden relative">
        {((isLeftCompact && leftOpen) || (isCompact && rightOpen)) && (
          <div
            className="fixed inset-x-0 top-11 bottom-0 z-30 bg-black/35 backdrop-blur-[1px]"
            onClick={() => {
              if (isLeftCompact) setLeftOpen(false);
              if (isCompact) setRightOpen(false);
            }}
          />
        )}

        {/* 左栏：信息 / 正文 / 灵感 */}
        {leftOpen && (
          <aside
            className={`w-[252px] xl:w-[260px] max-w-[82vw] shrink-0 bg-surface border-r border-line flex flex-col overflow-hidden ${
              isLeftCompact ? 'fixed left-0 top-11 bottom-0 z-40 shadow-2xl' : ''
            }`}
          >
            {/* 柔雾分段胶囊三标签 */}
            <div className="p-2.5 border-b border-line">
              <div className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-subtle">
                {([
                  ['info', '信息'],
                  ['content', '正文'],
                  ['inspiration', '灵感'],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => {
                      setLeftTab(key);
                      if (key === 'content') {
                        if (target.kind !== 'chapter_content') {
                          const savedContent = lastTabTargetRef.current.content;
                          const fallbackChapterId =
                            savedContent?.kind === 'chapter_content' &&
                            work.chapters.some((c) => c.id === savedContent.id)
                              ? savedContent.id
                              : activeChapter && work.chapters.some((c) => c.id === activeChapter.id)
                                ? activeChapter.id
                                : work.chapters[0]?.id;
                          if (fallbackChapterId) {
                            void openChapter(fallbackChapterId, 'content', { keepLeftOpen: true });
                          }
                        }
                        return;
                      }
                      if (key === 'info') {
                        if (!isInfoCenterTarget(target)) {
                          const savedInfo = lastTabTargetRef.current.info;
                          const nextInfoTarget: CenterTarget =
                            savedInfo &&
                            isInfoCenterTarget(savedInfo) &&
                            isCenterTargetValidInWork(savedInfo, work)
                              ? savedInfo
                              : { kind: 'work_detail' };
                          if (nextInfoTarget.kind === 'chapter_outline') {
                            void openChapter(nextInfoTarget.id, 'outline', { keepLeftOpen: true });
                          } else {
                            void switchNonChapterTarget(nextInfoTarget, { keepLeftOpen: true });
                          }
                        }
                        return;
                      }
                      if (key === 'inspiration') {
                        if (target.kind !== 'inspiration' && target.kind !== 'inspiration_empty') {
                          const savedIns = lastTabTargetRef.current.inspiration;
                          const nextInsId =
                            savedIns?.kind === 'inspiration' &&
                            work.inspirations.some((i) => i.id === savedIns.id)
                              ? savedIns.id
                              : work.inspirations[0]?.id;
                          if (nextInsId) {
                            void switchNonChapterTarget(
                              { kind: 'inspiration', id: nextInsId },
                              { keepLeftOpen: true },
                            );
                          } else {
                            void switchNonChapterTarget(
                              { kind: 'inspiration_empty' },
                              { keepLeftOpen: true },
                            );
                          }
                        }
                      }
                    }}
                    className={`py-1 text-xs rounded-lg transition cursor-pointer ${
                      leftTab === key
                        ? 'bg-paper text-brand font-semibold shadow-xs'
                        : 'text-ink-secondary hover:text-ink font-medium'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-2.5 space-y-2 text-xs">
              {/* TAB: 信息 */}
              {leftTab === 'info' && (
                <>
                  <button
                    type="button"
                    onClick={() => void switchNonChapterTarget({ kind: 'work_detail' })}
                    className={`w-full px-2.5 py-2 rounded-lg text-[13px] font-semibold flex items-center gap-2 transition cursor-pointer ${
                      target.kind === 'work_detail'
                        ? navActive
                        : 'text-ink hover:bg-subtle/80'
                    }`}
                  >
                    <FileText className="w-4 h-4 shrink-0" />
                    <span>作品详情</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => void switchNonChapterTarget({ kind: 'work_outline' })}
                    className={`w-full px-2.5 py-2 rounded-lg text-[13px] font-semibold flex items-center gap-2 transition cursor-pointer ${
                      target.kind === 'work_outline'
                        ? navActive
                        : 'text-ink hover:bg-subtle/80'
                    }`}
                  >
                    <ListTree className="w-4 h-4 shrink-0" />
                    <span>本书总纲</span>
                  </button>

                  {/* 卷章纲管理（一级分组：醒目字体层级 + 整组展开/收起） */}
                  <div className="pt-2 border-t border-line space-y-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsedInfoSections((prev) => ({ ...prev, outlines: !prev.outlines }))
                      }
                      aria-expanded={!collapsedInfoSections.outlines}
                      className="w-full px-2.5 py-1.5 rounded-lg hover:bg-subtle/75 flex items-center justify-between gap-2 transition cursor-pointer"
                    >
                      <span className="text-[13px] font-semibold text-ink flex items-center gap-2 min-w-0">
                        <BookOpen className="w-4 h-4 text-ink-secondary shrink-0" />
                        <span className="truncate">卷章纲管理</span>
                        <span className="text-[11px] font-normal text-ink-muted tabular-nums shrink-0">
                          {work.volumes.length}
                        </span>
                      </span>
                      <ChevronRight
                        className={`w-3.5 h-3.5 text-ink-muted shrink-0 transition-transform duration-200 ease-out ${
                          collapsedInfoSections.outlines ? '' : 'rotate-90'
                        }`}
                      />
                    </button>

                    {!collapsedInfoSections.outlines && (
                      <div className="space-y-1.5 pl-1">
                        <div className="grid grid-cols-2 gap-1.5 px-1">
                          <button
                            type="button"
                            onClick={() => requestAddVolume({ openVolumeOutline: true })}
                            className="py-1.5 text-[11.5px] font-medium rounded-lg border border-brand-border/75 bg-paper hover:bg-brand-soft text-brand transition cursor-pointer luobi-press"
                          >
                            + 新增卷纲
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleAddChapter({ openInTab: 'info' })}
                            title={
                              resolvedAddChapterVolume
                                ? `在「${resolvedAddChapterVolume.title}」下新增章纲`
                                : '新增章纲'
                            }
                            className="py-1.5 text-[11.5px] font-medium rounded-lg border border-brand-border/75 bg-paper hover:bg-brand-soft text-brand transition cursor-pointer luobi-press"
                          >
                            + 新增章纲
                          </button>
                        </div>
                        {work.volumes.map((v) => {
                          const vChapters = chaptersByVolume.get(v.id) ?? [];
                          const isCollapsed = collapsedVolumes[v.id] ?? false;
                          const isVolumeActive = target.kind === 'volume_outline' && target.id === v.id;
                          return (
                            <div key={v.id} className="space-y-0.5">
                              <div
                                role="button"
                                tabIndex={0}
                                aria-expanded={!isCollapsed}
                                onClick={() => {
                                  if (isVolumeActive) {
                                    handleToggleVolume(v.id);
                                  } else {
                                    void switchNonChapterTarget({ kind: 'volume_outline', id: v.id });
                                  }
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    if (isVolumeActive) {
                                      handleToggleVolume(v.id);
                                    } else {
                                      void switchNonChapterTarget({ kind: 'volume_outline', id: v.id });
                                    }
                                  }
                                }}
                                className={`w-full px-2 py-1.5 rounded-lg text-left flex items-center justify-between gap-1 group transition cursor-pointer ${
                                  isVolumeActive
                                    ? navActive
                                    : 'text-ink/90 hover:bg-subtle/80 hover:text-ink'
                                }`}
                              >
                                <div className="flex items-center gap-1 min-w-0">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleToggleVolume(v.id);
                                    }}
                                    title={isCollapsed ? `展开「${v.title}」` : `收起「${v.title}」`}
                                    aria-label={isCollapsed ? `展开${v.title}` : `收起${v.title}`}
                                    aria-expanded={!isCollapsed}
                                    className="p-0.5 -ml-0.5 rounded hover:bg-brand/10 text-ink-muted hover:text-brand shrink-0 cursor-pointer transition-colors"
                                  >
                                    <ChevronRight
                                      className={`w-3.5 h-3.5 transition-transform duration-200 ease-out ${
                                        isCollapsed ? '' : 'rotate-90'
                                      }`}
                                    />
                                  </button>
                                  <span className="text-[12.5px] font-medium truncate">{v.title}</span>
                                </div>
                                <div className="flex items-center gap-1 shrink-0">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleAddChapter({ volumeId: v.id, openInTab: 'info' });
                                    }}
                                    title={`在「${v.title}」下新增章纲`}
                                    aria-label={`在${v.title}下新增章纲`}
                                    className="opacity-70 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 text-ink-muted hover:text-brand cursor-pointer p-0.5"
                                  >
                                    <Plus className="w-3 h-3" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleRequestDeleteVolume(v);
                                    }}
                                    title={`删除分卷「${v.title}」`}
                                    aria-label={`删除分卷${v.title}`}
                                    className="opacity-70 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 text-ink-muted hover:text-red-500 cursor-pointer p-0.5"
                                  >
                                    <Trash2 className="w-3 h-3" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void switchNonChapterTarget({ kind: 'volume_outline', id: v.id });
                                    }}
                                    title={`打开「${v.title}」卷纲`}
                                    className="text-[10px] text-ink-muted hover:text-brand shrink-0 tabular-nums cursor-pointer transition-colors"
                                  >
                                    {isCollapsed ? `${vChapters.length}章 · 卷纲` : '卷纲'}
                                  </button>
                                </div>
                              </div>
                              {!isCollapsed && (
                                <div className="pl-4 space-y-0.5">
                                  {vChapters.map((ch) => (
                                    <div
                                      key={ch.id}
                                      role="button"
                                      tabIndex={0}
                                      onClick={() => void openChapter(ch.id, 'outline')}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Enter' || e.key === ' ') {
                                          e.preventDefault();
                                          void openChapter(ch.id, 'outline');
                                        }
                                      }}
                                      className={`w-full px-2.5 py-1.5 rounded-lg text-left text-[12px] flex items-center justify-between gap-1 group transition cursor-pointer ${
                                        target.kind === 'chapter_outline' && target.id === ch.id
                                          ? navActive
                                          : navIdle
                                      }`}
                                    >
                                      <span className="truncate">{ch.title}</span>
                                      <div className="flex items-center gap-1 shrink-0">
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            handleRequestDeleteChapter(ch);
                                          }}
                                          title={`删除章节「${ch.title}」`}
                                          aria-label={`删除章节${ch.title}`}
                                          className="opacity-70 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 text-ink-muted hover:text-red-500 cursor-pointer p-0.5"
                                        >
                                          <Trash2 className="w-3 h-3" />
                                        </button>
                                        <span className="text-[10px] text-ink-muted shrink-0">
                                          {ch.outlineText ? '有纲' : '未写'}
                                        </span>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* 人物卡片（一级分组：醒目字体层级 + 可展开收起 + 子条目缩进区分） */}
                  <div className="pt-2 border-t border-line space-y-1">
                    <div
                      role="button"
                      tabIndex={0}
                      aria-expanded={!collapsedInfoSections.characters}
                      onClick={() =>
                        setCollapsedInfoSections((prev) => ({
                          ...prev,
                          characters: !prev.characters,
                        }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setCollapsedInfoSections((prev) => ({
                            ...prev,
                            characters: !prev.characters,
                          }));
                        }
                      }}
                      className="w-full px-2.5 py-1.5 rounded-lg hover:bg-subtle/75 flex items-center justify-between gap-1 transition cursor-pointer"
                    >
                      <span className="text-[13px] font-semibold text-ink flex items-center gap-2 min-w-0">
                        <UserRound className="w-4 h-4 text-ink-secondary shrink-0" />
                        <span className="truncate">人物卡片</span>
                        <span className="text-[11px] font-normal text-ink-muted tabular-nums shrink-0">
                          {work.characters.length}
                        </span>
                      </span>
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleExtractSettingsFromOutline('characters');
                          }}
                          className="text-ink-muted hover:text-brand hover:bg-brand-soft p-1 rounded cursor-pointer transition"
                          title="从大纲提取人物卡"
                          aria-label="从大纲提取人物卡"
                        >
                          <Sparkles className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setCollapsedInfoSections((prev) => ({ ...prev, characters: false }));
                            requestAddCharacter();
                          }}
                          className="text-brand hover:bg-brand-soft p-1 rounded cursor-pointer"
                          title="新增人物"
                          aria-label="新增人物"
                        >
                          <Plus className="w-3.5 h-3.5" />
                        </button>
                        <ChevronRight
                          className={`w-3.5 h-3.5 text-ink-muted ml-0.5 transition-transform duration-200 ease-out ${
                            collapsedInfoSections.characters ? '' : 'rotate-90'
                          }`}
                        />
                      </div>
                    </div>
                    {!collapsedInfoSections.characters && (
                      <div className="pl-5 space-y-0.5">
                        {work.characters.map((ch) => (
                          <div
                            key={ch.id}
                            onClick={() => void switchNonChapterTarget({ kind: 'character', id: ch.id })}
                            className={`px-2.5 py-1.5 rounded-lg text-[12px] flex items-center justify-between group cursor-pointer transition ${
                              target.kind === 'character' && target.id === ch.id ? navActive : navIdle
                            }`}
                          >
                            <span className="truncate">{ch.name}</span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setDialog({
                                  mode: 'confirm',
                                  danger: true,
                                  title: `删除人物「${ch.name}」？`,
                                  description: '删除后该人物设定卡片将无法恢复。',
                                  confirmLabel: '确认删除',
                                  onConfirm: async () => {
                                    const boundWorkId = workRef.current?.id ?? work.id;
                                    await apiFetch(`/api/works/${boundWorkId}/characters/${ch.id}`, {
                                      method: 'DELETE',
                                    });
                                    clearDeletedDocsPendingState([`char-${ch.id}`]);
                                    const curTarget = targetRef.current;
                                    if (curTarget.kind === 'character' && curTarget.id === ch.id) {
                                      navSeqRef.current += 1;
                                      navAbortRef.current?.abort();
                                      setTarget({ kind: 'work_detail' });
                                    }
                                    await loadWork({ preserveWorkDetailForm: true });
                                  },
                                });
                              }}
                              title="删除人物"
                              className="opacity-70 sm:opacity-0 sm:group-hover:opacity-100 text-ink-muted hover:text-red-500 cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* 世界观设定（一级分组：醒目字体层级 + 可展开收起 + 子条目缩进区分） */}
                  <div className="pt-2 border-t border-line space-y-1">
                    <div
                      role="button"
                      tabIndex={0}
                      aria-expanded={!collapsedInfoSections.worldSettings}
                      onClick={() =>
                        setCollapsedInfoSections((prev) => ({
                          ...prev,
                          worldSettings: !prev.worldSettings,
                        }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setCollapsedInfoSections((prev) => ({
                            ...prev,
                            worldSettings: !prev.worldSettings,
                          }));
                        }
                      }}
                      className="w-full px-2.5 py-1.5 rounded-lg hover:bg-subtle/75 flex items-center justify-between gap-1 transition cursor-pointer"
                    >
                      <span className="text-[13px] font-semibold text-ink flex items-center gap-2 min-w-0">
                        <Globe className="w-4 h-4 text-ink-secondary shrink-0" />
                        <span className="truncate">世界观设定</span>
                        <span className="text-[11px] font-normal text-ink-muted tabular-nums shrink-0">
                          {work.worldSettings.length}
                        </span>
                      </span>
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleExtractSettingsFromOutline('world_settings');
                          }}
                          className="text-ink-muted hover:text-brand hover:bg-brand-soft p-1 rounded cursor-pointer transition"
                          title="从大纲提取世界观"
                          aria-label="从大纲提取世界观"
                        >
                          <Sparkles className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setCollapsedInfoSections((prev) => ({
                              ...prev,
                              worldSettings: false,
                            }));
                            requestAddWorldSetting();
                          }}
                          className="text-brand hover:bg-brand-soft p-1 rounded cursor-pointer"
                          title="新增设定"
                          aria-label="新增设定"
                        >
                          <Plus className="w-3.5 h-3.5" />
                        </button>
                        <ChevronRight
                          className={`w-3.5 h-3.5 text-ink-muted ml-0.5 transition-transform duration-200 ease-out ${
                            collapsedInfoSections.worldSettings ? '' : 'rotate-90'
                          }`}
                        />
                      </div>
                    </div>
                    {!collapsedInfoSections.worldSettings && (
                      <div className="pl-5 space-y-0.5">
                        {work.worldSettings.map((ws) => (
                          <div
                            key={ws.id}
                            onClick={() =>
                              void switchNonChapterTarget({ kind: 'world_setting', id: ws.id })
                            }
                            className={`px-2.5 py-1.5 rounded-lg text-[12px] flex items-center justify-between group cursor-pointer transition ${
                              target.kind === 'world_setting' && target.id === ws.id ? navActive : navIdle
                            }`}
                          >
                            <span className="truncate">{ws.title}</span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setDialog({
                                  mode: 'confirm',
                                  danger: true,
                                  title: `删除设定「${ws.title}」？`,
                                  description: '删除后该世界观设定将无法恢复。',
                                  confirmLabel: '确认删除',
                                  onConfirm: async () => {
                                    const boundWorkId = workRef.current?.id ?? work.id;
                                    await apiFetch(`/api/works/${boundWorkId}/world-settings/${ws.id}`, {
                                      method: 'DELETE',
                                    });
                                    clearDeletedDocsPendingState([`world-${ws.id}`]);
                                    const curTarget = targetRef.current;
                                    if (curTarget.kind === 'world_setting' && curTarget.id === ws.id) {
                                      navSeqRef.current += 1;
                                      navAbortRef.current?.abort();
                                      setTarget({ kind: 'work_detail' });
                                    }
                                    await loadWork({ preserveWorkDetailForm: true });
                                  },
                                });
                              }}
                              title="删除设定"
                              className="opacity-70 sm:opacity-0 sm:group-hover:opacity-100 text-ink-muted hover:text-red-500 cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}

              {/* TAB: 正文目录（单行高密度排布，百章千章一屏多看近一倍） */}
              {leftTab === 'content' && (
                <>
                  <div className="grid grid-cols-2 gap-1.5 pb-1">
                    <button
                      type="button"
                      onClick={() => requestAddVolume({ openVolumeOutline: false })}
                      className="py-1.5 text-[11px] rounded-lg border border-line bg-paper hover:border-brand-border text-ink-secondary hover:text-brand transition cursor-pointer"
                    >
                      + 新增卷
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleAddChapter({ openInTab: 'content' })}
                      title={
                        resolvedAddChapterVolume
                          ? `在「${resolvedAddChapterVolume.title}」下新增章`
                          : '新增章'
                      }
                      className="py-1.5 text-[11px] rounded-lg bg-brand-soft text-brand hover:bg-brand-solid hover:text-on-brand font-medium transition cursor-pointer"
                    >
                      + 新增章
                    </button>
                  </div>

                  <WorkspaceContentCatalog
                    volumes={work.volumes}
                    chaptersByVolume={chaptersByVolume}
                    collapsedVolumes={collapsedVolumes}
                    activeChapterContentId={
                      target.kind === 'chapter_content' ? target.id : null
                    }
                    chapterAiStatusMap={chapterAiStatusMap}
                    onToggleVolume={handleToggleVolume}
                    onOpenChapter={handleSwitchChapterContent}
                    onAddChapterInVolume={handleAddChapterInVolume}
                    onRequestDeleteVolume={handleRequestDeleteVolume}
                    onRequestDeleteChapter={handleRequestDeleteChapter}
                    onExportChapter={(ch) => void openExportModalSafely('single', ch.id)}
                  />
                </>
              )}

              {/* TAB: 灵感 */}
              {leftTab === 'inspiration' && (
                <div className="space-y-2">
                  <button
                    type="button"
                    onClick={requestAddInspiration}
                    className="w-full py-2 text-xs font-medium rounded-lg bg-brand-soft text-brand hover:bg-brand-solid hover:text-on-brand flex items-center justify-center gap-1 transition cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>记录新灵感</span>
                  </button>
                  {work.inspirations.length === 0 ? (
                    <div className="py-8 text-center text-ink-muted">暂无灵感笔记</div>
                  ) : (
                    work.inspirations.map((ins) => (
                      <div
                        key={ins.id}
                        onClick={() =>
                          void switchNonChapterTarget({ kind: 'inspiration', id: ins.id })
                        }
                        className={`px-2.5 py-2 rounded-lg flex items-center justify-between group cursor-pointer transition ${
                          target.kind === 'inspiration' && target.id === ins.id ? navActive : navIdle
                        }`}
                      >
                        <div className="min-w-0 flex items-center gap-1.5">
                          <Lightbulb className="w-3.5 h-3.5 shrink-0 text-amber-500" />
                          <span className="truncate">{ins.title}</span>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setDialog({
                              mode: 'confirm',
                              danger: true,
                              title: `删除灵感「${ins.title}」？`,
                              description: '删除后这条灵感笔记将无法恢复。',
                              confirmLabel: '确认删除',
                              onConfirm: async () => {
                                const boundWorkId = workRef.current?.id ?? work.id;
                                await apiFetch(`/api/works/${boundWorkId}/inspirations/${ins.id}`, {
                                  method: 'DELETE',
                                });
                                clearDeletedDocsPendingState([`insp-${ins.id}`]);
                                const curTarget = targetRef.current;
                                if (curTarget.kind === 'inspiration' && curTarget.id === ins.id) {
                                  navSeqRef.current += 1;
                                  navAbortRef.current?.abort();
                                  const latestIns = workRef.current?.inspirations ?? work.inspirations;
                                  const remaining = latestIns.filter((item) => item.id !== ins.id);
                                  setTarget(
                                    remaining.length > 0
                                      ? { kind: 'inspiration', id: remaining[0]!.id }
                                      : { kind: 'inspiration_empty' },
                                  );
                                }
                                await loadWork({ preserveWorkDetailForm: true });
                              },
                            });
                          }}
                          title="删除灵感"
                          className="opacity-70 sm:opacity-0 sm:group-hover:opacity-100 text-ink-muted hover:text-red-500 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          </aside>
        )}

        {/* 中栏：作品详情表单 或 Tiptap 富文本编辑器 */}
        <section className="flex-1 min-w-0 flex flex-col overflow-hidden">
          {target.kind === 'work_detail' ? (
            <div className="flex-1 overflow-y-auto p-3.5 sm:p-6">
              <form
                onSubmit={saveWorkDetails}
                className="max-w-4xl mx-auto rounded-xl border border-line bg-paper p-5 sm:p-7 space-y-5 shadow-paper"
              >
                {/* 顶行：作品封面小图 + 作品名称与基础定位 */}
                <div className="flex flex-col sm:flex-row gap-5 items-start">
                  <div className="shrink-0">
                    <div
                      onClick={() => {
                        if (work.coverUrl || work.coverGenerating) {
                          setCoverModalOpen(true);
                        }
                      }}
                      className={`w-[108px] aspect-[3/4] rounded-xl border border-line bg-surface overflow-hidden relative group shadow-card flex flex-col items-center justify-between p-2.5 ${
                        work.coverUrl || work.coverGenerating ? 'cursor-pointer' : ''
                      }`}
                      title={
                        work.coverUrl
                          ? '点击查看大图与下载封面'
                          : work.coverGenerating
                            ? '后台绘制中，点击查看进度'
                            : work.outlineText.trim() || work.synopsis.trim() || work.totalWords > 0
                              ? '作品封面'
                              : '填写大纲、简介或剧情后可生成封面'
                      }
                    >
                      {work.coverUrl ? (
                        <>
                          <img
                            src={withCoverVariant(work.coverUrl, 'thumb')}
                            alt={work.title}
                            decoding="async"
                            className="absolute inset-0 w-full h-full object-cover"
                          />
                          {!work.coverGenerating && (
                            <div className="absolute inset-0 bg-black/55 text-white opacity-0 group-hover:opacity-100 transition flex flex-col items-center justify-center gap-1 text-[11px] font-medium">
                              <Eye className="w-4 h-4" />
                              <span>查看封面</span>
                            </div>
                          )}
                        </>
                      ) : (
                        <>
                          <div className="flex-1 flex flex-col items-center justify-center text-center gap-1">
                            <ImageIcon className="w-5 h-5 text-brand/75" />
                            <div className="text-[11px] font-medium text-ink-secondary">作品封面</div>
                          </div>
                          {!work.coverGenerating &&
                            Boolean(
                              work.outlineText.trim() || work.synopsis.trim() || work.totalWords > 0,
                            ) && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleStartBackgroundCover();
                              }}
                              className="w-full py-1 px-2 rounded-lg bg-brand-soft hover:bg-brand-solid text-brand hover:text-on-brand border border-brand-border text-[10.5px] font-medium flex items-center justify-center gap-1 transition cursor-pointer"
                            >
                              <Sparkles className="w-3 h-3 shrink-0" />
                              <span>生成封面</span>
                            </button>
                          )}
                        </>
                      )}

                      {work.coverGenerating && (
                        <div className="absolute inset-0 bg-black/55 text-white flex flex-col items-center justify-center gap-1 text-[10.5px] px-1 text-center">
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>后台绘制中…</span>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex-1 min-w-0 w-full space-y-4">
                    <div>
                      <label className="block text-xs font-medium text-ink-muted mb-1.5">作品名称</label>
                      <input
                        type="text"
                        value={formTitle}
                        onChange={(e) => setFormTitle(e.target.value)}
                        className={`w-full px-3.5 py-2 text-sm border rounded-xl ${inputSurface}`}
                      />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                      <div>
                        <label className="block text-xs font-medium text-ink-muted mb-1.5">篇幅类型</label>
                        <div className="flex gap-1.5">
                          {([
                            ['long', '长篇'],
                            ['short', '短篇'],
                          ] as const).map(([val, label]) => (
                            <button
                              key={val}
                              type="button"
                              onClick={() => setFormWorkType(val)}
                              className={`flex-1 px-3 py-1.5 text-xs rounded-lg border whitespace-nowrap transition cursor-pointer ${
                                formWorkType === val
                                  ? 'bg-brand-soft border-brand-border text-brand font-medium'
                                  : 'border-line text-ink-secondary hover:bg-subtle/60'
                              }`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-ink-muted mb-1.5">故事视角</label>
                        <div className="flex gap-1.5">
                          {([
                            ['first_person', '第一人称'],
                            ['third_person', '第三人称'],
                          ] as const).map(([val, label]) => (
                            <button
                              key={val}
                              type="button"
                              onClick={() => setFormPov(val)}
                              className={`flex-1 px-3 py-1.5 text-xs rounded-lg border whitespace-nowrap transition cursor-pointer ${
                                formPov === val
                                  ? 'bg-brand-soft border-brand-border text-brand font-medium'
                                  : 'border-line text-ink-secondary hover:bg-subtle/60'
                              }`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-ink-muted mb-1.5">目标读者</label>
                        <div className="flex gap-1.5">
                          {([
                            ['male', '男频'],
                            ['female', '女频'],
                            ['all', '全频'],
                          ] as const).map(([val, label]) => (
                            <button
                              key={val}
                              type="button"
                              onClick={() => setFormAudience(val)}
                              className={`flex-1 px-3 py-1.5 text-xs rounded-lg border whitespace-nowrap transition cursor-pointer ${
                                formAudience === val
                                  ? 'bg-brand-soft border-brand-border text-brand font-medium'
                                  : 'border-line text-ink-secondary hover:bg-subtle/60'
                              }`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-ink-muted mb-1.5">连载状态</label>
                        <div className="flex gap-1.5">
                          {([
                            ['writing', '连载中'],
                            ['completed', '已完结'],
                          ] as const).map(([val, label]) => (
                            <button
                              key={val}
                              type="button"
                              onClick={() => setFormStatus(val)}
                              className={`flex-1 px-3 py-1.5 text-xs rounded-lg border whitespace-nowrap transition cursor-pointer ${
                                formStatus === val
                                  ? 'bg-brand-soft border-brand-border text-brand font-medium'
                                  : 'border-line text-ink-secondary hover:bg-subtle/60'
                              }`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label className="text-xs font-medium text-ink-muted">
                      标签（最多 2 个，已选 {formTags.length}/2）
                    </label>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {NOVEL_TAGS.map((tag) => {
                      const active = formTags.includes(tag);
                      const lockedOut = !active && formTags.length >= 2;
                      return (
                        <button
                          key={tag}
                          type="button"
                          disabled={lockedOut}
                          title={lockedOut ? '已选满 2 个，先取消一个再换选' : tag}
                          onClick={() => {
                            if (active) {
                              setFormTags((prev) => prev.filter((t) => t !== tag));
                            } else if (formTags.length < 2) {
                              setFormTags((prev) => [...prev, tag]);
                            }
                          }}
                          className={`px-2.5 py-1 text-xs rounded-lg border transition ${
                            active
                              ? 'bg-brand-soft border-brand-border text-brand font-medium cursor-pointer'
                              : lockedOut
                                ? 'bg-surface border-line text-ink-muted opacity-45 cursor-not-allowed'
                                : 'bg-surface border-line text-ink-secondary hover:border-brand-border hover:text-ink cursor-pointer'
                          }`}
                        >
                          {tag}
                        </button>
                      );
                    })}

                    {/* 已添加的自定义标签 */}
                    {formTags
                      .filter((t) => !NOVEL_TAGS.includes(t))
                      .map((customTag) => (
                        <button
                          key={`custom-${customTag}`}
                          type="button"
                          title="点击移除自定义标签"
                          onClick={() =>
                            setFormTags((prev) => prev.filter((t) => t !== customTag))
                          }
                          className="px-2.5 py-1 text-xs rounded-lg border bg-brand-soft border-brand-border text-brand font-medium inline-flex items-center gap-1 cursor-pointer transition"
                        >
                          <span>{customTag}</span>
                          <X className="w-3 h-3 opacity-80" />
                        </button>
                      ))}

                    {/* 内联自定义标签输入 / 按钮 */}
                    {customTagOpen && formTags.length < 2 ? (
                      <div className="inline-flex items-center gap-1">
                        <input
                          type="text"
                          autoFocus
                          maxLength={12}
                          value={customTagInput}
                          onChange={(e) => setCustomTagInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              const val = customTagInput.trim();
                              if (val && !formTags.includes(val) && formTags.length < 2) {
                                const nextCount = formTags.length + 1;
                                setFormTags((prev) => [...prev, val]);
                                setCustomTagInput('');
                                if (nextCount >= 2) setCustomTagOpen(false);
                              }
                            } else if (e.key === 'Escape') {
                              setCustomTagOpen(false);
                              setCustomTagInput('');
                            }
                          }}
                          placeholder="输入标签，回车添加"
                          className="w-32 px-2.5 py-1 text-xs rounded-lg border border-brand bg-paper text-ink placeholder:text-ink-muted focus:outline-none focus:ring-2 focus:ring-brand/15"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const val = customTagInput.trim();
                            if (!val) return;
                            if (!formTags.includes(val) && formTags.length < 2) {
                              const nextCount = formTags.length + 1;
                              setFormTags((prev) => [...prev, val]);
                              if (nextCount >= 2) setCustomTagOpen(false);
                            }
                            setCustomTagInput('');
                          }}
                          className="px-2.5 py-1 text-xs rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand transition cursor-pointer"
                        >
                          添加
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setCustomTagOpen(false);
                            setCustomTagInput('');
                          }}
                          className="p-1 text-ink-muted hover:text-ink cursor-pointer"
                          title="取消"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={formTags.length >= 2}
                        title={formTags.length >= 2 ? '已选满 2 个，先取消一个再自定义' : '添加自定义标签'}
                        onClick={() => setCustomTagOpen(true)}
                        className={`px-2.5 py-1 text-xs rounded-lg border border-dashed inline-flex items-center gap-1 transition ${
                          formTags.length >= 2
                            ? 'bg-surface border-line text-ink-muted opacity-45 cursor-not-allowed'
                            : 'bg-paper border-line-strong text-brand hover:border-brand hover:bg-brand-soft/60 cursor-pointer'
                        }`}
                      >
                        <Plus className="w-3 h-3" />
                        <span>自定义</span>
                      </button>
                    )}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-ink-muted mb-1.5">
                    作品简介 / 导语
                  </label>
                  <textarea
                    rows={8}
                    value={formSynopsis}
                    onChange={(e) => setFormSynopsis(e.target.value)}
                    placeholder="请输入作品核心卖点、故事简介或导语..."
                    className={`w-full p-3.5 text-sm border rounded-xl leading-relaxed ${inputSurface}`}
                  />
                </div>

                <div className="flex justify-end">
                  <button
                    type="submit"
                    className="px-6 py-2 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand shadow-xs transition cursor-pointer"
                  >
                    保存作品信息
                  </button>
                </div>
              </form>
            </div>
          ) : editorBinding ? (
            <div className="flex-1 min-h-0 flex flex-col">
              {/* 人物扩展字段栏（带防抖与保存反馈） */}
              {target.kind === 'character' && (
                <div className="px-4 sm:px-5 py-3 border-b border-line bg-surface space-y-2 text-xs">
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-[11px] text-ink-muted mb-1">角色定位</label>
                      <input
                        type="text"
                        value={charRoleType}
                        onChange={(e) => {
                          setCharRoleType(e.target.value);
                          scheduleSaveCharMeta(target.id, e.target.value, charAliasesInput, charStateText);
                        }}
                        className={`w-full px-2.5 py-1.5 border rounded-lg ${inputSurface}`}
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-ink-muted mb-1">别名/称谓</label>
                      <input
                        type="text"
                        value={charAliasesInput}
                        onChange={(e) => {
                          setCharAliasesInput(e.target.value);
                          scheduleSaveCharMeta(target.id, charRoleType, e.target.value, charStateText);
                        }}
                        placeholder="例如：女帝、陛下、姬姑娘"
                        className={`w-full px-2.5 py-1.5 border rounded-lg ${inputSurface}`}
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-ink-muted mb-1">当前状态</label>
                      <input
                        type="text"
                        value={charStateText}
                        onChange={(e) => {
                          setCharStateText(e.target.value);
                          scheduleSaveCharMeta(target.id, charRoleType, charAliasesInput, e.target.value);
                        }}
                        placeholder="例如：刚查封内库，手握暗账准备赴慈宁宫"
                        className={`w-full px-2.5 py-1.5 border rounded-lg ${inputSurface}`}
                      />
                    </div>
                  </div>
                  {(() => {
                    const activeChar = work.characters.find((c) => c.id === target.id);
                    const autoDynamicBody = activeChar
                      ? splitCharacterStateText(activeChar.currentStateText).autoBody
                      : '';
                    if (!autoDynamicBody) return null;
                    return (
                      <div className="rounded-lg border border-line bg-paper/70 px-2.5 py-2 space-y-1">
                        <div className="text-[10.5px] font-medium text-ink-muted">
                          近期剧情动态（自动同步）
                        </div>
                        <div className="text-[11px] text-ink-secondary whitespace-pre-wrap leading-relaxed max-h-24 overflow-y-auto">
                          {autoDynamicBody}
                        </div>
                      </div>
                    );
                  })()}
                  {charMetaStatus && (
                    <div
                      className={`text-[10px] ${
                        charMetaStatus.includes('失败') ? 'text-red-500' : 'text-ink-muted'
                      }`}
                    >
                      人物属性：{charMetaStatus}
                    </div>
                  )}
                </div>
              )}

              <ErrorBoundary
                level="section"
                title="正文编辑器临时出现异常"
                resetKey={`${stableDocKey}:${reloadNonce}`}
                getFallbackDraft={getEditorFallbackDraft}
              >
                <NovelEditor
                  ref={editorRef}
                  userId={user?.id || 'anon'}
                  docKey={stableDocKey}
                  saveTarget={editorBinding.saveTarget}
                  reloadNonce={reloadNonce}
                  baseVersion={editorBinding.baseVersion}
                  title={editorBinding.title}
                  onTitleChange={editorBinding.onTitleChange}
                  initialJson={editorBinding.initialJson}
                  initialText={editorBinding.initialText}
                  placeholder={editorBinding.placeholder}
                  showQuickAiBar={editorBinding.showQuickAiBar}
                  showCrossChapterToggle={target.kind === 'chapter_content'}
                  crossChapterEnabled={crossChapter}
                  onToggleCrossChapter={setCrossChapter}
                  prevChapters={prevChapters}
                  nextChapters={nextChapters}
                  onSwitchChapter={handleSwitchChapterContent}
                  onDirty={handleEditorDirty}
                  onSave={handleEditorSave}
                  saveState={saveState}
                  saveError={saveError}
                  onResolveConflictReload={handleResolveConflictReload}
                  onWordStatsChange={handleWordStatsChange}
                  onSelectionChange={handleSelectionChange}
                  onSnapshotChange={handleEditorSnapshotChange}
                  onQuickAiAction={handleQuickAiAction}
                  onInlineXiaobaoPrompt={handleInlineXiaobaoPrompt}
                  activeEditorAiAction={activeEditorAiRun?.action ?? null}
                  editorAiDefaultModelLabel={resolveEditorAiDefaultModelLabel()}
                  onOpenEditorAiSettings={() => setEditorAiSettingsOpen(true)}
                  onDiffConfirmed={handleDiffConfirmed}
                  editorAiPanelSlot={
                    activeEditorAiRun && target.kind === 'chapter_content' ? (
                      <EditorAiPanel
                        key={activeEditorAiRun.chapterId}
                        state={activeEditorAiRun}
                        models={editorAiModels}
                        defaultModelLabel={resolveEditorAiDefaultModelLabel(activeEditorAiRun.action)}
                        applying={editorAiApplying}
                        alreadyInserted={Boolean(activeEditorAiRun.alreadyInserted)}
                        onChangeExtraInstruction={(val) =>
                          updateChapterEditorAiRun(activeEditorAiRun.chapterId, (prev) =>
                            prev ? { ...prev, extraInstruction: val } : null,
                          )
                        }
                        onChangeModelOverride={(modelId) =>
                          updateChapterEditorAiRun(activeEditorAiRun.chapterId, (prev) =>
                            prev ? { ...prev, modelConfigId: modelId } : null,
                          )
                        }
                        onRerun={(overrideId) => {
                          const curRun = editorAiRunsRef.current[activeEditorAiRun.chapterId];
                          if (!curRun) return;
                          void runIndependentEditorAi(curRun.action, {
                            extraInstruction: curRun.extraInstruction,
                            modelConfigId: overrideId !== undefined ? overrideId : curRun.modelConfigId,
                            reuseFrozenSelection: curRun.action === 'replace',
                          });
                        }}
                        onStop={handleStopEditorAi}
                        onClose={handleCloseEditorAi}
                        onOpenSettings={() => setEditorAiSettingsOpen(true)}
                        onAppendToEnd={handleEditorAiAppend}
                        onInsertAtCursor={handleEditorAiInsert}
                        onRetrySaveInserted={handleEditorAiRetrySave}
                        onOpenDocumentDiff={handleEditorAiOpenDocumentDiff}
                        onOpenSelectionDiff={handleEditorAiOpenSelectionDiff}
                      />
                    ) : undefined
                  }
                  revisions={revisions}
                  onLoadRevisions={target.kind === 'chapter_content' ? handleLoadRevisions : undefined}
                  onRestoreRevision={
                    target.kind === 'chapter_content' ? handleRestoreRevision : undefined
                  }
                  darkMode={darkMode}
                  onToggleDarkMode={toggleDarkMode}
                />
              </ErrorBoundary>
            </div>
          ) : target.kind === 'inspiration_empty' ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center">
              <div className="w-12 h-12 rounded-2xl bg-amber-500/12 text-amber-500 flex items-center justify-center">
                <Lightbulb className="w-6 h-6" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-ink">暂无灵感笔记</h3>
                <p className="text-xs text-ink-muted">写作时可在小豹中 @ 引用</p>
              </div>
              <button
                type="button"
                onClick={requestAddInspiration}
                className="mt-1 px-4 py-2 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand inline-flex items-center gap-1.5 shadow-xs transition cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>记录第一条灵感</span>
              </button>
            </div>
          ) : (
            <div className="flex-1 flex items-center justify-center text-xs text-ink-muted">
              <BookOpen className="w-4 h-4 mr-1.5" />
              请在左侧选择章节或设定条目开始创作
            </div>
          )}
        </section>

        {/* 桌面端小豹侧栏自由拖拽调宽手柄 */}
        {!isCompact && rightOpen && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖拽调节右侧小豹宽度"
            title="左右拖拽调节侧边栏宽度，双击恢复默认"
            onPointerDown={handleRightResizeStart}
            onDoubleClick={resetRightWidth}
            className={`w-1.5 shrink-0 cursor-col-resize relative group flex items-center justify-center transition-colors select-none ${
              isResizingRight ? 'bg-brand/25' : 'hover:bg-brand/15'
            }`}
          >
            <div
              className={`w-[2px] h-10 rounded-full transition-colors ${
                isResizingRight ? 'bg-brand' : 'bg-line-strong/75 group-hover:bg-brand'
              }`}
            />
          </div>
        )}

        {/* 右栏：原版双 Tab 布局（小豹创作 | 独立自由对话），CSS hidden 各自保活互不中断 */}
        {xiaobaoMounted && (
          <aside
            ref={rightAsideRef}
            style={!isCompact ? { width: `${rightWidth}px` } : undefined}
            className={`${
              isCompact
                ? 'w-[360px] max-w-[92vw] shrink-0 overflow-hidden fixed right-0 top-11 bottom-0 z-40 shadow-2xl'
                : 'shrink-0 h-full overflow-hidden'
            } border-l border-line bg-surface flex flex-col${rightOpen ? '' : ' hidden'}`}
          >
            {/* 顶部双模式切换栏（保持原版熟悉布局，底层完全独立运行） */}
            <div className="px-3 pt-3 pb-1 shrink-0 bg-surface">
              <div className="grid grid-cols-2 p-0.5 rounded-lg bg-panel-muted border border-line">
                <button
                  type="button"
                  onClick={() => setRightPanelTab('xiaobao')}
                  className={`py-1.5 text-xs rounded-md flex items-center justify-center gap-1.5 transition cursor-pointer ${
                    rightPanelTab === 'xiaobao'
                      ? 'bg-paper text-brand font-medium shadow-xs'
                      : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  <Bot className="w-3.5 h-3.5 shrink-0" />
                  <span>小豹创作</span>
                  {rightPanelTab !== 'xiaobao' && xiaobaoBgStatus.running && (
                    <span
                      title="小豹正在后台持续创作"
                      className="w-1.5 h-1.5 rounded-full bg-brand animate-pulse shrink-0"
                    />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFreeTabMounted(true);
                    setRightPanelTab('free');
                  }}
                  className={`py-1.5 text-xs rounded-md flex items-center justify-center gap-1.5 transition cursor-pointer ${
                    rightPanelTab === 'free'
                      ? 'bg-paper text-brand font-medium shadow-xs'
                      : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  <MessageSquare className="w-3.5 h-3.5 shrink-0" />
                  <span>自由对话</span>
                  {rightPanelTab !== 'free' && freeChatStreaming && (
                    <span
                      title="自由对话正在生成回答"
                      className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse shrink-0"
                    />
                  )}
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 relative">
              <div className={rightPanelTab === 'xiaobao' ? 'h-full' : 'hidden'}>
                <ErrorBoundary
                  level="section"
                  title="小豹助手面板临时出现异常"
                  resetKey={work.id}
                >
                  <XiaobaoPanel
                    key={work.id}
                    ref={xiaobaoRef}
                    work={work}
                    currentChapterId={activeChapter?.id ?? null}
                    currentChapterTitle={activeChapter?.title}
                    draftTargetMode={target.kind === 'chapter_content' ? 'manuscript' : 'outline_or_note'}
                    editorTargetLabel={
                      target.kind === 'chapter_content'
                        ? activeChapter?.title || '章节正文'
                        : target.kind === 'work_outline'
                          ? '本书总纲'
                          : target.kind === 'volume_outline'
                            ? '分卷大纲'
                            : target.kind === 'chapter_outline'
                              ? '章节大纲'
                              : target.kind === 'character'
                                ? '人物设定'
                                : target.kind === 'world_setting'
                                  ? '世界观设定'
                                  : target.kind === 'inspiration'
                                    ? '灵感笔记'
                                    : undefined
                    }
                    hasEditorSelection={hasEditorSelection}
                    isVisible={rightOpen && rightPanelTab === 'xiaobao'}
                    embeddedInTabbedPanel
                    darkMode={darkMode}
                    onInsertAtCursor={handleInsertAtCursor}
                    onAppendToEnd={handleAppendToEnd}
                    onReplaceSelection={handleReplaceSelection}
                    onSaveAsNewChapter={handleSaveAsNewChapter}
                    onOpenMemoryDrawer={handleOpenMemoryDrawer}
                    onExtractSettingsFromReply={handleExtractSettingsFromReply}
                    onBeforeSend={handleBeforeXiaobaoSend}
                    onWorkMutated={handleAgentWorkMutated}
                    onNavigateAgentTarget={handleNavigateAgentTarget}
                    onRequestDeleteConfirm={handleRequestAgentDeleteConfirm}
                    onRunningStateChange={handleXiaobaoRunningStateChange}
                  />
                </ErrorBoundary>
              </div>

              {freeTabMounted && (
                <div className={rightPanelTab === 'free' ? 'h-full' : 'hidden'}>
                  <ErrorBoundary
                    level="section"
                    title="自由对话面板临时出现异常"
                    resetKey={work.id}
                  >
                    <FreeChatView
                      variant="drawer"
                      embeddedInPanel
                      contextWork={work}
                      onStreamingChange={setFreeChatStreaming}
                      onInspirationSaved={() => {
                        void loadWork({ preserveWorkDetailForm: true }).catch(() => {
                          showToast('error', '灵感已存入本书，但刷新左侧灵感列表失败，请稍后手动刷新查看');
                        });
                      }}
                    />
                  </ErrorBoundary>
                </div>
              )}
            </div>
          </aside>
        )}
      </div>

      {exportModal.open && work && (
        <ExportModal
          workId={work.id}
          workTitle={work.title}
          volumes={work.volumes}
          chapters={work.chapters}
          currentChapterId={activeChapterId}
          initialScope={exportModal.initialScope}
          initialSingleChapterId={exportModal.initialSingleChapterId}
          onBeforeExport={(scope) => prepareSafeExport({ checkWorkMetadata: scope === 'all' })}
          onClose={() => setExportModal({ open: false })}
          onSuccess={(msg) => showToast('success', msg)}
        />
      )}

      {memoryDrawerOpen && (
        <ErrorBoundary
          level="section"
          title="长篇记忆抽屉加载异常"
          onDismiss={() => setMemoryDrawerOpen(false)}
        >
          <Suspense fallback={null}>
            <MemoryDrawer
              workId={work.id}
              chapters={work.chapters}
              darkMode={darkMode}
              refreshToken={memoryRefreshToken}
              onClose={() => {
                setMemoryDrawerOpen(false);
                void loadWork({ preserveWorkDetailForm: true });
              }}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {coverModalOpen && (
        <ErrorBoundary
          level="section"
          title="封面预览弹窗加载异常"
          onDismiss={() => setCoverModalOpen(false)}
        >
          <Suspense fallback={null}>
            <CoverModal
              workId={work.id}
              workTitle={work.title}
              coverUrl={work.coverUrl}
              coverGenerating={work.coverGenerating}
              coverError={work.coverError}
              coverNotice={work.coverNotice}
              coverGenEnabled={coverGenEnabled}
              onClose={() => setCoverModalOpen(false)}
              onGenerationStarted={() => {
                setWork((prev) =>
                  prev ? { ...prev, coverGenerating: true, coverError: null } : prev,
                );
              }}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {extractTasks.map((task) => (
        <ErrorBoundary
          key={task.id}
          level="section"
          title="设定提取弹窗加载异常"
          onDismiss={() => handleCloseExtractTask(task.id)}
        >
          <Suspense fallback={null}>
            <SettingsExtractModal
              workId={work.id}
              request={task.request}
              minimized={task.minimized}
              onMinimize={() => handleMinimizeExtractTask(task.id)}
              onStatusChange={(st) => handleExtractTaskStatusChange(task.id, st)}
              onClose={() => handleCloseExtractTask(task.id)}
              onApplied={handleSettingsApplied}
            />
          </Suspense>
        </ErrorBoundary>
      ))}

      {/* 后台提取完成时的屏幕正中央待确认提示弹窗（避免右上角悬浮卡过小漏看） */}
      {activeExtractReadyPromptTask && (
        <ModalPortal>
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="extract-ready-prompt-title"
            className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] flex items-center justify-center p-4"
            onClick={() => handleDismissExtractReadyPrompt(activeExtractReadyPromptTask.id)}
          >
            <div
              className="luobi-modal-enter w-full max-w-md rounded-2xl border border-brand-border/80 bg-paper text-ink shadow-2xl overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="p-5 sm:p-6">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-3 min-w-0">
                    <span className="w-10 h-10 rounded-xl bg-brand-soft text-brand flex items-center justify-center shrink-0">
                      <Sparkles className="w-5 h-5" />
                    </span>
                    <div className="min-w-0">
                      <h3
                        id="extract-ready-prompt-title"
                        className="text-base font-semibold text-ink leading-snug"
                      >
                        {getExtractTaskShortLabel(activeExtractReadyPromptTask.request)}
                        已整理完成，请确认导入
                      </h3>
                      <p className="mt-1.5 text-xs text-ink-secondary leading-relaxed">
                        已提取出{' '}
                        <strong className="text-brand font-semibold tabular-nums">
                          {formatExtractReadySummary(activeExtractReadyPromptTask.status)}
                        </strong>
                        ，核对并确认后才会存入左侧书库。
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      handleDismissExtractReadyPrompt(activeExtractReadyPromptTask.id)
                    }
                    aria-label="稍后处理"
                    className="p-1 rounded-lg text-ink-muted hover:text-ink hover:bg-subtle transition cursor-pointer shrink-0"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              <div className="px-5 sm:px-6 py-3.5 border-t border-line bg-surface/60 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={() =>
                    handleDismissExtractReadyPrompt(activeExtractReadyPromptTask.id)
                  }
                  className="px-3.5 py-1.5 rounded-lg border border-line-strong text-xs text-ink-secondary hover:bg-subtle transition cursor-pointer"
                >
                  稍后处理
                </button>
                <button
                  type="button"
                  onClick={() => handleExpandExtractTask(activeExtractReadyPromptTask.id)}
                  className="px-4 py-1.5 rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand text-xs font-medium flex items-center gap-1.5 shadow-xs transition cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>立即查看并确认导入</span>
                </button>
              </div>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* 后台缩小运行的提取任务悬浮提示卡（停靠右上角，绝不遮挡小豹输入框与发送按钮） */}
      {extractTasks.some((t) => t.minimized) && (
        <div className="fixed top-14 right-5 z-[45] flex flex-col items-end gap-2 max-w-[calc(100vw-2.5rem)]">
          {extractTasks
            .filter((t) => t.minimized)
            .map((task) => {
              const label = getExtractTaskShortLabel(task.request);
              const { phase, totalCount } = task.status;
              const isReadyToConfirm = phase === 'ready' && totalCount > 0;
              return (
                <div
                  key={task.id}
                  className={`luobi-popover-enter rounded-xl bg-paper shadow-popover px-3 py-2 flex items-center gap-2.5 text-xs border transition ${
                    isReadyToConfirm
                      ? 'border-brand-border ring-2 ring-brand/15'
                      : phase === 'error'
                        ? 'border-red-500/40'
                        : 'border-line-strong'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => handleExpandExtractTask(task.id)}
                    className="flex items-center gap-2 min-w-0 text-left cursor-pointer group"
                    title={isReadyToConfirm ? '点击查看并确认导入' : '点击展开查看'}
                  >
                    {phase === 'loading' && (
                      <Loader2 className="w-3.5 h-3.5 text-brand animate-spin shrink-0" />
                    )}
                    {phase === 'ready' && (
                      <span className="relative flex items-center justify-center shrink-0">
                        <Sparkles className="w-3.5 h-3.5 text-brand" />
                        {isReadyToConfirm && (
                          <span
                            aria-hidden="true"
                            className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-brand animate-pulse"
                          />
                        )}
                      </span>
                    )}
                    {phase === 'error' && (
                      <AlertCircle className="w-3.5 h-3.5 text-red-500 shrink-0" />
                    )}
                    <span className="truncate font-medium text-ink group-hover:text-brand transition-colors">
                      {phase === 'loading'
                        ? `后台提取${label}中…`
                        : phase === 'ready'
                          ? totalCount > 0
                            ? `${label}已提取（${totalCount} 项）`
                            : `${label}提取完成（无新条目）`
                          : `${label}提取失败 · 点击重试`}
                    </span>
                    {isReadyToConfirm ? (
                      <span className="px-1.5 py-0.5 rounded-md bg-brand-soft text-brand text-[11px] font-medium shrink-0">
                        确认导入
                      </span>
                    ) : (
                      <Maximize2 className="w-3 h-3 text-ink-muted group-hover:text-brand shrink-0 transition-colors" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleCloseExtractTask(task.id)}
                    title="取消并关闭"
                    aria-label={`关闭${label}后台任务`}
                    className="p-0.5 rounded text-ink-muted hover:text-ink hover:bg-subtle cursor-pointer transition"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              );
            })}
        </div>
      )}

      <EditorAiSettingsModal
        open={editorAiSettingsOpen}
        models={editorAiModels.length > 0 ? editorAiModels : undefined}
        onSaved={(nextSettings) => {
          setEditorAiSettings(nextSettings);
        }}
        onClose={() => setEditorAiSettingsOpen(false)}
      />

      <DialogModal
        config={dialog}
        onClose={() => {
          dialogActiveRef.current = false;
          if (agentDeleteQueueRef.current.length > 0) {
            openNextAgentDeleteDialog();
          } else {
            setDialog(null);
          }
        }}
      />
    </div>
  );
}
