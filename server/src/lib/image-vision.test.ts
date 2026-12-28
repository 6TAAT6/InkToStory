import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { estimateTokens } from '@luobi/shared';
import { createApp, type AppInstance } from '../app.js';
import { loadConfig } from '../config.js';
import { openDatabase } from '../db/index.js';
import { initializeDatabase } from '../db/init.js';
import {
  MAX_IMAGE_ATTACHMENT_BYTES,
  resolveSafeAttachmentPath,
  validateAndInspectImageAttachment,
} from './image-attachment.js';
import { formatUpstreamErrorMessage, isRetryableUpstreamError } from './relay.js';

const TEST_ADMIN_PWD = 'Adm!n_Str0ng_2026#';

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  // 简化 CRC 占位（4 字节），结构长度与 IHDR/IDAT/IEND 完整合规
  const crc = Buffer.alloc(4);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** 构造完整合法的 PNG（含 IHDR + 真实 zlib 压缩 IDAT + IEND） */
function makeValidPng(width = 320, height = 180): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idatData = zlib.deflateSync(Buffer.from([0, 255, 0, 0]));
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idatData), pngChunk('IEND', Buffer.alloc(0))]);
}

/** 构造真实可解码的 1×1 JPEG（完整 SOI + APP0 + DQT + SOF0 + DHT + SOS + 扫描数据 + EOI），并支持指定宽高 */
function makeValidJpeg(width = 640, height = 480): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  // SOF0 (length = 17, 3 components)
  const sof0 = Buffer.alloc(19);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(17, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 3; // 3 components
  // component specs
  sof0[10] = 1; sof0[11] = 0x11; sof0[12] = 0;
  sof0[13] = 2; sof0[14] = 0x11; sof0[15] = 1;
  sof0[16] = 3; sof0[17] = 0x11; sof0[18] = 1;
  // SOS + 扫描数据 + EOI
  const sos = Buffer.from([
    0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00,
    0x3f, 0x00, 0xff, 0xd9,
  ]);
  return Buffer.concat([soi, sof0, sos]);
}

/** 构造完整合法的 1×1 GIF89a（逻辑屏头 + GCT + 0x2C 图像描述符 + LZW 块 + Trailer） */
function makeValidGif(width = 128, height = 96): Buffer {
  const buf = Buffer.alloc(35);
  buf.write('GIF89a', 0, 'ascii');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  buf[10] = 0x80; // GCT flag, 2 colors (6 bytes)
  // 13..18 GCT (6 bytes)
  buf[19] = 0x2c; // Image Descriptor
  buf.writeUInt16LE(0, 20);
  buf.writeUInt16LE(0, 22);
  buf.writeUInt16LE(1, 24);
  buf.writeUInt16LE(1, 26);
  buf[28] = 0x00;
  buf[29] = 0x02; // LZW min code size
  buf[30] = 0x02; // sub-block len = 2
  buf[31] = 0x44;
  buf[32] = 0x01;
  buf[33] = 0x00; // block terminator
  buf[34] = 0x3b; // trailer
  return buf;
}

/** 构造完整合法的 WebP（VP8X + 内嵌 VP8L 图像块，RIFF 长度精确对齐） */
function makeValidWebp(width = 800, height = 600): Buffer {
  const vp8xPayload = Buffer.alloc(10);
  vp8xPayload.writeUIntLE(width - 1, 4, 3);
  vp8xPayload.writeUIntLE(height - 1, 7, 3);
  const vp8x = Buffer.concat([Buffer.from('VP8X', 'ascii'), Buffer.from([10, 0, 0, 0]), vp8xPayload]);

  const vp8lPayload = Buffer.alloc(8);
  vp8lPayload[0] = 0x2f;
  const bits = ((height - 1) << 14) | (width - 1);
  vp8lPayload.writeUInt32LE(bits >>> 0, 1);
  const vp8l = Buffer.concat([Buffer.from('VP8L', 'ascii'), Buffer.from([8, 0, 0, 0]), vp8lPayload]);

  const riffPayload = Buffer.concat([Buffer.from('WEBP', 'ascii'), vp8x, vp8l]);
  const riffSize = Buffer.alloc(4);
  riffSize.writeUInt32LE(riffPayload.length, 0);
  return Buffer.concat([Buffer.from('RIFF', 'ascii'), riffSize, riffPayload]);
}

function extractSessionCookie(resp: Response): string {
  const setCookie = resp.headers.get('set-cookie') || '';
  const match = setCookie.match(/luobi_session=[^;]+/);
  return match ? match[0] : '';
}

function parseSseEvents(raw: string): Array<Record<string, unknown>> {
  return raw
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data:'))
    .map((block) => JSON.parse(block.slice(5).trim()) as Record<string, unknown>);
}

