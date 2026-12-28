import { asc, desc, eq } from 'drizzle-orm';
import { streamText } from 'ai';
import { z } from 'zod';
import {
  estimateTokens,
  normalizeAndMatchExtractedCharacters,
  normalizeAndMatchExtractedWorldSettings,
  type ExistingCharacterRef,
  type ExistingWorldSettingRef,
  type ExtractSettingsResponseDTO,
  type RawExtractedCharacter,
  type RawExtractedWorldSetting,
  type SettingExtractScope,
  type SettingExtractSource,
} from '@luobi/shared';
import type { AppConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { modelConfigs, modelProviders } from '../db/schema.js';
import { decryptSecret } from './crypto.js';
import {
  createLanguageModelFromTarget,
  decryptCustomHeaders,
  resolveSafeTemperature,
  type ResolvedModelTarget,
} from './relay.js';

const RawAliasesSchema = z
  .union([z.array(z.string()), z.string()])
  .optional()
  .transform((val) => {
    if (!val) return [];
    if (Array.isArray(val)) return val.map((s) => s.trim()).filter(Boolean);
    return val
      .split(/[、,，/；;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  });

const RawCharacterItemSchema = z.object({
  name: z.string().trim().min(1).max(80),
  aliases: RawAliasesSchema,
  roleType: z.string().trim().max(40).optional(),
  profileText: z.string().trim().max(8000).optional(),
  currentStateText: z.string().trim().max(2000).optional(),
});

const RawWorldSettingItemSchema = z.object({
  category: z.string().trim().max(40).optional(),
  title: z.string().trim().min(1).max(120),
  contentText: z.string().trim().max(12000).optional(),
});

const RawExtractPayloadSchema = z.object({
  characters: z.array(RawCharacterItemSchema).max(30).default([]),
  worldSettings: z.array(RawWorldSettingItemSchema).max(30).default([]),
});

export function resolveExtractModelTarget(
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

/**
 * 容错提取模型返回的 JSON 对象：去除 <think> 思考段与 Markdown 代码块包裹。
 */
export function parseExtractedSettingsJson(rawText: string): {
  characters: RawExtractedCharacter[];
  worldSettings: RawExtractedWorldSetting[];
} {
  const cleaned = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();

  const candidates: string[] = [];
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    candidates.push(fenceMatch[1].trim());
  }
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(cleaned.slice(firstBrace, lastBrace + 1));
  }
  candidates.push(cleaned);

  let parsedObj: unknown = null;
  let lastErr: unknown = new SyntaxError('未找到合法 JSON 对象');
  for (const snippet of candidates) {
    try {
      parsedObj = JSON.parse(snippet);
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!parsedObj || typeof parsedObj !== 'object' || Array.isArray(parsedObj)) {
    throw lastErr;
  }

  const obj = parsedObj as Record<string, unknown>;
  const normalizedInput = {
    characters: Array.isArray(obj.characters) ? obj.characters : [],
    worldSettings: Array.isArray(obj.worldSettings)
      ? obj.worldSettings
      : Array.isArray(obj.world_settings)
        ? obj.world_settings
        : [],
  };

  // 逐条宽容过滤不完整条目，并在 parse 前截断至上限 30 条，避免超量候选导致整批校验报错作废
  const safeCharacters = normalizedInput.characters
    .map((item) => RawCharacterItemSchema.safeParse(item))
    .filter((r): r is z.ZodSafeParseSuccess<z.infer<typeof RawCharacterItemSchema>> => r.success)
    .map((r) => r.data)
    .slice(0, 30);

  const safeWorldSettings = normalizedInput.worldSettings
    .map((item) => RawWorldSettingItemSchema.safeParse(item))
    .filter((r): r is z.ZodSafeParseSuccess<z.infer<typeof RawWorldSettingItemSchema>> => r.success)
    .map((r) => r.data)
    .slice(0, 30);

  return RawExtractPayloadSchema.parse({
    characters: safeCharacters,
    worldSettings: safeWorldSettings,
  });
}

export interface SettingExtractContext {
  source: SettingExtractSource;
  scope: SettingExtractScope;
  workTitle: string;
  synopsis: string;
  workOutline: string;
  volumeOutlines: ReadonlyArray<{ title: string; outlineText: string }>;
  chapterOutlines: ReadonlyArray<{ title: string; outlineText: string }>;
  existingCharacters: ReadonlyArray<ExistingCharacterRef>;
  existingWorldSettings: ReadonlyArray<ExistingWorldSettingRef>;
  sourceText?: string;
}

export function buildSettingExtractPrompts(
  ctx: SettingExtractContext,
  options?: { maxPromptTokens?: number },
): {
  system: string;
  prompt: string;
} {
  const scopeDesc =
    ctx.scope === 'characters'
      ? '本次仅提取「人物卡片（characters）」，worldSettings 请返回空数组 []。'
      : ctx.scope === 'world_settings'
        ? '本次仅提取「世界观设定（worldSettings）」，characters 请返回空数组 []。'
        : '本次同时提取「人物卡片（characters）」和「世界观设定（worldSettings）」。';

  const sourceDesc =
    ctx.source === 'chat_reply'
      ? '核心提取来源是【小豹本轮回复】；请结合【本书已有大纲与剧情】补充每个角色在故事中的定位、关系与剧情切入点，但不要编造与大纲或回复冲突的设定。若回复里没有人物或世界观设定，对应数组返回 []。'
      : '核心提取来源是【本书已有大纲与剧情】（简介、总纲、分卷大纲、章节大纲）；请系统梳理其中有明确姓名或明确称谓的核心人物，以及成体系的世界观设定（如力量/修炼体系、势力组织、地理疆域、社会规则、关键器物等）。不要为无名路人甲建卡，不要凭空捏造大纲未提及的剧情。';

  const system = `你是严谨的长篇小说书库整理助手，只输出严格合法的 JSON 对象，不要输出任何额外解释或前后缀。
${scopeDesc}
${sourceDesc}

输出 JSON 结构必须严格符合：
{
  "characters": [
    {
      "name": "人物主姓名（不含书名号或括号备注）",
      "aliases": ["别名/绰号/字号，没有则为空数组"],
      "roleType": "主角 / 女主 / 重要配角 / 反派 / 导师 / 势力首领 等简短定位",
      "profileText": "结构清晰的人物小传：身份背景、性格特质、外貌记忆点、核心诉求、与他人的关键关系，以及在大纲剧情里的作用",
      "currentStateText": "当前开篇或现阶段所处位置、状态与目标（可选，无明确信息则为空字符串）"
    }
  ],
  "worldSettings": [
    {
      "category": "世界规则 / 修炼体系 / 势力组织 / 地理疆域 / 历史背景 / 道具器物 等简短分类",
      "title": "设定条目标题（简明具体）",
      "contentText": "完整、条理清晰的设定说明，可直接写入世界观卡片供后续写作防吃书参考"
    }
  ]
}

铁律：
1. 若某人物或世界观与【书库已有条目】指向同一对象，请尽量沿用已有条目的主姓名/标题，方便系统自动合并去重；
2. 禁止输出空卡片或套话占位符；宁缺毋滥；
3. characters 最多 20 条，worldSettings 最多 20 条。`;

  const sections: string[] = [];
  sections.push(`【作品名称】${ctx.workTitle}`);

  const clipByTokens = (text: string, tokenBudget: number) => {
    if (tokenBudget <= 0) return '';
    if (estimateTokens(text) <= tokenBudget) return text;
    // 二分精确按 estimateTokens 裁剪，避免中文 ~1.4 token/字下估算失真导致超窗
    const suffix = '\n…（超窗自动截断）';
    const suffixTokens = estimateTokens(suffix);
    const targetTokens = Math.max(8, tokenBudget - suffixTokens);
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (estimateTokens(text.slice(0, mid)) <= targetTokens) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo > 16 ? `${text.slice(0, lo)}${suffix}` : text.slice(0, lo);
  };

  let remainingTokens = options?.maxPromptTokens
    ? Math.max(128, options.maxPromptTokens - estimateTokens(sections[0]!))
    : Number.POSITIVE_INFINITY;

  // 若来源为「小豹本轮回复」，优先保底核心来源文本不被外围大纲挤掉
  let primaryReplySection: string | null = null;
  if (ctx.source === 'chat_reply' && ctx.sourceText?.trim()) {
    const rawReply = ctx.sourceText.trim().slice(0, 24000);
    const replyBudget = Number.isFinite(remainingTokens)
      ? Math.max(128, Math.floor(remainingTokens * 0.65))
      : Number.POSITIVE_INFINITY;
    const clippedReply = Number.isFinite(replyBudget) ? clipByTokens(rawReply, replyBudget) : rawReply;
    primaryReplySection = `【小豹本轮回复】\n${clippedReply}`;
    if (Number.isFinite(remainingTokens)) {
      remainingTokens = Math.max(0, remainingTokens - estimateTokens(primaryReplySection));
    }
  }

  if (ctx.existingCharacters.length > 0 || ctx.existingWorldSettings.length > 0) {
    const existingLines: string[] = [];
    if (ctx.existingCharacters.length > 0) {
      existingLines.push(
        '已有人物卡：' +
          ctx.existingCharacters
            .slice(0, 60)
            .map((c) => (c.aliases.length > 0 ? `${c.name}（别名：${c.aliases.join('、')}）` : c.name))
            .join('；'),
      );
    }
    if (ctx.existingWorldSettings.length > 0) {
      existingLines.push(
        '已有世界观：' +
          ctx.existingWorldSettings
            .slice(0, 60)
            .map((w) => `${w.title}[${w.category}]`)
            .join('；'),
      );
    }
    const rawExisting = `【书库已有条目】\n${existingLines.join('\n')}`;
    const existingBudget = Number.isFinite(remainingTokens)
      ? Math.floor(remainingTokens * 0.25)
      : Number.POSITIVE_INFINITY;
    const clippedExisting = Number.isFinite(existingBudget)
      ? clipByTokens(rawExisting, existingBudget)
      : rawExisting;
    if (clippedExisting) {
      sections.push(clippedExisting);
      if (Number.isFinite(remainingTokens)) {
        remainingTokens = Math.max(0, remainingTokens - estimateTokens(clippedExisting));
      }
    }
  }

  const outlineParts: string[] = [];
  if (ctx.synopsis.trim()) {
    outlineParts.push(`作品简介：\n${ctx.synopsis.trim().slice(0, 2000)}`);
  }
  if (ctx.workOutline.trim()) {
    outlineParts.push(`本书总纲：\n${ctx.workOutline.trim().slice(0, 12000)}`);
  }
  const nonEmptyVols = ctx.volumeOutlines.filter((v) => v.outlineText.trim());
  if (nonEmptyVols.length > 0) {
    const volText = nonEmptyVols
      .slice(0, 12)
      .map((v) => `《${v.title}》：${v.outlineText.trim().slice(0, 1500)}`)
      .join('\n');
    outlineParts.push(`分卷大纲：\n${volText}`);
  }
  const nonEmptyChs = ctx.chapterOutlines.filter((ch) => ch.outlineText.trim());
  if (nonEmptyChs.length > 0) {
    let chBudget = 8000;
    const chLines: string[] = [];
    for (const ch of nonEmptyChs.slice(0, 40)) {
      const piece = `${ch.title}：${ch.outlineText.trim().slice(0, 500)}`;
      if (chBudget - piece.length < 0 && chLines.length > 0) break;
      chLines.push(piece);
      chBudget -= piece.length;
    }
    if (chLines.length > 0) {
      outlineParts.push(`章节大纲：\n${chLines.join('\n')}`);
    }
  }
  if (outlineParts.length > 0) {
    const rawOutline = `【本书已有大纲与剧情】\n${outlineParts.join('\n\n')}`;
    const clippedOutline = Number.isFinite(remainingTokens)
      ? clipByTokens(rawOutline, remainingTokens)
      : rawOutline;
    if (clippedOutline) {
      sections.push(clippedOutline);
    }
  }

  if (primaryReplySection) {
    sections.push(primaryReplySection);
  }

  let prompt = sections.join('\n\n');
  if (options?.maxPromptTokens && estimateTokens(prompt) > options.maxPromptTokens) {
    prompt = clipByTokens(prompt, options.maxPromptTokens);
  }

  return {
    system,
    prompt,
  };
}

export async function extractWorkSettingsWithAi(
  target: ResolvedModelTarget,
  ctx: SettingExtractContext,
  options?: { abortSignal?: AbortSignal },
): Promise<ExtractSettingsResponseDTO> {
  const maxOutputTokens = Math.max(
    1,
    Math.min(8192, target.maxOutputTokens, Math.floor(target.contextLimit * 0.4)),
  );
  const systemEstTokens = estimateTokens(buildSettingExtractPrompts(ctx).system);
  const maxPromptTokens = Math.max(
    256,
    target.contextLimit - maxOutputTokens - systemEstTokens - 256,
  );
  const { system, prompt } = buildSettingExtractPrompts(ctx, { maxPromptTokens });
  const safeTemp = resolveSafeTemperature(0.3, target.supportsTemperature, target.maxTemperature);
  // 使用流式输出避免上游中转站 60~90 秒无字节空闲断连，并将总超时放宽至 5 分钟以兼容长纲与推理模型
  const timeoutSignal = AbortSignal.timeout(300_000);
  const abortSignal = options?.abortSignal
    ? AbortSignal.any([timeoutSignal, options.abortSignal])
    : timeoutSignal;

  const result = streamText({
    model: createLanguageModelFromTarget(target),
    system,
    prompt,
    temperature: safeTemp,
    maxOutputTokens,
    maxRetries: 0,
    abortSignal,
    onError: () => {},
  });

  let rawText = '';
  for await (const part of result.fullStream) {
    if (part.type === 'error') {
      throw part.error;
    }
    if (part.type === 'abort') {
      throw abortSignal.reason ?? new Error('abort');
    }
    if (part.type === 'text-delta') {
      rawText += part.text;
    }
  }

  const parsed = parseExtractedSettingsJson(rawText);

  const characters =
    ctx.scope === 'world_settings'
      ? []
      : normalizeAndMatchExtractedCharacters(parsed.characters, ctx.existingCharacters);

  const worldSettings =
    ctx.scope === 'characters'
      ? []
      : normalizeAndMatchExtractedWorldSettings(parsed.worldSettings, ctx.existingWorldSettings);

  return {
    source: ctx.source,
    scope: ctx.scope,
    modelDisplayName: target.displayName,
    characters,
    worldSettings,
  };
}
