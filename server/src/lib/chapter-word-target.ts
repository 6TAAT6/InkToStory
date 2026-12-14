export interface ChapterWordTarget {
  enforce: boolean;
  minWords: number;
  maxWords: number | null;
  label: string;
  source: 'user' | 'default' | 'exempt';
}

export type ChapterWordCountStatus = 'ok' | 'too_short' | 'too_long';

/** 统一判定实测字数是否落在目标上下限区间内（未启用或 0 字空章均视为 ok） */
export function evaluateChapterWordCount(
  wordCount: number,
  target: ChapterWordTarget | undefined,
): ChapterWordCountStatus {
  if (!target?.enforce || wordCount <= 0) return 'ok';
  if (target.minWords > 0 && wordCount < target.minWords) return 'too_short';
  if (target.maxWords !== null && wordCount > target.maxWords) return 'too_long';
  return 'ok';
}

const exempt: ChapterWordTarget = {
  enforce: false, minWords: 0, maxWords: null, label: '', source: 'exempt',
};
const longDefault: ChapterWordTarget = {
  enforce: true, minWords: 2000, maxWords: 2600,
  label: '2400–2600 字（单章须控制在 2000–2600 字之间）', source: 'default',
};

const digits = '零一二三四五六七八九';
const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
const numeral = '(?:[0-9]{1,6}(?:\\.[0-9]{1,3})?[k千百萬万]?[0-9]{0,3}|[零〇一二两三四五六七八九十百千万]{1,12})';
const wordRequirement = new RegExp(
  `(${numeral})(?:字?[-~—–至到](${numeral}))?([+])?字(以上|起步|左右|上下|以内|之内|以下|封顶|[+])?`, 'g',
);

function parseNumber(raw: string): number {
  const value = raw.replace(/两/g, '二').replace(/〇/g, '零');
  const arabic = /^(\d+(?:\.\d+)?)([k千百萬万])?(\d*)$/.exec(value);
  if (arabic) {
    const scale = arabic[2] ? units[arabic[2]] ?? (arabic[2] === 'k' ? 1000 : 10000) : 1;
    return Math.round((Number(arabic[1]) + Number('0.' + arabic[3])) * scale);
  }
  let total = 0;
  let remainder = '';
  let lastScale = 1;
  for (const char of value) {
    const scale = units[char];
    if (scale) {
      total += Number(remainder || 1) * scale;
      lastScale = scale;
      remainder = '';
    } else {
      remainder += digits.indexOf(char);
    }
  }
  // “两千五”省略了百位单位，“两千零五”则按个位读取。
  return total + Number(remainder) * (remainder.length === 1 ? Math.max(1, lastScale / 10) : 1);
}

const NON_CHAPTER_OBJECT_SUFFIX =
  /^(?:左右|上下|以内|之内)?的?(?:章节大纲|分卷大纲|全书大纲|作品简介|故事简介|人物小传|角色设定|世界观设定|简介|摘要|大纲|总纲|章纲|卷纲|细纲|标题|人物|设定|全书|整本|整卷|总结|梗概|提纲|评价|点评|说明|备注|前言|导语|介绍)/;
const STATUS_FEEDBACK_PREFIX =
  /(?:现在|目前|当前|实际|实测|还是|仍旧|仍然|竟然|居然|结果|刚才|上一章|每章才|只写了|仅写了|才写了)(?:只有|仅有|只有约|大概|大约|差不多|不到|不足|才|只|仅|是)?$/;
const LOWER_BOUND_PREFIX =
  /(?:必须写满|必须写够|必须达到|写满|写够|写足|凑足|满|够|达到|不(?:能|得|可)?(?:少于|低于)|至少(?:写到|达到|要)?|最低(?:达到|要)?|最少(?:写到|要)?|不少于|不低于|保底|起步)$/;
const UPPER_BOUND_PREFIX =
  /(?:最多(?:写到|写|要|留)?|至多(?:写到|写|要)?|不(?:能|得|可)?(?:超过|多于|大于|高于)|不超过|不多于|不大于|不高于|上限(?:为|是|在)?|封顶(?:为|是)?)$/;

/** 规范化数字千分位逗号（如 2,500 -> 2500），避免被中文/英文逗号分句切碎 */
function stripNumericThousandsCommas(text: string): string {
  let prev = text;
  let next = prev.replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
  while (next !== prev) {
    prev = next;
    next = prev.replace(/(\d),(?=\d{3}(?!\d))/g, '$1');
  }
  return next;
}

/** 识别作者本轮是否明确要求跳过未达标（过短或超标）的上一章、直接推进后续章节（排除“不要/不得/不能/别”等否定语境） */
export function isSkipUnderlengthChapterIntent(prompt: string): boolean {
  const text = prompt.normalize('NFKC').replace(/\s+/g, '');
  const skipPattern =
    /(?:忽略|跳过|不用补|别补|不要补|不用精简|别精简|不要精简|不用缩|别缩|不用压缩|不用改|不管|先不管)(?:上一章|前面那章|前一章|前章|刚才那章|字数)/g;
  const negationBefore = /(?:不要|不得|不能|别|不可|不可以|切勿|禁止|严禁|勿|不准|绝不|千万别|千万不要)$/;
  for (const match of text.matchAll(skipPattern)) {
    const prefix = text.slice(Math.max(0, (match.index ?? 0) - 8), match.index ?? 0);
    if (negationBefore.test(prefix)) continue;
    return true;
  }
  return false;
}

