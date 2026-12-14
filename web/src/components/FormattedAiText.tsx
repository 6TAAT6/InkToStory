import React, { useMemo } from 'react';
import { stripLeakedWorkspaceActionLog } from '@luobi/shared';

interface FormattedAiTextProps {
  text: string;
  /** 流式吐字中为 true：末尾附带脉动光标，并隐藏流式末尾半截系统记录前缀 */
  isStreaming?: boolean;
  /** 小豹工作台回复启用：剥离历史或模型误仿写的「[工作台操作记录：...]」 */
  stripWorkspaceActionLog?: boolean;
  /** 外层文字尺寸与行高覆盖（默认 13.5px / 1.78） */
  className?: string;
}

type MarkdownBlock =
  | { kind: 'code'; lang: string; content: string }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'hr' }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; items: Array<{ num: string; text: string }> }
  | { kind: 'paragraph'; lines: string[] };

/**
 * 轻量安全的行内 Markdown 渲染（纯 React 节点，不注入原始 HTML）：
 * 支持行内代码、**粗体**、__粗体__、~~删除线~~ 与保守的 *斜体*，流式未闭合符号原样保留不丢字。
 */
function renderInline(text: string, keyPrefix: string): React.ReactNode {
  const tokenRe =
    /(`[^`\n]+`|\*\*[^*\n](?:[^*\n]*[^*\n\s])?\*\*|__[^_\n](?:[^_\n]*[^_\n\s])?__|~~[^~\n]+~~|\*[^*\s\n](?:[^*\n]*[^*\s\n])?\*)/g;
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let idx = 0;

  for (const match of text.matchAll(tokenRe)) {
    const start = match.index ?? 0;
    const raw = match[0];
    if (start > lastIndex) {
      nodes.push(text.slice(lastIndex, start));
    }

    const key = `${keyPrefix}-${idx++}`;
    if (raw.startsWith('`') && raw.endsWith('`') && raw.length > 2) {
      nodes.push(
        <code
          key={key}
          className="px-1 py-0.5 rounded bg-subtle border border-line/80 text-[12px] font-mono text-ink"
        >
          {raw.slice(1, -1)}
        </code>,
      );
    } else if (
      ((raw.startsWith('**') && raw.endsWith('**')) ||
        (raw.startsWith('__') && raw.endsWith('__'))) &&
      raw.length > 4
    ) {
      nodes.push(
        <strong key={key} className="font-semibold text-ink">
          {raw.slice(2, -2)}
        </strong>,
      );
    } else if (raw.startsWith('~~') && raw.endsWith('~~') && raw.length > 4) {
      nodes.push(
        <del key={key} className="line-through text-ink-muted">
          {raw.slice(2, -2)}
        </del>,
      );
    } else if (raw.startsWith('*') && raw.endsWith('*') && raw.length > 2) {
      nodes.push(
        <em key={key} className="italic text-ink-secondary">
          {raw.slice(1, -1)}
        </em>,
      );
    } else {
      nodes.push(raw);
    }

    lastIndex = start + raw.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes.length === 1 ? nodes[0] : nodes;
}

const HEADING_RE = /^(#{1,4})\s+(.+)$/;
const HR_RE = /^(?:[-*_]\s*){3,}$/;
const QUOTE_RE = /^>\s?(.*)$/;
const UL_RE = /^[-*•]\s+(.+)$/;
const OL_RE = /^(\d{1,3})[.、]\s+(.+)$/;
const CODE_FENCE_RE = /^```([\w+-]*)\s*$/;

function parseMarkdownBlocks(raw: string): MarkdownBlock[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // 1. 围栏代码块
    const fenceOpen = CODE_FENCE_RE.exec(trimmed);
    if (fenceOpen) {
      const lang = fenceOpen[1] || '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        if ((lines[i] ?? '').trim().startsWith('```')) {
          i += 1;
          break;
        }
        codeLines.push(lines[i] ?? '');
        i += 1;
      }
      blocks.push({ kind: 'code', lang, content: codeLines.join('\n') });
      continue;
    }

    // 2. 标题
    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch) {
      blocks.push({
        kind: 'heading',
        level: headingMatch[1]!.length,
        text: headingMatch[2]!.trim(),
      });
      i += 1;
      continue;
    }

    // 3. 分割线
    if (HR_RE.test(trimmed)) {
      blocks.push({ kind: 'hr' });
      i += 1;
      continue;
    }

    // 4. 引用块
    if (QUOTE_RE.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const qm = QUOTE_RE.exec((lines[i] ?? '').trim());
        if (!qm) break;
        quoteLines.push(qm[1] ?? '');
        i += 1;
      }
      blocks.push({ kind: 'quote', lines: quoteLines });
      continue;
    }

    // 5. 无序列表
    if (UL_RE.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const curTrim = (lines[i] ?? '').trim();
        const um = UL_RE.exec(curTrim);
        if (!um) break;
        items.push(um[1]!);
        i += 1;
      }
      blocks.push({ kind: 'ul', items });
      continue;
    }

    // 6. 有序列表
    if (OL_RE.test(trimmed)) {
      const items: Array<{ num: string; text: string }> = [];
      while (i < lines.length) {
        const curTrim = (lines[i] ?? '').trim();
        const om = OL_RE.exec(curTrim);
        if (!om) break;
        items.push({ num: om[1]!, text: om[2]! });
        i += 1;
      }
      blocks.push({ kind: 'ol', items });
      continue;
    }

    // 7. 普通段落（遇到空行或其他块级结构时结束）
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? '';
      const curTrim = cur.trim();
      if (
        !curTrim ||
        CODE_FENCE_RE.test(curTrim) ||
        HEADING_RE.test(curTrim) ||
        HR_RE.test(curTrim) ||
        QUOTE_RE.test(curTrim) ||
        UL_RE.test(curTrim) ||
        OL_RE.test(curTrim)
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ kind: 'paragraph', lines: paraLines });
    }
  }

  return blocks;
}

const STREAM_CURSOR = (
  <span
    aria-hidden="true"
    className="inline-block w-[2px] h-[14px] ml-0.5 align-[-2px] rounded-full bg-brand animate-pulse"
  />
);

/**
 * 统一 AI 对话与审稿报告轻量排版组件：
 * - 渲染标题、加粗、行内代码、有序/无序列表、引用块、分割线与代码块；
 * - 兼容浅色/深色主题与窄侧栏换行，流式输出无闪烁。
 */
export const FormattedAiText = React.memo(function FormattedAiText({
  text,
  isStreaming = false,
  stripWorkspaceActionLog = false,
  className = 'text-[13.5px] leading-[1.78] text-ink',
}: FormattedAiTextProps) {
  const displayText = useMemo(
    () =>
      stripWorkspaceActionLog
        ? stripLeakedWorkspaceActionLog(text, { isStreaming })
        : text,
    [text, isStreaming, stripWorkspaceActionLog],
  );

  const blocks = useMemo(() => parseMarkdownBlocks(displayText), [displayText]);

  if (blocks.length === 0) {
    return isStreaming ? <div className={className}>{STREAM_CURSOR}</div> : null;
  }

  const lastIdx = blocks.length - 1;

  return (
    <div className={`space-y-2 break-words ${className}`}>
      {blocks.map((block, bIdx) => {
        const showCursor = isStreaming && bIdx === lastIdx;
        if (block.kind === 'code') {
          return (
            <div
              key={`c-${bIdx}`}
              className="rounded-lg border border-line bg-subtle/80 overflow-hidden"
            >
              {block.lang && (
                <div className="px-2.5 py-1 text-[10.5px] font-mono text-ink-muted border-b border-line/70">
                  {block.lang}
                </div>
              )}
              <pre className="px-3 py-2 overflow-x-auto text-[12px] leading-relaxed font-mono text-ink">
                <code>
                  {block.content}
                  {showCursor && STREAM_CURSOR}
                </code>
              </pre>
            </div>
          );
        }

        if (block.kind === 'heading') {
          const sizeClass =
            block.level <= 2
              ? 'text-[14px] font-semibold text-ink pt-1.5'
              : 'text-[13.5px] font-semibold text-ink pt-1';
          return (
            <div key={`h-${bIdx}`} className={sizeClass}>
              {renderInline(block.text, `h-${bIdx}`)}
              {showCursor && STREAM_CURSOR}
            </div>
          );
        }

        if (block.kind === 'hr') {
          return <hr key={`hr-${bIdx}`} className="border-0 border-t border-line/80 my-2" />;
        }

        if (block.kind === 'quote') {
          return (
            <blockquote
              key={`q-${bIdx}`}
              className="pl-3 py-0.5 border-l-2 border-brand-border text-ink-secondary space-y-1"
            >
              {block.lines.map((qLine, qi) => (
                <p key={`ql-${qi}`} className="whitespace-pre-wrap">
                  {renderInline(qLine, `q-${bIdx}-${qi}`)}
                  {showCursor && qi === block.lines.length - 1 && STREAM_CURSOR}
                </p>
              ))}
            </blockquote>
          );
        }

        if (block.kind === 'ul') {
          return (
            <ul key={`ul-${bIdx}`} className="space-y-1.5">
              {block.items.map((item, ii) => (
                <li key={`uli-${ii}`} className="flex items-start gap-2">
                  <span
                    aria-hidden="true"
                    className="mt-[0.62em] w-1.5 h-1.5 rounded-full bg-brand/70 shrink-0"
                  />
                  <span className="flex-1 min-w-0 whitespace-pre-wrap">
                    {renderInline(item, `ul-${bIdx}-${ii}`)}
                    {showCursor && ii === block.items.length - 1 && STREAM_CURSOR}
                  </span>
                </li>
              ))}
            </ul>
          );
        }

        if (block.kind === 'ol') {
          return (
            <ol key={`ol-${bIdx}`} className="space-y-2">
              {block.items.map((item, ii) => (
                <li key={`oli-${ii}`} className="flex items-start gap-1.5">
                  <span className="shrink-0 min-w-[1.5em] font-medium tabular-nums text-ink-secondary select-none">
                    {item.num}.
                  </span>
                  <span className="flex-1 min-w-0 whitespace-pre-wrap">
                    {renderInline(item.text, `ol-${bIdx}-${ii}`)}
                    {showCursor && ii === block.items.length - 1 && STREAM_CURSOR}
                  </span>
                </li>
              ))}
            </ol>
          );
        }

        return (
          <div key={`p-${bIdx}`} className="space-y-1">
            {block.lines.map((pLine, pi) => (
              <p key={`pl-${pi}`} className="whitespace-pre-wrap">
                {renderInline(pLine, `p-${bIdx}-${pi}`)}
                {showCursor && pi === block.lines.length - 1 && STREAM_CURSOR}
              </p>
            ))}
          </div>
        );
      })}
    </div>
  );
});
