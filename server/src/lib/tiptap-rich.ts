import { extractPlainTextFromTiptap, plainTextToTiptapDoc } from '@luobi/shared';

interface TiptapNode {
  type: string;
  attrs?: Record<string, unknown>;
  marks?: Array<Record<string, unknown>>;
  text?: string;
  content?: TiptapNode[];
}

const LEAF_TEXT_BLOCK_TYPES = new Set(['paragraph', 'heading', 'codeBlock']);

function parseDocSafe(existingJsonStr: string | null | undefined, fallbackText = ''): TiptapNode {
  if (existingJsonStr) {
    try {
      const parsed = JSON.parse(existingJsonStr) as TiptapNode;
      if (parsed && typeof parsed === 'object' && parsed.type === 'doc') {
        const content = Array.isArray(parsed.content) ? parsed.content : [];
        return { ...parsed, content: content.length > 0 ? content : [{ type: 'paragraph' }] };
      }
    } catch {
      // 回退纯文本构造
    }
  }
  return plainTextToTiptapDoc(fallbackText) as unknown as TiptapNode;
}

function buildParagraphNodesFromText(text: string): TiptapNode[] {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.trim()) return [];
  const doc = plainTextToTiptapDoc(normalized) as unknown as TiptapNode;
  return Array.isArray(doc.content) ? doc.content : [];
}

function isEmptyParagraphNode(node: TiptapNode | undefined): boolean {
  if (!node || node.type !== 'paragraph') return false;
  if (!Array.isArray(node.content) || node.content.length === 0) return true;
  return node.content.every(
    (child) => child.type === 'text' && (!child.text || child.text.length === 0),
  );
}

/**
 * 在已有 Tiptap 文档末尾追加纯文本段落，100% 保留原有段落的全部富文本节点与格式标记（加粗/斜体/对齐/引用块等）。
 */
export function appendPlainTextToTiptapDoc(
  existingJsonStr: string | null | undefined,
  existingPlainText: string,
  appendText: string,
): { docJson: string; text: string } {
  const trimmedAppend = appendText.trim();
  const doc = parseDocSafe(existingJsonStr, existingPlainText);
  if (!trimmedAppend) {
    return {
      docJson: JSON.stringify(doc),
      text: extractPlainTextFromTiptap(doc),
    };
  }
  const appendedNodes = buildParagraphNodesFromText(trimmedAppend);
  const baseNodes = Array.isArray(doc.content) ? [...doc.content] : [];
  const nextNodes =
    baseNodes.length === 1 && isEmptyParagraphNode(baseNodes[0])
      ? appendedNodes
      : [...baseNodes, ...appendedNodes];
  const nextDoc: TiptapNode = {
    ...doc,
    content: nextNodes.length > 0 ? nextNodes : [{ type: 'paragraph' }],
  };
  return {
    docJson: JSON.stringify(nextDoc),
    text: extractPlainTextFromTiptap(nextDoc),
  };
}

/** 仅计算严格叶子块内的内联纯文本；若含不支持的非常规子块返回 null 拒绝盲改 */
function extractLeafInlineText(node: TiptapNode): string | null {
  if (!Array.isArray(node.content) || node.content.length === 0) return '';
  let out = '';
  for (const child of node.content) {
    if (child.type === 'text' && typeof child.text === 'string') {
      out += child.text;
    } else if (child.type === 'hardBreak') {
      out += '\n';
    } else {
      return null;
    }
  }
  return out;
}

interface LeafBlockRef {
  parentContent: TiptapNode[];
  indexInParent: number;
  node: TiptapNode;
  text: string;
  start: number;
  end: number;
}

/** 已知可安全跳过（不承载文本且不参与局部跨块合并）的分隔节点 */
const IGNORABLE_NON_TEXT_BLOCK_TYPES = new Set(['horizontalRule']);

