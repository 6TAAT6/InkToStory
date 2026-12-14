/** 默认应用版本号（与根 package.json 保持一致） */
export const DEFAULT_APP_VERSION = '1.0.4';

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
}

/**
 * 解析标准三段版本号（允许带前导 v/V 或后置预发布后缀，仅取主.次.修订数字段）。
 * 格式非法时返回 null。
 */
export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^[vV]/, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return { major, minor, patch };
}

/** 规范化为三段数字版本号（如 "V1.0.0" -> "1.0.0"），非法输入回退默认版本 */
export function normalizeVersion(raw: string | null | undefined, fallback = DEFAULT_APP_VERSION): string {
  const parsed = parseSemver(raw);
  if (!parsed) return fallback;
  return `${parsed.major}.${parsed.minor}.${parsed.patch}`;
}

/** 格式化为面向用户展示的版本号（如 "1.0.0" -> "V1.0.0"） */
export function formatDisplayVersion(raw: string | null | undefined): string {
  return `V${normalizeVersion(raw)}`;
}

/** 比较两个语义化版本号，a < b 返回 -1，相等返回 0，a > b 返回 1 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a) ?? parseSemver(DEFAULT_APP_VERSION)!;
  const pb = parseSemver(b) ?? parseSemver(DEFAULT_APP_VERSION)!;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  return 0;
}

/** 判断客户端页面版本是否满足服务端最低兼容版本要求 */
export function isVersionCompatible(clientVersion: string, minCompatibleVersion: string): boolean {
  return compareSemver(clientVersion, minCompatibleVersion) >= 0;
}
