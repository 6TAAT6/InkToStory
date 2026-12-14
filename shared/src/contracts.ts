import { z } from 'zod';

/** 账号角色：仅管理员与作者两级 */
export const UserRoleSchema = z.enum(['admin', 'author']);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const UserStatusSchema = z.enum(['active', 'disabled']);
export type UserStatus = z.infer<typeof UserStatusSchema>;

/** 模型通道协议类型：中转站主力为 openai_compatible，兼顾原生协议 */
export const ProviderProtocolSchema = z.enum([
  'openai_compatible',
  'openai_responses',
  'anthropic',
  'google',
]);
export type ProviderProtocol = z.infer<typeof ProviderProtocolSchema>;

/** 思考过程解析策略 */
export const ReasoningFormatSchema = z.enum(['auto', 'field', 'think_tag', 'none']);
export type ReasoningFormat = z.infer<typeof ReasoningFormatSchema>;

/** 专门封面生图接口协议 */
export const ImageGenProtocolSchema = z.enum([
  'openai_images',
  'dashscope_multimodal',
  'openai_chat_image',
  'google_gemini_image',
]);
export type ImageGenProtocol = z.infer<typeof ImageGenProtocolSchema>;

/** 作品属性 */
export const WorkTypeSchema = z.enum(['long', 'short']);
export type WorkType = z.infer<typeof WorkTypeSchema>;

export const WorkPovSchema = z.enum(['first_person', 'third_person']);
export type WorkPov = z.infer<typeof WorkPovSchema>;

export const WorkAudienceSchema = z.enum(['male', 'female', 'all']);
export type WorkAudience = z.infer<typeof WorkAudienceSchema>;

export const WorkStatusSchema = z.enum(['writing', 'completed']);
export type WorkStatus = z.infer<typeof WorkStatusSchema>;

export const ChapterStatusSchema = z.enum(['not_started', 'writing', 'done']);
export type ChapterStatus = z.infer<typeof ChapterStatusSchema>;

/** 技能作用域 */
export const SkillScopeSchema = z.enum(['public', 'personal']);
export type SkillScope = z.infer<typeof SkillScopeSchema>;

/** 公共写作技能标准分类顺序（前后端唯一真源） */
export const SKILL_CATEGORIES = [
  '正文写作',
  '润色去AI味',
  '审稿与拆文',
  '情节与大纲',
  '人设与世界观',
  '特色文风',
] as const;

/** 对话会话模式（小豹长篇为 novel_assistant；独立自由对话走 /api/chat/free，保留 free 仅兼容历史数据） */
export const ChatModeSchema = z.enum(['free', 'novel_assistant']);
export type ChatMode = z.infer<typeof ChatModeSchema>;

/** @ 分级引用 8 大类 */
export const MentionTypeSchema = z.enum([
  'tags',
  'outline',
  'inspiration',
  'chapter',
  'chapter_outline',
  'volume_outline',
  'character',
  'worldview',
]);
export type MentionType = z.infer<typeof MentionTypeSchema>;

export const MentionRefSchema = z.object({
  type: MentionTypeSchema,
  id: z.string().optional(),
  label: z.string().min(1),
});
export type MentionRef = z.infer<typeof MentionRefSchema>;

export const AttachmentKindSchema = z.enum(['document', 'image']);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

export const AttachmentRefSchema = z.object({
  id: z.string().min(1),
  fileName: z.string().min(1),
  wordCount: z.number().int().nonnegative(),
  kind: AttachmentKindSchema.optional(),
  mimeType: z.string().optional(),
  fileSize: z.number().int().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  url: z.string().optional(),
});
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;

/** 中栏编辑器顶部 5 项独立正文 AI 工具 */
export const QuickAiActionSchema = z.enum([
  'continue_text',
  'continue_plot',
  'proofread',
  'review',
  'replace',
]);
export type QuickAiAction = z.infer<typeof QuickAiActionSchema>;

/** 独立正文工具默认优先匹配的模型名称 */
export const DEFAULT_EDITOR_AI_PREFERRED_MODEL = 'Gemini4hy';