/** 递归收集文档中全部叶子文本块（穿透 blockquote / bulletList / orderedList / listItem 等容器） */
function collectLeafBlocks(
  containerContent: TiptapNode[],
  out: LeafBlockRef[],
): boolean {
  for (let i = 0; i < containerContent.length; i += 1) {
    const node = containerContent[i]!;
    if (LEAF_TEXT_BLOCK_TYPES.has(node.type)) {
      const text = extractLeafInlineText(node);
      if (text === null) return false;
      out.push({
        parentContent: containerContent,
        indexInParent: i,
        node,
        text,
        start: 0,
        end: 0,
      });
    } else if (IGNORABLE_NON_TEXT_BLOCK_TYPES.has(node.type)) {
      // 跳过无文本分割线，保留其索引间隔使跨分割线替换自动被连续性校验拦截
      continue;
    } else if (Array.isArray(node.content)) {
      if (!collectLeafBlocks(node.content, out)) return false;
    } else {
      return false;
    }
  }
  return true;
}

/** 在严格叶子块内按字符区间 [start, end) 替换内联文本，完整保留周围文本节点与原有 marks */
function replaceInlineRange(
  children: TiptapNode[],
  start: number,
  end: number,
  replacement: string,
): TiptapNode[] {
  const result: TiptapNode[] = [];
  let cursor = 0;
  let inserted = false;

  const pushReplacement = (inheritMarks?: Array<Record<string, unknown>>) => {
    if (inserted) return;
    inserted = true;
    if (!replacement) return;
    const parts = replacement.split('\n');
    parts.forEach((part, idx) => {
      if (idx > 0) {
        result.push({ type: 'hardBreak' });
      }
      if (part.length > 0) {
        const textNode: TiptapNode = { type: 'text', text: part };
        if (inheritMarks && inheritMarks.length > 0) {
          textNode.marks = inheritMarks.map((m) => ({ ...m }));
        }
        result.push(textNode);
      }
    });
  };

  for (const child of children) {
    if (child.type === 'text' && typeof child.text === 'string') {
      const len = child.text.length;
      const nodeStart = cursor;
      const nodeEnd = cursor + len;
      cursor = nodeEnd;

      if (nodeEnd <= start || nodeStart >= end) {
        result.push(child);
        continue;
      }

      const beforeLen = Math.max(0, start - nodeStart);
      const afterOffset = Math.min(len, end - nodeStart);
      if (beforeLen > 0) {
        result.push({ ...child, text: child.text.slice(0, beforeLen) });
      }
      if (!inserted) {
        pushReplacement(child.marks);
      }
      if (afterOffset < len) {
        result.push({ ...child, text: child.text.slice(afterOffset) });
      }
    } else if (child.type === 'hardBreak') {
      const nodeStart = cursor;
      const nodeEnd = cursor + 1;
      cursor = nodeEnd;
      if (nodeEnd <= start || nodeStart >= end) {
        result.push(child);
      } else if (!inserted) {
        pushReplacement(undefined);
      }
    }
  }

  if (!inserted) {
    pushReplacement(undefined);
  }
  return result;
}

function sliceLeafInline(node: TiptapNode, from: number, to: number): TiptapNode[] {
  const children = Array.isArray(node.content) ? node.content : [];
  const sliced: TiptapNode[] = [];
  let cursor = 0;

  for (const child of children) {
    if (child.type === 'text' && typeof child.text === 'string') {
      const len = child.text.length;
      const s = Math.max(from, cursor) - cursor;
      const e = Math.min(to, cursor + len) - cursor;
      cursor += len;
      if (e > s) {
        sliced.push({ ...child, text: child.text.slice(s, e) });
      }
    } else if (child.type === 'hardBreak') {
      if (cursor >= from && cursor + 1 <= to) {
        sliced.push(child);
      }
      cursor += 1;
    }
  }
  return sliced;
}

/**
 * 构造保留原始下标映射的规范化文本视图，用于处理模型在局部替换时常见的无害排版差异：
 * - 连续空行/多换行统一为单个换行；
 * - 忽略每行首尾的普通空格、制表符、全角空格(\u3000)与不间断空格(\u00a0)；
 * - 可选将直引号/弯引号、半角省略号统一比较（仅在严格匹配失败且全局唯一命中时启用）。
 */
