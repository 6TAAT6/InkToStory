import type { ChatRunManager } from '../lib/chat-runs.js';
import { Hono } from 'hono';
import type Database from 'better-sqlite3';
import { asc, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  ImageGenProtocolSchema,
  ProviderProtocolSchema,
  ReasoningFormatSchema,
  UpdateEditorAiSettingsSchema,
  UserRoleSchema,
  UserStatusSchema,
  WebSearchProviderSchema,
  type ImageGenConfigDTO,
  type ModelConfigDTO,
  type ModelProviderDTO,
  type PublicModelDTO,
  type SubmissionWebhookConfigDTO,
} from '@luobi/shared';
import type { AppConfig } from '../config.js';
import type { AppDb } from '../db/index.js';
import { modelConfigs, modelProviders, systemSettings, users } from '../db/schema.js';
import {
  assertSafeWebSearchBaseUrl, readWebSearchConfig, saveWebSearchConfig, testWebSearchConfig,
  type WebSearchOptions,
} from '../lib/web-search.js';
import { FREE_CHAT_LEASE_PREFIX } from '../lib/runtime-lease.js';
import {
  KdfConcurrencyLimitError,
  decryptSecret,
  encryptSecret,
  generateId,
  hashPasswordAsync,
} from '../lib/crypto.js';
import {
  clearSessionCookie,
  requireAdmin,
  requireAuth,
  revokeUserSessions,
  toUserDTO,
  type AuthVariables,
} from '../lib/auth.js';
import {
  decryptCustomHeaders,
  parseCustomHeaders,
  testProviderConnection,
} from '../lib/relay.js';
import {
  IMAGE_GEN_SETTINGS_KEYS,
  readImageGenConfig,
  readStoredImageConfig,
  testImageSlot,
  type ImageSlotRuntime,
  type StoredImageConfig,
} from '../lib/cover-gen.js';
import {
  getGlobalEditorAiSettings,
  saveGlobalEditorAiSettings,
} from '../lib/editor-ai.js';

const CreateUserSchema = z.object({
  username: z
    .string()
    .trim()
    .min(2, '账号至少 2 个字符')
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, '账号仅支持字母、数字及 . _ -'),
  displayName: z.string().trim().min(1, '请输入显示名称').max(64),
  password: z.string().min(6, '密码至少 6 位').max(128),
  role: UserRoleSchema.default('author'),
});

const UpdateUserSchema = z.object({
  displayName: z.string().trim().min(1).max(64).optional(),
  role: UserRoleSchema.optional(),
  status: UserStatusSchema.optional(),
  password: z.string().min(6, '重置密码至少 6 位').max(128).optional(),
});

const HttpUrlSchema = z
  .string()
  .trim()
  .url('请输入合法的接口地址（含 http/https）')
  .refine((val) => {
    try {
      const protocol = new URL(val).protocol;
      return protocol === 'http:' || protocol === 'https:';
    } catch {
      return false;
    }
  }, '接口地址仅支持 http:// 或 https:// 协议');

const CreateProviderSchema = z.object({
  name: z.string().trim().min(1, '请输入通道名称').max(80),
  protocol: ProviderProtocolSchema.default('openai_compatible'),
  baseUrl: HttpUrlSchema,
  apiKey: z.string().trim().min(1, '请输入 API Key'),
  customHeadersJson: z.string().optional(),
  enabled: z.boolean().default(true),
});

const UpdateProviderSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  protocol: ProviderProtocolSchema.optional(),
  baseUrl: HttpUrlSchema.optional(),
  apiKey: z.string().trim().optional(),
  customHeadersJson: z.string().optional(),
  clearCustomHeaders: z.boolean().optional(),
  enabled: z.boolean().optional(),
});

const TestProviderSchema = z.object({
  modelId: z.string().trim().optional(),
  reasoningFormat: ReasoningFormatSchema.optional(),
});

// Zod 4 下对带 .default() 的 Schema 调用 .partial() 仍会为缺席字段填默认值，因此创建与局部更新分离定义
const ModelFieldsBaseSchema = z.object({
  providerId: z.string().min(1, '请选择所属通道'),
  modelId: z.string().trim().min(1, '请输入模型标识').max(160),
  displayName: z.string().trim().min(1, '请输入展示名称').max(100),
  contextLimit: z.number().int().min(4096).max(4000000),
  maxOutputTokens: z.number().int().min(256).max(200000),
  supportsReasoning: z.boolean(),
  reasoningFormat: ReasoningFormatSchema,
  supportsTemperature: z.boolean(),
  maxTemperature: z.number().min(0).max(2),
  isDefaultChat: z.boolean(),
  isDefaultMemory: z.boolean(),
  enabled: z.boolean(),
  sortOrder: z.number().int(),
});

