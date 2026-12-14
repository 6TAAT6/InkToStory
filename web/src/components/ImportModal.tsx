import React, { useRef, useState } from 'react';
import { ChevronDown, ChevronRight, FileUp, Loader2, RefreshCw, X } from 'lucide-react';
import {
  formatWordCount,
  type ImportPreviewResult,
  type WorkAudience,
  type WorkPov,
} from '@luobi/shared';
import { apiFetch } from '../lib/api';
import { CustomSelect } from './CustomSelect';
import { ModalPortal } from './ModalPortal';

interface ImportModalProps {
  onClose: () => void;
  onImported: (workId: string) => void;
}

function getFileKey(f: File | null): string {
  if (!f) return '';
  return `${f.name}:${f.size}:${f.lastModified}`;
}

export function ImportModal({ onClose, onImported }: ImportModalProps) {
  const [file, setFile] = useState<File | null>(null);
  const [customRegex, setCustomRegex] = useState('');
  const [showCustomRule, setShowCustomRule] = useState(false);
  const [preview, setPreview] = useState<ImportPreviewResult | null>(null);
  const [previewMeta, setPreviewMeta] = useState<{ fileKey: string; regex: string } | null>(null);
  const [title, setTitle] = useState('');
  const [pov, setPov] = useState<WorkPov>('third_person');
  const [audience, setAudience] = useState<WorkAudience>('female');
  const [enqueueMemory, setEnqueueMemory] = useState(true);
  const [parsing, setParsing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState('');

  // 单调请求序号，防止旧识别响应覆盖新文件或新规则的预览
  const previewSeqRef = useRef(0);

  const currentFileKey = getFileKey(file);
  const isPreviewValid = Boolean(
    preview &&
      previewMeta &&
      !parsing &&
      previewMeta.fileKey === currentFileKey &&
      previewMeta.regex === customRegex.trim(),
  );
  const isRuleChangedSincePreview = Boolean(
    preview &&
      previewMeta &&
      !parsing &&
      previewMeta.fileKey === currentFileKey &&
      previewMeta.regex !== customRegex.trim(),
  );

  async function runPreview(selectedFile: File, regexStr: string) {
    const seq = ++previewSeqRef.current;
    const trimmedRegex = regexStr.trim();
    const targetFileKey = getFileKey(selectedFile);

    setError('');
    setParsing(true);
    setPreview(null);
    setPreviewMeta(null);

    try {
      const fd = new FormData();
      fd.append('file', selectedFile);
      if (trimmedRegex) {
        fd.append('customChapterRegex', trimmedRegex);
      }
      const res = await apiFetch<{ preview: ImportPreviewResult }>('/api/works/import/preview', {
        method: 'POST',
        body: fd,
      });
      if (previewSeqRef.current !== seq) return;
      setPreview(res.preview);
      setPreviewMeta({ fileKey: targetFileKey, regex: trimmedRegex });
      setTitle((prev) => prev || res.preview.suggestedTitle);
    } catch (err) {
      if (previewSeqRef.current !== seq) return;
      setPreview(null);
      setPreviewMeta(null);
      setShowCustomRule(true);
      setError(err instanceof Error ? err.message : '文档识别失败，请检查文件格式后重试');
    } finally {
      if (previewSeqRef.current === seq) {
        setParsing(false);
      }
    }
  }

  function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    setFile(f);
    setTitle('');
    void runPreview(f, customRegex);
  }

  async function handleConfirm() {
    if (!isPreviewValid || !preview || importing) return;
    setError('');
    setImporting(true);
    try {
      const res = await apiFetch<{ workId: string }>('/api/works/import/confirm', {
        method: 'POST',
        body: JSON.stringify({
          title: title.trim() || preview.suggestedTitle || '导入作品',
          pov,
          audience,
          tags: [],
          synopsis: '',
          enqueueMemory,
          volumes: preview.volumes.map((v) => ({
            title: v.title,
            chapters: v.chapters.map((c) => ({
              title: c.title,
              contentText: c.contentText,
            })),
          })),
        }),
      });
      onImported(res.workId);
    } catch (err) {
      setError(err instanceof Error ? err.message : '导入失败，请稍后重试');
    } finally {
      setImporting(false);
    }
  }

  return (
    <ModalPortal>
      <div
        className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
        onClick={() => !importing && onClose()}
      >
      <div
        className="luobi-modal-enter bg-paper text-ink rounded-2xl border border-line shadow-2xl w-full max-w-2xl max-h-[88vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-6 py-4 border-b border-line">
          <div>
            <h3 className="text-base font-semibold">导入已有作品</h3>
            <p className="text-xs text-ink-muted mt-0.5">
              支持 TXT、Word（.docx/.doc）、WPS（.wps）、PDF、RTF 与 Markdown，导入前可先核对分卷和章节
            </p>
          </div>
          <button
            type="button"
            disabled={importing}
            onClick={onClose}
            className="text-ink-muted hover:text-ink cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-4 flex-1">
          <label className="flex flex-col items-center justify-center border-2 border-dashed border-line-strong hover:border-brand rounded-xl py-6 px-4 bg-surface cursor-pointer transition">
            <FileUp className="w-7 h-7 text-brand mb-2" />
            <span className="text-sm font-medium text-ink">
              {file ? file.name : '点击选择本地 TXT、Word、WPS、PDF、RTF 或 Markdown 文件'}
            </span>
            <span className="text-xs text-ink-muted mt-1 text-center">
              单个文件不超过 30 MB；若需反复导出再导回修改，推荐优先使用 Word（.docx）格式
            </span>
            <input
              type="file"
              accept=".txt,.md,.markdown,.docx,.doc,.wps,.pdf,.rtf"
              onChange={handleFileSelect}
              className="hidden"
            />
          </label>

          {/* 折叠式自定义分章规则（默认收起，保持主流程极简） */}
          <div className="border border-line rounded-xl bg-surface px-3.5 py-2.5">
            <button
              type="button"
              onClick={() => setShowCustomRule((v) => !v)}
              className="w-full flex items-center justify-between text-xs text-ink-secondary hover:text-brand cursor-pointer"
            >
              <span>分章识别不准？点此调整识别规则</span>
              {showCustomRule ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )}
            </button>

            {showCustomRule && (
              <div className="mt-2.5 pt-2.5 border-t border-line space-y-2">
                <p className="text-[11px] text-ink-muted">
                  默认自动识别“第X章 / 第X回 / 序章 / 番外”等常见标题；若你的章节标题格式特殊，可填写自定义匹配规则后点「重新识别」。
                </p>
                <div className="flex gap-2 items-center">
                  <input
                    type="text"
                    value={customRegex}
                    onChange={(e) => setCustomRegex(e.target.value)}
                    placeholder="留空自动识别，例如：^第[0-9一二三四五六七八九十百千万]+[章节回].*"
                    className="flex-1 px-3 py-1.5 text-xs bg-paper border border-line-strong rounded-lg text-ink focus:outline-none focus:border-brand"
                  />
                  <button
                    type="button"
                    disabled={!file || parsing}
                    onClick={() => file && void runPreview(file, customRegex)}
                    className="px-3 py-1.5 text-xs rounded-lg border border-line-strong bg-paper text-ink-secondary hover:border-brand hover:text-brand disabled:opacity-50 flex items-center gap-1 shrink-0 cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${parsing ? 'animate-spin' : ''}`} />
                    <span>重新识别</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          {isRuleChangedSincePreview && (
            <div className="text-xs text-amber-700 dark:text-amber-300 bg-amber-500/12 border border-amber-500/30 rounded-lg px-3 py-2 flex items-center justify-between gap-2">
              <span>识别规则已改动，请先点击「重新识别」更新分章预览后再导入。</span>
              <button
                type="button"
                onClick={() => file && void runPreview(file, customRegex)}
                className="px-2.5 py-1 rounded bg-amber-600 hover:bg-amber-700 text-white text-[11px] shrink-0 cursor-pointer"
              >
                立即重新识别
              </button>
            </div>
          )}

          {parsing && (
            <div className="flex items-center justify-center py-6 text-sm text-brand gap-2">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>正在自动识别分卷与章节...</span>
            </div>
          )}

          {error && (
            <div className="text-xs text-red-600 dark:text-red-300 bg-red-500/10 border border-red-500/25 rounded-lg px-3 py-2">
              {error}
            </div>
          )}

          {preview && !parsing && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-surface border border-line rounded-xl p-3">
                <div>
                  <label className="block text-[11px] text-ink-muted mb-1">作品名称</label>
                  <input
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs bg-paper border border-line-strong rounded-lg text-ink focus:outline-none focus:border-brand"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-ink-muted mb-1">故事视角</label>
                  <CustomSelect
                    value={pov}
                    onChange={(val) => setPov(val as WorkPov)}
                    className="w-full py-1.5 bg-paper"
                    options={[
                      { value: 'third_person', label: '第三人称' },
                      { value: 'first_person', label: '第一人称' },
                    ]}
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-ink-muted mb-1">目标读者</label>
                  <CustomSelect
                    value={audience}
                    onChange={(val) => setAudience(val as WorkAudience)}
                    className="w-full py-1.5 bg-paper"
                    options={[
                      { value: 'female', label: '女频' },
                      { value: 'male', label: '男频' },
                      { value: 'all', label: '全频' },
                    ]}
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-secondary px-1 tabular-nums">
                <div>
                  已识别 <strong className="text-brand">{preview.volumes.length}</strong> 卷、
                  <strong className="text-brand">{preview.totalChapters}</strong> 章，共{' '}
                  <strong className="text-brand">{formatWordCount(preview.totalWords)}</strong>
                </div>
                <label className="flex items-center gap-1.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={enqueueMemory}
                    onChange={(e) => setEnqueueMemory(e.target.checked)}
                    className="accent-brand"
                  />
                  <span>导入后在后台自动整理前文记忆（从最新章节开始，方便马上续写）</span>
                </label>
              </div>

              <div className="border border-line rounded-xl max-h-60 overflow-y-auto divide-y divide-line">
                {preview.volumes.map((vol, vIdx) => (
                  <div key={`${vol.title}-${vIdx}`} className="p-3">
                    <div className="flex items-center justify-between text-xs font-semibold text-ink mb-1.5">
                      <span>{vol.title}</span>
                      <span className="text-ink-muted font-normal tabular-nums">
                        {vol.chapters.length} 章 · {formatWordCount(vol.wordCount)}
                      </span>
                    </div>
                    <div className="space-y-1 pl-2">
                      {vol.chapters.slice(0, 30).map((ch, cIdx) => (
                        <div
                          key={`${ch.title}-${cIdx}`}
                          className="flex items-center justify-between text-xs text-ink-secondary"
                        >
                          <span className="truncate pr-3">{ch.title}</span>
                          <span className="text-ink-muted shrink-0 tabular-nums">
                            {formatWordCount(ch.wordCount)}
                          </span>
                        </div>
                      ))}
                      {vol.chapters.length > 30 && (
                        <div className="text-[11px] text-ink-muted pt-1">
                          ……本卷还有 {vol.chapters.length - 30} 章，确认导入后全部入库
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 px-6 py-4 border-t border-line bg-surface rounded-b-2xl">
          <button
            type="button"
            disabled={importing}
            onClick={onClose}
            className="px-4 py-2 text-xs rounded-lg border border-line-strong text-ink-secondary hover:bg-subtle cursor-pointer"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!isPreviewValid || importing}
            onClick={() => void handleConfirm()}
            className="px-5 py-2 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand disabled:opacity-50 transition cursor-pointer"
          >
            {importing ? '正在写入书库...' : '确认导入并进入写作'}
          </button>
        </div>
      </div>
    </div>
    </ModalPortal>
  );
}
