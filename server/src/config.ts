import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { AppVersionInfoDTO } from '@luobi/shared';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// server/src -> 仓库根目录（隔离发布快照可通过 APP_ROOT_DIR 显式锚定原项目根目录）
export const REPO_ROOT = path.resolve(__dirname, '../..');

function resolveAppRootDir(): string {
  const fromEnv = process.env.APP_ROOT_DIR?.trim();
  return fromEnv ? path.resolve(fromEnv) : REPO_ROOT;
}

function parsePositiveInt(raw: unknown, fallback: number, min: number): number {
  const num = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < min) {
    return fallback;
  }
  return num;
}

export const DEFAULT_JSON_BODY_LIMIT_BYTES = 5 * 1024 * 1024;
export const DEFAULT_EDITOR_JSON_BODY_LIMIT_BYTES = 16 * 1024 * 1024;

/**
 * 判断对端 IP 是否为本机环回地址（用于确认请求确实来自本地常驻网关）。
 */
export function isLoopbackAddress(raw?: string | null): boolean {
  if (!raw) return false;
  const trimmed = raw.trim().toLowerCase();
  const ip = trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
  return ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.');
}

/**
 * 统一可信本地网关请求判据（供 app.ts Origin 校验、lib/auth.ts Secure Cookie 与 routes/auth.ts IP 限流共用）：
 * - 仅当 config.trustGatewayHeaders === true 时才可能采信网关生成的转发头；
 * - 在真实 HTTP 连接存在 incoming 时，进一步强制校验对端 socket 为本机环回地址。
 */
export function isTrustedGatewayRequest(
  incoming: { socket?: { remoteAddress?: string } } | undefined,
  config: Pick<AppConfig, 'trustGatewayHeaders'>,
): boolean {
  if (!config.trustGatewayHeaders) return false;
  if (!incoming) return true;
  return isLoopbackAddress(incoming.socket?.remoteAddress);
}

export interface AppConfig {
  port: number;
  host: string;
  dataDir: string;
  dbPath: string;
  exportsDir: string;
  coversDir: string;
  attachmentsDir: string;
  appSecret: string;
  initAdminUsername: string;
  initAdminPassword: string;
  initAdminDisplayName: string;
  publicOrigins: string[];
  /** 受控本地网关监听来源白名单（对应环境变量 LUOBI_GATEWAY_ORIGINS，逗号分隔精确 origin） */
  gatewayOrigins?: string[];
  trustProxy: boolean;
  /** 仅在新版净化网关上线后设为 true，决定是否采信网关生成的 x-real-ip / x-forwarded-* 头 */
  trustGatewayHeaders?: boolean;
  /** 普通 JSON 写接口请求体上限（默认 5 MiB） */
  jsonBodyLimitBytes?: number;
  /** 富文本正文与大纲 JSON 写入口请求体上限（默认 16 MiB） */
  editorJsonBodyLimitBytes?: number;
  memoryJobConcurrency: number;
  isProduction: boolean;
  webDistDir: string;
  legacyAssetsDir: string;
  drainTimeoutMs: number;
  versionOverride?: Partial<AppVersionInfoDTO>;
}

