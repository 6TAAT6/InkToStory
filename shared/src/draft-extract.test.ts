import { describe, expect, it } from 'vitest';
import {
  cleanAiOutputForEditor,
  extractEditorDraft,
  splitDraftDisplaySegments,
  stripLeakedWorkspaceActionLog,
} from './draft-extract.js';

describe('小豹入稿内容智能提取与清洗', () => {
  it('审稿报告 + 引用块替换方案：彻底剔除“对照【全书总纲】…”和审稿清单，仅提取可替换正文', () => {
    const raw = `对照【全书总纲】、【当前章纲·第一章】与【当前章正文·第一章】，本次审稿共抓出 1处文本粘贴污染、3处硬性吃书（道具瞬移/材质冲突）、1处人物动作超载，以及1处门禁禁用词。

以下是具体审稿清单及可直接替换的修改方案：

---

一、严重格式与文本污染（务必清理）

1. 正文夹带审稿废稿：在【当前章正文·第一章】第5段之后，误粘入了一整段上一轮的“防吃书审稿报告”，需整段删除，否则正文剧情断裂。

---

二、硬性吃书拦截（必须修改）

1. 【道具瞬移】剔骨刀到底在谁手里？
* 前文设定：【当前章纲·第一章】写周瘸子“从围裙底下抽出一把磨得发亮的剔骨刀”。

**2. 替换“收拾令牌”与“出门前递刀”两处（统一令牌位置 + 修复道具瞬移）：**
> 陈砚拎起桌上的油灯，绕着这间不足三丈宽的铺子走了一圈。他先把木屑堆里刨出来的那块下品灵石，用浸过蜡的油布里三层外三层包严实了——这玩意儿在黑夜里泛光，露出来太招摇——随后又从怀里摸出那块冰凉的青铜“剑”字令牌，一并贴身塞进裤腰最里层的暗袋里。
>
> 陈砚没再多言，指了指周瘸子腰间的剔骨刀让他掖紧，自己则抄起那把沾满油污的铁锤别在腰后。他走到火盆边，抽出一根烧得正旺、噼啪作响的干松木条。`;

    const res = extractEditorDraft(raw, 'manuscript');
    expect(res.source).toBe('blockquote_drafts');
    expect(res.strippedNoise).toBe(true);
    expect(res.looksLikeCommentaryOnly).toBe(false);
    expect(res.text).toContain('陈砚拎起桌上的油灯');
    expect(res.text).toContain('抽出一根烧得正旺、噼啪作响的干松木条。');
    expect(res.text).not.toContain('对照【全书总纲】');
    expect(res.text).not.toContain('严重格式与文本污染');
    expect(res.text).not.toContain('硬性吃书拦截');
    expect(res.text).not.toContain('>');
  });

  it('纯审稿清单无正文时：剥离审稿开场白并标记 looksLikeCommentaryOnly 拦住误写', () => {
    const raw = `对照【全书总纲】、【当前章纲·第一章】与【当前章正文·第一章】，本次审稿共抓出 2处硬性吃书。

以下是具体审稿清单及修改方案：

---

一、严重格式与文本污染（务必清理）
1. 正文夹带审稿废稿，需整段删除。

二、硬性吃书拦截（必须修改）
1. 【道具瞬移】剔骨刀位置前后矛盾。
* 前文设定：周瘸子握在手里。
* 当前正文：突然出现在桌面上。`;

    const res = extractEditorDraft(raw, 'manuscript');
    expect(res.strippedNoise).toBe(true);
    expect(res.looksLikeCommentaryOnly).toBe(true);
    expect(res.text).not.toContain('对照【全书总纲】');
    expect(res.text).not.toContain('以下是具体审稿清单');
  });

  it('剥离正文前后客套话与文末“小豹建议”追问', () => {
    const raw = `好的，紧接前文伏笔为你续写接下来的正文：

---

暴雨敲打着寿材铺的瓦片，檐水顺着黑漆门框连成了线。

周瘸子把剔骨刀插回腰间，拐杖在青砖地上狠狠杵了一下，咬牙道：“走！这鬼地方不能待了！”

---

**小豹建议**：
需要我先帮你把第一章续写里的“剔骨刀”和“令牌位置”这两处小Bug直接修好覆盖，还是咱们直接记下这个修正，直接开写**第三章：《黑水渡口》**？`;

    const res = extractEditorDraft(raw, 'manuscript');
    expect(res.source).toBe('stripped_chat');
    expect(res.strippedNoise).toBe(true);
    expect(res.looksLikeCommentaryOnly).toBe(false);
    expect(res.text).toBe(
      '暴雨敲打着寿材铺的瓦片，檐水顺着黑漆门框连成了线。\n\n周瘸子把剔骨刀插回腰间，拐杖在青砖地上狠狠杵了一下，咬牙道：“走！这鬼地方不能待了！”',
    );
  });

  it('优先精准提取 <<<DRAFT>>> 协议块，并在展示分段时隐藏原始标记与流式半截标记', () => {
    const raw = `本次纠错发现 2 处错别字与 1 处节奏拖沓，下方为可直接替换的精修版本：

<<<DRAFT:替换第1处>>>
陈砚吹熄油灯，反手插上门闩，屋里瞬间只剩火盆里一点将熄未熄的暗红炭火。
<<<END_DRAFT>>>

另一处对白也一并收紧了语气：

<<<DRAFT:替换第2处>>>
“别回头。”周瘸子压低嗓音，杖尖点在泥水里，“渡口那边已经起火了。”
<<<END_DRAFT>>>

需要我继续润色下一段吗？`;

    const res = extractEditorDraft(raw, 'manuscript');
    expect(res.source).toBe('tagged');
    expect(res.strippedNoise).toBe(true);
    expect(res.blocks).toHaveLength(2);
    expect(res.blocks[0]?.label).toBe('替换第1处');
    expect(res.blocks[1]?.label).toBe('替换第2处');
    expect(res.text).not.toContain('本次纠错发现');
    expect(res.text).not.toContain('需要我继续润色');

    const segs = splitDraftDisplaySegments(raw);
    expect(segs.filter((s) => s.kind === 'draft')).toHaveLength(2);
    expect(segs.every((s) => !s.content.includes('<<<DRAFT') && !s.content.includes('<<<END_DRAFT'))).toBe(true);

    // 流式尚未闭合时同样不暴露 <<<DRAFT 或半截 <<<END_
    const streamingSegs = splitDraftDisplaySegments(
      '分析完毕：\n<<<DRAFT:精修稿>>>江面起雾了。<<<END_DR',
      { isStreaming: true },
    );
    expect(streamingSegs).toEqual([
      { kind: 'text', content: '分析完毕：' },
      { kind: 'draft', label: '精修稿', content: '江面起雾了。', incomplete: true },
    ]);
  });

  it('纠错回复带“完整精修稿”标题时只截取精修正文，不含问题清单与修改说明', () => {
    const raw = `【问题清单】
1. 原句“非常愤怒”→ 改为动作外化。

### 完整精修稿

陆寒指节攥得发白，青瓷茶盏在他掌心喀喇裂开一道细纹。

**修改说明**：去掉了抽象情绪词，用碎茶盏承接压迫感。`;

    const res = extractEditorDraft(raw, 'manuscript');
    expect(res.source).toBe('revision_section');
    expect(res.text).toBe('陆寒指节攥得发白，青瓷茶盏在他掌心喀喇裂开一道细纹。');
  });

  it('大纲/设定模式保留分点结构，但同样剥离前后对话客套与收尾建议', () => {
    const raw = `好的，结合你现有的世界观与主线伏笔，我为你梳理了第一、二卷大纲如下：

---

### 第一卷：寒江孤灯（1–40章）
- 核心目标：陈砚查明寿材铺灭门真相
- 关键转折：黑水渡口反杀阴傀宗探子

### 第二卷：京华暗潮（41–90章）
- 核心目标：凭青铜剑令入京追查凉州旧案

---

如果你觉得第二卷节奏偏快，需要我继续把前十章的细纲拆出来吗？`;

    const res = extractEditorDraft(raw, 'outline_or_note');
    expect(res.strippedNoise).toBe(true);
    expect(res.looksLikeCommentaryOnly).toBe(false);
    expect(res.text).toContain('第一卷：寒江孤灯（1–40章）');
    expect(res.text).toContain('- 核心目标：凭青铜剑令入京追查凉州旧案');
    expect(res.text).not.toContain('我为你梳理了');
    expect(res.text).not.toContain('节奏偏快');
  });

  it('不误伤以引号开头的角色对白、单行改写和单换行客套', () => {
    const dialogue = '“好的，明天一早就出发。”陈砚压低声音道，“谁也不准走漏风声。”';
    const dRes = extractEditorDraft(dialogue, 'manuscript');
    expect(dRes.text).toBe(dialogue);
    expect(dRes.looksLikeCommentaryOnly).toBe(false);

    const shortRewrite = '他冷笑一声，抬手合上了账簿。';
    expect(cleanAiOutputForEditor(shortRewrite, 'manuscript')).toBe(shortRewrite);

    const singleNewline = '好的，以下是续写：\n雨势骤急，檐角铜铃叮当作响。\n（本章约 1200 字）';
    expect(cleanAiOutputForEditor(singleNewline, 'manuscript')).toBe('雨势骤急，檐角铜铃叮当作响。');
  });

  it('剥离“**小豹的进度提示：** / **小豹的创作手记：** / **小豹的确认提示：**”等冒号在星号内的收尾栏', () => {
    const raw = `乌篷船顺着涨满秋水的河道一路向北，转过一道弯，彻底把落霞镇的火光甩在了身后。

---

**小豹的进度提示：**
* **第二章已完成**：渡口遇阻、抢船逃生。
* **下一章预告（第三章：黑水渡口）**：师徒俩登岸休整。

您看这章节奏是否对味？若满意，咱们直接接着写**第三章：黑水渡口**！`;

    const res = extractEditorDraft(raw, 'manuscript');
    expect(res.source).toBe('stripped_chat');
    expect(res.strippedNoise).toBe(true);
    expect(res.text).toBe('乌篷船顺着涨满秋水的河道一路向北，转过一道弯，彻底把落霞镇的火光甩在了身后。');

    const outlineRaw = `守山人独眼微眯，第一次正眼打量这个十七岁的少年。

---

**小豹的确认提示：**
您看这版大纲和章节名是否符合您的预期？
* 如果**满意**，请回复“开始写第二章”。`;

    const outRes = extractEditorDraft(outlineRaw, 'outline_or_note');
    expect(outRes.strippedNoise).toBe(true);
    expect(outRes.text).toBe('守山人独眼微眯，第一次正眼打量这个十七岁的少年。');
  });

  it('精准剥离模型误仿写的「[工作台操作记录：...]」及其流式未闭合变体，且不误伤正常正文', () => {
    const leaked = `8. **第十六章《砚香馆重新开张》**（2,120 字）：明确采购验收与后厨出入规矩，衔接第二卷《一店成名》。
[工作台操作记录：《第九章 债主的饭局》：写入正文（3,008 字）（已写入）；《第十六章 砚香馆重新开张》：写入正文（2,120 字）（已写入）]`;
    expect(stripLeakedWorkspaceActionLog(leaked)).toBe(
      '8. **第十六章《砚香馆重新开张》**（2,120 字）：明确采购验收与后厨出入规矩，衔接第二卷《一店成名》。',
    );

    const streamingHalf = '已补写完成。\n[工作台操作记录：《第十章》：写入正文';
    expect(stripLeakedWorkspaceActionLog(streamingHalf, { isStreaming: true })).toBe('已补写完成。');

    const streamingPrefix = '已补写完成。\n[工作台';
    expect(stripLeakedWorkspaceActionLog(streamingPrefix, { isStreaming: true })).toBe('已补写完成。');

    const normalNovel = '茶馆墙上贴着一张告示：[今日休业，明日照常营业]。\n【卷末批注】他推门走了出去。';
    expect(stripLeakedWorkspaceActionLog(normalNovel)).toBe(normalNovel);

    const draftWithLeaked =
      '灶火渐暗，铁锅里的红油仍在微微作响。\n[工作台操作记录：《第一章》：写入正文（20 字）（已写入）]';
    expect(extractEditorDraft(draftWithLeaked, 'manuscript').text).toBe(
      '灶火渐暗，铁锅里的红油仍在微微作响。',
    );
  });
});
