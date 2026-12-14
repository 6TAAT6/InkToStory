/**
 * 全域唯一字数统计与纯文本提取工具
 * 首页卡片、左栏目录、中栏编辑区、交稿记录与整书导出必须全部复用本文件，保证口径完全一致。
 */

/**
 * 判断 UTF-16 码元是否为空白字符或零宽字符（与原正则 /[\s\u00A0\u200B-\u200D\uFEFF\u3000]/ 完全等价）
 */
function isWhitespaceOrZeroWidth(code: number): boolean {
  // 高频快速路径：ASCII 空白与常见中文/全角空格
  if (code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09 || code === 0x3000) {
    return true;
  }
  if (code < 0x20) {
    return code === 0x0b || code === 0x0c;
  }
  if (code < 0x00a0) {
    return false;
  }
  return (
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200d) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0xfeff
  );
}

/**
 * 统计网文字数：剔除所有空格、全角空格、换行、制表符与零宽字符，统计剩余可见字符数（含中英文及常规标点）。
 */
export function countNovelWords(text: string | null | undefined): number {
  if (!text) return 0;
  const len = text.length;
  let count = 0;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (isWhitespaceOrZeroWidth(code)) {
      continue;
    }
    // 处理 UTF-16 代理对（生僻汉字、Emoji 等按 1 个字计算）
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      }
    }
    count += 1;
  }
  return count;
}

/**
 * 保守估算中英文混合文本的 Token 数（用于上下文预算裁剪与 @ 引用预警）。
 * 中文字符按约 1.1 token、ASCII 字符按约 0.35 token 估算，偏保守以防超出模型上限。
 */
export function estimateTokens(text: string | null | undefined): number {
  if (!text) return 0;
  const len = text.length;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        other += 1;
        continue;
      }
    }
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 1.1 + other * 0.35);
}

/**
 * 格式化展示字数：
 * - compact = true 时，满 1 万字按“X.X 万字”展示（用于首页卡片等紧凑区域）
 * - compact = false 时，精确展示千分位数字（用于目录、编辑区状态栏与交稿统计）
 */
export function formatWordCount(count: number, compact = false): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  if (compact && safe >= 10000) {
    return `${(safe / 10000).toFixed(1)} 万字`;
  }
  return `${safe.toLocaleString('zh-CN')} 字`;
}

export interface TiptapNodeLike {
  type?: string;
  text?: string;
  content?: TiptapNodeLike[];
  attrs?: Record<string, unknown>;
}

/**
 * 从 Tiptap/ProseMirror JSON 结构提取规范纯文本：
 * 保留空段落与段首缩进，使导入与首次编辑后的文本形式完全一致。
 */
export function extractPlainTextFromTiptap(doc: unknown): string {
  if (!doc || typeof doc !== 'object') return '';
  const root = doc as TiptapNodeLike;
  const blocks: string[] = [];

  const collectInline = (node: TiptapNodeLike): string => {
    if (typeof node.text === 'string') return node.text;
    if (node.type === 'hardBreak') return '\n';
    if (!Array.isArray(node.content)) return '';
    return node.content.map(collectInline).join('');
  };

  const walk = (node: TiptapNodeLike): void => {
    const t = node.type;
    if (t === 'paragraph' || t === 'heading' || t === 'codeBlock') {
      blocks.push(collectInline(node));
      return;
    }
    if (t === 'listItem' || t === 'blockquote') {
      if (Array.isArray(node.content)) {
        for (const child of node.content) walk(child);
      }
      return;
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) walk(child);
    } else if (typeof node.text === 'string') {
      blocks.push(node.text);
    }
  };

  walk(root);
  if (blocks.length === 1 && blocks[0] === '') return '';
  return blocks.join('\n');
}

/**
 * 将纯文本转换为规范的 Tiptap 文档 JSON：
 * 保留段首缩进及段间空段落，确保导入原稿与编辑器保存往返不丢排版。
 */
export function plainTextToTiptapDoc(text: string | null | undefined): TiptapNodeLike {
  const normalized = (text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (normalized.length === 0) {
    return { type: 'doc', content: [{ type: 'paragraph' }] };
  }
  const rawLines = normalized.split('\n');
  const paragraphs: TiptapNodeLike[] = rawLines.map((line) =>
    line.length > 0
      ? {
          type: 'paragraph',
          content: [{ type: 'text', text: line }],
        }
      : { type: 'paragraph' },
  );

  return {
    type: 'doc',
    content: paragraphs,
  };
}
