import path from 'node:path';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { isTrustedGatewayRequest, loadConfig, type AppConfig } from './config.js';
import { openDatabase, type DatabaseContext } from './db/index.js';
import { initializeDatabase, reconcileInterruptedSubmissions } from './db/init.js';
import { BodyTooLargeError, createApiBodyLimitMiddleware } from './lib/body-limit.js';
import { createApiCompressionMiddleware } from './lib/compress.js';
import { MemoryJobRunner } from './lib/memory.js';
import { TrendsService, type TrendsServiceOptions } from './lib/trends-service.js';
import { GracefulDrainController } from './lib/drain.js';
import { ChatRunManager, type ChatRunTimeoutOptions } from './lib/chat-runs.js';
import { RuntimeLeaseManager } from './lib/runtime-lease.js';
import { StaticAssetCache, type StaticAssetCacheOptions } from './lib/static-cache.js';
import { createVersionInfoProvider, type VersionInfoProvider } from './lib/version.js';
import { createAuthRoutes } from './routes/auth.js';
import { createAdminRoutes, createPublicModelsRoute } from './routes/admin.js';
import { createSkillsRoutes } from './routes/skills.js';
import { createTrendsRoutes } from './routes/trends.js';
import { createWorksRoutes } from './routes/works.js';
import { createChatRoutes } from './routes/chat.js';
import { abortUserFreeChats, createFreeChatRoutes } from './routes/free-chat.js';
import type { WebSearchOptions } from './lib/web-search.js';
import { createEditorAiRoutes, type EditorAiTimeoutOptions } from './routes/editor-ai.js';
import { createMemoryRoutes } from './routes/memory.js';
import { createSubmissionsRoutes } from './routes/submissions.js';

export interface AppInstance {
  app: Hono;
  config: AppConfig;
  dbCtx: DatabaseContext;
  memoryRunner: MemoryJobRunner;
  trendsService: TrendsService;
  drainController: GracefulDrainController;
  leaseManager: RuntimeLeaseManager;
  chatRunManager: ChatRunManager;
  versionProvider: VersionInfoProvider;
  staticCache: StaticAssetCache;
  beginDrain: () => void;
  close: () => void;
}

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SAFE_HOST_RE = /^[a-z0-9.-]+(:\d{1,5})?$|^\[[0-9a-f:]+\](:\d{1,5})?$/i;