function parsePrompt(prompt: string, current: boolean): ChapterWordTarget | undefined {
  const text = stripNumericThousandsCommas(prompt.normalize('NFKC').toLowerCase().replace(/\s+/g, ''));
  const fragment = /片段|试写|开头|几句|精简|缩字|缩写|压缩/;
  const exemption = /不限字数|字数不限|不限制字数|字数不做限制|没有字数要求|无需考虑字数/;
  // “设定”仅作为名词文档对象时排除，区分“字数设定为/设为/设定成”动词用法
  const scope =
    /全书|整本|全篇|整篇|每卷|整卷|总字数|总计|总共|合计|大纲|总纲|章纲|卷纲|细纲|简介|摘要|标题|人物|世界观设定|角色设定|设定(?!为|成|在|到)|梗概|提纲|每章|单章|各章|一章|本章|这章|每一章|每个章节|第[一二三四五六七八九十百\d]+章/g;
  const chapter = /章节?$/;
  let latest: ChapterWordTarget | undefined;
  for (const clause of text.split(/[。！？!?，,；;、]/)) {
    if (exemption.test(clause)) {
      if (current) latest = exempt;
      continue;
    }
    const isFragment = fragment.test(clause);
    if (isFragment && !current) continue;
    if (current && /只写片段|只写(?:一小?段|一个片段)|试写几句|开头几百字/.test(clause)) {
      latest = exempt;
    }
    let start = 0;
    for (const match of clause.matchAll(wordRequirement)) {
      const prefix = clause.slice(start, match.index);
      const afterIndex = (match.index ?? 0) + match[0].length;
      const suffix = clause.slice(afterIndex);
      start = afterIndex;
      // 数值后面紧跟非正文对象（如“先写500字的简介”、“给个300字大纲”）一律跳过，不覆盖单章正文要求
      if (NON_CHAPTER_OBJECT_SUFFIX.test(suffix)) continue;
      const context = prefix.match(scope)?.at(-1);
      if (context && !chapter.test(context)) continue;
      if (/少于$|低于$/.test(prefix) && !/不(?:能|得|可)?(?:少于|低于)$/.test(prefix)) continue;
      if (/不到$|只有$|仅有$|还差$/.test(prefix)) continue;
      if (
        STATUS_FEEDBACK_PREFIX.test(prefix) &&
        !LOWER_BOUND_PREFIX.test(prefix) &&
        !UPPER_BOUND_PREFIX.test(prefix)
      ) {
        continue;
      }
      const first = parseNumber(match[1]!);
      if (first < 100) continue;
      if (match[2]) {
        const last = parseNumber(match[2]);
        if (last < first) continue;
        latest = { enforce: true, minWords: first, maxWords: last, label: `${first}–${last} 字`, source: 'user' };
      } else if (
        match[3] ||
        /以上|起步|\+/.test(match[4] ?? '') ||
        LOWER_BOUND_PREFIX.test(prefix)
      ) {
        latest = { enforce: true, minWords: first, maxWords: null, label: `不少于 ${first} 字`, source: 'user' };
      } else if (
        /以内|之内|以下|封顶/.test(match[4] ?? '') ||
        UPPER_BOUND_PREFIX.test(prefix)
      ) {
        latest = { enforce: true, minWords: 0, maxWords: first, label: `不超过 ${first} 字`, source: 'user' };
      } else if (
        context ||
        isFragment ||
        !prefix ||
        /写|约|正文|字数|目标|改为|改成|控制在/.test(prefix) ||
        match[4]
      ) {
        // 单点目标（如“2500 字左右”“每章 2500 字”）同时锁定合理上下限，防止既缩水又超标灌水
        const margin =
          first < 1500
            ? Math.max(100, Math.round(first * 0.15))
            : Math.min(250, Math.round(first * 0.1));
        const minWords = Math.max(100, first - margin);
        const maxWords = first + margin;
        latest = {
          enforce: true,
          minWords,
          maxWords,
          label: `${first} 字左右（${minWords}–${maxWords} 字）`,
          source: 'user',
        };
      }
    }
  }
  return latest;
}

/** 历史按对话顺序传入。本轮临时试写和不限字数不会冲掉历史整章要求。 */
export function resolveSessionChapterWordTarget(params: {
  workType: 'long' | 'short';
  currentPrompt: string;
  historyUserPrompts: string[];
}): ChapterWordTarget {
  const current = parsePrompt(params.currentPrompt, true);
  if (current) return current;
  for (let i = params.historyUserPrompts.length - 1; i >= 0; i--) {
    const target = parsePrompt(params.historyUserPrompts[i]!, false);
    if (target) return target;
  }
  return params.workType === 'long' ? longDefault : exempt;
}
