import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { EditorContent, useEditor, useEditorState, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { FontFamily, FontSize, TextStyle } from '@tiptap/extension-text-style';
import TextAlign from '@tiptap/extension-text-align';
import Highlight from '@tiptap/extension-highlight';
import Placeholder from '@tiptap/extension-placeholder';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileCheck,
  History,
  IndentIncrease,
  Italic,
  List,
  ListOrdered,
  Moon,
  Redo2,
  Replace,
  RotateCcw,
  Settings2,
  Sparkles,
  Strikethrough,
  Sun,
  Underline as UnderlineIcon,
  Undo2,
  Wand2,
  X,
} from 'lucide-react';
import {
  countNovelWords,
  extractPlainTextFromTiptap,
  formatWordCount,
  type ChapterDTO,
  type ChapterRevisionDTO,
  type QuickAiAction,
} from '@luobi/shared';
import {
  cleanAiOutputForEditor,
  computeTextDiff,
  parseTiptapJsonSafe,
  plainTextToHtmlParagraphs,
  type DiffSegment,
} from '../lib/tiptap-utils';
import { DialogModal, type DialogConfig } from './DialogModal';
import { CustomSelect } from './CustomSelect';

export interface SelectionSnapshot {
  text: string;
  from: number;
  to: number;
}

export type SaveOutcome = 'saved' | 'conflict' | 'error';

export type EditorSaveTarget =
  | { kind: 'work_outline'; workId: string }
  | { kind: 'volume_outline'; workId: string; id: string }
  | { kind: 'chapter_outline'; workId: string; id: string }
  | { kind: 'chapter_content'; workId: string; id: string }
  | { kind: 'character'; workId: string; id: string }
  | { kind: 'world_setting'; workId: string; id: string }
  | { kind: 'inspiration'; workId: string; id: string };

export interface SaveResult {
  outcome: SaveOutcome;
  /** 服务端本次确认落库后的最新版本号（仅当服务端真实确认提交后返回） */
  savedVersion?: number;
}

export interface LocalBackupVerification {
  backedUp: boolean;
  hasUnsavedEdit: boolean;
  userId: string;
  docKey: string;
  editSeq: number;
}

export type DiffSource = 'editor_ai' | 'xiaobao';

export interface NovelEditorHandle {
  insertAtCursor: (
    rawText: string,
    reason?: string,
    preCleaned?: boolean,
  ) => Promise<SaveOutcome | 'clean'>;
  appendToEnd: (
    rawText: string,
    reason?: string,
    preCleaned?: boolean,
  ) => Promise<SaveOutcome | 'clean'>;
  proposeReplaceSelection: (
    rawText: string,
    preCleaned?: boolean,
    options?: {
      title?: string;
      saveReason?: string;
      selection?: SelectionSnapshot;
      source?: DiffSource;
      baselineEditSeq?: number;
      baselineInstanceEpoch?: number;
      preserveOtherSourceDiff?: boolean;
    },
  ) => { ok: boolean; stale?: boolean; preservedOther?: boolean; message?: string };
  proposeReplaceDocument: (
    rawText: string,
    options?: {
      preCleaned?: boolean;
      title?: string;
      saveReason?: string;
      source?: DiffSource;
      baselineEditSeq?: number;
      baselineInstanceEpoch?: number;
      preserveOtherSourceDiff?: boolean;
    },
  ) => { ok: boolean; stale?: boolean; preservedOther?: boolean; message?: string };
  clearPendingDiff: (source?: DiffSource) => void;
  getPlainText: () => string;
  flushPendingSave: (reason?: string) => Promise<SaveOutcome | 'clean'>;
  hasUnsavedEdit: () => boolean;
  clearLocalDraft: (expectedDocKey?: string) => void;
  getEditSeq: () => number;
  getIdentity: () => { userId: string; docKey: string; instanceEpoch: number; editSeq: number };
  getLiveSnapshot: () => EditorMemorySnapshot | null;
  verifyLocalBackup: () => LocalBackupVerification;
  getSelection: () => SelectionSnapshot;
  focus: () => void;
}

interface AdjacentChapterPreview {
  id: string;
  title: string;
  wordCount: number;
  contentText: string;
}

interface StoredLocalDraft {
  draftId: string;
  /** 持久化账号标识（用于配额满时严格校验证书，绝不误删其他账号或无凭证旧稿） */
  userId?: string;
  /** 持久化文档标识 */
  docKey?: string;
  /** 单调递增的编辑器实例代次，避免重载归零后旧磁盘高 editSeq 覆盖新实例内存正文 */
  instanceEpoch?: number;
  baseVersion?: number;
  /** 服务端确认落库后的版本、草稿与内容指纹凭证（仅带有效持久化凭证的旧稿才允许 LRU 淘汰） */
  syncedVersion?: number;
  syncedDraftId?: string;
  syncedFingerprint?: string;
  editSeq: number;
  updatedAt: string;
  contentJson: string;
  contentText: string;
}

interface SyncedDraftReceipt {
  userId: string;
  docKey: string;
  draftId: string;
  confirmedVersion: number;
  /** 本次实际落库正文 + 富文本 JSON 的精确内容指纹（彻底杜绝同长度不同内容误淘汰） */
  contentFingerprint: string;
  updatedAt: string;
}

export interface EditorMemorySnapshot {
  userId: string;
  docKey: string;
  instanceEpoch: number;
  editSeq: number;
  title: string;
  text: string;
  updatedAt: string;
}

interface NovelEditorProps {
  userId: string;
  docKey: string;
  /** 发起保存时不可变绑定的目标元信息（杜绝保存请求误读可变当前目标 state） */
  saveTarget: EditorSaveTarget;
  reloadNonce?: number;
  baseVersion?: number;
  title: string;
  onTitleChange?: (nextTitle: string) => void;
  initialJson: string;
  initialText: string;
  placeholder?: string;
  showQuickAiBar?: boolean;
  showCrossChapterToggle?: boolean;
  crossChapterEnabled?: boolean;
  onToggleCrossChapter?: (next: boolean) => void;
  prevChapters?: AdjacentChapterPreview[];
  nextChapters?: AdjacentChapterPreview[];
  onSwitchChapter?: (chapterId: string) => void;
  onDirty?: (docKey: string) => void;
  onSave: (payload: {
    docKey: string;
    saveTarget: EditorSaveTarget;
    expectedVersion?: number;
    contentJson: string;
    contentText: string;
    saveRevisionReason?: string;
  }) => Promise<SaveResult>;
  saveState: 'saved' | 'saving' | 'dirty' | 'conflict' | 'error';
  saveError?: string;
  onResolveConflictReload?: () => void;
  onWordStatsChange?: (stats: { docKey: string; docWords: number; selectedWords: number }) => void;
  onSelectionChange?: (selection: SelectionSnapshot, docKey: string) => void;
  onSnapshotChange?: (snapshot: EditorMemorySnapshot | null) => void;
  onQuickAiAction?: (action: QuickAiAction, customPrompt?: string) => void;
  /** Ctrl+/ 悬浮指令条独立唤起右侧小豹（与顶部 5 项独立正文工具解耦） */
  onInlineXiaobaoPrompt?: (customPrompt: string) => void;
  /** 当前正在运行或展示结果的独立正文工具（用于顶部按钮高亮） */
  activeEditorAiAction?: QuickAiAction | null;
  /** 正文工具默认模型提示名（供齿轮按钮悬浮提示） */
  editorAiDefaultModelLabel?: string;
  /** 打开正文工具设置弹窗 */
  onOpenEditorAiSettings?: () => void;
  /** 位于工具栏下方、稿纸上方的独立正文工具运行面板 */
  editorAiPanelSlot?: React.ReactNode;
  /** 内联差异对比确认替换完成回调（等待服务端落库完成后触发） */
  onDiffConfirmed?: (info: { source: DiffSource; outcome: SaveOutcome | 'clean' }) => void;
  revisions?: ChapterRevisionDTO[];
  onLoadRevisions?: () => Promise<void>;
  onRestoreRevision?: (revisionId: string) => Promise<void>;
  darkMode: boolean;
  onToggleDarkMode: () => void;
}

const FONT_OPTIONS = [
  { label: '默认', value: '' },
  { label: '宋体', value: '"Songti SC", "SimSun", serif' },
  { label: '黑体', value: '"PingFang SC", "SimHei", sans-serif' },
  { label: '楷体', value: '"Kaiti SC", "KaiTi", serif' },
  { label: '仿宋', value: '"FangSong", "STFangsong", serif' },
];

const SIZE_OPTIONS = ['14px', '15px', '16px', '18px', '20px', '22px'];
const WORD_COUNT_DEBOUNCE_MS = 250;
const DRAFT_DEBOUNCE_MS = 800;
const DRAFT_MAX_WAIT_MS = 3000;
const MAX_SYNC_RECEIPTS = 60;

/** 模块级单调递增实例代次分配器，保证重载后的新编辑实例代次严格大于历史实例 */
let lastAllocatedInstanceEpoch = 0;
function allocateEditorInstanceEpoch(): number {
  const now = Date.now();
  lastAllocatedInstanceEpoch = Math.max(now, lastAllocatedInstanceEpoch + 1);
  return lastAllocatedInstanceEpoch;
}

/**
 * 同步计算富文本 JSON 与纯文本的 128-bit 内容指纹（四路独立 32-bit 混合哈希 + 精确长度），
 * 零异步开销，彻底杜绝「同长度不同内容」的草稿被误判为已同步。
 */
function computeDraftContentFingerprint(contentJson: string, contentText: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x243f6a88;
  let h4 = 0xb7e15162;

  const mix = (str: string, sep: number) => {
    h1 = Math.imul(h1 ^ sep, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ sep, 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ sep, 0xc2b2ae35) >>> 0;
    h4 = Math.imul(h4 ^ sep, 0x27d4eb2f) >>> 0;
    for (let i = 0; i < str.length; i += 1) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
      h2 = Math.imul((h2 + ch + (i & 0xff)) >>> 0, 0x85ebca6b) >>> 0;
      h3 = Math.imul((h3 ^ (ch << 5) ^ (ch >>> 2)), 0xc2b2ae35) >>> 0;
      h4 = (Math.imul(h4, 31) + ch + ((i * 17) & 0xffff)) >>> 0;
    }
  };

  mix(contentJson, 0x1f);
  mix(contentText, 0x2f);

  return [
    h1.toString(16).padStart(8, '0'),
    h2.toString(16).padStart(8, '0'),
    h3.toString(16).padStart(8, '0'),
    h4.toString(16).padStart(8, '0'),
    String(contentJson.length),
    String(contentText.length),
  ].join(':');
}