function resolveOrCreateSecret(dataDir: string, envSecret?: string): string {
  if (envSecret && envSecret.trim().length >= 16) {
    return envSecret.trim();
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const secretFile = path.join(dataDir, '.app-secret');
  if (fs.existsSync(secretFile)) {
    const existing = fs.readFileSync(secretFile, 'utf8').trim();
    if (existing.length >= 32) return existing;
  }
  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(secretFile, generated, { mode: 0o600 });
  return generated;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const baseRoot = resolveAppRootDir();
  const dataDir = overrides.dataDir
    ? path.resolve(overrides.dataDir)
    : path.resolve(baseRoot, process.env.DATA_DIR || './data');
  const dbPath = overrides.dbPath ?? path.join(dataDir, 'luobi.sqlite');
  const exportsDir = overrides.exportsDir ?? path.join(dataDir, 'exports');
  const coversDir = overrides.coversDir ?? path.join(dataDir, 'covers');
  const attachmentsDir = overrides.attachmentsDir ?? path.join(dataDir, 'chat-attachments');
  const legacyAssetsDir =
    overrides.legacyAssetsDir ??
    (process.env.LEGACY_ASSETS_DIR
      ? path.resolve(baseRoot, process.env.LEGACY_ASSETS_DIR)
      : path.join(dataDir, 'legacy-web-assets'));

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(exportsDir, { recursive: true });
  fs.mkdirSync(coversDir, { recursive: true });
  fs.mkdirSync(attachmentsDir, { recursive: true });
  fs.mkdirSync(legacyAssetsDir, { recursive: true });

  const appSecret = overrides.appSecret ?? resolveOrCreateSecret(dataDir, process.env.APP_SECRET);
  const publicOriginRaw = process.env.PUBLIC_ORIGIN || '';
  const publicOrigins =
    overrides.publicOrigins ??
    publicOriginRaw
      .split(',')
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean);
  const gatewayOriginsRaw = process.env.LUOBI_GATEWAY_ORIGINS || '';
  const gatewayOrigins =
    overrides.gatewayOrigins ??
    gatewayOriginsRaw
      .split(',')
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean);

  return {
    port: overrides.port ?? Number(process.env.PORT || 3080),
    host: overrides.host ?? (process.env.HOST || '127.0.0.1'),
    dataDir,
    dbPath,
    exportsDir,
    coversDir,
    attachmentsDir,
    appSecret,
    initAdminUsername: overrides.initAdminUsername ?? (process.env.INIT_ADMIN_USERNAME || 'admin'),
    // 禁止硬编码公开弱口令；首次初始化数据库时必须显式提供非弱口令
    initAdminPassword: overrides.initAdminPassword ?? (process.env.INIT_ADMIN_PASSWORD || ''),
    initAdminDisplayName:
      overrides.initAdminDisplayName ?? (process.env.INIT_ADMIN_DISPLAY_NAME || '系统管理员'),
    publicOrigins,
    gatewayOrigins,
    trustProxy: overrides.trustProxy ?? process.env.TRUST_PROXY === 'true',
    trustGatewayHeaders:
      overrides.trustGatewayHeaders ?? process.env.TRUST_GATEWAY_HEADERS === 'true',
    jsonBodyLimitBytes:
      overrides.jsonBodyLimitBytes !== undefined
        ? parsePositiveInt(overrides.jsonBodyLimitBytes, DEFAULT_JSON_BODY_LIMIT_BYTES, 1024)
        : parsePositiveInt(process.env.JSON_BODY_LIMIT_BYTES, DEFAULT_JSON_BODY_LIMIT_BYTES, 1024),
    editorJsonBodyLimitBytes:
      overrides.editorJsonBodyLimitBytes !== undefined
        ? parsePositiveInt(
            overrides.editorJsonBodyLimitBytes,
            DEFAULT_EDITOR_JSON_BODY_LIMIT_BYTES,
            1024,
          )
        : parsePositiveInt(
            process.env.EDITOR_JSON_BODY_LIMIT_BYTES,
            DEFAULT_EDITOR_JSON_BODY_LIMIT_BYTES,
            1024,
          ),
    memoryJobConcurrency: Math.max(
      1,
      Math.min(4, overrides.memoryJobConcurrency ?? Number(process.env.MEMORY_JOB_CONCURRENCY || 1)),
    ),
    isProduction: overrides.isProduction ?? process.env.NODE_ENV === 'production',
    webDistDir:
      overrides.webDistDir ??
      (process.env.WEB_DIST_DIR
        ? path.resolve(baseRoot, process.env.WEB_DIST_DIR)
        : path.resolve(REPO_ROOT, 'web/dist')),
    legacyAssetsDir,
    drainTimeoutMs:
      overrides.drainTimeoutMs !== undefined
        ? parsePositiveInt(overrides.drainTimeoutMs, 900_000, 1000)
        : parsePositiveInt(process.env.DRAIN_TIMEOUT_MS, 900_000, 1000),
    versionOverride: overrides.versionOverride,
  };
}
