import { and, asc, desc, eq } from 'drizzle-orm';
import {
  EDITOR_AI_ACTION_META,
  type EditorAiActionConfigDTO,
  type EditorAiResolvedModelDTO,
  type EditorAiSettingsDTO,
  type QuickAiAction,
  type UpdateEditorAiSettingsInput,
} from '@luobi/shared';
import type { AppConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { modelConfigs, modelProviders, systemSettings, userPreferences } from '../db/schema.js';
import { decryptSecret } from './crypto.js';
import { decryptCustomHeaders, type ResolvedModelTarget } from './relay.js';

export const EDITOR_AI_GLOBAL_SETTINGS_KEY = 'editor_ai_global_config';
export const EDITOR_AI_USER_PREF_KEY = 'editor_ai_config';

/** 正文顶部 5 项独立工具内置默认提示词 */
export const BUILT_IN_EDITOR_AI_PROMPTS: Record<QuickAiAction, string> = {
  continue_text: `【正文工具·续写正文】
1. 紧接当前章节最新正文末尾最后的动作、对话反应或未落地场景自然续写，严禁重复叙述上文已写过的剧情。若作者未指定字数：空白章直接写出 2400–2600 字完整章节正文；已有正文时顺畅补足本章至约 2400–2600 字（若本章已接近或达到该篇幅，则自然写完当前完整场景）。若作者指定了字数，则按作者要求执行。
2. 严格对齐人称、时代基调、人物当前状态与前文伏笔；用具体动作、细节与潜台词演出来，少写空洞心理总结。
3. 禁用陈腐 AI 模板词与章末强行升华总结；直接输出可入稿的纯净正文，不要加章节标题、开场白或收尾客套。`,

  continue_plot: `【正文工具·推进剧情】
1. 基于当前章节最新正文进展、章纲与未回收伏笔，推动下一段核心矛盾升级或信息差反转。
2. 人物行为与动机前后自洽，反派与配角智商在线，冲突靠博弈而非无脑巧合解决；每段推进须落到局势实质变化。
3. 自然承接当前正文末尾状态，章尾停在悬念、变故或抉择卡点；直接输出可续入的高质量纯净正文，不要加开场白。`,

  proofread: `【正文工具·纠错润色】
1. 先排查并修正当前章节的错别字、病句、标点误用、人称跳切与称谓细节矛盾，再执行网文去 AI 味精修：
   - 优先清理明显的 AI 套话：无靶子的“不是 A，而是 B / 是 A，不是 B”与三段式否定、英文腔否定对偶（“没 A，也没 B”连刷）、报告推导词（这意味着/由此可见/某种意义上）、虚胖动词（进行讨论→讨论）、句间堆砌连词、模板比喻与油腻套词（空气仿佛凝固/喉结轻滚/眸色一暗）、流水账动作清单、全知路人点名册、章末感悟升华与预告腔；
   - 严防误杀网文手感：单用贴合节拍的网文常用词（轻笑、脸色一变、合理情绪直写与利害算账）不要删；破除全靠生理微动作演情绪，以行动推进为主、关键处允许直白点破，砍掉不改局的环境空镜与多余气味描写。
2. 严守原剧情事实、设定、事件顺序、伏笔与各角色不同声口，绝不把网文改成慢热严肃文学；以替换和精简为主，不灌水拉长字数，新加词删了不影响原意就砍，改得比原文更绕的句子退回原文。
3. 可先用不超过 5 条极简要点列出关键修改处，随后将可直接与原文逐段对比替换的完整精修正文放在 <<<DRAFT:精修稿>>> 与 <<<END_DRAFT>>> 之间（全文只用一对标记，修改要点放在块外）。`,

  review: `【正文工具·防吃书审稿】
请对照本书总纲、人物卡、世界观、前序最新定稿正文与未回收伏笔执行分层审稿：
1. 【阻断级 · 合规与硬吃书】：排查平台内容合规风险，以及时间线、空间位置、视角越界、境界战力、伤势与持有物件的前后矛盾；
2. 【体验级 · 人设与节奏】：检查人物是否 OOC、开篇抓力、注水段落与章尾钩子力度；
3. 【润色级 · 文风与可读性】：指出过长文字墙、对话混段、高频套词与错别字。
每条问题须给出原句定位与具体改法（如给出可直接替换的修改示范段落，请放在 <<<DRAFT:修改示范>>> 与 <<<END_DRAFT>>> 之间），文末给出综合过审结论（可直接发布 / 建议修改后发布 / 拦截必改）。`,

  replace: `【正文工具·润色选段】
1. 仅精修【作者选中段落】，严守作者本轮要求、原剧情意图、人物关系与角色声口：清理无靶子“不是……而是……”、否定对偶、报告推导词、虚胖动词、模板比喻、流水账动作清单、无功能环境摆设与重复解释；不要误杀贴合语境的网文常用词（如轻笑、脸色一变），也不把直白情绪强行改成生硬微动作。
2. 除非作者要求扩写，以替换和精简为主，不无故拉长选段，改得比原文更绕的句子退回原文；确保与选区前后场景、语气、人称和因果无缝衔接，绝不重复前后文已有文句。
3. 直接输出可直接与原选段对比替换的精修版本，不要输出“润色后：”等前缀、解释说明或多余引号。`,
};

/** 独立正文工具发起请求时的默认任务触发句（简洁聚焦，不写入小豹聊天记录） */
export const EDITOR_AI_ACTION_TRIGGERS: Record<QuickAiAction, string> = {
  continue_text: '请紧接当前章节最新正文末尾续写接下来的正文内容。',
  continue_plot: '请结合当前章节最新正文、章纲与未回收伏笔推进下一段核心情节。',
  proofread: '请对当前章节最新正文进行细致纠错与润色，并输出可直接对比替换的完整精修稿。',
  review: '请对照本书总纲、人物设定、世界观与最新前文对当前章节正文进行防吃书与合规审稿。',
  replace: '请精细润色【作者选中段落】，保持与前后文无缝衔接并直接输出替换文本。',
};

export interface StoredActionOverride {
  /** undefined 表示未覆盖（继承下一层）；null 表示显式跟随上方默认模型；string 表示指定模型 ID */
  modelConfigId?: string | null;
  /** undefined/null 表示未覆盖（继承下一层） */
  prompt?: string | null;
}

export interface StoredEditorAiConfig {
  /** undefined 表示未覆盖（继承全站）；null 表示显式选自动优先 Gemini4hy；string 表示指定模型 ID */
  defaultModelConfigId?: string | null;
  temperature?: number;
  temperatureEnabled?: boolean;
  actions?: Partial<Record<QuickAiAction, StoredActionOverride>>;
}

interface EnabledModelEntry {
  model: typeof modelConfigs.$inferSelect;
  provider: typeof modelProviders.$inferSelect;
}

const PREFERRED_MODEL_BOUNDARY_RE =
  /(?:^|[\s/_:.-])gemini[\s_.-]*4[\s_.-]*(?:hydrogen|hy)(?:$|[\s/_:.-])/;

function normalizeCompactToken(raw: string): string {
  return raw.toLowerCase().replace(/[\s_-]+/g, '');
}

/**
 * 在所有已启用模型中按明确词边界优先匹配 Gemini4hy / gemini-4-hydrogen：
 * 1. 去分隔符精确等于 gemini4hy / gemini4hydrogen（400 分）；
 * 2. 带渠道/版本前后缀但词边界完整匹配 gemini-4-hydrogen / gemini-4-hy / gemini4hy（300 分），
 *    避免把 gemini-4-hybrid 等其他无关模型误认成首选；
 * 未找到时回退到系统默认写作模型（isDefaultChat）或首个可用模型。
 */
export function pickPreferredGemini4hyModel(
  enabledEntries: readonly EnabledModelEntry[],
): { entry: EnabledModelEntry; matchedPreferred: boolean } | null {
  if (enabledEntries.length === 0) return null;

  const scoreOf = (entry: EnabledModelEntry): number => {
    const rawNames = [entry.model.displayName.trim().toLowerCase(), entry.model.modelId.trim().toLowerCase()];
    for (const raw of rawNames) {
      const compact = normalizeCompactToken(raw);
      if (compact === 'gemini4hy' || compact === 'gemini4hydrogen') return 400;
    }
    for (const raw of rawNames) {
      if (PREFERRED_MODEL_BOUNDARY_RE.test(raw)) return 300;
    }
    return 0;
  };

  let bestEntry: EnabledModelEntry | null = null;
  let bestScore = 0;
  for (const entry of enabledEntries) {
    const score = scoreOf(entry);
    if (score > bestScore) {
      bestScore = score;
      bestEntry = entry;
    }
  }
  if (bestEntry && bestScore > 0) {
    return { entry: bestEntry, matchedPreferred: true };
  }

  return { entry: enabledEntries[0]!, matchedPreferred: false };
}

function loadEnabledModelEntries(db: AppDb): EnabledModelEntry[] {
  const providers = db
    .select()
    .from(modelProviders)
    .where(eq(modelProviders.enabled, true))
    .all();
  const providerMap = new Map(providers.map((p) => [p.id, p]));

  const models = db
    .select()
    .from(modelConfigs)
    .where(eq(modelConfigs.enabled, true))
    .orderBy(desc(modelConfigs.isDefaultChat), asc(modelConfigs.sortOrder), asc(modelConfigs.id))
    .all();

  const result: EnabledModelEntry[] = [];
  for (const model of models) {
    const provider = providerMap.get(model.providerId);
    if (provider) {
      result.push({ model, provider });
    }
  }
  return result;
}

function safeParseStoredConfig(raw: string | null | undefined): StoredEditorAiConfig {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as StoredEditorAiConfig;
  } catch {
    return {};
  }
}