const CreateModelSchema = ModelFieldsBaseSchema.extend({
  contextLimit: ModelFieldsBaseSchema.shape.contextLimit.default(128000),
  maxOutputTokens: ModelFieldsBaseSchema.shape.maxOutputTokens.default(8192),
  supportsReasoning: ModelFieldsBaseSchema.shape.supportsReasoning.default(false),
  reasoningFormat: ModelFieldsBaseSchema.shape.reasoningFormat.default('auto'),
  supportsTemperature: ModelFieldsBaseSchema.shape.supportsTemperature.default(true),
  maxTemperature: ModelFieldsBaseSchema.shape.maxTemperature.default(2.0),
  isDefaultChat: ModelFieldsBaseSchema.shape.isDefaultChat.default(false),
  isDefaultMemory: ModelFieldsBaseSchema.shape.isDefaultMemory.default(false),
  enabled: ModelFieldsBaseSchema.shape.enabled.default(true),
  sortOrder: ModelFieldsBaseSchema.shape.sortOrder.default(0),
});

const UpdateModelSchema = ModelFieldsBaseSchema.partial();

const UpdateWebhookSchema = z.object({
  webhookUrl: z.string().trim().max(500),
  webhookSecret: z.string().trim().max(256).optional(),
  enabled: z.boolean(),
});

const ImageGenSlotInputSchema = z.object({
  providerId: z.string().trim().min(1).nullable().optional(),
  protocol: ImageGenProtocolSchema.default('openai_images'),
  baseUrl: z.string().trim().max(500).default(''),
  apiKey: z.string().trim().max(512).optional(),
  modelId: z.string().trim().max(160).default(''),
  size: z.string().trim().max(40).default('1024x1536'),
});

const UpdateImageGenSchema = z.object({
  enabled: z.boolean(),
  autoGenerateOnOutline: z.boolean().default(false),
  primary: ImageGenSlotInputSchema,
  fallbackEnabled: z.boolean().default(false),
  fallback: ImageGenSlotInputSchema,
  swapCustomKeys: z.boolean().optional(),
});

const TestImageGenSchema = z.object({
  slot: z.enum(['primary', 'fallback']).default('primary'),
  providerId: z.string().trim().min(1).nullable().optional(),
  protocol: ImageGenProtocolSchema.optional(),
  baseUrl: z.string().trim().max(500).optional(),
  apiKey: z.string().trim().max(512).optional(),
  modelId: z.string().trim().max(160).optional(),
  size: z.string().trim().max(40).optional(),
});

