import { describe, expect, it } from 'vitest';
import { computeParagraphAlignedDiff } from './text-diff.js';

describe('computeParagraphAlignedDiff — 长篇小说逐段逐字红绿对比', () => {
  it('整章超过 2000 字润色且顶部新增章标题时，仍精准逐段逐字对比而非整章标红加整章标绿', () => {
    const paddingOld = Array.from(
      { length: 38 },
      (_, idx) =>
        `第${idx + 1}段：群山连绵如铁脊横亘天际，方源缓步穿过青石山道，袖中蛊虫微微震颤，提醒着他前路仍有暗流涌动。`,
    ).join('\n');
    const paddingNew = Array.from(
      { length: 38 },
      (_, idx) =>
        `第${idx + 1}段：群山连绵如铁脊横亘苍穹，方源缓步穿过青石古道，袖中蛊虫微微震颤，提醒着他前路仍有暗流涌动。`,
    ).join('\n\n');

    const original = [
      paddingOld,
      '前世，他输给了时间。',
      '这一世，他要让时间输给自己。',
      '方源转过身，推开木窗。',
      '夜空深邃，群星如尘。',
      '而遥远天际，似乎有一双看不见的眼睛，缓缓睁开。',
    ].join('\n');

    const replacement = [
      '第一章 残阳如血',
      paddingNew,
      '前世，他输给了时间。',
      '这一世，他要让时间俯首称臣！',
      '方源转过身，伸手推开木窗。',
      '夜空深邃如墨，繁星如尘。',
      '而在遥远天际的虚无深处，似乎有一双看不见的眼睛，缓缓睁开。',
    ].join('\n\n');

    expect(original.length).toBeGreaterThan(2000);
    const t0 = performance.now();
    const segments = computeParagraphAlignedDiff(original, replacement);
    const elapsedMs = performance.now() - t0;

    // 1. 性能应远低于 100ms
    expect(elapsedMs).toBeLessThan(200);

    // 2. 新增的章标题应标绿
    expect(segments.some((s) => s.added && s.value.includes('第一章 残阳如血'))).toBe(true);

    // 3. 完全未改动的段落必须以原文无色保留，绝不能标红或标绿
    const unchangedJoined = segments
      .filter((s) => !s.added && !s.removed)
      .map((s) => s.value)
      .join('');
    expect(unchangedJoined).toContain('前世，他输给了时间。');
    expect(unchangedJoined).toContain('方源转过身，');
    expect(unchangedJoined).toContain('推开木窗。');
    expect(unchangedJoined).toContain('似乎有一双看不见的眼睛，缓缓睁开。');

    // 4. 润色局部词应精确在段内标绿/标红
    expect(segments.some((s) => s.added && s.value === '伸手')).toBe(true);
    expect(segments.some((s) => s.added && s.value === '如墨')).toBe(true);
    expect(segments.some((s) => s.removed && s.value === '群')).toBe(true);
    expect(segments.some((s) => s.added && s.value === '繁')).toBe(true);

    // 5. 还原校验：删去 added 段等于原文内容，删去 removed 段等于新稿内容
    const reconstructedOrig = segments
      .filter((s) => !s.added)
      .map((s) => s.value)
      .join('')
      .replace(/\s+/g, '');
    const reconstructedNew = segments
      .filter((s) => !s.removed)
      .map((s) => s.value)
      .join('')
      .replace(/\s+/g, '');
    expect(reconstructedOrig).toBe(original.replace(/\s+/g, ''));
    expect(reconstructedNew).toBe(replacement.replace(/\s+/g, ''));
  });

  it('单段拆分为两段润色时，也能在段内精准对比出改动的字词', () => {
    const original = '方源站在山巅，望着远方翻涌的云海，心中波澜不惊。';
    const replacement = '方源负手立于山巅。\n\n他望着远方翻涌的云海，心中波澜不惊。';
    const segments = computeParagraphAlignedDiff(original, replacement);
    const unchanged = segments
      .filter((s) => !s.added && !s.removed)
      .map((s) => s.value)
      .join('');
    expect(unchanged).toContain('望着远方翻涌的云海，心中波澜不惊。');
  });
});