async function startVisionMockServer(
  handler: (body: Record<string, unknown>, callIndex: number, res: http.ServerResponse) => void,
) {
  const receivedBodies: Array<Record<string, unknown>> = [];
  let callIndex = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (req.url?.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-vision-v1' }] }));
      return;
    }
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    receivedBodies.push(body);
    callIndex += 1;
    handler(body, callIndex, res);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    receivedBodies,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function writeSseText(res: http.ServerResponse, text: string) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
  const chunk1 = {
    id: 'chatcmpl-v1',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'mock-vision-v1',
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
  };
  const chunk2 = {
    id: 'chatcmpl-v1',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'mock-vision-v1',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  };
  res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
  res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function writeSseToolCall(
  res: http.ServerResponse,
  toolCallId: string,
  name: string,
  argsObj: Record<string, unknown>,
) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
  });
  const chunk1 = {
    id: 'chatcmpl-tool',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'mock-vision-v1',
    choices: [
      {
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: toolCallId,
              type: 'function',
              function: { name, arguments: JSON.stringify(argsObj) },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  };
  const chunk2 = {
    id: 'chatcmpl-tool',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'mock-vision-v1',
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
  };
  res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
  res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

describe('小豹截图识别、图片安全校验与批量加章工具联动测试', () => {
  let tmpDir: string;
  let instance: AppInstance | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-vision-'));
  });

  afterEach(async () => {
    if (instance) {
      await instance.close();
      instance = undefined;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('图片结构完整性、截断残头拦截、尺寸上限、SVG 拦截与路径穿越防护均准确生效', () => {
    const png = validateAndInspectImageAttachment('a.png', makeValidPng(1280, 720));
    expect(png).toMatchObject({ mimeType: 'image/png', ext: 'png', width: 1280, height: 720 });

    const jpg = validateAndInspectImageAttachment('b.jpg', makeValidJpeg(640, 480));
    expect(jpg).toMatchObject({ mimeType: 'image/jpeg', ext: 'jpg', width: 640, height: 480 });

    const gif = validateAndInspectImageAttachment('c.gif', makeValidGif(128, 96));
    expect(gif).toMatchObject({ mimeType: 'image/gif', ext: 'gif', width: 128, height: 96 });

    const webp = validateAndInspectImageAttachment('d.webp', makeValidWebp(800, 600));
    expect(webp).toMatchObject({ mimeType: 'image/webp', ext: 'webp', width: 800, height: 600 });

    // 截断残头反例必须全部拒绝（防止仅含文件头的损坏图上传）
    const truncatedPng = makeValidPng(320, 180).subarray(0, 24);
    expect(() => validateAndInspectImageAttachment('trunc.png', truncatedPng)).toThrow(/不完整|损坏/);

    const truncatedGif = makeValidGif(64, 64).subarray(0, 12);
    expect(() => validateAndInspectImageAttachment('trunc.gif', truncatedGif)).toThrow(/不完整|损坏/);

    const headerOnlyJpeg = makeValidJpeg(64, 64).subarray(0, 21);
    expect(() => validateAndInspectImageAttachment('trunc.jpg', headerOnlyJpeg)).toThrow(/不完整|损坏/);

    // SOS 后直接跟 EOI、无扫描数据的 JPEG 必须拦截
    const sosDirectEoiJpeg = Buffer.concat([
      makeValidJpeg(64, 64).subarray(0, 21),
      Buffer.from([0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00, 0xff, 0xd9]),
    ]);
    expect(() => validateAndInspectImageAttachment('empty-scan.jpg', sosDirectEoiJpeg)).toThrow(
      /不完整|损坏/,
    );

    // 缺少块终止符 0x00 与尾标 0x3B 的 33 字节截断 GIF 必须拦截
    const truncatedTailGif = makeValidGif(64, 64).subarray(0, 33);
    expect(() => validateAndInspectImageAttachment('no-trailer.gif', truncatedTailGif)).toThrow(
      /不完整|损坏/,
    );

    // 仅 10 字节 VP8 帧头、无位流载荷的 30 字节 WebP 必须拦截
    const headerOnlyVp8Webp = Buffer.alloc(30);
    headerOnlyVp8Webp.write('RIFF', 0, 'ascii');
    headerOnlyVp8Webp.writeUInt32LE(22, 4);
    headerOnlyVp8Webp.write('WEBP', 8, 'ascii');
    headerOnlyVp8Webp.write('VP8 ', 12, 'ascii');
    headerOnlyVp8Webp.writeUInt32LE(10, 16);
    headerOnlyVp8Webp[23] = 0x9d;
    headerOnlyVp8Webp[24] = 0x01;
    headerOnlyVp8Webp[25] = 0x2a;
    headerOnlyVp8Webp.writeUInt16LE(64, 26);
    headerOnlyVp8Webp.writeUInt16LE(64, 28);
    expect(() => validateAndInspectImageAttachment('empty-vp8.webp', headerOnlyVp8Webp)).toThrow(
      /不完整|损坏/,
    );

    const vp8xWithoutImage = Buffer.alloc(30);
    vp8xWithoutImage.write('RIFF', 0, 'ascii');
    vp8xWithoutImage.writeUInt32LE(22, 4);
    vp8xWithoutImage.write('WEBP', 8, 'ascii');
    vp8xWithoutImage.write('VP8X', 12, 'ascii');
    vp8xWithoutImage.writeUInt32LE(10, 16);
    vp8xWithoutImage.writeUIntLE(99, 24, 3);
    vp8xWithoutImage.writeUIntLE(99, 27, 3);
    expect(() => validateAndInspectImageAttachment('trunc.webp', vp8xWithoutImage)).toThrow(
      /不完整|损坏/,
    );

    // SVG 与伪造扩展名必须拦截
    expect(() =>
      validateAndInspectImageAttachment(
        'xss.svg',
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      ),
    ).toThrow(/SVG/);
    expect(() =>
      validateAndInspectImageAttachment('fake.png', Buffer.from('not really a png file')),
    ).toThrow(/仅支持 PNG/);

    // 超出分辨率上限与 10MB 体积上限必须拦截
    expect(() =>
      validateAndInspectImageAttachment('huge.png', makeValidPng(9000, 9000)),
    ).toThrow(/分辨率过高/);
    expect(() =>
      validateAndInspectImageAttachment('big.png', Buffer.alloc(MAX_IMAGE_ATTACHMENT_BYTES + 1)),
    ).toThrow(/10 MB/);

    // 路径穿越拦截
    expect(resolveSafeAttachmentPath(tmpDir, '../escape.png')).toBeNull();
    expect(resolveSafeAttachmentPath(tmpDir, 'sub/file.png')).toBeNull();
    expect(resolveSafeAttachmentPath(tmpDir, 'ok-id_123.png')).toBe(
      path.resolve(tmpDir, 'ok-id_123.png'),
    );
  });

  it('老库 chat_attachments 缺少新列时 initializeDatabase 幂等迁移并保全旧文档记录', () => {
    const dbPath = path.join(tmpDir, 'legacy.sqlite');
    const config = loadConfig({ dataDir: tmpDir, dbPath, initAdminPassword: TEST_ADMIN_PWD });
    const first = openDatabase(dbPath);
    initializeDatabase(first.sqlite, first.db, config);
    first.sqlite.exec(`
      INSERT INTO works (id, owner_id, title, created_at, updated_at)
      SELECT 'w1', id, '旧书', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z' FROM users LIMIT 1;
      DROP TABLE chat_attachments;
      CREATE TABLE chat_attachments (
        id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        file_name TEXT NOT NULL,
        content_text TEXT NOT NULL,
        word_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      INSERT INTO chat_attachments
      SELECT 'att1', 'w1', id, '参考.txt', '旧文档正文', 5, '2026-01-01T00:00:00Z' FROM users LIMIT 1;
    `);
    first.sqlite.close();

    const migrated = openDatabase(dbPath);
    initializeDatabase(migrated.sqlite, migrated.db, config);
    try {
      const row = migrated.sqlite
        .prepare<
          [string],
          { kind: string; mimeType: string; filePath: string; fileSize: number; width: number; height: number; contentText: string }
        >(
          `SELECT kind, mime_type AS mimeType, file_path AS filePath, file_size AS fileSize, width, height, content_text AS contentText FROM chat_attachments WHERE id = ?`,
        )
        .get('att1');
      expect(row).toEqual({
        kind: 'document',
        mimeType: '',
        filePath: '',
        fileSize: 0,
        width: 0,
        height: 0,
        contentText: '旧文档正文',
      });
    } finally {
      migrated.sqlite.close();
    }
  });

  it('视觉/工具错误语义区分：有图 500 反序拒识图不重试、图片格式错单独提示、纯文本工具错不误判为不支持看图', () => {
    const reversed500 = Object.assign(new Error('upstream 500'), {
      statusCode: 500,
      responseBody: JSON.stringify({ error: { message: 'Images are not supported by this model' } }),
    });
    expect(isRetryableUpstreamError(reversed500, { hasImages: true })).toBe(false);
    expect(formatUpstreamErrorMessage(reversed500, { hasImages: true })).toContain('暂不支持识别图片或截图');

    const badImgContent = Object.assign(new Error('400'), {
      statusCode: 400,
      responseBody: JSON.stringify({ error: { message: 'image_url is invalid or malformed' } }),
    });
    expect(isRetryableUpstreamError(badImgContent, { hasImages: true })).toBe(false);
    expect(formatUpstreamErrorMessage(badImgContent, { hasImages: true })).toContain('无法解析这张图片的格式');

    for (const msg of ['Unsupported image type', 'Unsupported image format', '不支持该图片格式']) {
      const fmtErr = Object.assign(new Error('400'), {
        statusCode: 400,
        responseBody: JSON.stringify({ error: { message: msg } }),
      });
      expect(isRetryableUpstreamError(fmtErr, { hasImages: true })).toBe(false);
      expect(formatUpstreamErrorMessage(fmtErr, { hasImages: true })).toContain('无法解析这张图片的格式');
    }

    // 中英文“视觉模型不支持工具”在有图与无图时均不得误报不支持看图
    for (const msg of ['This vision model does not support tools', '当前视觉模型不支持工具调用']) {
      const toolErr = Object.assign(new Error('400'), {
        statusCode: 400,
        responseBody: JSON.stringify({ error: { message: msg } }),
      });
      expect(formatUpstreamErrorMessage(toolErr, { hasImages: false })).not.toContain('图片或截图');
      expect(formatUpstreamErrorMessage(toolErr, { hasImages: true })).not.toContain('图片或截图');
    }
  });

  it('端到端：纯图只读安全边界、多模态转发、错误精准分流、4096 小窗口自动收口、批量插章定位/版本/撤销保护与会话/删书清理', async () => {
    let scenario:
      | 'normal'
      | 'vision_500_reversed'
      | 'text_vision_model_no_tools'
      | 'image_zh_vision_model_no_tools'
      | 'image_tools_fallback'
      | 'small_4096_resume_budget_check'
      | 'batch_insert'
      | 'batch_conflict_target'
      | 'batch_insert_at_start_with_body' = 'normal';
    let firstChapterId = '';
    let vol1Id = '';
    let vol2Id = '';
    let resumeBreakCount = 0;

    const mockServer = await startVisionMockServer((body, _callIndex, res) => {
      if (scenario === 'vision_500_reversed') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Images are not supported by this model.' } }));
        return;
      }
      if (scenario === 'text_vision_model_no_tools') {
        if (Array.isArray(body.tools) && body.tools.length > 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'This vision model does not support tools' } }));
          return;
        }
        writeSseText(res, '工具降级后正常回复。');
        return;
      }
      if (scenario === 'image_zh_vision_model_no_tools') {
        if (Array.isArray(body.tools) && body.tools.length > 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: '当前视觉模型不支持工具调用' } }));
          return;
        }
        writeSseText(res, '中文视觉工具降级后正常识图。');
        return;
      }
      if (scenario === 'small_4096_resume_budget_check') {
        // 严格校验请求总估算（文本+图+工具+max_tokens）不得超过 4096
        const msgs = (body.messages as Array<{ role: string; content: unknown }>) ?? [];
        let reqTokens = 0;
        for (const m of msgs) {
          if (typeof m.content === 'string') {
            reqTokens += estimateTokens(m.content);
          } else if (Array.isArray(m.content)) {
            for (const p of m.content as Array<{ type?: string; text?: string }>) {
              if (p.type === 'text' && p.text) reqTokens += estimateTokens(p.text);
              else if (p.type === 'image_url') reqTokens += 256;
            }
          }
        }
        const maxOut = Number(body.max_tokens ?? body.max_completion_tokens ?? 0);
        if (reqTokens + maxOut > 4096) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `context exceeded: ${reqTokens} + ${maxOut}` } }));
          return;
        }
        if (resumeBreakCount === 0) {
          resumeBreakCount += 1;
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
          const partial = {
            id: 'chatcmpl-partial',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'mock-vision-v1',
            choices: [{ index: 0, delta: { role: 'assistant', content: '续'.repeat(1000) }, finish_reason: null }],
          };
          res.write(`data: ${JSON.stringify(partial)}\n\n`);
          // 模拟底层连接中途意外断开触发自动断点续连
          res.destroy();
          return;
        }
        writeSseText(res, '完美收尾。');
        return;
      }
      if (scenario === 'image_tools_fallback') {
        if (Array.isArray(body.tools) && body.tools.length > 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'This vision model does not support tools' } }));
          return;
        }
        writeSseText(res, '已切回纯识图模式解答。');
        return;
      }
      if (scenario === 'batch_insert') {
        const msgs = (body.messages as Array<{ role: string }>) ?? [];
        if (!msgs.some((m) => m.role === 'tool')) {
          writeSseToolCall(res, 'call_batch_ok', 'batch_create_chapters', {
            insertAfterChapterId: firstChapterId,
            count: 3,
            titlePrefix: '补章',
            titleSuffix: '',
            startNumber: 1,
          });
          return;
        }
        writeSseText(res, '已按截图在第一章后插入 3 章。');
        return;
      }
      if (scenario === 'batch_conflict_target') {
        const msgs = (body.messages as Array<{ role: string }>) ?? [];
        if (!msgs.some((m) => m.role === 'tool')) {
          writeSseToolCall(res, 'call_batch_conflict', 'batch_create_chapters', {
            volumeId: vol2Id,
            insertAtStart: true,
            insertAfterChapterId: firstChapterId,
            count: 2,
          });
          return;
        }
        writeSseText(res, '目标定位参数存在冲突，未做修改。');
        return;
      }
      if (scenario === 'batch_insert_at_start_with_body') {
        const msgs = (body.messages as Array<{ role: string }>) ?? [];
        if (!msgs.some((m) => m.role === 'tool')) {
          writeSseToolCall(res, 'call_batch_start', 'batch_create_chapters', {
            volumeId: vol1Id,
            insertAtStart: true,
            chapters: [
              { title: '卷首新章', contentText: '新章初始正文内容，用于校验移卷保护。', status: 'done' },
            ],
          });
          return;
        }
        writeSseText(res, '已在第一卷卷首插入一章。');
        return;
      }
      writeSseText(res, '已识别截图内容，请告诉我接下来要怎么处理。');
    });

    try {
      instance = createApp({
        dataDir: tmpDir,
        dbPath: path.join(tmpDir, 'test.sqlite'),
        exportsDir: path.join(tmpDir, 'exports'),
        coversDir: path.join(tmpDir, 'covers'),
        attachmentsDir: path.join(tmpDir, 'chat-attachments'),
        initAdminUsername: 'admin',
        initAdminPassword: TEST_ADMIN_PWD,
      });

      const loginResp = await instance.app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
      });
      const adminCookie = extractSessionCookie(loginResp);

      await instance.app.request('/api/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          username: 'other_author',
          displayName: '旁观作者',
          password: 'Other_Password_2026!',
          role: 'author',
        }),
      });
      const otherCookie = extractSessionCookie(
        await instance.app.request('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: 'other_author', password: 'Other_Password_2026!' }),
        }),
      );

      // 配置 32K 大窗口模型 + 4096 小窗口模型
      const provJson = (await (
        await instance.app.request('/api/admin/providers', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            name: '视觉测试通道',
            protocol: 'openai_compatible',
            baseUrl: mockServer.baseUrl,
            apiKey: 'sk-vision-test',
            enabled: true,
          }),
        })
      ).json()) as { provider: { id: string } };

      const largeModelJson = (await (
        await instance.app.request('/api/admin/models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            providerId: provJson.provider.id,
            modelId: 'mock-vision-v1',
            displayName: '视觉大模型',
            contextLimit: 32768,
            maxOutputTokens: 2048,
            isDefaultChat: true,
            enabled: true,
          }),
        })
      ).json()) as { model: { id: string } };

      const smallModelJson = (await (
        await instance.app.request('/api/admin/models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            providerId: provJson.provider.id,
            modelId: 'mock-vision-v1',
            displayName: '4096小模型',
            contextLimit: 4096,
            maxOutputTokens: 2048,
            isDefaultChat: false,
            enabled: true,
          }),
        })
      ).json()) as { model: { id: string } };

      // 创建两卷测试作品
      const workJson = (await (
        await instance.app.request('/api/works', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ title: '截图测试小说' }),
        })
      ).json()) as { workId: string; defaultVolumeId: string; defaultChapterId: string };
      const workId = workJson.workId;
      vol1Id = workJson.defaultVolumeId;
      firstChapterId = workJson.defaultChapterId;
      await instance.app.request(`/api/works/${workId}/chapters/${firstChapterId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ title: '第一章 开端' }),
      });
      const ch2Json = (await (
        await instance.app.request(`/api/works/${workId}/chapters`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ volumeId: vol1Id, title: '第二章 尾声' }),
        })
      ).json()) as { chapter: { id: string; version: number } };
      const ch2Id = ch2Json.chapter.id;

      const vol2Json = (await (
        await instance.app.request(`/api/works/${workId}/volumes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ title: '第二卷 新篇' }),
        })
      ).json()) as { volume: { id: string } };
      vol2Id = vol2Json.volume.id;

      // 1. 上传合法 PNG 并校验响应头 private, no-store 及跨用户隔离 404
      const pngBytes = makeValidPng(800, 450);
      const fd = new FormData();
      fd.append('file', new File([new Uint8Array(pngBytes)], 'ui-shot.png', { type: 'image/png' }));
      const uploadRes = await instance.app.request(`/api/chat/works/${workId}/attachments`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
        body: fd,
      });
      expect(uploadRes.status).toBe(201);
      const attId = ((await uploadRes.json()) as { attachment: { id: string; url: string } }).attachment.id;
      const storedFile = path.join(instance.config.attachmentsDir, `${attId}.png`);

      const selfImgRes = await instance.app.request(`/api/chat/attachments/${attId}/content`, {
        headers: { Cookie: adminCookie },
      });
      expect(selfImgRes.status).toBe(200);
      expect(selfImgRes.headers.get('cache-control')).toBe('private, no-store');
      expect(selfImgRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(selfImgRes.headers.get('content-security-policy')).toBe("default-src 'none'");

      // 校验 ?size=thumb 在极简桩图上平滑回退 200 原图，且在真实可解码 PNG 上产出 WebP 派生图并保持严格私有头
      const fallbackThumbRes = await instance.app.request(`/api/chat/attachments/${attId}/content?size=thumb`, {
        headers: { Cookie: adminCookie },
      });
      expect(fallbackThumbRes.status).toBe(200);
      expect(fallbackThumbRes.headers.get('cache-control')).toBe('private, no-store');

      const { default: sharp } = await import('sharp');
      const realPng = await sharp({
        create: { width: 640, height: 480, channels: 3, background: { r: 64, g: 96, b: 180 } },
      })
        .png()
        .toBuffer();
      const realFd = new FormData();
      realFd.append('file', new File([new Uint8Array(realPng)], 'real-shot.png', { type: 'image/png' }));
      const realUploadRes = await instance.app.request(`/api/chat/works/${workId}/attachments`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
        body: realFd,
      });
      expect(realUploadRes.status).toBe(201);
      const realAttId = ((await realUploadRes.json()) as { attachment: { id: string } }).attachment.id;

      const thumbImgRes = await instance.app.request(`/api/chat/attachments/${realAttId}/content?size=thumb`, {
        headers: { Cookie: adminCookie },
      });
      expect(thumbImgRes.status).toBe(200);
      expect(thumbImgRes.headers.get('content-type')).toBe('image/webp');
      expect(thumbImgRes.headers.get('cache-control')).toBe('private, no-store');
      expect((await thumbImgRes.arrayBuffer()).byteLength).toBeGreaterThan(0);

      const previewImgRes = await instance.app.request(`/api/chat/attachments/${realAttId}/content?size=preview`, {
        headers: { Cookie: adminCookie },
      });
      expect(previewImgRes.status).toBe(200);
      expect(previewImgRes.headers.get('content-type')).toBe('image/webp');
      expect((await previewImgRes.arrayBuffer()).byteLength).toBeGreaterThan(0);

      expect(
        (
          await instance.app.request(`/api/chat/attachments/${attId}/content`, {
            headers: { Cookie: otherCookie },
          })
        ).status,
      ).toBe(404);

      const sessionId = ((
        await (
          await instance.app.request(`/api/chat/works/${workId}/sessions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
            body: JSON.stringify({ mode: 'novel_assistant', modelConfigId: largeModelJson.model.id }),
          })
        ).json()
      ) as { session: { id: string } }).session.id;

      // 2. 带失效附件 ID 必须整轮拒绝 400（不悄悄丢图）
      const missingAttRes = await instance.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ prompt: '看这两张图', attachmentIds: [attId, 'non-existent-att'] }),
      });
      expect(missingAttRes.status).toBe(400);
      expect(mockServer.receivedBodies.length).toBe(0);

      // 3. 纯图无文字发送（阻断 4）：仅暴露 5 个只读工具，严禁包含任何写/删/封面生成工具
      const pureImgRes = await instance.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ prompt: '', attachmentIds: [attId] }),
      });
      expect(pureImgRes.status).toBe(200);
      const pureImgEvents = parseSseEvents(await pureImgRes.text());
      const pureImgAsstId = String(pureImgEvents.find((e) => e.type === 'done')?.assistantMessageId ?? '');
      const pureImgReq = mockServer.receivedBodies[0]!;
      const exposedNames1 = ((pureImgReq.tools as Array<{ function?: { name?: string } }>) ?? []).map(
        (t) => t.function?.name,
      );
      expect(exposedNames1.sort()).toEqual([
        'get_work_overview',
        'query_market_trends',
        'read_chapter',
        'read_entity_detail',
        'search_work_content',
      ]);
      expect(exposedNames1).not.toContain('batch_create_chapters');
      expect(exposedNames1).not.toContain('generate_work_cover');

      // 重生成纯图同样保持只读工具且带回原图
      const beforeRegen = mockServer.receivedBodies.length;
      const regenRes = await instance.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ prompt: '', regenerateFromMessageId: pureImgAsstId }),
      });
      expect(regenRes.status).toBe(200);
      await regenRes.text();
      const regenReq = mockServer.receivedBodies[beforeRegen]!;
      const regenToolNames = ((regenReq.tools as Array<{ function?: { name?: string } }>) ?? []).map(
        (t) => t.function?.name,
      );
      expect(regenToolNames).not.toContain('batch_create_chapters');
      const regenUser = (regenReq.messages as Array<{ role: string; content: unknown }>).find(
        (m) => m.role === 'user',
      );
      expect(Array.isArray(regenUser?.content)).toBe(true);

      // 4. 阻断 7：有图遇 500 反序拒识图不重试 + 失败幂等回放报告 hadError=true
      scenario = 'vision_500_reversed';
      const before500 = mockServer.receivedBodies.length;
      const err500Res = await instance.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          prompt: '看看图',
          attachmentIds: [attId],
          clientRequestId: 'req-fail-vision-1',
        }),
      });
      expect(err500Res.status).toBe(200);
      const err500Events = parseSseEvents(await err500Res.text());
      expect(mockServer.receivedBodies.length - before500).toBe(1);
      expect(err500Events.some((e) => e.type === 'retry')).toBe(false);
      expect(String(err500Events.find((e) => e.type === 'error')?.message)).toContain('暂不支持识别图片或截图');

      // 同 clientRequestId 幂等回放无助手回复时必须标 hadError=true
      const replayFailRes = await instance.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          prompt: '看看图',
          attachmentIds: [attId],
          clientRequestId: 'req-fail-vision-1',
        }),
      });
      const replayFailEvents = parseSseEvents(await replayFailRes.text());
      expect(replayFailEvents.find((e) => e.type === 'done')?.hadError).toBe(true);

      // 5. 阻断 7：纯文本遇 "This vision model does not support tools" 触发工具降级而非误报看图错误
      scenario = 'text_vision_model_no_tools';
      const txtFallbackRes = await instance.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ prompt: '帮我构思一下接下来的剧情' }),
      });
      const txtFallbackEvents = parseSseEvents(await txtFallbackRes.text());
      expect(txtFallbackEvents.some((e) => e.type === 'tool_fallback')).toBe(true);
      expect(txtFallbackEvents.find((e) => e.type === 'done')?.hadError).toBe(false);

      // 带图工具降级后，第 2 次请求的 system 不再指示调用 batch_create_chapters
      scenario = 'image_tools_fallback';
      const beforeImgFb = mockServer.receivedBodies.length;
      const imgFbRes = await instance.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ prompt: '看截图帮我加 3 章', attachmentIds: [attId] }),
      });
      await imgFbRes.text();
      const downgradedReq = mockServer.receivedBodies[beforeImgFb + 1]!;
      const downgradedSys = String(
        (downgradedReq.messages as Array<{ role: string; content: string }>).find((m) => m.role === 'system')
          ?.content ?? '',
      );
      expect(downgradedSys).not.toContain('batch_create_chapters');
      expect(downgradedSys).toContain('未启用工作台写入工具');

      // 带图遇到中文“当前视觉模型不支持工具调用”也应触发工具降级并保留原图重发成功
      scenario = 'image_zh_vision_model_no_tools';
      const beforeZhImg = mockServer.receivedBodies.length;
      const zhImgRes = await instance.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ prompt: '看截图回答', attachmentIds: [attId] }),
      });
      const zhImgEvents = parseSseEvents(await zhImgRes.text());
      expect(mockServer.receivedBodies.length - beforeZhImg).toBe(2);
      expect(zhImgEvents.some((e) => e.type === 'tool_fallback')).toBe(true);
      expect(zhImgEvents.find((e) => e.type === 'done')?.hadError).toBe(false);

      // 6. 阻断 8：4096 小模型自动关闭工具且实际请求预算严守上限（含 1800 字首发 + 1000 字断流续连严格 <= 4096）
      scenario = 'small_4096_resume_budget_check';
      resumeBreakCount = 0;
      const smallResumeRes = await instance.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          prompt: '甲'.repeat(1800),
          contextTurns: 0,
          modelConfigId: smallModelJson.model.id,
        }),
      });
      expect(smallResumeRes.status).toBe(200);
      const smallResumeEvents = parseSseEvents(await smallResumeRes.text());
      expect(smallResumeEvents.some((e) => e.type === 'tool_fallback')).toBe(true);
      expect(smallResumeEvents.some((e) => e.type === 'retry')).toBe(true);
      expect(smallResumeEvents.find((e) => e.type === 'done')?.hadError).toBe(false);

      // 14336 窗口 + 2048 输出 + 1300 字输入：挂全工具装不下时自动关工具重装成功，不误返 400
      const midModelJson = (await (
        await instance.app.request('/api/admin/models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            providerId: provJson.provider.id,
            modelId: 'mock-vision-v1',
            displayName: '14K中等窗口模型',
            contextLimit: 14336,
            maxOutputTokens: 2048,
            isDefaultChat: false,
            enabled: true,
          }),
        })
      ).json()) as { model: { id: string } };
      scenario = 'normal';
      const midFallbackRes = await instance.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          prompt: '甲'.repeat(1300),
          contextTurns: 0,
          modelConfigId: midModelJson.model.id,
        }),
      });
      expect(midFallbackRes.status).toBe(200);
      const midEvents = parseSseEvents(await midFallbackRes.text());
      expect(midEvents.some((e) => e.type === 'tool_fallback')).toBe(true);
      expect(midEvents.find((e) => e.type === 'done')?.hadError).toBe(false);

      const beforeSmall = mockServer.receivedBodies.length;
      const smallTextRes = await instance.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ prompt: '简短聊聊主角动机', modelConfigId: smallModelJson.model.id }),
      });
      expect(smallTextRes.status).toBe(200);
      const smallEvents = parseSseEvents(await smallTextRes.text());
      expect(smallEvents.some((e) => e.type === 'tool_fallback')).toBe(true);
      const smallReq = mockServer.receivedBodies[beforeSmall]!;
      expect(smallReq.tools).toBeUndefined();
      const smallTextCost = estimateTokens(JSON.stringify(smallReq.messages));
      expect(smallTextCost).toBeLessThanOrEqual(4096 - 1638);

      // 上传 4 张大尺寸图（每张 2048×2048 估算 2805 tokens），4096 小模型必须在落库前返回 400
      const bigIds: string[] = [];
      for (let i = 0; i < 2; i++) {
        const bfd = new FormData();
        bfd.append('file', new File([new Uint8Array(makeValidPng(2048, 2048))], `big-${i}.png`, { type: 'image/png' }));
        const br = await instance.app.request(`/api/chat/works/${workId}/attachments`, {
          method: 'POST',
          headers: { Cookie: adminCookie },
          body: bfd,
        });
        bigIds.push(((await br.json()) as { attachment: { id: string } }).attachment.id);
      }
      const overBudgetRes = await instance.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          prompt: '分析这两张大图',
          attachmentIds: bigIds,
          modelConfigId: smallModelJson.model.id,
        }),
      });
      expect(overBudgetRes.status).toBe(400);

      // 7. 阻断 3：冲突定位（第二卷 + insertAtStart + 第一卷第一章锚点）被严格拒收，章节零增量
      scenario = 'batch_conflict_target';
      const conflictRes = await instance.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          prompt: '按截图插章',
          attachmentIds: [attId],
          modelConfigId: largeModelJson.model.id,
        }),
      });
      expect(conflictRes.status).toBe(200);
      await conflictRes.text();
      const workAfterConflict = (await (
        await instance.app.request(`/api/works/${workId}`, { headers: { Cookie: adminCookie } })
      ).json()) as { work: { chapters: Array<{ id: string }> } };
      expect(workAfterConflict.work.chapters.length).toBe(2);

      // 8. 阻断 1 & 2 & 建议 1：卷首插带正文新章 -> 旧章版本递增（旧 expectedVersion PATCH 报 409）+ 卷摘要失效 + 移卷后撤销绝不删新章也不错改他卷
      // 先写一条未锁定自动卷摘要，验证插章会使其失效
      const rawDb = new Database(path.join(tmpDir, 'test.sqlite'));
      rawDb
        .prepare(
          `INSERT INTO volume_memories (id, work_id, volume_id, summary_text, is_locked, updated_at)
           VALUES ('vm1', ?, ?, '旧自动卷摘要', 0, '2026-01-01T00:00:00Z')`,
        )
        .run(workId, vol1Id);
      rawDb.close();
      const ch2Before = (await (
        await instance.app.request(`/api/works/${workId}`, { headers: { Cookie: adminCookie } })
      ).json()) as { work: { chapters: Array<{ id: string; version: number; sortOrder: number }> } };
      const ch2OldVersion = ch2Before.work.chapters.find((c) => c.id === ch2Id)!.version;

      scenario = 'batch_insert_at_start_with_body';
      const insertStartRes = await instance.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          prompt: '帮我在第一卷最前面插一章',
          attachmentIds: [attId],
          modelConfigId: largeModelJson.model.id,
        }),
      });
      const insertStartEvents = parseSseEvents(await insertStartRes.text());
      const insertStartMsgId = String(
        insertStartEvents.find((e) => e.type === 'done')?.assistantMessageId ?? '',
      );

      // 未锁定卷摘要已失效
      const rawDbAfter = new Database(path.join(tmpDir, 'test.sqlite'));
      const vmAfterInsert = rawDbAfter
        .prepare<[string], { id: string }>(`SELECT id FROM volume_memories WHERE volume_id = ?`)
        .get(vol1Id);
      rawDbAfter.close();
      expect(vmAfterInsert).toBeUndefined();

      // 旧 expectedVersion PATCH 顺延旧章必须返回 409
      const stalePatchRes = await instance.app.request(`/api/works/${workId}/chapters/${ch2Id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ sortOrder: 2, expectedVersion: ch2OldVersion }),
      });
      expect(stalePatchRes.status).toBe(409);

      const afterStartWork = (await (
        await instance.app.request(`/api/works/${workId}`, { headers: { Cookie: adminCookie } })
      ).json()) as { work: { chapters: Array<{ id: string; title: string; volumeId: string; sortOrder: number }> } };
      const createdNewCh = afterStartWork.work.chapters.find((c) => c.title === '卷首新章')!;
      expect(createdNewCh).toBeDefined();

      // 手动把新建的「卷首新章」和顺延的「第二章 尾声」移到第二卷（保持同 sortOrder=3）
      expect(
        (
          await instance.app.request(`/api/works/${workId}/chapters/${createdNewCh.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
            body: JSON.stringify({ volumeId: vol2Id, sortOrder: 1 }),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await instance.app.request(`/api/works/${workId}/chapters/${ch2Id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
            body: JSON.stringify({ volumeId: vol2Id, sortOrder: 3 }),
          })
        ).status,
      ).toBe(200);

      // 执行一键撤销：移到第二卷的新章绝不能被删，第二卷中 ch2 的 sortOrder=3 绝不能被改回 2，且必须返回警告
      const undoMovedRes = await instance.app.request(`/api/chat/messages/${insertStartMsgId}/undo`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      expect(undoMovedRes.status).toBe(200);
      const undoMovedJson = (await undoMovedRes.json()) as { warnings: string[] };
      expect(undoMovedJson.warnings.length).toBeGreaterThan(0);

      const afterUndoMoved = (await (
        await instance.app.request(`/api/works/${workId}`, { headers: { Cookie: adminCookie } })
      ).json()) as { work: { chapters: Array<{ id: string; volumeId: string; sortOrder: number }> } };
      const newChStillThere = afterUndoMoved.work.chapters.find((c) => c.id === createdNewCh.id);
      expect(newChStillThere).toMatchObject({ volumeId: vol2Id, sortOrder: 1 });
      const ch2StillInVol2 = afterUndoMoved.work.chapters.find((c) => c.id === ch2Id);
      expect(ch2StillInVol2).toMatchObject({ volumeId: vol2Id, sortOrder: 3 });

      // 9. 正常章后插 3 章 + 一键撤销，逐 ID 精确还原原序号
      scenario = 'batch_insert';
      const batchRes = await instance.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          prompt: '按截图帮我在第一章后面加 3 章',
          attachmentIds: [attId],
          modelConfigId: largeModelJson.model.id,
        }),
      });
      const batchMsgId = String(
        parseSseEvents(await batchRes.text()).find((e) => e.type === 'done')?.assistantMessageId ?? '',
      );
      const undoNormalRes = await instance.app.request(`/api/chat/messages/${batchMsgId}/undo`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
      });
      expect(undoNormalRes.status).toBe(200);
      const afterNormalUndo = (await (
        await instance.app.request(`/api/works/${workId}`, { headers: { Cookie: adminCookie } })
      ).json()) as { work: { chapters: Array<{ id: string; volumeId: string; sortOrder: number }> } };
      const vol1AfterNormalUndo = afterNormalUndo.work.chapters.filter((c) => c.volumeId === vol1Id);
      expect(vol1AfterNormalUndo.map((c) => ({ id: c.id, sortOrder: c.sortOrder }))).toEqual([
        { id: firstChapterId, sortOrder: 1 },
      ]);

      // 9.5 长文档大纲附件（超过常规 28k 自动档位）在 128k 模型下不得误触发 tool_fallback 关闭工作台工具，且须注入防擅自改编与全套落库指引
      const xlModelJson = (await (
        await instance.app.request('/api/admin/models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({
            providerId: provJson.provider.id,
            modelId: 'mock-vision-v1',
            displayName: '128K大模型',
            contextLimit: 128000,
            maxOutputTokens: 8192,
            isDefaultChat: false,
            enabled: true,
          }),
        })
      ).json()) as { model: { id: string } };
      const hugeOutlineForm = new FormData();
      const hugeOutlineText = Array.from(
        { length: 80 },
        (_, i) => `第${i + 1}集：林晚与闺蜜苏晴联手布局商业反击，拆解旧合伙人陷阱并拿下核心渠道。`.repeat(10),
      ).join('\n');
      hugeOutlineForm.append(
        'file',
        new File([Buffer.from(hugeOutlineText, 'utf8')], '做闺蜜1-80集纲.txt', { type: 'text/plain' }),
      );
      const hugeDocUploadRes = await instance.app.request(`/api/chat/works/${workId}/attachments`, {
        method: 'POST',
        headers: { Cookie: adminCookie },
        body: hugeOutlineForm,
      });
      expect(hugeDocUploadRes.status).toBe(201);
      const hugeDocAttId = (
        (await hugeDocUploadRes.json()) as { attachment: { id: string } }
      ).attachment.id;

      scenario = 'normal';
      const beforeHugeDoc = mockServer.receivedBodies.length;
      const hugeDocSendRes = await instance.app.request(`/api/chat/sessions/${sessionId}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          prompt: '帮我把左侧的作品详情、本书总纲、分卷卷纲、每章章纲、人物卡片和世界观设定全部填好',
          attachmentIds: [hugeDocAttId],
          modelConfigId: xlModelJson.model.id,
        }),
      });
      expect(hugeDocSendRes.status).toBe(200);
      const hugeDocEvents = parseSseEvents(await hugeDocSendRes.text());
      expect(hugeDocEvents.some((e) => e.type === 'tool_fallback')).toBe(false);
      expect(hugeDocEvents.find((e) => e.type === 'done')?.hadError).toBe(false);
      const hugeDocReq = mockServer.receivedBodies[beforeHugeDoc]!;
      expect(Array.isArray(hugeDocReq.tools) && hugeDocReq.tools.length > 0).toBe(true);
      const hugeDocSys = String(
        (hugeDocReq.messages as Array<{ role: string; content: string }>).find((m) => m.role === 'system')
          ?.content ?? '',
      );
      expect(hugeDocSys).toContain('【本轮上传文档处理规范】');
      expect(hugeDocSys).toContain('严禁擅自改编');
      expect(hugeDocSys).toContain('update_work_outline');
      expect(hugeDocSys).toContain('update_volume');
      expect(hugeDocSys).toContain('batch_upsert_chapter_outlines');
      expect(hugeDocSys).toContain('batch_upsert_settings');

      // 10. 删除唯一引用该截图的会话：磁盘文件与附件记录被自动回收，再次读取返回 404
      expect(fs.existsSync(storedFile)).toBe(true);
      const delSessRes = await instance.app.request(`/api/chat/sessions/${sessionId}`, {
        method: 'DELETE',
        headers: { Cookie: adminCookie },
      });
      expect(delSessRes.status).toBe(200);
      expect(fs.existsSync(storedFile)).toBe(false);
      expect(
        (
          await instance.app.request(`/api/chat/attachments/${attId}/content`, {
            headers: { Cookie: adminCookie },
          })
        ).status,
      ).toBe(404);

      // 删除作品也一并清理未发出去的大图文件
      const bigFile0 = path.join(instance.config.attachmentsDir, `${bigIds[0]}.png`);
      expect(fs.existsSync(bigFile0)).toBe(true);
      expect(
        (
          await instance.app.request(`/api/works/${workId}`, {
            method: 'DELETE',
            headers: { Cookie: adminCookie },
          })
        ).status,
      ).toBe(200);
      expect(fs.existsSync(bigFile0)).toBe(false);
    } finally {
      await mockServer.close();
    }
  });

  it('守卫：附件与封面并发转码途中删除绝不残留派生/临时文件与内存缓存，动态 GIF 预览保留多帧', async () => {
    const { default: sharp } = await import('sharp');
    const {
      deleteImageAttachmentFile,
      readImageAttachmentVariant,
    } = await import('./image-attachment.js');
    const {
      deleteCoverImageFile,
      readCoverImageVariant,
    } = await import('./cover-gen.js');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-img-race-'));
    const attDir = path.join(tmpRoot, 'att');
    const coverDir = path.join(tmpRoot, 'covers');
    fs.mkdirSync(attDir, { recursive: true });
    fs.mkdirSync(coverDir, { recursive: true });

    try {
      // 1. 构造较大的高分辨率真实 PNG，使 sharp 转码具有真实异步窗口
      const bigPng = await sharp({
        create: { width: 1600, height: 1200, channels: 3, background: { r: 42, g: 88, b: 146 } },
      })
        .png()
        .toBuffer();

      // 附件：并发触发 thumb（同尺寸重复）+ preview 转码，同时立即删除原图
      const attFile = 'race-att-01.png';
      fs.writeFileSync(path.join(attDir, attFile), bigPng);
      const attJobs = Promise.all([
        readImageAttachmentVariant(attDir, attFile, 'image/png', 'thumb'),
        readImageAttachmentVariant(attDir, attFile, 'image/png', 'thumb'),
        readImageAttachmentVariant(attDir, attFile, 'image/png', 'preview'),
      ]);
      deleteImageAttachmentFile(attDir, attFile);
      await attJobs;

      expect(fs.readdirSync(attDir)).toEqual([]);
      expect(await readImageAttachmentVariant(attDir, attFile, 'image/png', 'thumb')).toBeNull();
      expect(await readImageAttachmentVariant(attDir, attFile, 'image/png', 'preview')).toBeNull();
      expect(fs.readdirSync(attDir)).toEqual([]);

      // 封面：并发触发 thumb（同尺寸重复）+ preview 转码，同时立即删除封面
      const coverFile = 'race-work-01-123456.png';
      fs.writeFileSync(path.join(coverDir, coverFile), bigPng);
      const coverJobs = Promise.all([
        readCoverImageVariant(coverDir, coverFile, 'thumb'),
        readCoverImageVariant(coverDir, coverFile, 'thumb'),
        readCoverImageVariant(coverDir, coverFile, 'preview'),
      ]);
      deleteCoverImageFile(coverDir, coverFile);
      await coverJobs;

      expect(fs.readdirSync(coverDir)).toEqual([]);
      expect(await readCoverImageVariant(coverDir, coverFile, 'thumb')).toBeNull();
      expect(await readCoverImageVariant(coverDir, coverFile, 'preview')).toBeNull();
      expect(fs.readdirSync(coverDir)).toEqual([]);

      // 2. 动态两帧 GIF：thumb 仍产出轻量静态 WebP，preview 直接保留多帧原 GIF
      const framePixels = Buffer.alloc(16 * 32 * 4, 200);
      for (let i = 16 * 16 * 4; i < framePixels.length; i += 4) {
        framePixels[i] = 30;
        framePixels[i + 1] = 120;
        framePixels[i + 2] = 220;
        framePixels[i + 3] = 255;
      }
      const animGif = await sharp(framePixels, {
        raw: { width: 16, height: 32, channels: 4, pageHeight: 16 },
      })
        .gif()
        .toBuffer();
      const animMeta = await sharp(animGif, { animated: true }).metadata();
      expect(animMeta.pages).toBe(2);

      const gifFile = 'anim-two-frames.gif';
      fs.writeFileSync(path.join(attDir, gifFile), animGif);
      const gifThumb = await readImageAttachmentVariant(attDir, gifFile, 'image/gif', 'thumb');
      const gifPreview = await readImageAttachmentVariant(attDir, gifFile, 'image/gif', 'preview');
      expect(gifThumb).toBeTruthy();
      expect(gifThumb!.mime).toBe('image/webp');
      expect(gifPreview).toBeTruthy();
      expect(gifPreview!.mime).toBe('image/gif');
      const previewMeta = await sharp(gifPreview!.bytes, { animated: true }).metadata();
      expect(previewMeta.pages).toBe(2);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
