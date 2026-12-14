import type { ChatMode, ChatRunStatus } from '@luobi/shared';
import { integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  username: text('username').notNull().unique(),
  displayName: text('display_name').notNull(),
  passwordHash: text('password_hash').notNull(),
  role: text('role').notNull().default('author'), // 'admin' | 'author'
  status: text('status').notNull().default('active'), // 'active' | 'disabled'
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: text('expires_at').notNull(),
  createdAt: text('created_at').notNull(),
});

export const modelProviders = sqliteTable('model_providers', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  protocol: text('protocol').notNull().default('openai_compatible'),
  baseUrl: text('base_url').notNull(),
  apiKeyEncrypted: text('api_key_encrypted').notNull(),
  customHeadersEncrypted: text('custom_headers_encrypted').notNull().default(''),
  customHeaderNamesJson: text('custom_header_names_json').notNull().default('[]'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const modelConfigs = sqliteTable('model_configs', {
  id: text('id').primaryKey(),
  providerId: text('provider_id')
    .notNull()
    .references(() => modelProviders.id, { onDelete: 'cascade' }),
  modelId: text('model_id').notNull(),
  displayName: text('display_name').notNull(),
  contextLimit: integer('context_limit').notNull().default(128000),
  maxOutputTokens: integer('max_output_tokens').notNull().default(8192),
  supportsReasoning: integer('supports_reasoning', { mode: 'boolean' }).notNull().default(false),
  reasoningFormat: text('reasoning_format').notNull().default('auto'), // auto | field | think_tag | none
  supportsTemperature: integer('supports_temperature', { mode: 'boolean' }).notNull().default(true),
  maxTemperature: real('max_temperature').notNull().default(2.0),
  isDefaultChat: integer('is_default_chat', { mode: 'boolean' }).notNull().default(false),
  isDefaultMemory: integer('is_default_memory', { mode: 'boolean' }).notNull().default(false),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const systemSettings = sqliteTable('system_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const userPreferences = sqliteTable(
  'user_preferences',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    value: text('value').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.key] })],
);