export function readGlobalStoredConfig(db: AppDb): StoredEditorAiConfig {
  const row = db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.key, EDITOR_AI_GLOBAL_SETTINGS_KEY))
    .get();
  return safeParseStoredConfig(row?.value);
}

export function readUserStoredConfig(db: AppDb, userId: string): StoredEditorAiConfig {
  const row = db
    .select()
    .from(userPreferences)
    .where(and(eq(userPreferences.userId, userId), eq(userPreferences.key, EDITOR_AI_USER_PREF_KEY)))
    .get();
  return safeParseStoredConfig(row?.value);
}

function applyConfigPatch(
  base: StoredEditorAiConfig,
  patch: UpdateEditorAiSettingsInput,
): StoredEditorAiConfig {
  const next: StoredEditorAiConfig = {
    ...base,
    actions: { ...(base.actions ?? {}) },
  };

  if (patch.inheritDefaultModel) {
    delete next.defaultModelConfigId;
  } else if (patch.defaultModelConfigId !== undefined) {
    next.defaultModelConfigId = patch.defaultModelConfigId;
  }

  if (patch.inheritTemperature) {
    delete next.temperature;
    delete next.temperatureEnabled;
  } else {
    if (patch.temperature !== undefined) {
      next.temperature = patch.temperature;
    }
    if (patch.temperatureEnabled !== undefined) {
      next.temperatureEnabled = patch.temperatureEnabled;
    }
  }

  if (patch.actions) {
    for (const meta of EDITOR_AI_ACTION_META) {
      const actionPatch = patch.actions[meta.action];
      if (!actionPatch) continue;
      const prevAction = next.actions?.[meta.action] ?? {};
      const updatedAction: StoredActionOverride = { ...prevAction };

      if (actionPatch.inheritModel) {
        delete updatedAction.modelConfigId;
      } else if (actionPatch.modelConfigId !== undefined) {
        updatedAction.modelConfigId = actionPatch.modelConfigId;
      }

      if (actionPatch.prompt !== undefined) {
        const trimmed = actionPatch.prompt?.trim() ?? '';
        if (trimmed) {
          updatedAction.prompt = trimmed;
        } else {
          delete updatedAction.prompt;
        }
      }

      if (
        updatedAction.modelConfigId === undefined &&
        (updatedAction.prompt === undefined || updatedAction.prompt === null)
      ) {
        delete next.actions![meta.action];
      } else {
        next.actions![meta.action] = updatedAction;
      }
    }
  }

  return next;
}