function buildNormalizedTextMap(
  text: string,
  options: { foldPunctuation: boolean },
): { normalized: string; origStartAt: number[]; origEndAt: number[] } {
  const chars: string[] = [];
  const origStartAt: number[] = [];
  const origEndAt: number[] = [];
  const lines = text.split('\n');
  let offset = 0;

  const normalizeChar = (ch: string): string => {
    if (!options.foldPunctuation) return ch;
    if (ch === '“' || ch === '”' || ch === '「' || ch === '」') return '"';
    if (ch === '‘' || ch === '’' || ch === '『' || ch === '』') return "'";
    return ch;
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const rawLine = lines[lineIdx]!;
    const lineStart = offset;
    offset += rawLine.length + 1; // +1 对应 '\n'

    // 跳过行首/行尾无害空白与全角缩进
    let start = 0;
    let end = rawLine.length;
    while (start < end && /[\t \u00a0\u3000]/.test(rawLine[start]!)) start += 1;
    while (end > start && /[\t \u00a0\u3000]/.test(rawLine[end - 1]!)) end -= 1;

    // 忽略纯空行，把相邻非空行之间统一映射为单个 '\n'
    if (start === end) continue;

    if (chars.length > 0) {
      // 段间换行映射到上一有效字符末尾与当前行有效起点之间
      chars.push('\n');
      origStartAt.push(origEndAt[origEndAt.length - 1]!);
      origEndAt.push(lineStart + start);
    }

    for (let i = start; i < end; i += 1) {
      const ch = rawLine[i]!;
      if (options.foldPunctuation && ch === '…') {
        // 把中文省略号统一折叠为单个标记，同时兼容 3~6 个英文点
        if (chars.length > 0 && chars[chars.length - 1] === '…') {
          origEndAt[origEndAt.length - 1] = lineStart + i + 1;
        } else {
          chars.push('…');
          origStartAt.push(lineStart + i);
          origEndAt.push(lineStart + i + 1);
        }
        continue;
      }
      if (options.foldPunctuation && ch === '.' && rawLine.slice(i, i + 3) === '...') {
        let dotEnd = i + 3;
        while (dotEnd < end && rawLine[dotEnd] === '.') dotEnd += 1;
        if (chars.length > 0 && chars[chars.length - 1] === '…') {
          origEndAt[origEndAt.length - 1] = lineStart + dotEnd;
        } else {
          chars.push('…');
          origStartAt.push(lineStart + i);
          origEndAt.push(lineStart + dotEnd);
        }
        i = dotEnd - 1;
        continue;
      }
      chars.push(normalizeChar(ch));
      origStartAt.push(lineStart + i);
      origEndAt.push(lineStart + i + 1);
    }
  }

  return { normalized: chars.join(''), origStartAt, origEndAt };
}

/**
 * 在正文中安全唯一定位目标片段（四级递进，任一级命中多处立即拒改，绝不模糊误替）：
 * 1. 原始精确匹配；
 * 2. 去除首尾空白后的精确匹配；
 * 3. 规范化空行与行首/行尾缩进后的全局唯一匹配；
 * 4. 规范化空白 + 弯直引号/省略号变体后的全局唯一匹配。
 */