/** 中栏编辑器顶部 5 项独立正文工具的顺序与基础元数据（前后端唯一真源） */
export const EDITOR_AI_ACTION_META: ReadonlyArray<{
  action: QuickAiAction;
  label: string;
  description: string;
  needsSelection: boolean;
}> = [
  {
    action: 'continue_text',
    label: '续写正文',
    description: '紧接当前章节最新正文末尾自然续写，支持衔接预览与一键追加',
    needsSelection: false,
  },
  {
    action: 'continue_plot',
    label: '推进剧情',
    description: '结合章纲、冲突与未回收伏笔推进下一段情节，支持一键续入正文',
    needsSelection: false,
  },
  {
    action: 'proofread',
    label: '纠错润色',
    description: '对当前章节全文纠错与去 AI 味润色，直接进入正文红绿差异对比确认',
    needsSelection: false,
  },
  {
    action: 'review',
    label: '防吃书审稿',
    description: '对照总纲、人物设定与前文记忆核查逻辑漏洞、设定冲突与节奏问题',
    needsSelection: false,
  },
  {
    action: 'replace',
    label: '润色选段',
    description: '仅精修当前选中的段落，直接与原文进行红绿对比后确认替换',
    needsSelection: true,
  },
];

export interface EditorAiResolvedModelDTO {
  id: string;
  displayName: string;
  modelId: string;
  matchedPreferred: boolean;
}

export interface EditorAiActionConfigDTO {
  action: QuickAiAction;
  label: string;
  description: string;
  /** 当前生效的模型 ID；null 表示跟随正文工具默认模型 */
  modelConfigId: string | null;
  /** 模型配置来源：user（个人覆盖）| global（继承全站）| inherit（跟随上方默认模型） */
  modelSource: 'user' | 'global' | 'inherit';
  /** 当前生效的提示词 */
  prompt: string;
  /** 提示词来源：user（个人覆盖）| global（继承全站）| builtin（内置默认） */
  promptSource: 'user' | 'global' | 'builtin';
  /** 若清除当前层覆盖，将会继承的基准提示词（个人模式为全站/内置，管理模式为内置） */
  inheritedPrompt: string;
  /** 是否有当前层自定义覆盖 */
  isCustomPrompt: boolean;
}

export interface EditorAiSettingsDTO {
  /** 当前生效的显式默认模型 ID；null 表示自动优先匹配 Gemini4hy（找不到时回退默认写作模型） */
  defaultModelConfigId: string | null;
  /** 默认模型配置来源：user（个人覆盖）| global（继承全站）| auto（自动优先 Gemini4hy） */
  defaultModelSource: 'user' | 'global' | 'auto';
  /** 管理员配置的全站默认模型信息（供个人设置展示“跟随全站默认”） */
  globalDefaultModel: EditorAiResolvedModelDTO | null;
  /** 当前自动/指定后实际命中的默认模型 */
  resolvedDefaultModel: EditorAiResolvedModelDTO | null;
  temperature: number;
  temperatureEnabled: boolean;
  temperatureSource: 'user' | 'global' | 'builtin';
  actions: Record<QuickAiAction, EditorAiActionConfigDTO>;
  /** 内置默认提示词（供一键恢复默认使用） */
  builtInPrompts: Record<QuickAiAction, string>;
}

export const EditorAiActionPatchSchema = z.object({
  modelConfigId: z.string().min(1).nullable().optional(),
  /** 设为 true 时清除当前层该功能的模型覆盖（个人层恢复继承全站） */
  inheritModel: z.boolean().optional(),
  /** 传 null 或空字符串表示清除当前层覆盖，恢复继承 */
  prompt: z.string().max(12000).nullable().optional(),
});