function toResolvedModelDTO(
  entry: EnabledModelEntry,
  matchedPreferred: boolean,
): EditorAiResolvedModelDTO {
  return {
    id: entry.model.id,
    displayName: entry.model.displayName,
    modelId: entry.model.modelId,
    matchedPreferred,
  };
}

function buildResolvedSettingsDTO(
  enabledEntries: readonly EnabledModelEntry[],
  globalCfg: StoredEditorAiConfig,
  userCfg: StoredEditorAiConfig | null,
): EditorAiSettingsDTO {
  const entryMap = new Map(enabledEntries.map((e) => [e.model.id, e]));
  const autoPicked = pickPreferredGemini4hyModel(enabledEntries);
  const autoResolved = autoPicked
    ? toResolvedModelDTO(autoPicked.entry, autoPicked.matchedPreferred)
    : null;

  // 先解析管理员全站默认模型（失效 ID 回退自动匹配）
  const validGlobalDefaultEntry =
    typeof globalCfg.defaultModelConfigId === 'string'
      ? entryMap.get(globalCfg.defaultModelConfigId) ?? null
      : null;
  const globalDefaultModel: EditorAiResolvedModelDTO | null = validGlobalDefaultEntry
    ? toResolvedModelDTO(validGlobalDefaultEntry, false)
    : autoResolved;

  // 再解析当前层生效的默认模型：
  // - 用户显式选 null（强制自动匹配 Gemini4hy） -> source='user', id=null, resolved=autoResolved
  // - 用户选有效模型 ID -> source='user', id=userId, resolved=entry
  // - 用户未覆盖或所选模型已失效 -> 向下检查全站默认模型 -> 自动匹配
  let defaultModelConfigId: string | null = null;
  let defaultModelSource: 'user' | 'global' | 'auto' = 'auto';
  let resolvedDefaultModel: EditorAiResolvedModelDTO | null = autoResolved;

  if (userCfg && userCfg.defaultModelConfigId === null) {
    defaultModelConfigId = null;
    defaultModelSource = 'user';
    resolvedDefaultModel = autoResolved;
  } else if (
    userCfg &&
    typeof userCfg.defaultModelConfigId === 'string' &&
    entryMap.has(userCfg.defaultModelConfigId)
  ) {
    const entry = entryMap.get(userCfg.defaultModelConfigId)!;
    defaultModelConfigId = entry.model.id;
    defaultModelSource = 'user';
    resolvedDefaultModel = toResolvedModelDTO(entry, false);
  } else if (validGlobalDefaultEntry) {
    defaultModelConfigId = validGlobalDefaultEntry.model.id;
    defaultModelSource = 'global';
    resolvedDefaultModel = toResolvedModelDTO(validGlobalDefaultEntry, false);
  } else {
    defaultModelConfigId = null;
    defaultModelSource = 'auto';
    resolvedDefaultModel = autoResolved;
  }

  const hasUserTemp =
    userCfg !== null &&
    (userCfg.temperature !== undefined || userCfg.temperatureEnabled !== undefined);
  const hasGlobalTemp =
    globalCfg.temperature !== undefined || globalCfg.temperatureEnabled !== undefined;

  const temperature = hasUserTemp
    ? (userCfg?.temperature ?? globalCfg.temperature ?? 0.65)
    : (globalCfg.temperature ?? 0.65);
  const temperatureEnabled = hasUserTemp
    ? (userCfg?.temperatureEnabled ?? globalCfg.temperatureEnabled ?? true)
    : (globalCfg.temperatureEnabled ?? true);
  const temperatureSource: 'user' | 'global' | 'builtin' = hasUserTemp
    ? 'user'
    : hasGlobalTemp
      ? 'global'
      : 'builtin';

  const actions = {} as Record<QuickAiAction, EditorAiActionConfigDTO>;
  for (const meta of EDITOR_AI_ACTION_META) {
    const gAction = globalCfg.actions?.[meta.action];
    const uAction = userCfg?.actions?.[meta.action];

    const validGlobalActionModel =
      typeof gAction?.modelConfigId === 'string' && entryMap.has(gAction.modelConfigId)
        ? gAction.modelConfigId
        : null;

    // 动作模型逐层解析：用户显式选 null（跟随工具默认）或有效 ID > 失效/未设时继续检查全站同动作有效配置 > 跟随默认
    let actionModelConfigId: string | null = null;
    let modelSource: 'user' | 'global' | 'inherit' = 'inherit';
    if (uAction && uAction.modelConfigId === null) {
      actionModelConfigId = null;
      modelSource = 'user';
    } else if (
      uAction &&
      typeof uAction.modelConfigId === 'string' &&
      entryMap.has(uAction.modelConfigId)
    ) {
      actionModelConfigId = uAction.modelConfigId;
      modelSource = 'user';
    } else if (validGlobalActionModel) {
      actionModelConfigId = validGlobalActionModel;
      modelSource = 'global';
    } else {
      actionModelConfigId = null;
      modelSource = 'inherit';
    }

    const userPrompt = uAction?.prompt?.trim() || '';
    const globalPrompt = gAction?.prompt?.trim() || '';
    const builtInPrompt = BUILT_IN_EDITOR_AI_PROMPTS[meta.action];

    const inheritedPrompt =
      userCfg !== null ? globalPrompt || builtInPrompt : builtInPrompt;
    const effectivePrompt = userPrompt || globalPrompt || builtInPrompt;
    const promptSource: 'user' | 'global' | 'builtin' = userPrompt
      ? 'user'
      : globalPrompt
        ? 'global'
        : 'builtin';
    const isCustomPrompt =
      userCfg !== null ? Boolean(userPrompt) : Boolean(globalPrompt);

    actions[meta.action] = {
      action: meta.action,
      label: meta.label,
      description: meta.description,
      modelConfigId: actionModelConfigId,
      modelSource,
      prompt: effectivePrompt,
      promptSource,
      inheritedPrompt,
      isCustomPrompt,
    };
  }

  return {
    defaultModelConfigId,
    defaultModelSource,
    globalDefaultModel,
    resolvedDefaultModel,
    temperature,
    temperatureEnabled,
    temperatureSource,
    actions,
    builtInPrompts: { ...BUILT_IN_EDITOR_AI_PROMPTS },
  };
}

