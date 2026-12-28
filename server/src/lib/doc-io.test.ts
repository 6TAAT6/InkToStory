import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { countNovelWords } from '@luobi/shared';
import { Document, Packer, Paragraph, TextRun } from 'docx';
import iconv from 'iconv-lite';
import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { buildWorkDocxBuffer, buildWorkTxt, writeSubmissionSnapshots, type ExportWorkInput } from './exporter.js';
import { extractSpreadsheetText, parseChatAttachment } from './file-parser.js';
import { decodeTextBuffer, parseImportDocument } from './importer.js';

const work: ExportWorkInput = {
  title: '夜渡',
  authorName: '林舟',
  synopsis: '第一章 假标题\n这是简介。',
  volumes: [
    {
      title: '雾中来信',
      outlineText: '这里只是卷纲。\n尾声',
      chapters: [
        { title: '风从何处来', contentText: '　　灯影映着水面。\n\n卷一\n𠮷儿说：“<听风> & 看雨。”' },
        { title: '第十二回 远帆', contentText: '\n楔子\n这两个字印在帆上。\n' },
      ],
    },
    { title: 'Volume 2', chapters: [{ title: '尾声', contentText: '小船已靠岸。' }] },
  ],
};

function workWords(): number {
  return work.volumes.flatMap(volume => volume.chapters).reduce((sum, chapter) => sum + countNovelWords(chapter.contentText), 0);
}