/** 仅当磁盘中该存储键现存记录的账号、文档、正文与富文本 JSON 与待保存内容完全一致时，才返回其 draftId */
function resolveMatchingDiskDraftId(
  storageKey: string,
  userId: string,
  docKey: string,
  contentJson: string,
  contentText: string,
): string | null {
  const disk = readLocalDraft(storageKey);
  if (!disk) return null;
  if (!disk.draftId || disk.draftId === 'legacy') return null;
  if (disk.userId !== userId || disk.docKey !== docKey) return null;
  if (disk.contentJson !== contentJson || disk.contentText !== contentText) return null;
  return disk.draftId;
}

function getDraftStorageKey(userId: string, docKey: string): string {
  return `luobi_draft_${userId || 'anon'}_${docKey}`;
}

function getSyncReceiptStorageKey(userId: string): string {
  return `luobi_draft_sync_receipts_${userId || 'anon'}`;
}

function readSyncReceipts(userId: string): Record<string, SyncedDraftReceipt> {
  try {
    const raw = localStorage.getItem(getSyncReceiptStorageKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, SyncedDraftReceipt> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (
        v &&
        typeof v === 'object' &&
        (v as SyncedDraftReceipt).userId === userId &&
        typeof (v as SyncedDraftReceipt).docKey === 'string' &&
        (v as SyncedDraftReceipt).docKey === k &&
        typeof (v as SyncedDraftReceipt).draftId === 'string' &&
        typeof (v as SyncedDraftReceipt).confirmedVersion === 'number' &&
        typeof (v as SyncedDraftReceipt).contentFingerprint === 'string' &&
        (v as SyncedDraftReceipt).contentFingerprint.length > 0 &&
        typeof (v as SyncedDraftReceipt).updatedAt === 'string'
      ) {
        out[k] = v as SyncedDraftReceipt;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function recordSyncReceipt(
  userId: string,
  docKey: string,
  draftId: string,
  confirmedVersion: number,
  contentFingerprint: string,
): void {
  if (!userId || !docKey || !draftId || draftId === 'legacy' || !contentFingerprint) return;
  try {
    const receipts = readSyncReceipts(userId);
    receipts[docKey] = {
      userId,
      docKey,
      draftId,
      confirmedVersion,
      contentFingerprint,
      updatedAt: new Date().toISOString(),
    };
    const entries = Object.entries(receipts);
    if (entries.length > MAX_SYNC_RECEIPTS) {
      entries.sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));
      for (const [oldKey] of entries.slice(0, entries.length - MAX_SYNC_RECEIPTS)) {
        delete receipts[oldKey];
      }
    }
    localStorage.setItem(getSyncReceiptStorageKey(userId), JSON.stringify(receipts));
  } catch {
    // 凭证写入失败不影响正常保存
  }
}

/** 限制内联对比前后文上下文长度，避免万字长章在对比视图渲染数百个段落 DOM */
function trimDiffContext(text: string, edge: 'before' | 'after'): string {
  const MAX_PARAS = 3;
  const MAX_CHARS = 420;
  const paras = text
    .split('\n')
    .map((p) => p.trim())
    .filter(Boolean);
  if (paras.length === 0) return '';
  let truncated = false;
  let picked = paras;
  if (paras.length > MAX_PARAS) {
    truncated = true;
    picked = edge === 'before' ? paras.slice(-MAX_PARAS) : paras.slice(0, MAX_PARAS);
  }
  let joined = picked.join('\n');
  if (joined.length > MAX_CHARS) {
    truncated = true;
    joined =
      edge === 'before'
        ? joined.slice(joined.length - MAX_CHARS)
        : joined.slice(0, MAX_CHARS);
  }
  if (!truncated) return joined;
  return edge === 'before' ? `……\n${joined}` : `${joined}\n……`;
}

function readLocalDraft(storageKey: string): StoredLocalDraft | null {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredLocalDraft>;
    if (typeof parsed.contentJson !== 'string' || typeof parsed.contentText !== 'string') {
      return null;
    }
    return {
      draftId: typeof parsed.draftId === 'string' && parsed.draftId ? parsed.draftId : 'legacy',
      userId: typeof parsed.userId === 'string' ? parsed.userId : undefined,
      docKey: typeof parsed.docKey === 'string' ? parsed.docKey : undefined,
      instanceEpoch: typeof parsed.instanceEpoch === 'number' ? parsed.instanceEpoch : undefined,
      baseVersion: typeof parsed.baseVersion === 'number' ? parsed.baseVersion : undefined,
      syncedVersion: typeof parsed.syncedVersion === 'number' ? parsed.syncedVersion : undefined,
      syncedDraftId: typeof parsed.syncedDraftId === 'string' ? parsed.syncedDraftId : undefined,
      syncedFingerprint:
        typeof parsed.syncedFingerprint === 'string' ? parsed.syncedFingerprint : undefined,
      editSeq: typeof parsed.editSeq === 'number' ? parsed.editSeq : 1,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      contentJson: parsed.contentJson,
      contentText: parsed.contentText,
    };
  } catch {
    return null;
  }
}

function verifyWrittenDraft(storageKey: string, record: StoredLocalDraft): boolean {
  const readBack = readLocalDraft(storageKey);
  return Boolean(
    readBack &&
      readBack.draftId === record.draftId &&
      readBack.userId === record.userId &&
      readBack.docKey === record.docKey &&
      readBack.editSeq === record.editSeq &&
      readBack.contentJson === record.contentJson &&
      readBack.contentText === record.contentText,
  );
}

/**
 * 写入本地草稿并回读验证（支持配额满时严格按持久化已同步凭证 LRU 淘汰）：
 * 仅允许淘汰在 localStorage 中明确携带同账号、文档、draftId 及已确认落库版本凭证的旧草稿，
 * 绝不依据内存脏标记判断，也绝不删除无可靠持久化凭证或未同步的旧稿。
 */
function writeLocalDraftSafe(
  userId: string,
  storageKey: string,
  record: StoredLocalDraft,
): { ok: boolean; quotaExceeded: boolean } {
  const serialized = JSON.stringify(record);
  try {
    localStorage.setItem(storageKey, serialized);
    if (verifyWrittenDraft(storageKey, record)) {
      return { ok: true, quotaExceeded: false };
    }
  } catch {
    // 进入严格凭证 LRU 淘汰重试
  }

  try {
    const prefix = `luobi_draft_${userId || 'anon'}_`;
    const receipts = readSyncReceipts(userId);
    const evictable: Array<{ key: string; updatedAt: string }> = [];

    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || key === storageKey || !key.startsWith(prefix)) continue;
      const candidate = readLocalDraft(key);
      if (!candidate) continue;
      // 必须同时具备持久化的同账号、同文档键、非 legacy draftId
      if (candidate.userId !== userId) continue;
      if (!candidate.docKey || getDraftStorageKey(userId, candidate.docKey) !== key) continue;
      if (!candidate.draftId || candidate.draftId === 'legacy') continue;

      // 必须持有持久化的已确认落库版本与精确内容指纹凭证（杜绝同长度不同内容旧稿被误淘汰）
      const candidateFingerprint = computeDraftContentFingerprint(
        candidate.contentJson,
        candidate.contentText,
      );
      const hasInlineProof =
        candidate.syncedDraftId === candidate.draftId &&
        typeof candidate.syncedVersion === 'number' &&
        candidate.syncedFingerprint === candidateFingerprint;
      const receipt = receipts[candidate.docKey];
      const hasReceiptProof =
        Boolean(receipt) &&
        receipt!.userId === userId &&
        receipt!.docKey === candidate.docKey &&
        receipt!.draftId === candidate.draftId &&
        typeof receipt!.confirmedVersion === 'number' &&
        receipt!.contentFingerprint === candidateFingerprint &&
        (candidate.baseVersion === undefined ||
          receipt!.confirmedVersion >= candidate.baseVersion);

      if (hasInlineProof || hasReceiptProof) {
        evictable.push({ key, updatedAt: candidate.updatedAt || '' });
      }
    }

    evictable.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    for (const item of evictable) {
      localStorage.removeItem(item.key);
      try {
        localStorage.setItem(storageKey, serialized);
        if (verifyWrittenDraft(storageKey, record)) {
          return { ok: true, quotaExceeded: false };
        }
      } catch {
        // 空间仍不足，继续淘汰下一条已确认同步的旧草稿
      }
    }
  } catch {
    // 忽略扫描异常，绝不误删未同步草稿
  }
  return { ok: false, quotaExceeded: true };
}

interface ToolbarActiveSnapshot {
  fontFamily: string;
  fontSize: string;
  heading: 'p' | 'h1' | 'h2' | 'h3';
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  bulletList: boolean;
  orderedList: boolean;
  alignLeft: boolean;
  alignCenter: boolean;
  alignRight: boolean;
}

const DEFAULT_TOOLBAR_STATE: ToolbarActiveSnapshot = {
  fontFamily: '',
  fontSize: '16px',
  heading: 'p',
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  bulletList: false,
  orderedList: false,
  alignLeft: false,
  alignCenter: false,
  alignRight: false,
};

function isSameToolbarState(
  a: ToolbarActiveSnapshot | null,
  b: ToolbarActiveSnapshot | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.fontFamily === b.fontFamily &&
    a.fontSize === b.fontSize &&
    a.heading === b.heading &&
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.strike === b.strike &&
    a.bulletList === b.bulletList &&
    a.orderedList === b.orderedList &&
    a.alignLeft === b.alignLeft &&
    a.alignCenter === b.alignCenter &&
    a.alignRight === b.alignRight
  );
}

interface EditorFormatToolbarProps {
  editor: Editor | null;
  indentMode: boolean;
  onToggleIndent: () => void;
  modKey: string;
  saveState: 'saved' | 'saving' | 'dirty' | 'conflict' | 'error';
  saveError?: string;
  darkMode: boolean;
  onToggleDarkMode: () => void;
}