/** 读取当前作者生效的正文工具配置（个人覆盖 > 管理员全站默认 > 内置默认） */
export function getEffectiveEditorAiSettings(db: AppDb, userId: string): EditorAiSettingsDTO {
  const enabledEntries = loadEnabledModelEntries(db);
  const globalCfg = readGlobalStoredConfig(db);
  const userCfg = readUserStoredConfig(db, userId);
  return buildResolvedSettingsDTO(enabledEntries, globalCfg, userCfg);
}

/** 读取管理员全站默认正文工具配置 */
export function getGlobalEditorAiSettings(db: AppDb): EditorAiSettingsDTO {
  const enabledEntries = loadEnabledModelEntries(db);
  const globalCfg = readGlobalStoredConfig(db);
  return buildResolvedSettingsDTO(enabledEntries, globalCfg, null);
}

/** 保存当前作者个人正文工具设置 */
export function saveUserEditorAiSettings(
  db: AppDb,
  userId: string,
  patch: UpdateEditorAiSettingsInput,
): EditorAiSettingsDTO {
  const existing = readUserStoredConfig(db, userId);
  const merged = applyConfigPatch(existing, patch);
  const now = new Date().toISOString();
  db.insert(userPreferences)
    .values({
      userId,
      key: EDITOR_AI_USER_PREF_KEY,
      value: JSON.stringify(merged),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [userPreferences.userId, userPreferences.key],
      set: { value: JSON.stringify(merged), updatedAt: now },
    })
    .run();
  return getEffectiveEditorAiSettings(db, userId);
}