function locateUniqueSegmentRange(
  fullText: string,
  rawSegment: string,
): { start: number; end: number; normalizedFallback: boolean } {
  const tryExact = (candidate: string): { start: number; end: number; normalizedFallback: boolean } | null => {
    if (!candidate) return null;
    const first = fullText.indexOf(candidate);
    if (first === -1) return null;
    if (fullText.indexOf(candidate, first + 1) !== -1) {
      throw new Error('目标片段在正文中匹配到多处，请补充前后文使其唯一后再执行局部替换。');
    }
    return { start: first, end: first + candidate.length, normalizedFallback: false };
  };

  const directHit = tryExact(rawSegment);
  if (directHit) return directHit;

  const trimmed = rawSegment.trim();
  if (trimmed && trimmed !== rawSegment) {
    const trimmedHit = tryExact(trimmed);
    if (trimmedHit) return trimmedHit;
  }

  for (const foldPunctuation of [false, true]) {
    const normDoc = buildNormalizedTextMap(fullText, { foldPunctuation });
    const normSeg = buildNormalizedTextMap(rawSegment, { foldPunctuation }).normalized;
    if (!normSeg) continue;
    const first = normDoc.normalized.indexOf(normSeg);
    if (first === -1) continue;
    if (normDoc.normalized.indexOf(normSeg, first + 1) !== -1) {
      throw new Error('目标片段在正文中匹配到多处，请补充前后文使其唯一后再执行局部替换。');
    }
    const lastNormIdx = first + normSeg.length - 1;
    const origStart = normDoc.origStartAt[first];
    const origEnd = normDoc.origEndAt[lastNormIdx];
    if (origStart !== undefined && origEnd !== undefined && origEnd > origStart) {
      return { start: origStart, end: origEnd, normalizedFallback: true };
    }
  }

  throw new Error('未在当前章节正文中找到完全匹配的 targetSegment，请先调用 read_chapter 核对原文。');
}

/**
 * 在已有 Tiptap 文档中精准唯一替换 targetSegment：
 * - 递归定位真正叶子文本块（支持普通段落、标题，以及嵌套在 blockquote/列表项内的段落）；
 * - 完整保留父子容器结构、未触及段落及同段落内未选中的原有富文本 marks；
 * - 支持对段间空行数量、行首全角缩进、首尾空白及弯直引号差异进行安全唯一匹配；
 * - 若未命中、命中多处、或跨复杂嵌套结构无法安全无损映射时直接抛错拒绝，绝不静默降级为纯文本丢失排版。
 */
