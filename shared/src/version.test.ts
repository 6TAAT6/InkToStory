import { describe, expect, it } from 'vitest';
import {
  DEFAULT_APP_VERSION,
  compareSemver,
  formatDisplayVersion,
  isVersionCompatible,
  normalizeVersion,
  parseSemver,
} from './version.js';

describe('版本语义与兼容判定工具', () => {
  it('默认版本号为 1.0.5 且展示格式为 V1.0.5', () => {
    expect(DEFAULT_APP_VERSION).toBe('1.0.5');
    expect(formatDisplayVersion('1.0.5')).toBe('V1.0.5');
    expect(formatDisplayVersion('v1.2.3')).toBe('V1.2.3');
    expect(formatDisplayVersion('V2.0.1-rc.1')).toBe('V2.0.1');
    expect(formatDisplayVersion('invalid')).toBe('V1.0.5');
  });

  it('normalizeVersion 与 parseSemver 正确处理边界输入', () => {
    expect(parseSemver('1.0.0')).toEqual({ major: 1, minor: 0, patch: 0 });
    expect(parseSemver('V10.20.30')).toEqual({ major: 10, minor: 20, patch: 30 });
    expect(parseSemver('1.0')).toBeNull();
    expect(parseSemver('')).toBeNull();
    expect(normalizeVersion(' v1.4.2 ')).toBe('1.4.2');
    expect(normalizeVersion('bad', '1.0.0')).toBe('1.0.0');
  });

  it('compareSemver 与 isVersionCompatible 准确判断大小与兼容', () => {
    expect(compareSemver('1.0.0', '1.0.0')).toBe(0);
    expect(compareSemver('1.0.0', '1.0.1')).toBe(-1);
    expect(compareSemver('1.10.0', '1.2.9')).toBe(1);
    expect(compareSemver('2.0.0', '1.99.99')).toBe(1);

    expect(isVersionCompatible('1.0.0', '1.0.0')).toBe(true);
    expect(isVersionCompatible('1.2.0', '1.0.0')).toBe(true);
    expect(isVersionCompatible('1.0.0', '1.1.0')).toBe(false);
    expect(isVersionCompatible('1.9.5', '2.0.0')).toBe(false);
  });
});