/** 重置当前作者个人正文工具设置（可指定单个功能，或清空全部个人覆盖） */
export function resetUserEditorAiSettings(
  db: AppDb,
  userId: string,
  action?: QuickAiAction,
): EditorAiSettingsDTO {
  if (!action) {
    db.delete(userPreferences)
      .where(
        and(eq(userPreferences.userId, userId), eq(userPreferences.key, EDITOR_AI_USER_PREF_KEY)),
      )
      .run();
    return getEffectiveEditorAiSettings(db, userId);
  }
  const existing = readUserStoredConfig(db, userId);
  if (existing.actions && existing.actions[action]) {
    const nextActions = { ...existing.actions };
    delete nextActions[action];
    const next: StoredEditorAiConfig = { ...existing, actions: nextActions };
    const now = new Date().toISOString();
    db.insert(userPreferences)
      .values({
        userId,
        key: EDITOR_AI_USER_PREF_KEY,
        value: JSON.stringify(next),
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [userPreferences.userId, userPreferences.key],
        set: { value: JSON.stringify(next), updatedAt: now },
      })
      .run();
  }
  return getEffectiveEditorAiSettings(db, userId);
}

/** 保存管理员全站默认正文工具设置 */
export function saveGlobalEditorAiSettings(
  db: AppDb,
  patch: UpdateEditorAiSettingsInput,
): EditorAiSettingsDTO {
  const existing = readGlobalStoredConfig(db);
  const merged = applyConfigPatch(existing, patch);
  const now = new Date().toISOString();
  db.insert(systemSettings)
    .values({
      key: EDITOR_AI_GLOBAL_SETTINGS_KEY,
      value: JSON.stringify(merged),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: systemSettings.key,
      set: { value: JSON.stringify(merged), updatedAt: now },
    })
    .run();
  return getGlobalEditorAiSettings(db);
}

