import { describe, expect, it } from 'vitest';
import type { SkillDTO } from './contracts.js';
import {
  classifySkillSlot,
  groupSkillsBySlot,
  normalizeSessionSkillSelection,
} from './skill-slots.js';

function makeSkill(partial: Partial<SkillDTO> & Pick<SkillDTO, 'id' | 'name' | 'category'>): SkillDTO {
  return {
    scope: 'public',
    ownerId: 'u1',
    description: '',
    systemPrompt: 'prompt',
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...partial,
  };
}

describe('skill-slots 双槽位分类与归一化', () => {
  it('按分类准确区分正文写作要求与写作风格槽位', () => {
    expect(classifySkillSlot('正文写作')).toBe('writing');
    expect(classifySkillSlot('  正文写作  ')).toBe('writing');
    expect(classifySkillSlot('润色去AI味')).toBe('style');
    expect(classifySkillSlot('特色文风')).toBe('style');
    expect(classifySkillSlot('情节与大纲')).toBe('style');
    expect(classifySkillSlot('人设与世界观')).toBe('style');
    expect(classifySkillSlot('审稿与拆文')).toBe('style');
    expect(classifySkillSlot('古风情感自建分类')).toBe('style');
  });

  it('groupSkillsBySlot 拆分双组并保持个人优先、去AI味与特色文风靠前', () => {
    const list: SkillDTO[] = [
      makeSkill({ id: 'p-style', name: '我的古风', category: '特色文风', scope: 'personal' }),
      makeSkill({ id: 'p-write', name: '我的长篇主笔', category: '正文写作', scope: 'personal' }),
      makeSkill({ id: 'pub-review', name: '主编审查', category: '审稿与拆文' }),
      makeSkill({ id: 'pub-custom', name: '定制节奏', category: '自建节奏类' }),
      makeSkill({ id: 'pub-plot', name: '虐点情感架构师', category: '情节与大纲' }),
      makeSkill({ id: 'pub-style', name: '古典雅韵', category: '特色文风' }),
      makeSkill({ id: 'pub-deai', name: '巨豹去 AI 味', category: '润色去AI味' }),
      makeSkill({ id: 'pub-world', name: '世界观设计', category: '人设与世界观' }),
      makeSkill({ id: 'pub-write', name: '灵墨生花 · 沉浸网文', category: '正文写作' }),
    ];

    const { writingGroups, styleGroups } = groupSkillsBySlot(list);
    expect(writingGroups.map((g) => g.label)).toEqual(['我的个人技能', '正文写作']);
    expect(writingGroups[0]?.items.map((i) => i.id)).toEqual(['p-write']);
    expect(writingGroups[1]?.items.map((i) => i.id)).toEqual(['pub-write']);

    expect(styleGroups.map((g) => g.label)).toEqual([
      '我的个人技能',
      '润色去AI味',
      '特色文风',
      '情节与大纲',
      '人设与世界观',
      '审稿与拆文',
      '自建节奏类',
    ]);
    expect(styleGroups[0]?.items.map((i) => i.id)).toEqual(['p-style']);
    expect(styleGroups[1]?.items.map((i) => i.id)).toEqual(['pub-deai']);
    expect(styleGroups[2]?.items.map((i) => i.id)).toEqual(['pub-style']);
  });

  it('normalizeSessionSkillSelection 兼容老单技能会话、改分类、同 ID 去重与已删过滤', () => {
    const catalog = [
      { id: 'w1', category: '正文写作' },
      { id: 's1', category: '润色去AI味' },
      { id: 's2', category: '特色文风' },
    ];

    // 正常双选
    expect(normalizeSessionSkillSelection('w1', 's1', catalog)).toEqual({
      writingSkillId: 'w1',
      styleSkillId: 's1',
    });

    // 老会话在 skillId 存了去 AI 味技能、styleSkillId 为空 -> 自动归位到写作风格
    expect(normalizeSessionSkillSelection('s1', null, catalog)).toEqual({
      writingSkillId: '',
      styleSkillId: 's1',
    });

    // 若 styleSkillId 指向后来被改回「正文写作」的技能且主槽为空 -> 自动归位到正文写作要求
    expect(normalizeSessionSkillSelection(null, 'w1', catalog)).toEqual({
      writingSkillId: 'w1',
      styleSkillId: '',
    });

    // 同 ID 重复 -> 仅保留到其归属槽位
    expect(normalizeSessionSkillSelection('w1', 'w1', catalog)).toEqual({
      writingSkillId: 'w1',
      styleSkillId: '',
    });
    expect(normalizeSessionSkillSelection('s2', 's2', catalog)).toEqual({
      writingSkillId: '',
      styleSkillId: 's2',
    });

    // 已删除或已停用的技能自动清空
    expect(normalizeSessionSkillSelection('deleted-id', 'also-gone', catalog)).toEqual({
      writingSkillId: '',
      styleSkillId: '',
    });
  });
});