export const skills = sqliteTable('skills', {
  id: text('id').primaryKey(),
  scope: text('scope').notNull().default('personal'), // 'public' | 'personal'
  ownerId: text('owner_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  category: text('category').notNull().default('文风写作'),
  description: text('description').notNull().default(''),
  systemPrompt: text('system_prompt').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const works = sqliteTable('works', {
  id: text('id').primaryKey(),
  ownerId: text('owner_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  workType: text('work_type').notNull().default('long'), // 'long' | 'short'
  pov: text('pov').notNull().default('third_person'),
  audience: text('audience').notNull().default('female'),
  tagsJson: text('tags_json').notNull().default('[]'),
  synopsis: text('synopsis').notNull().default(''),
  outlineJson: text('outline_json').notNull().default('{"type":"doc","content":[{"type":"paragraph"}]}'),
  outlineText: text('outline_text').notNull().default(''),
  status: text('status').notNull().default('writing'), // 'writing' | 'completed'
  totalWords: integer('total_words').notNull().default(0),
  memoryPaused: integer('memory_paused', { mode: 'boolean' }).notNull().default(false),
  coverImageFile: text('cover_image_file').notNull().default(''),
  coverUpdatedAt: text('cover_updated_at').notNull().default(''),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const volumes = sqliteTable('volumes', {
  id: text('id').primaryKey(),
  workId: text('work_id')
    .notNull()
    .references(() => works.id, { onDelete: 'cascade' }),
  sortOrder: integer('sort_order').notNull().default(0),
  title: text('title').notNull(),
  outlineJson: text('outline_json').notNull().default('{"type":"doc","content":[{"type":"paragraph"}]}'),
  outlineText: text('outline_text').notNull().default(''),
  wordCount: integer('word_count').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const chapters = sqliteTable('chapters', {
  id: text('id').primaryKey(),
  workId: text('work_id')
    .notNull()
    .references(() => works.id, { onDelete: 'cascade' }),
  volumeId: text('volume_id')
    .notNull()
    .references(() => volumes.id, { onDelete: 'cascade' }),
  sortOrder: integer('sort_order').notNull().default(0),
  title: text('title').notNull(),
  outlineJson: text('outline_json').notNull().default('{"type":"doc","content":[{"type":"paragraph"}]}'),
  outlineText: text('outline_text').notNull().default(''),
  contentJson: text('content_json').notNull().default('{"type":"doc","content":[{"type":"paragraph"}]}'),
  contentText: text('content_text').notNull().default(''),
  wordCount: integer('word_count').notNull().default(0),
  status: text('status').notNull().default('not_started'), // not_started | writing | done
  version: integer('version').notNull().default(1),
  contentVersion: integer('content_version').notNull().default(1),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const chapterRevisions = sqliteTable('chapter_revisions', {
  id: text('id').primaryKey(),
  chapterId: text('chapter_id')
    .notNull()
    .references(() => chapters.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  reason: text('reason').notNull().default('手动快照'),
  contentJson: text('content_json').notNull(),
  contentText: text('content_text').notNull(),
  wordCount: integer('word_count').notNull().default(0),
  createdAt: text('created_at').notNull(),
});

export const characters = sqliteTable('characters', {
  id: text('id').primaryKey(),
  workId: text('work_id')
    .notNull()
    .references(() => works.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  aliasesJson: text('aliases_json').notNull().default('[]'),
  roleType: text('role_type').notNull().default('主要角色'),
  profileJson: text('profile_json').notNull().default('{"type":"doc","content":[{"type":"paragraph"}]}'),
  profileText: text('profile_text').notNull().default(''),
  currentStateText: text('current_state_text').notNull().default(''),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const worldSettings = sqliteTable('world_settings', {
  id: text('id').primaryKey(),
  workId: text('work_id')
    .notNull()
    .references(() => works.id, { onDelete: 'cascade' }),
  category: text('category').notNull().default('世界规则'),
  title: text('title').notNull(),
  contentJson: text('content_json').notNull().default('{"type":"doc","content":[{"type":"paragraph"}]}'),
  contentText: text('content_text').notNull().default(''),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const inspirations = sqliteTable('inspirations', {
  id: text('id').primaryKey(),
  workId: text('work_id')
    .notNull()
    .references(() => works.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  contentJson: text('content_json').notNull().default('{"type":"doc","content":[{"type":"paragraph"}]}'),
  contentText: text('content_text').notNull().default(''),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const chapterMemories = sqliteTable('chapter_memories', {
  id: text('id').primaryKey(),
  workId: text('work_id')
    .notNull()
    .references(() => works.id, { onDelete: 'cascade' }),
  chapterId: text('chapter_id')
    .notNull()
    .unique()
    .references(() => chapters.id, { onDelete: 'cascade' }),
  sourceVersion: integer('source_version').notNull().default(1),
  summaryText: text('summary_text').notNull().default(''),
  keyFactsJson: text('key_facts_json').notNull().default('[]'),
  characterChangesJson: text('character_changes_json').notNull().default('[]'),
  newHooksJson: text('new_hooks_json').notNull().default('[]'),
  resolvedHooksJson: text('resolved_hooks_json').notNull().default('[]'),
  isLocked: integer('is_locked', { mode: 'boolean' }).notNull().default(false),
  updatedAt: text('updated_at').notNull(),
});

export const volumeMemories = sqliteTable('volume_memories', {
  id: text('id').primaryKey(),
  workId: text('work_id')
    .notNull()
    .references(() => works.id, { onDelete: 'cascade' }),
  volumeId: text('volume_id')
    .notNull()
    .unique()
    .references(() => volumes.id, { onDelete: 'cascade' }),
  summaryText: text('summary_text').notNull().default(''),
  isLocked: integer('is_locked', { mode: 'boolean' }).notNull().default(false),
  updatedAt: text('updated_at').notNull(),
});

export const foreshadowings = sqliteTable('foreshadowings', {
  id: text('id').primaryKey(),
  workId: text('work_id')
    .notNull()
    .references(() => works.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  detail: text('detail').notNull().default(''),
  plantedChapterId: text('planted_chapter_id').references(() => chapters.id, {
    onDelete: 'set null',
  }),
  resolvedChapterId: text('resolved_chapter_id').references(() => chapters.id, {
    onDelete: 'set null',
  }),
  status: text('status').notNull().default('open'), // 'open' | 'resolved'
  sourceType: text('source_type').notNull().default('manual'), // 'manual' | 'auto'
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const memoryJobs = sqliteTable('memory_jobs', {
  id: text('id').primaryKey(),
  workId: text('work_id')
    .notNull()
    .references(() => works.id, { onDelete: 'cascade' }),
  chapterId: text('chapter_id')
    .notNull()
    .references(() => chapters.id, { onDelete: 'cascade' }),
  targetVersion: integer('target_version').notNull(),
  priority: integer('priority').notNull().default(0), // 越大越先处理（近期章节优先）
  status: text('status').notNull().default('pending'), // pending | running | done | failed
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  ownerInstanceId: text('owner_instance_id').notNull().default(''),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const freeChatSessions = sqliteTable('free_chat_sessions', {
  id: text('id').primaryKey(),
  ownerId: text('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  modelConfigId: text('model_config_id').references(() => modelConfigs.id, { onDelete: 'set null' }),
  webSearchEnabled: integer('web_search_enabled', { mode: 'boolean' }).notNull().default(false),
  contextTurns: integer('context_turns').notNull().default(12),
  temperature: real('temperature'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const freeChatMessages = sqliteTable('free_chat_messages', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull().references(() => freeChatSessions.id, { onDelete: 'cascade' }),
  role: text('role', { enum: ['user', 'assistant'] }).notNull(),
  contentText: text('content_text').notNull(),
  reasoningText: text('reasoning_text').notNull().default(''),
  modelDisplayName: text('model_display_name').notNull().default(''),
  mentionsJson: text('mentions_json').notNull().default('[]'),
  contextWorkId: text('context_work_id'),
  attachmentsJson: text('attachments_json').notNull().default('[]'),
  sourcesJson: text('sources_json').notNull().default('[]'),
  feedback: text('feedback', { enum: ['up', 'down'] }),
  createdAt: text('created_at').notNull(),
});

export const freeChatAttachments = sqliteTable('free_chat_attachments', {
  id: text('id').primaryKey(),
  ownerId: text('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  sessionId: text('session_id').notNull().references(() => freeChatSessions.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: ['document', 'image'] }).notNull().default('document'),
  fileName: text('file_name').notNull(),
  mimeType: text('mime_type').notNull().default(''),
  byteSize: integer('byte_size').notNull().default(0),
  width: integer('width').notNull().default(0),
  height: integer('height').notNull().default(0),
  filePath: text('file_path').notNull().default(''),
  contentText: text('content_text').notNull().default(''),
  createdAt: text('created_at').notNull(),
});

export const chatSessions = sqliteTable('chat_sessions', {
  id: text('id').primaryKey(),
  workId: text('work_id')
    .notNull()
    .references(() => works.id, { onDelete: 'cascade' }),
  ownerId: text('owner_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  title: text('title').notNull().default('新对话'),
  mode: text('mode').notNull().default('novel_assistant'), // free | novel_assistant
  modelConfigId: text('model_config_id').references(() => modelConfigs.id, {
    onDelete: 'set null',
  }),
  skillId: text('skill_id').references(() => skills.id, { onDelete: 'set null' }),
  styleSkillId: text('style_skill_id').references(() => skills.id, { onDelete: 'set null' }),
  temperature: real('temperature').notNull().default(0.7),
  temperatureEnabled: integer('temperature_enabled', { mode: 'boolean' }).notNull().default(true),
  contextTurns: integer('context_turns').notNull().default(50),
  underlengthChapterId: text('underlength_chapter_id'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const chatRuns = sqliteTable('chat_runs', {
  id: text('id').primaryKey(),
  workId: text('work_id').notNull().references(() => works.id, { onDelete: 'cascade' }),
  sessionId: text('session_id').notNull().references(() => chatSessions.id, { onDelete: 'cascade' }),
  ownerId: text('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  clientRequestId: text('client_request_id'),
  userMessageId: text('user_message_id').notNull().default(''),
  assistantMessageId: text('assistant_message_id').notNull().default(''),
  mode: text('mode').$type<ChatMode>().notNull().default('novel_assistant'),
  modelDisplayName: text('model_display_name').notNull().default(''),
  status: text('status').$type<ChatRunStatus>().notNull().default('running'),
  cancelRequestedAt: text('cancel_requested_at'),
  ownerInstanceId: text('owner_instance_id').notNull().default(''),
  leaseToken: text('lease_token').notNull().default(''),
  contextPreviewJson: text('context_preview_json').notNull().default('[]'),
  accReasoning: text('acc_reasoning').notNull().default(''),
  accText: text('acc_text').notNull().default(''),
  runningToolJson: text('running_tool_json'),
  retryNotice: text('retry_notice'),
  toolFallbackMessage: text('tool_fallback_message'),
  changedScopesJson: text('changed_scopes_json').notNull().default('[]'),
  changedChapterIdsJson: text('changed_chapter_ids_json').notNull().default('[]'),
  changedEntityIdsJson: text('changed_entity_ids_json').notNull().default('[]'),
  workChangesJson: text('work_changes_json').notNull().default('[]'),
  seq: integer('seq').notNull().default(0),
  errorMessage: text('error_message'),
  saved: integer('saved', { mode: 'boolean' }).notNull().default(false),
  startedAt: text('started_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  finishedAt: text('finished_at'),
});

export const chatMessages = sqliteTable('chat_messages', {
  id: text('id').primaryKey(),
  sessionId: text('session_id')
    .notNull()
    .references(() => chatSessions.id, { onDelete: 'cascade' }),
  role: text('role').notNull(), // 'user' | 'assistant'
  contentText: text('content_text').notNull().default(''),
  reasoningText: text('reasoning_text').notNull().default(''),
  modelDisplayName: text('model_display_name').notNull().default(''),
  mentionsJson: text('mentions_json').notNull().default('[]'),
  attachmentsJson: text('attachments_json').notNull().default('[]'),
  contextPreviewJson: text('context_preview_json').notNull().default('[]'),
  chapterVersionsJson: text('chapter_versions_json').notNull().default('{}'),
  clientRequestId: text('client_request_id'),
  feedback: text('feedback'), // 'up' | 'down' | null
  createdAt: text('created_at').notNull(),
});

export const chatAttachments = sqliteTable('chat_attachments', {
  id: text('id').primaryKey(),
  workId: text('work_id')
    .notNull()
    .references(() => works.id, { onDelete: 'cascade' }),
  ownerId: text('owner_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull().default('document'),
  fileName: text('file_name').notNull(),
  mimeType: text('mime_type').notNull().default(''),
  filePath: text('file_path').notNull().default(''),
  fileSize: integer('file_size').notNull().default(0),
  width: integer('width').notNull().default(0),
  height: integer('height').notNull().default(0),
  contentText: text('content_text').notNull(),
  wordCount: integer('word_count').notNull().default(0),
  createdAt: text('created_at').notNull(),
});

export const agentActionLogs = sqliteTable('agent_action_logs', {
  id: text('id').primaryKey(),
  workId: text('work_id')
    .notNull()
    .references(() => works.id, { onDelete: 'cascade' }),
  sessionId: text('session_id')
    .notNull()
    .references(() => chatSessions.id, { onDelete: 'cascade' }),
  messageId: text('message_id').notNull(),
  seq: integer('seq').notNull().default(0),
  toolCallId: text('tool_call_id').notNull(),
  toolName: text('tool_name').notNull(),
  kind: text('kind').notNull(), // 'read' | 'write' | 'delete_request'
  status: text('status').notNull(), // 'applied' | 'undone' | 'pending_confirm' | 'confirmed' | 'cancelled' | 'failed'
  summary: text('summary').notNull().default(''),
  hadOverwrite: integer('had_overwrite', { mode: 'boolean' }).notNull().default(false),
  affectedTargetsJson: text('affected_targets_json').notNull().default('[]'),
  undoPayloadJson: text('undo_payload_json').notNull().default('[]'),
  confirmPayloadJson: text('confirm_payload_json').notNull().default('[]'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const submissions = sqliteTable('submissions', {
  id: text('id').primaryKey(),
  workId: text('work_id')
    .notNull()
    .references(() => works.id, { onDelete: 'cascade' }),
  ownerId: text('owner_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  versionLabel: text('version_label').notNull(),
  wordCount: integer('word_count').notNull().default(0),
  chapterCount: integer('chapter_count').notNull().default(0),
  status: text('status').notNull().default('local_archived'),
  note: text('note').notNull().default(''),
  txtFilePath: text('txt_file_path'),
  docxFilePath: text('docx_file_path'),
  externalRef: text('external_ref'),
  externalMessage: text('external_message'),
  ownerInstanceId: text('owner_instance_id').notNull().default(''),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});