function normalizeIp(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim().toLowerCase();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

function parseTrustedForwardedOrigin(
  protoRaw: string | undefined,
  hostRaw: string | undefined,
): string | null {
  const proto = protoRaw?.split(',')[0]?.trim().toLowerCase();
  const host = hostRaw?.split(',')[0]?.trim().toLowerCase();
  if ((proto !== 'http' && proto !== 'https') || !host || !SAFE_HOST_RE.test(host)) {
    return null;
  }
  return `${proto}://${host}`;
}

function buildDirectLocalOrigins(config: AppConfig, localAddress?: string, localPort?: number): Set<string> {
  const origins = new Set<string>();
  const ports = new Set<number>([config.port]);
  if (localPort && localPort > 0) ports.add(localPort);

  for (const p of ports) {
    origins.add(`http://127.0.0.1:${p}`);
    origins.add(`http://localhost:${p}`);
    if (config.host && config.host !== '0.0.0.0' && config.host !== '::') {
      origins.add(`http://${config.host}:${p}`);
    }
    const normLocal = normalizeIp(localAddress);
    if (normLocal && normLocal !== '0.0.0.0' && normLocal !== '::') {
      const hostPart = normLocal.includes(':') ? `[${normLocal}]` : normLocal;
      origins.add(`http://${hostPart}:${p}`);
    }
  }
  return origins;
}

export function createApp(
  configOverrides: Partial<AppConfig> = {},
  options: {
    startMemoryWorker?: boolean;
    startTrendsWorker?: boolean;
    trendsOptions?: TrendsServiceOptions;
    webSearchOptions?: WebSearchOptions;
    editorAiTimeouts?: EditorAiTimeoutOptions;
    chatRunTimeouts?: ChatRunTimeoutOptions;
    staticCacheOptions?: Partial<
      Pick<
        StaticAssetCacheOptions,
        'maxFileBytes' | 'distMaxTotalBytes' | 'legacyMaxTotalBytes' | 'precompressConcurrency'
      >
    >;
    /** 快速重启场景下延迟补跑一次交稿对账（毫秒），默认 65 秒（覆盖心跳租约与无主宽限期） */
    submissionReconcileDelayMs?: number;
  } = {},
): AppInstance {
  const config = loadConfig(configOverrides);
  const dbCtx = openDatabase(config.dbPath);
  initializeDatabase(dbCtx.sqlite, dbCtx.db, config);

  const drainController = new GracefulDrainController();
  const leaseManager = new RuntimeLeaseManager(dbCtx.sqlite);
  leaseManager.start();
  const chatRunManager = new ChatRunManager(
    dbCtx.db, dbCtx.sqlite, leaseManager, drainController, options.chatRunTimeouts,
  );
  chatRunManager.reconcileStaleRuns();

  const memoryRunner = new MemoryJobRunner(dbCtx.sqlite, dbCtx.db, config, {
    ownerInstanceId: leaseManager.instanceId,
    leaseManager,
    drainController,
  });
  if (options.startMemoryWorker !== false) {
    memoryRunner.start();
  }

  const trendsService = new TrendsService(dbCtx.sqlite, options.trendsOptions);
  const shouldStartTrends =
    options.startTrendsWorker ?? options.startMemoryWorker !== false;
  if (shouldStartTrends) {
    trendsService.start();
  }

  const versionProvider = createVersionInfoProvider(config);
  const staticCache = new StaticAssetCache({
    distRoot: path.resolve(config.webDistDir),
    legacyAssetsRoot: path.resolve(config.legacyAssetsDir),
    isProduction: config.isProduction,
    ...options.staticCacheOptions,
  });

  const app = new Hono();

  // 全局异常兜底：透传 Hono HTTPException，统一拦截 BodyTooLargeError，对未知异常脱敏记录
  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return err.getResponse();
    }
    if (err instanceof BodyTooLargeError) {
      return c.json({ error: err.message }, 413);
    }
    console.error(
      `[落笔成章] 未处理异常 ${c.req.method} ${c.req.path}:`,
      err instanceof Error ? `${err.name}: ${err.message}` : 'UnknownError',
    );
    return c.json({ error: '服务内部异常，请稍后重试' }, 500);
  });

  // 全局请求追踪、版本响应头注入与平滑下线连接提示
  app.use('*', async (c, next) => {
    const isHealthPath = c.req.path === '/api/health';
    if (!isHealthPath) {
      drainController.trackRequestStart();
    }
    try {
      await next();
      if (c.req.path.startsWith('/api/')) {
        const ver = versionProvider.getVersionInfo();
        c.header('X-App-Version', ver.version);
        c.header('X-App-Build-Id', ver.buildId);
      }
      if (drainController.isDraining()) {
        c.header('Connection', 'close');
      }
    } finally {
      if (!isHealthPath) {
        drainController.trackRequestEnd();
      }
    }
  });

  // 合并 PUBLIC_ORIGIN 与受控网关来源 LUOBI_GATEWAY_ORIGINS（精确 origin 白名单，统一小写去尾部 /）
  const staticApprovedOrigins = new Set(
    [...config.publicOrigins, ...(config.gatewayOrigins ?? [])]
      .map((origin) => origin.trim().replace(/\/+$/, '').toLowerCase())
      .filter(Boolean),
  );

  // 开发模式或显式配置来源时启用安全 CORS（允许携带 Cookie）
  app.use(
    '/api/*',
    cors({
      origin: (origin) => {
        if (!origin) return origin;
        if (!config.isProduction && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
          return origin;
        }
        const normalized = origin.trim().replace(/\/+$/, '').toLowerCase();
        if (staticApprovedOrigins.has(normalized)) {
          return origin;
        }
        return '';
      },
      credentials: true,
      exposeHeaders: ['X-App-Version', 'X-App-Build-Id'],
    }),
  );

  // 生产环境浏览器写请求 Origin 校验（放行带 HMAC 验签的外部交稿回调）
  // 严格门禁：
  // 1. 批准来源仅包含 PUBLIC_ORIGIN + LUOBI_GATEWAY_ORIGINS + 应用槽自身本地监听地址；
  // 2. 彻底禁止将未经批准的客户端 Host 或 X-Forwarded-Host 当放行依据；
  // 3. 仅当 isTrustedGatewayRequest 为真时才读取网关转发的 proto+host，且该转发来源也必须命中批准集合。
  app.use('/api/*', async (c, next) => {
    if (
      config.isProduction &&
      STATE_CHANGING_METHODS.has(c.req.method.toUpperCase()) &&
      c.req.path !== '/api/submissions/callback'
    ) {
      const origin = c.req.header('origin');
      if (origin) {
        const normalizedOrigin = origin.trim().replace(/\/+$/, '').toLowerCase();
        const incoming = (
          c.env as
            | {
                incoming?: {
                  socket?: { remoteAddress?: string; localAddress?: string; localPort?: number };
                };
              }
            | undefined
        )?.incoming;

        const approvedOrigins = new Set<string>(staticApprovedOrigins);
        for (const localOrigin of buildDirectLocalOrigins(
          config,
          incoming?.socket?.localAddress,
          incoming?.socket?.localPort,
        )) {
          approvedOrigins.add(localOrigin.toLowerCase());
        }

        let isAllowed = approvedOrigins.has(normalizedOrigin);

        if (isAllowed && isTrustedGatewayRequest(incoming, config)) {
          const rawXfProto = c.req.header('x-forwarded-proto');
          const rawXfHost = c.req.header('x-forwarded-host');
          if (rawXfProto || rawXfHost) {
            const forwardedOrigin = parseTrustedForwardedOrigin(rawXfProto, rawXfHost);
            // 开启可信网关头时，网关转发来的 proto+host 必须合法且落在批准来源集合内
            if (!forwardedOrigin || !approvedOrigins.has(forwardedOrigin)) {
              isAllowed = false;
            }
          }
        }

        if (!isAllowed) {
          return c.json({ error: '请求来源未被允许' }, 403);
        }
      }
    }
    await next();
  });

  // 精确分级请求体限流矩阵（位于 CORS 与 Origin 校验之后、业务路由读体之前）
  app.use('/api/*', createApiBodyLimitMiddleware(config));

  // 动态 API 响应压缩（绝对跳过 SSE、下载、Range 与未知流）
  app.use('/api/*', createApiCompressionMiddleware());

  // 健康检查（平滑下线期间返回 503，方便网关与发布脚本将新流量切至新槽位）
  app.get('/api/health', (c) => {
    const ver = versionProvider.getVersionInfo();
    const drain = drainController.getSnapshot();
    const ok = !drain.draining;
    c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    return c.json(
      {
        ok,
        draining: drain.draining,
        activeStreams: drain.activeStreams,
        app: '落笔成章',
        assistant: '小豹',
        version: ver.version,
        displayVersion: ver.displayVersion,
        buildId: ver.buildId,
        time: new Date().toISOString(),
      },
      ok ? 200 : 503,
    );
  });

  // 公开版本信息接口（前端定时静默核对新版本用，绝不缓存）
  app.get('/api/version', (c) => {
    c.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    return c.json(versionProvider.getVersionInfo());
  });

  // 业务路由注册
  app.route('/api/auth', createAuthRoutes(dbCtx.db, dbCtx.sqlite, config));
  app.route('/api/admin', createAdminRoutes(
    dbCtx.db, dbCtx.sqlite, config, chatRunManager, abortUserFreeChats, options.webSearchOptions,
  ));
  app.route('/api/models', createPublicModelsRoute(dbCtx.db));
  app.route('/api/skills', createSkillsRoutes(dbCtx.db));
  app.route('/api/trends', createTrendsRoutes(dbCtx.db, config, trendsService));
  app.route('/api/works', createWorksRoutes(dbCtx.db, dbCtx.sqlite, config, memoryRunner, chatRunManager, drainController));
  app.route('/api/chat/free', createFreeChatRoutes(
    dbCtx.db, dbCtx.sqlite, config, drainController, leaseManager, trendsService, options.webSearchOptions,
  ));
  app.route(
    '/api/chat',
    createChatRoutes(
      dbCtx.db,
      dbCtx.sqlite,
      config,
      drainController,
      leaseManager,
      memoryRunner,
      trendsService,
      chatRunManager,
    ),
  );
  app.route(
    '/api/editor-ai',
    createEditorAiRoutes(
      dbCtx.db,
      dbCtx.sqlite,
      config,
      drainController,
      leaseManager,
      options.editorAiTimeouts,
    ),
  );
  app.route('/api/memory', createMemoryRoutes(dbCtx.db, dbCtx.sqlite, memoryRunner));
  app.route(
    '/api/submissions',
    createSubmissionsRoutes(dbCtx.db, dbCtx.sqlite, config, leaseManager.instanceId, drainController),
  );

  // 未命中的 API 统一返回 JSON 404
  app.all('/api/*', (c) => c.json({ error: '接口不存在' }, 404));

  // 生产单进程静态资源托管（全内存预压缩缓存 + 表示级强 ETag/304 + realpath 边界 + legacy 16M LRU 回退）
  app.on(['GET', 'HEAD'], '*', async (c) => {
    const resp = await staticCache.serveRequest(c.req.raw, c.req.path);
    if (resp) return resp;
    return c.notFound();
  });

  // 快速自动重启（如 3 秒）时，崩溃旧实例的心跳租约或无主 pushing 宽限期可能尚未到期；
  // 启动后额外安排一次延迟复核对账（仍按最新活跃心跳判断，绝不干扰活跃槽位）
  const reconcileDelayMs = options.submissionReconcileDelayMs ?? 65_000;
  let delayedSubmissionReconcileTimer: ReturnType<typeof setTimeout> | null = null;
  if (reconcileDelayMs > 0) {
    delayedSubmissionReconcileTimer = setTimeout(() => {
      delayedSubmissionReconcileTimer = null;
      try {
        reconcileInterruptedSubmissions(dbCtx.sqlite, config.exportsDir);
      } catch (err) {
        console.warn('[延迟交稿对账失败]', err);
      }
    }, reconcileDelayMs);
    delayedSubmissionReconcileTimer.unref?.();
  }

  const beginDrain = () => {
    drainController.beginDrain();
    trendsService.stop();
    memoryRunner.stop();
  };

  return {
    app,
    config,
    dbCtx,
    memoryRunner,
    trendsService,
    drainController,
    leaseManager,
    chatRunManager,
    versionProvider,
    staticCache,
    beginDrain,
    close: () => {
      if (delayedSubmissionReconcileTimer) {
        clearTimeout(delayedSubmissionReconcileTimer);
        delayedSubmissionReconcileTimer = null;
      }
      versionProvider.stop?.();
      trendsService.stop();
      memoryRunner.stop();
      chatRunManager.close();
      leaseManager.stopAndRelease();
      try {
        dbCtx.sqlite.pragma('wal_checkpoint(PASSIVE)');
      } catch {
        // 忽略关闭前 checkpoint 异常
      }
      dbCtx.close();
    },
  };
}