export const UpdateEditorAiSettingsSchema = z.object({
  defaultModelConfigId: z.string().min(1).nullable().optional(),
  /** 设为 true 时清除个人默认模型覆盖，恢复继承全站默认 */
  inheritDefaultModel: z.boolean().optional(),
  temperature: z.number().min(0).max(2).optional(),
  temperatureEnabled: z.boolean().optional(),
  /** 设为 true 时清除个人温度覆盖，恢复继承全站默认 */
  inheritTemperature: z.boolean().optional(),
  actions: z
    .object({
      continue_text: EditorAiActionPatchSchema.optional(),
      continue_plot: EditorAiActionPatchSchema.optional(),
      proofread: EditorAiActionPatchSchema.optional(),
      review: EditorAiActionPatchSchema.optional(),
      replace: EditorAiActionPatchSchema.optional(),
    })
    .optional(),
});
export type UpdateEditorAiSettingsInput = z.infer<typeof UpdateEditorAiSettingsSchema>;

/** 交稿状态 */
export const SubmissionStatusSchema = z.enum([
  'local_archived',
  'pushing',
  'submitted',
  'approved',
  'rejected',
  'failed',
]);
export type SubmissionStatus = z.infer<typeof SubmissionStatusSchema>;

/** 作品常用标签池（最多选 2 个） */
export const NOVEL_TAGS: readonly string[] = [
  '古代悬疑',
  '异世幻想',
  '运动竞技',
  '现代悬疑',
  '现实故事',
  '幻想纯爱',
  '经典衍生',
  '远古大陆',
  '末世求生',
  '网游电竞',
  '都市脑洞',
  '古代纯爱',
  '次元衍生',
  '武侠江湖',
  '快穿',
  '年代重生',
  '现代纯爱',
  '权谋天下',
  '未来科技',
  '青春校园',
  '古代言情',
  '玄幻仙侠',
  '现实生活',
  '宫闱宅斗',
  '穿书',
  '娱乐明星',
  '种田经商',
  '民国旧影',
  '古言脑洞',
  '豪门总裁',
  '职场情缘',
  '现言脑洞',
  '职场婚恋',
  '现代言情',
  '甜宠',
];

export interface UserDTO {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  status: UserStatus;
  createdAt: string;
  updatedAt: string;
}

