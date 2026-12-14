import {
  cleanAiOutputForEditor as sharedCleanAiOutputForEditor,
  computeParagraphAlignedDiff,
  defaultCharDiff,
  extractEditorDraft,
  plainTextToTiptapDoc,
  splitDraftDisplaySegments,
  type DiffSegment,
  type DraftBlock,
  type DraftTargetMode,
  type ExtractedDraftResult,
} from '@luobi/shared';

export {
  extractEditorDraft,
  splitDraftDisplaySegments,
  type DiffSegment,
  type DraftBlock,
  type DraftTargetMode,
  type ExtractedDraftResult,
};

export function parseTiptapJsonSafe(jsonStr: string | null | undefined, fallbackText = '') {
  if (jsonStr) {
    try {
      const parsed = JSON.parse(jsonStr);
      if (parsed && typeof parsed === 'object' && parsed.type === 'doc') {
        return parsed;
      }
    } catch {
      // 回退至纯文本
    }
  }
  return plainTextToTiptapDoc(fallbackText);
}

/**
 * 清洗 AI 回复内容准备写入编辑器：
 * 剥离多余对话客套、审稿清单与 Markdown 包装，只保留纯净正文或大纲。
 */
export function cleanAiOutputForEditor(
  raw: string,
  mode: DraftTargetMode = 'manuscript',
): string {
  return sharedCleanAiOutputForEditor(raw, mode);
}

/**
 * 从 AI 输出中自动推断章节标题（若首行形如“第十一章 xxx”或“第12章 xxx”）
 */
export function extractSuggestedChapterFromAi(
  raw: string,
  fallbackIndex: number,
  preCleaned = false,
): { title: string; body: string } {
  const cleaned = preCleaned ? raw.trim() : cleanAiOutputForEditor(raw, 'manuscript');
  const lines = cleaned.split('\n');
  const firstLine = (lines[0] || '').trim();
  const chapterHeadRe = /^(第[0-9零一二三四五六七八九十百千万两]+[章节回节].*)$/;
  if (chapterHeadRe.test(firstLine) && firstLine.length <= 60) {
    return {
      title: firstLine,
      body: lines.slice(1).join('\n').trim(),
    };
  }
  return {
    title: `第${fallbackIndex}章`,
    body: cleaned,
  };
}

const LARGE_SINGLE_PARA_THRESHOLD = 900;

/**
 * 计算中文小说正文改写的精准逐段逐字红绿对比：
 * 1. 先按 2-gram 相似度全局对齐新旧段落，彻底避免长章润色时整章标红、整章标绿；
 * 2. 常规段落直接走零依赖极速字符级 LCS Diff（<1ms），超长单段（>900字）按需回退 jsdiff；
 * 3. 完整保留未改动原文为正常字色，仅高亮实际增删改写的字词。
 */
export async function computeTextDiff(
  original: string,
  replacement: string,
): Promise<DiffSegment[]> {
  if (original === replacement) {
    return original ? [{ value: original }] : [];
  }

  const needsJsDiff =
    Math.max(original.length, replacement.length) > LARGE_SINGLE_PARA_THRESHOLD &&
    (!original.includes('\n') || !replacement.includes('\n'));

  if (!needsJsDiff) {
    return computeParagraphAlignedDiff(original, replacement, defaultCharDiff);
  }

  const { diffChars } = await import('diff');
  return computeParagraphAlignedDiff(original, replacement, (a, b) => {
    if (a.length * b.length <= 160_000) {
      return defaultCharDiff(a, b);
    }
    const parts = diffChars(a, b);
    return parts.map((p) => ({
      value: p.value,
      ...(p.added ? { added: true } : {}),
      ...(p.removed ? { removed: true } : {}),
    }));
  });
}

export function plainTextToHtmlParagraphs(text: string): string {
  const lines = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return '<p></p>';
  return lines
    .map((line) => {
      const escaped = line
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      return `<p>${escaped}</p>`;
    })
    .join('');
}