/** 独立轻订阅格式工具栏：配合 shouldRerenderOnTransaction: false，日常敲字 0 次重渲染 */
const EditorFormatToolbar = React.memo(function EditorFormatToolbar({
  editor,
  indentMode,
  onToggleIndent,
  modKey,
  saveState,
  saveError,
  darkMode,
  onToggleDarkMode,
}: EditorFormatToolbarProps) {
  const active =
    useEditorState({
      editor,
      selector: ({ editor: ed }): ToolbarActiveSnapshot => {
        if (!ed) return DEFAULT_TOOLBAR_STATE;
        const attrs = ed.getAttributes('textStyle') as {
          fontFamily?: string;
          fontSize?: string;
        };
        const heading: 'p' | 'h1' | 'h2' | 'h3' = ed.isActive('heading', { level: 1 })
          ? 'h1'
          : ed.isActive('heading', { level: 2 })
            ? 'h2'
            : ed.isActive('heading', { level: 3 })
              ? 'h3'
              : 'p';
        return {
          fontFamily: attrs?.fontFamily || '',
          fontSize: attrs?.fontSize || '16px',
          heading,
          bold: ed.isActive('bold'),
          italic: ed.isActive('italic'),
          underline: ed.isActive('underline'),
          strike: ed.isActive('strike'),
          bulletList: ed.isActive('bulletList'),
          orderedList: ed.isActive('orderedList'),
          alignLeft: ed.isActive({ textAlign: 'left' }),
          alignCenter: ed.isActive({ textAlign: 'center' }),
          alignRight: ed.isActive({ textAlign: 'right' }),
        };
      },
      equalityFn: isSameToolbarState,
    }) ?? DEFAULT_TOOLBAR_STATE;

  return (
    <div className="px-3 sm:px-4 py-1.5 border-b border-line bg-surface flex items-center justify-between gap-2">
      <div className="flex items-center gap-1 flex-1 min-w-0 overflow-x-auto no-scrollbar">
        <CustomSelect
          variant="ghost"
          minMenuWidth={112}
          value={active.fontFamily}
          onChange={(val) => {
            if (!editor) return;
            if (!val) editor.chain().focus().unsetFontFamily().run();
            else editor.chain().focus().setFontFamily(val).run();
          }}
          title="字体"
          options={FONT_OPTIONS.map((f) => ({ value: f.value, label: f.label }))}
        />

        <CustomSelect
          variant="ghost"
          minMenuWidth={92}
          value={active.fontSize}
          onChange={(val) => editor?.chain().focus().setFontSize(val).run()}
          title="字号"
          className="tabular-nums"
          options={SIZE_OPTIONS.map((sz) => ({ value: sz, label: sz }))}
        />

        <CustomSelect
          variant="ghost"
          minMenuWidth={112}
          value={active.heading}
          onChange={(v) => {
            if (!editor) return;
            if (v === 'p') editor.chain().focus().setParagraph().run();
            else if (v === 'h1') editor.chain().focus().toggleHeading({ level: 1 }).run();
            else if (v === 'h2') editor.chain().focus().toggleHeading({ level: 2 }).run();
            else if (v === 'h3') editor.chain().focus().toggleHeading({ level: 3 }).run();
          }}
          title="段落样式"
          options={[
            { value: 'p', label: '正文' },
            { value: 'h1', label: '标题 1' },
            { value: 'h2', label: '标题 2' },
            { value: 'h3', label: '标题 3' },
          ]}
        />

        <span className="w-px h-3.5 mx-1.5 bg-line" />

        {[
          {
            icon: <Bold className="w-3.5 h-3.5" />,
            active: active.bold,
            onClick: () => editor?.chain().focus().toggleBold().run(),
            title: '加粗',
          },
          {
            icon: <Italic className="w-3.5 h-3.5" />,
            active: active.italic,
            onClick: () => editor?.chain().focus().toggleItalic().run(),
            title: '斜体',
          },
          {
            icon: <UnderlineIcon className="w-3.5 h-3.5" />,
            active: active.underline,
            onClick: () => editor?.chain().focus().toggleUnderline().run(),
            title: '下划线',
          },
          {
            icon: <Strikethrough className="w-3.5 h-3.5" />,
            active: active.strike,
            onClick: () => editor?.chain().focus().toggleStrike().run(),
            title: '删除线',
          },
          {
            icon: <List className="w-3.5 h-3.5" />,
            active: active.bulletList,
            onClick: () => editor?.chain().focus().toggleBulletList().run(),
            title: '无序列表',
          },
          {
            icon: <ListOrdered className="w-3.5 h-3.5" />,
            active: active.orderedList,
            onClick: () => editor?.chain().focus().toggleOrderedList().run(),
            title: '有序列表',
          },
          {
            icon: <AlignLeft className="w-3.5 h-3.5" />,
            active: active.alignLeft,
            onClick: () => editor?.chain().focus().setTextAlign('left').run(),
            title: '左对齐',
          },
          {
            icon: <AlignCenter className="w-3.5 h-3.5" />,
            active: active.alignCenter,
            onClick: () => editor?.chain().focus().setTextAlign('center').run(),
            title: '居中',
          },
          {
            icon: <AlignRight className="w-3.5 h-3.5" />,
            active: active.alignRight,
            onClick: () => editor?.chain().focus().setTextAlign('right').run(),
            title: '右对齐',
          },
        ].map((btn) => (
          <button
            key={btn.title}
            type="button"
            onClick={btn.onClick}
            title={btn.title}
            className={`p-1.5 rounded-md transition cursor-pointer ${
              btn.active
                ? 'bg-brand-soft text-brand'
                : 'text-ink-secondary hover:bg-subtle hover:text-ink'
            }`}
          >
            {btn.icon}
          </button>
        ))}

        <button
          type="button"
          onClick={onToggleIndent}
          title="首行缩进两字符"
          className={`p-1.5 rounded-md transition cursor-pointer ${
            indentMode
              ? 'bg-brand-soft text-brand'
              : 'text-ink-secondary hover:bg-subtle hover:text-ink'
          }`}
        >
          <IndentIncrease className="w-3.5 h-3.5" />
        </button>

        <span className="w-px h-3.5 mx-1.5 bg-line" />

        <button
          type="button"
          onClick={() => editor?.chain().focus().undo().run()}
          title={`撤销 (${modKey}+Z)`}
          className="p-1.5 rounded-md text-ink-secondary hover:bg-subtle hover:text-ink transition cursor-pointer"
        >
          <Undo2 className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={() => editor?.chain().focus().redo().run()}
          title={`重做 (${modKey}+Shift+Z)`}
          className="p-1.5 rounded-md text-ink-secondary hover:bg-subtle hover:text-ink transition cursor-pointer"
        >
          <Redo2 className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="flex items-center gap-2 text-[11px] shrink-0 pl-2 border-l border-line">
        <span
          className={`inline-flex items-center gap-1.5 whitespace-nowrap ${
            saveState === 'conflict' || saveState === 'error'
              ? 'text-red-500 font-medium'
              : saveState === 'saving' || saveState === 'dirty'
                ? 'text-brand'
                : 'text-ink-muted'
          }`}
        >
          <span
            className={`w-1.5 h-1.5 rounded-full ${
              saveState === 'conflict' || saveState === 'error'
                ? 'bg-red-500'
                : saveState === 'saving' || saveState === 'dirty'
                  ? 'bg-brand animate-pulse'
                  : 'bg-ink-muted/50'
            }`}
          />
          {saveState === 'saving'
            ? '保存中...'
            : saveState === 'dirty'
              ? '待保存'
              : saveState === 'conflict'
                ? '版本冲突'
                : saveState === 'error'
                  ? saveError || '保存失败（已存本地）'
                  : '已自动保存'}
        </span>

        <button
          type="button"
          onClick={onToggleDarkMode}
          className="p-1.5 rounded-md text-ink-secondary hover:bg-subtle hover:text-ink transition cursor-pointer"
          title={darkMode ? '切换回日间模式' : '切换为夜间护眼模式'}
          aria-label={darkMode ? '切换回日间模式' : '切换为夜间护眼模式'}
        >
          {darkMode ? (
            <Sun className="w-3.5 h-3.5 text-amber-400" />
          ) : (
            <Moon className="w-3.5 h-3.5" />
          )}
        </button>
      </div>
    </div>
  );
});

