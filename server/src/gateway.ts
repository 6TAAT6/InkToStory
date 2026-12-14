import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT } from './config.js';
import {
  isCompressibleContentType,
  matchesIfNoneMatch,
  negotiateEncoding,
  type ContentEncodingName,
} from './lib/static-cache.js';

export interface UpstreamTarget {
  host: string;
  port: number;
  slot?: string;
  version?: string;
  buildId?: string;
  updatedAt?: string;
}

export interface GatewayOptions {
  host: string;
  port: number;
  upstreamFile: string;
  defaultUpstream: UpstreamTarget;
  pollIntervalMs?: number;
  backlog?: number;
  /** 是否信任前置反向代理传入的转发头（默认 false，直连场景强制清洗全部外部代理头） */
  trustUpstreamProxy?: boolean;
  /** 当 trustUpstreamProxy=true 时，仅信任来自此白名单 IP 的转发头 */
  trustedProxyIps?: string[];
  /** 每上游连接池最大并发 socket 数（默认 256） */
  maxSockets?: number;
  /** 每上游连接池最大空闲保活 socket 数（默认 64） */
  maxFreeSockets?: number;
  /** 每上游显式最大在途 + 排队并发上限（默认 1024） */
  maxInflightPerUpstream?: number;
  /** 每上游请求排队最大等待时间（毫秒，默认 10000） */
  queueTimeoutMs?: number;
  /** 网关 /assets/* 内存缓存总字节上限（默认 32 MiB） */
  assetCacheMaxBytes?: number;
  /** 网关 /assets/* 内存缓存单条上限（默认 4 MiB） */
  assetCacheMaxItemBytes?: number;
  /** 网关 /assets/* 内存缓存最大条目数（默认 256） */
  assetCacheMaxEntries?: number;
  /** 网关关闭时等待活动流排空的上限毫秒数（默认 30000） */
  closeDrainTimeoutMs?: number;
}

export interface GatewayAssetCacheStats {
  entries: number;
  totalBytes: number;
  inflightBytes: number;
  hits: number;
  misses: number;
}

export interface GatewayHandle {
  server: http.Server;
  port: number;
  reloadUpstream: () => UpstreamTarget;
  getCurrentUpstream: () => UpstreamTarget;
  getAssetCacheStats: () => GatewayAssetCacheStats;
  close: () => Promise<void>;
}

const RETRYABLE_SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);
const FORWARDED_PROXY_HEADERS = new Set([
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-forwarded-host',
  'x-real-ip',
  'forwarded',
]);
const ALL_ASSET_ENCODINGS: ReadonlySet<ContentEncodingName> = new Set(['br', 'gzip', 'identity']);
const IDENTITY_ONLY_ENCODINGS: ReadonlySet<ContentEncodingName> = new Set(['identity']);

const DEFAULT_BACKLOG = 2048;
const DEFAULT_MAX_SOCKETS = 512;
const DEFAULT_MAX_FREE_SOCKETS = 128;
const DEFAULT_MAX_INFLIGHT = 1024;
const DEFAULT_QUEUE_TIMEOUT_MS = 10_000;
const DEFAULT_ASSET_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_ASSET_CACHE_MAX_ITEM_BYTES = 4 * 1024 * 1024;
const DEFAULT_ASSET_CACHE_MAX_ENTRIES = 256;
const DEFAULT_CLOSE_DRAIN_TIMEOUT_MS = 30_000;

function normalizeIp(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim().toLowerCase();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

function parseUpstreamJson(rawText: string): UpstreamTarget | null {
  try {
    const parsed = JSON.parse(rawText) as Partial<UpstreamTarget>;
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    const host =
      typeof parsed.host === 'string' && parsed.host.trim() ? parsed.host.trim() : '127.0.0.1';
    return {
      host,
      port,
      slot: typeof parsed.slot === 'string' ? parsed.slot : undefined,
      version: typeof parsed.version === 'string' ? parsed.version : undefined,
      buildId: typeof parsed.buildId === 'string' ? parsed.buildId : undefined,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
    };
  } catch {
    return null;
  }
}

function readUpstreamFileSync(filePath: string): UpstreamTarget | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return parseUpstreamJson(raw);
  } catch {
    return null;
  }
}

/** 从可信前置代理传入的 X-Forwarded-For 链中按右到左剥除白名单代理 IP，解析最靠近可信边界的真实客户端 IP */
function resolveTrustedClientIp(
  xffStr: string,
  remoteAddr: string,
  trustedProxySet: ReadonlySet<string>,
): string {
  const hops = xffStr
    .split(',')
    .map((part) => normalizeIp(part))
    .filter(Boolean);
  if (hops.length === 0) return remoteAddr;

  // 严格校验右侧可信链，跳过白名单代理，取第一个非代理且为合法 IP 的地址；遇到非法值立即回退 remoteAddr
  for (let i = hops.length - 1; i >= 0; i -= 1) {
    const hop = hops[i]!;
    if (net.isIP(hop) === 0) {
      return remoteAddr;
    }
    if (!trustedProxySet.has(hop)) {
      return hop;
    }
  }
  return remoteAddr;
}