export function replaceSegmentInTiptapDoc(
  existingJsonStr: string | null | undefined,
  existingPlainText: string,
  targetSegment: string,
  replacementText: string,
): { docJson: string; text: string } {
  const seg = targetSegment.replace(/\r\n/g, '\n');
  let rep = replacementText.replace(/\r\n/g, '\n');
  if (!seg.trim()) {
    throw new Error('使用局部替换（replace_segment）时必须提供 targetSegment。');
  }

  const doc = parseDocSafe(existingJsonStr, existingPlainText);
  const fullText = extractPlainTextFromTiptap(doc);
  const { start: matchStart, end: matchEnd, normalizedFallback } = locateUniqueSegmentRange(
    fullText,
    seg,
  );
  // 若通过空行规范化命中且原文区间不含空行但模型习惯用 \n\n 分段，自动收拢替换文本中的双空行保持全文段距一致
  const matchedSlice = fullText.slice(matchStart, matchEnd);
  if (normalizedFallback && !matchedSlice.includes('\n\n') && seg.includes('\n\n') && rep.includes('\n\n')) {
    rep = rep.replace(/\n{2,}/g, '\n');
  }

  const topContent = Array.isArray(doc.content) ? doc.content : [];
  const leaves: LeafBlockRef[] = [];
  if (!collectLeafBlocks(topContent, leaves) || leaves.length === 0) {
    throw new Error('当前段落包含特殊排版节点，为防止丢失格式已拒绝局部替换，请缩小替换范围至纯文本段落内。');
  }

  // 逐字核对叶子块拼接文本是否与 extractPlainTextFromTiptap 完全一致（确保字符偏移零误差）
  let cursor = 0;
  for (let i = 0; i < leaves.length; i += 1) {
    if (i > 0) cursor += 1;
    const leaf = leaves[i]!;
    leaf.start = cursor;
    leaf.end = cursor + leaf.text.length;
    cursor = leaf.end;
  }
  const reconstructed = leaves.map((l) => l.text).join('\n');
  if (reconstructed !== fullText) {
    throw new Error('当前文档存在复杂嵌套排版，无法安全执行局部替换；请缩小 targetSegment 范围至单个普通段落内。');
  }

  const startLeafIdx = leaves.findIndex((b) => matchStart >= b.start && matchStart <= b.end);
  const endLeafIdx = leaves.findIndex((b) => matchEnd >= b.start && matchEnd <= b.end);

  if (startLeafIdx === -1 || endLeafIdx === -1) {
    throw new Error('未能安全定位到可替换的文本节点，为防止破坏排版已取消替换。');
  }

  const startLeaf = leaves[startLeafIdx]!;
  const endLeaf = leaves[endLeafIdx]!;
  // 跨块替换必须处于同一父容器且连续，绝不破坏跨容器父子结构（如半截在引用块内、半截在引用块外）
  if (startLeaf.parentContent !== endLeaf.parentContent) {
    throw new Error('目标片段跨越了不同的排版容器（如引用块内外），为保护原有排版请拆分为容器内分段替换。');
  }
  if (endLeaf.indexInParent - startLeaf.indexInParent !== endLeafIdx - startLeafIdx) {
    throw new Error('目标片段跨越了非连续容器节点，为保护原有排版请缩小替换范围。');
  }

  const parentList = startLeaf.parentContent;
  const repLines = rep.split('\n');

  if (startLeaf === endLeaf && repLines.length === 1) {
    const blk = startLeaf.node;
    const localStart = matchStart - startLeaf.start;
    const localEnd = matchEnd - startLeaf.start;
    const nextContent = replaceInlineRange(
      Array.isArray(blk.content) ? blk.content : [],
      localStart,
      localEnd,
      rep,
    );
    parentList[startLeaf.indexInParent] =
      nextContent.length > 0 ? { ...blk, content: nextContent } : { ...blk, content: undefined };
  } else {
    const firstBlk = startLeaf.node;
    const lastBlk = endLeaf.node;
    const prefixInline = sliceLeafInline(firstBlk, 0, matchStart - startLeaf.start);
    const suffixInline = sliceLeafInline(
      lastBlk,
      matchEnd - endLeaf.start,
      endLeaf.end - endLeaf.start,
    );

    const replacementBlocks: TiptapNode[] = [];
    if (repLines.length === 1) {
      const mergedInline: TiptapNode[] = [...prefixInline];
      if (repLines[0]) {
        mergedInline.push({ type: 'text', text: repLines[0] });
      }
      mergedInline.push(...suffixInline);
      replacementBlocks.push({
        type: firstBlk.type || 'paragraph',
        ...(firstBlk.attrs ? { attrs: firstBlk.attrs } : {}),
        ...(mergedInline.length > 0 ? { content: mergedInline } : {}),
      });
    } else {
      const headInline = [
        ...prefixInline,
        ...(repLines[0] ? [{ type: 'text', text: repLines[0] } as TiptapNode] : []),
      ];
      replacementBlocks.push({
        type: firstBlk.type || 'paragraph',
        ...(firstBlk.attrs ? { attrs: firstBlk.attrs } : {}),
        ...(headInline.length > 0 ? { content: headInline } : {}),
      });
      for (let k = 1; k < repLines.length - 1; k += 1) {
        const line = repLines[k]!;
        replacementBlocks.push(
          line ? { type: 'paragraph', content: [{ type: 'text', text: line }] } : { type: 'paragraph' },
        );
      }
      const tailLine = repLines[repLines.length - 1]!;
      const tailInline = [
        ...(tailLine ? [{ type: 'text', text: tailLine } as TiptapNode] : []),
        ...suffixInline,
      ];
      replacementBlocks.push({
        type: lastBlk.type || 'paragraph',
        ...(lastBlk.attrs ? { attrs: lastBlk.attrs } : {}),
        ...(tailInline.length > 0 ? { content: tailInline } : {}),
      });
    }

    parentList.splice(
      startLeaf.indexInParent,
      endLeaf.indexInParent - startLeaf.indexInParent + 1,
      ...replacementBlocks,
    );
  }

  return {
    docJson: JSON.stringify(doc),
    text: extractPlainTextFromTiptap(doc),
  };
}
