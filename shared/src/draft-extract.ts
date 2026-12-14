export type DraftTargetMode = 'manuscript' | 'outline_or_note';

export interface DraftBlock {
  label: string;
  text: string;
}

export interface ExtractedDraftResult {
  /** 清洗提取后的最终可入稿内容 */
  text: string;
  /** 提取来源：标记区块 / 精修独立段落 / 审稿引用替换块 / 剥离前后对话 / 原样保留 */
  source: 'tagged' | 'revision_section' | 'blockquote_drafts' | 'stripped_chat' | 'unchanged';
  /** 是否自动剥离了对话客套、审稿清单或收尾建议 */
  strippedNoise: boolean;
  /** 剥离后剩余内容是否仍疑似纯审稿/讨论点评（而非可直接落稿的正文） */
  looksLikeCommentaryOnly: boolean;
  /** 识别出的独立可选入稿块（如多处替换片段或多段 <<<DRAFT>>>） */
  blocks: DraftBlock[];
}

export interface DisplaySegment {
  kind: 'text' | 'draft';
  label?: string;
  content: string;
  /** 仅流式生成尚未闭合的 <<<DRAFT>>> 块为 true */
  incomplete?: boolean;
}

const DRAFT_TAG_RE = /<<<DRAFT(?::([^>\n]{1,40}))?>>>([\s\S]*?)<<<END_DRAFT>>>/g;
const DRAFT_OPEN_RE = /<<<DRAFT(?::([^>\n]{1,40}))?>>>/;

