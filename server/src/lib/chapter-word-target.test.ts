import { describe, expect, it } from 'vitest';
import {
  evaluateChapterWordCount,
  isSkipUnderlengthChapterIntent,
  resolveSessionChapterWordTarget,
} from './chapter-word-target.js';

const resolve = (currentPrompt: string, historyUserPrompts: string[] = [], workType: 'long' | 'short' = 'long') =>
  resolveSessionChapterWordTarget({ workType, currentPrompt, historyUserPrompts });

describe('本会话单章字数要求', () => {
  it.each([
    '2000-2500字', '2000~2500字', '2000 到 2500 字', '2000至2500字',
    '两千到两千五百字', '2千-2千5字', '2k-2.5k字', '两千到两千五字',
  ])('解析范围 %s', (words) => {
    expect(resolve('全书50万字，每章' + words)).toMatchObject({
      enforce: true, minWords: 2000, maxWords: 2500, source: 'user',
    });
  });

  it.each([
    ['不少于2000字', 2000, null],
    ['至少2200字', 2200, null],
    ['2000字以上', 2000, null],
    ['每章2000+字', 2000, null],
    ['不能少于2000字', 2000, null],
    ['单章3000字左右', 2750, 3250],
    ['每章2500字', 2250, 2750],
    ['字数大概在2500字左右', 2250, 2750],
    ['写2200字', 1980, 2420],
    ['大约2000字', 1800, 2200],
    ['先写 500 字试写', 400, 600],
    ['开头写八百字', 680, 920],
    ['精简至1200字', 1020, 1380],
    ['每章不超过2500字', 0, 2500],
    ['单章2600字以内', 0, 2600],
    ['每章最多2400字', 0, 2400],
  ] as const)('本轮要求覆盖历史 %s', (prompt, minWords, maxWords) => {
    expect(resolve(prompt, ['每章3500-4000字'])).toMatchObject({
      enforce: true, minWords, maxWords, source: 'user',
    });
  });

  it('保留远超上下文轮数的最近一次指定要求，不混入其他文档字数', () => {
    const history = ['单章3000字', '2000-2500字', ...Array(110).fill('继续写下一章')];
    expect(resolve('继续写', history)).toMatchObject({ minWords: 2000, maxWords: 2500 });
    const other = '全书50万字、整本20万字，总纲1000字，写章纲300字，卷纲500字，简介200字，摘要400字，标题100字，每卷5万字，短篇总计1万字';
    expect(resolve(other)).toEqual({
      enforce: true,
      minWords: 2000,
      maxWords: 2600,
      label: '2400–2600 字（单章须控制在 2000–2600 字之间）',
      source: 'default',
    });
    expect(resolve(other, [], 'short')).toMatchObject({ enforce: false, source: 'exempt' });
    expect(resolve('每章至少1000字', [], 'short')).toMatchObject({ minWords: 1000, maxWords: null, source: 'user' });
  });

  it('统一字数区间评估函数同时校验下限与上限', () => {
    const rangeTarget = resolve('每章2500字左右');
    expect(evaluateChapterWordCount(0, rangeTarget)).toBe('ok');
    expect(evaluateChapterWordCount(1500, rangeTarget)).toBe('too_short');
    expect(evaluateChapterWordCount(2500, rangeTarget)).toBe('ok');
    expect(evaluateChapterWordCount(2992, rangeTarget)).toBe('too_long');
    expect(evaluateChapterWordCount(3275, rangeTarget)).toBe('too_long');

    const upperOnly = resolve('每章不超过2500字');
    expect(evaluateChapterWordCount(1800, upperOnly)).toBe('ok');
    expect(evaluateChapterWordCount(2600, upperOnly)).toBe('too_long');
  });

  it.each(['只写片段', '试写几句', '不限字数'])('本轮明确豁免 %s', (prompt) => {
    expect(resolve(prompt, ['2000-2500字'])).toMatchObject({ enforce: false, source: 'exempt' });
  });

  it('【防回归】非正文对象后缀、数字千分位逗号、现状抱怨与强下限措辞均准确识别', () => {
    // 历史指定每章至少 2500 字，后续先写 500 字简介，再继续写下一章：不能被 500 字简介覆盖
    expect(resolve('继续写下一章', ['每章至少2500字', '先写500字的简介'])).toMatchObject({
      enforce: true, minWords: 2500, maxWords: null, source: 'user',
    });
    // 带英文千分位逗号不被分句切碎
    expect(resolve('每章至少2,500字')).toMatchObject({
      enforce: true, minWords: 2500, maxWords: null, source: 'user',
    });
    expect(resolve('每章2,000-2,500字')).toMatchObject({
      enforce: true, minWords: 2000, maxWords: 2500, source: 'user',
    });
    // 明确下限措辞（必须写满 / 写够 / 达到）直接取精确下限而非打折
    expect(resolve('每章必须写满2000字')).toMatchObject({
      enforce: true, minWords: 2000, maxWords: null, source: 'user',
    });
    expect(resolve('每章写够2200字')).toMatchObject({
      enforce: true, minWords: 2200, maxWords: null, source: 'user',
    });
    // 抱怨现状（现在只有1300字 / 还是1500字左右）不覆盖之前的 2000-2500 字要求
    expect(resolve('还是1500字左右，重写', ['一开始说的是2000-2500字'])).toMatchObject({
      enforce: true, minWords: 2000, maxWords: 2500, source: 'user',
    });
    // 区分“字数设定为”与世界观设定文档；“章节大纲”后缀不覆盖单章正文要求
    expect(resolve('每章字数设定为至少3000字', ['每章至少2500字'])).toMatchObject({
      enforce: true, minWords: 3000, maxWords: null, source: 'user',
    });
    expect(resolve('继续写下一章', ['每章至少2500字', '先写500字的章节大纲'])).toMatchObject({
      enforce: true, minWords: 2500, maxWords: null, source: 'user',
    });
    // 否定语境“不要跳过上一章”绝不误判为跳过意图；支持跳过过短或超标上一章
    expect(isSkipUnderlengthChapterIntent('不要跳过上一章，先补足再写第二章')).toBe(false);
    expect(isSkipUnderlengthChapterIntent('不能忽略上一章字数')).toBe(false);
    expect(isSkipUnderlengthChapterIntent('跳过上一章，直接写第二章')).toBe(true);
    expect(isSkipUnderlengthChapterIntent('不用精简上一章，直接写下一章')).toBe(true);
  });
});
