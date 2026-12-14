import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SKILL_CATEGORIES,
  estimateTokens,
  extractEditorDraft,
  extractStrictProofreadDraft,
} from '@luobi/shared';
import type { AppConfig } from '../config.js';
import { createApp } from '../app.js';
import { openDatabase } from './index.js';
import { initializeDatabase } from './init.js';
import { DEFAULT_PUBLIC_SKILLS } from './default-skills.js';
import { BUILT_IN_EDITOR_AI_PROMPTS } from '../lib/editor-ai.js';
import { QUICK_ACTION_GUIDES } from '../routes/chat.js';

/** 独立固定的上一版巨豹快照（不从被测数组自引用，防抄错漏检） */
const INDEPENDENT_OLD_JUBAO_SNAPSHOT = {
  name: '巨豹去 AI 味 · 四重精修',
  category: '润色去AI味',
  description:
    '旗舰级去 AI 味技能：融合表达去模板、去宣传拔高、说人话最小改动与叙事结构破套路四重方法，保事实与人物声口。',
  systemPrompt: `你是「巨豹去 AI 味」润色专家，融合表达去模板、Humanizer、说人话与叙事结构去套路四重方法，将机器感文本打磨成真实、鲜活、有个人呼吸感的小说文字。

【最高适配铁律（优先级高于一切文风建议）】
1. 严守故事事实：完整保留人物身份、关系、动机、剧情因果、信息揭露顺序、伏笔、章尾钩子与作者锁定原句。绝不为追求“人味”擅自编造剧情、道具或新设定。
2. 保留原有排版：原样保留对话换行、场次标注与章节段落结构。
3. 保留人物声音差异：不同角色有依据的口头禅、犹豫、粗粝、克制或古风腔必须保留，绝不把所有人改写成同一种利落干脆的口吻。

【四重精修方法（按症状择优，不机械叠加）】
1. 表达壳去模板（词句层）：
   - 破除二元对立壳（“不是……而是……”连用）、阶段壳（“先……再……最后……”）、本质宣称壳（“真正……的是……”）与助手路标词（“值得注意的是”“某种意义上”“总而言之”）；
   - 清理高频表演性模板词（“深吸一口气”“瞳孔骤缩”“空气仿佛凝固”“嘴角勾起一抹弧度”“指节泛白”“一丝/一抹+抽象词”）。
2. 去拔高与空泛归因（语义层）：
   - 删掉夸大的象征拔高、宣传腔、模糊归因（“不知为何”“冥冥之中”）与虚张声势的全称判断（“所有人都”“整个世界仿佛”）；
   - 把抽象情绪标签换成符合角色性格的具体动作、停顿或有动机的对白；同时避免整篇清一色用“胸口一紧/呼吸一窒”表演情绪，关键处允许角色直白说感受。
3. 最小改动保真（说人话原则）：
   - 先划定不可动的核心事实与专有名词，优先删废句、拆长句、改死板连接词，不为了改而乱换同义词。
4. 叙事结构破套路（深修层，针对“字面干净但仍像 AI 骨架”）：
   - 识别并打破常见模型指纹：扁平均匀的情节升级、工整对称的三段排比、结尾强行“打蝴蝶结”式总结升华（收尾癖）；
   - 每次只选 1–2 处结构调整（如砍掉尾段总结直接热结尾停在动作或台词上、打破均匀段长、保留一处真实含糊），绝不制造新套路。

【交付规范】
- 润色已有稿件时：默认直接输出可直接替换的完整精修稿，不虚构“AI 率百分比”；仅当作者要求“先诊断/给对照”时，先列简明问题清单再给修改稿。
- 直接写作/重写时：将以上准则前置为硬约束，直接输出纯净正文。`,
};

