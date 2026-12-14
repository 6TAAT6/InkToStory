import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { count } from 'drizzle-orm';
import type { AppConfig } from '../config.js';
import type { AppDb } from './index.js';
import { skills, users } from './schema.js';
import { DEFAULT_PUBLIC_SKILLS } from './default-skills.js';
import { encryptSecret, generateId, hashPassword } from '../lib/crypto.js';
import { LEASE_TTL_MS } from '../lib/runtime-lease.js';

const DDL_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'author',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS model_providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL DEFAULT 'openai_compatible',
  base_url TEXT NOT NULL,
  api_key_encrypted TEXT NOT NULL,
  custom_headers_encrypted TEXT NOT NULL DEFAULT '',
  custom_header_names_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_configs (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
  model_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  context_limit INTEGER NOT NULL DEFAULT 128000,
  max_output_tokens INTEGER NOT NULL DEFAULT 8192,
  supports_reasoning INTEGER NOT NULL DEFAULT 0,
  reasoning_format TEXT NOT NULL DEFAULT 'auto',
  supports_temperature INTEGER NOT NULL DEFAULT 1,
  max_temperature REAL NOT NULL DEFAULT 2.0,
  is_default_chat INTEGER NOT NULL DEFAULT 0,
  is_default_memory INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_model_configs_provider ON model_configs(provider_id);

CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_preferences (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, key)
);
CREATE INDEX IF NOT EXISTS idx_user_preferences_user ON user_preferences(user_id);

CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL DEFAULT 'personal',
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '文风写作',
  description TEXT NOT NULL DEFAULT '',
  system_prompt TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skills_owner ON skills(owner_id);

