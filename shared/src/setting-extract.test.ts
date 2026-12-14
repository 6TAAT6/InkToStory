import { describe, expect, it } from 'vitest';
import {
  AUTO_CHARACTER_STATE_HEADING,
  AUTO_CHARACTER_STATE_MARKER,
  composeCharacterStateText,
  mergeCharacterAliases,
  mergeCharacterCurrentState,
  mergeCharacterManualStatePatch,
  mergeSettingBodyText,
  normalizeAndMatchExtractedCharacters,
  normalizeAndMatchExtractedWorldSettings,
  splitCharacterStateText,
  updateCharacterAutoDynamicState,
} from './setting-extract.js';

describe('setting-extract（人物卡与世界观提取、同名匹配与合并守卫）', () => {
  it('提取人物时能按姓名或别名命中已有人物卡并自动去重', () => {
    const existing = [
      { id: 'c1', name: '林道', aliases: ['阿道', '林少爷'] },
      { id: 'c2', name: '姬云裳', aliases: ['云裳'] },
    ];
    const matched = normalizeAndMatchExtractedCharacters(
      [
        { name: '林道', aliases: ['林道', '道哥'], roleType: '主角', profileText: '寒门出身' },
        { name: '阿道', aliases: [], roleType: '主角', profileText: '重复命中 c1 应去重' },
        { name: '云裳', aliases: ['姬姑娘'], roleType: '女主', profileText: '落难郡主' },
        { name: '沈渊', aliases: ['渊爷'], roleType: '反派', profileText: '权倾朝野' },
      ],
      existing,
    );

    expect(matched).toHaveLength(3);
    expect(matched[0]).toMatchObject({
      name: '林道',
      aliases: ['道哥'],
      matchedExistingId: 'c1',
      matchedExistingName: '林道',
    });
    expect(matched[1]).toMatchObject({
      name: '云裳',
      matchedExistingId: 'c2',
      matchedExistingName: '姬云裳',
    });
    expect(matched[2]).toMatchObject({
      name: '沈渊',
      matchedExistingId: null,
      matchedExistingName: null,
    });
  });

  it('提取世界观时能忽略书名号/空白匹配已有条目并去重', () => {
    const existing = [
      { id: 'w1', title: '灵气修炼体系', category: '修炼体系' },
    ];
    const matched = normalizeAndMatchExtractedWorldSettings(
      [
        { title: '《灵气 修炼体系》', category: '修炼体系', contentText: '共分九境' },
        { title: '灵气修炼体系', category: '修炼体系', contentText: '重复项应过滤' },
        { title: '大周官制', category: '势力组织', contentText: '三省六部' },
      ],
      existing,
    );

    expect(matched).toHaveLength(2);
    expect(matched[0]).toMatchObject({
      matchedExistingId: 'w1',
      matchedExistingTitle: '灵气修炼体系',
    });
    expect(matched[1]).toMatchObject({
      title: '大周官制',
      matchedExistingId: null,
    });
  });

  it('补充合并文本时不重复拼接相同段落', () => {
    expect(mergeSettingBodyText('原有设定', '补充细节')).toBe('原有设定\n\n补充细节');
    expect(mergeSettingBodyText('原有设定\n\n补充细节', '补充细节')).toBe('原有设定\n\n补充细节');
    expect(mergeSettingBodyText('', '新内容')).toBe('新内容');
  });

  it('合并别名时自动去重并剔除人物主名', () => {
    expect(mergeCharacterAliases('林道', ['阿道', '林公子'], ['阿道', '林道', '道哥'])).toEqual([
      '阿道',
      '林公子',
      '道哥',
    ]);
  });

  it('更新人物当前状态时完整保留后台记忆生成的【近期剧情动态】区段', () => {
    const existing = `潜伏京城${AUTO_CHARACTER_STATE_MARKER}第3章：夜探相府受轻伤`;
    const appended = mergeCharacterCurrentState(existing, '手握半块玉佩', 'append');
    expect(appended).toBe(
      `潜伏京城；手握半块玉佩${AUTO_CHARACTER_STATE_MARKER}第3章：夜探相府受轻伤`,
    );

    const overwritten = mergeCharacterCurrentState(existing, '已暴露身份北逃', 'overwrite');
    expect(overwritten).toBe(`已暴露身份北逃${AUTO_CHARACTER_STATE_MARKER}第3章：夜探相府受轻伤`);
  });

  it('人物状态新旧分隔标记（【章节动态】/【近期剧情动态】）、首行、CRLF、空手动段、混合标记与超长截断全兼容', () => {
    // 兼容历史【章节动态】与 CRLF
    const legacy = '潜伏京城\r\n【章节动态】\r\n第1章：初入皇城';
    expect(splitCharacterStateText(legacy)).toEqual({
      manual: '潜伏京城',
      autoBody: '第1章：初入皇城',
      hasAutoSection: true,
    });

    // 历史【章节动态】追加后再同步自动动态，不丢作者手写段且统一为规范标记
    const afterAppend = mergeCharacterCurrentState(legacy, '拿到通行令', 'append');
    expect(afterAppend).toBe(`潜伏京城；拿到通行令${AUTO_CHARACTER_STATE_MARKER}第1章：初入皇城`);
    const afterMemorySync = updateCharacterAutoDynamicState(afterAppend, '第2章：夜闯内库');
    expect(afterMemorySync).toBe(`潜伏京城；拿到通行令${AUTO_CHARACTER_STATE_MARKER}第2章：夜闯内库`);

    // 首行直接就是自动动态（无手动段）
    const autoOnly = `${AUTO_CHARACTER_STATE_HEADING}\n第5章：闭关突破`;
    expect(splitCharacterStateText(autoOnly)).toEqual({
      manual: '',
      autoBody: '第5章：闭关突破',
      hasAutoSection: true,
    });

    // 单行 PATCH 仅传手动状态时自动保留库内自动动态；旧客户端整串回传时规范化保留
    expect(mergeCharacterManualStatePatch(legacy, '改名换姓潜入大理寺')).toBe(
      `改名换姓潜入大理寺${AUTO_CHARACTER_STATE_MARKER}第1章：初入皇城`,
    );
    expect(
      mergeCharacterManualStatePatch(
        legacy,
        '手改状态\n【章节动态】\n第1章：初入皇城\n【近期剧情动态】\n第2章：旧混合残段',
      ),
    ).toBe(`手改状态${AUTO_CHARACTER_STATE_MARKER}第1章：初入皇城\n第2章：旧混合残段`);

    // 4000 字符合法作者手写 + 自动动态：严禁截断作者手写段
    const fullManual = '甲'.repeat(4000);
    const preservedManual = composeCharacterStateText(fullManual, '第9章：夺剑成功', 4000);
    expect(preservedManual).toBe(fullManual);
    expect(splitCharacterStateText(preservedManual).manual).toBe(fullManual);

    // 3950 字符作者手写 + 超额多行自动动态（远超余量）：手写 100% 完整保留，仅用余量保留最新行并舍弃最旧行
    const nearFullManual = '乙'.repeat(3950);
    const partialAuto = composeCharacterStateText(
      nearFullManual,
      [
        '第1章：初出茅庐拜师学艺走南闯北历经磨难',
        '第2章：拜入青云宗门苦修十年破境入先天',
        '第3章：北境战场斩将夺旗声名鹊起威震四方',
        '第4章：紫禁之巅筑基成功',
      ].join('\n'),
      4000,
    );
    expect(partialAuto.length).toBeLessThanOrEqual(4000);
    const reSplit = splitCharacterStateText(partialAuto);
    expect(reSplit.manual).toBe(nearFullManual);
    expect(partialAuto).toContain(AUTO_CHARACTER_STATE_MARKER);
    expect(reSplit.autoBody).toContain('第4章：紫禁之巅筑基成功');
    expect(reSplit.autoBody).not.toContain('第1章：初出茅庐');
  });
});
