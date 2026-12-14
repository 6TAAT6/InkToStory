import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import mammoth from 'mammoth';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type AppInstance } from './app.js';
import { chapters, users, volumes, works } from './db/schema.js';
import { createUserSession } from './lib/auth.js';
import { parseImportDocument } from './lib/importer.js';
import { buildZipBuffer } from './lib/zip-writer.js';

// 从中央目录定位本地记录，独立核验偏移、文件名、压缩长度和校验和。
function unpack(zip: Buffer) {
  expect(zip.subarray(0, 2).toString()).toBe('PK');
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  const files = new Map<string, Buffer>();
  let pos = zip.readUInt32LE(end + 16);
  for (let n = 0; n < zip.readUInt16LE(end + 10); n++) {
    expect(zip.readUInt32LE(pos)).toBe(0x02014b50);
    expect(zip.readUInt16LE(pos + 8)).toBe(0x0800);
    const offset = zip.readUInt32LE(pos + 42);
    const length = zip.readUInt16LE(pos + 28);
    const name = zip.toString('utf8', pos + 46, pos + 46 + length);
    expect(zip.readUInt32LE(offset)).toBe(0x04034b50);
    expect(zip.readUInt16LE(offset + 6)).toBe(0x0800);
    expect(zip.toString('utf8', offset + 30, offset + 30 + length)).toBe(name);
    const start = offset + 30 + length;
    const data = inflateRawSync(zip.subarray(start, start + zip.readUInt32LE(pos + 20)));
    expect(data.length).toBe(zip.readUInt32LE(pos + 24));
    expect(crc32(data)).toBe(zip.readUInt32LE(pos + 16));
    expect(crc32(data)).toBe(zip.readUInt32LE(offset + 14));
    expect(files.has(name)).toBe(false);
    files.set(name, data);
    pos += 46 + length;
  }
  expect(pos).toBe(end);
  return files;
}