function safeHeaderNames(jsonStr: string | null | undefined): string[] {
  if (!jsonStr) return [];
  try {
    const arr = JSON.parse(jsonStr);
    return Array.isArray(arr) ? arr.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function toProviderDTO(row: typeof modelProviders.$inferSelect): ModelProviderDTO {
  const names = safeHeaderNames(row.customHeaderNamesJson);
  return {
    id: row.id,
    name: row.name,
    protocol: row.protocol as ModelProviderDTO['protocol'],
    baseUrl: row.baseUrl,
    hasApiKey: Boolean(row.apiKeyEncrypted),
    hasCustomHeaders: Boolean(row.customHeadersEncrypted) && names.length > 0,
    customHeaderNames: names,
    enabled: Boolean(row.enabled),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toModelConfigDTO(
  row: typeof modelConfigs.$inferSelect,
  provider?: typeof modelProviders.$inferSelect,
): ModelConfigDTO {
  return {
    id: row.id,
    providerId: row.providerId,
    providerName: provider?.name,
    protocol: provider?.protocol as ModelConfigDTO['protocol'],
    modelId: row.modelId,
    displayName: row.displayName,
    contextLimit: row.contextLimit,
    maxOutputTokens: row.maxOutputTokens,
    supportsReasoning: Boolean(row.supportsReasoning),
    reasoningFormat: row.reasoningFormat as ModelConfigDTO['reasoningFormat'],
    supportsTemperature: Boolean(row.supportsTemperature),
    maxTemperature: row.maxTemperature,
    isDefaultChat: Boolean(row.isDefaultChat),
    isDefaultMemory: Boolean(row.isDefaultMemory),
    enabled: Boolean(row.enabled),
    sortOrder: row.sortOrder,
  };
}

export function createPublicModelsRoute(db: AppDb): Hono<{ Variables: AuthVariables }> {
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', requireAuth(db));

  app.get('/', async (c) => {
    const providerRows = db
      .select()
      .from(modelProviders)
      .where(eq(modelProviders.enabled, true))
      .all();
    const enabledProviderIds = new Set(providerRows.map((p) => p.id));

    // 与服务端 resolveChatModelTarget 排序完全一致（默认写作优先，其次 sortOrder）
    const modelRows = db
      .select()
      .from(modelConfigs)
      .where(eq(modelConfigs.enabled, true))
      .orderBy(desc(modelConfigs.isDefaultChat), asc(modelConfigs.sortOrder), asc(modelConfigs.id))
      .all()
      .filter((m) => enabledProviderIds.has(m.providerId));

    const models: PublicModelDTO[] = modelRows.map((m) => ({
      id: m.id,
      displayName: m.displayName,
      modelId: m.modelId,
      contextLimit: m.contextLimit,
      supportsReasoning: Boolean(m.supportsReasoning),
      supportsTemperature: Boolean(m.supportsTemperature),
      maxTemperature: m.maxTemperature,
      isDefaultChat: Boolean(m.isDefaultChat),
    }));

    return c.json({ models });
  });

  return app;
}

export function createAdminRoutes(
  db: AppDb,
  sqlite: Database.Database,
  config: AppConfig,
  chatRunManager?: ChatRunManager,
  abortUserFreeChats?: (ownerId: string) => void,
  webSearchOptions: WebSearchOptions = {},
): Hono<{ Variables: AuthVariables }> {
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', requireAuth(db), requireAdmin());

  const searchSchema = z.object({
    provider: WebSearchProviderSchema,
    baseUrl: z.string().trim().max(2048).refine(value => {
      try {
        assertSafeWebSearchBaseUrl(value, config.isProduction ? {} : webSearchOptions);
        return true;
      } catch {
        return false;
      }
    }, '请使用公网 HTTPS 搜索地址，或留空使用默认地址').optional(),
    apiKey: z.string().trim().max(4096).optional(),
  });
  const saveSearchSchema = searchSchema.extend({
    enabled: z.boolean(), clearApiKey: z.boolean().optional(),
  });
  const testSearchSchema = searchSchema.partial().extend({
    query: z.string().optional(),
    clearApiKey: z.boolean().optional(),
  });

  app.get('/web-search', (c) => c.json({ config: readWebSearchConfig(db, config) }));

  app.put('/web-search', async (c) => {
    const parsed = saveSearchSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: '请检查搜索提供商和公网 HTTPS 地址' }, 400);
    return c.json({ config: saveWebSearchConfig(db, config, parsed.data, webSearchOptions) });
  });

  app.post('/web-search/test', async (c) => {
    const body = await c.req.text();
    const parsed = testSearchSchema.safeParse(body ? await c.req.json().catch(() => null) : {});
    if (!parsed.success) return c.json({ error: '请检查测试参数和公网 HTTPS 地址' }, 400);
    return c.json(await testWebSearchConfig(db, config, parsed.data, webSearchOptions));
  });

  /**
   * 异步 KDF 后在写事务内实时复核发起者会话有效性、未过期、账号活跃且仍具备管理员角色，
   * 杜绝双槽撤销/降权/会话过期后先前挂起的写请求仍可落库。
   */
  const verifyLiveAdminSessionInTx = (
    callerUserId: string,
    callerSessionId: string,
  ): 'ok' | 'session_invalid' | 'forbidden' => {
    const live = sqlite
      .prepare<[string, string], { expiresAt: string; role: string; status: string }>(
        `SELECT s.expires_at AS expiresAt, u.role AS role, u.status AS status
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.id = ? AND s.user_id = ?`,
      )
      .get(callerSessionId, callerUserId);
    if (!live || Date.parse(live.expiresAt) <= Date.now()) {
      if (live) {
        sqlite.prepare(`DELETE FROM sessions WHERE id = ?`).run(callerSessionId);
      }
      return 'session_invalid';
    }
    if (live.status !== 'active' || live.role !== 'admin') {
      return 'forbidden';
    }
    return 'ok';
  };

  // ===== 用户管理 =====
  app.get('/users', async (c) => {
    const rows = db.select().from(users).orderBy(asc(users.createdAt)).all();
    return c.json({ users: rows.map(toUserDTO) });
  });

  app.post('/users', async (c) => {
    const currentUser = c.get('currentUser');
    const callerSessionId = c.get('sessionId');
    const body = await c.req.json().catch(() => null);
    const parsed = CreateUserSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '账号参数有误' }, 400);
    }

    const exists = db.select({ id: users.id }).from(users).where(eq(users.username, parsed.data.username)).get();
    if (exists) {
      return c.json({ error: '该账号名已存在，请更换' }, 409);
    }

    let passwordHash = '';
    try {
      passwordHash = await hashPasswordAsync(parsed.data.password);
    } catch (err) {
      if (err instanceof KdfConcurrencyLimitError) {
        return c.json({ error: '当前安全校验繁忙，请稍后再试' }, 429);
      }
      throw err;
    }

    const now = new Date().toISOString();
    const id = generateId();
    const txRes = sqlite
      .transaction(() => {
        const authCheck = verifyLiveAdminSessionInTx(currentUser.id, callerSessionId);
        if (authCheck !== 'ok') {
          return { kind: authCheck } as const;
        }
        try {
          db.insert(users)
            .values({
              id,
              username: parsed.data.username,
              displayName: parsed.data.displayName,
              passwordHash,
              role: parsed.data.role,
              status: 'active',
              createdAt: now,
              updatedAt: now,
            })
            .run();
        } catch (err) {
          if (err instanceof Error && /UNIQUE/i.test(err.message)) {
            return { kind: 'dup_username' as const };
          }
          throw err;
        }
        const created = db.select().from(users).where(eq(users.id, id)).get();
        return { kind: 'ok' as const, created };
      })
      .immediate();

    if (txRes.kind === 'session_invalid') {
      clearSessionCookie(c);
      return c.json({ error: '登录已失效，请重新登录' }, 401);
    }
    if (txRes.kind === 'forbidden') {
      return c.json({ error: '仅管理员可执行此操作' }, 403);
    }
    if (txRes.kind === 'dup_username') {
      return c.json({ error: '该账号名已存在，请更换' }, 409);
    }
    return c.json({ user: txRes.created ? toUserDTO(txRes.created) : null }, 201);
  });

  app.patch('/users/:id', async (c) => {
    const targetId = c.req.param('id');
    const currentUser = c.get('currentUser');
    const callerSessionId = c.get('sessionId');
    const body = await c.req.json().catch(() => null);
    const parsed = UpdateUserSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '更新参数有误' }, 400);
    }

    if (targetId === currentUser.id) {
      if (parsed.data.status === 'disabled') {
        return c.json({ error: '不能停用当前登录的管理员账号' }, 400);
      }
      if (parsed.data.role && parsed.data.role !== 'admin') {
        return c.json({ error: '不能取消当前登录账号的管理员权限' }, 400);
      }
    }

    let nextPasswordHash: string | undefined;
    if (parsed.data.password) {
      try {
        nextPasswordHash = await hashPasswordAsync(parsed.data.password);
      } catch (err) {
        if (err instanceof KdfConcurrencyLimitError) {
          return c.json({ error: '当前安全校验繁忙，请稍后再试' }, 429);
        }
        throw err;
      }
    }

    const txRes = sqlite
      .transaction(() => {
        const authCheck = verifyLiveAdminSessionInTx(currentUser.id, callerSessionId);
        if (authCheck !== 'ok') {
          return { kind: authCheck } as const;
        }
        const existing = db.select().from(users).where(eq(users.id, targetId)).get();
        if (!existing) {
          return { kind: 'not_found' as const };
        }

        const updates: Partial<typeof users.$inferInsert> = {
          updatedAt: new Date().toISOString(),
        };
        if (parsed.data.displayName !== undefined) updates.displayName = parsed.data.displayName;
        if (parsed.data.role !== undefined) updates.role = parsed.data.role;
        if (parsed.data.status !== undefined) updates.status = parsed.data.status;
        if (nextPasswordHash) updates.passwordHash = nextPasswordHash;

        db.update(users).set(updates).where(eq(users.id, targetId)).run();
        if (
          parsed.data.status === 'disabled' ||
          nextPasswordHash ||
          (parsed.data.role && parsed.data.role !== existing.role)
        ) {
          revokeUserSessions(db, targetId);
        }

        if (parsed.data.status === 'disabled') {
          chatRunManager?.requestStopAllForUser(targetId);
          sqlite.prepare('DELETE FROM active_chat_streams WHERE user_id = ? AND session_id LIKE ?')
            .run(targetId, `${FREE_CHAT_LEASE_PREFIX}%`);
        }
        const updated = db.select().from(users).where(eq(users.id, targetId)).get();
        return { kind: 'ok' as const, updated };
      })
      .immediate();

    if (txRes.kind === 'session_invalid') {
      clearSessionCookie(c);
      return c.json({ error: '登录已失效，请重新登录' }, 401);
    }
    if (txRes.kind === 'forbidden') {
      return c.json({ error: '仅管理员可执行此操作' }, 403);
    }
    if (txRes.kind === 'not_found') {
      return c.json({ error: '用户不存在' }, 404);
    }
    if (parsed.data.status === 'disabled') abortUserFreeChats?.(targetId);
    return c.json({ user: txRes.updated ? toUserDTO(txRes.updated) : null });
  });

  // ===== 模型通道（中转站/官方）管理 =====
  app.get('/providers', async (c) => {
    const rows = db.select().from(modelProviders).orderBy(asc(modelProviders.createdAt)).all();
    return c.json({ providers: rows.map(toProviderDTO) });
  });

  app.post('/providers', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = CreateProviderSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '通道参数有误' }, 400);
    }

    const headersObj = parseCustomHeaders(parsed.data.customHeadersJson);
    const headerNames = Object.keys(headersObj);
    const customHeadersEncrypted =
      headerNames.length > 0 ? encryptSecret(JSON.stringify(headersObj), config.appSecret) : '';

    const now = new Date().toISOString();
    const id = generateId();
    db.insert(modelProviders)
      .values({
        id,
        name: parsed.data.name,
        protocol: parsed.data.protocol,
        baseUrl: parsed.data.baseUrl.replace(/\/+$/, ''),
        apiKeyEncrypted: encryptSecret(parsed.data.apiKey, config.appSecret),
        customHeadersEncrypted,
        customHeaderNamesJson: JSON.stringify(headerNames),
        enabled: parsed.data.enabled,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const created = db.select().from(modelProviders).where(eq(modelProviders.id, id)).get();
    return c.json({ provider: created ? toProviderDTO(created) : null }, 201);
  });

  app.patch('/providers/:id', async (c) => {
    const id = c.req.param('id');
    // 先异步解析请求体，再在同一写事务中原子读取当前行、判断换址并只写显式传入字段
    const body = await c.req.json().catch(() => null);
    const parsed = UpdateProviderSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '通道更新参数有误' }, 400);
    }

    const txRes = sqlite.transaction(() => {
      const existing = db.select().from(modelProviders).where(eq(modelProviders.id, id)).get();
      if (!existing) return { kind: 'not_found' as const };

      const nextBaseUrl =
        parsed.data.baseUrl !== undefined
          ? parsed.data.baseUrl.replace(/\/+$/, '')
          : existing.baseUrl;
      const urlChanged = parsed.data.baseUrl !== undefined && nextBaseUrl !== existing.baseUrl;

      // 更换接口地址时强制重新填写密钥，且不得把已存的加密认证请求头发送到新地址
      if (urlChanged && !parsed.data.apiKey) {
        return { kind: 'need_key' as const };
      }

      const updates: Partial<typeof modelProviders.$inferInsert> = {
        updatedAt: new Date().toISOString(),
      };
      if (parsed.data.baseUrl !== undefined) updates.baseUrl = nextBaseUrl;
      if (parsed.data.name !== undefined) updates.name = parsed.data.name;
      if (parsed.data.protocol !== undefined) updates.protocol = parsed.data.protocol;
      if (parsed.data.enabled !== undefined) updates.enabled = parsed.data.enabled;
      if (parsed.data.apiKey) {
        updates.apiKeyEncrypted = encryptSecret(parsed.data.apiKey, config.appSecret);
      }
      if (parsed.data.clearCustomHeaders) {
        updates.customHeadersEncrypted = '';
        updates.customHeaderNamesJson = '[]';
      } else if (parsed.data.customHeadersJson !== undefined) {
        const headersObj = parseCustomHeaders(parsed.data.customHeadersJson);
        const headerNames = Object.keys(headersObj);
        updates.customHeadersEncrypted =
          headerNames.length > 0 ? encryptSecret(JSON.stringify(headersObj), config.appSecret) : '';
        updates.customHeaderNamesJson = JSON.stringify(headerNames);
      } else if (urlChanged && existing.customHeadersEncrypted) {
        updates.customHeadersEncrypted = '';
        updates.customHeaderNamesJson = '[]';
      }

      db.update(modelProviders).set(updates).where(eq(modelProviders.id, id)).run();
      const updated = db.select().from(modelProviders).where(eq(modelProviders.id, id)).get();
      return { kind: 'ok' as const, updated };
    }).immediate();

    if (txRes.kind === 'not_found') return c.json({ error: '模型通道不存在' }, 404);
    if (txRes.kind === 'need_key') {
      return c.json({ error: '更换接口地址时必须重新填写 API Key' }, 400);
    }
    return c.json({ provider: txRes.updated ? toProviderDTO(txRes.updated) : null });
  });

  app.delete('/providers/:id', async (c) => {
    const id = c.req.param('id');
    db.delete(modelProviders).where(eq(modelProviders.id, id)).run();
    return c.json({ ok: true });
  });

  app.post('/providers/:id/test', async (c) => {
    const id = c.req.param('id');
    const existing = db.select().from(modelProviders).where(eq(modelProviders.id, id)).get();
    if (!existing) {
      return c.json({ error: '模型通道不存在' }, 404);
    }

    const body = await c.req.json().catch(() => ({}));
    const parsed = TestProviderSchema.safeParse(body);
    const apiKey = decryptSecret(existing.apiKeyEncrypted, config.appSecret);
    const customHeaders = decryptCustomHeaders(existing.customHeadersEncrypted, config.appSecret);

    const result = await testProviderConnection({
      protocol: existing.protocol as ModelProviderDTO['protocol'],
      baseUrl: existing.baseUrl,
      apiKey,
      customHeaders,
      modelId: parsed.success ? parsed.data.modelId : undefined,
      reasoningFormat: parsed.success ? parsed.data.reasoningFormat : 'auto',
    });

    return c.json({ result });
  });

  // ===== 模型配置管理 =====
  app.get('/models', async (c) => {
    const providerRows = db.select().from(modelProviders).all();
    const providerMap = new Map(providerRows.map((p) => [p.id, p]));
    const rows = db
      .select()
      .from(modelConfigs)
      .orderBy(asc(modelConfigs.sortOrder), asc(modelConfigs.createdAt))
      .all();

    return c.json({
      models: rows.map((r) => toModelConfigDTO(r, providerMap.get(r.providerId))),
    });
  });

  app.post('/models', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = CreateModelSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '模型配置有误' }, 400);
    }
    if (parsed.data.maxOutputTokens >= parsed.data.contextLimit) {
      return c.json({ error: '单次最大输出必须小于模型上下文上限' }, 400);
    }

    const provider = db
      .select()
      .from(modelProviders)
      .where(eq(modelProviders.id, parsed.data.providerId))
      .get();
    if (!provider) {
      return c.json({ error: '所选模型通道不存在' }, 404);
    }

    const now = new Date().toISOString();
    const id = generateId();
    sqlite.transaction(() => {
      if (parsed.data.isDefaultChat) {
        db.update(modelConfigs).set({ isDefaultChat: false }).run();
      }
      if (parsed.data.isDefaultMemory) {
        db.update(modelConfigs).set({ isDefaultMemory: false }).run();
      }
      db.insert(modelConfigs)
        .values({
          id,
          ...parsed.data,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    })();

    const created = db.select().from(modelConfigs).where(eq(modelConfigs.id, id)).get();
    return c.json({ model: created ? toModelConfigDTO(created, provider) : null }, 201);
  });

  app.patch('/models/:id', async (c) => {
    const id = c.req.param('id');
    const existing = db.select().from(modelConfigs).where(eq(modelConfigs.id, id)).get();
    if (!existing) {
      return c.json({ error: '模型配置不存在' }, 404);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = UpdateModelSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '模型更新参数有误' }, 400);
    }

    const nextContext = parsed.data.contextLimit ?? existing.contextLimit;
    const nextMaxOut = parsed.data.maxOutputTokens ?? existing.maxOutputTokens;
    if (nextMaxOut >= nextContext) {
      return c.json({ error: '单次最大输出必须小于模型上下文上限' }, 400);
    }

    sqlite.transaction(() => {
      if (parsed.data.isDefaultChat) {
        db.update(modelConfigs).set({ isDefaultChat: false }).run();
      }
      if (parsed.data.isDefaultMemory) {
        db.update(modelConfigs).set({ isDefaultMemory: false }).run();
      }
      db.update(modelConfigs)
        .set({
          ...parsed.data,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(modelConfigs.id, id))
        .run();
    })();

    const updated = db.select().from(modelConfigs).where(eq(modelConfigs.id, id)).get();
    const provider = updated
      ? db.select().from(modelProviders).where(eq(modelProviders.id, updated.providerId)).get()
      : undefined;
    return c.json({ model: updated ? toModelConfigDTO(updated, provider) : null });
  });

  app.delete('/models/:id', async (c) => {
    const id = c.req.param('id');
    db.delete(modelConfigs).where(eq(modelConfigs.id, id)).run();
    return c.json({ ok: true });
  });

  // ===== 外部交稿对接预留配置 =====
  app.get('/submission-webhook', async (c) => {
    const urlRow = db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, 'submission_webhook_url'))
      .get();
    const secretRow = db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, 'submission_webhook_secret'))
      .get();
    const enabledRow = db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, 'submission_webhook_enabled'))
      .get();

    const result: SubmissionWebhookConfigDTO = {
      webhookUrl: urlRow?.value || '',
      hasWebhookSecret: Boolean(secretRow?.value),
      enabled: enabledRow?.value === 'true',
    };
    return c.json({ config: result });
  });

  app.put('/submission-webhook', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = UpdateWebhookSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '交稿对接配置有误' }, 400);
    }

    if (parsed.data.enabled) {
      try {
        const u = new URL(parsed.data.webhookUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          return c.json({ error: '外部接收地址必须使用 http 或 https 协议' }, 400);
        }
      } catch {
        return c.json({ error: '启用外部交稿推送时，请填写合法的接收地址' }, 400);
      }
      const existingSecret = db
        .select()
        .from(systemSettings)
        .where(eq(systemSettings.key, 'submission_webhook_secret'))
        .get();
      if (!parsed.data.webhookSecret && !existingSecret?.value) {
        return c.json({ error: '启用外部交稿推送时，请设置签名密钥以保障回调安全' }, 400);
      }
    }

    const now = new Date().toISOString();
    const upsert = (key: string, value: string) => {
      db.insert(systemSettings)
        .values({ key, value, updatedAt: now })
        .onConflictDoUpdate({
          target: systemSettings.key,
          set: { value, updatedAt: now },
        })
        .run();
    };

    sqlite.transaction(() => {
      upsert('submission_webhook_url', parsed.data.webhookUrl);
      upsert('submission_webhook_enabled', parsed.data.enabled ? 'true' : 'false');
      if (parsed.data.webhookSecret) {
        upsert(
          'submission_webhook_secret',
          encryptSecret(parsed.data.webhookSecret, config.appSecret),
        );
      }
    })();

    const secretRow = db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, 'submission_webhook_secret'))
      .get();

    return c.json({
      config: {
        webhookUrl: parsed.data.webhookUrl,
        hasWebhookSecret: Boolean(secretRow?.value),
        enabled: parsed.data.enabled,
      } satisfies SubmissionWebhookConfigDTO,
    });
  });

  // ===== 专门封面生图接口配置（支持主力 + 备用双通道自动切换） =====
  app.get('/image-config', async (c) => {
    return c.json({ config: readImageGenConfig(db) });
  });

  app.put('/image-config', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = UpdateImageGenSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '封面生图配置有误' }, 400);
    }

    const { stored: existing, primaryKeyEnc, fallbackKeyEnc } = readStoredImageConfig(db);
    const effectivePrevPrimaryKey = parsed.data.swapCustomKeys ? fallbackKeyEnc : primaryKeyEnc;
    const effectivePrevFallbackKey = parsed.data.swapCustomKeys ? primaryKeyEnc : fallbackKeyEnc;
    const prevPrimaryBase = parsed.data.swapCustomKeys
      ? existing.fallback.baseUrl
      : existing.primary.baseUrl;
    const prevFallbackBase = parsed.data.swapCustomKeys
      ? existing.primary.baseUrl
      : existing.fallback.baseUrl;

    const validateSlot = (
      label: string,
      slotInput: z.infer<typeof ImageGenSlotInputSchema>,
      required: boolean,
      prevBase: string,
      prevKeyEnc: string,
    ): { ok: true; cleanBaseUrl: string; providerId: string | null } | { ok: false; error: string } => {
      const providerId = slotInput.providerId || null;
      const cleanBaseUrl = slotInput.baseUrl.replace(/\/+$/, '');

      if (providerId) {
        const prov = db.select().from(modelProviders).where(eq(modelProviders.id, providerId)).get();
        if (!prov) return { ok: false, error: `${label}所选 API 通道不存在` };
        if (required && !slotInput.modelId) {
          return { ok: false, error: `请填写${label}的生图模型 ID` };
        }
        return { ok: true, cleanBaseUrl: prov.baseUrl.replace(/\/+$/, ''), providerId: prov.id };
      }

      if (cleanBaseUrl) {
        try {
          const u = new URL(cleanBaseUrl);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            return { ok: false, error: `${label}接口地址必须使用 http 或 https 协议` };
          }
        } catch {
          return { ok: false, error: `请填写合法的${label}接口地址（含 http/https）` };
        }
      }

      const urlChanged = Boolean(prevBase && cleanBaseUrl && prevBase !== cleanBaseUrl);
      if (urlChanged && prevKeyEnc && !slotInput.apiKey) {
        return { ok: false, error: `更换${label}接口地址时请重新填写 API Key` };
      }

      if (required) {
        if (!cleanBaseUrl) return { ok: false, error: `请填写${label}接口地址或选择已有通道` };
        if (!slotInput.modelId) return { ok: false, error: `请填写${label}生图模型 ID` };
        if (!slotInput.apiKey && !prevKeyEnc) {
          return { ok: false, error: `请填写${label}生图 API Key` };
        }
      }

      return { ok: true, cleanBaseUrl, providerId: null };
    };

    const pCheck = validateSlot(
      '主力生图',
      parsed.data.primary,
      parsed.data.enabled,
      prevPrimaryBase,
      effectivePrevPrimaryKey,
    );
    if (!pCheck.ok) return c.json({ error: pCheck.error }, 400);

    const fCheck = validateSlot(
      '备用生图',
      parsed.data.fallback,
      parsed.data.enabled && parsed.data.fallbackEnabled,
      prevFallbackBase,
      effectivePrevFallbackKey,
    );
    if (!fCheck.ok) return c.json({ error: fCheck.error }, 400);

    const nextConfig: StoredImageConfig = {
      enabled: parsed.data.enabled,
      autoGenerateOnOutline: false,
      primary: {
        providerId: pCheck.providerId,
        protocol: parsed.data.primary.protocol,
        baseUrl: pCheck.providerId ? '' : pCheck.cleanBaseUrl,
        modelId: parsed.data.primary.modelId,
        size: parsed.data.primary.size || '1024x1536',
      },
      fallbackEnabled: parsed.data.fallbackEnabled,
      fallback: {
        providerId: fCheck.providerId,
        protocol: parsed.data.fallback.protocol,
        baseUrl: fCheck.providerId ? '' : fCheck.cleanBaseUrl,
        modelId: parsed.data.fallback.modelId,
        size: parsed.data.fallback.size || '1140x1472',
      },
    };

    const now = new Date().toISOString();
    const upsert = (key: string, value: string) => {
      db.insert(systemSettings)
        .values({ key, value, updatedAt: now })
        .onConflictDoUpdate({
          target: systemSettings.key,
          set: { value, updatedAt: now },
        })
        .run();
    };

    sqlite.transaction(() => {
      upsert(IMAGE_GEN_SETTINGS_KEYS.configJson, JSON.stringify(nextConfig));
      if (parsed.data.primary.apiKey) {
        upsert(
          IMAGE_GEN_SETTINGS_KEYS.primaryApiKey,
          encryptSecret(parsed.data.primary.apiKey, config.appSecret),
        );
      } else if (parsed.data.swapCustomKeys) {
        upsert(IMAGE_GEN_SETTINGS_KEYS.primaryApiKey, effectivePrevPrimaryKey);
      }
      if (parsed.data.fallback.apiKey) {
        upsert(
          IMAGE_GEN_SETTINGS_KEYS.fallbackApiKey,
          encryptSecret(parsed.data.fallback.apiKey, config.appSecret),
        );
      } else if (parsed.data.swapCustomKeys) {
        upsert(IMAGE_GEN_SETTINGS_KEYS.fallbackApiKey, effectivePrevFallbackKey);
      }
    })();

    return c.json({ config: readImageGenConfig(db) satisfies ImageGenConfigDTO });
  });

  app.post('/image-config/test', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = TestImageGenSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: '测试参数有误' }, 400);
    }

    const slotName = parsed.data.slot;
    const { stored, primaryKeyEnc, fallbackKeyEnc } = readStoredImageConfig(db);
    const savedSlot = slotName === 'primary' ? stored.primary : stored.fallback;
    const savedCustomKeyEnc = slotName === 'primary' ? primaryKeyEnc : fallbackKeyEnc;

    const providerId =
      parsed.data.providerId !== undefined ? parsed.data.providerId : savedSlot.providerId;
    const protocol = parsed.data.protocol ?? savedSlot.protocol;
    const modelId = (parsed.data.modelId ?? savedSlot.modelId).trim();
    const size = (parsed.data.size ?? savedSlot.size).trim() || '1024x1536';

    if (!modelId) {
      return c.json({ error: '请先填写生图模型 ID' }, 400);
    }

    let baseUrl = '';
    let apiKey = '';
    let customHeaders: Record<string, string> = {};
    let label = modelId;

    if (providerId) {
      const prov = db.select().from(modelProviders).where(eq(modelProviders.id, providerId)).get();
      if (!prov) return c.json({ error: '所选 API 通道不存在' }, 404);
      baseUrl = prov.baseUrl.replace(/\/+$/, '');
      apiKey = decryptSecret(prov.apiKeyEncrypted, config.appSecret);
      customHeaders = decryptCustomHeaders(prov.customHeadersEncrypted, config.appSecret);
      label = `${prov.name} / ${modelId}`;
    } else {
      baseUrl = (parsed.data.baseUrl ?? savedSlot.baseUrl).trim().replace(/\/+$/, '');
      if (!baseUrl) {
        return c.json({ error: '请先填写生图接口地址或选择已有通道' }, 400);
      }
      try {
        const u = new URL(baseUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          return c.json({ error: '生图接口地址必须使用 http 或 https 协议' }, 400);
        }
      } catch {
        return c.json({ error: '请填写合法的生图接口地址' }, 400);
      }
      apiKey = parsed.data.apiKey?.trim() || '';
      if (!apiKey) {
        if (savedCustomKeyEnc && savedSlot.baseUrl === baseUrl) {
          apiKey = decryptSecret(savedCustomKeyEnc, config.appSecret);
        } else {
          return c.json({ error: '请填写生图 API Key 后再测试' }, 400);
        }
      }
    }

    const runtime: ImageSlotRuntime = {
      slot: slotName,
      label,
      protocol,
      baseUrl,
      apiKey,
      customHeaders,
      modelId,
      size,
    };

    const result = await testImageSlot(runtime);
    return c.json({ result });
  });

  // ===== 独立正文工具全站默认设置（模型默认优先 Gemini4hy + 5 项默认提示词） =====
  app.get('/editor-ai-settings', async (c) => {
    return c.json({ settings: getGlobalEditorAiSettings(db) });
  });

  app.put('/editor-ai-settings', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = UpdateEditorAiSettingsSchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message || '正文工具默认配置有误' }, 400);
    }
    const settings = saveGlobalEditorAiSettings(db, parsed.data);
    return c.json({ settings });
  });

  return app;
}
