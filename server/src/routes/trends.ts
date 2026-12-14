import { Hono } from 'hono';
import { asc, desc, eq } from 'drizzle-orm';
import { generateText } from 'ai';
import { z } from 'zod';
import {
  NOVEL_TAGS,
  TrendAiFocusSchema,
  TrendPeriodSchema,
  TrendPlatformSchema,
  type TrendAiAnalysisDTO,
  type TrendAiFocus,
  type TrendAiIdeaDTO,
  type WorkAudience,
  type WorkType,
} from '@luobi/shared';
import type { AppConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { modelConfigs, modelProviders } from '../db/schema.js';
import { requireAuth, type AuthVariables } from '../lib/auth.js';
import { decryptSecret } from '../lib/crypto.js';
import {
  createLanguageModelFromTarget,
  decryptCustomHeaders,
  formatUpstreamErrorMessage,
  resolveSafeTemperature,
  type ResolvedModelTarget,
} from '../lib/relay.js';
import type { TrendsService } from '../lib/trends-service.js';

const RefreshBodySchema = z.object({
  platform: TrendPlatformSchema.optional(),
  board: z.string().trim().max(40).optional(),
  category: z.string().trim().max(40).optional(),
});

const AiAnalyzeBodySchema = z.object({
  platform: TrendPlatformSchema,
  board: z.string().trim().max(40).optional(),
  category: z.string().trim().max(40).optional(),
  focus: TrendAiFocusSchema.default('comprehensive'),
  modelConfigId: z.string().trim().min(1).nullable().optional(),
});

const AiIdeaRawSchema = z.object({
  title: z.string().trim().min(1).max(60),
  workType: z.enum(['long', 'short']).default('long'),
  audience: z.enum(['male', 'female', 'all']).default('all'),
  tags: z.array(z.string().trim().min(1)).default([]),
  readerPromise: z.string().trim().min(1).max(200),
  protagonist: z.string().trim().min(1).max(240),
  differentiation: z.string().trim().min(1).max(240),
  synopsis: z.string().trim().min(1).max(600),
});

const AiResponseRawSchema = z.object({
  marketSummary: z.string().trim().min(1).max(800),
  titleAndHookPatterns: z.array(z.string().trim().min(1)).min(1).max(8),
  characterAndPleasureModel: z.array(z.string().trim().min(1)).min(1).max(8),
  ideas: z.array(AiIdeaRawSchema).min(1).max(5),
});

const FOCUS_PROMPTS: Record<TrendAiFocus, string> = {
  comprehensive: '综合拆解市场风向、热门书名与简介钩子规律、人设爽点模型，并给出 3 个高转化原创差异化选题。',
  hooks: '重点拆解热榜高在读作品的书名命名公式、前 3 句简介抓手与黄金三章强情绪钩子，并设计 3 个自带强钩子的原创选题。',
  blue_ocean: '重点识别当前榜单里已经内卷的同质化套路，挖掘“70%成熟爽点 + 30%新鲜包装/反差切口”的蓝海差异化选题。',
};

function resolveAnalysisModelTarget(
  db: AppDb,
  config: AppConfig,
  requestedModelId?: string | null,
): ResolvedModelTarget | null {
  const providers = db
    .select()
    .from(modelProviders)
    .where(eq(modelProviders.enabled, true))
    .all();
  const providerMap = new Map(providers.map((p) => [p.id, p]));

  const enabledModels = db
    .select()
    .from(modelConfigs)
    .where(eq(modelConfigs.enabled, true))
    .orderBy(desc(modelConfigs.isDefaultChat), asc(modelConfigs.sortOrder), asc(modelConfigs.id))
    .all()
    .filter((m) => providerMap.has(m.providerId));

  const picked =
    (requestedModelId ? enabledModels.find((m) => m.id === requestedModelId) : undefined) ??
    enabledModels[0];
  if (!picked) return null;
  const provider = providerMap.get(picked.providerId);
  if (!provider) return null;

  return {
    providerId: provider.id,
    providerName: provider.name,
    protocol: provider.protocol as ResolvedModelTarget['protocol'],
    baseUrl: provider.baseUrl,
    apiKey: decryptSecret(provider.apiKeyEncrypted, config.appSecret),
    customHeaders: decryptCustomHeaders(provider.customHeadersEncrypted, config.appSecret),
    modelConfigId: picked.id,
    modelId: picked.modelId,
    displayName: picked.displayName,
    contextLimit: picked.contextLimit,
    maxOutputTokens: picked.maxOutputTokens,
    supportsReasoning: Boolean(picked.supportsReasoning),
    reasoningFormat: picked.reasoningFormat as ResolvedModelTarget['reasoningFormat'],
    supportsTemperature: Boolean(picked.supportsTemperature),
    maxTemperature: picked.maxTemperature,
  };
}

/** 将 AI 输出标签收敛到落笔成章标准标签池或截断至 <= 20 字，最多 2 个 */
function normalizeIdeaTags(rawTags: string[]): string[] {
  const out: string[] = [];
  for (const tag of rawTags) {
    const clean = tag.trim().slice(0, 20);
    if (!clean) continue;
    const exact = NOVEL_TAGS.find((t) => t === clean);
    const partial = exact ?? NOVEL_TAGS.find((t) => t.includes(clean) || clean.includes(t));
    const chosen = partial ?? clean;
    if (!out.includes(chosen)) {
      out.push(chosen);
    }
    if (out.length >= 2) break;
  }
  return out;
}

export function parseTrendAiJson(rawText: string): {
  marketSummary: string;
  titleAndHookPatterns: string[];
  characterAndPleasureModel: string[];
  ideas: TrendAiIdeaDTO[];
} {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = fenced?.[1] ?? trimmed;
  const startIdx = candidate.indexOf('{');
  const endIdx = candidate.lastIndexOf('}');
  const jsonText =
    startIdx >= 0 && endIdx > startIdx ? candidate.slice(startIdx, endIdx + 1) : candidate;

  const parsed = AiResponseRawSchema.parse(JSON.parse(jsonText));
  return {
    marketSummary: parsed.marketSummary,
    titleAndHookPatterns: parsed.titleAndHookPatterns.slice(0, 6),
    characterAndPleasureModel: parsed.characterAndPleasureModel.slice(0, 6),
    ideas: parsed.ideas.slice(0, 3).map((idea) => ({
      title: idea.title.slice(0, 60),
      workType: idea.workType as WorkType,
      audience: idea.audience as WorkAudience,
      tags: normalizeIdeaTags(idea.tags),
      readerPromise: idea.readerPromise,
      protagonist: idea.protagonist,
      differentiation: idea.differentiation,
      synopsis: idea.synopsis,
    })),
  };
}

export function createTrendsRoutes(
  db: AppDb,
  config: AppConfig,
  trendsService: TrendsService,
): Hono<{ Variables: AuthVariables }> {
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', requireAuth(db));

  // ===== 五大平台实时总览（毫秒级秒返） =====
  app.get('/summary', (c) => {
    const platforms = trendsService.getPlatformsSummary();
    if (platforms.every((p) => p.cachedBookCount === 0 && p.syncStatus === 'idle')) {
      void trendsService.syncAllDefaultBoards(false).catch(() => {});
    }
    return c.json({ platforms });
  });

  // ===== 单个平台榜单与趋势详情（L1/L2 命中秒返 + SWR 实时同步） =====
  app.get('/board', async (c) => {
    const rawPlatform = c.req.query('platform') || 'fanqie';
    const parsedPlatform = TrendPlatformSchema.safeParse(rawPlatform);
    if (!parsedPlatform.success) {
      return c.json({ error: '不支持的榜单平台' }, 400);
    }

    const rawPeriod = c.req.query('period') || 'today';
    const parsedPeriod = TrendPeriodSchema.safeParse(rawPeriod);
    const period = parsedPeriod.success ? parsedPeriod.data : 'today';
    const board = c.req.query('board') || undefined;
    const category = c.req.query('category') || undefined;
    const force = c.req.query('force') === 'true' || c.req.query('force') === '1';

    try {
      const data = await trendsService.getBoardView({
        platform: parsedPlatform.data,
        boardSlug: board,
        categoryKey: category,
        period,
        force,
      });
      return c.json({ data });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : '加载网文风向标失败，请稍后重试' },
        502,
      );
    }
  });

  // ===== 手动立即刷新（单榜实时拉取或全平台同步） =====
  app.post('/refresh', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = RefreshBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: '刷新参数无效' }, 400);
    }

    try {
      if (parsed.data.platform) {
        const data = await trendsService.getBoardView({
          platform: parsed.data.platform,
          boardSlug: parsed.data.board,
          categoryKey: parsed.data.category,
          period: 'today',
          force: true,
        });
        return c.json({ data, platforms: trendsService.getPlatformsSummary() });
      }
      const platforms = await trendsService.syncAllDefaultBoards(true);
      return c.json({ platforms });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : '实时刷新失败，请稍后重试' },
        502,
      );
    }
  });

  // ===== AI 扫榜选题分析（基于当前真实在榜样本生成原创选题方向） =====
  app.post('/ai-analyze', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = AiAnalyzeBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '分析参数不合法' }, 400);
    }

    const target = resolveAnalysisModelTarget(db, config, parsed.data.modelConfigId);
    if (!target) {
      return c.json(
        { error: '当前还没有可用的写作模型，请联系管理员在「后台配置」添加后再使用 AI 扫榜选题' },
        400,
      );
    }

    let boardData;
    try {
      boardData = await trendsService.getBoardView({
        platform: parsed.data.platform,
        boardSlug: parsed.data.board,
        categoryKey: parsed.data.category,
        period: 'today',
        force: false,
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : '当前榜单暂无可分析的作品样本' },
        502,
      );
    }

    const samples = boardData.books.slice(0, 20);
    if (samples.length === 0) {
      return c.json({ error: '当前榜单暂无可分析的作品样本' }, 400);
    }

    const sampleLines = samples.map((b) => {
      const tagStr = b.tags.slice(0, 4).join('/');
      const metric = b.metricText ? `${b.metricLabel}:${b.metricText}` : `TOP${b.rank}`;
      const introSlice = b.intro.replace(/\s+/g, ' ').slice(0, 110);
      return `${b.rank}. 《${b.title}》| ${b.subCategory || b.category} | ${metric}${b.wordDisplay ? ` | ${b.wordDisplay}` : ''}${tagStr ? ` | 标签:${tagStr}` : ''}\n   简介:${introSlice}`;
    });

    const hotTagStr = boardData.hotTags
      .slice(0, 12)
      .map((t) => `${t.tag}(${t.count})`)
      .join('、');

    const systemPrompt = `你是资深中文网文平台总编兼爆款选题策划专家，只返回严格合法的 JSON 对象，不输出 Markdown 之外的废话。
你的任务：${FOCUS_PROMPTS[parsed.data.focus]}
硬性要求：
1. 必须基于下面提供的真实榜单作品提炼规律，严禁照抄原书名、原主角名或原剧情；
2. 给出 3 个原创差异化选题方向，每个选题必须提供可直接开书的书名、长短篇建议（long 或 short）、目标频道（male / female / all）、1-2 个精准标签（优先从：${NOVEL_TAGS.slice(0, 20).join('、')} 中选取）、一句话读者承诺、主角核心设定、差异化切入点与 120-260 字高抓力简介；
3. JSON 字段必须精确为：
{
  "marketSummary": "150-260字市场风向总结",
  "titleAndHookPatterns": ["规律1", "规律2", "规律3"],
  "characterAndPleasureModel": ["人设与爽点模型1", "模型2", "模型3"],
  "ideas": [
    {
      "title": "原创书名",
      "workType": "long",
      "audience": "female",
      "tags": ["标签1", "标签2"],
      "readerPromise": "一句话说明读者能爽到什么",
      "protagonist": "主角身份+性格反差+金手指/执念",
      "differentiation": "如何避开榜单内卷、做出差异化记忆点",
      "synopsis": "可直接放入作品简介的强钩子文案"
    }
  ]
}`;

    const userPrompt = `【分析范围】${boardData.platformName} · ${boardData.boardName}（数据日期 ${boardData.snapshotDate}，共 ${boardData.totalBooks} 本，抽样前 ${samples.length} 本）
【高频元素词】${hotTagStr || '暂无'}
【在榜真实样本】
${sampleLines.join('\n')}`;

    try {
      const safeTemp = resolveSafeTemperature(0.7, target.supportsTemperature, target.maxTemperature);
      const maxOutputTokens = Math.min(2600, target.maxOutputTokens);
      const result = await generateText({
        model: createLanguageModelFromTarget(target),
        system: systemPrompt,
        prompt: userPrompt,
        temperature: safeTemp,
        maxOutputTokens,
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(90_000),
      });

      const structured = parseTrendAiJson(result.text);
      const analysis: TrendAiAnalysisDTO = {
        platformName: boardData.platformName,
        boardName: boardData.boardName,
        sampleCount: samples.length,
        focus: parsed.data.focus,
        modelDisplayName: target.displayName,
        generatedAt: new Date().toISOString(),
        ...structured,
      };
      return c.json({ analysis });
    } catch (err) {
      const msg =
        err instanceof SyntaxError || err instanceof z.ZodError
          ? '模型返回的扫榜结果格式异常，请稍后重试或切换其他写作模型'
          : formatUpstreamErrorMessage(err);
      return c.json({ error: msg }, 502);
    }
  });

  return app;
}