describe('文档导入', () => {
  it.each(['UTF-8', 'GBK', 'GB18030'])('识别 %s 中文纯文本并逐章逐卷汇总', async encoding => {
    const first = encoding === 'GB18030' ? '𠮷儿启程。' : '小舟启程。';
    const second = '风 止了。';
    const third = '再见！';
    const source = ['第一卷 江南', '第一章 晨光', first, '第12章', second, '卷二 北上', '第十二回', third].join('\r\n');
    const buffer = iconv.encode(source, encoding, { addBOM: encoding === 'UTF-8' });
    expect(decodeTextBuffer(buffer)).toEqual({ text: source, encoding });
    const result = await parseImportDocument({ fileName: '归舟.TXT', buffer });
    expect(result).toMatchObject({
      suggestedTitle: '归舟', detectedEncoding: encoding, totalChapters: 3,
      totalWords: countNovelWords(first + second + third),
      volumes: [
        {
          title: '第一卷 江南', wordCount: countNovelWords(first + second),
          chapters: [
            { title: '第一章 晨光', contentText: first, wordCount: countNovelWords(first) },
            { title: '第12章', contentText: second, wordCount: countNovelWords(second) },
          ],
        },
        { title: '卷二 北上', wordCount: countNovelWords(third), chapters: [{ title: '第十二回', contentText: third }] },
      ],
    });
  });

  it('识别 Markdown 中的卷名及序章、楔子、番外和尾声', async () => {
    const titles = ['序章', '楔子', '番外二 相逢', '尾声'];
    const text = ['# Volume 1', ...titles.map(title => `## ${title}\n正文。`)].join('\n');
    const result = await parseImportDocument({ fileName: '短篇.md', buffer: Buffer.from(text) });
    expect(result.volumes.map(volume => volume.title)).toEqual(['Volume 1']);
    expect(result.volumes[0]?.chapters.map(chapter => chapter.title)).toEqual(titles);
  });

  it('自定义章节规则替代内置规则，保留首个标题前的正文', async () => {
    const buffer = Buffer.from('开场。\n场景 A\n第一章\n场景 B\n落幕。');
    const result = await parseImportDocument({ fileName: '剧本.txt', buffer, customChapterRegex: '^场景 [A-Z]$' });
    expect(result.volumes[0]?.chapters.map(({ title, contentText }) => [title, contentText])).toEqual([
      ['第一章', '开场。'], ['场景 A', '第一章'], ['场景 B', '落幕。'],
    ]);
    await expect(parseImportDocument({ fileName: '剧本.txt', buffer, customChapterRegex: '(' })).rejects.toThrow('正则表达式无效');
  });

  it('无章节标题时使用默认卷章，预览按码点截取前 160 字', async () => {
    const text = '风'.repeat(159) + '𠮷儿';
    const result = await parseImportDocument({ fileName: '未分章.txt', buffer: Buffer.from('卷二 登岸\n' + text) });
    expect(result.volumes).toEqual([{
      title: '第一卷', wordCount: 161,
      chapters: [{ title: '第一章', contentText: text, wordCount: 161, previewText: '风'.repeat(159) + '𠮷' }],
    }]);
  });

  it('不支持的格式、损坏文档和空白正文给出清晰中文提示', async () => {
    const parse = (fileName: string, text: string) => parseImportDocument({ fileName, buffer: Buffer.from(text) });
    await expect(parse('表格.xlsx', '非文档')).rejects.toThrow('不支持此文件格式');
    await expect(parse('程序.exe', '无')).rejects.toThrow('不支持此文件格式');
    await expect(parse('破损.docx', '非文档')).rejects.toThrow('无法读取 .docx');
    await expect(parse('破损.pdf', '非PDF内容')).rejects.toThrow('有效的 PDF');
    await expect(parse('破损.rtf', '非RTF内容')).rejects.toThrow('有效的 .rtf');
    for (const text of ['', '　\u200b\r\n', '第一卷\n第一章\n  ']) {
      await expect(parse('空.txt', text)).rejects.toThrow('没有有效正文');
    }
  });

  it('从普通 Word 文档的文本、分段和软换行解析标题及正文', async () => {
    const doc = new Document({ sections: [{ children: [
      new Paragraph('卷一 渡口'), new Paragraph('楔子'),
      new Paragraph({ children: [new TextRun('第一段。'), new TextRun({ break: 1, text: '第二段。' })] }),
      new Paragraph('第三段。'),
    ] }] });
    const result = await parseImportDocument({ fileName: '原稿.docx', buffer: await Packer.toBuffer(doc) });
    expect(result.volumes[0]).toMatchObject({
      title: '卷一 渡口', chapters: [{ title: '楔子', contentText: '第一段。\n第二段。\n第三段。' }],
    });
  });

  it('先去掉 Markdown 标题前缀再应用自定义章节正则', async () => {
    const md = '# 卷一\n## 场景 A\n第一幕正文。\n## 场景 B\n第二幕正文。';
    const result = await parseImportDocument({
      fileName: '分幕.md',
      buffer: Buffer.from(md),
      customChapterRegex: '^场景 [A-Z]$',
    });
    expect(result.volumes[0]?.chapters.map((c) => [c.title, c.contentText])).toEqual([
      ['场景 A', '第一幕正文。'],
      ['场景 B', '第二幕正文。'],
    ]);
  });

  it('在解压前拦截声明解压体积超限的异常 DOCX 压缩包', async () => {
    // 构造包含中央目录头 + EOCD 的最小 ZIP 结构，将单条目未压缩大小伪造为 90MB（远超 80MB 预算）
    const fakeName = Buffer.from('word/document.xml', 'utf8');
    const cd = Buffer.alloc(46 + fakeName.length);
    cd.writeUInt32LE(0x02014b50, 0); // central file header signature
    cd.writeUInt32LE(90 * 1024 * 1024, 24); // uncompressed size = 90MB
    cd.writeUInt16LE(fakeName.length, 28); // file name length
    fakeName.copy(cd, 46);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); // end of central dir signature
    eocd.writeUInt16LE(1, 8); // entries on this disk
    eocd.writeUInt16LE(1, 10); // total entries
    eocd.writeUInt32LE(cd.length, 12); // central dir size
    eocd.writeUInt32LE(0, 16); // central dir offset

    await expect(
      parseImportDocument({ fileName: 'boom.docx', buffer: Buffer.concat([cd, eocd]) }),
    ).rejects.toThrow(/解压后体积过大/);

    // 即使 ZIP 头伪造极小的 uncompressedSize，真实解压超出单条目 40MB 预算也必须被立刻拦下
    const compressedBomb = deflateRawSync(Buffer.alloc(42 * 1024 * 1024, 0x41));
    const localHdr = Buffer.alloc(30 + fakeName.length);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(8, 8); // deflate
    localHdr.writeUInt32LE(compressedBomb.length, 18);
    localHdr.writeUInt32LE(100, 22); // 伪造极小未压缩体积
    localHdr.writeUInt16LE(fakeName.length, 26);
    fakeName.copy(localHdr, 30);

    const cdOffset = localHdr.length + compressedBomb.length;
    const lyingCd = Buffer.alloc(46 + fakeName.length);
    lyingCd.writeUInt32LE(0x02014b50, 0);
    lyingCd.writeUInt16LE(8, 10); // deflate
    lyingCd.writeUInt32LE(compressedBomb.length, 20);
    lyingCd.writeUInt32LE(100, 24); // 伪造极小未压缩体积
    lyingCd.writeUInt16LE(fakeName.length, 28);
    lyingCd.writeUInt32LE(0, 42); // local header offset
    fakeName.copy(lyingCd, 46);

    const lyingEocd = Buffer.alloc(22);
    lyingEocd.writeUInt32LE(0x06054b50, 0);
    lyingEocd.writeUInt16LE(1, 8);
    lyingEocd.writeUInt16LE(1, 10);
    lyingEocd.writeUInt32LE(lyingCd.length, 12);
    lyingEocd.writeUInt32LE(cdOffset, 16);

    await expect(
      parseImportDocument({
        fileName: 'lying-bomb.docx',
        buffer: Buffer.concat([localHdr, compressedBomb, lyingCd, lyingEocd]),
      }),
    ).rejects.toThrow(/解压后体积过大/);
  });
});

