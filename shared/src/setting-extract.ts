/**
 * 人物卡与世界观设定提取、去重、同名匹配及合并纯函数：
 * - 前后端共用同一套归一化与同名匹配规则，确保预览提示的「已有同名卡片」与服务端落库一致；
 * - 补充合并（append）时自动去重别名，并保留后端长篇记忆写入的「【近期剧情动态】」区段不被覆盖。
 */

export type SettingExtractSource = 'chat_reply' | 'outline';
export type SettingExtractScope = 'both' | 'characters' | 'world_settings';
export type SettingApplyMode = 'create' | 'append' | 'overwrite';

export interface ExistingCharacterRef {
  id: string;
  name: string;
  aliases: ReadonlyArray<string>;
}

export interface ExistingWorldSettingRef {
  id: string;
  title: string;
  category: string;
}

export interface RawExtractedCharacter {
  name: string;
  aliases?: string[];
  roleType?: string;
  profileText?: string;
  currentStateText?: string;
}

export interface RawExtractedWorldSetting {
  category?: string;
  title: string;
  contentText?: string;
}

export interface ExtractedCharacterCandidateDTO {
  name: string;
  aliases: string[];
  roleType: string;
  profileText: string;
  currentStateText: string;
  matchedExistingId: string | null;
  matchedExistingName: string | null;
}

export interface ExtractedWorldSettingCandidateDTO {
  category: string;
  title: string;
  contentText: string;
  matchedExistingId: string | null;
  matchedExistingTitle: string | null;
}

export interface ExtractSettingsResponseDTO {
  source: SettingExtractSource;
  scope: SettingExtractScope;
  modelDisplayName: string;
  characters: ExtractedCharacterCandidateDTO[];
  worldSettings: ExtractedWorldSettingCandidateDTO[];
}

export interface ApplyCharacterItemInput {
  mode: SettingApplyMode;
  existingId?: string | null;
  name: string;
  aliases: string[];
  roleType: string;
  profileText: string;
  currentStateText: string;
}

export interface ApplyWorldSettingItemInput {
  mode: SettingApplyMode;
  existingId?: string | null;
  category: string;
  title: string;
  contentText: string;
}

export interface BatchApplySettingsRequestDTO {
  characters: ApplyCharacterItemInput[];
  worldSettings: ApplyWorldSettingItemInput[];
}

export interface BatchApplySettingsResponseDTO {
  createdCharacters: number;
  updatedCharacters: number;
  createdWorldSettings: number;
  updatedWorldSettings: number;
}

/** 自动记忆追加的人物近期动态标题行（规范标记） */
export const AUTO_CHARACTER_STATE_HEADING = '【近期剧情动态】';

/** 自动记忆追加的人物近期动态分隔标记（规范写入格式，与 server/src/lib/memory.ts 共用） */
export const AUTO_CHARACTER_STATE_MARKER = `\n${AUTO_CHARACTER_STATE_HEADING}\n`;

/** 历史曾使用过的自动记忆动态标题行（用于向后兼容解析） */
const LEGACY_CHARACTER_STATE_HEADING = '【章节动态】';

/** 匹配任意整行自动动态标题（兼容首行、CRLF、前后空白以及新旧两种历史标记） */
const AUTO_STATE_HEADING_LINE_RE = /^[ \t]*(?:【近期剧情动态】|【章节动态】)[ \t]*$/;

export interface SplitCharacterStateResult {
  manual: string;
  autoBody: string;
  hasAutoSection: boolean;
}

/**
 * 将人物 currentStateText 拆分为「作者手动维护段」与「长篇记忆自动动态段」。
 * 兼容新旧两种整行标记（【近期剧情动态】 / 【章节动态】）、首行无前导换行、CRLF 与混合标记。
 */
export function splitCharacterStateText(raw: string): SplitCharacterStateResult {
  if (!raw) {
    return { manual: '', autoBody: '', hasAutoSection: false };
  }
  const normalized = raw.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let firstHeadingIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (AUTO_STATE_HEADING_LINE_RE.test(lines[i] ?? '')) {
      firstHeadingIdx = i;
      break;
    }
  }
  if (firstHeadingIdx < 0) {
    return {
      manual: normalized.trim(),
      autoBody: '',
      hasAutoSection: false,
    };
  }
  const manual = lines.slice(0, firstHeadingIdx).join('\n').trim();
  // 清理自动段中可能因历史双标记残留的重复标题行
  const autoLines = lines
    .slice(firstHeadingIdx + 1)
    .filter((line) => !AUTO_STATE_HEADING_LINE_RE.test(line));
  const autoBody = autoLines.join('\n').trim();
  return {
    manual,
    autoBody,
    hasAutoSection: true,
  };
}

/**
 * 组合人物手动状态与自动剧情动态：
 * 始终优先完整保留作者手动维护段（最高至 maxLength），仅使用剩余空间放置完整规范分隔标记与最近动态，
 * 绝不因自动动态追加而静默截断作者手写状态。
 */