export interface ModelProviderDTO {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  hasApiKey: boolean;
  hasCustomHeaders: boolean;
  customHeaderNames: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ModelConfigDTO {
  id: string;
  providerId: string;
  providerName?: string;
  protocol?: ProviderProtocol;
  modelId: string;
  displayName: string;
  contextLimit: number;
  maxOutputTokens: number;
  supportsReasoning: boolean;
  reasoningFormat: ReasoningFormat;
  supportsTemperature: boolean;
  maxTemperature: number;
  isDefaultChat: boolean;
  isDefaultMemory: boolean;
  enabled: boolean;
  sortOrder: number;
}

/** 普通作者端可见的模型安全视图（绝不暴露供应商地址与密钥） */
export interface PublicModelDTO {
  id: string;
  displayName: string;
  modelId: string;
  contextLimit: number;
  supportsReasoning: boolean;
  supportsTemperature: boolean;
  maxTemperature: number;
  isDefaultChat: boolean;
}

export interface SkillDTO {
  id: string;
  scope: SkillScope;
  ownerId: string;
  name: string;
  category: string;
  description: string;
  systemPrompt: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkCoverStatusDTO {
  coverUrl: string | null;
  coverGenerating: boolean;
  coverError: string | null;
  coverNotice: string | null;
}

export interface WorkSummaryDTO {
  id: string;
  ownerId: string;
  title: string;
  workType: WorkType;
  pov: WorkPov;
  audience: WorkAudience;
  tags: string[];
  synopsis: string;
  status: WorkStatus;
  totalWords: number;
  chapterCount: number;
  volumeCount: number;
  hasOutline?: boolean;
  coverUrl: string | null;
  coverGenerating: boolean;
  coverError?: string | null;
  coverNotice?: string | null;
  /** 小豹是否正在服务端后台创作本书 */
  xiaobaoRunning?: boolean;
  /** 正在创作本书的小豹会话 ID */
  xiaobaoRunningSessionId?: string | null;
  /** 正在创作本书的小豹后台任务 ID */
  xiaobaoRunningRunId?: string | null;
  /** 本书尚未处理的待确认删除操作数 */
  xiaobaoPendingDeleteCount?: number;
  /** 本书最近一次后台小豹任务 ID（用于书架准确区分完成、停止与异常中断） */
  xiaobaoLastRunId?: string | null;
  /** 本书最近一次后台小豹任务状态 */
  xiaobaoLastRunStatus?: ChatRunStatus | null;
  latestSubmissionStatus: SubmissionStatus | null;
  createdAt: string;
  updatedAt: string;
}

export interface VolumeDTO {
  id: string;
  workId: string;
  sortOrder: number;
  title: string;
  outlineJson: string;
  outlineText: string;
  wordCount: number;
  chapterCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ChapterSummaryDTO {
  id: string;
  workId: string;
  volumeId: string;
  sortOrder: number;
  title: string;
  outlineText: string;
  wordCount: number;
  status: ChapterStatus;
  version: number;
  hasMemory: boolean;
  memoryLocked: boolean;
  updatedAt: string;
}

export interface ChapterDTO extends ChapterSummaryDTO {
  outlineJson: string;
  contentJson: string;
  contentText: string;
  createdAt: string;
}

export interface ChapterRevisionDTO {
  id: string;
  chapterId: string;
  version: number;
  reason: string;
  wordCount: number;
  createdAt: string;
}

export interface CharacterDTO {
  id: string;
  workId: string;
  name: string;
  aliases: string[];
  roleType: string;
  profileJson: string;
  profileText: string;
  currentStateText: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorldSettingDTO {
  id: string;
  workId: string;
  category: string;
  title: string;
  contentJson: string;
  contentText: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface InspirationDTO {
  id: string;
  workId: string;
  title: string;
  contentJson: string;
  contentText: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkDetailDTO extends WorkSummaryDTO {
  outlineJson: string;
  outlineText: string;
  volumes: VolumeDTO[];
  chapters: ChapterSummaryDTO[];
  characters: CharacterDTO[];
  worldSettings: WorldSettingDTO[];
  inspirations: InspirationDTO[];
}

export interface ChapterMemoryDTO {
  id: string;
  workId: string;
  chapterId: string;
  chapterTitle?: string;
  sourceVersion: number;
  summaryText: string;
  keyFacts: string[];
  characterChanges: Array<{ name: string; change: string }>;
  newHooks: string[];
  resolvedHooks: string[];
  isLocked: boolean;
  updatedAt: string;
}

export interface VolumeMemoryDTO {
  id: string;
  workId: string;
  volumeId: string;
  volumeTitle?: string;
  summaryText: string;
  isLocked: boolean;
  updatedAt: string;
}

export interface ForeshadowingDTO {
  id: string;
  workId: string;
  title: string;
  detail: string;
  plantedChapterId: string | null;
  plantedChapterTitle?: string | null;
  resolvedChapterId: string | null;
  resolvedChapterTitle?: string | null;
  status: 'open' | 'resolved';
  createdAt: string;
  updatedAt: string;
}

export interface MemoryQueueStatsDTO {
  pending: number;
  running: number;
  failed: number;
  paused: boolean;
}

export type ChatRunStatus = 'running' | 'completed' | 'stopped' | 'failed';
export type ChatStopStatus = 'stopping' | 'stopped' | 'completed' | 'failed' | 'idle';

export interface ChatStopResponseDTO {
  ok: boolean;
  runId: string | null;
  status: ChatStopStatus;
  accepted?: boolean;
}

export interface ChatActiveRunSummaryDTO {
  runId: string;
  workId: string;
  sessionId: string;
  mode: ChatMode;
  userMessageId: string;
  assistantMessageId: string;
  modelDisplayName: string;
  status: ChatRunStatus;
  startedAt: string;
  updatedAt: string;
}

export interface ChatSessionDTO {
  id: string;
  workId: string;
  ownerId: string;
  title: string;
  mode: ChatMode;
  modelConfigId: string | null;
  skillId: string | null;
  styleSkillId: string | null;
  temperature: number;
  temperatureEnabled: boolean;
  contextTurns: number;
  /** 本会话当前是否正有后台小豹任务在运行 */
  isRunning?: boolean;
  /** 本会话当前运行中的后台任务 ID */
  activeRunId?: string | null;
  /** 本会话尚未处理的待确认删除操作数 */
  pendingDeleteCount?: number;
  createdAt: string;
  updatedAt: string;
}

export type AgentWorkChangeScope =
  | 'work'
  | 'catalog'
  | 'chapter'
  | 'characters'
  | 'world_settings'
  | 'inspirations'
  | 'foreshadowings'
  | 'memories';

export type AgentActionKind = 'read' | 'write' | 'delete_request';

export type AgentActionStatus =
  | 'running'
  | 'applied'
  | 'undone'
  | 'pending_confirm'
  | 'confirmed'
  | 'cancelled'
  | 'failed';

export interface AgentAffectedTargetDTO {
  kind:
    | 'work_detail'
    | 'work_outline'
    | 'volume_outline'
    | 'chapter_outline'
    | 'chapter_content'
    | 'character'
    | 'world_setting'
    | 'inspiration'
    | 'foreshadowing'
    | 'chapter_memory'
    | 'volume_memory';
  id?: string;
  label: string;
}

export interface AgentDeleteTargetDTO {
  entityType:
    | 'volume'
    | 'chapter'
    | 'character'
    | 'world_setting'
    | 'inspiration'
    | 'foreshadowing';
  entityId: string;
  title: string;
  impactText: string;
  reason?: string;
}

export interface AgentActionItemDTO {
  id: string;
  toolCallId: string;
  toolName: string;
  kind: AgentActionKind;
  status: AgentActionStatus;
  summary: string;
  hadOverwrite?: boolean;
  affectedTargets?: AgentAffectedTargetDTO[];
  deleteTargets?: AgentDeleteTargetDTO[];
  createdAt: string;
  updatedAt: string;
}

export interface AgentUndoResponseDTO {
  ok: boolean;
  messageId: string;
  undoneActionCount: number;
  actionStatuses: Array<{ id: string; status: AgentActionStatus }>;
  summary: string;
  warnings: string[];
  changedScopes: AgentWorkChangeScope[];
  changedChapterIds: string[];
  changedEntityIds?: string[];
  deletedChapterIds: string[];
  deletedVolumeIds: string[];
}

export interface AgentDeleteDecisionResponseDTO {
  ok: boolean;
  action: AgentActionItemDTO;
  summary: string;
  changedScopes: AgentWorkChangeScope[];
  changedEntityIds?: string[];
  deletedChapterIds: string[];
  deletedVolumeIds: string[];
  refreshedAction?: AgentActionItemDTO;
}

export interface ChatMessageDTO {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  contentText: string;
  reasoningText: string;
  modelDisplayName: string;
  mentions: MentionRef[];
  attachments: AttachmentRef[];
  contextPreview?: string[];
  agentActions?: AgentActionItemDTO[];
  feedback: 'up' | 'down' | null;
  createdAt: string;
}

export interface SubmissionDTO {
  id: string;
  workId: string;
  workTitle?: string;
  versionLabel: string;
  wordCount: number;
  chapterCount: number;
  status: SubmissionStatus;
  note: string;
  externalRef: string | null;
  externalMessage: string | null;
  hasTxtExport: boolean;
  hasDocxExport: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SubmissionWebhookConfigDTO {
  webhookUrl: string;
  hasWebhookSecret: boolean;
  enabled: boolean;
}

export interface ImageGenSlotDTO {
  providerId: string | null;
  providerName?: string;
  protocol: ImageGenProtocol;
  baseUrl: string;
  hasApiKey: boolean;
  modelId: string;
  size: string;
}

export interface ImageGenConfigDTO {
  enabled: boolean;
  autoGenerateOnOutline: boolean;
  primary: ImageGenSlotDTO;
  fallbackEnabled: boolean;
  fallback: ImageGenSlotDTO;
}

export interface ImportChapterPreview {
  title: string;
  wordCount: number;
  previewText: string;
  contentText: string;
}

export interface ImportVolumePreview {
  title: string;
  wordCount: number;
  chapters: ImportChapterPreview[];
}

export interface ImportPreviewResult {
  fileName: string;
  detectedEncoding: string;
  suggestedTitle: string;
  totalWords: number;
  totalChapters: number;
  volumes: ImportVolumePreview[];
}

/** 网文风向标：支持的五大真实平台 */
export const TrendPlatformSchema = z.enum([
  'fanqie',
  'qidian',
  'qimao',
  'zongheng',
  'shuqi',
]);
export type TrendPlatform = z.infer<typeof TrendPlatformSchema>;

export const TrendPeriodSchema = z.enum(['today', '7', '14', '30']);
export type TrendPeriod = z.infer<typeof TrendPeriodSchema>;

export const TrendAiFocusSchema = z.enum(['comprehensive', 'hooks', 'blue_ocean']);
export type TrendAiFocus = z.infer<typeof TrendAiFocusSchema>;

export interface TrendBoardOptionDTO {
  slug: string;
  name: string;
  channel: 'male' | 'female' | 'all';
  metricLabel: string;
}

export interface TrendCategoryOptionDTO {
  key: string;
  name: string;
  count?: number;
}

export interface TrendBookItemDTO {
  bookId: string;
  rank: number;
  title: string;
  author: string;
  platform: TrendPlatform;
  boardName: string;
  category: string;
  subCategory: string;
  tags: string[];
  metricLabel: string;
  metricText: string;
  metricValue: number;
  wordCount: number;
  wordDisplay: string;
  statusText: string;
  intro: string;
  cover: string;
  url: string;
  latestChapter?: string;
  updatedAt?: string;
  isNew: boolean;
  isHotQualified: boolean;
  rankChange: number | null;
  streakDays?: number;
  firstSeenAt?: string;
}

export interface TrendMacroCategoryDTO {
  name: string;
  bookCount: number;
  heatValue: number;
  heatDisplay: string;
  leadSubCategory: string;
}

export interface TrendHotTagDTO {
  tag: string;
  count: number;
}

export interface TrendMoverItemDTO {
  bookId: string;
  title: string;
  author: string;
  category: string;
  rank: number;
  rankChange: number | null;
  metricText: string;
  isNew: boolean;
  url: string;
}

export interface TrendPlatformSummaryDTO {
  platform: TrendPlatform;
  name: string;
  tagline: string;
  boards: TrendBoardOptionDTO[];
  defaultBoardSlug: string;
  cachedBookCount: number;
  hotQualifiedCount: number;
  newBookCount: number;
  risingCount: number;
  lastSyncedAt: string | null;
  syncStatus: 'ready' | 'syncing' | 'stale' | 'idle' | 'error';
  lastError?: string | null;
}

export interface TrendBoardResponseDTO {
  platform: TrendPlatform;
  platformName: string;
  boardSlug: string;
  boardName: string;
  channel: 'male' | 'female' | 'all';
  categoryKey: string;
  period: TrendPeriod;
  snapshotDate: string;
  earliestSnapshotDate?: string;
  compareDate: string | null;
  historyDays: number;
  fetchedAt: string;
  sourceLabel: string;
  fromCache: boolean;
  staleFallback: boolean;
  notice?: string;
  periodNote?: string;
  totalBooks: number;
  hotQualifiedCount: number;
  newBookCount: number;
  risingCount: number;
  marketSummary: string;
  boards: TrendBoardOptionDTO[];
  categories: TrendCategoryOptionDTO[];
  macroCategories: TrendMacroCategoryDTO[];
  hotTags: TrendHotTagDTO[];
  books: TrendBookItemDTO[];
  topRisers: TrendMoverItemDTO[];
  newEntries: TrendMoverItemDTO[];
  topFallers: TrendMoverItemDTO[];
}

export interface TrendAiIdeaDTO {
  title: string;
  workType: WorkType;
  audience: WorkAudience;
  tags: string[];
  readerPromise: string;
  protagonist: string;
  differentiation: string;
  synopsis: string;
}

export interface TrendAiAnalysisDTO {
  platformName: string;
  boardName: string;
  sampleCount: number;
  focus: TrendAiFocus;
  modelDisplayName: string;
  generatedAt: string;
  marketSummary: string;
  titleAndHookPatterns: string[];
  characterAndPleasureModel: string[];
  ideas: TrendAiIdeaDTO[];
}

/** 应用版本与自愿更新元数据（前后端唯一真源） */
export interface AppVersionInfoDTO {
  /** 标准三段版本号，如 "1.0.0" */
  version: string;
  /** 面向用户展示的版本号，如 "V1.0.0" */
  displayVersion: string;
  /** 本次构建唯一标识；同一版本号热修重新构建时亦会变化 */
  buildId: string;
  /** 构建时间戳（ISO-8601） */
  builtAt: string;
  /** 最低兼容客户端版本，低于此版本才提示必须更新 */
  minCompatibleVersion: string;
  /** 面向作者的一句话更新说明（可选） */
  releaseNotes: string;
}

// ===== 作品按章/多章/整本直接导出（Word .docx / 纯文本 .txt / 多章独立打包 .zip） =====

export const WorkExportScopeSchema = z.enum(['single', 'selected', 'all']);
export type WorkExportScope = z.infer<typeof WorkExportScopeSchema>;

export const WorkExportFormatSchema = z.enum(['docx', 'txt']);
export type WorkExportFormat = z.infer<typeof WorkExportFormatSchema>;

export const WorkExportBundleModeSchema = z.enum(['merged', 'per_chapter_zip']);
export type WorkExportBundleMode = z.infer<typeof WorkExportBundleModeSchema>;

export const WorkExportRequestSchema = z.object({
  scope: WorkExportScopeSchema,
  format: WorkExportFormatSchema,
  /** 合并自选上限 5000 章（覆盖百万字长篇目录）；分章 ZIP 的 500 章上限在服务端按去重后有效章节数单独校验 */
  chapterIds: z.array(z.string().min(1)).max(5000).optional(),
  bundleMode: WorkExportBundleModeSchema.default('merged'),
  includeMetadata: z.boolean().optional(),
});
export type WorkExportRequestDTO = z.infer<typeof WorkExportRequestSchema>;

// ===== 独立自由对话 & 联网搜索（免费免密钥必应公开检索 + 可选官方搜索 API） =====

export const WebSearchProviderSchema = z.enum(['bing_rss', 'tavily', 'bocha', 'serper']);
export type WebSearchProvider = z.infer<typeof WebSearchProviderSchema>;

export interface WebSearchSourceDTO {
  title: string;
  url: string;
  siteName: string;
  snippet: string;
  publishedAt: string | null;
}

export interface WebSearchConfigDTO {
  enabled: boolean;
  provider: WebSearchProvider;
  baseUrl: string;
  hasApiKey: boolean;
  maskedApiKey: string;
  updatedAt: string | null;
}

export interface WebSearchStatusDTO {
  enabled: boolean;
  provider: WebSearchProvider;
  providerLabel: string;
  requiresApiKey: boolean;
  configured: boolean;
}

export interface WebSearchTestResultDTO {
  ok: boolean;
  provider: WebSearchProvider;
  providerLabel: string;
  query: string;
  resultCount: number;
  elapsedMs: number;
  samples: Array<{ title: string; url: string; siteName: string }>;
  error?: string;
}

export interface FreeChatSessionDTO {
  id: string;
  ownerId: string;
  title: string;
  modelConfigId: string | null;
  webSearchEnabled: boolean;
  contextTurns: number;
  temperature: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface FreeChatMessageDTO {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  contentText: string;
  reasoningText: string;
  modelDisplayName: string;
  mentions: MentionRef[];
  attachments: AttachmentRef[];
  sources: WebSearchSourceDTO[];
  feedback: 'up' | 'down' | null;
  createdAt: string;
}