describe('整书导出与交稿快照', () => {
  it('TXT 包含封面信息和有段落间距的卷章正文', () => {
    const txt = buildWorkTxt(work);
    expect(txt.startsWith('夜渡\n\n作者：林舟\n\n简介：第一章 假标题')).toBe(true);
    expect(txt).toContain('风从何处来\n\n　　灯影映着水面。\n\n卷一');
    expect(txt).toContain('Volume 2\n\n尾声\n\n小船已靠岸。');
  });

  it('DOCX 往返保留任意卷章标题、同名正文行、段间空行和字数', async () => {
    const buffer = await buildWorkDocxBuffer(work);
    const preview = await parseImportDocument({ fileName: '夜渡.docx', buffer });
    expect(preview.totalWords).toBe(workWords());
    expect(preview.totalChapters).toBe(3);
    expect(preview.volumes).toEqual(work.volumes.map(volume => ({
      title: volume.title,
      wordCount: volume.chapters.reduce((sum, chapter) => sum + countNovelWords(chapter.contentText), 0),
      chapters: volume.chapters.map(chapter => ({
        ...chapter, previewText: chapter.contentText, wordCount: countNovelWords(chapter.contentText),
      })),
    })));
  });

  it('并发固化同一交稿只成功一次，文件只读、内容可读且路径限制在导出目录', async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'luobi-'));
    try {
      const exportsDir = join(temporary, 'exports');
      const id = '../不安全/记录';
      const outcomes = await Promise.allSettled([
        writeSubmissionSnapshots(exportsDir, id, work), writeSubmissionSnapshots(exportsDir, id, work),
      ]);
      expect(outcomes.filter(outcome => outcome.status === 'rejected')).toHaveLength(1);
      const saved = outcomes.find(outcome => outcome.status === 'fulfilled');
      if (saved?.status !== 'fulfilled') throw new Error('应当成功固化一份快照');
      const { txtFilePath, docxFilePath, chapterCount, wordCount } = saved.value;
      expect({ chapterCount, wordCount }).toEqual({ chapterCount: 3, wordCount: workWords() });
      for (const file of [txtFilePath, docxFilePath]) {
        expect(isAbsolute(file)).toBe(true);
        expect(relative(exportsDir, file)).toMatch(/^[a-f0-9]+[/\\]manuscript\.(txt|docx)$/u);
        const info = await stat(file);
        expect(info.size).toBeGreaterThan(0);
        expect(info.mode & 0o222).toBe(0);
      }
      expect(await readFile(txtFilePath, 'utf8')).toBe(buildWorkTxt(work));
      const buffer = await readFile(docxFilePath);
      expect((await parseImportDocument({ fileName: '交稿.docx', buffer })).totalWords).toBe(workWords());
      await expect(writeSubmissionSnapshots(exportsDir, id, { ...work, title: '改写' })).rejects.toThrow('已固化');
      expect(await readFile(docxFilePath)).toEqual(buffer);
      expect(await readdir(exportsDir)).toHaveLength(1);
      expect((await readdir(dirname(txtFilePath))).sort()).toEqual(['manuscript.docx', 'manuscript.txt']);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
});

function buildStoredZip(files: Array<{ name: string; content: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const localHdr = Buffer.alloc(30 + nameBuf.length);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0, 8); // store
    localHdr.writeUInt32LE(file.content.length, 18);
    localHdr.writeUInt32LE(file.content.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(localHdr, 30);

    const cdHdr = Buffer.alloc(46 + nameBuf.length);
    cdHdr.writeUInt32LE(0x02014b50, 0);
    cdHdr.writeUInt16LE(20, 4);
    cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt16LE(0, 10);
    cdHdr.writeUInt32LE(file.content.length, 20);
    cdHdr.writeUInt32LE(file.content.length, 24);
    cdHdr.writeUInt16LE(nameBuf.length, 28);
    cdHdr.writeUInt32LE(offset, 42);
    nameBuf.copy(cdHdr, 46);

    localParts.push(localHdr, file.content);
    cdParts.push(cdHdr);
    offset += localHdr.length + file.content.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildMinimalPdf(lines: string[]): Buffer {
  const ops = ['BT', '/F1 12 Tf', '16 TL', '72 720 Td'];
  lines.forEach((line, idx) => {
    const escaped = line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    ops.push(idx === 0 ? `(${escaped}) Tj` : `T* (${escaped}) Tj`);
  });
  ops.push('ET');
  const stream = ops.join('\n');
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, 'ascii')} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];

  const chunks: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [];
  let pos = Buffer.byteLength(chunks[0]!, 'ascii');
  for (const obj of objs) {
    offsets.push(pos);
    chunks.push(obj);
    pos += Buffer.byteLength(obj, 'ascii');
  }
  const xrefPos = pos;
  chunks.push(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`);
  for (const off of offsets) {
    chunks.push(`${String(off).padStart(10, '0')} 00000 n \n`);
  }
  chunks.push(`trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);
  return Buffer.from(chunks.join(''), 'ascii');
}