function sanitizeForwardHeaders(
  req: http.IncomingMessage,
  trustUpstreamProxy: boolean,
  trustedProxySet: ReadonlySet<string>,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  const connectionTokens = new Set(
    String(req.headers.connection || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );

  const remoteAddr = normalizeIp(req.socket.remoteAddress);
  const isTrustedPeer = trustUpstreamProxy && remoteAddr !== '' && trustedProxySet.has(remoteAddr);

  for (const [rawKey, value] of Object.entries(req.headers)) {
    const key = rawKey.toLowerCase();
    if (value === undefined) continue;
    if (HOP_BY_HOP_HEADERS.has(key) || connectionTokens.has(key)) continue;
    if (!isTrustedPeer && FORWARDED_PROXY_HEADERS.has(key)) continue;
    headers[key] = value;
  }

  const socketProto = (req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http';

  if (isTrustedPeer) {
    if (remoteAddr) {
      const existingXff = headers['x-forwarded-for'];
      const xffStr = Array.isArray(existingXff) ? existingXff.join(', ') : String(existingXff || '');
      headers['x-forwarded-for'] = xffStr ? `${xffStr}, ${remoteAddr}` : remoteAddr;
      // 始终基于右到左剥除可信代理后的 XFF 覆写 x-real-ip，绝不轻信上游透传的客户端伪造 x-real-ip
      headers['x-real-ip'] = resolveTrustedClientIp(xffStr, remoteAddr, trustedProxySet);
    }
    const existingProto = String(headers['x-forwarded-proto'] || '')
      .split(',')[0]
      ?.trim()
      .toLowerCase();
    headers['x-forwarded-proto'] =
      existingProto === 'https' || existingProto === 'http' ? existingProto : socketProto;
    if (!headers['x-forwarded-host'] && req.headers.host) {
      headers['x-forwarded-host'] = req.headers.host;
    }
  } else {
    // 非受信任上游直连模式：强制清洗一切外部代理头，仅写入基于真实 socket 生成的干净值
    if (remoteAddr) {
      headers['x-real-ip'] = remoteAddr;
      headers['x-forwarded-for'] = remoteAddr;
    }
    headers['x-forwarded-proto'] = socketProto;
    if (req.headers.host) {
      headers['x-forwarded-host'] = req.headers.host;
    }
  }

  return headers;
}

function getUpstreamKey(target: UpstreamTarget): string {
  return `${target.host}:${target.port}`;
}

interface QueuedProxyTask {
  currentPool: UpstreamPool;
  run: (target: UpstreamTarget, pool: UpstreamPool, releasePoolSlot: () => void) => void;
  cancel: (reason: 'timeout' | 'closing' | 'overload') => void;
  timer: NodeJS.Timeout;
  settled: boolean;
}

interface UpstreamPool {
  key: string;
  target: UpstreamTarget;
  agent: http.Agent;
  activeCount: number;
  queue: QueuedProxyTask[];
  retired: boolean;
}

interface GatewayAssetEntry {
  bucketKey: string;
  body: Buffer;
  contentType: string;
  cacheControl: string;
  etag?: string;
  vary?: string;
  encoding: ContentEncodingName;
  compressible: boolean;
  size: number;
}

function parseActualContentEncoding(raw: string | string[] | undefined): ContentEncodingName | null {
  if (raw === undefined) return 'identity';
  const str = (Array.isArray(raw) ? raw.join(',') : raw).trim().toLowerCase();
  if (!str || str === 'identity') return 'identity';
  if (str === 'br') return 'br';
  if (str === 'gzip' || str === 'x-gzip') return 'gzip';
  return null;
}

function isCacheableVary(raw: string | string[] | undefined): boolean {
  if (raw === undefined) return true;
  const str = Array.isArray(raw) ? raw.join(',') : raw;
  const tokens = str
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  for (const t of tokens) {
    if (t !== 'accept-encoding') return false;
  }
  return true;
}

function hasVaryAcceptEncoding(vary: string | undefined): boolean {
  if (!vary) return false;
  return vary
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .includes('accept-encoding');
}

function isCacheableAssetResponseHeaders(
  statusCode: number | undefined,
  headers: http.IncomingHttpHeaders,
): { ok: true; actualEncoding: ContentEncodingName; cacheControl: string; contentType: string } | { ok: false } {
  if (statusCode !== 200) return { ok: false };
  if (headers['set-cookie']) return { ok: false };
  const ccRaw = Array.isArray(headers['cache-control'])
    ? headers['cache-control'].join(', ')
    : String(headers['cache-control'] || '');
  const ccLower = ccRaw.toLowerCase();
  if (
    !ccLower.includes('immutable') ||
    ccLower.includes('private') ||
    ccLower.includes('no-store') ||
    ccLower.includes('no-cache')
  ) {
    return { ok: false };
  }
  if (!isCacheableVary(headers.vary)) return { ok: false };
  const actualEncoding = parseActualContentEncoding(headers['content-encoding']);
  if (!actualEncoding) return { ok: false };
  const contentType = Array.isArray(headers['content-type'])
    ? headers['content-type'][0] || 'application/octet-stream'
    : headers['content-type'] || 'application/octet-stream';
  return { ok: true, actualEncoding, cacheControl: ccRaw, contentType };
}

function isAssetCacheEligibleRequest(req: http.IncomingMessage): string | null {
  if ((req.method || 'GET').toUpperCase() !== 'GET') return null;
  if (req.headers.range !== undefined || req.headers['if-range'] !== undefined) return null;
  const rawUrl = req.url || '/';
  // 带查询串的静态资源请求绕过网关缓存，防止外部用随机 query 污染/撑满资产缓存
  if (rawUrl.includes('?')) return null;
  if (!rawUrl.startsWith('/assets/')) return null;
  if (rawUrl.toLowerCase().endsWith('.map')) return null;
  return rawUrl;
}

function sendJsonResponse(
  res: http.ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(Buffer.byteLength(payload)),
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * 启动零依赖本地不停机切换网关：
 * - 固定监听对外主端口（显式 backlog: 2048）；
 * - 按单调 readSeq 代次后台异步刷新 active-upstream.json（热路径 0 fs syscall，100% 兼容 A→B→A 回切）；
 * - 按上游维护独立 Keep-Alive 连接池 + 显式排队并发上限与等待超时（超限 503，绝不截断旧流）；
 * - /assets/* immutable 零跳内存缓存严格按上游实际 Content-Encoding 分桶，杜绝旧槽 identity 污染 br 桶；
 * - 直连模式强制清洗外部伪造转发头；支持空闲快关与活动 SSE 平滑排空。
 */
export async function startGatewayServer(options: GatewayOptions): Promise<GatewayHandle> {
  const upstreamFile = path.resolve(options.upstreamFile);
  const trustUpstreamProxy = options.trustUpstreamProxy ?? false;
  const trustedProxySet = new Set(
    (options.trustedProxyIps ?? []).map((ip) => normalizeIp(ip)).filter(Boolean),
  );
  const maxSockets = Math.max(1, options.maxSockets ?? DEFAULT_MAX_SOCKETS);
  const maxFreeSockets = Math.max(1, Math.min(maxSockets, options.maxFreeSockets ?? DEFAULT_MAX_FREE_SOCKETS));
  const maxInflight = Math.max(1, options.maxInflightPerUpstream ?? DEFAULT_MAX_INFLIGHT);
  const maxActivePerUpstream = Math.min(maxSockets, maxInflight);
  const queueTimeoutMs = Math.max(10, options.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS);
  const assetCacheMaxBytes = Math.max(0, options.assetCacheMaxBytes ?? DEFAULT_ASSET_CACHE_MAX_BYTES);
  const assetCacheMaxItemBytes = Math.max(
    0,
    options.assetCacheMaxItemBytes ?? DEFAULT_ASSET_CACHE_MAX_ITEM_BYTES,
  );
  const assetCacheMaxEntries = Math.max(0, options.assetCacheMaxEntries ?? DEFAULT_ASSET_CACHE_MAX_ENTRIES);
  const closeDrainTimeoutMs = Math.max(50, options.closeDrainTimeoutMs ?? DEFAULT_CLOSE_DRAIN_TIMEOUT_MS);

  let currentUpstream: UpstreamTarget = readUpstreamFileSync(upstreamFile) ?? options.defaultUpstream;
  let latestReadSeq = 0;
  let closing = false;

  // 每上游独立 Agent 连接池与并发队列
  const upstreamPools = new Map<string, UpstreamPool>();

  const getOrCreatePool = (target: UpstreamTarget): UpstreamPool => {
    const key = getUpstreamKey(target);
    let pool = upstreamPools.get(key);
    if (!pool) {
      pool = {
        key,
        target,
        agent: new http.Agent({
          keepAlive: true,
          keepAliveMsecs: 15_000,
          maxSockets,
          maxFreeSockets,
          timeout: 15_000,
        }),
        activeCount: 0,
        queue: [],
        retired: false,
      };
      upstreamPools.set(key, pool);
    } else {
      pool.target = target;
      if (key === getUpstreamKey(currentUpstream)) {
        pool.retired = false;
      }
    }
    return pool;
  };

  const maybeCleanupPool = (pool: UpstreamPool) => {
    if (pool.retired && pool.activeCount === 0 && pool.queue.length === 0) {
      pool.agent.destroy();
      upstreamPools.delete(pool.key);
    }
  };

  // pumpPoolQueue 在此处通过引用前向声明，供切槽迁移后立即调度新池队列
  let pumpPoolQueueRef: (pool: UpstreamPool) => void = () => {};

  const retireOldPoolsAndMigrateQueue = (nextTarget: UpstreamTarget) => {
    const activeKey = getUpstreamKey(nextTarget);
    const nextPool = getOrCreatePool(nextTarget);
    nextPool.retired = false;

    for (const [key, oldPool] of upstreamPools.entries()) {
      if (key === activeKey) continue;
      oldPool.retired = true;

      // 将旧池队列中尚未真正发出上游请求的等待任务迁移至新活跃池（继承原剩余超时期限，绝不重发已发出请求）
      if (oldPool.queue.length > 0) {
        const pending = oldPool.queue.splice(0, oldPool.queue.length);
        for (const task of pending) {
          if (task.settled) continue;
          if (nextPool.activeCount + nextPool.queue.length >= maxInflight) {
            task.cancel('overload');
            continue;
          }
          task.currentPool = nextPool;
          nextPool.queue.push(task);
        }
      }

      maybeCleanupPool(oldPool);
    }

    if (nextPool.queue.length > 0) {
      pumpPoolQueueRef(nextPool);
    }
  };

  const applyUpstream = (next: UpstreamTarget) => {
    const changed =
      next.host !== currentUpstream.host ||
      next.port !== currentUpstream.port ||
      next.slot !== currentUpstream.slot;
    currentUpstream = next;
    if (changed) {
      retireOldPoolsAndMigrateQueue(next);
      console.log(
        `[落笔成章网关] 已平滑切换新流量至槽位 ${next.slot || '-'}（${next.host}:${next.port}，版本 ${next.version || '-'}）`,
      );
    }
  };

  // 按单调递增 readSeq 代次防乱序提交，绝不按 mtime 增减拒收，完整兼容 A→B→A（含 cp -p）回切
  const refreshUpstreamAsync = async (): Promise<UpstreamTarget> => {
    if (closing) return currentUpstream;
    const seq = ++latestReadSeq;
    try {
      const rawText = await fs.promises.readFile(upstreamFile, 'utf8');
      if (seq !== latestReadSeq || closing) {
        return currentUpstream;
      }
      const next = parseUpstreamJson(rawText);
      if (next) {
        applyUpstream(next);
      }
    } catch {
      // 文件不存在或原子替换瞬间读取失败时保持当前可用上游
    }
    return currentUpstream;
  };

  const reloadUpstreamSync = (): UpstreamTarget => {
    const seq = ++latestReadSeq;
    const next = readUpstreamFileSync(upstreamFile);
    if (next && seq === latestReadSeq) {
      applyUpstream(next);
    }
    return currentUpstream;
  };

  // 监听父目录感知原子 rename 替换 + 后台异步轮询兜底
  const upstreamDir = path.dirname(upstreamFile);
  const upstreamBase = path.basename(upstreamFile);
  let dirWatcher: fs.FSWatcher | null = null;
  try {
    if (fs.existsSync(upstreamDir)) {
      dirWatcher = fs.watch(upstreamDir, (_eventType, filename) => {
        if (!filename || String(filename) === upstreamBase) {
          void refreshUpstreamAsync();
        }
      });
      dirWatcher.on('error', () => {
        // 忽略目录监控瞬态异常，交由异步轮询兜底
      });
      dirWatcher.unref?.();
    }
  } catch {
    dirWatcher = null;
  }

  const pollTimer = setInterval(() => {
    void refreshUpstreamAsync();
  }, Math.max(100, options.pollIntervalMs ?? 500));
  pollTimer.unref();

  // 网关 /assets/* immutable 内存缓存（按实际 Content-Encoding 分桶，严格 LRU + 字节预算）
  const assetCache = new Map<string, GatewayAssetEntry>();
  let cachedAssetBytes = 0;
  let inflightAssetCacheBytes = 0;
  let assetCacheHits = 0;
  let assetCacheMisses = 0;

  const lookupAssetCache = (
    assetKey: string,
    acceptEncodingHeader: string | undefined,
  ): GatewayAssetEntry | null => {
    if (assetCacheMaxBytes <= 0 || assetCacheMaxEntries <= 0) return null;
    const preferred = negotiateEncoding(acceptEncodingHeader, ALL_ASSET_ENCODINGS);
    if (!preferred) return null;

    const exactKey = `${assetKey}\0${preferred}`;
    let hit = assetCache.get(exactKey);
    if (!hit && preferred !== 'identity') {
      // 仅当客户端未通过 identity;q=0 显式拒绝 identity 时，才对不可压缩静态资源复用 identity 桶；
      // 文本/JS/CSS 绝不用旧槽 identity 桶响应 br/gzip 请求，避免切新版后永远回退旧 identity 桶！
      const acceptsIdentity =
        negotiateEncoding(acceptEncodingHeader, IDENTITY_ONLY_ENCODINGS) === 'identity';
      if (acceptsIdentity) {
        const idEntry = assetCache.get(`${assetKey}\0identity`);
        if (idEntry && !idEntry.compressible && !hasVaryAcceptEncoding(idEntry.vary)) {
          hit = idEntry;
        }
      }
    }
    if (!hit) return null;

    // LRU 命中刷新到最新位
    assetCache.delete(hit.bucketKey);
    assetCache.set(hit.bucketKey, hit);
    return hit;
  };

  /** 在收集资产前按需驱逐最老 LRU 缓存条目，使已缓存 + 在途预算保持在 assetCacheMaxBytes 以内 */
  const ensureAssetCacheRoom = (additionalBytes: number): boolean => {
    if (additionalBytes <= 0) return true;
    if (inflightAssetCacheBytes + additionalBytes > assetCacheMaxBytes) {
      return false;
    }
    while (
      cachedAssetBytes + inflightAssetCacheBytes + additionalBytes > assetCacheMaxBytes &&
      assetCache.size > 0
    ) {
      const oldestKey = assetCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = assetCache.get(oldestKey)!;
      assetCache.delete(oldestKey);
      cachedAssetBytes -= oldest.size;
    }
    return cachedAssetBytes + inflightAssetCacheBytes + additionalBytes <= assetCacheMaxBytes;
  };

  const storeAssetCacheEntry = (entry: GatewayAssetEntry) => {
    if (
      assetCacheMaxBytes <= 0 ||
      assetCacheMaxEntries <= 0 ||
      entry.size > assetCacheMaxItemBytes ||
      entry.size > assetCacheMaxBytes
    ) {
      return;
    }

    const existing = assetCache.get(entry.bucketKey);
    if (existing) {
      cachedAssetBytes -= existing.size;
      assetCache.delete(entry.bucketKey);
    }

    while (
      (cachedAssetBytes + inflightAssetCacheBytes + entry.size > assetCacheMaxBytes ||
        assetCache.size >= assetCacheMaxEntries) &&
      assetCache.size > 0
    ) {
      const oldestKey = assetCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = assetCache.get(oldestKey)!;
      assetCache.delete(oldestKey);
      cachedAssetBytes -= oldest.size;
    }

    if (
      cachedAssetBytes + inflightAssetCacheBytes + entry.size > assetCacheMaxBytes ||
      assetCache.size >= assetCacheMaxEntries
    ) {
      return;
    }

    assetCache.set(entry.bucketKey, entry);
    cachedAssetBytes += entry.size;
  };

  // 在途请求追踪：用于区分空闲快关与活动流平滑排空
  let activeDownstreamCount = 0;
  const drainWaiters: Array<() => void> = [];

  const notifyDrainWaitersIfIdle = () => {
    if (activeDownstreamCount === 0 && drainWaiters.length > 0) {
      while (drainWaiters.length > 0) {
        drainWaiters.pop()?.();
      }
    }
  };

  const trackDownstreamRequest = (res: http.ServerResponse) => {
    activeDownstreamCount += 1;
    let released = false;
    const done = () => {
      if (released) return;
      released = true;
      activeDownstreamCount = Math.max(0, activeDownstreamCount - 1);
      notifyDrainWaitersIfIdle();
    };
    res.once('finish', done);
    res.once('close', done);
    res.once('error', done);
  };

  const executeForward = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    target: UpstreamTarget,
    pool: UpstreamPool,
    allowRetry: boolean,
    assetCacheKey: string | null,
    releasePoolSlot: () => void,
  ) => {
    const method = (req.method || 'GET').toUpperCase();
    const proxyHeaders = sanitizeForwardHeaders(req, trustUpstreamProxy, trustedProxySet);
    let clientAborted = false;
    let responseStarted = false;
    let activeProxyRes: http.IncomingMessage | null = null;
    let slotReleased = false;
    let reservedInflightBytes = 0;

    const releaseReservedCacheBytes = () => {
      if (reservedInflightBytes > 0) {
        inflightAssetCacheBytes = Math.max(0, inflightAssetCacheBytes - reservedInflightBytes);
        reservedInflightBytes = 0;
      }
    };

    const releaseOnce = () => {
      releaseReservedCacheBytes();
      if (slotReleased) return;
      slotReleased = true;
      releasePoolSlot();
    };

    const abortDownstream = () => {
      releaseOnce();
      if (!res.destroyed && !res.writableEnded) {
        res.destroy();
      }
    };

    const proxyReq = http.request(
      {
        hostname: target.host,
        port: target.port,
        path: req.url || '/',
        method,
        headers: proxyHeaders,
        agent: pool.agent,
      },
      (proxyRes) => {
        activeProxyRes = proxyRes;
        responseStarted = true;
        const outHeaders: http.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(proxyRes.headers)) {
          if (v === undefined) continue;
          const lower = k.toLowerCase();
          if (lower === 'connection' || lower === 'keep-alive') continue;
          outHeaders[k] = v;
        }
        const isEventStream = String(proxyRes.headers['content-type'] || '')
          .toLowerCase()
          .includes('text/event-stream');
        if (isEventStream) {
          res.socket?.setNoDelay(true);
        }

        // 检查是否满足网关 /assets/* immutable 入缓存资格，边转发边按实际 Content-Encoding 收集缓存
        let collectChunks: Buffer[] | null = null;
        let collectedBytes = 0;
        let cacheMeta: {
          actualEncoding: ContentEncodingName;
          cacheControl: string;
          contentType: string;
          etag?: string;
          vary?: string;
        } | null = null;

        if (assetCacheKey && assetCacheMaxBytes > 0 && assetCacheMaxEntries > 0) {
          const eligibility = isCacheableAssetResponseHeaders(
            proxyRes.statusCode,
            proxyRes.headers,
          );
          if (eligibility.ok) {
            const declaredLen = Number(proxyRes.headers['content-length'] || 0);
            const withinDeclared =
              !Number.isFinite(declaredLen) ||
              declaredLen <= 0 ||
              (declaredLen <= assetCacheMaxItemBytes && ensureAssetCacheRoom(declaredLen));
            if (withinDeclared) {
              collectChunks = [];
              cacheMeta = {
                actualEncoding: eligibility.actualEncoding,
                cacheControl: eligibility.cacheControl,
                contentType: eligibility.contentType,
                etag:
                  typeof proxyRes.headers.etag === 'string' ? proxyRes.headers.etag : undefined,
                vary: Array.isArray(proxyRes.headers.vary)
                  ? proxyRes.headers.vary.join(', ')
                  : proxyRes.headers.vary,
              };
            }
          }
        }

        res.writeHead(proxyRes.statusCode || 502, outHeaders);
        if (isEventStream) {
          res.flushHeaders();
        }

        if (collectChunks && cacheMeta) {
          proxyRes.on('data', (chunk: Buffer | string) => {
            if (!collectChunks) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const nextSize = collectedBytes + buf.byteLength;
            if (
              nextSize > assetCacheMaxItemBytes ||
              !ensureAssetCacheRoom(buf.byteLength)
            ) {
              // 超单条或全局总预算：立即放弃缓存收集并释放占用预算，不中断正常响应流
              collectChunks = null;
              releaseReservedCacheBytes();
              return;
            }
            collectedBytes = nextSize;
            reservedInflightBytes += buf.byteLength;
            inflightAssetCacheBytes += buf.byteLength;
            collectChunks.push(buf);
          });
        }

        // 上游响应提前异常截断或报错时，立即销毁下游流保留断流错误语义，严禁挂起或伪装正常 EOF
        proxyRes.once('error', () => {
          collectChunks = null;
          abortDownstream();
        });
        proxyRes.once('aborted', () => {
          collectChunks = null;
          abortDownstream();
        });
        proxyRes.once('end', () => {
          if (collectChunks && cacheMeta && proxyRes.complete) {
            const body = Buffer.concat(collectChunks, collectedBytes);
            releaseReservedCacheBytes();
            const bucketKey = `${assetCacheKey}\0${cacheMeta.actualEncoding}`;
            storeAssetCacheEntry({
              bucketKey,
              body,
              contentType: cacheMeta.contentType,
              cacheControl: cacheMeta.cacheControl,
              etag: cacheMeta.etag,
              vary: cacheMeta.vary,
              encoding: cacheMeta.actualEncoding,
              compressible: isCompressibleContentType(cacheMeta.contentType),
              size: body.byteLength,
            });
          } else {
            releaseReservedCacheBytes();
          }
          collectChunks = null;
        });
        proxyRes.once('close', () => {
          if (!proxyRes.complete) {
            collectChunks = null;
            abortDownstream();
          } else {
            releaseOnce();
          }
        });

        proxyRes.pipe(res);
      },
    );

    proxyReq.setTimeout(0);

    const onClientAbort = () => {
      clientAborted = true;
      releaseOnce();
      if (!proxyReq.destroyed) {
        proxyReq.destroy();
      }
      if (activeProxyRes && !activeProxyRes.destroyed) {
        activeProxyRes.destroy();
      }
    };
    req.once('aborted', onClientAbort);
    res.once('close', () => {
      if (!res.writableEnded) {
        onClientAbort();
      } else {
        releaseOnce();
      }
    });
    res.once('finish', releaseOnce);

    proxyReq.on('error', (err: NodeJS.ErrnoException) => {
      releaseOnce();
      if (clientAborted || res.writableEnded || res.destroyed) return;
      if (
        allowRetry &&
        !responseStarted &&
        RETRYABLE_SAFE_METHODS.has(method) &&
        (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET')
      ) {
        const refreshed = reloadUpstreamSync();
        if (refreshed.host !== target.host || refreshed.port !== target.port) {
          scheduleForward(req, res, refreshed, false, assetCacheKey);
          return;
        }
      }
      if (!res.headersSent) {
        sendJsonResponse(res, 502, {
          error: '服务正在短暂切换中，请稍后重试',
        });
      } else {
        // 响应头已发出的流式场景遇到上游错误，立即销毁下游连接以触发客户端断流续写保护
        abortDownstream();
      }
    });

    if (method === 'GET' || method === 'HEAD') {
      proxyReq.end();
    } else {
      req.once('error', () => {
        releaseOnce();
        if (!proxyReq.destroyed) proxyReq.destroy();
      });
      req.pipe(proxyReq);
    }
  };

  const pumpPoolQueue = (pool: UpstreamPool) => {
    while (pool.activeCount < maxActivePerUpstream && pool.queue.length > 0) {
      const nextTask = pool.queue.shift()!;
      if (nextTask.settled) continue;
      nextTask.settled = true;
      clearTimeout(nextTask.timer);
      pool.activeCount += 1;
      const releaseMigratedSlot = () => {
        pool.activeCount = Math.max(0, pool.activeCount - 1);
        pumpPoolQueue(pool);
      };
      nextTask.run(pool.target, pool, releaseMigratedSlot);
    }
    maybeCleanupPool(pool);
  };
  pumpPoolQueueRef = pumpPoolQueue;

  const scheduleForward = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    target: UpstreamTarget,
    allowRetry: boolean,
    assetCacheKey: string | null,
  ) => {
    if (closing) {
      sendJsonResponse(res, 503, { error: '网关正在停机维护，请稍后重试' }, { 'Retry-After': '1' });
      return;
    }

    const pool = getOrCreatePool(target);

    // 显式并发 + 排队上限：超限立即拒绝新请求返回 503，绝不截断任何已在运行的旧流
    if (pool.activeCount + pool.queue.length >= maxInflight) {
      sendJsonResponse(
        res,
        503,
        { error: '当前服务并发请求过多，请稍后重试' },
        { 'Retry-After': '1' },
      );
      return;
    }

    const releasePoolSlot = () => {
      pool.activeCount = Math.max(0, pool.activeCount - 1);
      pumpPoolQueue(pool);
    };

    if (pool.activeCount < maxActivePerUpstream) {
      pool.activeCount += 1;
      executeForward(req, res, target, pool, allowRetry, assetCacheKey, releasePoolSlot);
      return;
    }

    // 活跃槽位已满，进入有界超时等待队列（切槽时若仍未发出，将自动迁移至新活跃池并继承剩余超时期限）
    const task: QueuedProxyTask = {
      currentPool: pool,
      settled: false,
      timer: setTimeout(() => {
        if (task.settled) return;
        task.settled = true;
        const ownerPool = task.currentPool;
        const idx = ownerPool.queue.indexOf(task);
        if (idx !== -1) ownerPool.queue.splice(idx, 1);
        sendJsonResponse(
          res,
          503,
          { error: '请求排队等待超时，请稍后重试' },
          { 'Retry-After': '1' },
        );
        maybeCleanupPool(ownerPool);
      }, queueTimeoutMs),
      run: (assignedTarget, assignedPool, assignedRelease) => {
        if (res.destroyed || res.writableEnded) {
          assignedRelease();
          return;
        }
        executeForward(req, res, assignedTarget, assignedPool, allowRetry, assetCacheKey, assignedRelease);
      },
      cancel: (reason) => {
        if (task.settled) return;
        task.settled = true;
        clearTimeout(task.timer);
        if (reason === 'closing') {
          sendJsonResponse(
            res,
            503,
            { error: '网关正在停机维护，请稍后重试' },
            { 'Retry-After': '1' },
          );
        } else if (reason === 'overload') {
          sendJsonResponse(
            res,
            503,
            { error: '当前服务并发请求过多，请稍后重试' },
            { 'Retry-After': '1' },
          );
        }
      },
    };
    task.timer.unref?.();

    const removeIfQueued = () => {
      if (task.settled) return;
      task.settled = true;
      clearTimeout(task.timer);
      const ownerPool = task.currentPool;
      const idx = ownerPool.queue.indexOf(task);
      if (idx !== -1) ownerPool.queue.splice(idx, 1);
      maybeCleanupPool(ownerPool);
    };
    req.once('aborted', removeIfQueued);
    res.once('close', () => {
      if (!res.writableEnded) removeIfQueued();
    });

    pool.queue.push(task);
  };

  const server = http.createServer((req, res) => {
    trackDownstreamRequest(res);

    // 1. 网关 /assets/* immutable 内存零跳缓存（按实际 Content-Encoding 分桶）
    const assetCacheKey = isAssetCacheEligibleRequest(req);
    if (assetCacheKey) {
      const acceptEnc = Array.isArray(req.headers['accept-encoding'])
        ? req.headers['accept-encoding'].join(', ')
        : req.headers['accept-encoding'];
      const cached = lookupAssetCache(assetCacheKey, acceptEnc);
      if (cached) {
        assetCacheHits += 1;
        const ifNoneMatch = Array.isArray(req.headers['if-none-match'])
          ? req.headers['if-none-match'].join(', ')
          : req.headers['if-none-match'];
        const baseHeaders: http.OutgoingHttpHeaders = {
          'Cache-Control': cached.cacheControl,
        };
        if (cached.etag) baseHeaders['ETag'] = cached.etag;
        if (cached.vary) baseHeaders['Vary'] = cached.vary;

        if (cached.etag && matchesIfNoneMatch(ifNoneMatch, cached.etag)) {
          res.writeHead(304, baseHeaders);
          res.end();
          return;
        }

        baseHeaders['Content-Type'] = cached.contentType;
        baseHeaders['Content-Length'] = String(cached.body.byteLength);
        if (cached.encoding !== 'identity') {
          baseHeaders['Content-Encoding'] = cached.encoding;
        }
        res.writeHead(200, baseHeaders);
        res.end(cached.body);
        return;
      }
      assetCacheMisses += 1;
    }

    // 2. 热路径零 fs syscall：直接读取内存 currentUpstream
    const target = currentUpstream;
    scheduleForward(req, res, target, true, assetCacheKey);
  });

  // 严禁误杀 5~15 分钟长篇流式生成连接
  server.requestTimeout = 0;
  server.timeout = 0;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(
      {
        port: options.port,
        host: options.host,
        backlog: options.backlog ?? DEFAULT_BACKLOG,
      },
      () => {
        server.removeListener('error', reject);
        resolve();
      },
    );
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : options.port;

  let closePromise: Promise<void> | null = null;
  const closeGateway = (): Promise<void> => {
    if (closePromise) return closePromise;
    closing = true;
    clearInterval(pollTimer);
    if (dirWatcher) {
      try {
        dirWatcher.close();
      } catch {
        // 忽略关闭目录监听异常
      }
      dirWatcher = null;
    }

    // 清空尚未发出到上游的排队请求，立即返回 503
    for (const pool of upstreamPools.values()) {
      while (pool.queue.length > 0) {
        const queued = pool.queue.shift()!;
        queued.cancel('closing');
      }
    }

    closePromise = new Promise<void>((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        for (const pool of upstreamPools.values()) {
          pool.agent.destroy();
        }
        upstreamPools.clear();
        resolve();
      };

      // 1. 停止接收新连接
      server.close(() => {
        finish();
      });

      // 2. 立即关闭所有无在途请求的空闲 keep-alive 连接，确保空闲状态 <500ms 快关
      server.closeIdleConnections();

      // 3. 若存在在途流（如活动 SSE），平滑排空至结束或到达上限后收尾
      if (activeDownstreamCount > 0) {
        const waitForDrain = new Promise<void>((resDrain) => {
          if (activeDownstreamCount === 0) {
            resDrain();
            return;
          }
          drainWaiters.push(resDrain);
        });

        const drainTimer = setTimeout(() => {
          server.closeAllConnections();
          finish();
        }, closeDrainTimeoutMs);
        drainTimer.unref?.();

        void waitForDrain.then(() => {
          clearTimeout(drainTimer);
          server.closeIdleConnections();
          setImmediate(() => {
            if (!finished) {
              server.closeIdleConnections();
            }
          });
        });
      }
    });

    return closePromise;
  };

  return {
    server,
    port: actualPort,
    reloadUpstream: reloadUpstreamSync,
    getCurrentUpstream: () => currentUpstream,
    getAssetCacheStats: () => ({
      entries: assetCache.size,
      totalBytes: cachedAssetBytes,
      inflightBytes: inflightAssetCacheBytes,
      hits: assetCacheHits,
      misses: assetCacheMisses,
    }),
    close: closeGateway,
  };
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectEntry()) {
  process.on('uncaughtExceptionMonitor', (err, origin) => {
    console.error(
      `[落笔成章网关] 未捕获致命异常 (${origin}):`,
      err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    );
  });

  process.on('unhandledRejection', (reason) => {
    console.error(
      '[落笔成章网关] 未处理 Promise 拒绝:',
      reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason),
    );
    process.exit(1);
  });

  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 3080);
  const baseRoot = process.env.APP_ROOT_DIR
    ? path.resolve(process.env.APP_ROOT_DIR)
    : REPO_ROOT;
  const dataDir = path.resolve(baseRoot, process.env.DATA_DIR || './data');
  const upstreamFile =
    process.env.UPSTREAM_FILE || path.join(dataDir, 'active-upstream.json');
  const defaultPort = Number(process.env.DEFAULT_UPSTREAM_PORT || port + 1);
  const trustUpstreamProxy = process.env.TRUST_UPSTREAM_PROXY === 'true';
  const trustedProxyIps = (process.env.TRUSTED_PROXY_IPS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  void startGatewayServer({
    host,
    port,
    upstreamFile,
    defaultUpstream: { host: '127.0.0.1', port: defaultPort, slot: 'a' },
    trustUpstreamProxy,
    trustedProxyIps,
  })
    .then((handle) => {
      const active = handle.getCurrentUpstream();
      console.log(
        `[落笔成章网关] 已启动：http://${host}:${handle.port} -> ${active.host}:${active.port}（上游配置：${upstreamFile}）`,
      );

      process.on('SIGHUP', () => {
        handle.reloadUpstream();
      });

      const stop = (signal: string) => {
        console.log(`[落笔成章网关] 收到 ${signal}，正在等待当前连接结束后退出...`);
        void handle.close().then(() => process.exit(0));
      };
      process.on('SIGINT', () => stop('SIGINT'));
      process.on('SIGTERM', () => stop('SIGTERM'));
    })
    .catch((err) => {
      console.error(
        '[落笔成章网关] 启动失败:',
        err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      );
      process.exit(1);
    });
}
