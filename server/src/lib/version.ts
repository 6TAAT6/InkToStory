import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_APP_VERSION,
  compareSemver,
  formatDisplayVersion,
  normalizeVersion,
  type AppVersionInfoDTO,
} from '@luobi/shared';
import { REPO_ROOT, type AppConfig } from '../config.js';

interface RawVersionManifest {
  version?: unknown;
  buildId?: unknown;
  builtAt?: unknown;
  minCompatibleVersion?: unknown;
  releaseNotes?: unknown;
}

function readPackageVersion(baseDir: string): string {
  try {
    const pkgPath = path.join(baseDir, 'package.json');
    if (!fs.existsSync(pkgPath)) return DEFAULT_APP_VERSION;
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof raw.version === 'string'
      ? normalizeVersion(raw.version, DEFAULT_APP_VERSION)
      : DEFAULT_APP_VERSION;
  } catch {
    return DEFAULT_APP_VERSION;
  }
}

function parseManifestJson(rawText: string): RawVersionManifest | null {
  try {
    const parsed = JSON.parse(rawText) as RawVersionManifest;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readManifestFileSync(manifestPath: string): {
  manifest: RawVersionManifest | null;
  mtimeMs: number;
} {
  try {
    const stat = fs.statSync(manifestPath);
    const rawText = fs.readFileSync(manifestPath, 'utf8');
    return { manifest: parseManifestJson(rawText), mtimeMs: stat.mtimeMs };
  } catch {
    return { manifest: null, mtimeMs: -2 };
  }
}

export interface VersionInfoProvider {
  getVersionInfo: () => AppVersionInfoDTO;
  refresh?: () => AppVersionInfoDTO;
  stop?: () => void;
}

/**
 * 构建服务端版本信息读取器：
 * - 优先读取 webDistDir/version.json（前后端唯一构建真源）；
 * - 缺失时回退根 package.json 版本与 dev 标识；
 * - 生产绑定不可变 release version.json 时启动单次读取常驻内存，热路径零同步磁盘 I/O；
 * - 非生产环境通过后台异步定时刷新感知变更，同样消除每次 /api/* 请求的同步 statSync；
 * - 支持 config.versionOverride（供测试或运维临时覆盖最低兼容版本/更新说明）。
 */
export function createVersionInfoProvider(config: AppConfig): VersionInfoProvider {
  const manifestPath = path.join(path.resolve(config.webDistDir), 'version.json');
  const fallbackVersion = readPackageVersion(REPO_ROOT);
  const startupTime = new Date().toISOString();

  const buildDto = (manifest: RawVersionManifest | null): AppVersionInfoDTO => {
    const override = config.versionOverride;

    const rawVersion =
      override?.version ??
      (typeof manifest?.version === 'string' ? manifest.version : undefined) ??
      fallbackVersion;
    const version = normalizeVersion(rawVersion, DEFAULT_APP_VERSION);

    const rawBuildId =
      override?.buildId ??
      (typeof manifest?.buildId === 'string' && manifest.buildId.trim()
        ? manifest.buildId.trim()
        : undefined) ??
      'dev';

    const rawBuiltAt =
      override?.builtAt ??
      (typeof manifest?.builtAt === 'string' && manifest.builtAt.trim()
        ? manifest.builtAt.trim()
        : undefined) ??
      startupTime;

    const envMinCompat = process.env.LUOBI_MIN_COMPATIBLE_VERSION?.trim();
    const rawMinCompat =
      override?.minCompatibleVersion ??
      (envMinCompat || undefined) ??
      (typeof manifest?.minCompatibleVersion === 'string'
        ? manifest.minCompatibleVersion
        : undefined) ??
      DEFAULT_APP_VERSION;
    const parsedMinCompat = normalizeVersion(rawMinCompat, DEFAULT_APP_VERSION);
    // 守卫：最低兼容版本绝不允许高于当前正在发布的版本号，防止刷新后依然反复提示必须更新
    const minCompatibleVersion =
      compareSemver(parsedMinCompat, version) > 0 ? version : parsedMinCompat;

    const envNotes = process.env.LUOBI_RELEASE_NOTES?.trim();
    const rawNotes =
      override?.releaseNotes ??
      (envNotes || undefined) ??
      (typeof manifest?.releaseNotes === 'string' ? manifest.releaseNotes.trim() : '') ??
      '';

    return {
      version,
      displayVersion: formatDisplayVersion(version),
      buildId: rawBuildId,
      builtAt: rawBuiltAt,
      minCompatibleVersion,
      releaseNotes: rawNotes.slice(0, 240),
    };
  };

  // 启动阶段单次初始化缓存，确保首请求无需触发热路径磁盘同步调用
  const initial = readManifestFileSync(manifestPath);
  let cachedMtimeMs = initial.mtimeMs;
  let cachedInfo: AppVersionInfoDTO = buildDto(initial.manifest);
  let refreshing = false;
  let stopped = false;

  const refreshAsync = async () => {
    if (refreshing || stopped) return;
    refreshing = true;
    try {
      const stat = await fs.promises.stat(manifestPath);
      if (stat.mtimeMs !== cachedMtimeMs) {
        const rawText = await fs.promises.readFile(manifestPath, 'utf8');
        cachedMtimeMs = stat.mtimeMs;
        cachedInfo = buildDto(parseManifestJson(rawText));
      }
    } catch {
      if (cachedMtimeMs !== -2) {
        cachedMtimeMs = -2;
        cachedInfo = buildDto(null);
      }
    } finally {
      refreshing = false;
    }
  };

  // 生产环境若启动时已绑定不可变 release version.json，则常驻内存无需轮询；
  // 否则（开发环境或构建产物后到）开启低频后台异步刷新，绝不阻塞请求热路径
  const shouldPollAsync = !config.versionOverride && (!config.isProduction || initial.manifest === null);
  let pollTimer: NodeJS.Timeout | null = null;
  if (shouldPollAsync) {
    pollTimer = setInterval(() => {
      void refreshAsync();
    }, 5_000);
    pollTimer.unref();
  }

  return {
    getVersionInfo: () => {
      if (config.versionOverride) {
        return buildDto(initial.manifest);
      }
      return cachedInfo;
    },
    refresh: () => {
      const latest = readManifestFileSync(manifestPath);
      cachedMtimeMs = latest.mtimeMs;
      cachedInfo = buildDto(latest.manifest);
      return cachedInfo;
    },
    stop: () => {
      stopped = true;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    },
  };
}