export function composeCharacterStateText(
  manualText: string,
  autoBodyText: string,
  maxLength = 4000,
): string {
  const manual = manualText.replace(/\r\n?/g, '\n').trim();
  const autoBody = autoBodyText.replace(/\r\n?/g, '\n').trim();
  if (!autoBody) return manual.slice(0, maxLength);
  if (!manual) {
    const prefix = `${AUTO_CHARACTER_STATE_HEADING}\n`;
    const bodyBudget = Math.max(0, maxLength - prefix.length);
    return bodyBudget > 0 ? `${prefix}${autoBody.slice(0, bodyBudget).trimEnd()}` : '';
  }
  const clippedManual = manual.slice(0, maxLength);
  const marker = AUTO_CHARACTER_STATE_MARKER;
  const remainingForAuto = maxLength - clippedManual.length - marker.length;
  if (remainingForAuto <= 0) {
    // 作者手写段已占满预算：完整保留手写段，不截断手写也不写入半截分隔标记
    return clippedManual;
  }
  if (autoBody.length <= remainingForAuto) {
    return `${clippedManual}${marker}${autoBody}`;
  }
  // 动态段超出余量时优先保留最新的尾部动态（按行尽量不劈断单条），不牺牲手写段
  const lines = autoBody.split('\n');
  const keptLines: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    const addLen = line.length + (keptLines.length > 0 ? 1 : 0);
    if (used + addLen > remainingForAuto) break;
    keptLines.unshift(line);
    used += addLen;
  }
  const fittedAuto =
    keptLines.length > 0 ? keptLines.join('\n') : autoBody.slice(-remainingForAuto).trim();
  if (!fittedAuto) return clippedManual;
  return `${clippedManual}${marker}${fittedAuto}`;
}

/**
 * 供长篇记忆引擎更新人物自动剧情动态时使用：无损保留作者手动状态并统一规范分隔标记。
 */
export function updateCharacterAutoDynamicState(
  existingStateText: string,
  nextAutoBody: string,
  maxLength = 4000,
): string {
  const { manual } = splitCharacterStateText(existingStateText);
  return composeCharacterStateText(manual, nextAutoBody, maxLength);
}

/**
 * 供人物手动状态更新接口（PATCH）使用：
 * - 若客户端仅提交手动段，自动保留数据库中已有的自动剧情动态；
 * - 若旧客户端整串回传（包含任一新旧动态标题行），则规范化并保留其手动与动态部分。
 */
export function mergeCharacterManualStatePatch(
  existingStateText: string,
  incomingStateText: string,
  maxLength = 4000,
): string {
  const incomingSplit = splitCharacterStateText(incomingStateText);
  if (incomingSplit.hasAutoSection) {
    return composeCharacterStateText(incomingSplit.manual, incomingSplit.autoBody, maxLength);
  }
  const existingSplit = splitCharacterStateText(existingStateText);
  return composeCharacterStateText(incomingSplit.manual, existingSplit.autoBody, maxLength);
}

export const LEGACY_CHARACTER_STATE_MARKER = `\n${LEGACY_CHARACTER_STATE_HEADING}\n`;

/** 归一化人物名或设定标题，用于宽松去重与已有卡片匹配（忽略首尾空白、全半角空格、中文书名号与英文大小写） */
export function normalizeSettingKey(raw: string): string {
  return raw
    .trim()
    .replace(/^《(.+)》$/, '$1')
    .replace(/^【(.+)】$/, '$1')
    .replace(/[\s\u3000·•\-_—–]+/g, '')
    .toLowerCase();
}

function cleanStringList(items: ReadonlyArray<string> | undefined, excludeKey?: string): string[] {
  if (!items || items.length === 0) return [];
  const seen = new Set<string>();
  if (excludeKey) seen.add(excludeKey);
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim().slice(0, 40);
    if (!trimmed) continue;
    const key = normalizeSettingKey(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= 12) break;
  }
  return out;
}

/**
 * 清洗、去重并将 AI 提取出的人物候选与作品现有人物卡做精确/别名匹配。
 */