export interface ResolvedEditorAiRuntime {
  target: ResolvedModelTarget;
  actionConfig: EditorAiActionConfigDTO;
  temperature: number;
  temperatureEnabled: boolean;
}

/** 解析本次独立正文工具运行所需的模型连接与提示词配置 */
export function resolveEditorAiRuntime(
  db: AppDb,
  config: AppConfig,
  userId: string,
  action: QuickAiAction,
  overrideModelConfigId?: string | null,
): ResolvedEditorAiRuntime | null {
  const enabledEntries = loadEnabledModelEntries(db);
  if (enabledEntries.length === 0) return null;

  const globalCfg = readGlobalStoredConfig(db);
  const userCfg = readUserStoredConfig(db, userId);
  const effective = buildResolvedSettingsDTO(enabledEntries, globalCfg, userCfg);
  const actionConfig = effective.actions[action];

  // 模型选择优先级：本次单次指定 > 该功能有效配置（个人>全站） > 工具默认有效模型（个人>全站>自动 Gemini4hy）
  const candidateIds = [
    overrideModelConfigId || null,
    actionConfig.modelConfigId,
    effective.resolvedDefaultModel?.id ?? null,
  ];

  let pickedEntry: EnabledModelEntry | undefined;
  for (const cid of candidateIds) {
    if (!cid) continue;
    const found = enabledEntries.find((e) => e.model.id === cid);
    if (found) {
      pickedEntry = found;
      break;
    }
  }
  if (!pickedEntry) {
    pickedEntry = pickPreferredGemini4hyModel(enabledEntries)?.entry;
  }
  if (!pickedEntry) return null;

  const { model, provider } = pickedEntry;
  const target: ResolvedModelTarget = {
    providerId: provider.id,
    providerName: provider.name,
    protocol: provider.protocol as ResolvedModelTarget['protocol'],
    baseUrl: provider.baseUrl,
    apiKey: decryptSecret(provider.apiKeyEncrypted, config.appSecret),
    customHeaders: decryptCustomHeaders(provider.customHeadersEncrypted, config.appSecret),
    modelConfigId: model.id,
    modelId: model.modelId,
    displayName: model.displayName,
    contextLimit: model.contextLimit,
    maxOutputTokens: model.maxOutputTokens,
    supportsReasoning: Boolean(model.supportsReasoning),
    reasoningFormat: model.reasoningFormat as ResolvedModelTarget['reasoningFormat'],
    supportsTemperature: Boolean(model.supportsTemperature),
    maxTemperature: model.maxTemperature,
  };

  return {
    target,
    actionConfig,
    temperature: effective.temperature,
    temperatureEnabled: effective.temperatureEnabled,
  };
}
