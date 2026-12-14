import type { SkillDTO } from './contracts.js';

/** 小豹底部写作技能双槽位：正文写作要求（主骨架） + 写作风格（叠加质感/去AI味/情绪节奏） */
export type SkillSlot = 'writing' | 'style';

/** 归入「正文写作要求」槽位的标准分类 */
export const WRITING_SKILL_CATEGORY = '正文写作';

/** 归入「写作风格」槽位的标准分类展示顺序（去 AI 味与特色文风优先） */
export const STYLE_SKILL_CATEGORY_ORDER = [
  '润色去AI味',
  '特色文风',
  '情节与大纲',
  '人设与世界观',
  '审稿与拆文',
] as const;

export interface SkillOptionGroup {
  label: string;
  items: SkillDTO[];
}

/** 按技能分类判定其归属「正文写作要求」还是「写作风格」槽位 */
export function classifySkillSlot(category: string): SkillSlot {
  return category.trim() === WRITING_SKILL_CATEGORY ? 'writing' : 'style';
}

/** 将启用技能拆分为「正文写作要求」与「写作风格」两组下拉选项 */
export function groupSkillsBySlot(skills: readonly SkillDTO[]): {
  writingGroups: SkillOptionGroup[];
  styleGroups: SkillOptionGroup[];
} {
  const personalWriting: SkillDTO[] = [];
  const publicWriting: SkillDTO[] = [];
  const personalStyle: SkillDTO[] = [];
  const publicStyleByCat = new Map<string, SkillDTO[]>();

  for (const sk of skills) {
    const slot = classifySkillSlot(sk.category);
    if (slot === 'writing') {
      if (sk.scope === 'personal') {
        personalWriting.push(sk);
      } else {
        publicWriting.push(sk);
      }
      continue;
    }

    if (sk.scope === 'personal') {
      personalStyle.push(sk);
    } else {
      const cat = sk.category.trim() || '其他风格';
      const list = publicStyleByCat.get(cat) ?? [];
      list.push(sk);
      publicStyleByCat.set(cat, list);
    }
  }

  const writingGroups: SkillOptionGroup[] = [];
  if (personalWriting.length > 0) {
    writingGroups.push({ label: '我的个人技能', items: personalWriting });
  }
  if (publicWriting.length > 0) {
    writingGroups.push({ label: WRITING_SKILL_CATEGORY, items: publicWriting });
  }

  const styleGroups: SkillOptionGroup[] = [];
  if (personalStyle.length > 0) {
    styleGroups.push({ label: '我的个人技能', items: personalStyle });
  }
  for (const cat of STYLE_SKILL_CATEGORY_ORDER) {
    const items = publicStyleByCat.get(cat);
    if (items?.length) {
      styleGroups.push({ label: cat, items });
      publicStyleByCat.delete(cat);
    }
  }
  for (const [cat, items] of publicStyleByCat.entries()) {
    styleGroups.push({ label: cat, items });
  }

  return { writingGroups, styleGroups };
}

/**
 * 归一化会话上的双技能选择：
 * - 自动过滤已删除/停用的技能 ID；
 * - 兼容历史单技能会话或改分类后的技能（若原 skillId 实际为风格类技能且 styleSkillId 为空，自动归位到写作风格槽位）；
 * - 若两槽位指向同一技能，仅保留到其所属槽位避免重复叠加。
 */
export function normalizeSessionSkillSelection(
  skillId: string | null | undefined,
  styleSkillId: string | null | undefined,
  skills: readonly Pick<SkillDTO, 'id' | 'category'>[],
): { writingSkillId: string; styleSkillId: string } {
  const byId = new Map(skills.map((s) => [s.id, s]));
  const primary = skillId ? byId.get(skillId) ?? null : null;
  const secondary = styleSkillId ? byId.get(styleSkillId) ?? null : null;

  let resolvedWriting = '';
  let resolvedStyle = '';

  if (primary) {
    if (classifySkillSlot(primary.category) === 'writing') {
      resolvedWriting = primary.id;
    } else {
      resolvedStyle = primary.id;
    }
  }

  if (secondary) {
    if (classifySkillSlot(secondary.category) === 'style') {
      resolvedStyle = secondary.id;
    } else if (!resolvedWriting) {
      resolvedWriting = secondary.id;
    }
  }

  if (resolvedWriting && resolvedWriting === resolvedStyle) {
    const sk = byId.get(resolvedWriting);
    if (sk && classifySkillSlot(sk.category) === 'writing') {
      resolvedStyle = '';
    } else {
      resolvedWriting = '';
    }
  }

  return {
    writingSkillId: resolvedWriting,
    styleSkillId: resolvedStyle,
  };
}