export const NovelEditor = React.memo(
  forwardRef<NovelEditorHandle, NovelEditorProps>(function NovelEditor(
  {
    userId,
    docKey,
    saveTarget,
    reloadNonce = 0,
    baseVersion,
    title,
    onTitleChange,
    initialJson,
    initialText,
    placeholder,
    showQuickAiBar = false,
    showCrossChapterToggle = false,
    crossChapterEnabled = false,
    onToggleCrossChapter,
    prevChapters = [],
    nextChapters = [],
    onSwitchChapter,
    onDirty,
    onSave,
    saveState,
    saveError,
    onResolveConflictReload,
    onWordStatsChange,
    onSelectionChange,
    onSnapshotChange,
    onQuickAiAction,
    onInlineXiaobaoPrompt,
    activeEditorAiAction = null,
    editorAiDefaultModelLabel,
    onOpenEditorAiSettings,
    editorAiPanelSlot,
    onDiffConfirmed,
    revisions = [],
    onLoadRevisions,
    onRestoreRevision,
    darkMode,
    onToggleDarkMode,
  },
  ref,
) {
  const isMac = useMemo(
    () =>
      typeof navigator !== 'undefined' &&
      /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent),
    [],
  );
  const modKey = isMac ? '⌘' : 'Ctrl';
  const resolvedPlaceholder =
    placeholder || `开始落笔写作，按 ${modKey} + / 可随时唤起小豹...`;

  const [indentMode, setIndentMode] = useState(true);
  const [ctrlSlashOpen, setCtrlSlashOpen] = useState(false);
  const [inlinePrompt, setInlinePrompt] = useState('');
  const [revOpen, setRevOpen] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);
  const [recoverableDraft, setRecoverableDraft] = useState<StoredLocalDraft | null>(null);
  const recoverableDraftRef = useRef<StoredLocalDraft | null>(null);
  recoverableDraftRef.current = recoverableDraft;
  const [quotaWarning, setQuotaWarning] = useState(false);
  const [quotaCopied, setQuotaCopied] = useState(false);
  const [dialog, setDialog] = useState<DialogConfig | null>(null);
  const [pendingDiff, setPendingDiff] = useState<{
    scope: 'selection' | 'document';
    source: DiffSource;
    baselineEditSeq: number;
    baselineInstanceEpoch: number;
    title: string;
    saveReason: string;
    from: number;
    to: number;
    beforeText: string;
    afterText: string;
    originalText: string;
    replacementText: string;
    staleWarning?: string;
  } | null>(null);
  const pendingDiffRef = useRef(pendingDiff);
  pendingDiffRef.current = pendingDiff;
  const [diffApplying, setDiffApplying] = useState(false);
  const [diffSegments, setDiffSegments] = useState<DiffSegment[]>([]);
  const [diffLoading, setDiffLoading] = useState(false);
  const diffGenRef = useRef(0);
  const diffAnchorRef = useRef<HTMLDivElement | null>(null);

  const lastSelectionRef = useRef<SelectionSnapshot>({ text: '', from: 0, to: 0 });
  const lastDocWordsRef = useRef(0);
  const lastSelectedWordsRef = useRef(0);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wordCountTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftMaxWaitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDraftContextRef = useRef<{
    userId: string;
    docKey: string;
    draftKey: string;
    baseVersion: number | undefined;
    editSeq: number;
    instanceGen: number;
    editor: Editor;
  } | null>(null);
  const lastSerializedDraftRef = useRef<{
    docKey: string;
    editSeq: number;
    draftId: string;
    contentJson: string;
    contentText: string;
  } | null>(null);
  const instanceGenRef = useRef(0);
  const instanceEpochRef = useRef(allocateEditorInstanceEpoch());
  const isHydratingRef = useRef(false);
  /** 仅在用户实际编辑正文时递增，供更新前检测保存期间是否有新输入 */
  const contentEditSeqRef = useRef(0);
  /** 保存请求序号，用于并发回包判定，不影响内容修订号 */
  const saveAttemptSeqRef = useRef(0);
  const hasUnsavedEditRef = useRef(false);

  // 所有外部回调与动态字段 ref 化，彻底消除 useEditor 闭包陈旧（stale closure）
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const onDirtyRef = useRef(onDirty);
  onDirtyRef.current = onDirty;
  const onWordStatsChangeRef = useRef(onWordStatsChange);
  onWordStatsChangeRef.current = onWordStatsChange;
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;
  const onSnapshotChangeRef = useRef(onSnapshotChange);
  onSnapshotChangeRef.current = onSnapshotChange;
  const userIdRef = useRef(userId);
  userIdRef.current = userId;
  const docKeyRef = useRef(docKey);
  docKeyRef.current = docKey;
  const saveTargetRef = useRef(saveTarget);
  saveTargetRef.current = saveTarget;
  const titleRef = useRef(title);
  titleRef.current = title;
  const baseVersionRef = useRef(baseVersion);
  baseVersionRef.current = baseVersion;
  const draftKey = useMemo(() => getDraftStorageKey(userId, docKey), [userId, docKey]);
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;

  const editorInstanceKey = `${docKey}#${reloadNonce}`;

  const initialDoc = useMemo(
    () => parseTiptapJsonSafe(initialJson, initialText),
    // 仅在切换文档或显式冲突重载/快照恢复时重新解析初始文档，避免输入时被重置光标
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editorInstanceKey],
  );

  /** 将当前编辑器内容按绑定的文档代次写入本机草稿并回读验证；写入失败时保留待刷盘上下文供重试，绝不吞错 */
  const flushLocalDraftNow = useCallback(
    (override?: {
      userId: string;
      docKey: string;
      draftKey: string;
      baseVersion: number | undefined;
      editSeq: number;
      instanceGen: number;
      editor: Editor;
    }): {
      draftId: string;
      contentJson: string;
      contentText: string;
      wroteLocal: boolean;
    } | null => {
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      if (draftMaxWaitTimerRef.current) {
        clearTimeout(draftMaxWaitTimerRef.current);
        draftMaxWaitTimerRef.current = null;
      }
      const ctx = override ?? pendingDraftContextRef.current;
      if (!ctx || ctx.instanceGen !== instanceGenRef.current || ctx.editor.isDestroyed) {
        if (!override) pendingDraftContextRef.current = null;
        return null;
      }
      const jsonObj = ctx.editor.getJSON();
      const contentJson = JSON.stringify(jsonObj);
      const contentText = extractPlainTextFromTiptap(jsonObj);
      const draftId = `${Date.now()}-${ctx.editSeq}-${Math.random().toString(36).slice(2, 8)}`;
      const updatedAt = new Date().toISOString();

      lastSerializedDraftRef.current = {
        docKey: ctx.docKey,
        editSeq: ctx.editSeq,
        draftId,
        contentJson,
        contentText,
      };
      const draftEpoch = instanceEpochRef.current;
      onSnapshotChangeRef.current?.({
        userId: ctx.userId,
        docKey: ctx.docKey,
        instanceEpoch: draftEpoch,
        editSeq: ctx.editSeq,
        title: titleRef.current,
        text: contentText,
        updatedAt,
      });

      const draftRecord: StoredLocalDraft = {
        draftId,
        userId: ctx.userId,
        docKey: ctx.docKey,
        instanceEpoch: draftEpoch,
        baseVersion: ctx.baseVersion,
        editSeq: ctx.editSeq,
        updatedAt,
        contentJson,
        contentText,
      };
      const writeRes = writeLocalDraftSafe(ctx.userId, ctx.draftKey, draftRecord);
      setQuotaWarning(writeRes.quotaExceeded);
      if (writeRes.ok) {
        // 仅在写入并回读验证成功后才消费待刷盘状态
        if (pendingDraftContextRef.current && pendingDraftContextRef.current.editSeq <= ctx.editSeq) {
          pendingDraftContextRef.current = null;
        }
      } else {
        // 写入失败（如配额满）保留待刷盘上下文，供后续重试与离开前强制核验
        pendingDraftContextRef.current = ctx;
      }
      return {
        draftId,
        contentJson,
        contentText,
        wroteLocal: writeRes.ok,
      };
    },
    [],
  );

  const runSavePayload = useCallback(
    async (
      targetUserId: string,
      targetDocKey: string,
      targetDraftKey: string,
      boundSaveTarget: EditorSaveTarget,
      targetBaseVersion: number | undefined,
      attemptSeq: number,
      contentSeq: number,
      savedDraftId: string | null,
      contentJson: string,
      contentText: string,
      reason?: string,
    ): Promise<SaveOutcome> => {
      const res = await onSaveRef.current({
        docKey: targetDocKey,
        saveTarget: boundSaveTarget,
        expectedVersion: targetBaseVersion,
        contentJson,
        contentText,
        saveRevisionReason: reason,
      });
      if (res.outcome === 'saved') {
        if (docKeyRef.current === targetDocKey && saveAttemptSeqRef.current === attemptSeq) {
          hasUnsavedEditRef.current = false;
          setQuotaWarning(false);
          if (
            pendingDraftContextRef.current &&
            pendingDraftContextRef.current.docKey === targetDocKey &&
            pendingDraftContextRef.current.editSeq <= contentSeq
          ) {
            pendingDraftContextRef.current = null;
          }
        }
        // 仅在服务端明确返回本次落库确认版本号，且携带与本次正文+格式完全一致的磁盘 draftId 时，才写回内容指纹凭证
        if (
          typeof res.savedVersion === 'number' &&
          savedDraftId &&
          savedDraftId !== 'legacy'
        ) {
          recordSyncReceipt(
            targetUserId,
            targetDocKey,
            savedDraftId,
            res.savedVersion,
            computeDraftContentFingerprint(contentJson, contentText),
          );
        }
        try {
          const currentStored = readLocalDraft(targetDraftKey);
          // 仅清理与本次落库完全匹配（同账号、同文档、同草稿/正文与格式全一致）的那条本地草稿
          const sameOwnerAndDoc =
            !currentStored?.userId ||
            (currentStored.userId === targetUserId && currentStored.docKey === targetDocKey);
          if (
            currentStored &&
            sameOwnerAndDoc &&
            ((savedDraftId &&
              currentStored.draftId === savedDraftId &&
              currentStored.contentJson === contentJson &&
              currentStored.contentText === contentText) ||
              (currentStored.contentJson === contentJson &&
                currentStored.contentText === contentText))
          ) {
            localStorage.removeItem(targetDraftKey);
          }
        } catch {
          // 忽略本地存储异常
        }
      }
      return res.outcome;
    },
    [],
  );

  // 注意：@tiptap/starter-kit v3 已内置 Underline，不再重复注册 @tiptap/extension-underline
  const editor = useEditor(
    {
      shouldRerenderOnTransaction: false,
      extensions: [
        StarterKit.configure({
          heading: { levels: [1, 2, 3] },
        }),
        TextStyle,
        FontFamily,
        FontSize,
        Highlight.configure({ multicolor: true }),
        TextAlign.configure({ types: ['heading', 'paragraph'] }),
        Placeholder.configure({ placeholder: resolvedPlaceholder }),
      ],
      content: initialDoc,
      onUpdate: ({ editor: ed }) => {
        if (isHydratingRef.current) return;

        const contentSeq = ++contentEditSeqRef.current;
        const attemptSeq = ++saveAttemptSeqRef.current;
        const currentInstanceGen = instanceGenRef.current;
        const currentUserId = userIdRef.current;
        const currentDocKey = docKeyRef.current;
        const currentDraftKey = draftKeyRef.current;
        const currentSaveTarget = saveTargetRef.current;
        const currentBaseVersion = baseVersionRef.current;

        hasUnsavedEditRef.current = true;
        onDirtyRef.current?.(currentDocKey);

        // 1. 正文字数统计防抖 250ms，彻底消除每键同步全章 getJSON + countNovelWords
        if (wordCountTimerRef.current) clearTimeout(wordCountTimerRef.current);
        wordCountTimerRef.current = setTimeout(() => {
          wordCountTimerRef.current = null;
          if (currentInstanceGen !== instanceGenRef.current || ed.isDestroyed) return;
          const plain = extractPlainTextFromTiptap(ed.getJSON());
          const docWords = countNovelWords(plain);
          lastDocWordsRef.current = docWords;
          onWordStatsChangeRef.current?.({
            docKey: currentDocKey,
            docWords,
            selectedWords: lastSelectedWordsRef.current,
          });
          onSnapshotChangeRef.current?.({
            userId: currentUserId,
            docKey: currentDocKey,
            instanceEpoch: instanceEpochRef.current,
            editSeq: contentEditSeqRef.current,
            title: titleRef.current,
            text: plain,
            updatedAt: new Date().toISOString(),
          });
        }, WORD_COUNT_DEBOUNCE_MS);

        // 2. 本机草稿写入防抖 800ms + maxWait 3000ms，显著降低长章 JSON 序列化与磁盘写放大
        pendingDraftContextRef.current = {
          userId: currentUserId,
          docKey: currentDocKey,
          draftKey: currentDraftKey,
          baseVersion: currentBaseVersion,
          editSeq: contentSeq,
          instanceGen: currentInstanceGen,
          editor: ed,
        };
        if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
        draftTimerRef.current = setTimeout(() => {
          flushLocalDraftNow();
        }, DRAFT_DEBOUNCE_MS);
        if (!draftMaxWaitTimerRef.current) {
          draftMaxWaitTimerRef.current = setTimeout(() => {
            flushLocalDraftNow();
          }, DRAFT_MAX_WAIT_MS);
        }

        // 3. 云端自动保存防抖 1200ms（绑定发起时的不可变 saveTarget/docKey，绝不随外部切章串写）
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => {
          saveTimerRef.current = null;
          if (currentInstanceGen !== instanceGenRef.current || ed.isDestroyed) return;

          const cached = lastSerializedDraftRef.current;
          let draftId: string | null = null;
          let contentJson: string;
          let contentText: string;

          if (
            cached &&
            cached.docKey === currentDocKey &&
            cached.editSeq === contentSeq &&
            !pendingDraftContextRef.current
          ) {
            draftId = cached.draftId;
            contentJson = cached.contentJson;
            contentText = cached.contentText;
          } else {
            const flushed = flushLocalDraftNow({
              userId: currentUserId,
              docKey: currentDocKey,
              draftKey: currentDraftKey,
              baseVersion: baseVersionRef.current,
              editSeq: contentSeq,
              instanceGen: currentInstanceGen,
              editor: ed,
            });
            if (flushed) {
              draftId = flushed.wroteLocal ? flushed.draftId : null;
              contentJson = flushed.contentJson;
              contentText = flushed.contentText;
            } else {
              const jsonObj = ed.getJSON();
              contentJson = JSON.stringify(jsonObj);
              contentText = extractPlainTextFromTiptap(jsonObj);
            }
          }

          // 发起保存前严格核对磁盘现存草稿与待保存内容完全一致，绝不把写入失败残留的旧 draftId 绑定到新正文
          draftId = resolveMatchingDiskDraftId(
            currentDraftKey,
            currentUserId,
            currentDocKey,
            contentJson,
            contentText,
          );

          void runSavePayload(
            currentUserId,
            currentDocKey,
            currentDraftKey,
            currentSaveTarget,
            baseVersionRef.current,
            attemptSeq,
            contentSeq,
            draftId,
            contentJson,
            contentText,
          );
        }, 1200);
      },
      onSelectionUpdate: ({ editor: ed }) => {
        // 光标移动热路径：严禁执行全章 getJSON() 与全章 countNovelWords()，仅计算选区字数
        const currentDocKey = docKeyRef.current;
        const { from, to } = ed.state.selection;
        const selected = from === to ? '' : ed.state.doc.textBetween(from, to, '\n');
        const snap: SelectionSnapshot = { text: selected, from, to };
        lastSelectionRef.current = snap;
        const nextHasSel = Boolean(selected.trim());
        setHasSelection((prev) => (prev === nextHasSel ? prev : nextHasSel));
        onSelectionChangeRef.current?.(snap, currentDocKey);
        const selectedWords = selected ? countNovelWords(selected) : 0;
        if (selectedWords !== lastSelectedWordsRef.current) {
          lastSelectedWordsRef.current = selectedWords;
          onWordStatsChangeRef.current?.({
            docKey: currentDocKey,
            docWords: lastDocWordsRef.current,
            selectedWords,
          });
        }
      },
    },
    [editorInstanceKey],
  );

  // 文档切换或重载时分配严格递增的编辑实例代次、同步初始字数统计、检查未同步本地草稿
  useEffect(() => {
    instanceGenRef.current += 1;
    instanceEpochRef.current = allocateEditorInstanceEpoch();
    setPendingDiff(null);
    setDiffSegments([]);
    setDiffLoading(false);
    setRevOpen(false);
    setCtrlSlashOpen(false);
    setHasSelection(false);
    setQuotaWarning(false);
    hasUnsavedEditRef.current = false;
    contentEditSeqRef.current = 0;
    saveAttemptSeqRef.current = 0;
    pendingDraftContextRef.current = null;
    lastSerializedDraftRef.current = null;
    lastSelectedWordsRef.current = 0;

    if (!editor) return;
    isHydratingRef.current = true;
    const initialJsonObj = editor.getJSON();
    const currentJsonStr = JSON.stringify(initialJsonObj);
    const plain = extractPlainTextFromTiptap(initialJsonObj);
    const docWords = countNovelWords(plain);
    lastDocWordsRef.current = docWords;
    onWordStatsChangeRef.current?.({ docKey: docKeyRef.current, docWords, selectedWords: 0 });
    lastSelectionRef.current = { text: '', from: 0, to: 0 };
    onSelectionChangeRef.current?.({ text: '', from: 0, to: 0 }, docKeyRef.current);
    onSnapshotChangeRef.current?.({
      userId: userIdRef.current,
      docKey: docKeyRef.current,
      instanceEpoch: instanceEpochRef.current,
      editSeq: 0,
      title: titleRef.current,
      text: plain,
      updatedAt: new Date().toISOString(),
    });
    isHydratingRef.current = false;

    const stored = readLocalDraft(draftKey);
    // 同时比对富文本 JSON 与纯文本，避免纯格式修改（加粗/对齐/标题）的未同步草稿被误删
    if (stored && (stored.contentJson !== currentJsonStr || stored.contentText !== plain)) {
      setRecoverableDraft(stored);
    } else {
      setRecoverableDraft(null);
      if (stored) {
        try {
          localStorage.removeItem(draftKey);
        } catch {
          // 忽略
        }
      }
    }

    const flushOnLeave = () => {
      if (pendingDraftContextRef.current) {
        flushLocalDraftNow();
      }
    };
    const onVisibilityChange = () => {
      if (document.hidden) flushOnLeave();
    };
    window.addEventListener('pagehide', flushOnLeave);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      window.removeEventListener('pagehide', flushOnLeave);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (pendingDraftContextRef.current) {
        flushLocalDraftNow();
      }
      if (wordCountTimerRef.current) {
        clearTimeout(wordCountTimerRef.current);
        wordCountTimerRef.current = null;
      }
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      if (draftMaxWaitTimerRef.current) {
        clearTimeout(draftMaxWaitTimerRef.current);
        draftMaxWaitTimerRef.current = null;
      }
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, editorInstanceKey, draftKey, flushLocalDraftNow]);

  // Ctrl + / 或 ⌘ + / 唤起轻量悬浮 AI 指令栏
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key === '/') {
        e.preventDefault();
        setCtrlSlashOpen((prev) => !prev);
      } else if (e.key === 'Escape') {
        setCtrlSlashOpen(false);
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const flushImmediateSave = useCallback(
    async (reason?: string, force = false): Promise<SaveOutcome | 'clean'> => {
      if (!editor) return 'clean';
      const hadTimer = Boolean(saveTimerRef.current);
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (pendingDraftContextRef.current) {
        flushLocalDraftNow();
      }
      if (!force && !hadTimer && !hasUnsavedEditRef.current) {
        return 'clean';
      }
      const boundUserId = userIdRef.current;
      const boundDocKey = docKeyRef.current;
      const boundDraftKey = draftKeyRef.current;
      const boundSaveTarget = saveTargetRef.current;
      const boundBaseVersion = baseVersionRef.current;
      const contentSeq = contentEditSeqRef.current;

      const jsonObj = editor.getJSON();
      const jsonStr = JSON.stringify(jsonObj);
      const plain = extractPlainTextFromTiptap(jsonObj);
      const docWords = countNovelWords(plain);
      lastDocWordsRef.current = docWords;
      onWordStatsChangeRef.current?.({
        docKey: boundDocKey,
        docWords,
        selectedWords: lastSelectedWordsRef.current,
      });
      onSnapshotChangeRef.current?.({
        userId: boundUserId,
        docKey: boundDocKey,
        instanceEpoch: instanceEpochRef.current,
        editSeq: contentSeq,
        title: titleRef.current,
        text: plain,
        updatedAt: new Date().toISOString(),
      });
      const attemptSeq = ++saveAttemptSeqRef.current;
      hasUnsavedEditRef.current = true;
      // 发起保存前严格核对磁盘现存记录与本次待保存的 JSON/纯文本完全一致，写入失败残留的旧 draftId 绝不绑定到新正文
      const storedDraftId = resolveMatchingDiskDraftId(
        boundDraftKey,
        boundUserId,
        boundDocKey,
        jsonStr,
        plain,
      );
      return runSavePayload(
        boundUserId,
        boundDocKey,
        boundDraftKey,
        boundSaveTarget,
        boundBaseVersion,
        attemptSeq,
        contentSeq,
        storedDraftId,
        jsonStr,
        plain,
        reason,
      );
    },
    [editor, flushLocalDraftNow, runSavePayload],
  );

  useImperativeHandle(
    ref,
    () => ({
      insertAtCursor: async (rawText: string, reason = '小豹一键插入光标处', preCleaned = false) => {
        if (!editor) return 'error';
        const cleaned = preCleaned ? rawText.trim() : cleanAiOutputForEditor(rawText);
        if (!cleaned) return 'clean';
        const html = plainTextToHtmlParagraphs(cleaned);
        editor.chain().focus().insertContent(html).run();
        return flushImmediateSave(reason, true);
      },
      appendToEnd: async (rawText: string, reason = '小豹一键追加到文末', preCleaned = false) => {
        if (!editor) return 'error';
        const cleaned = preCleaned ? rawText.trim() : cleanAiOutputForEditor(rawText);
        if (!cleaned) return 'clean';
        const html = plainTextToHtmlParagraphs(cleaned);
        const endPos = editor.state.doc.content.size;
        editor.chain().focus().insertContentAt(endPos, html).run();
        return flushImmediateSave(reason, true);
      },
      proposeReplaceSelection: (rawText: string, preCleaned = false, options) => {
        if (!editor) return { ok: false, message: '编辑器尚未就绪' };
        const cleaned = preCleaned ? rawText.trim() : cleanAiOutputForEditor(rawText);
        if (!cleaned) return { ok: false, message: '无可替换的正文内容' };
        const targetSource: DiffSource = options?.source || 'xiaobao';
        if (
          options?.preserveOtherSourceDiff &&
          pendingDiffRef.current &&
          pendingDiffRef.current.source !== targetSource
        ) {
          return { ok: false, preservedOther: true };
        }
        if (
          (options?.baselineInstanceEpoch !== undefined &&
            instanceEpochRef.current !== options.baselineInstanceEpoch) ||
          (options?.baselineEditSeq !== undefined &&
            contentEditSeqRef.current !== options.baselineEditSeq)
        ) {
          return {
            ok: false,
            stale: true,
            message: '生成期间正文已发生变动或已恢复历史版本，原选区位置已失效，请重新选中段落或点击重新生成',
          };
        }
        const sel = options?.selection && options.selection.text.trim()
          ? options.selection
          : lastSelectionRef.current;
        if (!sel.text.trim() || sel.from === sel.to) {
          return {
            ok: false,
            message: '请先在中间正文区用鼠标选中要替换的段落，或改用「追加到当前文末 / 插入到光标位置」',
          };
        }
        if (sel.to > editor.state.doc.content.size) {
          return {
            ok: false,
            stale: true,
            message: '原选区坐标已超出当前正文范围，请重新选中段落后再试',
          };
        }
        const liveSlice = editor.state.doc.textBetween(sel.from, sel.to, '\n');
        if (liveSlice !== sel.text) {
          return {
            ok: false,
            stale: true,
            message: '原选中段落已被修改，请重新选中段落或重新生成',
          };
        }
        const rawBefore =
          sel.from > 0 ? editor.state.doc.textBetween(0, Math.min(sel.from, editor.state.doc.content.size), '\n') : '';
        const rawAfter =
          sel.to < editor.state.doc.content.size
            ? editor.state.doc.textBetween(sel.to, editor.state.doc.content.size, '\n')
            : '';
        setPendingDiff({
          scope: 'selection',
          source: targetSource,
          baselineEditSeq: options?.baselineEditSeq ?? contentEditSeqRef.current,
          baselineInstanceEpoch: options?.baselineInstanceEpoch ?? instanceEpochRef.current,
          title: options?.title || '选中段落改写对比',
          saveReason: options?.saveReason || '小豹对比确认替换段落',
          from: sel.from,
          to: sel.to,
          beforeText: trimDiffContext(rawBefore, 'before'),
          afterText: trimDiffContext(rawAfter, 'after'),
          originalText: sel.text,
          replacementText: cleaned,
        });
        return { ok: true };
      },
      proposeReplaceDocument: (rawText: string, options) => {
        if (!editor) return { ok: false, message: '编辑器尚未就绪' };
        const cleaned = options?.preCleaned ? rawText.trim() : cleanAiOutputForEditor(rawText);
        if (!cleaned) return { ok: false, message: '未提取到可替换的正文内容' };
        const targetSource: DiffSource = options?.source || 'editor_ai';
        if (
          options?.preserveOtherSourceDiff &&
          pendingDiffRef.current &&
          pendingDiffRef.current.source !== targetSource
        ) {
          return { ok: false, preservedOther: true };
        }
        if (
          (options?.baselineInstanceEpoch !== undefined &&
            instanceEpochRef.current !== options.baselineInstanceEpoch) ||
          (options?.baselineEditSeq !== undefined &&
            contentEditSeqRef.current !== options.baselineEditSeq)
        ) {
          return {
            ok: false,
            stale: true,
            message: '生成期间正文已发生变动或已恢复历史版本，为避免误删最新内容已阻止整章替换，请点击重新生成',
          };
        }
        const originalText = extractPlainTextFromTiptap(editor.getJSON()).trim();
        setPendingDiff({
          scope: 'document',
          source: targetSource,
          baselineEditSeq: options?.baselineEditSeq ?? contentEditSeqRef.current,
          baselineInstanceEpoch: options?.baselineInstanceEpoch ?? instanceEpochRef.current,
          title: options?.title || '整章润色全文对比',
          saveReason: options?.saveReason || '正文工具纠错润色替换整章',
          from: 0,
          to: editor.state.doc.content.size,
          beforeText: '',
          afterText: '',
          originalText,
          replacementText: cleaned,
        });
        return { ok: true };
      },
      clearPendingDiff: (source?: DiffSource) => {
        setPendingDiff((prev) => {
          if (!prev) return null;
          if (source && prev.source !== source) return prev;
          return null;
        });
      },
      getPlainText: () => {
        if (!editor || editor.isDestroyed) return '';
        try {
          return extractPlainTextFromTiptap(editor.getJSON());
        } catch {
          return '';
        }
      },
      flushPendingSave: (reason?: string) => flushImmediateSave(reason, false),
      hasUnsavedEdit: () =>
        Boolean(
          hasUnsavedEditRef.current ||
            saveTimerRef.current ||
            pendingDraftContextRef.current ||
            recoverableDraftRef.current,
        ),
      clearLocalDraft: (expectedDocKey?: string) => {
        if (expectedDocKey && expectedDocKey !== docKeyRef.current) return;
        if (recoverableDraftRef.current) return;
        if (saveTimerRef.current) {
          clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
        }
        hasUnsavedEditRef.current = false;
        pendingDraftContextRef.current = null;
        try {
          localStorage.removeItem(draftKeyRef.current);
        } catch {
          // 忽略本地存储异常
        }
      },
      getEditSeq: () => contentEditSeqRef.current,
      getIdentity: () => ({
        userId: userIdRef.current,
        docKey: docKeyRef.current,
        instanceEpoch: instanceEpochRef.current,
        editSeq: contentEditSeqRef.current,
      }),
      getLiveSnapshot: () => {
        if (!editor || editor.isDestroyed) return null;
        try {
          const plain = extractPlainTextFromTiptap(editor.getJSON());
          return {
            userId: userIdRef.current,
            docKey: docKeyRef.current,
            instanceEpoch: instanceEpochRef.current,
            editSeq: contentEditSeqRef.current,
            title: titleRef.current,
            text: plain,
            updatedAt: new Date().toISOString(),
          };
        } catch {
          return null;
        }
      },
      verifyLocalBackup: () => {
        const currentSeq = contentEditSeqRef.current;
        const uid = userIdRef.current;
        const dk = docKeyRef.current;
        if (!hasUnsavedEditRef.current && !pendingDraftContextRef.current) {
          return {
            backedUp: true,
            hasUnsavedEdit: false,
            userId: uid,
            docKey: dk,
            editSeq: currentSeq,
          };
        }
        if (!editor || editor.isDestroyed) {
          return {
            backedUp: false,
            hasUnsavedEdit: true,
            userId: uid,
            docKey: dk,
            editSeq: currentSeq,
          };
        }
        try {
          const jsonObj = editor.getJSON();
          const jsonStr = JSON.stringify(jsonObj);
          const plain = extractPlainTextFromTiptap(jsonObj);
          const updatedAt = new Date().toISOString();
          const currentEpoch = instanceEpochRef.current;
          onSnapshotChangeRef.current?.({
            userId: uid,
            docKey: dk,
            instanceEpoch: currentEpoch,
            editSeq: currentSeq,
            title: titleRef.current,
            text: plain,
            updatedAt,
          });
          const key = draftKeyRef.current;
          const record: StoredLocalDraft = {
            draftId: `verify-${Date.now()}-${currentSeq}`,
            userId: uid,
            docKey: dk,
            instanceEpoch: currentEpoch,
            baseVersion: baseVersionRef.current,
            editSeq: currentSeq,
            updatedAt,
            contentJson: jsonStr,
            contentText: plain,
          };
          const writeRes = writeLocalDraftSafe(uid, key, record);
          setQuotaWarning(writeRes.quotaExceeded);
          if (!writeRes.ok) {
            return {
              backedUp: false,
              hasUnsavedEdit: true,
              userId: uid,
              docKey: dk,
              editSeq: currentSeq,
            };
          }
          if (pendingDraftContextRef.current && pendingDraftContextRef.current.editSeq <= currentSeq) {
            pendingDraftContextRef.current = null;
          }
          return {
            backedUp: true,
            hasUnsavedEdit: true,
            userId: uid,
            docKey: dk,
            editSeq: currentSeq,
          };
        } catch {
          return {
            backedUp: false,
            hasUnsavedEdit: true,
            userId: uid,
            docKey: dk,
            editSeq: currentSeq,
          };
        }
      },
      getSelection: () => lastSelectionRef.current,
      focus: () => editor?.commands.focus(),
    }),
    [editor, flushImmediateSave],
  );

  function handleRestoreLocalDraft() {
    if (!editor || !recoverableDraft) return;
    if (pendingDraftContextRef.current) {
      flushLocalDraftNow();
    }
    const parsed = parseTiptapJsonSafe(recoverableDraft.contentJson, recoverableDraft.contentText);
    editor.commands.setContent(parsed);
    setRecoverableDraft(null);
    void flushImmediateSave('恢复本地未同步草稿', true);
  }

  function handleDiscardLocalDraft() {
    try {
      localStorage.removeItem(draftKey);
    } catch {
      // 忽略
    }
    setRecoverableDraft(null);
  }

  const handleCopyMemoryBackup = useCallback(async () => {
    if (!editor) return;
    const plain = extractPlainTextFromTiptap(editor.getJSON());
    try {
      await navigator.clipboard.writeText(plain);
      setQuotaCopied(true);
      setTimeout(() => setQuotaCopied(false), 1800);
    } catch {
      // 剪贴板受限时用户可点击导出文件
    }
  }, [editor]);

  const handleExportMemoryBackup = useCallback(() => {
    if (!editor) return;
    const plain = extractPlainTextFromTiptap(editor.getJSON());
    const safeTitle = (titleRef.current || '正文草稿').replace(/[\\/:*?"<>|]/g, '_');
    const blob = new Blob([plain], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeTitle}-内存备份.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 3000);
  }, [editor]);

  async function confirmApplyDiff(forceOverwrite = false) {
    if (!editor || !pendingDiff || diffApplying) return;
    const activeDiff = pendingDiff;
    const html = plainTextToHtmlParagraphs(activeDiff.replacementText);

    if (activeDiff.scope === 'document') {
      const currentFull = extractPlainTextFromTiptap(editor.getJSON()).trim();
      const baselineChanged =
        instanceEpochRef.current !== activeDiff.baselineInstanceEpoch ||
        contentEditSeqRef.current !== activeDiff.baselineEditSeq;
      if (!forceOverwrite && (baselineChanged || currentFull !== activeDiff.originalText)) {
        setPendingDiff({
          ...activeDiff,
          staleWarning:
            '对比或生成期间正文已发生变动或已重载版本，为避免覆盖最新内容已暂停替换；点击「仍以精修稿覆盖整章」可强制应用，或放弃并重新生成。',
        });
        return;
      }
      setDiffApplying(true);
      try {
        const applied = editor.chain().selectAll().insertContent(html).run();
        if (!applied) return;
        setPendingDiff(null);
        window.requestAnimationFrame(() => {
          if (!editor.isDestroyed) editor.commands.focus();
        });
        const reason = activeDiff.saveReason || '正文工具纠错润色替换整章';
        const outcome = await flushImmediateSave(reason, true);
        onDiffConfirmed?.({ source: activeDiff.source, outcome });
      } finally {
        setDiffApplying(false);
      }
      return;
    }

    const baselineChanged =
      instanceEpochRef.current !== activeDiff.baselineInstanceEpoch ||
      contentEditSeqRef.current !== activeDiff.baselineEditSeq;
    const currentSlice =
      activeDiff.to <= editor.state.doc.content.size
        ? editor.state.doc.textBetween(activeDiff.from, activeDiff.to, '\n')
        : '';

    if (baselineChanged || currentSlice !== activeDiff.originalText) {
      setPendingDiff({
        ...activeDiff,
        staleWarning: '原选中内容或正文已被修改，原坐标不再安全；建议点击「改为光标处插入」或重新选区。',
      });
      return;
    }

    setDiffApplying(true);
    try {
      const normalizedRep = activeDiff.replacementText.replace(/\r\n?/g, '\n');
      const $from = editor.state.doc.resolve(activeDiff.from);
      const $to = editor.state.doc.resolve(activeDiff.to);
      // 同一文本块内且替换为单行时采用纯文本行内替换，完整保留前后格式与字面符号，严禁把单段劈成三段
      const isInlineSingleBlock =
        $from.sameParent($to) && $from.parent.isTextblock && !normalizedRep.includes('\n');
      const applied = isInlineSingleBlock
        ? editor.commands.command(({ tr, dispatch }) => {
            if (dispatch) {
              tr.insertText(normalizedRep, activeDiff.from, activeDiff.to);
            }
            return true;
          })
        : editor
            .chain()
            .insertContentAt({ from: activeDiff.from, to: activeDiff.to }, html)
            .run();
      if (!applied) return;
      setPendingDiff(null);
      window.requestAnimationFrame(() => {
        if (!editor.isDestroyed) editor.commands.focus();
      });
      const reason = activeDiff.saveReason || '对比确认替换段落';
      const outcome = await flushImmediateSave(reason, true);
      onDiffConfirmed?.({ source: activeDiff.source, outcome });
    } finally {
      setDiffApplying(false);
    }
  }

  async function applyDiffAsCursorInsert() {
    if (!editor || !pendingDiff || diffApplying) return;
    const activeDiff = pendingDiff;
    const normalizedRep = activeDiff.replacementText.replace(/\r\n?/g, '\n');
    const html = plainTextToHtmlParagraphs(normalizedRep);
    setDiffApplying(true);
    try {
      const applied = !normalizedRep.includes('\n')
        ? editor.commands.command(({ tr, dispatch }) => {
            if (dispatch) {
              tr.insertText(normalizedRep);
            }
            return true;
          })
        : editor.chain().insertContent(html).run();
      if (!applied) return;
      setPendingDiff(null);
      window.requestAnimationFrame(() => {
        if (!editor.isDestroyed) editor.commands.focus();
      });
      const outcome = await flushImmediateSave('改为光标处插入', true);
      onDiffConfirmed?.({ source: activeDiff.source, outcome });
    } finally {
      setDiffApplying(false);
    }
  }

  // 异步动态加载 diff 并按文档/预览代次丢弃过时计算结果
  useEffect(() => {
    const gen = ++diffGenRef.current;
    if (!pendingDiff) {
      setDiffSegments([]);
      setDiffLoading(false);
      return;
    }
    setDiffLoading(true);
    void computeTextDiff(pendingDiff.originalText, pendingDiff.replacementText)
      .then((segments) => {
        if (diffGenRef.current === gen) {
          setDiffSegments(segments);
          setDiffLoading(false);
        }
      })
      .catch(() => {
        if (diffGenRef.current === gen) {
          setDiffSegments([
            { value: pendingDiff.originalText, removed: true },
            { value: pendingDiff.replacementText, added: true },
          ]);
          setDiffLoading(false);
        }
      });
  }, [pendingDiff, editorInstanceKey]);

  // 进入正文内联对比时，自动将改写区块滚动到正文视野中央
  useEffect(() => {
    if (!pendingDiff) return;
    const timer = requestAnimationFrame(() => {
      diffAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    return () => cancelAnimationFrame(timer);
  }, [pendingDiff]);

  const handleToggleIndent = useCallback(() => {
    setIndentMode((v) => !v);
  }, []);

  return (
    <div className="flex-1 min-w-0 flex flex-col h-full overflow-hidden bg-app text-ink transition-colors duration-200">
      {/* 顶部快捷 AI 能力栏（正文模式，单行横向轻滚动不换行） */}
      {showQuickAiBar && (
        <div className="px-3 sm:px-4 py-1.5 border-b border-line bg-surface/90 flex items-center justify-between gap-2 overflow-x-auto no-scrollbar">
          <div className="flex items-center gap-1 shrink-0">
            {([
              ['continue_text', '续写正文', <Wand2 className="w-3.5 h-3.5" key="ct" />, false],
              ['continue_plot', '推进剧情', <Sparkles className="w-3.5 h-3.5" key="cp" />, false],
              ['proofread', '纠错润色', <CheckCircle2 className="w-3.5 h-3.5" key="pr" />, false],
              ['review', '防吃书审稿', <FileCheck className="w-3.5 h-3.5" key="rv" />, false],
              ['replace', '润色选段', <Replace className="w-3.5 h-3.5" key="rp" />, true],
            ] as const).map(([action, label, icon, needsSelection]) => {
              const disabled = needsSelection && !hasSelection;
              const isActiveAction = activeEditorAiAction === action;
              return (
                <button
                  key={action}
                  type="button"
                  disabled={disabled}
                  title={disabled ? '请先在正文中选中一段文字' : label}
                  onClick={() => onQuickAiAction?.(action)}
                  className={`px-2.5 py-1 text-xs rounded-lg flex items-center gap-1.5 whitespace-nowrap transition ${
                    disabled
                      ? 'text-ink-muted opacity-45 cursor-not-allowed'
                      : isActiveAction
                        ? 'bg-brand-soft text-brand font-medium cursor-pointer'
                        : 'text-ink-secondary hover:bg-brand-soft hover:text-brand cursor-pointer'
                  }`}
                >
                  <span className={disabled ? 'text-ink-muted' : 'text-ai-accent'}>{icon}</span>
                  <span>{label}</span>
                </button>
              );
            })}
            {onOpenEditorAiSettings && (
              <button
                type="button"
                onClick={onOpenEditorAiSettings}
                title={
                  editorAiDefaultModelLabel
                    ? `正文工具设置（当前默认模型：${editorAiDefaultModelLabel}）`
                    : '设置正文工具模型与提示词'
                }
                aria-label="正文工具设置"
                className="ml-0.5 p-1.5 rounded-lg text-ink-muted hover:bg-subtle hover:text-ink transition cursor-pointer"
              >
                <Settings2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-3 text-xs shrink-0">
            {onLoadRevisions && (
              <button
                type="button"
                onClick={() => {
                  const nextOpen = !revOpen;
                  setRevOpen(nextOpen);
                  if (nextOpen) {
                    void Promise.resolve(onLoadRevisions()).catch(() => {});
                  }
                }}
                className={`flex items-center gap-1 px-2 py-1 rounded-lg whitespace-nowrap transition cursor-pointer ${
                  revOpen
                    ? 'bg-brand-soft text-brand font-medium'
                    : 'text-ink-secondary hover:bg-subtle hover:text-ink'
                }`}
                title="查看并恢复历史版本"
              >
                <History className="w-3.5 h-3.5" />
                <span>历史版本</span>
              </button>
            )}

            {showCrossChapterToggle && onToggleCrossChapter && (
              <label className="flex items-center gap-1.5 cursor-pointer select-none whitespace-nowrap">
                <span className="text-ink-secondary">跨章滚动</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={crossChapterEnabled}
                  onClick={() => onToggleCrossChapter(!crossChapterEnabled)}
                  className={`w-8 h-4.5 rounded-full transition relative cursor-pointer ${
                    crossChapterEnabled ? 'bg-brand' : 'bg-line-strong'
                  }`}
                >
                  <span
                    className={`w-3.5 h-3.5 rounded-full bg-white absolute top-0.5 transition-all shadow-xs ${
                      crossChapterEnabled ? 'left-4' : 'left-0.5'
                    }`}
                  />
                </button>
              </label>
            )}
          </div>
        </div>
      )}

      {/* 类 WPS 富文本工具栏（独立订阅格式状态，敲字零重渲染） */}
      <EditorFormatToolbar
        editor={editor}
        indentMode={indentMode}
        onToggleIndent={handleToggleIndent}
        modKey={modKey}
        saveState={saveState}
        saveError={saveError}
        darkMode={darkMode}
        onToggleDarkMode={onToggleDarkMode}
      />

      {/* 本机存储配额已满提示条（绝不删除未同步旧稿，提供当前内存正文一键复制/导出） */}
      {quotaWarning && (
        <div
          role="alert"
          className="px-4 py-2 border-b border-amber-500/40 bg-amber-500/12 text-amber-800 dark:text-amber-200 text-xs flex flex-wrap items-center justify-between gap-2"
        >
          <span>
            本机浏览器临时存储空间已满，未删除任何未同步旧稿；当前正文完整保留在内存中，请保持联网自动保存或先备份留存。
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void handleCopyMemoryBackup()}
              className="px-2.5 py-1 rounded-lg border border-amber-500/40 bg-paper text-amber-800 dark:text-amber-200 hover:bg-amber-500/15 inline-flex items-center gap-1 cursor-pointer"
            >
              {quotaCopied ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
              <span>{quotaCopied ? '已复制' : '复制正文'}</span>
            </button>
            <button
              type="button"
              onClick={handleExportMemoryBackup}
              className="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white inline-flex items-center gap-1 cursor-pointer"
            >
              <Download className="w-3 h-3" />
              <span>导出 TXT 备份</span>
            </button>
          </div>
        </div>
      )}

      {/* 本地未同步草稿恢复条 */}
      {recoverableDraft && (
        <div className="px-4 py-2 border-b border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200 text-xs flex flex-wrap items-center justify-between gap-2">
          <span>
            检测到本机未同步草稿（
            {new Date(recoverableDraft.updatedAt).toLocaleString('zh-CN', {
              month: '2-digit',
              day: '2-digit',
              hour: '2-digit',
              minute: '2-digit',
            })}
            ，约 {formatWordCount(countNovelWords(recoverableDraft.contentText))}
            {recoverableDraft.baseVersion !== undefined &&
            baseVersion !== undefined &&
            recoverableDraft.baseVersion !== baseVersion
              ? `；基于旧版本 v${recoverableDraft.baseVersion}，云端当前为 v${baseVersion}，恢复将覆盖当前云端内容`
              : ''}
            ），是否恢复？
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleRestoreLocalDraft}
              className="px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs cursor-pointer"
            >
              恢复草稿
            </button>
            <button
              type="button"
              onClick={handleDiscardLocalDraft}
              className="px-2.5 py-1 rounded-lg border border-amber-500/40 text-amber-800 dark:text-amber-200 hover:bg-amber-500/15 text-xs cursor-pointer"
            >
              丢弃
            </button>
          </div>
        </div>
      )}

      {/* 版本冲突提醒条 */}
      {saveState === 'conflict' && (
        <div className="px-4 py-2 border-b border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-200 text-xs flex flex-wrap items-center justify-between gap-2">
          <span>
            本章已在其他页面更新，为避免覆盖已暂停保存。你刚写的内容已暂存在本地草稿，建议先复制留存后再加载最新版。
          </span>
          {onResolveConflictReload && (
            <button
              type="button"
              onClick={onResolveConflictReload}
              className="px-3 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs shrink-0 cursor-pointer"
            >
              重新加载云端最新版
            </button>
          )}
        </div>
      )}

      {/* Ctrl+/ 或 ⌘+/ 轻量悬浮 AI 指令条（唤起右侧小豹） */}
      {ctrlSlashOpen && (onInlineXiaobaoPrompt || onQuickAiAction) && (
        <div className="px-4 py-2.5 border-b border-brand-border bg-brand-soft/60 flex items-center gap-2 flex-wrap">
          <span className="text-xs font-semibold text-brand flex items-center gap-1">
            <Sparkles className="w-3.5 h-3.5" />
            <span>唤起小豹</span>
          </span>
          <input
            type="text"
            autoFocus
            value={inlinePrompt}
            onChange={(e) => setInlinePrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && inlinePrompt.trim()) {
                if (onInlineXiaobaoPrompt) onInlineXiaobaoPrompt(inlinePrompt.trim());
                else onQuickAiAction?.('replace', inlinePrompt.trim());
                setInlinePrompt('');
                setCtrlSlashOpen(false);
              }
            }}
            placeholder="告诉小豹怎么改或怎么续写，按回车发送（已选中的段落会一并带过去）"
            className="flex-1 min-w-[220px] px-3 py-1.5 text-xs rounded-lg border border-brand-border bg-paper text-ink placeholder:text-ink-muted focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15"
          />
          <button
            type="button"
            onClick={() => {
              if (inlinePrompt.trim()) {
                if (onInlineXiaobaoPrompt) onInlineXiaobaoPrompt(inlinePrompt.trim());
                else onQuickAiAction?.('replace', inlinePrompt.trim());
                setInlinePrompt('');
                setCtrlSlashOpen(false);
              }
            }}
            className="px-3 py-1.5 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand transition cursor-pointer"
          >
            发给小豹
          </button>
          <button
            type="button"
            onClick={() => setCtrlSlashOpen(false)}
            className="text-ink-muted hover:text-ink cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* 独立正文 AI 工具面板（完全独立于右侧小豹对话） */}
      {editorAiPanelSlot}

      {/* 正文内联对比吸顶操作条（具体对比内容直接在下方正文稿纸中全幅展开） */}
      {pendingDiff && (
        <div className="px-4 py-2 border-b border-brand-border bg-brand-soft/65 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs min-w-0">
            <span className="px-2 py-0.5 rounded-md bg-brand-solid text-on-brand text-[11px] font-medium shrink-0">
              {pendingDiff.scope === 'document' ? '整章正文对比中' : '选段对比中'}
            </span>
            <span className="text-ink-secondary truncate">
              {pendingDiff.staleWarning
                ? pendingDiff.staleWarning
                : '红色删除线为原文，绿色底纹为改写建议，确认替换前自动保留历史版本'}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {pendingDiff.staleWarning ? (
              pendingDiff.scope === 'document' ? (
                <button
                  type="button"
                  onClick={() => confirmApplyDiff(true)}
                  className="px-3 py-1 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand cursor-pointer"
                >
                  仍以精修稿覆盖整章
                </button>
              ) : (
                <button
                  type="button"
                  onClick={applyDiffAsCursorInsert}
                  className="px-3 py-1 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand cursor-pointer"
                >
                  改为光标处插入
                </button>
              )
            ) : (
              <button
                type="button"
                onClick={() => confirmApplyDiff(false)}
                className="px-3 py-1 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand flex items-center gap-1 transition cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                <span>{pendingDiff.scope === 'document' ? '确认应用整章修改' : '确认替换'}</span>
              </button>
            )}
            <button
              type="button"
              disabled={diffApplying}
              onClick={() => {
                if (!diffApplying) setPendingDiff(null);
              }}
              className="px-3 py-1 text-xs rounded-lg border border-line-strong bg-paper text-ink-secondary hover:bg-subtle cursor-pointer disabled:opacity-50"
            >
              放弃
            </button>
          </div>
        </div>
      )}

      {/* 历史版本折叠条 */}
      {revOpen && (
        <div className="px-5 py-3 border-b border-line bg-surface text-ink max-h-48 overflow-y-auto">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-semibold">章节历史版本（正文润色、续写或小豹入稿替换前自动备份）</span>
            <button type="button" onClick={() => setRevOpen(false)} className="cursor-pointer">
              <X className="w-3.5 h-3.5 text-ink-muted hover:text-ink" />
            </button>
          </div>
          {revisions.length === 0 ? (
            <p className="text-xs text-ink-muted">
              暂无历史版本（使用正文工具替换、续写或小豹入稿时会自动备份旧版本）。
            </p>
          ) : (
            <div className="space-y-1.5">
              {revisions.map((r) => (
                <div
                  key={r.id}
                  className="flex items-center justify-between text-xs py-1.5 border-b border-line/70 last:border-0"
                >
                  <div>
                    <span className="font-medium text-ink">{r.reason}</span>
                    <span className="text-ink-muted ml-2 tabular-nums">
                      v{r.version} · {formatWordCount(r.wordCount)} ·{' '}
                      {new Date(r.createdAt).toLocaleString('zh-CN')}
                    </span>
                  </div>
                  {onRestoreRevision && (
                    <button
                      type="button"
                      onClick={() =>
                        setDialog({
                          mode: 'confirm',
                          title: `恢复到历史版本 v${r.version}？`,
                          description:
                            '恢复该历史版本前，系统会自动备份你当前的正文内容，随时可以再切回来。',
                          confirmLabel: '确认恢复',
                          onConfirm: async () => {
                            await onRestoreRevision(r.id);
                            setRevOpen(false);
                          },
                        })
                      }
                      className="px-2 py-0.5 rounded bg-brand-soft text-brand hover:bg-brand-solid hover:text-on-brand flex items-center gap-1 transition cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>恢复</span>
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 舒展高屏占比稿纸编辑区（960px 宽幅 + 纸面微浮阴影） */}
      <div className="flex-1 overflow-y-auto px-2.5 sm:px-5 py-3.5 sm:py-4">
        <div className="max-w-[960px] w-full mx-auto space-y-4">
          {/* 上方相邻章节 */}
          {crossChapterEnabled &&
            prevChapters.map((ch) => (
              <div
                key={ch.id}
                onClick={() => onSwitchChapter?.(ch.id)}
                className="rounded-[10px] border border-line bg-paper/70 hover:bg-paper text-ink-secondary p-5 sm:px-10 sm:py-7 cursor-pointer opacity-70 hover:opacity-100 transition"
              >
                <div className="flex items-center justify-between mb-4 pb-2 border-b border-dashed border-line-strong/60">
                  <span className="text-base font-semibold text-ink">{ch.title}</span>
                  <span className="text-[11px] text-ink-muted tabular-nums">
                    {formatWordCount(ch.wordCount)} · 点击切换编辑
                  </span>
                </div>
                <div className="text-[15.5px] leading-[1.92] whitespace-pre-wrap line-clamp-12">
                  {ch.contentText || '（本章暂无正文）'}
                </div>
              </div>
            ))}

          {/* 当前活跃稿纸 */}
          <div
            className={`rounded-[10px] border border-line bg-paper shadow-paper px-5 sm:px-10 py-6 sm:py-8 min-h-[calc(100vh-168px)] luobi-editor ${
              indentMode ? 'luobi-indent' : ''
            }`}
          >
            {onTitleChange ? (
              <input
                type="text"
                value={title}
                onChange={(e) => onTitleChange(e.target.value)}
                placeholder="请输入标题"
                className="w-full text-[21px] sm:text-[24px] font-semibold tracking-tight text-ink placeholder:text-ink-muted mb-6 bg-transparent focus:outline-none border-b border-line focus:border-brand pb-3 transition"
              />
            ) : (
              <h2 className="text-[21px] sm:text-[24px] font-semibold tracking-tight text-ink mb-6 pb-3 border-b border-line">
                {title}
              </h2>
            )}

            {/* 正文编辑器保持挂载以锁定选区与撤销栈，进入内联对比时由同排版内联对比视图接管 */}
            <div className={pendingDiff ? 'hidden' : undefined}>
              <EditorContent editor={editor} />
            </div>

            {pendingDiff && (
              <div className="text-[16.5px] leading-[1.94] tracking-[0.015em] text-ink space-y-3">
                {pendingDiff.beforeText.trim() && (
                  <div className="text-ink-secondary/75 space-y-2.5">
                    {pendingDiff.beforeText.split('\n').map((para, idx) =>
                      para.trim() ? (
                        <p key={`b-${idx}`} className={indentMode ? 'indent-[2em]' : ''}>
                          {para}
                        </p>
                      ) : null,
                    )}
                  </div>
                )}

                <div
                  ref={diffAnchorRef}
                  className="rounded-xl border border-brand-border border-l-[3px] border-l-brand bg-brand-soft/20 px-4 sm:px-5 py-4 my-3 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs pb-2 border-b border-brand-border/60">
                    <span className="font-semibold text-brand">{pendingDiff.title}</span>
                    <span className="text-ink-muted tabular-nums">
                      原 {formatWordCount(countNovelWords(pendingDiff.originalText))} → 新{' '}
                      {formatWordCount(countNovelWords(pendingDiff.replacementText))}
                    </span>
                  </div>

                  <div className="whitespace-pre-wrap break-words text-[16.5px] leading-[1.94]">
                    {diffLoading ? (
                      <div className="text-xs text-ink-muted py-3">正在计算正文差异对比…</div>
                    ) : (
                      diffSegments.map((seg, i) => (
                        <span
                          key={i}
                          className={
                            seg.removed ? 'luobi-diff-del' : seg.added ? 'luobi-diff-add' : undefined
                          }
                        >
                          {seg.value}
                        </span>
                      ))
                    )}
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2 pt-2.5 border-t border-brand-border/60">
                    {pendingDiff.staleWarning ? (
                      pendingDiff.scope === 'document' ? (
                        <button
                          type="button"
                          onClick={() => confirmApplyDiff(true)}
                          className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand cursor-pointer"
                        >
                          仍以精修稿覆盖整章
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={applyDiffAsCursorInsert}
                          className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand cursor-pointer"
                        >
                          改为光标处插入
                        </button>
                      )
                    ) : (
                      <button
                        type="button"
                        onClick={() => confirmApplyDiff(false)}
                        className="px-4 py-1.5 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand flex items-center gap-1 transition cursor-pointer shadow-xs"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>
                          {pendingDiff.scope === 'document' ? '确认应用整章修改' : '确认替换这段'}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={diffApplying}
                      onClick={() => {
                        if (!diffApplying) setPendingDiff(null);
                      }}
                      className="px-3.5 py-1.5 text-xs rounded-lg border border-line-strong bg-paper text-ink-secondary hover:bg-subtle cursor-pointer disabled:opacity-50"
                    >
                      放弃改写
                    </button>
                  </div>
                </div>

                {pendingDiff.afterText.trim() && (
                  <div className="text-ink-secondary/75 space-y-2.5">
                    {pendingDiff.afterText.split('\n').map((para, idx) =>
                      para.trim() ? (
                        <p key={`a-${idx}`} className={indentMode ? 'indent-[2em]' : ''}>
                          {para}
                        </p>
                      ) : null,
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 下方相邻章节 */}
          {crossChapterEnabled &&
            nextChapters.map((ch) => (
              <div
                key={ch.id}
                onClick={() => onSwitchChapter?.(ch.id)}
                className="rounded-[10px] border border-line bg-paper/70 hover:bg-paper text-ink-secondary p-5 sm:px-10 sm:py-7 cursor-pointer opacity-70 hover:opacity-100 transition"
              >
                <div className="flex items-center justify-between mb-4 pb-2 border-b border-dashed border-line-strong/60">
                  <span className="text-base font-semibold text-ink">{ch.title}</span>
                  <span className="text-[11px] text-ink-muted tabular-nums">
                    {formatWordCount(ch.wordCount)} · 点击切换编辑
                  </span>
                </div>
                <div className="text-[15.5px] leading-[1.92] whitespace-pre-wrap line-clamp-12">
                  {ch.contentText || '（本章暂无正文）'}
                </div>
              </div>
            ))}
        </div>
      </div>

      <DialogModal config={dialog} onClose={() => setDialog(null)} />
    </div>
  );
  }),
);

export type { ChapterDTO };
