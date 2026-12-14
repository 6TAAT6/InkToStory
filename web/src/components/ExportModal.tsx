import React, { useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Check,
  CheckSquare,
  Download,
  FileArchive,
  FileText,
  FolderOpen,
  Loader2,
  Search,
  Square,
  X,
} from 'lucide-react';
import {
  formatWordCount,
  type ChapterSummaryDTO,
  type VolumeDTO,
  type WorkExportBundleMode,
  type WorkExportFormat,
  type WorkExportScope,
} from '@luobi/shared';
import { downloadWorkExport } from '../lib/api';
import { ModalPortal } from './ModalPortal';

interface ExportModalProps {
  workId: string;
  workTitle: string;
  volumes: VolumeDTO[];
  chapters: ChapterSummaryDTO[];
  currentChapterId: string | null;
  initialScope?: WorkExportScope;
  initialSingleChapterId?: string | null;
  /** 导出前回调：按实际导出范围刷盘并核对未保存修改，确保下载到最新内容 */
  onBeforeExport?: (scope: WorkExportScope) => Promise<boolean>;
  onClose: () => void;
  onSuccess?: (message: string) => void;
}

export function ExportModal({
  workId,
  workTitle,
  volumes,
  chapters,
  currentChapterId,
  initialScope,
  initialSingleChapterId,
  onBeforeExport,
  onClose,
  onSuccess,
}: ExportModalProps) {
  // 直接沿用服务端已按 sortOrder -> createdAt -> id 排好的卷章相对顺序，与工作台目录及导出文件 100% 一致
  const orderedVolumes = useMemo(() => {
    const chaptersByVol = new Map<string, ChapterSummaryDTO[]>();
    for (const ch of chapters) {
      const list = chaptersByVol.get(ch.volumeId) ?? [];
      list.push(ch);
      chaptersByVol.set(ch.volumeId, list);
    }
    return volumes.map((v) => ({
      volume: v,
      chapters: chaptersByVol.get(v.id) ?? [],
    }));
  }, [volumes, chapters]);

  const flatChapters = useMemo(
    () => orderedVolumes.flatMap((g) => g.chapters),
    [orderedVolumes],
  );

  const effectiveSingleId =
    (initialSingleChapterId && flatChapters.some((c) => c.id === initialSingleChapterId)
      ? initialSingleChapterId
      : null) ??
    (currentChapterId && flatChapters.some((c) => c.id === currentChapterId)
      ? currentChapterId
      : null) ??
    flatChapters[0]?.id ??
    null;

  const [scope, setScope] = useState<WorkExportScope>(
    initialScope ?? (effectiveSingleId ? 'single' : 'all'),
  );
  const [singleChapterId, setSingleChapterId] = useState<string | null>(effectiveSingleId);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => {
    if (effectiveSingleId) return new Set([effectiveSingleId]);
    return new Set(flatChapters.filter((c) => c.wordCount > 0).map((c) => c.id));
  });
  const [format, setFormat] = useState<WorkExportFormat>('docx');
  const [bundleMode, setBundleMode] = useState<WorkExportBundleMode>('merged');
  const [filterText, setFilterText] = useState('');
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !exporting) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [exporting, onClose]);

  const singleChapter = useMemo(
    () => flatChapters.find((c) => c.id === singleChapterId) ?? flatChapters[0] ?? null,
    [flatChapters, singleChapterId],
  );

  const targetChapters = useMemo(() => {
    if (scope === 'single') return singleChapter ? [singleChapter] : [];
    if (scope === 'all') return flatChapters;
    return flatChapters.filter((c) => selectedIds.has(c.id));
  }, [scope, singleChapter, flatChapters, selectedIds]);

  const totalSelectedWords = useMemo(
    () => targetChapters.reduce((sum, ch) => sum + (ch.wordCount || 0), 0),
    [targetChapters],
  );

  const supportsZipBundle = scope !== 'single' && targetChapters.length >= 2;

  const filteredGroups = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return orderedVolumes;
    return orderedVolumes
      .map((g) => ({
        volume: g.volume,
        chapters: g.chapters.filter(
          (ch) =>
            ch.title.toLowerCase().includes(q) || g.volume.title.toLowerCase().includes(q),
        ),
      }))
      .filter((g) => g.chapters.length > 0);
  }, [orderedVolumes, filterText]);

  const isFiltered = filterText.trim().length > 0;
  const visibleChapters = useMemo(
    () => filteredGroups.flatMap((g) => g.chapters),
    [filteredGroups],
  );
  const hiddenSelectedCount = useMemo(() => {
    if (!isFiltered) return 0;
    const visibleSet = new Set(visibleChapters.map((c) => c.id));
    let hidden = 0;
    for (const id of selectedIds) {
      if (!visibleSet.has(id)) hidden += 1;
    }
    return hidden;
  }, [isFiltered, visibleChapters, selectedIds]);

  const toggleChapter = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleVolume = (volChapters: ChapterSummaryDTO[]) => {
    const ids = volChapters.map((c) => c.id);
    const allChecked = ids.length > 0 && ids.every((id) => selectedIds.has(id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allChecked) {
        for (const id of ids) next.delete(id);
      } else {
        for (const id of ids) next.add(id);
      }
      return next;
    });
  };

  const selectWrittenOnly = () => {
    if (isFiltered) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const ch of visibleChapters) {
          if (ch.wordCount > 0) next.add(ch.id);
        }
        return next;
      });
      return;
    }
    setSelectedIds(new Set(flatChapters.filter((c) => c.wordCount > 0).map((c) => c.id)));
  };

  const selectAllChapters = () => {
    if (isFiltered) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const ch of visibleChapters) next.add(ch.id);
        return next;
      });
      return;
    }
    setSelectedIds(new Set(flatChapters.map((c) => c.id)));
  };

  const clearSelection = () => {
    if (isFiltered) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const ch of visibleChapters) next.delete(ch.id);
        return next;
      });
      return;
    }
    setSelectedIds(new Set());
  };

  async function handleExport() {
    setError('');
    if (targetChapters.length === 0) {
      setError(scope === 'selected' ? '请至少勾选 1 个章节' : '当前作品暂无可导出的章节');
      return;
    }
    const effectiveBundle: WorkExportBundleMode = supportsZipBundle ? bundleMode : 'merged';
    if (effectiveBundle === 'per_chapter_zip' && targetChapters.length > 500) {
      setError('单次每章独立打包最多支持 500 章，请分批勾选或改为合并导出');
      return;
    }

    setExporting(true);
    try {
      if (onBeforeExport) {
        const ok = await onBeforeExport(scope);
        if (!ok) {
          setExporting(false);
          return;
        }
      }
      const payload =
        scope === 'single'
          ? {
              scope: 'single' as const,
              format,
              chapterIds: [targetChapters[0]!.id],
              bundleMode: 'merged' as const,
            }
          : scope === 'selected'
            ? {
                scope: 'selected' as const,
                format,
                chapterIds: targetChapters.map((c) => c.id),
                bundleMode: effectiveBundle,
              }
            : {
                scope: 'all' as const,
                format,
                bundleMode: effectiveBundle,
              };

      const { fileName } = await downloadWorkExport(workId, payload, workTitle);
      onSuccess?.(`已开始下载：${fileName}`);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '导出失败，请稍后重试');
    } finally {
      setExporting(false);
    }
  }

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-4"
        onClick={() => {
          if (!exporting) onClose();
        }}
      >
        <div
          className="w-full max-w-xl max-h-[88vh] flex flex-col rounded-2xl bg-surface border border-line shadow-2xl overflow-hidden text-ink"
          onClick={(e) => e.stopPropagation()}
        >
          {/* 顶部标题 */}
          <div className="px-5 py-4 border-b border-line flex items-center justify-between shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-brand-soft text-brand flex items-center justify-center shrink-0">
                <Download className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-ink truncate">导出下载 · 《{workTitle}》</h3>
                <p className="text-xs text-ink-muted">支持单章、多章勾选或整本书直接导出 Word / TXT</p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={exporting}
              className="p-1.5 rounded-lg text-ink-muted hover:text-ink hover:bg-hover transition cursor-pointer disabled:opacity-40"
              aria-label="关闭导出窗口"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* 主体 */}
          <div className="p-5 overflow-y-auto space-y-4 flex-1">
            {/* 1. 导出范围 */}
            <div className="space-y-2">
              <div className="text-xs font-medium text-ink-secondary">导出范围</div>
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    {
                      key: 'single' as const,
                      label: '单章导出',
                      desc: '只下 1 章干净正文',
                      icon: <FileText className="w-4 h-4" />,
                    },
                    {
                      key: 'selected' as const,
                      label: '自选多章',
                      desc: '勾选任意章或整卷',
                      icon: <CheckSquare className="w-4 h-4" />,
                    },
                    {
                      key: 'all' as const,
                      label: '整本书',
                      desc: `共 ${flatChapters.length} 章`,
                      icon: <BookOpen className="w-4 h-4" />,
                    },
                  ] as const
                ).map((item) => {
                  const active = scope === item.key;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => {
                        setScope(item.key);
                        setError('');
                      }}
                      className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                        active
                          ? 'border-brand-border bg-brand-soft/80 text-brand'
                          : 'border-line bg-paper hover:border-brand-border/60 text-ink'
                      }`}
                    >
                      <div className="flex items-center gap-1.5 font-medium text-xs">
                        {item.icon}
                        <span>{item.label}</span>
                      </div>
                      <div className="text-[11px] text-ink-muted mt-1 truncate">{item.desc}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 单章选择下拉 */}
            {scope === 'single' && (
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-ink-secondary">选择要下载的章节</div>
                {flatChapters.length === 0 ? (
                  <div className="text-xs text-ink-muted py-3 px-3 rounded-xl bg-paper border border-line">
                    暂无章节可导出
                  </div>
                ) : (
                  <select
                    value={singleChapter?.id ?? ''}
                    onChange={(e) => setSingleChapterId(e.target.value)}
                    className="w-full px-3 py-2 text-xs rounded-xl bg-paper border border-line text-ink focus:outline-none focus:border-brand-border"
                  >
                    {orderedVolumes.map((g) => (
                      <optgroup key={g.volume.id} label={g.volume.title}>
                        {g.chapters.map((ch) => (
                          <option key={ch.id} value={ch.id}>
                            {ch.title}（{formatWordCount(ch.wordCount)}）
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                )}
              </div>
            )}

            {/* 多章勾选列表 */}
            {scope === 'selected' && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="relative flex-1 min-w-[160px]">
                    <Search className="w-3.5 h-3.5 text-ink-muted absolute left-2.5 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={filterText}
                      onChange={(e) => setFilterText(e.target.value)}
                      placeholder="搜索卷名或章节标题…"
                      className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg bg-paper border border-line text-ink placeholder:text-ink-muted focus:outline-none focus:border-brand-border"
                    />
                  </div>
                  <div className="flex items-center gap-1.5 text-[11px]">
                    <button
                      type="button"
                      onClick={selectWrittenOnly}
                      disabled={isFiltered && visibleChapters.length === 0}
                      className="px-2 py-1 rounded-md border border-line bg-paper hover:bg-hover text-ink-secondary hover:text-ink cursor-pointer disabled:opacity-40"
                    >
                      {isFiltered ? '选中筛选内已写' : '全选已写'}
                    </button>
                    <button
                      type="button"
                      onClick={selectAllChapters}
                      disabled={isFiltered && visibleChapters.length === 0}
                      className="px-2 py-1 rounded-md border border-line bg-paper hover:bg-hover text-ink-secondary hover:text-ink cursor-pointer disabled:opacity-40"
                    >
                      {isFiltered ? '全选筛选结果' : '全选'}
                    </button>
                    <button
                      type="button"
                      onClick={clearSelection}
                      disabled={isFiltered && visibleChapters.length === 0}
                      className="px-2 py-1 rounded-md border border-line bg-paper hover:bg-hover text-ink-secondary hover:text-ink cursor-pointer disabled:opacity-40"
                    >
                      {isFiltered ? '取消筛选结果' : '清空'}
                    </button>
                  </div>
                </div>

                <div className="max-h-56 overflow-y-auto rounded-xl border border-line bg-paper divide-y divide-line">
                  {filteredGroups.length === 0 ? (
                    <div className="py-6 text-center text-xs text-ink-muted">未找到匹配的章节</div>
                  ) : (
                    filteredGroups.map(({ volume, chapters: volChs }) => {
                      const allVolChecked =
                        volChs.length > 0 && volChs.every((c) => selectedIds.has(c.id));
                      const checkedInVol = volChs.filter((c) => selectedIds.has(c.id)).length;
                      return (
                        <div key={volume.id} className="p-2">
                          <button
                            type="button"
                            onClick={() => toggleVolume(volChs)}
                            className="w-full flex items-center justify-between px-2 py-1.5 rounded-lg hover:bg-hover text-xs font-medium text-ink cursor-pointer"
                          >
                            <span className="flex items-center gap-2 truncate">
                              {allVolChecked ? (
                                <CheckSquare className="w-3.5 h-3.5 text-brand shrink-0" />
                              ) : (
                                <Square className="w-3.5 h-3.5 text-ink-muted shrink-0" />
                              )}
                              <FolderOpen className="w-3.5 h-3.5 text-ink-muted shrink-0" />
                              <span className="truncate">{volume.title}</span>
                            </span>
                            <span className="text-[11px] text-ink-muted shrink-0 ml-2">
                              {checkedInVol}/{volChs.length}
                            </span>
                          </button>
                          <div className="mt-1 space-y-0.5 pl-4">
                            {volChs.map((ch) => {
                              const checked = selectedIds.has(ch.id);
                              return (
                                <button
                                  key={ch.id}
                                  type="button"
                                  onClick={() => toggleChapter(ch.id)}
                                  className={`w-full flex items-center justify-between px-2 py-1.5 rounded-lg text-xs transition cursor-pointer ${
                                    checked
                                      ? 'bg-brand-soft/60 text-ink'
                                      : 'hover:bg-hover text-ink-secondary'
                                  }`}
                                >
                                  <span className="flex items-center gap-2 min-w-0">
                                    <span
                                      className={`w-3.5 h-3.5 rounded flex items-center justify-center border shrink-0 ${
                                        checked
                                          ? 'bg-brand-solid border-brand-solid text-on-brand'
                                          : 'border-line bg-surface'
                                      }`}
                                    >
                                      {checked && <Check className="w-2.5 h-2.5" />}
                                    </span>
                                    <span className="truncate">{ch.title}</span>
                                  </span>
                                  <span className="text-[11px] text-ink-muted shrink-0 ml-2">
                                    {ch.wordCount > 0 ? formatWordCount(ch.wordCount) : '未写'}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            {/* 2. 文件格式 */}
            <div className="space-y-2">
              <div className="text-xs font-medium text-ink-secondary">文件格式</div>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    { key: 'docx' as const, label: 'Word 文档（.docx）', desc: '保留标题与首行缩进排版' },
                    { key: 'txt' as const, label: '纯文本（.txt）', desc: '通用轻量，发平台或手机看方便' },
                  ] as const
                ).map((item) => {
                  const active = format === item.key;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => setFormat(item.key)}
                      className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                        active
                          ? 'border-brand-border bg-brand-soft/80 text-brand'
                          : 'border-line bg-paper hover:border-brand-border/60 text-ink'
                      }`}
                    >
                      <div className="text-xs font-medium">{item.label}</div>
                      <div className="text-[11px] text-ink-muted mt-0.5">{item.desc}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 3. 多章打包方式 */}
            {supportsZipBundle && (
              <div className="space-y-2">
                <div className="text-xs font-medium text-ink-secondary">多章导出方式</div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setBundleMode('merged')}
                    className={`p-2.5 rounded-xl border text-left transition cursor-pointer ${
                      bundleMode === 'merged'
                        ? 'border-brand-border bg-brand-soft/80 text-brand'
                        : 'border-line bg-paper hover:border-brand-border/60 text-ink'
                    }`}
                  >
                    <div className="text-xs font-medium">合并为 1 个文件</div>
                    <div className="text-[11px] text-ink-muted mt-0.5">按顺序合进同一份 .{format}</div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setBundleMode('per_chapter_zip')}
                    className={`p-2.5 rounded-xl border text-left transition cursor-pointer ${
                      bundleMode === 'per_chapter_zip'
                        ? 'border-brand-border bg-brand-soft/80 text-brand'
                        : 'border-line bg-paper hover:border-brand-border/60 text-ink'
                    }`}
                  >
                    <div className="flex items-center gap-1 text-xs font-medium">
                      <FileArchive className="w-3.5 h-3.5" />
                      <span>每章独立文件（.zip）</span>
                    </div>
                    <div className="text-[11px] text-ink-muted mt-0.5">
                      一章一份 .{format}，打包一次下载
                    </div>
                  </button>
                </div>
              </div>
            )}

            {error && (
              <div className="px-3 py-2 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-500">
                {error}
              </div>
            )}
          </div>

          {/* 底部汇总与下载按钮 */}
          <div className="px-5 py-3.5 border-t border-line bg-paper/60 flex items-center justify-between gap-3 shrink-0">
            <div className="text-xs text-ink-muted">
              已选 <span className="font-medium text-ink">{targetChapters.length}</span> 章
              {scope === 'selected' && hiddenSelectedCount > 0 && (
                <span className="text-[11px] text-ink-muted">（含 {hiddenSelectedCount} 章隐藏）</span>
              )}
              {' · 共 '}
              <span className="font-medium text-ink">{formatWordCount(totalSelectedWords)}</span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                disabled={exporting}
                className="px-3.5 py-1.5 rounded-lg border border-line bg-surface hover:bg-hover text-xs text-ink-secondary cursor-pointer disabled:opacity-40"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleExport()}
                disabled={exporting || targetChapters.length === 0}
                className="px-4 py-1.5 rounded-lg bg-brand-solid hover:opacity-95 text-on-brand text-xs font-medium flex items-center gap-1.5 transition cursor-pointer disabled:opacity-40"
              >
                {exporting ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>正在生成…</span>
                  </>
                ) : (
                  <>
                    <Download className="w-3.5 h-3.5" />
                    <span>立即下载</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
}