CREATE TABLE IF NOT EXISTS works (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  work_type TEXT NOT NULL DEFAULT 'long',
  pov TEXT NOT NULL DEFAULT 'third_person',
  audience TEXT NOT NULL DEFAULT 'female',
  tags_json TEXT NOT NULL DEFAULT '[]',
  synopsis TEXT NOT NULL DEFAULT '',
  outline_json TEXT NOT NULL DEFAULT '{"type":"doc","content":[{"type":"paragraph"}]}',
  outline_text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'writing',
  total_words INTEGER NOT NULL DEFAULT 0,
  memory_paused INTEGER NOT NULL DEFAULT 0,
  cover_image_file TEXT NOT NULL DEFAULT '',
  cover_updated_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_works_owner ON works(owner_id);
CREATE INDEX IF NOT EXISTS idx_works_owner_updated ON works(owner_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS volumes (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  outline_json TEXT NOT NULL DEFAULT '{"type":"doc","content":[{"type":"paragraph"}]}',
  outline_text TEXT NOT NULL DEFAULT '',
  word_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (id, work_id)
);
CREATE INDEX IF NOT EXISTS idx_volumes_work ON volumes(work_id, sort_order);

CREATE TABLE IF NOT EXISTS chapters (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  volume_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  outline_json TEXT NOT NULL DEFAULT '{"type":"doc","content":[{"type":"paragraph"}]}',
  outline_text TEXT NOT NULL DEFAULT '',
  content_json TEXT NOT NULL DEFAULT '{"type":"doc","content":[{"type":"paragraph"}]}',
  content_text TEXT NOT NULL DEFAULT '',
  word_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'not_started',
  version INTEGER NOT NULL DEFAULT 1,
  content_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (id, work_id),
  FOREIGN KEY (volume_id, work_id) REFERENCES volumes(id, work_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_chapters_work_vol ON chapters(work_id, volume_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_chapters_work_sort ON chapters(work_id, sort_order, created_at);

CREATE TABLE IF NOT EXISTS chapter_revisions (
  id TEXT PRIMARY KEY,
  chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT '手动快照',
  content_json TEXT NOT NULL,
  content_text TEXT NOT NULL,
  word_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_revisions_chapter ON chapter_revisions(chapter_id, created_at);

CREATE TABLE IF NOT EXISTS characters (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  role_type TEXT NOT NULL DEFAULT '主要角色',
  profile_json TEXT NOT NULL DEFAULT '{"type":"doc","content":[{"type":"paragraph"}]}',
  profile_text TEXT NOT NULL DEFAULT '',
  current_state_text TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_characters_work ON characters(work_id, sort_order);

CREATE TABLE IF NOT EXISTS world_settings (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  category TEXT NOT NULL DEFAULT '世界规则',
  title TEXT NOT NULL,
  content_json TEXT NOT NULL DEFAULT '{"type":"doc","content":[{"type":"paragraph"}]}',
  content_text TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_world_settings_work ON world_settings(work_id, sort_order);

CREATE TABLE IF NOT EXISTS inspirations (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  content_json TEXT NOT NULL DEFAULT '{"type":"doc","content":[{"type":"paragraph"}]}',
  content_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inspirations_work ON inspirations(work_id);

CREATE TABLE IF NOT EXISTS chapter_memories (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id TEXT NOT NULL UNIQUE REFERENCES chapters(id) ON DELETE CASCADE,
  source_version INTEGER NOT NULL DEFAULT 1,
  summary_text TEXT NOT NULL DEFAULT '',
  key_facts_json TEXT NOT NULL DEFAULT '[]',
  character_changes_json TEXT NOT NULL DEFAULT '[]',
  new_hooks_json TEXT NOT NULL DEFAULT '[]',
  resolved_hooks_json TEXT NOT NULL DEFAULT '[]',
  is_locked INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chapter_memories_work ON chapter_memories(work_id);

CREATE TABLE IF NOT EXISTS volume_memories (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  volume_id TEXT NOT NULL UNIQUE REFERENCES volumes(id) ON DELETE CASCADE,
  summary_text TEXT NOT NULL DEFAULT '',
  is_locked INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_volume_memories_work ON volume_memories(work_id);

CREATE TABLE IF NOT EXISTS foreshadowings (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  planted_chapter_id TEXT REFERENCES chapters(id) ON DELETE SET NULL,
  resolved_chapter_id TEXT REFERENCES chapters(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'open',
  source_type TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_foreshadowings_work ON foreshadowings(work_id, status);

CREATE TRIGGER IF NOT EXISTS trg_foreshadowings_same_work_insert
BEFORE INSERT ON foreshadowings
BEGIN
  SELECT CASE
    WHEN NEW.planted_chapter_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM chapters WHERE id = NEW.planted_chapter_id AND work_id = NEW.work_id)
    THEN RAISE(ABORT, 'CROSS_WORK_CHAPTER_REF')
    WHEN NEW.resolved_chapter_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM chapters WHERE id = NEW.resolved_chapter_id AND work_id = NEW.work_id)
    THEN RAISE(ABORT, 'CROSS_WORK_CHAPTER_REF')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_foreshadowings_same_work_update
BEFORE UPDATE ON foreshadowings
BEGIN
  SELECT CASE
    WHEN NEW.planted_chapter_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM chapters WHERE id = NEW.planted_chapter_id AND work_id = NEW.work_id)
    THEN RAISE(ABORT, 'CROSS_WORK_CHAPTER_REF')
    WHEN NEW.resolved_chapter_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM chapters WHERE id = NEW.resolved_chapter_id AND work_id = NEW.work_id)
    THEN RAISE(ABORT, 'CROSS_WORK_CHAPTER_REF')
  END;
END;

CREATE TABLE IF NOT EXISTS memory_jobs (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  chapter_id TEXT NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  target_version INTEGER NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  owner_instance_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_jobs_status ON memory_jobs(status, priority DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_memory_jobs_work_status ON memory_jobs(work_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_jobs_work_ch_ver ON memory_jobs(work_id, chapter_id, status, target_version);

CREATE TABLE IF NOT EXISTS free_chat_sessions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  model_config_id TEXT REFERENCES model_configs(id) ON DELETE SET NULL,
  web_search_enabled INTEGER NOT NULL DEFAULT 0,
  context_turns INTEGER NOT NULL DEFAULT 12,
  temperature REAL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_free_chat_sessions_owner_updated ON free_chat_sessions(owner_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS free_chat_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES free_chat_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content_text TEXT NOT NULL,
  reasoning_text TEXT NOT NULL DEFAULT '',
  model_display_name TEXT NOT NULL DEFAULT '',
  mentions_json TEXT NOT NULL DEFAULT '[]',
  context_work_id TEXT,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  sources_json TEXT NOT NULL DEFAULT '[]',
  feedback TEXT CHECK (feedback IN ('up', 'down')),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_free_chat_messages_session_created ON free_chat_messages(session_id, created_at ASC);

CREATE TABLE IF NOT EXISTS free_chat_attachments (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES free_chat_sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'document' CHECK (kind IN ('document', 'image')),
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT '',
  byte_size INTEGER NOT NULL DEFAULT 0,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  file_path TEXT NOT NULL DEFAULT '',
  content_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_free_chat_attachments_session ON free_chat_attachments(session_id);

CREATE TABLE IF NOT EXISTS chat_sessions (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '新对话',
  mode TEXT NOT NULL DEFAULT 'novel_assistant',
  model_config_id TEXT REFERENCES model_configs(id) ON DELETE SET NULL,
  skill_id TEXT REFERENCES skills(id) ON DELETE SET NULL,
  style_skill_id TEXT REFERENCES skills(id) ON DELETE SET NULL,
  temperature REAL NOT NULL DEFAULT 0.7,
  temperature_enabled INTEGER NOT NULL DEFAULT 1,
  context_turns INTEGER NOT NULL DEFAULT 50,
  underlength_chapter_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_work ON chat_sessions(work_id, owner_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS chat_runs (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_request_id TEXT,
  user_message_id TEXT NOT NULL DEFAULT '',
  assistant_message_id TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'novel_assistant',
  model_display_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'running',
  cancel_requested_at TEXT,
  owner_instance_id TEXT NOT NULL DEFAULT '',
  lease_token TEXT NOT NULL DEFAULT '',
  context_preview_json TEXT NOT NULL DEFAULT '[]',
  acc_reasoning TEXT NOT NULL DEFAULT '',
  acc_text TEXT NOT NULL DEFAULT '',
  running_tool_json TEXT,
  retry_notice TEXT,
  tool_fallback_message TEXT,
  changed_scopes_json TEXT NOT NULL DEFAULT '[]',
  changed_chapter_ids_json TEXT NOT NULL DEFAULT '[]',
  changed_entity_ids_json TEXT NOT NULL DEFAULT '[]',
  work_changes_json TEXT NOT NULL DEFAULT '[]',
  seq INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  saved INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_runs_work_running ON chat_runs(work_id) WHERE status = 'running';
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_runs_session_client_req ON chat_runs(session_id, client_request_id) WHERE client_request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_runs_owner_status ON chat_runs(owner_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_runs_finished ON chat_runs(finished_at);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content_text TEXT NOT NULL DEFAULT '',
  reasoning_text TEXT NOT NULL DEFAULT '',
  model_display_name TEXT NOT NULL DEFAULT '',
  mentions_json TEXT NOT NULL DEFAULT '[]',
  attachments_json TEXT NOT NULL DEFAULT '[]',
  context_preview_json TEXT NOT NULL DEFAULT '[]',
  chapter_versions_json TEXT NOT NULL DEFAULT '{}',
  client_request_id TEXT,
  feedback TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, created_at ASC);

CREATE TABLE IF NOT EXISTS chat_attachments (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'document',
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT '',
  file_path TEXT NOT NULL DEFAULT '',
  file_size INTEGER NOT NULL DEFAULT 0,
  width INTEGER NOT NULL DEFAULT 0,
  height INTEGER NOT NULL DEFAULT 0,
  content_text TEXT NOT NULL,
  word_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_attachments_work_owner ON chat_attachments(work_id, owner_id);

CREATE TABLE IF NOT EXISTS agent_action_logs (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  tool_call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  had_overwrite INTEGER NOT NULL DEFAULT 0,
  affected_targets_json TEXT NOT NULL DEFAULT '[]',
  undo_payload_json TEXT NOT NULL DEFAULT '[]',
  confirm_payload_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_action_logs_session_msg ON agent_action_logs(session_id, message_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_agent_action_logs_work ON agent_action_logs(work_id, created_at DESC);

CREATE TABLE IF NOT EXISTS submissions (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version_label TEXT NOT NULL,
  word_count INTEGER NOT NULL DEFAULT 0,
  chapter_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'local_archived',
  note TEXT NOT NULL DEFAULT '',
  txt_file_path TEXT,
  docx_file_path TEXT,
  external_ref TEXT,
  external_message TEXT,
  owner_instance_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (work_id, version_label)
);

CREATE TABLE IF NOT EXISTS runtime_instances (
  id TEXT PRIMARY KEY,
  pid INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS active_chat_streams (
  session_id TEXT PRIMARY KEY,
  owner_instance_id TEXT NOT NULL,
  user_id TEXT NOT NULL DEFAULT '',
  lease_token TEXT NOT NULL DEFAULT '',
  work_id TEXT NOT NULL DEFAULT '',
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_submissions_work ON submissions(work_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_submissions_owner_created ON submissions(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_submissions_status ON submissions(status);
CREATE INDEX IF NOT EXISTS idx_chat_runs_work_started ON chat_runs(work_id, started_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS chapters_fts USING fts5(
  chapter_id UNINDEXED,
  work_id UNINDEXED,
  title,
  content_text,
  tokenize='unicode61'
);

CREATE TABLE IF NOT EXISTS chapters_fts_map (
  chapter_id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL,
  fts_rowid INTEGER NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS idx_chapters_fts_map_work ON chapters_fts_map(work_id);

CREATE TABLE IF NOT EXISTS trend_snapshots (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  board_slug TEXT NOT NULL,
  category_key TEXT NOT NULL DEFAULT 'all',
  snapshot_date TEXT NOT NULL,
  source_label TEXT NOT NULL DEFAULT '',
  books_json TEXT NOT NULL DEFAULT '[]',
  book_count INTEGER NOT NULL DEFAULT 0,
  fetched_at TEXT NOT NULL,
  UNIQUE (platform, board_slug, category_key, snapshot_date)
);
CREATE INDEX IF NOT EXISTS idx_trend_snapshots_lookup
  ON trend_snapshots(platform, board_slug, category_key, snapshot_date DESC);

CREATE TABLE IF NOT EXISTS trend_book_meta (
  platform TEXT NOT NULL,
  book_id TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  intro TEXT NOT NULL DEFAULT '',
  word_count INTEGER NOT NULL DEFAULT 0,
  word_display TEXT NOT NULL DEFAULT '',
  status_text TEXT NOT NULL DEFAULT '',
  cover TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (platform, book_id)
);
`;

const SEEDED_BUILTIN_SKILLS_KEY = 'seeded_builtin_skill_keys';
const SEEDED_BUILTIN_SKILL_IDS_KEY = 'seeded_builtin_skill_ids';
export const WORD_COUNTS_RECONCILED_KEY = 'word_counts_reconciled_v1';

/** 仅统一 CRLF/CR 为 LF 并去除首尾空白，保留正文内部空白与标点差异 */
function normalizeSkillText(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').trim();
}

const FORBIDDEN_DEFAULT_PASSWORDS = new Set([
  'admin123456',
  'admin123',
  '123456',
  '12345678',
  'password',
  'password123',
]);

function hasTableColumn(sqlite: Database.Database, table: string, column: string): boolean {
  const rows = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((r) => r.name === column);
}

/**
 * 幂等迁移历史旧库：补齐新增列、加密旧明文请求头、修复跨作品错绑并补建复合外键约束。
 * 保证从第一期任意历史库平滑升级，不丢稿、不报 500。
 */
function migrateExistingDatabase(sqlite: Database.Database, config: AppConfig): void {
  // 1. works.memory_paused 与 works.work_type（作品级记忆暂停开关与长短篇标识）
  if (!hasTableColumn(sqlite, 'works', 'memory_paused')) {
    sqlite.exec(`ALTER TABLE works ADD COLUMN memory_paused INTEGER NOT NULL DEFAULT 0`);
  }
  if (!hasTableColumn(sqlite, 'works', 'work_type')) {
    sqlite.exec(`ALTER TABLE works ADD COLUMN work_type TEXT NOT NULL DEFAULT 'long'`);
  }
  if (!hasTableColumn(sqlite, 'works', 'cover_image_file')) {
    sqlite.exec(`ALTER TABLE works ADD COLUMN cover_image_file TEXT NOT NULL DEFAULT ''`);
  }
  if (!hasTableColumn(sqlite, 'works', 'cover_updated_at')) {
    sqlite.exec(`ALTER TABLE works ADD COLUMN cover_updated_at TEXT NOT NULL DEFAULT ''`);
  }

  // 1.5 chat_sessions.temperature_enabled（模型温度开关）
  if (!hasTableColumn(sqlite, 'chat_sessions', 'temperature_enabled')) {
    sqlite.exec(`ALTER TABLE chat_sessions ADD COLUMN temperature_enabled INTEGER NOT NULL DEFAULT 1`);
  }

  // 1.5b chat_sessions.style_skill_id（小豹写作风格叠加槽位，并平滑迁移老会话中选中的风格/去AI味技能）
  if (!hasTableColumn(sqlite, 'chat_sessions', 'style_skill_id')) {
    sqlite.exec(
      `ALTER TABLE chat_sessions ADD COLUMN style_skill_id TEXT REFERENCES skills(id) ON DELETE SET NULL`,
    );
    sqlite.exec(`
      UPDATE chat_sessions
      SET style_skill_id = skill_id,
          skill_id = NULL
      WHERE skill_id IS NOT NULL
        AND style_skill_id IS NULL
        AND EXISTS (
          SELECT 1
          FROM skills s
          WHERE s.id = chat_sessions.skill_id
            AND trim(s.category) <> '正文写作'
        )
    `);
  }

  // 1.6 双槽位共享租约所有者列（区分活跃老槽位在途任务与崩溃孤儿任务）
  if (!hasTableColumn(sqlite, 'memory_jobs', 'owner_instance_id')) {
    sqlite.exec(`ALTER TABLE memory_jobs ADD COLUMN owner_instance_id TEXT NOT NULL DEFAULT ''`);
  }
  if (!hasTableColumn(sqlite, 'submissions', 'owner_instance_id')) {
    sqlite.exec(`ALTER TABLE submissions ADD COLUMN owner_instance_id TEXT NOT NULL DEFAULT ''`);
  }
  if (!hasTableColumn(sqlite, 'active_chat_streams', 'user_id')) {
    sqlite.exec(`ALTER TABLE active_chat_streams ADD COLUMN user_id TEXT NOT NULL DEFAULT ''`);
  }
  if (!hasTableColumn(sqlite, 'active_chat_streams', 'work_id')) {
    sqlite.exec(`ALTER TABLE active_chat_streams ADD COLUMN work_id TEXT NOT NULL DEFAULT ''`);
  }
  if (!hasTableColumn(sqlite, 'active_chat_streams', 'lease_token')) {
    sqlite.exec(`ALTER TABLE active_chat_streams ADD COLUMN lease_token TEXT NOT NULL DEFAULT ''`);
  }
  if (!hasTableColumn(sqlite, 'chat_messages', 'client_request_id')) {
    sqlite.exec(`ALTER TABLE chat_messages ADD COLUMN client_request_id TEXT`);
  }
  if (!hasTableColumn(sqlite, 'agent_action_logs', 'seq')) {
    sqlite.exec(`ALTER TABLE agent_action_logs ADD COLUMN seq INTEGER NOT NULL DEFAULT 0`);
  }
  if (!hasTableColumn(sqlite, 'chat_runs', 'work_changes_json')) {
    sqlite.exec(`ALTER TABLE chat_runs ADD COLUMN work_changes_json TEXT NOT NULL DEFAULT '[]'`);
  }
  if (!hasTableColumn(sqlite, 'chat_sessions', 'underlength_chapter_id')) {
    sqlite.exec(`ALTER TABLE chat_sessions ADD COLUMN underlength_chapter_id TEXT`);
  }
  if (!hasTableColumn(sqlite, 'free_chat_messages', 'context_work_id')) {
    sqlite.exec(`ALTER TABLE free_chat_messages ADD COLUMN context_work_id TEXT`);
  }
  sqlite.exec(
    `CREATE INDEX IF NOT EXISTS idx_active_chat_streams_user ON active_chat_streams(user_id);
     CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_session_req
       ON chat_messages(session_id, client_request_id)
       WHERE client_request_id IS NOT NULL AND role = 'user';
     CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_session_asst_req
       ON chat_messages(session_id, client_request_id)
       WHERE client_request_id IS NOT NULL AND role = 'assistant';
     CREATE INDEX IF NOT EXISTS idx_agent_action_logs_msg_seq
       ON agent_action_logs(session_id, message_id, seq ASC);`,
  );

  // 2. chapters.content_version（独立正文版本号，与标题/大纲修改解耦）
  if (!hasTableColumn(sqlite, 'chapters', 'content_version')) {
    sqlite.exec(`ALTER TABLE chapters ADD COLUMN content_version INTEGER NOT NULL DEFAULT 1`);
    sqlite.exec(`UPDATE chapters SET content_version = version`);
  }

  // 3. foreshadowings.source_type（显式区分人工与自动提炼伏笔）
  if (!hasTableColumn(sqlite, 'foreshadowings', 'source_type')) {
    sqlite.exec(`ALTER TABLE foreshadowings ADD COLUMN source_type TEXT NOT NULL DEFAULT 'manual'`);
  }

  // 4. chat_messages.chapter_versions_json（记录回复生成时读取的章节正文版本，用于精准判定旧草稿）
  if (!hasTableColumn(sqlite, 'chat_messages', 'chapter_versions_json')) {
    sqlite.exec(
      `ALTER TABLE chat_messages ADD COLUMN chapter_versions_json TEXT NOT NULL DEFAULT '{}'`,
    );
  }

  // 4b. chat_attachments 图片/截图附件扩展列（幂等兼容老库）
  if (!hasTableColumn(sqlite, 'chat_attachments', 'kind')) {
    sqlite.exec(`ALTER TABLE chat_attachments ADD COLUMN kind TEXT NOT NULL DEFAULT 'document'`);
  }
  if (!hasTableColumn(sqlite, 'chat_attachments', 'mime_type')) {
    sqlite.exec(`ALTER TABLE chat_attachments ADD COLUMN mime_type TEXT NOT NULL DEFAULT ''`);
  }
  if (!hasTableColumn(sqlite, 'chat_attachments', 'file_path')) {
    sqlite.exec(`ALTER TABLE chat_attachments ADD COLUMN file_path TEXT NOT NULL DEFAULT ''`);
  }
  if (!hasTableColumn(sqlite, 'chat_attachments', 'file_size')) {
    sqlite.exec(`ALTER TABLE chat_attachments ADD COLUMN file_size INTEGER NOT NULL DEFAULT 0`);
  }
  if (!hasTableColumn(sqlite, 'chat_attachments', 'width')) {
    sqlite.exec(`ALTER TABLE chat_attachments ADD COLUMN width INTEGER NOT NULL DEFAULT 0`);
  }
  if (!hasTableColumn(sqlite, 'chat_attachments', 'height')) {
    sqlite.exec(`ALTER TABLE chat_attachments ADD COLUMN height INTEGER NOT NULL DEFAULT 0`);
  }

  // 4. model_providers 旧明文 custom_headers_json 迁移加密并清除旧列
  if (!hasTableColumn(sqlite, 'model_providers', 'custom_headers_encrypted')) {
    sqlite.exec(
      `ALTER TABLE model_providers ADD COLUMN custom_headers_encrypted TEXT NOT NULL DEFAULT ''`,
    );
  }
  if (!hasTableColumn(sqlite, 'model_providers', 'custom_header_names_json')) {
    sqlite.exec(
      `ALTER TABLE model_providers ADD COLUMN custom_header_names_json TEXT NOT NULL DEFAULT '[]'`,
    );
  }
  if (hasTableColumn(sqlite, 'model_providers', 'custom_headers_json')) {
    const legacyRows = sqlite
      .prepare(`SELECT id, custom_headers_json FROM model_providers`)
      .all() as Array<{ id: string; custom_headers_json: string | null }>;
    sqlite.transaction(() => {
      for (const row of legacyRows) {
        const raw = (row.custom_headers_json || '').trim();
        if (!raw || raw === '{}') continue;
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const clean: Record<string, string> = {};
            for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
              if (k.trim() && typeof v === 'string') clean[k.trim()] = v;
            }
            const names = Object.keys(clean);
            if (names.length > 0) {
              sqlite
                .prepare(
                  `UPDATE model_providers
                   SET custom_headers_encrypted = ?, custom_header_names_json = ?
                   WHERE id = ?`,
                )
                .run(encryptSecret(JSON.stringify(clean), config.appSecret), JSON.stringify(names), row.id);
            }
          }
        } catch {
          // 跳过不可解析旧值
        }
      }
    }).immediate();
    sqlite.exec(`ALTER TABLE model_providers DROP COLUMN custom_headers_json`);
  }

  // 5. 清理历史跨作品错绑并确保 volumes/chapters 复合唯一与复合外键约束落地
  sqlite.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_volumes_id_work_uniq ON volumes(id, work_id)`);
  sqlite.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_chapters_id_work_uniq ON chapters(id, work_id)`);
  sqlite.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_submissions_work_ver_uniq ON submissions(work_id, version_label)`,
  );

  // 修复可能存在的历史伏笔跨作品章节引用（将非法外书引用置空，保全伏笔本体）
  sqlite
    .prepare(
      `UPDATE foreshadowings
       SET planted_chapter_id = NULL
       WHERE planted_chapter_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM chapters c WHERE c.id = foreshadowings.planted_chapter_id AND c.work_id = foreshadowings.work_id
         )`,
    )
    .run();
  sqlite
    .prepare(
      `UPDATE foreshadowings
       SET resolved_chapter_id = NULL
       WHERE resolved_chapter_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM chapters c WHERE c.id = foreshadowings.resolved_chapter_id AND c.work_id = foreshadowings.work_id
         )`,
    )
    .run();

  const chTableSql = (
    sqlite
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chapters'`)
      .get() as { sql?: string } | undefined
  )?.sql || '';

  if (!/FOREIGN\s+KEY\s*\(\s*volume_id\s*,\s*work_id\s*\)/i.test(chTableSql)) {
    // 先把任何跨作品错绑的章节归位到本作品首卷（若本作品无卷则自动新建默认卷），绝不丢稿
    const badChapters = sqlite
      .prepare(
        `SELECT c.id, c.work_id
         FROM chapters c
         LEFT JOIN volumes v ON v.id = c.volume_id AND v.work_id = c.work_id
         WHERE v.id IS NULL`,
      )
      .all() as Array<{ id: string; work_id: string }>;

    sqlite.pragma('foreign_keys = OFF');
    try {
      sqlite.transaction(() => {
        const nowIso = new Date().toISOString();
        for (const bad of badChapters) {
          let ownVol = sqlite
            .prepare(`SELECT id FROM volumes WHERE work_id = ? ORDER BY sort_order ASC LIMIT 1`)
            .get(bad.work_id) as { id: string } | undefined;
          if (!ownVol) {
            const newVolId = generateId();
            sqlite
              .prepare(
                `INSERT INTO volumes(id, work_id, sort_order, title, created_at, updated_at)
                 VALUES (?, ?, 1, '第一卷', ?, ?)`,
              )
              .run(newVolId, bad.work_id, nowIso, nowIso);
            ownVol = { id: newVolId };
          }
          sqlite
            .prepare(`UPDATE chapters SET volume_id = ? WHERE id = ?`)
            .run(ownVol.id, bad.id);
        }

        sqlite.exec(`
          DROP TRIGGER IF EXISTS trg_foreshadowings_same_work_insert;
          DROP TRIGGER IF EXISTS trg_foreshadowings_same_work_update;
          CREATE TABLE chapters__migrated (
            id TEXT PRIMARY KEY,
            work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
            volume_id TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            title TEXT NOT NULL,
            outline_json TEXT NOT NULL DEFAULT '{"type":"doc","content":[{"type":"paragraph"}]}',
            outline_text TEXT NOT NULL DEFAULT '',
            content_json TEXT NOT NULL DEFAULT '{"type":"doc","content":[{"type":"paragraph"}]}',
            content_text TEXT NOT NULL DEFAULT '',
            word_count INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'not_started',
            version INTEGER NOT NULL DEFAULT 1,
            content_version INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE (id, work_id),
            FOREIGN KEY (volume_id, work_id) REFERENCES volumes(id, work_id) ON DELETE CASCADE
          );
          INSERT INTO chapters__migrated (
            id, work_id, volume_id, sort_order, title, outline_json, outline_text,
            content_json, content_text, word_count, status, version, content_version,
            created_at, updated_at
          )
          SELECT
            id, work_id, volume_id, sort_order, title, outline_json, outline_text,
            content_json, content_text, word_count, status, version, content_version,
            created_at, updated_at
          FROM chapters;
          DROP TABLE chapters;
          ALTER TABLE chapters__migrated RENAME TO chapters;
          CREATE INDEX IF NOT EXISTS idx_chapters_work_vol ON chapters(work_id, volume_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_chapters_work_sort ON chapters(work_id, sort_order, created_at);
        `);
        // 重建表后恢复跨作品伏笔守卫触发器
        sqlite.exec(DDL_SQL);
      }).immediate();
    } finally {
      sqlite.pragma('foreign_keys = ON');
    }

    const fkErrors = sqlite.prepare(`PRAGMA foreign_key_check(chapters)`).all();
    if (fkErrors.length > 0) {
      throw new Error(`历史章节外键迁移校验失败：发现 ${fkErrors.length} 条异常关联`);
    }
  }
  // 幂等补齐性能热点复合索引（老库升级时确保所有索引全部到位）
  sqlite.exec(`
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_works_owner_updated ON works(owner_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_chapters_work_sort ON chapters(work_id, sort_order, created_at);
    CREATE INDEX IF NOT EXISTS idx_volume_memories_work ON volume_memories(work_id);
    CREATE INDEX IF NOT EXISTS idx_memory_jobs_work_status ON memory_jobs(work_id, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_memory_jobs_work_ch_ver ON memory_jobs(work_id, chapter_id, status, target_version);
    CREATE INDEX IF NOT EXISTS idx_chat_attachments_work_owner ON chat_attachments(work_id, owner_id);
  `);
}

/**
 * 首次启用增量字数更新前，在单个写事务内对存量所有作品和分卷做一次性全量精确对账，
 * 修复任何历史正数或负数漂移并登记 system_settings(word_counts_reconciled_v1)。
 */
export function reconcileWordCountsOnce(sqlite: Database.Database): boolean {
  const existing = sqlite
    .prepare<[string], { value: string }>(`SELECT value FROM system_settings WHERE key = ?`)
    .get(WORD_COUNTS_RECONCILED_KEY);
  if (existing?.value === '1') {
    return false;
  }

  return sqlite
    .transaction(() => {
      const recheck = sqlite
        .prepare<[string], { value: string }>(`SELECT value FROM system_settings WHERE key = ?`)
        .get(WORD_COUNTS_RECONCILED_KEY);
      if (recheck?.value === '1') {
        return false;
      }

      // 精确重算全部存量分卷字数
      sqlite
        .prepare(
          `UPDATE volumes
           SET word_count = COALESCE(
             (SELECT SUM(c.word_count) FROM chapters c WHERE c.volume_id = volumes.id AND c.work_id = volumes.work_id),
             0
           )
           WHERE word_count <> COALESCE(
             (SELECT SUM(c.word_count) FROM chapters c WHERE c.volume_id = volumes.id AND c.work_id = volumes.work_id),
             0
           )`,
        )
        .run();

      // 精确重算全部存量作品总字数
      sqlite
        .prepare(
          `UPDATE works
           SET total_words = COALESCE(
             (SELECT SUM(c.word_count) FROM chapters c WHERE c.work_id = works.id),
             0
           )
           WHERE total_words <> COALESCE(
             (SELECT SUM(c.word_count) FROM chapters c WHERE c.work_id = works.id),
             0
           )`,
        )
        .run();

      const nowIso = new Date().toISOString();
      sqlite
        .prepare(
          `INSERT INTO system_settings(key, value, updated_at)
           VALUES (?, '1', ?)
           ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
        )
        .run(WORD_COUNTS_RECONCILED_KEY, nowIso);
      return true;
    })
    .immediate();
}

/**
 * 启动对账：
 * 1. 处理无活跃运行实例持有的 preparing 未完成交稿记录（有双快照则转 local_archived 并保留快照字数/章数，否则清理）；
 * 2. 处理无活跃运行实例持有且超时宽限期已过的 pushing 滞留交稿记录（标记 failed，不自动重推），
 * 严禁误触双槽位平滑发布重叠期内活跃老槽位正在执行的交稿任务。
 */
export function reconcileInterruptedSubmissions(
  sqlite: Database.Database,
  exportsDir: string,
  activeCutoffIso = new Date(Date.now() - LEASE_TTL_MS).toISOString(),
  legacyPushingGraceMs = 60_000,
): void {
  const rows = sqlite
    .prepare<[string], { id: string; ownerInstanceId: string }>(
      `SELECT id, owner_instance_id AS ownerInstanceId
       FROM submissions
       WHERE status = 'preparing'
         AND (
           owner_instance_id = ''
           OR owner_instance_id NOT IN (
             SELECT id FROM runtime_instances WHERE heartbeat_at >= ?
           )
         )`,
    )
    .all(activeCutoffIso);
  const rootDir = path.resolve(exportsDir);
  const nowIso = new Date().toISOString();

  for (const row of rows) {
    const dirName = createHash('sha256').update(row.id).digest('hex');
    const subDir = path.join(rootDir, dirName);
    const txtPath = path.join(subDir, 'manuscript.txt');
    const docxPath = path.join(subDir, 'manuscript.docx');
    if (fs.existsSync(txtPath) && fs.existsSync(docxPath)) {
      sqlite
        .prepare(
          `UPDATE submissions
           SET status = 'local_archived',
               txt_file_path = ?,
               docx_file_path = ?,
               external_message = '已完成本地交稿存档，可随时下载 TXT 或 Word',
               owner_instance_id = '',
               updated_at = ?
           WHERE id = ? AND status = 'preparing' AND owner_instance_id = ?`,
        )
        .run(txtPath, docxPath, nowIso, row.id, row.ownerInstanceId);
    } else {
      const deleted = sqlite
        .prepare(
          `DELETE FROM submissions
           WHERE id = ? AND status = 'preparing' AND owner_instance_id = ?`,
        )
        .run(row.id, row.ownerInstanceId);
      if (deleted.changes > 0) {
        try {
          fs.rmSync(subDir, { recursive: true, force: true });
        } catch {
          // 忽略清理异常
        }
      }
    }
  }

  // 对账崩溃/重启中断的 pushing 交稿记录：
  // - 新版记录保留 owner_instance_id，当持有者已不在活跃实例列表时直接回退为 failed；
  // - 旧版遗留无 owner_instance_id 的 pushing 记录按宽限期（默认 60 秒，远超 15 秒推送超时）兜底对账。
  const legacyPushingCutoffIso = new Date(Date.now() - legacyPushingGraceMs).toISOString();
  sqlite
    .prepare(
      `UPDATE submissions
       SET status = 'failed',
           external_message = '本地稿件已保存，上次推送外部审稿系统时因服务中断未确认结果',
           owner_instance_id = '',
           updated_at = ?
       WHERE status = 'pushing'
         AND (
           (owner_instance_id != '' AND owner_instance_id NOT IN (
             SELECT id FROM runtime_instances WHERE heartbeat_at >= ?
           ))
           OR (owner_instance_id = '' AND updated_at < ?)
         )`,
    )
    .run(nowIso, activeCutoffIso, legacyPushingCutoffIso);
}

/** 分批将历史 chapters_fts 实际 rowid 增量回填至 chapters_fts_map（取批与校验写入在同一短 immediate 事务，绝不误删并发新写入行） */
export function backfillChaptersFtsMap(sqlite: Database.Database, batchSize = 500): void {
  let cursorRowid = 0;
  const selectBatch = sqlite.prepare<
    [number, number],
    { ftsRowid: number; chapterId: string; workId: string }
  >(
    `SELECT rowid AS ftsRowid, chapter_id AS chapterId, work_id AS workId
     FROM chapters_fts
     WHERE rowid > ?
     ORDER BY rowid ASC
     LIMIT ?`,
  );
  const selectMapByChapter = sqlite.prepare<[string], { ftsRowid: number; workId: string }>(
    `SELECT fts_rowid AS ftsRowid, work_id AS workId FROM chapters_fts_map WHERE chapter_id = ?`,
  );
  const existsFtsByExact = sqlite.prepare<[number, string], { ok: number }>(
    `SELECT 1 AS ok FROM chapters_fts WHERE rowid = ? AND chapter_id = ? LIMIT 1`,
  );
  const deleteFtsByExact = sqlite.prepare(
    `DELETE FROM chapters_fts WHERE rowid = ? AND chapter_id = ? AND work_id = ?`,
  );
  const deleteMapByRowidOther = sqlite.prepare(
    `DELETE FROM chapters_fts_map WHERE fts_rowid = ? AND chapter_id != ?`,
  );
  const upsertMap = sqlite.prepare(
    `INSERT INTO chapters_fts_map (chapter_id, work_id, fts_rowid)
     VALUES (?, ?, ?)
     ON CONFLICT(chapter_id) DO UPDATE SET
       work_id = excluded.work_id,
       fts_rowid = excluded.fts_rowid`,
  );

  const processOneBatch = sqlite.transaction((afterRowid: number): { count: number; lastRowid: number } => {
    const batch = selectBatch.all(afterRowid, batchSize);
    if (batch.length === 0) return { count: 0, lastRowid: afterRowid };

    for (const item of batch) {
      const existing = selectMapByChapter.get(item.chapterId);
      if (existing) {
        if (existing.ftsRowid === item.ftsRowid && existing.workId === item.workId) {
          continue;
        }
        // 若已有映射指向更大的有效 FTS 行（如另一槽刚更新了该章），绝不删新行，仅清理当前这条更老的重复行
        if (existing.ftsRowid > item.ftsRowid && existsFtsByExact.get(existing.ftsRowid, item.chapterId)) {
          deleteFtsByExact.run(item.ftsRowid, item.chapterId, item.workId);
          continue;
        }
        // 已有映射指向更老的历史重复行：按三元组精准清理旧行
        if (existing.ftsRowid < item.ftsRowid) {
          deleteFtsByExact.run(existing.ftsRowid, item.chapterId, existing.workId);
        }
      }
      deleteMapByRowidOther.run(item.ftsRowid, item.chapterId);
      upsertMap.run(item.chapterId, item.workId, item.ftsRowid);
    }

    return {
      count: batch.length,
      lastRowid: batch[batch.length - 1]!.ftsRowid,
    };
  });

  while (true) {
    const res = processOneBatch.immediate(cursorRowid);
    if (res.count === 0) break;
    cursorRowid = res.lastRowid;
    if (res.count < batchSize) break;
  }

  // 分批清理指向已不存在 FTS 行的过期映射，避免一次性长写锁
  const selectStaleMapBatch = sqlite.prepare<[number], { chapterId: string; ftsRowid: number }>(
    `SELECT chapter_id AS chapterId, fts_rowid AS ftsRowid
     FROM chapters_fts_map
     WHERE NOT EXISTS (
       SELECT 1 FROM chapters_fts f
       WHERE f.rowid = chapters_fts_map.fts_rowid
         AND f.chapter_id = chapters_fts_map.chapter_id
     )
     LIMIT ?`,
  );
  const deleteStaleMap = sqlite.prepare(
    `DELETE FROM chapters_fts_map WHERE chapter_id = ? AND fts_rowid = ?`,
  );
  const cleanStaleBatch = sqlite.transaction((): number => {
    const stale = selectStaleMapBatch.all(batchSize);
    for (const row of stale) {
      deleteStaleMap.run(row.chapterId, row.ftsRowid);
    }
    return stale.length;
  });
  while (cleanStaleBatch.immediate() >= batchSize) {
    // 继续下一批
  }
}

export function initializeDatabase(sqlite: Database.Database, db: AppDb, config: AppConfig): void {
  sqlite.exec(DDL_SQL);
  migrateExistingDatabase(sqlite, config);
  backfillChaptersFtsMap(sqlite);
  reconcileWordCountsOnce(sqlite);

  const activeCutoffIso = new Date(Date.now() - LEASE_TTL_MS).toISOString();
  // 先清理明显超时的旧实例心跳，保留仍在运行/排空中的活跃槽位实例
  sqlite.prepare(`DELETE FROM runtime_instances WHERE heartbeat_at < ?`).run(activeCutoffIso);
  sqlite
    .prepare(
      `DELETE FROM active_chat_streams
       WHERE heartbeat_at < ?
          OR owner_instance_id NOT IN (SELECT id FROM runtime_instances WHERE heartbeat_at >= ?)`,
    )
    .run(activeCutoffIso, activeCutoffIso);

  reconcileInterruptedSubmissions(sqlite, config.exportsDir, activeCutoffIso);

  // 仅恢复“持有者已退出/崩溃”的孤儿 running 记忆任务，绝不干扰活跃老槽位正在执行的记忆任务
  sqlite
    .prepare(
      `UPDATE memory_jobs
       SET status = 'pending', owner_instance_id = ''
       WHERE status = 'running'
         AND (
           owner_instance_id = ''
           OR owner_instance_id NOT IN (
             SELECT id FROM runtime_instances WHERE heartbeat_at >= ?
           )
         )`,
    )
    .run(activeCutoffIso);

  const existingUsers = db.select({ total: count() }).from(users).get();
  let adminId: string | null = null;
  const now = new Date().toISOString();

  if (!existingUsers || existingUsers.total === 0) {
    const rawInitPwd = config.initAdminPassword.trim();
    if (
      rawInitPwd.length < 8 ||
      FORBIDDEN_DEFAULT_PASSWORDS.has(rawInitPwd.toLowerCase())
    ) {
      throw new Error(
        '首次初始化管理员账号必须通过环境变量 INIT_ADMIN_PASSWORD 提供至少 8 位且非公开弱口令的初始密码（可使用 scripts/start.sh 或 scripts/deploy-linux.sh 自动生成随机口令）。',
      );
    }
    adminId = generateId();
    db.insert(users)
      .values({
        id: adminId,
        username: config.initAdminUsername,
        displayName: config.initAdminDisplayName,
        passwordHash: hashPassword(rawInitPwd),
        role: 'admin',
        status: 'active',
        createdAt: now,
        updatedAt: now,
      })
      .run();
  } else {
    const firstAdmin = sqlite
      .prepare(`SELECT id FROM users WHERE role = 'admin' ORDER BY created_at ASC LIMIT 1`)
      .get() as { id: string } | undefined;
    adminId = firstAdmin?.id ?? null;
  }

  if (adminId) {
    seedBuiltinPublicSkills(sqlite, db, adminId);
  }
}

/**
 * 幂等播种并平滑升级内置公共技能库（读写全在同一 IMMEDIATE 事务内，避免双槽并发覆盖）：
 * - 新库：按精选分类顺序写入全部内置公共技能，并登记 key -> rowId 绑定；
 * - 老库：严格校验唯一候选与旧默认四项字段（名称、分类、简介、正文），仅升级确定未改动的原装行，
 *   保留原技能 ID 与原 updated_at（不打乱管理员新建技能排序）；目标名被其他公共行占用时保留原名；
 * - 尊重管理操作：已绑定的行 ID 被删除后绝不按名称认领新建行也不复活；手工改过任一字段绝不覆盖。
 */
function seedBuiltinPublicSkills(sqlite: Database.Database, db: AppDb, adminId: string): void {
  const baseMs = Date.now();

  sqlite.transaction(() => {
    const settingRow = sqlite
      .prepare<[string], { value: string }>(`SELECT value FROM system_settings WHERE key = ?`)
      .get(SEEDED_BUILTIN_SKILLS_KEY);
    const idsRow = sqlite
      .prepare<[string], { value: string }>(`SELECT value FROM system_settings WHERE key = ?`)
      .get(SEEDED_BUILTIN_SKILL_IDS_KEY);

    const seededKeys = new Set<string>();
    if (settingRow?.value) {
      try {
        const parsed: unknown = JSON.parse(settingRow.value);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (typeof item === 'string' && item.trim()) seededKeys.add(item);
          }
        }
      } catch {
        // 忽略损坏的历史值，下面按库内现有记录重新对账
      }
    }

    const seededIds: Record<string, string | null> = {};
    if (idsRow?.value) {
      try {
        const parsed: unknown = JSON.parse(idsRow.value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (!k.trim()) continue;
            if (v === null) {
              seededIds[k] = null;
            } else if (typeof v === 'string' && v.trim()) {
              seededIds[k] = v;
            }
          }
        }
      } catch {
        // 忽略损坏的历史值
      }
    }

    const hasOwnIdRecord = (key: string): boolean =>
      Object.prototype.hasOwnProperty.call(seededIds, key);

    const hasNewSeed = DEFAULT_PUBLIC_SKILLS.some(
      (item) => !seededKeys.has(item.key) || !hasOwnIdRecord(item.key),
    );
    const hasUpgradableBound = DEFAULT_PUBLIC_SKILLS.some(
      (item) =>
        hasOwnIdRecord(item.key) &&
        typeof seededIds[item.key] === 'string' &&
        (item.legacySnapshots?.length ?? 0) > 0,
    );
    if (!hasNewSeed && !hasUpgradableBound) return;

    type PublicSkillRow = {
      id: string;
      name: string;
      category: string;
      description: string;
      system_prompt: string;
    };

    const existingPublicRows = sqlite
      .prepare<[], PublicSkillRow>(
        `SELECT id, name, category, description, system_prompt FROM skills WHERE scope = 'public'`,
      )
      .all();

    const byId = new Map<string, PublicSkillRow>(existingPublicRows.map((row) => [row.id, row]));
    const byName = new Map<string, PublicSkillRow[]>();
    const addToNameIndex = (row: PublicSkillRow) => {
      const list = byName.get(row.name) ?? [];
      list.push(row);
      byName.set(row.name, list);
    };
    const removeFromNameIndex = (row: PublicSkillRow, oldName: string) => {
      const list = byName.get(oldName);
      if (!list) return;
      const next = list.filter((r) => r.id !== row.id);
      if (next.length === 0) byName.delete(oldName);
      else byName.set(oldName, next);
    };
    for (const row of existingPublicRows) {
      addToNameIndex(row);
    }

    const matchesCurrentDefault = (
      row: PublicSkillRow,
      item: (typeof DEFAULT_PUBLIC_SKILLS)[number],
    ): boolean =>
      row.name === item.name &&
      row.category === item.category &&
      row.description.trim() === item.description.trim() &&
      normalizeSkillText(row.system_prompt) === normalizeSkillText(item.systemPrompt);

    const matchesLegacySnapshot = (
      row: PublicSkillRow,
      item: (typeof DEFAULT_PUBLIC_SKILLS)[number],
    ): boolean =>
      (item.legacySnapshots ?? []).some(
        (snap) =>
          row.name === snap.name &&
          row.category === snap.category &&
          row.description.trim() === snap.description.trim() &&
          normalizeSkillText(row.system_prompt) === normalizeSkillText(snap.systemPrompt),
      );

    const matchesBootstrapLegacyPrompt = (
      row: PublicSkillRow,
      item: (typeof DEFAULT_PUBLIC_SKILLS)[number],
    ): boolean =>
      (item.legacyPrompts ?? []).some(
        (legacy) => normalizeSkillText(legacy) === normalizeSkillText(row.system_prompt),
      );

    const collectCandidateRows = (item: (typeof DEFAULT_PUBLIC_SKILLS)[number]): PublicSkillRow[] => {
      const nameSet = new Set<string>([
        item.name,
        ...(item.legacyNames ?? []),
        ...(item.legacySnapshots ?? []).map((s) => s.name),
      ]);
      const seen = new Set<string>();
      const rows: PublicSkillRow[] = [];
      for (const n of nameSet) {
        for (const row of byName.get(n) ?? []) {
          if (!seen.has(row.id)) {
            seen.add(row.id);
            rows.push(row);
          }
        }
      }
      return rows;
    };

    const upgradeRowInPlace = (
      row: PublicSkillRow,
      item: (typeof DEFAULT_PUBLIC_SKILLS)[number],
    ): void => {
      // 若目标新名已被其他公共技能行占用，则保留原名，避免制造同名冲突
      const targetNameOccupied =
        row.name !== item.name &&
        (byName.get(item.name) ?? []).some((other) => other.id !== row.id);
      const nextName = targetNameOccupied ? row.name : item.name;
      const oldName = row.name;

      // 原地升级保留原 updated_at，不打乱管理员新建技能排在最前的既有顺序
      sqlite
        .prepare(
          `UPDATE skills
           SET name = ?, category = ?, description = ?, system_prompt = ?
           WHERE id = ?`,
        )
        .run(nextName, item.category, item.description, item.systemPrompt, row.id);

      row.name = nextName;
      row.category = item.category;
      row.description = item.description;
      row.system_prompt = item.systemPrompt;
      if (oldName !== nextName) {
        removeFromNameIndex(row, oldName);
        addToNameIndex(row);
      }
    };

    let mutatedSeedKeys = false;
    let mutatedSeedIds = false;

    for (let idx = 0; idx < DEFAULT_PUBLIC_SKILLS.length; idx += 1) {
      const item = DEFAULT_PUBLIC_SKILLS[idx]!;
      const alreadySeeded = seededKeys.has(item.key);
      const hasBindingRecord = hasOwnIdRecord(item.key);
      // 保持精选排序稳定：仅新插入行分配精选顺序时间戳，且全部不晚于当前时间
      const stamp = new Date(baseMs - idx * 1000).toISOString();

      // 1. 优先尊重已记录的绑定或已核对状态（string=原装行 ID，null=已核对但无原装行/歧义跳过）
      //    即使 seeded_builtin_skill_keys 意外缺失该键，也只补齐键记录，绝不降级成首次播种或重新认领副本
      if (hasBindingRecord) {
        const boundId = seededIds[item.key];
        if (typeof boundId === 'string') {
          const boundRow = byId.get(boundId);
          if (boundRow && matchesLegacySnapshot(boundRow, item)) {
            upgradeRowInPlace(boundRow, item);
          }
        }
        if (!alreadySeeded) {
          seededKeys.add(item.key);
          mutatedSeedKeys = true;
        }
        continue;
      }

      // 2. 已播种但历史上尚未做过 ID 核对的老库：仅本次按名称与旧快照做唯一性核对，
      //    结果（绑定 ID 或显式 null）立即持久化，后续重启不再按名称认领新建行
      if (alreadySeeded) {
        const candidates = collectCandidateRows(item);
        const legacyMatches = candidates.filter((row) => matchesLegacySnapshot(row, item));
        const currentMatches = candidates.filter((row) => matchesCurrentDefault(row, item));

        if (legacyMatches.length === 1 && currentMatches.length === 0) {
          const target = legacyMatches[0]!;
          upgradeRowInPlace(target, item);
          seededIds[item.key] = target.id;
        } else if (legacyMatches.length > 1) {
          console.warn(
            `[落笔成章] 跳过内置技能「${item.key}」自动升级：检测到 ${legacyMatches.length} 条等价旧版公共技能，请管理员手工核对。`,
          );
          seededIds[item.key] = null;
        } else if (currentMatches.length === 1 && legacyMatches.length === 0) {
          seededIds[item.key] = currentMatches[0]!.id;
        } else {
          seededIds[item.key] = null;
        }
        mutatedSeedIds = true;
        continue;
      }

      // 3. 首次播种（全新库或无播种记录的初代老库）
      const candidates = collectCandidateRows(item);
      const legacyMatches = candidates.filter(
        (row) => matchesLegacySnapshot(row, item) || matchesBootstrapLegacyPrompt(row, item),
      );
      const currentMatches = candidates.filter((row) => matchesCurrentDefault(row, item));

      if (legacyMatches.length === 1) {
        const target = legacyMatches[0]!;
        upgradeRowInPlace(target, item);
        seededIds[item.key] = target.id;
      } else if (legacyMatches.length > 1) {
        console.warn(
          `[落笔成章] 跳过内置技能「${item.key}」初代迁移：检测到 ${legacyMatches.length} 条等价旧版公共技能，请管理员手工核对。`,
        );
        seededIds[item.key] = null;
      } else if (currentMatches.length === 1) {
        seededIds[item.key] = currentMatches[0]!.id;
      } else if (candidates.length === 0) {
        const newId = generateId();
        db.insert(skills)
          .values({
            id: newId,
            scope: 'public',
            ownerId: adminId,
            name: item.name,
            category: item.category,
            description: item.description,
            systemPrompt: item.systemPrompt,
            enabled: true,
            createdAt: stamp,
            updatedAt: stamp,
          })
          .run();
        const createdRow: PublicSkillRow = {
          id: newId,
          name: item.name,
          category: item.category,
          description: item.description,
          system_prompt: item.systemPrompt,
        };
        byId.set(newId, createdRow);
        addToNameIndex(createdRow);
        seededIds[item.key] = newId;
      } else {
        seededIds[item.key] = null;
      }

      mutatedSeedIds = true;
      seededKeys.add(item.key);
      mutatedSeedKeys = true;
    }

    const nowIso = new Date().toISOString();
    if (mutatedSeedKeys) {
      sqlite
        .prepare(
          `INSERT INTO system_settings(key, value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(SEEDED_BUILTIN_SKILLS_KEY, JSON.stringify([...seededKeys]), nowIso);
    }
    if (mutatedSeedIds) {
      sqlite
        .prepare(
          `INSERT INTO system_settings(key, value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(SEEDED_BUILTIN_SKILL_IDS_KEY, JSON.stringify(seededIds), nowIso);
    }
  }).immediate();
}

/** 维护单章的 SQLite FTS5 全文索引（借助 chapters_fts_map 将常规删改定位降至 O(log N)，异常指针自动回退兜底） */
export function syncChapterFts(
  sqlite: Database.Database,
  chapterId: string,
  workId: string,
  title: string,
  contentText: string,
): void {
  const mapped = sqlite
    .prepare<[string], { ftsRowid: number; workId: string }>(
      `SELECT fts_rowid AS ftsRowid, work_id AS workId FROM chapters_fts_map WHERE chapter_id = ?`,
    )
    .get(chapterId);

  let removedByRowid = false;
  if (mapped) {
    const delRes = sqlite
      .prepare(`DELETE FROM chapters_fts WHERE rowid = ? AND chapter_id = ? AND work_id = ?`)
      .run(mapped.ftsRowid, chapterId, mapped.workId);
    removedByRowid = delRes.changes > 0;
  }

  if (!removedByRowid) {
    // 兼容旧槽直写或外部测试直接写入 chapters_fts 场景：未命中映射时走 chapter_id 兜底清理
    sqlite.prepare(`DELETE FROM chapters_fts WHERE chapter_id = ?`).run(chapterId);
  }

  const insertRes = sqlite
    .prepare(`INSERT INTO chapters_fts (chapter_id, work_id, title, content_text) VALUES (?, ?, ?, ?)`)
    .run(chapterId, workId, title, contentText);
  const newRowid = Number(insertRes.lastInsertRowid);

  // 清理因 FTS5 rowid 复用而残留的过期映射指针，确保 fts_rowid 唯一且始终指向当前章
  sqlite
    .prepare(`DELETE FROM chapters_fts_map WHERE fts_rowid = ? AND chapter_id != ?`)
    .run(newRowid, chapterId);
  sqlite
    .prepare(
      `INSERT INTO chapters_fts_map (chapter_id, work_id, fts_rowid)
       VALUES (?, ?, ?)
       ON CONFLICT(chapter_id) DO UPDATE SET
         work_id = excluded.work_id,
         fts_rowid = excluded.fts_rowid`,
    )
    .run(chapterId, workId, newRowid);
}

export function deleteChapterFts(sqlite: Database.Database, chapterId: string): void {
  const mapped = sqlite
    .prepare<[string], { ftsRowid: number }>(
      `SELECT fts_rowid AS ftsRowid FROM chapters_fts_map WHERE chapter_id = ?`,
    )
    .get(chapterId);

  let removedByRowid = false;
  if (mapped) {
    const delRes = sqlite
      .prepare(`DELETE FROM chapters_fts WHERE rowid = ? AND chapter_id = ?`)
      .run(mapped.ftsRowid, chapterId);
    removedByRowid = delRes.changes > 0;
  }

  if (!removedByRowid) {
    sqlite.prepare(`DELETE FROM chapters_fts WHERE chapter_id = ?`).run(chapterId);
  }
  sqlite.prepare(`DELETE FROM chapters_fts_map WHERE chapter_id = ?`).run(chapterId);
}

/** 清理整部作品的全部 FTS5 索引记录（映射完整命中时走 rowid 快速路径，否则安全回退全量清理） */
export function deleteWorkFts(sqlite: Database.Database, workId: string): void {
  const mappedRows = sqlite
    .prepare<[string], { chapterId: string; ftsRowid: number }>(
      `SELECT chapter_id AS chapterId, fts_rowid AS ftsRowid FROM chapters_fts_map WHERE work_id = ?`,
    )
    .all(workId);
  const chapterCountRow = sqlite
    .prepare<[string], { cnt: number }>(`SELECT COUNT(*) AS cnt FROM chapters WHERE work_id = ?`)
    .get(workId);
  const expectedChapters = chapterCountRow?.cnt ?? 0;

  let allMatched = mappedRows.length > 0 && mappedRows.length >= expectedChapters;
  if (allMatched) {
    const deleteByExact = sqlite.prepare(
      `DELETE FROM chapters_fts WHERE rowid = ? AND chapter_id = ? AND work_id = ?`,
    );
    for (const row of mappedRows) {
      const res = deleteByExact.run(row.ftsRowid, row.chapterId, workId);
      if (res.changes === 0) {
        allMatched = false;
      }
    }
  }

  if (!allMatched) {
    sqlite.prepare(`DELETE FROM chapters_fts WHERE work_id = ?`).run(workId);
  }
  sqlite.prepare(`DELETE FROM chapters_fts_map WHERE work_id = ?`).run(workId);
}