describe('作品直接导出', () => {
  let instance: AppInstance;
  let cookie: string;
  const root = mkdtempSync(join(tmpdir(), 'luobi-export-'));
  const now = new Date().toISOString();
  const timestamps = { createdAt: now, updatedAt: now };
  beforeAll(() => {
    instance = createApp({
      dataDir: root, dbPath: ':memory:', initAdminUsername: 'admin',
      initAdminPassword: 'Export-Local-Test-2026!', initAdminDisplayName: '测试作者',
      appSecret: 'local-export-only-secret-0123456789',
    }, { startMemoryWorker: false, startTrendsWorker: false });
    const db = instance.dbCtx.db;
    const ownerId = db.select().from(users).get()!.id;
    cookie = 'luobi_session=' + createUserSession(db, ownerId).token;
    db.insert(users).values({
      id: 'other', username: 'other', displayName: '另一作者', passwordHash: '无', ...timestamps,
    }).run();
    for (const id of ['book', 'empty', 'other', 'large']) {
      db.insert(works).values({
        id, title: '云舟', ownerId: id === 'other' ? 'other' : ownerId, synopsis: '全书简介', ...timestamps,
      }).run();
    }
    for (const id of ['v2', 'v1', 'other', 'large']) {
      db.insert(volumes).values({
        id, workId: id.startsWith('v') ? 'book' : id, title: id === 'v1' ? '上卷' : '下卷',
        outlineText: '卷纲内容', sortOrder: 0, ...timestamps,
      }).run();
    }
    for (const [id, volumeId, sortOrder, title, contentText] of [
      ['z', 'v2', 0, '同名/章', '远行。'],
      ['b', 'v1', 2, '同名/章', '登舟。'],
      ['a', 'v1', 2, '无数字的章名', '风起。\r\n \n\n雨落。'],
      ['other', 'other', 0, '其他作品', '绝密。'],
    ] as const) {
      db.insert(chapters).values({
        id, workId: id === 'other' ? 'other' : 'book', volumeId, sortOrder, title, contentText, ...timestamps,
      }).run();
    }
    instance.dbCtx.sqlite.exec("WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<501) " +
      "INSERT INTO chapters (id, work_id, volume_id, title, created_at, updated_at) " +
      "SELECT 'c'||n,'large','large','章'||n,'','' FROM seq");
  });
  afterAll(() => {
    instance.close();
    rmSync(root, { recursive: true, force: true });
  });
  function post(input: object, id = 'book', auth = cookie) {
    return instance.app.request('/api/works/' + id + '/export', {
      method: 'POST', headers: { Cookie: auth, 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    });
  }
  async function download(input: object, name: string) {
    const res = await post(input);
    expect(res.status).toBe(200);
    const ext = name.split('.').at(-1)!;
    expect(res.headers.get('Content-Disposition')).toBe(
      'attachment; filename="export.' + ext + '"; filename*=UTF-8\'\'' + encodeURIComponent(name));
    expect(res.headers.get('Content-Type')).toBe(ext === 'zip' ? 'application/zip' :
      ext === 'txt' ? 'text/plain; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(Number(res.headers.get('Content-Length'))).toBe(bytes.length);
    return bytes;
  }
  async function asText(buffer: Buffer, format: string) {
    return format === 'txt' ? buffer.toString() : (await mammoth.extractRawText({ buffer })).value;
  }

  it.each(['txt', 'docx'])('单章 %s 只输出章节标题与非空正文，导入还原原章名', async format => {
    const fileName = '《云舟》-无数字的章名.' + format;
    const buffer = await download({ scope: 'single', chapterIds: ['a'], format, includeMetadata: true }, fileName);
    expect((await asText(buffer, format)).trim()).toBe('无数字的章名\n\n风起。\n\n雨落。');
    if (format === 'docx') {
      const doc = await parseImportDocument({ fileName, buffer });
      expect(doc.totalChapters).toBe(1);
      expect(doc.volumes[0]?.chapters[0]).toMatchObject({ title: '无数字的章名', contentText: '风起。\n雨落。' });
    }
  });

  it.each(['txt', 'docx'])('合并选章 %s 去重，按真实卷章序，支持显式附上元数据', async format => {
    const input = { scope: 'selected', chapterIds: ['z', 'a', 'a'], format };
    const name = '《云舟》-精选2章.' + format;
    const text = await asText(await download(input, name), format);
    expect(text).toMatch(/云舟[\s\S]*上卷[\s\S]*风起[\s\S]*下卷[\s\S]*远行/);
    expect(text).not.toMatch(/测试作者|全书简介|卷纲内容|登舟/);
    const withMeta = await asText(await download({ ...input, includeMetadata: true }, name), format);
    expect(withMeta).toContain('简介：全书简介');
    expect(withMeta).toContain('卷纲：卷纲内容');
    expect(withMeta).not.toContain('登舟');
  });

  it.each(['txt', 'docx'])('分章打包 %s 包含可读中文文件名及对应正文', async format => {
    const zip = await download({ scope: 'selected', chapterIds: ['z', 'b'], format, bundleMode: 'per_chapter_zip' },
      '《云舟》-精选2章.zip');
    const files = unpack(zip);
    expect([...files.keys()]).toEqual(['001-同名_章.' + format, '002-同名_章.' + format]);
    const texts = await Promise.all([...files.values()].map(async data => (await asText(data, format)).trim()));
    expect(texts).toEqual(['同名/章\n\n登舟。', '同名/章\n\n远行。']);
  });

  it.each(['txt', 'docx'])('整书 %s 默认含作者、简介、卷纲和全部正文', async format => {
    const file = await download({ scope: 'all', format }, '《云舟》.' + format);
    const text = await asText(file, format);
    expect(text.replace(/\s/g, '')).toMatch(/云舟作者：测试作者简介：全书简介上卷卷纲：卷纲内容.*风起.*登舟.*下卷.*远行/);
    expect(text).not.toContain('绝密');
  });

  it('超过五万字的合并选章经后台线程生成，仍不附带作者与卷纲', async () => {
    const sql = instance.dbCtx.sqlite;
    sql.prepare("UPDATE chapters SET content_text=? WHERE id='c1'").run('月'.repeat(50001));
    const res = await post({ scope: 'selected', chapterIds: ['c2', 'c1'], format: 'docx' }, 'large');
    expect(res.status).toBe(200);
    const text = await asText(Buffer.from(await res.arrayBuffer()), 'docx');
    expect(text).toContain('月'.repeat(50001));
    expect(text).not.toMatch(/作者：|全书简介|卷纲内容/);
  });

  it('拒绝空书、错误参数、缺失或跨作品章节、未登录与越权请求，限制整书打包 500 章', async () => {
    const all = { scope: 'all', format: 'txt' };
    expect((await post(all, 'book', '')).status).toBe(401);
    expect((await post(all, 'other')).status).toBe(404);
    expect((await post(all, 'empty')).status).toBe(400);
    for (const input of [
      { scope: 'single', chapterIds: ['a', 'a'] }, { scope: 'selected', chapterIds: [] },
      { scope: 'selected', chapterIds: ['a', 'other'] }, { scope: 'single', chapterIds: ['missing'] },
      { scope: 'all', format: 'pdf' },
    ]) expect([400, 404]).toContain((await post({ ...all, ...input })).status);
    const limit = await post({ ...all, bundleMode: 'per_chapter_zip' }, 'large');
    expect(limit.status).toBe(400);
    expect(await limit.json()).toEqual({ error: '单次分章打包最多支持 500 章，请分批勾选或改用合并导出' });
    expect((await post(all, 'large')).status).toBe(200);
  });

  it('ZIP 清洗路径和控制字符，重名递增加后缀，长名保留扩展名', () => {
    const names = [' .风/雨.txt', '风:雨.txt', '风\u0000雨.txt', '𠮷'.repeat(200) + '.docx'];
    const files = unpack(buildZipBuffer(names.map(name => ({ name, data: '内容' }))));
    const result = [...files.keys()];
    expect(result.slice(0, 3)).toEqual(['风_雨.txt', '风_雨(2).txt', '风_雨(3).txt']);
    expect(result[3]).toMatch(/^𠮷+\.docx$/u);
    expect(Buffer.byteLength(result[3]!)).toBeLessThanOrEqual(240);
  });

  it('【防回归-阻断11/12/13 & 建议03】501章合并自选通过、并列排序与目录一致、单章/分章ZIP卸载工作线程与单条ZIP一致', async () => {
    const sql = instance.dbCtx.sqlite;
    // 1. 阻断 11：501 章自选合并 TXT 成功（200），分章 ZIP 返回 400；重复 ID 去重至 500 章分章 ZIP 通过
    const largeIds = sql
      .prepare("SELECT id FROM chapters WHERE work_id='large' ORDER BY sort_order ASC, created_at ASC, id ASC")
      .pluck()
      .all() as string[];
    expect(largeIds.length).toBeGreaterThanOrEqual(501);
    const merged501 = await post({ scope: 'selected', chapterIds: largeIds.slice(0, 501), format: 'txt', bundleMode: 'merged' }, 'large');
    expect(merged501.status).toBe(200);
    const zip501 = await post({ scope: 'selected', chapterIds: largeIds.slice(0, 501), format: 'txt', bundleMode: 'per_chapter_zip' }, 'large');
    expect(zip501.status).toBe(400);
    const zip500WithDup = await post(
      { scope: 'selected', chapterIds: [...largeIds.slice(0, 500), largeIds[0]!], format: 'txt', bundleMode: 'per_chapter_zip' },
      'large',
    );
    expect(zip500WithDup.status).toBe(200);

    // 2. 阻断 12：相同 sortOrder 且 createdAt 与 id 字典序相反时，导出顺序与 GET /api/works/:id 目录完全一致
    sql.prepare("UPDATE chapters SET sort_order=1, created_at='2026-01-01T00:00:01Z' WHERE id='b'").run();
    sql.prepare("UPDATE chapters SET sort_order=1, created_at='2026-01-01T00:00:02Z' WHERE id='a'").run();
    const detailRes = await instance.app.request('/api/works/book', { headers: { Cookie: cookie } });
    const detail = (await detailRes.json()) as { work: { chapters: Array<{ id: string; title: string }> } };
    const catalogPair = detail.work.chapters.filter((c) => c.id === 'a' || c.id === 'b').map((c) => c.id);
    expect(catalogPair).toEqual(['b', 'a']);
    const txtOrderRes = await post({ scope: 'selected', chapterIds: ['a', 'b'], format: 'txt', bundleMode: 'merged' });
    const txtOrder = await txtOrderRes.text();
    expect(txtOrder.indexOf('登舟')).toBeLessThan(txtOrder.indexOf('风起'));

    // 3. 建议 03：selected + per_chapter_zip 即使只有 1 章也返回合法 ZIP（MIME/魔数一致）
    const singleZipRes = await post({ scope: 'selected', chapterIds: ['a'], format: 'txt', bundleMode: 'per_chapter_zip' });
    expect(singleZipRes.status).toBe(200);
    expect(singleZipRes.headers.get('content-type')).toBe('application/zip');
    const singleZipBuf = Buffer.from(await singleZipRes.arrayBuffer());
    expect(singleZipBuf.subarray(0, 2).toString('ascii')).toBe('PK');
    expect(unpack(singleZipBuf).size).toBe(1);

    // 4. 阻断 13：超过 5 万字的单章 DOCX 与分章 DOCX ZIP 均正常生成合法文件
    sql.prepare("UPDATE chapters SET content_text=? WHERE id='c1'").run('星'.repeat(50005));
    const bigSingle = await post({ scope: 'single', chapterIds: ['c1'], format: 'docx' }, 'large');
    expect(bigSingle.status).toBe(200);
    const bigSingleText = await asText(Buffer.from(await bigSingle.arrayBuffer()), 'docx');
    expect(bigSingleText).toContain('星'.repeat(50005));

    const bigZip = await post({ scope: 'selected', chapterIds: ['c1', 'c2'], format: 'docx', bundleMode: 'per_chapter_zip' }, 'large');
    expect(bigZip.status).toBe(200);
    const bigZipFiles = unpack(Buffer.from(await bigZip.arrayBuffer()));
    expect(bigZipFiles.size).toBe(2);
    const firstEntryBuf = [...bigZipFiles.values()][0]!;
    expect(await asText(firstEntryBuf, 'docx')).toContain('星'.repeat(50005));
  });
});