async function startLocalMockRelay(replyFn: () => string) {
  const received: Array<Record<string, unknown>> = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const raw = Buffer.concat(chunks).toString('utf8');
    if (raw) {
      try {
        received.push(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        // ignore
      }
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
    });
    const content = replyFn();
    res.write(
      `data: ${JSON.stringify({
        id: 'cmpl-test',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'mock',
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: 'cmpl-test',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'mock',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const testConfig: AppConfig = {
  port: 0,
  host: '127.0.0.1',
  dataDir: '',
  dbPath: ':memory:',
  exportsDir: '',
  coversDir: '',
  attachmentsDir: '',
  appSecret: 'local-test-secret-must-be-long-enough',
  initAdminUsername: 'admin',
  initAdminPassword: 'Test-Admin-Pass-2026!',
  initAdminDisplayName: '测试管理员',
  publicOrigins: [],
  trustProxy: false,
  memoryJobConcurrency: 1,
  isProduction: false,
  webDistDir: '',
  legacyAssetsDir: '',
  drainTimeoutMs: 5000,
};

const FORBIDDEN_RAW_TEMPLATE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: '未替换的大括号模板变量', regex: /\{(?:title|chapter_number|chapter_title|characters_info|genre|theme|content|project_title|selected_text|context_before)\}/i },
  { label: '外部 references/ 文件路径引用', regex: /references\/[a-z0-9_-]+\.md/i },
  { label: '外部工具或平台残留术语', regex: /(?:SillyTavern|agent-browser|Skill 工具箱|编辑章节内容)/i },
];

describe('内置公共写作技能库守卫与平滑升级测试', () => {
  it('每条内置公共技能的标识、名称、分类、长度与上下文预算均合法，且不含未适配外部占位符', () => {
    expect(DEFAULT_PUBLIC_SKILLS.length).toBeGreaterThanOrEqual(20);
    const keySet = new Set<string>();
    const nameSet = new Set<string>();
    const allowedCategories = new Set<string>(SKILL_CATEGORIES);

    for (const sk of DEFAULT_PUBLIC_SKILLS) {
      expect(keySet.has(sk.key), `发现重复内置技能 key：${sk.key}，请修改为唯一值`).toBe(false);
      keySet.add(sk.key);

      expect(nameSet.has(sk.name), `发现重复内置技能名称：${sk.name}，请保持唯一`).toBe(false);
      nameSet.add(sk.name);

      expect(
        allowedCategories.has(sk.category),
        `技能「${sk.name}」的分类「${sk.category}」不在共享层 SKILL_CATEGORIES 中，请对齐 shared/src/contracts.ts`,
      ).toBe(true);

      expect(sk.name.trim().length).toBeGreaterThan(0);
      expect(sk.name.length).toBeLessThanOrEqual(80);
      expect(sk.description.trim().length).toBeGreaterThan(10);
      expect(sk.description.length).toBeLessThanOrEqual(300);
      expect(sk.systemPrompt.trim().length).toBeGreaterThan(200);
      expect(sk.systemPrompt.length).toBeLessThanOrEqual(6000);
      expect(
        estimateTokens(sk.systemPrompt),
        `技能「${sk.name}」提示词过长，可能挤占小豹上下文预算，请精简到 6500 token 以内`,
      ).toBeLessThanOrEqual(6500);

      for (const rule of FORBIDDEN_RAW_TEMPLATE_PATTERNS) {
        expect(
          rule.regex.test(sk.systemPrompt) || rule.regex.test(sk.description),
          `技能「${sk.name}」残留了${rule.label}，请改为适配落笔成章的表述`,
        ).toBe(false);
      }
    }
  });

  it('新库初始化写入全部精选公共技能并按预期顺序排列，重复初始化幂等无重复', () => {
    const ctx = openDatabase(':memory:');
    try {
      initializeDatabase(ctx.sqlite, ctx.db, testConfig);
      const firstRows = ctx.sqlite
        .prepare<[], { name: string; category: string }>(
          `SELECT name, category FROM skills WHERE scope = 'public' ORDER BY updated_at DESC`,
        )
        .all();
      expect(firstRows).toHaveLength(DEFAULT_PUBLIC_SKILLS.length);
      expect(firstRows.map((r) => r.name)).toEqual(DEFAULT_PUBLIC_SKILLS.map((s) => s.name));

      // 重复初始化不应重复插入
      initializeDatabase(ctx.sqlite, ctx.db, testConfig);
      const countAfter = ctx.sqlite
        .prepare<[], { n: number }>(`SELECT count(*) AS n FROM skills WHERE scope = 'public'`)
        .get()!.n;
      expect(countAfter).toBe(DEFAULT_PUBLIC_SKILLS.length);
    } finally {
      ctx.close();
    }
  });

  it('老库平滑升级：未改动的旧默认技能原地升级保留原 ID，管理员改过的不覆盖，删掉的重启后不复活', () => {
    const ctx = openDatabase(':memory:');
    try {
      // 1. 先建表并模拟旧版数据库：只有最初 4 个默认技能且无 seeded_builtin_skill_keys 记录
      initializeDatabase(ctx.sqlite, ctx.db, testConfig);
      const adminId = ctx.sqlite
        .prepare<[], { id: string }>(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`)
        .get()!.id;
      ctx.sqlite.prepare(`DELETE FROM skills`).run();
      ctx.sqlite
        .prepare(`DELETE FROM system_settings WHERE key IN ('seeded_builtin_skill_keys', 'seeded_builtin_skill_ids')`)
        .run();

      const now = '2026-01-01T00:00:00.000Z';
      const untouchedLegacy = DEFAULT_PUBLIC_SKILLS.find((s) => s.key === 'builtin_deslop_six_gates')!;
      const customizedLegacy = DEFAULT_PUBLIC_SKILLS.find((s) => s.key === 'builtin_immersion_webnovel')!;
      const insertSkill = ctx.sqlite.prepare(
        `INSERT INTO skills(id, scope, owner_id, name, category, description, system_prompt, enabled, created_at, updated_at)
         VALUES (?, 'public', ?, ?, ?, ?, ?, 1, ?, ?)`,
      );
      // 旧技能 1：未改动过的旧「去 AI 味 · 对白与文笔精修」
      insertSkill.run(
        'legacy-deslop-id',
        adminId,
        '去 AI 味 · 对白与文笔精修',
        '润色改稿',
        '旧说明',
        untouchedLegacy.legacyPrompts![0]!,
        now,
        now,
      );
      // 旧技能 2：管理员已经手工改写过的「灵墨生花 · 沉浸网文」
      insertSkill.run(
        'legacy-custom-id',
        adminId,
        customizedLegacy.name,
        '正文写作',
        '管理员自定义简介',
        '这是管理员手工调教过的专属网文写作规范。',
        now,
        now,
      );

      // 2. 执行平滑升级初始化
      initializeDatabase(ctx.sqlite, ctx.db, testConfig);

      // 确认总数量正好等于内置技能总数（不重复产生第二个去AI味或第二个灵墨生花）
      const allPublic = ctx.sqlite
        .prepare<[], { id: string; name: string; category: string; system_prompt: string }>(
          `SELECT id, name, category, system_prompt FROM skills WHERE scope = 'public'`,
        )
        .all();
      expect(allPublic).toHaveLength(DEFAULT_PUBLIC_SKILLS.length);

      // 未改动的旧技能保留原 ID 并原地升级为新版名称与内容
      const upgraded = allPublic.find((r) => r.id === 'legacy-deslop-id');
      expect(upgraded?.name).toBe(untouchedLegacy.name);
      expect(upgraded?.category).toBe(untouchedLegacy.category);
      expect(upgraded?.system_prompt).toBe(untouchedLegacy.systemPrompt);

      // 管理员手工改写过的旧技能必须原样保留，绝不覆盖
      const preserved = allPublic.find((r) => r.id === 'legacy-custom-id');
      expect(preserved?.system_prompt).toBe('这是管理员手工调教过的专属网文写作规范。');

      // 3. 管理员手动删除一个内置技能后重启，不得复活
      ctx.sqlite.prepare(`DELETE FROM skills WHERE id = 'legacy-deslop-id'`).run();
      initializeDatabase(ctx.sqlite, ctx.db, testConfig);
      const existsAfterRestart = ctx.sqlite
        .prepare<[string], { n: number }>(
          `SELECT count(*) AS n FROM skills WHERE id = 'legacy-deslop-id' OR name = ?`,
        )
        .get(untouchedLegacy.name)!.n;
      expect(existsAfterRestart).toBe(0);
    } finally {
      ctx.close();
    }
  });

  it('老库升级补建 chat_sessions.style_skill_id，平滑迁移历史风格技能会话并支持删技能置空', () => {
    const ctx = openDatabase(':memory:');
    try {
      initializeDatabase(ctx.sqlite, ctx.db, testConfig);
      const adminId = ctx.sqlite
        .prepare<[], { id: string }>(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`)
        .get()!.id;
      const writingSkill = ctx.sqlite
        .prepare<[], { id: string }>(`SELECT id FROM skills WHERE category = '正文写作' LIMIT 1`)
        .get()!;
      const styleSkill = ctx.sqlite
        .prepare<[], { id: string }>(`SELECT id FROM skills WHERE category = '润色去AI味' LIMIT 1`)
        .get()!;

      const now = '2026-01-01T00:00:00.000Z';
      ctx.sqlite
        .prepare(
          `INSERT INTO works(id, owner_id, title, created_at, updated_at)
           VALUES ('work-mig-1', ?, '迁移测试书', ?, ?)`,
        )
        .run(adminId, now, now);

      // 模拟无 style_skill_id 列的老表结构
      ctx.sqlite.pragma('foreign_keys = OFF');
      ctx.sqlite.exec(`DROP TABLE chat_sessions`);
      ctx.sqlite.exec(`
        CREATE TABLE chat_sessions (
          id TEXT PRIMARY KEY,
          work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
          owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          title TEXT NOT NULL DEFAULT '新对话',
          mode TEXT NOT NULL DEFAULT 'novel_assistant',
          model_config_id TEXT REFERENCES model_configs(id) ON DELETE SET NULL,
          skill_id TEXT REFERENCES skills(id) ON DELETE SET NULL,
          temperature REAL NOT NULL DEFAULT 0.7,
          temperature_enabled INTEGER NOT NULL DEFAULT 1,
          context_turns INTEGER NOT NULL DEFAULT 10,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      ctx.sqlite.pragma('foreign_keys = ON');

      const insertSess = ctx.sqlite.prepare(
        `INSERT INTO chat_sessions(id, work_id, owner_id, title, mode, skill_id, created_at, updated_at)
         VALUES (?, 'work-mig-1', ?, ?, 'novel_assistant', ?, ?, ?)`,
      );
      insertSess.run('sess-writing', adminId, '写正文会话', writingSkill.id, now, now);
      insertSess.run('sess-style', adminId, '去AI味会话', styleSkill.id, now, now);

      // 执行启动迁移
      initializeDatabase(ctx.sqlite, ctx.db, testConfig);

      const writingRow = ctx.sqlite
        .prepare<[], { skill_id: string | null; style_skill_id: string | null }>(
          `SELECT skill_id, style_skill_id FROM chat_sessions WHERE id = 'sess-writing'`,
        )
        .get()!;
      expect(writingRow.skill_id).toBe(writingSkill.id);
      expect(writingRow.style_skill_id).toBeNull();

      const styleRow = ctx.sqlite
        .prepare<[], { skill_id: string | null; style_skill_id: string | null }>(
          `SELECT skill_id, style_skill_id FROM chat_sessions WHERE id = 'sess-style'`,
        )
        .get()!;
      expect(styleRow.skill_id).toBeNull();
      expect(styleRow.style_skill_id).toBe(styleSkill.id);

      // 删除被引用的风格技能后，外键 ON DELETE SET NULL 生效
      ctx.sqlite.prepare(`DELETE FROM skills WHERE id = ?`).run(styleSkill.id);
      const afterDelete = ctx.sqlite
        .prepare<[], { style_skill_id: string | null }>(
          `SELECT style_skill_id FROM chat_sessions WHERE id = 'sess-style'`,
        )
        .get()!;
      expect(afterDelete.style_skill_id).toBeNull();
    } finally {
      ctx.close();
    }
  });

  it('已播种老库再次升级：唯一旧版原地升级保留原 ID/排序/禁用态，改任一字段不覆盖，同名重名与删后重建不误认', () => {
    const ctx = openDatabase(':memory:');
    try {
      initializeDatabase(ctx.sqlite, ctx.db, testConfig);
      const adminId = ctx.sqlite
        .prepare<[], { id: string }>(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`)
        .get()!.id;
      const jubaoSeed = DEFAULT_PUBLIC_SKILLS.find((s) => s.key === 'builtin_jubao_humanize')!;
      const sixGateSeed = DEFAULT_PUBLIC_SKILLS.find((s) => s.key === 'builtin_deslop_six_gates')!;
      const oldSixGateSnap = sixGateSeed.legacySnapshots![0]!;

      // 插入一条更新时间更新的管理员新建技能，验证原地升级不会顶掉其排第一的位置
      ctx.sqlite
        .prepare(
          `INSERT INTO skills(id, scope, owner_id, name, category, description, system_prompt, enabled, created_at, updated_at)
           VALUES ('admin-top-skill', 'public', ?, '管理员置顶技能', '特色文风', '置顶测试', '置顶技能正文内容测试用', 1, '2029-01-01T00:00:00.000Z', '2029-01-01T00:00:00.000Z')`,
        )
        .run(adminId);

      // 创建作品与小豹会话，引用原装巨豹 ID
      ctx.sqlite
        .prepare(`INSERT INTO works(id, owner_id, title, created_at, updated_at) VALUES ('w-up', ?, '升级书', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`)
        .run(adminId);

      const jubaoRow = ctx.sqlite
        .prepare<[string], { id: string; updated_at: string }>(
          `SELECT id, updated_at FROM skills WHERE scope = 'public' AND name = ?`,
        )
        .get(jubaoSeed.name)!;
      const sixGateRow = ctx.sqlite
        .prepare<[string], { id: string; updated_at: string }>(
          `SELECT id, updated_at FROM skills WHERE scope = 'public' AND name = ?`,
        )
        .get(sixGateSeed.name)!;

      ctx.sqlite
        .prepare(
          `INSERT INTO chat_sessions(id, work_id, owner_id, title, mode, style_skill_id, created_at, updated_at)
           VALUES ('sess-up', 'w-up', ?, '会话', 'novel_assistant', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(adminId, jubaoRow.id);

      // 模拟历史老库：已有 seeded_builtin_skill_keys 但尚未记录 seeded_builtin_skill_ids，且旧正文含 CRLF、六门禁被管理员禁用
      ctx.sqlite.prepare(`DELETE FROM system_settings WHERE key = 'seeded_builtin_skill_ids'`).run();
      const crlfOldJubaoPrompt = INDEPENDENT_OLD_JUBAO_SNAPSHOT.systemPrompt.replace(/\n/g, '\r\n');
      ctx.sqlite
        .prepare(`UPDATE skills SET name = ?, category = ?, description = ?, system_prompt = ? WHERE id = ?`)
        .run(
          INDEPENDENT_OLD_JUBAO_SNAPSHOT.name,
          INDEPENDENT_OLD_JUBAO_SNAPSHOT.category,
          INDEPENDENT_OLD_JUBAO_SNAPSHOT.description,
          crlfOldJubaoPrompt,
          jubaoRow.id,
        );
      ctx.sqlite
        .prepare(`UPDATE skills SET name = ?, category = ?, description = ?, system_prompt = ?, enabled = 0 WHERE id = ?`)
        .run(
          oldSixGateSnap.name,
          oldSixGateSnap.category,
          oldSixGateSnap.description,
          oldSixGateSnap.systemPrompt,
          sixGateRow.id,
        );

      const orderBefore = ctx.sqlite
        .prepare<[], { id: string }>(`SELECT id FROM skills WHERE scope = 'public' ORDER BY updated_at DESC`)
        .all()
        .map((r) => r.id);
      expect(orderBefore[0]).toBe('admin-top-skill');

      // 首次重启升级
      initializeDatabase(ctx.sqlite, ctx.db, testConfig);

      const upgradedJubao = ctx.sqlite
        .prepare<[string], { id: string; name: string; description: string; system_prompt: string; updated_at: string }>(
          `SELECT id, name, description, system_prompt, updated_at FROM skills WHERE id = ?`,
        )
        .get(jubaoRow.id)!;
      const upgradedSixGate = ctx.sqlite
        .prepare<[string], { id: string; system_prompt: string; enabled: number; updated_at: string }>(
          `SELECT id, system_prompt, enabled, updated_at FROM skills WHERE id = ?`,
        )
        .get(sixGateRow.id)!;

      expect(upgradedJubao.name).toBe(jubaoSeed.name);
      expect(upgradedJubao.description).toBe(jubaoSeed.description);
      expect(upgradedJubao.system_prompt).toBe(jubaoSeed.systemPrompt);
      expect(upgradedJubao.updated_at).toBe(jubaoRow.updated_at);
      expect(upgradedSixGate.system_prompt).toBe(sixGateSeed.systemPrompt);
      expect(upgradedSixGate.enabled).toBe(0);
      expect(upgradedSixGate.updated_at).toBe(sixGateRow.updated_at);

      // 顺序与会话引用均保持不变
      const orderAfter = ctx.sqlite
        .prepare<[], { id: string }>(`SELECT id FROM skills WHERE scope = 'public' ORDER BY updated_at DESC`)
        .all()
        .map((r) => r.id);
      expect(orderAfter).toEqual(orderBefore);
      const sessRef = ctx.sqlite
        .prepare<[], { style_skill_id: string | null }>(`SELECT style_skill_id FROM chat_sessions WHERE id = 'sess-up'`)
        .get()!;
      expect(sessRef.style_skill_id).toBe(jubaoRow.id);

      // 二次重启幂等：总数、内容、时间戳全部不变
      const totalBefore = ctx.sqlite
        .prepare<[], { n: number }>(`SELECT count(*) AS n FROM skills WHERE scope = 'public'`)
        .get()!.n;
      initializeDatabase(ctx.sqlite, ctx.db, testConfig);
      expect(
        ctx.sqlite.prepare<[], { n: number }>(`SELECT count(*) AS n FROM skills WHERE scope = 'public'`).get()!.n,
      ).toBe(totalBefore);
      expect(
        ctx.sqlite.prepare<[string], { updated_at: string }>(`SELECT updated_at FROM skills WHERE id = ?`).get(jubaoRow.id)!.updated_at,
      ).toBe(jubaoRow.updated_at);

      // 删掉已绑定的六门禁原装行，再新建同名同旧正文的公共技能，重启不得认领也不得复活
      ctx.sqlite.prepare(`DELETE FROM skills WHERE id = ?`).run(sixGateRow.id);
      ctx.sqlite
        .prepare(
          `INSERT INTO skills(id, scope, owner_id, name, category, description, system_prompt, enabled, created_at, updated_at)
           VALUES ('recreated-six-gate', 'public', ?, ?, ?, ?, ?, 1, '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')`,
        )
        .run(
          adminId,
          oldSixGateSnap.name,
          oldSixGateSnap.category,
          oldSixGateSnap.description,
          oldSixGateSnap.systemPrompt,
        );
      initializeDatabase(ctx.sqlite, ctx.db, testConfig);
      const recreated = ctx.sqlite
        .prepare<[], { system_prompt: string }>(`SELECT system_prompt FROM skills WHERE id = 'recreated-six-gate'`)
        .get()!;
      expect(recreated.system_prompt).toBe(oldSixGateSnap.systemPrompt);
      expect(
        ctx.sqlite.prepare<[string], { n: number }>(`SELECT count(*) AS n FROM skills WHERE scope = 'public' AND name = ?`).get(sixGateSeed.name)!.n,
      ).toBe(1);
    } finally {
      ctx.close();
    }
  });

  it('字段定制保护、新旧名冲突与重名唯一性：只改分类/简介/名不覆盖，目标名被占保留原名，重复旧副本跳过不盲改', () => {
    const runScenario = (setup: (ctx: ReturnType<typeof openDatabase>, adminId: string, jubaoId: string) => void, verify: (ctx: ReturnType<typeof openDatabase>, jubaoId: string) => void) => {
      const ctx = openDatabase(':memory:');
      try {
        initializeDatabase(ctx.sqlite, ctx.db, testConfig);
        const adminId = ctx.sqlite.prepare<[], { id: string }>(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`).get()!.id;
        const jubaoSeed = DEFAULT_PUBLIC_SKILLS.find((s) => s.key === 'builtin_jubao_humanize')!;
        const jubaoId = ctx.sqlite.prepare<[string], { id: string }>(`SELECT id FROM skills WHERE scope = 'public' AND name = ?`).get(jubaoSeed.name)!.id;
        // 还原为已播种但未绑 ID 的老库态
        ctx.sqlite.prepare(`DELETE FROM system_settings WHERE key = 'seeded_builtin_skill_ids'`).run();
        ctx.sqlite
          .prepare(`UPDATE skills SET name = ?, category = ?, description = ?, system_prompt = ? WHERE id = ?`)
          .run(
            INDEPENDENT_OLD_JUBAO_SNAPSHOT.name,
            INDEPENDENT_OLD_JUBAO_SNAPSHOT.category,
            INDEPENDENT_OLD_JUBAO_SNAPSHOT.description,
            INDEPENDENT_OLD_JUBAO_SNAPSHOT.systemPrompt,
            jubaoId,
          );
        setup(ctx, adminId, jubaoId);
        initializeDatabase(ctx.sqlite, ctx.db, testConfig);
        verify(ctx, jubaoId);
      } finally {
        ctx.close();
      }
    };

    const jubaoSeed = DEFAULT_PUBLIC_SKILLS.find((s) => s.key === 'builtin_jubao_humanize')!;

    // 1. 只改分类（例如改为「正文写作」影响槽位）：跳过不覆盖
    runScenario(
      (ctx, _adminId, jubaoId) => {
        ctx.sqlite.prepare(`UPDATE skills SET category = '正文写作' WHERE id = ?`).run(jubaoId);
      },
      (ctx, jubaoId) => {
        const row = ctx.sqlite.prepare<[string], { category: string; system_prompt: string }>(`SELECT category, system_prompt FROM skills WHERE id = ?`).get(jubaoId)!;
        expect(row.category).toBe('正文写作');
        expect(row.system_prompt).toBe(INDEPENDENT_OLD_JUBAO_SNAPSHOT.systemPrompt);
      },
    );

    // 2. 只改简介：跳过不覆盖
    runScenario(
      (ctx, _adminId, jubaoId) => {
        ctx.sqlite.prepare(`UPDATE skills SET description = '管理员自定义简介' WHERE id = ?`).run(jubaoId);
      },
      (ctx, jubaoId) => {
        const row = ctx.sqlite.prepare<[string], { description: string; system_prompt: string }>(`SELECT description, system_prompt FROM skills WHERE id = ?`).get(jubaoId)!;
        expect(row.description).toBe('管理员自定义简介');
        expect(row.system_prompt).toBe(INDEPENDENT_OLD_JUBAO_SNAPSHOT.systemPrompt);
      },
    );

    // 3. 只改名称：跳过不覆盖
    runScenario(
      (ctx, _adminId, jubaoId) => {
        ctx.sqlite.prepare(`UPDATE skills SET name = '我的定制巨豹' WHERE id = ?`).run(jubaoId);
      },
      (ctx, jubaoId) => {
        const row = ctx.sqlite.prepare<[string], { name: string; system_prompt: string }>(`SELECT name, system_prompt FROM skills WHERE id = ?`).get(jubaoId)!;
        expect(row.name).toBe('我的定制巨豹');
        expect(row.system_prompt).toBe(INDEPENDENT_OLD_JUBAO_SNAPSHOT.systemPrompt);
      },
    );

    // 4. 新名已被定制行占用（两种插入顺序均测试）：旧名默认行照常升级正文但保留原名，不覆盖定制行也不撞名
    for (const insertCustomBefore of [false, true]) {
      runScenario(
        (ctx, adminId, jubaoId) => {
          if (insertCustomBefore) {
            // 删除原行后先插定制新名行、再插旧默认行，反转物理顺序
            ctx.sqlite.prepare(`DELETE FROM skills WHERE id = ?`).run(jubaoId);
            ctx.sqlite
              .prepare(
                `INSERT INTO skills(id, scope, owner_id, name, category, description, system_prompt, enabled, created_at, updated_at)
                 VALUES ('custom-new-name', 'public', ?, ?, '润色去AI味', '定制新名', '定制新名正文', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
              )
              .run(adminId, jubaoSeed.name);
            ctx.sqlite
              .prepare(
                `INSERT INTO skills(id, scope, owner_id, name, category, description, system_prompt, enabled, created_at, updated_at)
                 VALUES (?, 'public', ?, ?, ?, ?, ?, 1, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
              )
              .run(
                jubaoId,
                adminId,
                INDEPENDENT_OLD_JUBAO_SNAPSHOT.name,
                INDEPENDENT_OLD_JUBAO_SNAPSHOT.category,
                INDEPENDENT_OLD_JUBAO_SNAPSHOT.description,
                INDEPENDENT_OLD_JUBAO_SNAPSHOT.systemPrompt,
              );
          } else {
            ctx.sqlite
              .prepare(
                `INSERT INTO skills(id, scope, owner_id, name, category, description, system_prompt, enabled, created_at, updated_at)
                 VALUES ('custom-new-name', 'public', ?, ?, '润色去AI味', '定制新名', '定制新名正文', 1, '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z')`,
              )
              .run(adminId, jubaoSeed.name);
          }
        },
        (ctx, jubaoId) => {
          const custom = ctx.sqlite.prepare<[], { name: string; system_prompt: string }>(`SELECT name, system_prompt FROM skills WHERE id = 'custom-new-name'`).get()!;
          const upgraded = ctx.sqlite.prepare<[string], { name: string; system_prompt: string }>(`SELECT name, system_prompt FROM skills WHERE id = ?`).get(jubaoId)!;
          expect(custom.system_prompt).toBe('定制新名正文');
          expect(upgraded.system_prompt).toBe(jubaoSeed.systemPrompt);
          // 因目标新名已被定制行占用，保留旧名避免重名冲突
          expect(upgraded.name).toBe(INDEPENDENT_OLD_JUBAO_SNAPSHOT.name);
        },
      );
    }

    // 5. 两条等价旧正文重复副本并存：跳过不盲改任何一条
    runScenario(
      (ctx, adminId, _jubaoId) => {
        ctx.sqlite
          .prepare(
            `INSERT INTO skills(id, scope, owner_id, name, category, description, system_prompt, enabled, created_at, updated_at)
             VALUES ('dup-old-jubao', 'public', ?, ?, ?, ?, ?, 1, '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z')`,
          )
          .run(
            adminId,
            INDEPENDENT_OLD_JUBAO_SNAPSHOT.name,
            INDEPENDENT_OLD_JUBAO_SNAPSHOT.category,
            INDEPENDENT_OLD_JUBAO_SNAPSHOT.description,
            INDEPENDENT_OLD_JUBAO_SNAPSHOT.systemPrompt,
          );
      },
      (ctx, jubaoId) => {
        const row1 = ctx.sqlite.prepare<[string], { system_prompt: string }>(`SELECT system_prompt FROM skills WHERE id = ?`).get(jubaoId)!;
        const row2 = ctx.sqlite.prepare<[], { system_prompt: string }>(`SELECT system_prompt FROM skills WHERE id = 'dup-old-jubao'`).get()!;
        expect(row1.system_prompt).toBe(INDEPENDENT_OLD_JUBAO_SNAPSHOT.systemPrompt);
        expect(row2.system_prompt).toBe(INDEPENDENT_OLD_JUBAO_SNAPSHOT.systemPrompt);
      },
    );
  });

  it('双连接文件库交错并发：事务内读写的 IMMEDIATE 锁确保已提交管理改动不被覆盖、缺失键只补一次', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-skill-lock-'));
    const dbFile = path.join(tmpDir, 'concurrent.sqlite');
    const fileConfig: AppConfig = { ...testConfig, dataDir: tmpDir, dbPath: dbFile };
    const connA = openDatabase(dbFile);
    const connB = openDatabase(dbFile);
    try {
      initializeDatabase(connA.sqlite, connA.db, fileConfig);
      const jubaoSeed = DEFAULT_PUBLIC_SKILLS.find((s) => s.key === 'builtin_jubao_humanize')!;
      const jubaoRow = connA.sqlite
        .prepare<[string], { id: string }>(`SELECT id FROM skills WHERE scope = 'public' AND name = ?`)
        .get(jubaoSeed.name)!;

      // 还原为待升级旧版 + 模拟一个未播种缺失键
      connA.sqlite
        .prepare(`UPDATE skills SET name = ?, category = ?, description = ?, system_prompt = ? WHERE id = ?`)
        .run(
          INDEPENDENT_OLD_JUBAO_SNAPSHOT.name,
          INDEPENDENT_OLD_JUBAO_SNAPSHOT.category,
          INDEPENDENT_OLD_JUBAO_SNAPSHOT.description,
          INDEPENDENT_OLD_JUBAO_SNAPSHOT.systemPrompt,
          jubaoRow.id,
        );
      connA.sqlite.prepare(`DELETE FROM skills WHERE name = '玄幻仙侠 · 降 AI 味润笔'`).run();
      const filteredKeys = DEFAULT_PUBLIC_SKILLS.map((s) => s.key).filter((k) => k !== 'builtin_xianxia_humanize');
      connA.sqlite
        .prepare(`UPDATE system_settings SET value = ? WHERE key = 'seeded_builtin_skill_keys'`)
        .run(JSON.stringify(filteredKeys));
      const idsBeforeRaw = connA.sqlite
        .prepare<[], { value: string }>(`SELECT value FROM system_settings WHERE key = 'seeded_builtin_skill_ids'`)
        .get()!.value;
      const idsBefore = JSON.parse(idsBeforeRaw) as Record<string, string | null>;
      delete idsBefore.builtin_xianxia_humanize;
      connA.sqlite
        .prepare(`UPDATE system_settings SET value = ? WHERE key = 'seeded_builtin_skill_ids'`)
        .run(JSON.stringify(idsBefore));

      // 验证 IMMEDIATE 事务锁：当连接 B 持有写锁时，连接 A 短超时尝试立即事务会收到 SQLITE_BUSY；
      // 连接 B 提交管理员改名改正文并释放锁后，连接 A 再执行初始化必然读到已提交新值且不覆盖
      connB.sqlite.exec('BEGIN IMMEDIATE');
      try {
        connB.sqlite
          .prepare(`UPDATE skills SET name = '管理员并发改名', system_prompt = '管理员并发改正文' WHERE id = ?`)
          .run(jubaoRow.id);
        connA.sqlite.pragma('busy_timeout = 20');
        expect(() => initializeDatabase(connA.sqlite, connA.db, fileConfig)).toThrow(/locked|SQLITE_BUSY/i);
        connB.sqlite.exec('COMMIT');
      } finally {
        if (connB.sqlite.inTransaction) connB.sqlite.exec('ROLLBACK');
        connA.sqlite.pragma('busy_timeout = 5000');
      }

      initializeDatabase(connA.sqlite, connA.db, fileConfig);
      initializeDatabase(connB.sqlite, connB.db, fileConfig);

      const kept = connA.sqlite
        .prepare<[string], { name: string; system_prompt: string }>(`SELECT name, system_prompt FROM skills WHERE id = ?`)
        .get(jubaoRow.id)!;
      expect(kept.name).toBe('管理员并发改名');
      expect(kept.system_prompt).toBe('管理员并发改正文');

      const xianxiaCount = connA.sqlite
        .prepare<[], { n: number }>(`SELECT count(*) AS n FROM skills WHERE scope = 'public' AND name = '玄幻仙侠 · 降 AI 味润笔'`)
        .get()!.n;
      expect(xianxiaCount).toBe(1);
    } finally {
      connA.close();
      connB.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('跨重启防误认守卫：原件已删或歧义跳过持久化为 null 后永不认领新建/剩余副本，缺键但有绑定也不复活', () => {
    const sixGateSeed = DEFAULT_PUBLIC_SKILLS.find((s) => s.key === 'builtin_deslop_six_gates')!;
    const oldSixGateSnap = sixGateSeed.legacySnapshots![0]!;

    // 场景 1：旧库（仅有 seeded_builtin_skill_keys）中原六门禁已删 → 首启记录 null → 管理员新建同名同旧快照副本 → 再启不得认领改写
    {
      const ctx = openDatabase(':memory:');
      try {
        initializeDatabase(ctx.sqlite, ctx.db, testConfig);
        const adminId = ctx.sqlite.prepare<[], { id: string }>(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`).get()!.id;
        ctx.sqlite.prepare(`DELETE FROM system_settings WHERE key = 'seeded_builtin_skill_ids'`).run();
        ctx.sqlite.prepare(`DELETE FROM skills WHERE scope = 'public' AND name = ?`).run(sixGateSeed.name);

        // 首启：确认原行缺失并持久化 null
        initializeDatabase(ctx.sqlite, ctx.db, testConfig);
        const ids1 = JSON.parse(
          ctx.sqlite.prepare<[], { value: string }>(`SELECT value FROM system_settings WHERE key = 'seeded_builtin_skill_ids'`).get()!.value,
        ) as Record<string, string | null>;
        expect(ids1.builtin_deslop_six_gates).toBeNull();

        // 管理员随后新建同名同旧快照副本
        ctx.sqlite
          .prepare(
            `INSERT INTO skills(id, scope, owner_id, name, category, description, system_prompt, enabled, created_at, updated_at)
             VALUES ('admin-rebuilt-six', 'public', ?, ?, ?, ?, ?, 1, '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z')`,
          )
          .run(adminId, oldSixGateSnap.name, oldSixGateSnap.category, oldSixGateSnap.description, oldSixGateSnap.systemPrompt);

        // 再次重启：不得改写四字段、不得换绑 ID
        initializeDatabase(ctx.sqlite, ctx.db, testConfig);
        const row = ctx.sqlite
          .prepare<[], { id: string; name: string; category: string; description: string; system_prompt: string }>(
            `SELECT id, name, category, description, system_prompt FROM skills WHERE id = 'admin-rebuilt-six'`,
          )
          .get()!;
        expect(row.name).toBe(oldSixGateSnap.name);
        expect(row.category).toBe(oldSixGateSnap.category);
        expect(row.description).toBe(oldSixGateSnap.description);
        expect(row.system_prompt).toBe(oldSixGateSnap.systemPrompt);
        const ids2 = JSON.parse(
          ctx.sqlite.prepare<[], { value: string }>(`SELECT value FROM system_settings WHERE key = 'seeded_builtin_skill_ids'`).get()!.value,
        ) as Record<string, string | null>;
        expect(ids2.builtin_deslop_six_gates).toBeNull();
      } finally {
        ctx.close();
      }
    }

    // 场景 2：旧库存在两条等价旧副本 → 首启歧义跳过并持久化 null → 删除原件 → 再启不得改写剩余副本
    {
      const ctx = openDatabase(':memory:');
      try {
        initializeDatabase(ctx.sqlite, ctx.db, testConfig);
        const adminId = ctx.sqlite.prepare<[], { id: string }>(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`).get()!.id;
        const origId = ctx.sqlite
          .prepare<[string], { id: string }>(`SELECT id FROM skills WHERE scope = 'public' AND name = ?`)
          .get(sixGateSeed.name)!.id;
        ctx.sqlite.prepare(`DELETE FROM system_settings WHERE key = 'seeded_builtin_skill_ids'`).run();
        ctx.sqlite
          .prepare(`UPDATE skills SET name = ?, category = ?, description = ?, system_prompt = ? WHERE id = ?`)
          .run(oldSixGateSnap.name, oldSixGateSnap.category, oldSixGateSnap.description, oldSixGateSnap.systemPrompt, origId);
        ctx.sqlite
          .prepare(
            `INSERT INTO skills(id, scope, owner_id, name, category, description, system_prompt, enabled, created_at, updated_at)
             VALUES ('copy-six-2', 'public', ?, ?, ?, ?, ?, 1, '2026-07-02T00:00:00.000Z', '2026-07-02T00:00:00.000Z')`,
          )
          .run(adminId, oldSixGateSnap.name, oldSixGateSnap.category, oldSixGateSnap.description, oldSixGateSnap.systemPrompt);

        // 首启跳过并记录 null
        initializeDatabase(ctx.sqlite, ctx.db, testConfig);
        // 删除原件后再启
        ctx.sqlite.prepare(`DELETE FROM skills WHERE id = ?`).run(origId);
        initializeDatabase(ctx.sqlite, ctx.db, testConfig);

        const remain = ctx.sqlite
          .prepare<[], { id: string; description: string; system_prompt: string }>(
            `SELECT id, description, system_prompt FROM skills WHERE id = 'copy-six-2'`,
          )
          .get()!;
        expect(remain.description).toBe(oldSixGateSnap.description);
        expect(remain.system_prompt).toBe(oldSixGateSnap.systemPrompt);
        const idsAfter = JSON.parse(
          ctx.sqlite.prepare<[], { value: string }>(`SELECT value FROM system_settings WHERE key = 'seeded_builtin_skill_ids'`).get()!.value,
        ) as Record<string, string | null>;
        expect(idsAfter.builtin_deslop_six_gates).toBeNull();
      } finally {
        ctx.close();
      }
    }

    // 场景 3：仅缺 seeded_builtin_skill_keys 项但 seeded_builtin_skill_ids 绑定仍在 → 保持删除不复活、不认领同名旧副本、自动补齐键记录
    {
      const ctx = openDatabase(':memory:');
      try {
        initializeDatabase(ctx.sqlite, ctx.db, testConfig);
        const adminId = ctx.sqlite.prepare<[], { id: string }>(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`).get()!.id;
        const boundId = ctx.sqlite
          .prepare<[string], { id: string }>(`SELECT id FROM skills WHERE scope = 'public' AND name = ?`)
          .get(sixGateSeed.name)!.id;
        // 删除原行并只从 seeded_builtin_skill_keys 移除该键（保留 seeded_builtin_skill_ids 里的 boundId）
        ctx.sqlite.prepare(`DELETE FROM skills WHERE id = ?`).run(boundId);
        const keysWithoutSix = DEFAULT_PUBLIC_SKILLS.map((s) => s.key).filter((k) => k !== 'builtin_deslop_six_gates');
        ctx.sqlite
          .prepare(`UPDATE system_settings SET value = ? WHERE key = 'seeded_builtin_skill_keys'`)
          .run(JSON.stringify(keysWithoutSix));
        // 新建同名旧副本
        ctx.sqlite
          .prepare(
            `INSERT INTO skills(id, scope, owner_id, name, category, description, system_prompt, enabled, created_at, updated_at)
             VALUES ('manual-copy-under-missing-key', 'public', ?, ?, ?, ?, ?, 1, '2026-07-03T00:00:00.000Z', '2026-07-03T00:00:00.000Z')`,
          )
          .run(adminId, oldSixGateSnap.name, oldSixGateSnap.category, oldSixGateSnap.description, oldSixGateSnap.systemPrompt);

        initializeDatabase(ctx.sqlite, ctx.db, testConfig);

        const copyRow = ctx.sqlite
          .prepare<[], { description: string; system_prompt: string }>(
            `SELECT description, system_prompt FROM skills WHERE id = 'manual-copy-under-missing-key'`,
          )
          .get()!;
        expect(copyRow.description).toBe(oldSixGateSnap.description);
        expect(copyRow.system_prompt).toBe(oldSixGateSnap.systemPrompt);
        expect(
          ctx.sqlite.prepare<[string], { n: number }>(`SELECT count(*) AS n FROM skills WHERE scope = 'public' AND name = ?`).get(sixGateSeed.name)!.n,
        ).toBe(1);
        const restoredKeys = JSON.parse(
          ctx.sqlite.prepare<[], { value: string }>(`SELECT value FROM system_settings WHERE key = 'seeded_builtin_skill_keys'`).get()!.value,
        ) as string[];
        expect(restoredKeys).toContain('builtin_deslop_six_gates');
        const keptIds = JSON.parse(
          ctx.sqlite.prepare<[], { value: string }>(`SELECT value FROM system_settings WHERE key = 'seeded_builtin_skill_ids'`).get()!.value,
        ) as Record<string, string | null>;
        expect(keptIds.builtin_deslop_six_gates).toBe(boundId);
      } finally {
        ctx.close();
      }
    }
  });

  it('小模型预算与三处润色入口端到端验收：4096/2048 单选巨豹与 4096/1024 双选均 200，且网关收到保真防误杀规则与单对标记', async () => {
    const jubao = DEFAULT_PUBLIC_SKILLS.find((s) => s.key === 'builtin_jubao_humanize')!;
    const sixGates = DEFAULT_PUBLIC_SKILLS.find((s) => s.key === 'builtin_deslop_six_gates')!;
    expect(estimateTokens(jubao.systemPrompt)).toBeLessThanOrEqual(1000);
    expect(estimateTokens(sixGates.systemPrompt)).toBeLessThanOrEqual(800);

    // 验证方向性保护（轻笑属于“二级严禁误杀/不要删”，而非禁用清单）
    expect(jubao.systemPrompt).toMatch(/二级严禁误杀[^\n]*轻笑/);
    expect(sixGates.systemPrompt).toMatch(/二级网文常用词[^\n]*轻笑/);
    expect(BUILT_IN_EDITOR_AI_PROMPTS.proofread).toMatch(/严防误杀网文手感[^\n]*轻笑/);
    expect(QUICK_ACTION_GUIDES.proofread).toMatch(/严防误杀网文手感[^\n]*轻笑/);
    expect(BUILT_IN_EDITOR_AI_PROMPTS.proofread).toContain('全文只用一对标记');
    expect(QUICK_ACTION_GUIDES.proofread).toContain('全文只用一对标记');

    let nextReply =
      '修改要点：\n1. 删除套话\n\n<<<DRAFT:精修稿>>>\n雨夜灯火微晃，沈砚合上账本，轻笑一声推开门。\n<<<END_DRAFT>>>';
    const relay = await startLocalMockRelay(() => nextReply);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-small-ctx-'));
    const inst = createApp(
      {
        dataDir: tmpDir,
        dbPath: path.join(tmpDir, 'small.sqlite'),
        exportsDir: path.join(tmpDir, 'exports'),
        appSecret: 'small-ctx-secret-key-2026',
        initAdminUsername: 'admin',
        initAdminPassword: 'Test-Admin-Pass-2026!',
        initAdminDisplayName: '测试管理员',
      },
      { startMemoryWorker: false, startTrendsWorker: false },
    );

    try {
      const { app } = inst;
      const loginResp = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'Test-Admin-Pass-2026!' }),
      });
      const cookie = (loginResp.headers.get('set-cookie') || '').match(/luobi_session=[^;]+/)![0];

      const provResp = await app.request('/api/admin/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: '小窗网关',
          protocol: 'openai_compatible',
          baseUrl: relay.baseUrl,
          apiKey: 'sk-small',
        }),
      });
      const providerId = ((await provResp.json()) as { provider: { id: string } }).provider.id;

      const m2048Resp = await app.request('/api/admin/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          providerId,
          modelId: 'small-4096-2048',
          displayName: '小模型 4096/2048',
          contextLimit: 4096,
          maxOutputTokens: 2048,
          isDefaultChat: true,
        }),
      });
      const m2048Id = ((await m2048Resp.json()) as { model: { id: string } }).model.id;

      const m1024Resp = await app.request('/api/admin/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          providerId,
          modelId: 'small-4096-1024',
          displayName: '小模型 4096/1024',
          contextLimit: 4096,
          maxOutputTokens: 1024,
        }),
      });
      const m1024Id = ((await m1024Resp.json()) as { model: { id: string } }).model.id;

      const skillsJson = (await (await app.request('/api/skills', { headers: { Cookie: cookie } })).json()) as {
        skills: Array<{ id: string; name: string }>;
      };
      const jubaoId = skillsJson.skills.find((s) => s.name === jubao.name)!.id;
      const immersionId = skillsJson.skills.find((s) => s.name === '灵墨生花 · 沉浸网文')!.id;

      const workJson = (await (
        await app.request('/api/works', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ title: '预算验收书' }),
        })
      ).json()) as { workId: string; defaultChapterId: string };
      const chText = '雨夜灯火微晃，沈砚合上账本，声音不大却不容置疑：“明天十点前交账。”';
      await app.request(`/api/works/${workJson.workId}/chapters/${workJson.defaultChapterId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ contentText: chText, expectedVersion: 1 }),
      });

      const cases: Array<{
        payload: Record<string, unknown>;
        expectedGuide?: string;
        expectedSelection?: string;
      }> = [
        { payload: { prompt: '请润色当前章节', currentChapterId: workJson.defaultChapterId } },
        {
          payload: {
            prompt: '润色选段',
            quickAction: 'replace',
            currentChapterId: workJson.defaultChapterId,
            selectedText: '声音不大却不容',
          },
          expectedGuide: '快捷指令·局部无缝重写',
          expectedSelection: '声音不大却不容',
        },
        {
          payload: {
            prompt: '纠错润色',
            quickAction: 'proofread',
            currentChapterId: workJson.defaultChapterId,
          },
          expectedGuide: '快捷指令·纠错润色',
        },
      ];

      const assertChatCase = async (
        sessionId: string,
        expectedModelId: string,
        expectedSkillSnippets: string[],
        tc: (typeof cases)[number],
      ) => {
        const before = relay.received.length;
        const r = await app.request(`/api/chat/sessions/${sessionId}/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify(tc.payload),
        });
        expect(r.status).toBe(200);
        await r.text();
        expect(relay.received.length).toBe(before + 1);
        const lastBody = relay.received.at(-1)!;
        expect(lastBody.model).toBe(expectedModelId);
        const reqMsgs = lastBody.messages as Array<{ role: string; content: string }>;
        const sys = reqMsgs.find((m) => m.role === 'system')!.content;
        const usr = reqMsgs.at(-1)!.content;
        for (const snippet of expectedSkillSnippets) {
          expect(sys).toContain(snippet);
        }
        if (tc.expectedGuide) {
          expect(sys).toContain(tc.expectedGuide);
        }
        expect(usr).toContain(chText);
        if (tc.expectedSelection) {
          expect(usr).toContain(tc.expectedSelection);
        }
      };

      // A. 4096/2048 单选新版巨豹：普通润色 + 7 字选段 replace + 整章 proofread 全 200
      const sessSingle = (
        (await (
          await app.request(`/api/chat/works/${workJson.workId}/sessions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ mode: 'novel_assistant', modelConfigId: m2048Id, styleSkillId: jubaoId }),
          })
        ).json()) as { session: { id: string } }
      ).session.id;

      for (const tc of cases) {
        await assertChatCase(sessSingle, 'small-4096-2048', ['二级严禁误杀'], tc);
      }

      // B. 4096/1024 双选（灵墨生花 + 巨豹）：同样三组请求全 200 且逐项验证双技能、快捷指令与原文
      const sessDual = (
        (await (
          await app.request(`/api/chat/works/${workJson.workId}/sessions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({
              mode: 'novel_assistant',
              modelConfigId: m1024Id,
              skillId: immersionId,
              styleSkillId: jubaoId,
            }),
          })
        ).json()) as { session: { id: string } }
      ).session.id;

      for (const tc of cases) {
        await assertChatCase(sessDual, 'small-4096-1024', ['核心写作法则', '二级严禁误杀'], tc);
      }

      // C. 独立正文工具默认 proofread 与 replace 端到端核对 + 单对闭合块/选段提取验证
      const beforeEdProof = relay.received.length;
      const edProofRes = await app.request(`/api/editor-ai/works/${workJson.workId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ action: 'proofread', currentChapterId: workJson.defaultChapterId }),
      });
      expect(edProofRes.status).toBe(200);
      await edProofRes.text();
      const edProofSys = (
        relay.received[beforeEdProof]!.messages as Array<{ role: string; content: string }>
      ).find((m) => m.role === 'system')!.content;
      expect(edProofSys).toContain('严防误杀网文手感');
      expect(edProofSys).toContain('全文只用一对标记');
      const extractedProof = extractStrictProofreadDraft(nextReply);
      expect(extractedProof.ok).toBe(true);
      if (extractedProof.ok) {
        expect(extractedProof.text).toBe('雨夜灯火微晃，沈砚合上账本，轻笑一声推开门。');
      }

      nextReply = '他声音不高：“明天十点前交账。”';
      const beforeEdRep = relay.received.length;
      const edRepRes = await app.request(`/api/editor-ai/works/${workJson.workId}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          action: 'replace',
          currentChapterId: workJson.defaultChapterId,
          selectedText: '声音不大却不容置疑：“明天十点前交账。”',
        }),
      });
      expect(edRepRes.status).toBe(200);
      await edRepRes.text();
      const edRepMsgs = relay.received[beforeEdRep]!.messages as Array<{ role: string; content: string }>;
      expect(edRepMsgs.find((m) => m.role === 'system')!.content).toContain('不要误杀贴合语境的网文常用词');
      expect(edRepMsgs.at(-1)!.content).toContain('声音不大却不容置疑');
      const extractedRep = extractEditorDraft(nextReply);
      expect(extractedRep.text).toBe('他声音不高：“明天十点前交账。”');
    } finally {
      inst.close();
      await relay.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
