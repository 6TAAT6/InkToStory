import { describe, expect, it } from 'vitest';
import {
  countNovelWords,
  estimateTokens,
  extractPlainTextFromTiptap,
  formatWordCount,
  plainTextToTiptapDoc,
} from './word-count.js';

describe('全域唯一字数统计口径', () => {
  it('剔除中英文空格、换行和零宽字符并保留标点与汉字', () => {
    const sample = '　　第一章 初入京城\n\n“陛下，内库亏空八十万两！”\t\u200B';
    // 第一章初入京城(7) + “陛下，内库亏空八十万两！”(14) = 21
    expect(countNovelWords(sample)).toBe(21);
  });

  it('生僻汉字代理对按 1 个字计算', () => {
    expect(countNovelWords('𠀀𠀁测试')).toBe(4);
  });

  it('Tiptap JSON 与纯文本双向转换保留缩进、空段落且字数完全一致', () => {
    const raw = '　　第一段内容。\n\n　　第二段对白：“你好！”';
    const doc = plainTextToTiptapDoc(raw);
    const extracted = extractPlainTextFromTiptap(doc);
    expect(extracted).toBe(raw);
    expect(countNovelWords(extracted)).toBe(countNovelWords(raw));
  });

  it('空字符串往返转换保持空字符串', () => {
    const doc = plainTextToTiptapDoc('');
    expect(extractPlainTextFromTiptap(doc)).toBe('');
    expect(countNovelWords(extractPlainTextFromTiptap(doc))).toBe(0);
  });

  it('格式化字数与估算 token 稳定输出', () => {
    expect(formatWordCount(5395)).toBe('5,395 字');
    expect(formatWordCount(81071, true)).toBe('8.1 万字');
    expect(estimateTokens('落笔成章')).toBeGreaterThanOrEqual(4);
  });

  it('索引循环优化后与原正则+迭代器口径 100% 一致（含所有 Unicode 空白、零宽、代理对与孤立代理）', () => {
    const legacyCount = (text: string): number => {
      const cleaned = text.replace(/[\s\u00A0\u200B-\u200D\uFEFF\u3000]+/g, '');
      let c = 0;
      for (const _ch of cleaned) c += 1;
      return c;
    };
    const legacyEstimate = (text: string): number => {
      let cjk = 0;
      let other = 0;
      for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0;
        if (
          (code >= 0x4e00 && code <= 0x9fff) ||
          (code >= 0x3400 && code <= 0x4dbf) ||
          (code >= 0x3000 && code <= 0x303f) ||
          (code >= 0xff00 && code <= 0xffef)
        ) {
          cjk += 1;
        } else {
          other += 1;
        }
      }
      return Math.ceil(cjk * 1.1 + other * 0.35);
    };

    const samples = [
      '',
      '   \t\r\n\v\f\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u200B\u200C\u200D\u2028\u2029\u202F\u205F\u3000\uFEFF',
      '普通中文，English 123！\u200B\u200C\u200D\uFEFF',
      '𠀀𠀁𠮷🚀✨\u3000你好世界',
      '孤立高代理\uD800普通字\uDC00孤立低代理',
      '　　长篇小说段落测试。'.repeat(500),
    ];

    for (const s of samples) {
      expect(countNovelWords(s)).toBe(legacyCount(s));
      expect(estimateTokens(s)).toBe(legacyEstimate(s));
    }

    // 遍历 BMP 全部 65536 个码元，逐一验证单字符统计口径完全等价
    for (let cp = 0; cp <= 0xffff; cp += 1) {
      const ch = String.fromCharCode(cp);
      expect(countNovelWords(ch)).toBe(legacyCount(ch));
    }
  });
});