describe('多格式参考附件与作品导入适配', () => {
  it('解析 Excel（.xlsx / .xls）多工作表与 GBK CSV / TSV 为 Markdown 表格', async () => {
    const wb = XLSX.utils.book_new();
    const sheet1 = XLSX.utils.aoa_to_sheet([
      ['人物姓名', '阵营', '核心秘密'],
      ['沈砚', '玄衣卫', '实为前朝遗孤'],
      ['陆微', '大理寺', '暗中调查渡口失踪案'],
    ]);
    const sheet2 = XLSX.utils.aoa_to_sheet([
      ['卷次', '主线冲突'],
      ['第一卷', '夜雨查案'],
    ]);
    XLSX.utils.book_append_sheet(wb, sheet1, '人物设定');
    XLSX.utils.book_append_sheet(wb, sheet2, '卷纲节奏');

    const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const xlsxRes = await parseChatAttachment('人物与大纲.xlsx', xlsxBuf);
    expect(xlsxRes.formatLabel).toBe('XLSX');
    expect(xlsxRes.text).toContain('### 工作表：人物设定');
    expect(xlsxRes.text).toContain('| 人物姓名 | 阵营 | 核心秘密 |');
    expect(xlsxRes.text).toContain('| 沈砚 | 玄衣卫 | 实为前朝遗孤 |');
    expect(xlsxRes.text).toContain('### 工作表：卷纲节奏');

    const xlsBuf = XLSX.write(wb, { type: 'buffer', bookType: 'biff8' }) as Buffer;
    const xlsRes = await parseChatAttachment('人物设定.xls', xlsBuf);
    expect(xlsRes.formatLabel).toBe('XLS');
    expect(xlsRes.text).toContain('陆微');

    const gbkCsv = iconv.encode('角色,简介\r\n"林舟","行船于夜渡,沉默寡言"\r\n', 'gbk');
    const csvRes = await parseChatAttachment('角色卡.csv', gbkCsv);
    expect(csvRes.text).toContain('| 角色 | 简介 |');
    expect(csvRes.text).toContain('行船于夜渡,沉默寡言');

    const tsvRes = await parseChatAttachment('时间线.tsv', Buffer.from('年份\t事件\n元年\t星陨落\n', 'utf8'));
    expect(tsvRes.text).toContain('| 元年 | 星陨落 |');

    await expect(parseChatAttachment('损坏.xlsx', Buffer.from('not a zip'))).rejects.toThrow('无法读取');
  });

  it('解析 WPS(.wps)、DOCX、RTF、PDF、PPTX 与 UTF-16LE / HTML / JSON 附件，并支持 WPS/RTF 作品导入', async () => {
    // 1. OOXML 格式的 .wps（现代 WPS 默认保存格式）
    const wpsDoc = new Document({
      sections: [
        {
          children: [
            new Paragraph('第一卷 寒江'),
            new Paragraph('第一章 夜泊'),
            new Paragraph('江风掠过船篷，灯火摇曳。'),
          ],
        },
      ],
    });
    const wpsBuf = await Packer.toBuffer(wpsDoc);
    const wpsAttach = await parseChatAttachment('设定稿.wps', wpsBuf);
    expect(wpsAttach.formatLabel).toBe('WPS');
    expect(wpsAttach.text).toContain('江风掠过船篷');

    const wpsImport = await parseImportDocument({ fileName: '寒江记.wps', buffer: wpsBuf });
    expect(wpsImport.detectedEncoding).toBe('WPS');
    expect(wpsImport.totalChapters).toBe(1);
    expect(wpsImport.volumes[0]?.chapters[0]?.title).toBe('第一章 夜泊');

    // 2. RTF（含中文 Unicode \uN 与 GBK \'xx 转义）
    const gbkHex = Array.from(iconv.encode('风雪夜归人', 'gbk'))
      .map((b) => `\\'${b.toString(16).padStart(2, '0')}`)
      .join('');
    const rtfBuf = Buffer.from(
      `{\\rtf1\\ansi{\\fonttbl{\\f0 SimSun;}}\\uc1\\u31532?\\u19968?\\u31456?\\par ${gbkHex}\\par}`,
      'ascii',
    );
    const rtfAttach = await parseChatAttachment('旧稿.rtf', rtfBuf);
    expect(rtfAttach.text).toContain('第一章');
    expect(rtfAttach.text).toContain('风雪夜归人');

    const rtfImport = await parseImportDocument({ fileName: '旧稿.rtf', buffer: rtfBuf });
    expect(rtfImport.detectedEncoding).toBe('RTF');
    expect(rtfImport.volumes[0]?.chapters[0]?.contentText).toContain('风雪夜归人');

    // 3. 有效 PDF 提取文字（含正文与换行）
    const pdfBuf = buildMinimalPdf(['Chapter 1 Midnight Ferry', 'The lantern flickered across the dark river.']);
    const pdfAttach = await parseChatAttachment('资料.pdf', pdfBuf);
    expect(pdfAttach.formatLabel).toBe('PDF');
    expect(pdfAttach.text).toContain('Midnight Ferry');
    expect(pdfAttach.text).toContain('lantern flickered');

    const pdfImport = await parseImportDocument({ fileName: '资料.pdf', buffer: pdfBuf });
    expect(pdfImport.detectedEncoding).toBe('PDF');
    expect(pdfImport.totalChapters).toBe(1);
    expect(pdfImport.volumes[0]?.chapters[0]?.title).toBe('Chapter 1 Midnight Ferry');
    expect(pdfImport.volumes[0]?.chapters[0]?.contentText).toContain('lantern flickered');

    // 4. PPTX / DPS 演示文稿逐页提取
    const pptxBuf = buildStoredZip([
      {
        name: 'ppt/slides/slide2.xml',
        content: Buffer.from(
          '<p:sld><a:p><a:r><a:t>第二页：反派势力 &amp; 暗线</a:t></a:r></a:p></p:sld>',
          'utf8',
        ),
      },
      {
        name: 'ppt/slides/slide1.xml',
        content: Buffer.from(
          '<p:sld><a:p><a:r><a:t>世界观总览</a:t></a:r></a:p></p:sld>',
          'utf8',
        ),
      },
    ]);
    const pptRes = await parseChatAttachment('世界观介绍.pptx', pptxBuf);
    expect(pptRes.text.indexOf('【第 1 页】')).toBeLessThan(pptRes.text.indexOf('【第 2 页】'));
    expect(pptRes.text).toContain('世界观总览');
    expect(pptRes.text).toContain('反派势力 & 暗线');

    // 5. UTF-16LE 带 BOM 文本、HTML 与 JSON
    const utf16Buf = Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode('大纲草稿：云海苍茫', 'utf16-le')]);
    const utf16Res = await parseChatAttachment('记事本.txt', utf16Buf);
    expect(utf16Res.formatLabel).toBe('UTF-16LE');
    expect(utf16Res.text).toBe('大纲草稿：云海苍茫');

    const htmlRes = await parseChatAttachment(
      '考据.html',
      Buffer.from('<html><style>.x{}</style><body><h1>唐代官制</h1><p>尚书省下设六部。</p></body></html>'),
    );
    expect(htmlRes.text).toContain('唐代官制');
    expect(htmlRes.text).toContain('尚书省下设六部。');

    const jsonRes = await parseChatAttachment('属性.json', Buffer.from('{"realm":"筑基","level":3}'));
    expect(jsonRes.text).toContain('"realm": "筑基"');

    // 6. 不支持的格式清晰报错
    await expect(parseChatAttachment('木马.exe', Buffer.from('MZ'))).rejects.toThrow('不支持该文件格式');
  });

  it('表格读取后访问层过滤全部三种保留表名、保留正常大小写变体、按有效表数加标题，且不再导出同步 ZIP 预算', async () => {
    const protoKeysBefore = Object.getOwnPropertyNames(Object.prototype).sort();

    // 1. 同时包含 __proto__ / constructor / prototype、大小写变体 Constructor 与正常表
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['毒1'], ['禁止读入_constructor']]), 'constructor');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['毒2'], ['禁止读入_prototype']]), 'prototype');
    // 通过构造底层 Sheets 映射与 SheetNames 模拟 __proto__ 表名进入工作簿
    wb.SheetNames.push('__proto__');
    Object.defineProperty(wb.Sheets, '__proto__', {
      value: XLSX.utils.aoa_to_sheet([['毒3'], ['禁止读入_proto']]),
      enumerable: true,
      configurable: true,
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['变体'], ['大写变体可读']]), 'Constructor');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['章节', '核心事件'], ['第一章', '寒渊初遇']]), '正常大纲');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;

    const res = await parseChatAttachment('边界表格.xlsx', buf);
    expect(res.text).toContain('寒渊初遇');
    expect(res.text).toContain('大写变体可读');
    expect(res.text).toContain('### 工作表：正常大纲');
    expect(res.text).toContain('### 工作表：Constructor');
    expect(res.text).not.toContain('禁止读入_constructor');
    expect(res.text).not.toContain('禁止读入_prototype');
    expect(res.text).not.toContain('禁止读入_proto');
    expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(protoKeysBefore);

    // 2. 全为危险保留表名时给出清晰的重命名提示
    const wbOnlyBad = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbOnlyBad, XLSX.utils.aoa_to_sheet([['A'], ['B']]), 'constructor');
    XLSX.utils.book_append_sheet(wbOnlyBad, XLSX.utils.aoa_to_sheet([['C'], ['D']]), 'prototype');
    const badOnlyBuf = XLSX.write(wbOnlyBad, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    await expect(parseChatAttachment('全保留名.xlsx', badOnlyBuf)).rejects.toThrow('请重命名工作表后重试');

    // 3. 一张有效表 + 一张空表时，只输出正文表格而不加多余单表标题
    const wbOneValid = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wbOneValid, XLSX.utils.aoa_to_sheet([]), '空白表');
    XLSX.utils.book_append_sheet(wbOneValid, XLSX.utils.aoa_to_sheet([['人物'], ['沈清歌']]), '唯一有效表');
    const oneValidBuf = XLSX.write(wbOneValid, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const oneValidRes = await parseChatAttachment('单有效表.xlsx', oneValidBuf);
    expect(oneValidRes.text).toContain('沈清歌');
    expect(oneValidRes.text).not.toContain('### 工作表：');

    // 4. 紧贴 30 万字符预算边界的多表解析：覆盖 2855、2856、2858 行与超长表头，绝不无提示漏表或越过 30 万上限
    const makeNearCapBuf = (rowCount: number) => {
      const wbNearCap = XLSX.utils.book_new();
      const row100 = ['文'.repeat(100)];
      const nearCapRows: string[][] = [['A']];
      for (let i = 0; i < rowCount; i++) nearCapRows.push(row100);
      XLSX.utils.book_append_sheet(wbNearCap, XLSX.utils.aoa_to_sheet(nearCapRows), '甲表');
      XLSX.utils.book_append_sheet(wbNearCap, XLSX.utils.aoa_to_sheet([['条目'], ['尾表标记']]), '乙表');
      return XLSX.write(wbNearCap, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    };

    const SHEET_TRUNC_NOTICE = '（表格行数较多，已自动截取前段核心内容供参考）';
    for (const rows of [2855, 2856]) {
      const res = await parseChatAttachment(`预算边界_${rows}.xlsx`, makeNearCapBuf(rows));
      expect(res.text).toContain('### 工作表：甲表');
      expect(res.text).toContain('### 工作表：乙表');
      expect(res.text).toContain('尾表标记');
      expect(res.text).not.toContain(SHEET_TRUNC_NOTICE);
      expect(res.text.length).toBeLessThanOrEqual(300_000);
    }

    const res2858 = await parseChatAttachment('预算边界_2858.xlsx', makeNearCapBuf(2858));
    expect(res2858.text).toContain(SHEET_TRUNC_NOTICE);
    expect(res2858.text.length).toBeLessThanOrEqual(300_000);

    // 紧贴 299,999 / 300,000 字符完整容纳边界（不得提前截断）以及三表超限跨表回退（不得超 300,000 或残留空表/重复提示）
    const makeExactSingleBuf = (tailCount: number) => {
      const wbExact = XLSX.utils.book_new();
      const row100 = ['文'.repeat(100)];
      const rows: string[][] = [['A']];
      for (let i = 0; i < 2856; i++) rows.push(row100);
      rows.push(['尾'.repeat(tailCount)]);
      rows.push(['终']);
      XLSX.utils.book_append_sheet(wbExact, XLSX.utils.aoa_to_sheet(rows), '单表');
      return XLSX.write(wbExact, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    };

    for (const [tailCount, expectedLen] of [
      [95, 299_999],
      [96, 300_000],
    ] as const) {
      const bufExact = makeExactSingleBuf(tailCount);
      const rawText = await extractSpreadsheetText(bufExact, '.xlsx');
      const attRes = await parseChatAttachment(`完整容纳_${expectedLen}.xlsx`, bufExact);
      expect(rawText.length).toBe(expectedLen);
      expect(attRes.text.length).toBe(expectedLen);
      expect(rawText).not.toContain(SHEET_TRUNC_NOTICE);
      expect(attRes.text).not.toContain(SHEET_TRUNC_NOTICE);
      expect(rawText.endsWith('| 终 |')).toBe(true);
    }

    const makeTwoOrThreeSheetBuf = (withThird: boolean) => {
      const wbMulti = XLSX.utils.book_new();
      const row100 = ['文'.repeat(100)];
      const rows1: string[][] = [['A']];
      for (let i = 0; i < 2856; i++) rows1.push(row100);
      rows1.push(['尾'.repeat(65)]);
      XLSX.utils.book_append_sheet(wbMulti, XLSX.utils.aoa_to_sheet(rows1), '甲表');
      XLSX.utils.book_append_sheet(wbMulti, XLSX.utils.aoa_to_sheet([['乙']]), '乙表');
      if (withThird) {
        XLSX.utils.book_append_sheet(wbMulti, XLSX.utils.aoa_to_sheet([['丙']]), '丙表');
      }
      return XLSX.write(wbMulti, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    };

    const twoSheetBuf = makeTwoOrThreeSheetBuf(false);
    const twoSheetRaw = await extractSpreadsheetText(twoSheetBuf, '.xlsx');
    const twoSheetAtt = await parseChatAttachment('两表满额.xlsx', twoSheetBuf);
    expect(twoSheetRaw.length).toBe(300_000);
    expect(twoSheetAtt.text.length).toBe(300_000);
    expect(twoSheetRaw).toContain('### 工作表：甲表');
    expect(twoSheetRaw).toContain('### 工作表：乙表');
    expect(twoSheetRaw).not.toContain(SHEET_TRUNC_NOTICE);

    const threeSheetBuf = makeTwoOrThreeSheetBuf(true);
    const threeSheetRaw = await extractSpreadsheetText(threeSheetBuf, '.xlsx');
    const threeSheetAtt = await parseChatAttachment('三表超限回退.xlsx', threeSheetBuf);
    for (const out of [threeSheetRaw, threeSheetAtt.text]) {
      expect(out.length).toBeLessThanOrEqual(300_000);
      expect(out.endsWith(SHEET_TRUNC_NOTICE)).toBe(true);
      expect(out.split(SHEET_TRUNC_NOTICE).length - 1).toBe(1);
      expect(out).not.toContain('### 工作表：乙表');
      expect(out).not.toContain('### 工作表：丙表');
    }

    // 超长表头本身超过 30 万字符时（拆分为 15 列 × 25,000 字）也必须严格截断并附带提示，总长度不超过 300_000
    const wbHugeHeader = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wbHugeHeader,
      XLSX.utils.aoa_to_sheet([
        Array.from({ length: 15 }, () => '标'.repeat(25_000)),
        Array.from({ length: 15 }, () => '数据'),
      ]),
      '超长表头',
    );
    const hugeHeaderBuf = XLSX.write(wbHugeHeader, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const hugeHeaderRes = await parseChatAttachment('超长表头.xlsx', hugeHeaderBuf);
    expect(hugeHeaderRes.text).toContain(SHEET_TRUNC_NOTICE);
    expect(hugeHeaderRes.text.length).toBeLessThanOrEqual(300_000);

    // 5. 守卫：禁止重新引入同步阻塞版 assertSafeZipBudget，统一使用异步流式 assertSafeZipBudgetAsync
    const fileParserMod = (await import('./file-parser.js')) as Record<string, unknown>;
    expect(fileParserMod.assertSafeZipBudget).toBeUndefined();
    expect(typeof fileParserMod.assertSafeZipBudgetAsync).toBe('function');
  });

  it('守卫：表格日历日期（含内置 m/d/yy）在东八区、UTC 与美东均准确且普通长编号/小数绝不丢失精度', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const { spawnSync } = await import('node:child_process');

    const wb = XLSX.utils.book_new();
    const ws: XLSX.WorkSheet = {
      '!ref': 'A1:B6',
      A1: { t: 's', v: '项目' },
      B1: { t: 's', v: '数值' },
      A2: { t: 's', v: '元旦_标准' },
      B2: { t: 'n', v: 45292, z: 'yyyy-mm-dd' },
      A3: { t: 's', v: '元旦_内置' },
      B3: { t: 'n', v: 45292, z: 'm/d/yy' },
      A4: { t: 's', v: '闰日' },
      B4: { t: 'n', v: 45351, z: 'yyyy-mm-dd' },
      A5: { t: 's', v: '长编号' },
      B5: { t: 'n', v: 12345678901234 },
      A6: { t: 's', v: '精确小数' },
      B6: { t: 'n', v: 7.67, z: '0' },
    };
    XLSX.utils.book_append_sheet(wb, ws, '时间线与数值');
    const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const xlsBuf = XLSX.write(wb, { type: 'buffer', bookType: 'biff8' }) as Buffer;

    // 进程内直接验证 XLSX 与 XLS
    const resXlsx = await parseChatAttachment('时间线.xlsx', xlsxBuf);
    const resXls = await parseChatAttachment('时间线.xls', xlsBuf);
    for (const text of [resXlsx.text, resXls.text]) {
      expect(text).toContain('元旦_标准 | 2024-01-01');
      expect(text).toContain('元旦_内置 | 2024-01-01');
      expect(text).toContain('闰日 | 2024-02-29');
      expect(text).toContain('长编号 | 12345678901234');
      expect(text).toContain('精确小数 | 7.67');
      expect(text).not.toContain('2023-12-31');
      expect(text).not.toContain('1.23457E+13');
      expect(text).not.toContain('1/1/24');
    }
    expect(resXls.text).toBe(resXlsx.text);

    // 跨时区子进程一致性校验：使用原生 Node ESM 验证（覆盖 xlsx 默认导出在原生 Node ESM 下 SSF 可用性）
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-tz-date-'));
    try {
      const sampleXlsx = path.join(tmpDir, 'timeline.xlsx');
      const sampleXls = path.join(tmpDir, 'timeline.xls');
      fs.writeFileSync(sampleXlsx, xlsxBuf);
      fs.writeFileSync(sampleXls, xlsBuf);

      // 始终用原生 Node ESM 验证默认导出上的 XLSX.SSF 可用（防止改回命名空间 import * as XLSX 导致原生 Node 下 SSF 缺失）
      const ssfCheck = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          'import x from "xlsx"; if (typeof x.SSF?.is_date !== "function" || typeof x.SSF?.parse_date_code !== "function") process.exit(2);',
        ],
        { cwd: process.cwd(), encoding: 'utf8' },
      );
      expect(ssfCheck.status, `原生 Node ESM 下 xlsx 默认导出缺少 SSF: ${ssfCheck.stderr}`).toBe(0);

      const distParserPath = path.join(process.cwd(), 'dist/lib/file-parser.js');
      const useCompiledDist = fs.existsSync(distParserPath);
      const outputs: string[] = [];
      const tsxBin = path.join(process.cwd(), 'node_modules/.bin/tsx');
      const script = useCompiledDist
        ? `
          import fs from 'node:fs';
          import { parseChatAttachment } from './dist/lib/file-parser.js';
          const r1 = await parseChatAttachment('timeline.xlsx', fs.readFileSync(process.argv[1]));
          const r2 = await parseChatAttachment('timeline.xls', fs.readFileSync(process.argv[2]));
          if (r1.text !== r2.text) {
            console.error('XLS 与 XLSX 输出不一致');
            process.exit(3);
          }
          process.stdout.write(r1.text);
        `
        : `
          import fs from 'node:fs';
          import { parseChatAttachment } from './src/lib/file-parser.ts';
          (async () => {
            const r1 = await parseChatAttachment('timeline.xlsx', fs.readFileSync(process.argv[1]));
            const r2 = await parseChatAttachment('timeline.xls', fs.readFileSync(process.argv[2]));
            if (r1.text !== r2.text) process.exit(3);
            process.stdout.write(r1.text);
          })();
        `;
      for (const tz of ['Asia/Shanghai', 'UTC', 'America/New_York']) {
        const run = useCompiledDist
          ? spawnSync(process.execPath, ['--input-type=module', '-e', script, sampleXlsx, sampleXls], {
              cwd: process.cwd(),
              env: { ...process.env, TZ: tz },
              encoding: 'utf8',
            })
          : spawnSync(tsxBin, ['-e', script, sampleXlsx, sampleXls], {
              cwd: process.cwd(),
              env: { ...process.env, TZ: tz },
              encoding: 'utf8',
            });
        expect(run.status, `TZ=${tz} 子进程失败: ${run.stderr}`).toBe(0);
        expect(run.stdout).toContain('元旦_标准 | 2024-01-01');
        expect(run.stdout).toContain('元旦_内置 | 2024-01-01');
        expect(run.stdout).toContain('闰日 | 2024-02-29');
        expect(run.stdout).toContain('长编号 | 12345678901234');
        expect(run.stdout).toContain('精确小数 | 7.67');
        expect(run.stdout).not.toContain('2023-12-31');
        expect(run.stdout).not.toContain('45292');
        expect(run.stdout).not.toContain('45351');
        outputs.push(run.stdout);
      }
      expect(outputs[0]).toBe(outputs[1]);
      expect(outputs[1]).toBe(outputs[2]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('守卫：根 package.json 与启停/部署脚本的 Node.js 最低版本门槛不低于 @hono/node-server 要求（>=22.12.0）', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const { spawnSync } = await import('node:child_process');
    const repoRoot = path.resolve(process.cwd(), '..');

    const parseMinSemver = (range: string): [number, number, number] => {
      const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(range);
      if (!m) throw new Error(`无法解析 Node.js 版本范围：${range}`);
      return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
    };
    const cmpSemver = (a: [number, number, number], b: [number, number, number]): number => {
      if (a[0] !== b[0]) return a[0] - b[0];
      if (a[1] !== b[1]) return a[1] - b[1];
      return a[2] - b[2];
    };

    const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
      engines?: { node?: string };
    };
    const honoNodePkg = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), 'node_modules/@hono/node-server/package.json'), 'utf8'),
    ) as { engines?: { node?: string } };
    expect(rootPkg.engines?.node, '请在根目录 package.json 中声明 engines.node').toBeTruthy();
    expect(honoNodePkg.engines?.node).toBeTruthy();
    expect(
      cmpSemver(parseMinSemver(rootPkg.engines!.node!), parseMinSemver(honoNodePkg.engines!.node!)),
      `根 package.json engines.node (${rootPkg.engines?.node}) 低于 @hono/node-server 要求 (${honoNodePkg.engines?.node})，请同步上调 package.json、README.md、scripts/start.sh 与 scripts/deploy-linux.sh`,
    ).toBeGreaterThanOrEqual(0);

    // 真实运行 scripts/start.sh 与 scripts/deploy-linux.sh 的版本检查逻辑：22.11 拒绝，22.12 与 24 放行
    const extractVersionCheckSnippet = (scriptFile: string) => {
      const lines = fs.readFileSync(path.join(repoRoot, scriptFile), 'utf8').split(/\r?\n/);
      const startIdx = lines.findIndex((l) => l.startsWith('NODE_RAW='));
      const endIdx = lines.findIndex((l, idx) => idx > startIdx && l.trim() === 'fi');
      expect(startIdx, `${scriptFile} 缺少 NODE_RAW 版本检查段`).toBeGreaterThan(-1);
      expect(endIdx, `${scriptFile} 版本检查段缺少 fi`).toBeGreaterThan(startIdx);
      return ['set -euo pipefail', ...lines.slice(startIdx, endIdx + 1), 'echo VERSION_CHECK_PASSED'].join('\n');
    };

    const tmpBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-node-ver-guard-'));
    try {
      const fakeNodePath = path.join(tmpBinDir, 'node');
      for (const scriptFile of ['scripts/start.sh', 'scripts/deploy-linux.sh']) {
        const snippet = extractVersionCheckSnippet(scriptFile);
        for (const [ver, shouldPass] of [
          ['v22.11.0', false],
          ['v22.12.0', true],
          ['v24.0.0', true],
        ] as const) {
          fs.writeFileSync(fakeNodePath, `#!/usr/bin/env bash\necho "${ver}"\n`, { mode: 0o755 });
          const r = spawnSync('bash', ['-c', snippet], {
            env: { ...process.env, PATH: `${tmpBinDir}:${process.env.PATH || ''}` },
            encoding: 'utf8',
          });
          if (shouldPass) {
            expect(r.status, `${scriptFile} 应放行 ${ver}，实际 stderr=${r.stderr}`).toBe(0);
            expect(r.stdout).toContain('VERSION_CHECK_PASSED');
          } else {
            expect(r.status, `${scriptFile} 应拒绝 ${ver}`).toBe(1);
            expect(r.stderr).toContain('>= 22.12.0');
          }
        }
      }
    } finally {
      fs.rmSync(tmpBinDir, { recursive: true, force: true });
    }
  });
});