export function normalizeAndMatchExtractedCharacters(
  rawList: ReadonlyArray<RawExtractedCharacter>,
  existingCharacters: ReadonlyArray<ExistingCharacterRef>,
  maxItems = 20,
): ExtractedCharacterCandidateDTO[] {
  const existingByKey = new Map<string, ExistingCharacterRef>();
  for (const existing of existingCharacters) {
    const nameKey = normalizeSettingKey(existing.name);
    if (nameKey && !existingByKey.has(nameKey)) {
      existingByKey.set(nameKey, existing);
    }
    for (const alias of existing.aliases) {
      const aliasKey = normalizeSettingKey(alias);
      if (aliasKey && !existingByKey.has(aliasKey)) {
        existingByKey.set(aliasKey, existing);
      }
    }
  }

  const seenCandidateKeys = new Set<string>();
  const results: ExtractedCharacterCandidateDTO[] = [];

  for (const item of rawList) {
    const name = (item.name ?? '').trim().slice(0, 80);
    const nameKey = normalizeSettingKey(name);
    if (!name || !nameKey) continue;
    if (seenCandidateKeys.has(nameKey)) continue;

    const aliases = cleanStringList(item.aliases, nameKey);
    let matched = existingByKey.get(nameKey) ?? null;
    if (!matched) {
      for (const alias of aliases) {
        const aliasMatch = existingByKey.get(normalizeSettingKey(alias));
        if (aliasMatch) {
          matched = aliasMatch;
          break;
        }
      }
    }

    // 若多个候选同时命中同一张已有人物卡，合并去重，避免重复更新同一卡片
    const dedupeKey = matched ? `existing:${matched.id}` : `new:${nameKey}`;
    if (seenCandidateKeys.has(dedupeKey)) continue;
    seenCandidateKeys.add(nameKey);
    seenCandidateKeys.add(dedupeKey);

    const roleType = (item.roleType ?? '').trim().slice(0, 40) || '主要角色';
    const profileText = (item.profileText ?? '').trim().slice(0, 8000);
    const currentStateText = (item.currentStateText ?? '').trim().slice(0, 2000);

    results.push({
      name,
      aliases,
      roleType,
      profileText,
      currentStateText,
      matchedExistingId: matched?.id ?? null,
      matchedExistingName: matched?.name ?? null,
    });
    if (results.length >= maxItems) break;
  }

  return results;
}

/**
 * 清洗、去重并将 AI 提取出的世界观候选与作品现有世界观设定做同名匹配。
 */
export function normalizeAndMatchExtractedWorldSettings(
  rawList: ReadonlyArray<RawExtractedWorldSetting>,
  existingSettings: ReadonlyArray<ExistingWorldSettingRef>,
  maxItems = 20,
): ExtractedWorldSettingCandidateDTO[] {
  const existingByKey = new Map<string, ExistingWorldSettingRef>();
  for (const existing of existingSettings) {
    const titleKey = normalizeSettingKey(existing.title);
    if (titleKey && !existingByKey.has(titleKey)) {
      existingByKey.set(titleKey, existing);
    }
  }

  const seenKeys = new Set<string>();
  const results: ExtractedWorldSettingCandidateDTO[] = [];

  for (const item of rawList) {
    const title = (item.title ?? '').trim().slice(0, 120);
    const titleKey = normalizeSettingKey(title);
    if (!title || !titleKey) continue;

    const matched = existingByKey.get(titleKey) ?? null;
    const dedupeKey = matched ? `existing:${matched.id}` : `new:${titleKey}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const category = (item.category ?? '').trim().slice(0, 40) || '世界规则';
    const contentText = (item.contentText ?? '').trim().slice(0, 12000);

    results.push({
      category,
      title,
      contentText,
      matchedExistingId: matched?.id ?? null,
      matchedExistingTitle: matched?.title ?? null,
    });
    if (results.length >= maxItems) break;
  }

  return results;
}

/**
 * 合并纯文本内容（用于“补充合并”模式）：
 * - 原文为空直接用新文；
 * - 新文为空或已被原文完整包含时保持原文不重复拼接；
 * - 否则以空行衔接。
 */
export function mergeSettingBodyText(existingText: string, incomingText: string): string {
  const prev = existingText.trim();
  const next = incomingText.trim();
  if (!next) return prev;
  if (!prev) return next;
  if (prev.includes(next)) return prev;
  return `${prev}\n\n${next}`;
}

/**
 * 合并人物别名列表（自动去重且排除人物主姓名本身）。
 */
export function mergeCharacterAliases(
  characterName: string,
  existingAliases: ReadonlyArray<string>,
  incomingAliases: ReadonlyArray<string>,
): string[] {
  const nameKey = normalizeSettingKey(characterName);
  return cleanStringList([...existingAliases, ...incomingAliases], nameKey);
}

/**
 * 合并单行状态文本（避免换行符在单行输入框里被吞掉而粘连）。
 */
function mergeSingleLineStateText(existingText: string, incomingText: string): string {
  const prev = existingText.trim();
  const next = incomingText.trim();
  if (!next) return prev;
  if (!prev) return next;
  if (prev.includes(next)) return prev;
  const sep = /[；;。！？!?]$/.test(prev) ? '' : '；';
  return `${prev}${sep}${next}`;
}

/**
 * 合并人物当前状态文本，同时完整保留长篇记忆自动维护的「【近期剧情动态】」后缀（兼容历史「【章节动态】」）。
 */
export function mergeCharacterCurrentState(
  existingStateText: string,
  incomingStateText: string,
  mode: 'append' | 'overwrite',
): string {
  const existingSplit = splitCharacterStateText(existingStateText);
  const incomingSplit = splitCharacterStateText(incomingStateText);
  const incomingManual = incomingSplit.manual;

  const mergedManual =
    mode === 'overwrite'
      ? incomingManual
      : mergeSingleLineStateText(existingSplit.manual, incomingManual);

  const effectiveAuto = existingSplit.autoBody || incomingSplit.autoBody;
  return composeCharacterStateText(mergedManual, effectiveAuto, 4000);
}