const HR_LINE_RE = /^\s*(?:[-*_]\s*){3,}$/;
const QUOTE_START_RE = /^[\s　]*[“「『"‘]/;
const FULLWIDTH_INDENT_RE = /^　{2}/;

const AUDIT_SIGNAL_RE =
  /(?:本次审稿|审稿清单|审稿报告|硬性吃书|文本污染|文本粘贴污染|严重格式|修改方案|问题清单|防吃书|综合过审结论|阻断级|体验级|润色级|原句\s*(?:→|->)\s*改法|门禁禁用词|人物动作超载|章纲与正文错位|吃书拦截)/;

const REVISION_SECTION_HEADING_RE =
  /^(?:#{1,4}\s*)?(?:\*{1,2})?(?:[一二三四五六七八九十0-9]+[、.．]\s*)?(?:【)?(?:(?:完整|可直接替换的?|直接入稿的?|最终|修订后|修改后|精修|修正|重写后|润色后|改写后|替换用|更新后)(?:的)?(?:正文|修改稿|精修稿|修正稿|改写稿|成稿|版本|替换稿|替换正文|替换段落|段落|大纲|总纲|章纲|卷纲|细纲|设定|人物卡)|(?:可直接替换的?(?:修改稿|正文|精修稿|版本|大纲))|(?:修改后(?:的)?完整(?:正文|大纲)))(?:】)?(?:\*{1,2})?[:：]?\s*$/;

const TRAILING_SECTION_START_RE =
  /^(?:#{1,4}\s*)?(?:\*{1,2})?(?:【)?(?:小豹(?:的)?[\u4e00-\u9fa5A-Za-z0-9]{1,10}|(?:修改|改动|调整|润色|创作|伏笔|续写|核对|进度|确认|剧情|写作|章节|下一?章|后续|下一步)(?:说明|建议|提示|手记|小结|预告|复盘|备注|总结)|综合过审结论|过审结论|审稿结论|温馨提示|创作备注|备注|说明)(?:】)?(?:[:：](?:\*{1,2})?|(?:\*{1,2})?[:：]|(?:\*{1,2})?(?:\s|$))/;

const TRAILING_CHATTER_PARA_RE =
  /^(?:如果(?:你|您|需要|觉得|想要|希望|有需要)|若(?:你|您|需要|觉得)|需要我|要不要(?:我|先|直接|继续)|你(?:看这样|觉得怎么样|想要|希望)|您(?:看这样|觉得)|是否需要|欢迎(?:随时|继续)|有任何(?:问题|想法|调整)|接下来(?:需要|要不要|咱们|我们|可以|你想)|还想(?:怎么|继续|调整)|如需(?:修改|调整|继续|补充)|以上(?:是|为|就是).*?(?:建议|方案|修改|内容|调整)|(?:本章|本段|本节|全文|本次|共)(?:约|计|共)?\s*\d+\s*(?:字|词)|[（(【](?:本章|本段|本节|全文|本次)?(?:约|共|计)?\s*\d+\s*(?:字|词)[）)】])/;

const TRAILING_QUESTION_LINE_RE =
  /(?:需要我|要不要|是否需要|随时告诉我|可以吗|行吗|好不好|怎么样|继续写|直接开写|再帮你|为你展开|再调整).*?[？?]\s*$/;

const LEADING_ACK_RE =
  /^(?:好的|明白|收到|没问题|当然(?:可以)?|遵命|行|OK|ok|太好了|了解|好嘞)[，,！!。:：\s]/;

const LEADING_META_INTRO_RE =
  /^(?:(?:好的|明白|收到|没问题|当然|了解)[，,！!。\s]*)?(?:对照【|根据(?:你|您|上述|前文|总纲|章纲|设定|大纲|要求|本轮)|结合(?:你|您|前文|总纲|章纲|设定|大纲|伏笔|要求)|基于(?:你|您|当前|前文|总纲|设定)|已(?:为你|帮你|按要求|经为你|经帮你)|我(?:为你|帮你|给你|按|已经为你|已经帮你|先帮你)|下面(?:为你|帮你|是|为)|以下(?:是|为|就是)|这(?:是|里为你|里帮你)|本次(?:审稿|续写|润色|精修|改写|整理|核查|梳理)|针对(?:你|您|当前|本段|本章))/;

const LEADING_COLON_POINTER_RE =
  /(?:如下|如下表|如下内容|修改方案|审稿清单|精修稿|修正稿|正文|续写|大纲|章纲|卷纲|总纲|设定|人物卡|参考稿|版本|内容|建议|方案)\s*[:：]\s*$/;

const BLOCKQUOTE_REWRITE_INTRO_RE =
  /(?:替换|改为|修改为|修正为|改写为|精修|重写|修改稿|修正稿|替换稿|可直接使用|改后|修正后|调整后|参考版本)/;

function normalizeNewlines(raw: string): string {
  return raw.replace(/\r\n?/g, '\n');
}

function stripOuterCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const singleFence = /^```[\w-]*\n([\s\S]*?)\n```$/.exec(trimmed);
  if (singleFence) return singleFence[1]!.trim();
  return raw.replace(/^```[\w-]*\n?/gm, '').replace(/\n?```$/gm, '');
}

/** 清理入稿文本中的 Markdown 装饰符号 */
function cleanMarkdownForTarget(raw: string, mode: DraftTargetMode): string {
  const lines = stripOuterCodeFences(normalizeNewlines(raw)).split('\n');
  const cleanedLines: string[] = [];

  for (const originalLine of lines) {
    let line = originalLine;
    // 去掉行首引用符 `> `
    line = line.replace(/^\s*>\s?/, '');

    // 去掉孤立分割线
    if (HR_LINE_RE.test(line)) {
      if (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1] !== '') {
        cleanedLines.push('');
      }
      continue;
    }

    // 去掉 Markdown 标题前缀（保留标题文字本身）
    line = line.replace(/^#{1,6}\s+/, '');
    // 去掉加粗 / 斜体 / 行内代码包装
    line = line.replace(/\*\*(.*?)\*\*/g, '$1').replace(/__(.*?)__/g, '$1');
    if (mode === 'manuscript') {
      line = line.replace(/`([^`]+)`/g, '$1');
    }

    cleanedLines.push(line.trimEnd());
  }

  return cleanedLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isLikelyNarrativeParagraph(para: string): boolean {
  const trimmed = para.trim();
  if (!trimmed) return false;
  if (QUOTE_START_RE.test(trimmed) || FULLWIDTH_INDENT_RE.test(para)) return true;
  return false;
}

function isLeadingMetaParagraph(para: string): boolean {
  const trimmed = para.trim();
  if (!trimmed) return true;
  if (HR_LINE_RE.test(trimmed)) return true;
  if (isLikelyNarrativeParagraph(para)) return false;

  // 明显的审稿开场白（如“对照【全书总纲】……本次审稿共抓出……”）
  if (/^对照【/.test(trimmed) && /(?:审稿|核查|检查|抓出|发现|清单|问题)/.test(trimmed)) {
    return true;
  }

  // 短小的“以下是……”指针句
  if (trimmed.length <= 160 && LEADING_COLON_POINTER_RE.test(trimmed)) {
    return true;
  }

  // 明确对话客套开场白（长度受限防止误伤长正文）
  if (trimmed.length <= 220) {
    if (LEADING_ACK_RE.test(trimmed)) return true;
    if (
      LEADING_META_INTRO_RE.test(trimmed) &&
      (/[:：]\s*$/.test(trimmed) ||
        /(?:如下|以下|方案|清单|审稿|续写|润色|修改|大纲|总纲|章纲|卷纲|设定|草稿|版本|建议)/.test(
          trimmed,
        ))
    ) {
      return true;
    }
  }

  return false;
}

function isTrailingChatterParagraph(para: string): boolean {
  const trimmed = para.trim();
  if (!trimmed) return true;
  if (HR_LINE_RE.test(trimmed)) return true;
  if (isLikelyNarrativeParagraph(para)) return false;

  if (TRAILING_SECTION_START_RE.test(trimmed)) return true;
  if (trimmed.length <= 260 && TRAILING_CHATTER_PARA_RE.test(trimmed)) return true;
  if (trimmed.length <= 200 && TRAILING_QUESTION_LINE_RE.test(trimmed)) return true;

  return false;
}

/** 按空行分段，同时把独立 --- 分割线拆成单独段落 */
function splitParagraphsWithDividers(raw: string): string[] {
  const lines = normalizeNewlines(raw).split('\n');
  const blocks: string[] = [];
  let buf: string[] = [];

  const flush = () => {
    const joined = buf.join('\n').trim();
    if (joined) blocks.push(joined);
    buf = [];
  };

  for (const line of lines) {
    if (HR_LINE_RE.test(line)) {
      flush();
      blocks.push('---');
    } else if (!line.trim()) {
      flush();
    } else {
      buf.push(line);
    }
  }
  flush();
  return blocks;
}

/** 剥离首尾对话性客套、审稿开场白和文末“小豹建议/修改说明” */
function stripConversationalWrappers(raw: string): { text: string; stripped: boolean } {
  const paras = splitParagraphsWithDividers(raw);
  if (paras.length === 0) return { text: '', stripped: false };

  let start = 0;
  let end = paras.length;
  let stripped = false;

  // 1. 剥离尾部：如果存在 --- 分隔且后面整段都是小豹建议/修改说明/收尾追问，整块砍掉
  for (let i = paras.length - 1; i >= 1; i--) {
    if (paras[i] === '---') {
      const tail = paras.slice(i + 1);
      if (tail.length > 0 && tail.every((p) => isTrailingChatterParagraph(p))) {
        end = i;
        stripped = true;
      } else if (tail.length > 0 && TRAILING_SECTION_START_RE.test(tail[0]!.trim())) {
        // “--- \n **小豹建议**：\n (多段建议)” 整块切掉
        end = i;
        stripped = true;
      }
      break;
    }
  }

  // 继续逐段剥离末尾未加分割线的追问 / 小豹建议 / 字数注记
  while (end > start) {
    const last = paras[end - 1]!;
    if (isTrailingChatterParagraph(last)) {
      end -= 1;
      stripped = true;
      continue;
    }
    break;
  }

  // 2. 剥离头部：优先检测首个 --- 之前的纯开场引导段（如“对照【...】\n\n以下是...：\n\n---”）
  const firstDivider = paras.slice(start, end).indexOf('---');
  if (firstDivider > 0 && firstDivider <= 4) {
    const head = paras.slice(start, start + firstDivider);
    if (head.every((p) => isLeadingMetaParagraph(p))) {
      start = start + firstDivider + 1;
      stripped = true;
    }
  }

  // 继续逐段剥离头部未加分割线的客套话（最多连剥 3 段，防止把短正文误剥空）
  let peeledHead = 0;
  while (start < end && peeledHead < 3) {
    const first = paras[start]!;
    if (isLeadingMetaParagraph(first)) {
      // 如果只剩这最后一段且属于纯单段文本，保留交由外层判定，避免返回空串
      if (start + 1 >= end && first !== '---') break;
      start += 1;
      stripped = true;
      if (first !== '---') peeledHead += 1;
      continue;
    }
    break;
  }

  // 清理残留在首尾的孤立分割线
  while (start < end && paras[start] === '---') {
    start += 1;
    stripped = true;
  }
  while (end > start && paras[end - 1] === '---') {
    end -= 1;
    stripped = true;
  }

  let joined = paras.slice(start, end).join('\n\n').trim();

  // 兜底：若 AI 仅用单个换行隔开首行客套（如 “好的，以下是续写：\n陈砚……”）或尾行追问，同样剥离
  const lines = joined.split('\n');
  if (lines.length >= 2) {
    let lStart = 0;
    let lEnd = lines.length;
    while (lStart < lEnd - 1) {
      const firstLine = lines[lStart]!.trim();
      if (
        firstLine &&
        !isLikelyNarrativeParagraph(lines[lStart]!) &&
        firstLine.length <= 120 &&
        (LEADING_COLON_POINTER_RE.test(firstLine) ||
          (LEADING_ACK_RE.test(firstLine) && /[:：]$/.test(firstLine)))
      ) {
        lStart += 1;
        stripped = true;
        continue;
      }
      break;
    }
    while (lEnd > lStart + 1) {
      const lastLine = lines[lEnd - 1]!.trim();
      if (
        lastLine &&
        !isLikelyNarrativeParagraph(lines[lEnd - 1]!) &&
        lastLine.length <= 120 &&
        (TRAILING_SECTION_START_RE.test(lastLine) ||
          TRAILING_CHATTER_PARA_RE.test(lastLine) ||
          TRAILING_QUESTION_LINE_RE.test(lastLine))
      ) {
        lEnd -= 1;
        stripped = true;
        continue;
      }
      break;
    }
    joined = lines.slice(lStart, lEnd).join('\n').trim();
  }

  return {
    text: joined,
    stripped,
  };
}

/** 识别混合回复中的“完整精修稿 / 可直接替换的修改稿”独立区块 */
function tryExtractRevisionSection(raw: string): string | null {
  const lines = normalizeNewlines(raw).split('\n');
  let startIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (REVISION_SECTION_HEADING_RE.test(trimmed)) {
      // 取最后一个匹配的精修稿标题（通常审稿清单在前，成稿在后）
      startIdx = i + 1;
    }
  }

  if (startIdx < 0 || startIdx >= lines.length) return null;

  const collected: string[] = [];
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (TRAILING_SECTION_START_RE.test(trimmed)) break;
    if (HR_LINE_RE.test(trimmed)) {
      const rest = lines
        .slice(i + 1)
        .map((l) => l.trim())
        .filter(Boolean);
      if (rest.length > 0 && isTrailingChatterParagraph(rest[0]!)) {
        break;
      }
    }
    collected.push(line);
  }

  const candidate = collected.join('\n').trim();
  return candidate.length >= 15 ? candidate : null;
}

/** 从审稿/修改建议回复中提取 Markdown 引用块（`> ...`）承载的可直接替换正文片段 */
function tryExtractAuditBlockquotes(raw: string): DraftBlock[] {
  const lines = normalizeNewlines(raw).split('\n');
  const blocks: DraftBlock[] = [];
  let currentLabel = '';
  let quoteBuf: string[] = [];
  let lastHeadingOrPrompt = '';

  const flushQuote = () => {
    if (quoteBuf.length === 0) return;
    // 剔除纯提示省略占位符（如 “……（中间泼桐油、对话保留不变）……”）以外的真实正文仍保留，
    // 若整块只有极短原句摘录（如不到 20 字且前置标着“原文：”）则忽略
    const joined = quoteBuf
      .map((l) => l.replace(/^\s*>\s?/, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    const isOriginalQuote = /(?:原文|原句|前文设定|问题原文|当前正文)[:：]?\s*$/.test(
      currentLabel,
    );
    if (joined.length >= 20 && !isOriginalQuote) {
      blocks.push({
        label: currentLabel || `修改片段 ${blocks.length + 1}`,
        text: joined,
      });
    }
    quoteBuf = [];
    currentLabel = '';
  };

  for (const line of lines) {
    if (/^\s*>/.test(line)) {
      if (quoteBuf.length === 0) {
        currentLabel = lastHeadingOrPrompt;
      }
      quoteBuf.push(line);
    } else {
      flushQuote();
      const trimmed = line
        .trim()
        .replace(/^#{1,6}\s+/, '')
        .replace(/\*\*(.*?)\*\*/g, '$1')
        .replace(/[:：]\s*$/, '');
      if (trimmed && !HR_LINE_RE.test(trimmed)) {
        lastHeadingOrPrompt = trimmed.slice(0, 48);
      }
    }
  }
  flushQuote();

  // 只有在回复包含审稿信号，或引用块前的提示明确写了“替换/改为/修改稿”时才启用该策略
  const hasAuditContext = AUDIT_SIGNAL_RE.test(raw);
  const hasRewriteCue = blocks.some((b) => BLOCKQUOTE_REWRITE_INTRO_RE.test(b.label));
  if (!hasAuditContext && !hasRewriteCue) return [];
  return blocks;
}

/** 评估清洗后的文本是否仍疑似纯审稿报告/分析列表（而非可直接落入章节正文的小说内容） */
function detectCommentaryOnly(text: string, mode: DraftTargetMode): boolean {
  if (mode === 'outline_or_note') {
    // 大纲/设定允许编号列表；只有明显纯审稿报错清单才算 commentary-only
    return (
      AUDIT_SIGNAL_RE.test(text) &&
      /(?:严重格式与文本污染|硬性吃书拦截|问题清单|阻断级|审稿清单|需整段删除)/.test(text)
    );
  }

  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return true;

  let auditHits = 0;
  let bulletOrNumberLines = 0;
  for (const line of lines) {
    if (
      /(?:本次审稿|审稿清单|审稿报告|硬性吃书|文本污染|文本粘贴污染|严重格式|务必清理|必须修改|问题清单|阻断级|体验级|润色级|原句\s*(?:→|->)|改法[:：]|前文设定[:：]|当前正文[:：]|当前章纲[:：]|全书总纲[:：]|需整段删除|建议修改后发布|拦截必改|综合过审结论)/.test(
        line,
      )
    ) {
      auditHits += 1;
    }
    if (/^(?:[一二三四五六七八九十]+[、.．]|[0-9]+[.、)]\s*|[-*•]\s+)/.test(line)) {
      bulletOrNumberLines += 1;
    }
  }

  if (auditHits >= 2) return true;
  if (auditHits >= 1 && bulletOrNumberLines >= 2) return true;
  if (lines.length >= 4 && bulletOrNumberLines / lines.length >= 0.65 && AUDIT_SIGNAL_RE.test(text)) {
    return true;
  }
  return false;
}

const LEAKED_ACTION_LOG_CLOSED_RE =
  /[ \t]*[\[【]\s*工作台操作记录\s*[:：](?:(?!\n\n)[\s\S])*?[\]】][ \t]*/g;
const LEAKED_ACTION_LOG_UNCLOSED_TAIL_RE =
  /[ \t]*[\[【]\s*工作台操作记录\s*[:：](?:(?!\n\n)[\s\S])*$/;
const LEAKED_ACTION_LOG_STREAM_PREFIX_RE =
  /(?:^|\n)[ \t]*[\[【]\s*工作(?:台(?:操(?:作(?:记(?:录(?:\s*[:：]?)?)?)?)?)?)?$/;

/**
 * 清除模型误仿写进回复正文的「[工作台操作记录：...]」系统痕迹：
 * - 工作台操作记录已由前端独立卡片展示，绝不应混入回复正文、复制结果或入稿内容；
 * - 兼容中英文方括号与冒号、单行/多行及流式末尾未闭合片段，不误伤正常小说正文。
 */
export function stripLeakedWorkspaceActionLog(
  raw: string,
  options?: { isStreaming?: boolean },
): string {
  const normalized = normalizeNewlines(raw);
  if (!normalized) return '';
  if (!normalized.includes('工作') && !normalized.includes('工作台操作记录')) {
    return normalized;
  }

  let cleaned = normalized.replace(LEAKED_ACTION_LOG_CLOSED_RE, '');
  cleaned = cleaned.replace(LEAKED_ACTION_LOG_UNCLOSED_TAIL_RE, '');
  if (options?.isStreaming) {
    cleaned = cleaned.replace(LEAKED_ACTION_LOG_STREAM_PREFIX_RE, '');
  }
  cleaned = cleaned.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return options?.isStreaming ? cleaned.replace(/^\n+/, '').trimEnd() : cleaned.trim();
}

/**
 * 从小豹的回复中精准剥离多余对话、审稿报告和收尾建议，只保留可写入编辑区的纯净正文或大纲。
 */
export function extractEditorDraft(
  raw: string,
  mode: DraftTargetMode = 'manuscript',
): ExtractedDraftResult {
  const normalized = stripLeakedWorkspaceActionLog(raw).trim();
  if (!normalized) {
    return {
      text: '',
      source: 'unchanged',
      strippedNoise: false,
      looksLikeCommentaryOnly: false,
      blocks: [],
    };
  }

  // 1. 最高优先级：显式 <<<DRAFT>>> ... <<<END_DRAFT>>> 协议区块
  const taggedBlocks: DraftBlock[] = [];
  for (const match of normalized.matchAll(DRAFT_TAG_RE)) {
    const label = (match[1] || '').trim() || `可入稿内容 ${taggedBlocks.length + 1}`;
    const body = cleanMarkdownForTarget(match[2] || '', mode);
    if (body) {
      taggedBlocks.push({ label, text: body });
    }
  }
  if (taggedBlocks.length > 0) {
    const outside = normalized.replace(DRAFT_TAG_RE, '').trim();
    const combined = taggedBlocks.map((b) => b.text).join('\n\n');
    return {
      text: combined,
      source: 'tagged',
      strippedNoise: outside.length > 0,
      looksLikeCommentaryOnly: false,
      blocks: taggedBlocks,
    };
  }

  // 2. 次优先级：混合回复中带明确“完整精修稿 / 可直接替换的修改稿”小节标题
  const revisionSection = tryExtractRevisionSection(normalized);
  if (revisionSection) {
    const innerStripped = stripConversationalWrappers(revisionSection).text;
    const cleaned = cleanMarkdownForTarget(innerStripped || revisionSection, mode);
    if (cleaned) {
      return {
        text: cleaned,
        source: 'revision_section',
        strippedNoise: true,
        looksLikeCommentaryOnly: false,
        blocks: [{ label: '修改稿正文', text: cleaned }],
      };
    }
  }

  // 3. 第三优先级：审稿/改稿回复中用 Markdown 引用块（`> ...`）标出的替换段落
  const quoteBlocks = tryExtractAuditBlockquotes(normalized);
  if (quoteBlocks.length > 0) {
    const cleanedBlocks = quoteBlocks
      .map((b) => ({ label: b.label, text: cleanMarkdownForTarget(b.text, mode) }))
      .filter((b) => b.text.length > 0);
    if (cleanedBlocks.length > 0) {
      return {
        text: cleanedBlocks.map((b) => b.text).join('\n\n'),
        source: 'blockquote_drafts',
        strippedNoise: true,
        looksLikeCommentaryOnly: false,
        blocks: cleanedBlocks,
      };
    }
  }

  // 4. 通用策略：剥离对话开场白、审稿引语与文末“小豹建议 / 追问 / 说明”
  const { text: unwrapped, stripped } = stripConversationalWrappers(normalized);
  const cleaned = cleanMarkdownForTarget(unwrapped || normalized, mode);
  const looksLikeCommentaryOnly = detectCommentaryOnly(cleaned, mode);

  return {
    text: cleaned,
    source: stripped ? 'stripped_chat' : 'unchanged',
    strippedNoise: stripped,
    looksLikeCommentaryOnly,
    blocks: cleaned ? [{ label: mode === 'manuscript' ? '正文内容' : '大纲 / 设定内容', text: cleaned }] : [],
  };
}

/**
 * 整章纠错润色专用严格提取器（前后端唯一真源）：
 * 必须恰好包含 1 个闭合的 <<<DRAFT...>>>...<<<END_DRAFT>>> 区块且无未闭合标记，
 * 且块内正文非空、非纯修改意见，彻底阻断半稿或纯点评覆盖整章原文。
 */
export function extractStrictProofreadDraft(
  raw: string,
): { ok: true; text: string } | { ok: false; reason: string } {
  const normalized = normalizeNewlines(raw).trim();
  if (!normalized) {
    return { ok: false, reason: '模型未返回任何精修内容，已禁用整章替换。' };
  }

  const closedMatches = Array.from(normalized.matchAll(DRAFT_TAG_RE));
  const strippedClosed = normalized.replace(DRAFT_TAG_RE, '');

  // 若存在未闭合的 <<<DRAFT 或残留 <<<END_DRAFT>>>，判定为不完整半稿
  if (/<<<\s*DRAFT/i.test(strippedClosed) || /<<<\s*END_DRAFT\s*>>>/i.test(strippedClosed)) {
    return {
      ok: false,
      reason:
        '精修稿标记未完整闭合（可能中途被截断），为防止覆盖丢失后半段正文已禁用整章替换，请重新生成或改用「润色选段」。',
    };
  }

  if (closedMatches.length === 0) {
    return {
      ok: false,
      reason:
        '本次输出未包含标准闭合的完整精修稿块（可能仅输出了修改意见），为防止误覆盖原文已禁用整章替换；请查看说明或点击「重新生成」。',
    };
  }

  if (closedMatches.length > 1) {
    return {
      ok: false,
      reason:
        '本次输出包含多个分散的精修稿片段而非单一完整整章，为避免拼接漏段已禁用整章替换；请点击「重新生成」或分段润色。',
    };
  }

  const body = cleanMarkdownForTarget(closedMatches[0]![2] || '', 'manuscript').trim();
  if (!body || detectCommentaryOnly(body, 'manuscript')) {
    return {
      ok: false,
      reason: '精修稿块为空或仅含点评建议，为防止清空原文已禁用整章替换。',
    };
  }

  return { ok: true, text: body };
}

/**
 * 兼容旧入口：按指定模式（默认正文）清洗 AI 回复用于直接写入编辑器或复制。
 */
export function cleanAiOutputForEditor(
  raw: string,
  mode: DraftTargetMode = 'manuscript',
): string {
  return extractEditorDraft(raw, mode).text;
}

/**
 * 将含 <<<DRAFT>>> 协议标记的消息拆分为展示片段，保证聊天界面不暴露生硬原始标记。
 */
export function splitDraftDisplaySegments(
  raw: string,
  options?: { isStreaming?: boolean },
): DisplaySegment[] {
  const normalized = normalizeNewlines(raw);
  if (!normalized) return [];

  const segments: DisplaySegment[] = [];
  let cursor = 0;

  for (const match of normalized.matchAll(DRAFT_TAG_RE)) {
    const idx = match.index ?? 0;
    const before = normalized.slice(cursor, idx).trim();
    if (before) {
      segments.push({ kind: 'text', content: before });
    }
    const label = (match[1] || '').trim() || undefined;
    const body = (match[2] || '').trim();
    if (body) {
      segments.push({ kind: 'draft', label, content: body });
    }
    cursor = idx + match[0].length;
  }

  let rest = normalized.slice(cursor);
  if (rest) {
    // 处理流式生成中尚未闭合的 <<<DRAFT>>> 区块
    const openMatch = DRAFT_OPEN_RE.exec(rest);
    if (openMatch) {
      const before = rest.slice(0, openMatch.index).trim();
      if (before) {
        segments.push({ kind: 'text', content: before });
      }
      const label = (openMatch[1] || '').trim() || undefined;
      let body = rest.slice(openMatch.index + openMatch[0].length);
      if (options?.isStreaming) {
        // 去掉流式末尾可能半截的 <<<END_...
        body = body.replace(/<<<(?:E(?:N(?:D(?:_(?:D(?:R(?:A(?:F(?:T(?:>{0,3})?)?)?)?)?)?)?)?)?)?$/, '');
      }
      if (body.trim()) {
        segments.push({ kind: 'draft', label, content: body.trimStart(), incomplete: true });
      }
    } else {
      if (options?.isStreaming) {
        // 隐藏流式末尾半截的 <<<DRAFT
        rest = rest.replace(/<<<(?:D(?:R(?:A(?:F(?:T(?::[^>\n]*)?)?)?)?)?)?$/, '');
      }
      const trimmedRest = rest.trim();
      if (trimmedRest) {
        segments.push({ kind: 'text', content: trimmedRest });
      }
    }
  }

  return segments;
}
