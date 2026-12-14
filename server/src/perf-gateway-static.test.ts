import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createAdaptorServer } from '@hono/node-server';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, type AppInstance } from './app.js';
import {
  isLoopbackAddress,
  isTrustedGatewayRequest,
  loadConfig,
} from './config.js';
import { startGatewayServer, type GatewayHandle } from './gateway.js';
import {
  createApiBodyLimitMiddleware,
  resolveApiBodyLimit,
} from './lib/body-limit.js';
import { createApiCompressionMiddleware } from './lib/compress.js';
import { signWebhookPayload } from './lib/crypto.js';
import {
  StaticAssetCache,
  makeStrongEtag,
  matchesIfNoneMatch,
  negotiateEncoding,
} from './lib/static-cache.js';
import { createVersionInfoProvider } from './lib/version.js';

const TEST_ADMIN_PWD = 'Perf_Adm!n_2026#';

const tempDirs: string[] = [];
const activeApps: AppInstance[] = [];
const activeGateways: GatewayHandle[] = [];
const activeHttpServers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackHttpServer(server: http.Server): http.Server {
  activeHttpServers.push(server);
  return server;
}

async function listenServer(server: http.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  return typeof addr === 'object' && addr ? addr.port : 0;
}

async function rawHttpRequest(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  agent?: http.Agent;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: options.method ?? 'GET',
        headers: options.headers,
        agent: options.agent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.once('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (activeGateways.length > 0) {
    await activeGateways.pop()!.close();
  }
  while (activeHttpServers.length > 0) {
    const srv = activeHttpServers.pop()!;
    if ('closeAllConnections' in srv && typeof srv.closeAllConnections === 'function') {
      srv.closeAllConnections();
    }
    await new Promise<void>((r) => srv.close(() => r()));
  }
  while (activeApps.length > 0) {
    activeApps.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('包 2 性能与稳定性验收：静态预压缩缓存、API 动态压缩、分级限体、网关连接池与代理门禁', () => {
  it('静态资源三表示真实字节强 ETag、Accept-Encoding 权重/q=0/*、If-None-Match 304、冷 HEAD/Range 与预算降级', async () => {
    const distDir = makeTempDir('luobi-static-dist-');
    const legacyDir = makeTempDir('luobi-static-legacy-');
    const outsideDir = makeTempDir('luobi-static-outside-');

    fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    const jsBody = Buffer.from(`export const novel = "${'落笔成章长篇创作'.repeat(300)}";`);
    const bigBody = Buffer.from('X'.repeat(50_000));
    fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>OK</body></html>');
    fs.writeFileSync(path.join(distDir, 'assets', 'main-abc.js'), jsBody);
    fs.writeFileSync(path.join(distDir, 'assets', 'huge-file.js'), bigBody);
    fs.writeFileSync(path.join(distDir, 'assets', 'main-abc.js.map'), '{"map":true}');
    fs.writeFileSync(path.join(distDir, 'assets', 'UPPER.JS.MAP'), '{"map":true}');

    // 符号链接越界测试
    const outsideSecret = path.join(outsideDir, 'secret.js');
    fs.writeFileSync(outsideSecret, 'SECRET');
    fs.symlinkSync(outsideSecret, path.join(distDir, 'assets', 'escape.js'));

    // legacy 目录文件（不预载，按需回退 + 有界 LRU）
    const legacyA = Buffer.from(`// legacy-A\n${'A'.repeat(2000)}`);
    const legacyB = Buffer.from(`// legacy-B\n${'B'.repeat(2000)}`);
    const legacyColdHead = Buffer.from(`// legacy-head\n${'H'.repeat(1500)}`);
    fs.writeFileSync(path.join(legacyDir, 'old-a.js'), legacyA);
    fs.writeFileSync(path.join(legacyDir, 'old-b.js'), legacyB);
    fs.writeFileSync(path.join(legacyDir, 'old-head.js'), legacyColdHead);

    const cache = new StaticAssetCache({
      distRoot: distDir,
      legacyAssetsRoot: legacyDir,
      isProduction: true,
      maxFileBytes: 32_768, // huge-file.js (50KB) 超过单文件上限，应降级流式直出且不入缓存
      distMaxTotalBytes: 256 * 1024,
      legacyMaxTotalBytes: 4000, // 仅能容纳 1 个 legacy 条目（三表示合计约 2KB+），第二个将触发 LRU 淘汰
      precompressConcurrency: 4,
    });
    await cache.preloadPromise;

    // 预载不碰 legacyAssetsRoot，也不把超预算的 huge-file.js 放进 distCache
    expect(cache.getStats().legacyEntries).toBe(0);
    expect(cache.getStats().distEntries).toBe(2); // index.html + assets/main-abc.js

    // 1. 三种表示各自对应真实输出字节的强 ETag，且内容解压后 100% 一致
    const respBr = (await cache.serveRequest(
      new Request('http://local/assets/main-abc.js', { headers: { 'Accept-Encoding': 'br, gzip' } }),
      '/assets/main-abc.js',
    ))!;
    expect(respBr.status).toBe(200);
    expect(respBr.headers.get('content-encoding')).toBe('br');
    expect(respBr.headers.get('vary')).toContain('Accept-Encoding');
    const brBuf = Buffer.from(await respBr.arrayBuffer());
    expect(respBr.headers.get('etag')).toBe(makeStrongEtag(brBuf));
    expect(zlib.brotliDecompressSync(brBuf).equals(jsBody)).toBe(true);

    const respGzip = (await cache.serveRequest(
      new Request('http://local/assets/main-abc.js', {
        headers: { 'Accept-Encoding': 'gzip;q=0.9, br;q=0.5' },
      }),
      '/assets/main-abc.js',
    ))!;
    expect(respGzip.status).toBe(200);
    expect(respGzip.headers.get('content-encoding')).toBe('gzip');
    const gzipBuf = Buffer.from(await respGzip.arrayBuffer());
    expect(respGzip.headers.get('etag')).toBe(makeStrongEtag(gzipBuf));
    expect(zlib.gunzipSync(gzipBuf).equals(jsBody)).toBe(true);

    const respId = (await cache.serveRequest(
      new Request('http://local/assets/main-abc.js', {
        headers: { 'Accept-Encoding': 'br;q=0, gzip;q=0' },
      }),
      '/assets/main-abc.js',
    ))!;
    expect(respId.status).toBe(200);
    expect(respId.headers.get('content-encoding')).toBeNull();
    const idBuf = Buffer.from(await respId.arrayBuffer());
    expect(respId.headers.get('etag')).toBe(makeStrongEtag(idBuf));
    expect(idBuf.equals(jsBody)).toBe(true);

    // 三个强 ETag 互不相同
    expect(new Set([respBr.headers.get('etag'), respGzip.headers.get('etag'), respId.headers.get('etag')]).size).toBe(3);

    // 2. Accept-Encoding 通配 * 与全部 q=0 返回 406
    expect(
      negotiateEncoding('*;q=0.5', new Set(['br', 'gzip', 'identity'])),
    ).toBe('br');
    const resp406 = (await cache.serveRequest(
      new Request('http://local/assets/main-abc.js', {
        headers: { 'Accept-Encoding': 'br;q=0, gzip;q=0, identity;q=0' },
      }),
      '/assets/main-abc.js',
    ))!;
    expect(resp406.status).toBe(406);

    // 3. If-None-Match 弱比较按选中表示生效（br ETag 给 gzip 不误返 304）
    const brEtag = respBr.headers.get('etag')!;
    const hit304 = (await cache.serveRequest(
      new Request('http://local/assets/main-abc.js', {
        headers: { 'Accept-Encoding': 'br', 'If-None-Match': `W/${brEtag}` },
      }),
      '/assets/main-abc.js',
    ))!;
    expect(hit304.status).toBe(304);
    expect(hit304.headers.get('etag')).toBe(brEtag);

    const missCrossEnc = (await cache.serveRequest(
      new Request('http://local/assets/main-abc.js', {
        headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': brEtag },
      }),
      '/assets/main-abc.js',
    ))!;
    expect(missCrossEnc.status).toBe(200);
    expect(missCrossEnc.headers.get('content-encoding')).toBe('gzip');
    expect(matchesIfNoneMatch(`"other", W/${brEtag}`, brEtag)).toBe(true);
    expect(matchesIfNoneMatch('*', brEtag)).toBe(true);

    // 4. 冷 HEAD 与冷 Range(206) 绝不写入 legacy 缓存
    const coldHead = (await cache.serveRequest(
      new Request('http://local/assets/old-head.js', {
        method: 'HEAD',
        headers: { 'Accept-Encoding': 'br' },
      }),
      '/assets/old-head.js',
    ))!;
    expect(coldHead.status).toBe(200);
    expect(coldHead.headers.get('content-encoding')).toBe('br');
    expect(Number(coldHead.headers.get('content-length'))).toBeGreaterThan(0);
    expect((await coldHead.arrayBuffer()).byteLength).toBe(0);
    expect(cache.getStats().legacyEntries).toBe(0);

    const coldRange = (await cache.serveRequest(
      new Request('http://local/assets/old-head.js', {
        headers: { Range: 'bytes=0-15' },
      }),
      '/assets/old-head.js',
    ))!;
    expect(coldRange.status).toBe(206);
    expect(coldRange.headers.get('content-range')).toBe(`bytes 0-15/${legacyColdHead.byteLength}`);
    expect((await coldRange.text())).toBe(legacyColdHead.subarray(0, 16).toString('utf8'));
    expect(cache.getStats().legacyEntries).toBe(0);

    // 5. 热/冷条件与范围请求 RFC 9110 验证顺序（HEAD+Range->200、过期/弱 If-Range->200、If-None-Match+Range->304）
    const idEtag = respId.headers.get('etag')!;
    const hotHeadRange = (await cache.serveRequest(
      new Request('http://local/assets/main-abc.js', {
        method: 'HEAD',
        headers: { Range: 'bytes=0-11' },
      }),
      '/assets/main-abc.js',
    ))!;
    expect(hotHeadRange.status).toBe(200);
    expect((await hotHeadRange.arrayBuffer()).byteLength).toBe(0);

    const hotInmRange = (await cache.serveRequest(
      new Request('http://local/assets/main-abc.js', {
        headers: { 'If-None-Match': idEtag, Range: 'bytes=0-11' },
      }),
      '/assets/main-abc.js',
    ))!;
    expect(hotInmRange.status).toBe(304);

    const hotStaleIfRange = (await cache.serveRequest(
      new Request('http://local/assets/main-abc.js', {
        headers: { 'If-Range': '"stale-etag"', Range: 'bytes=0-11' },
      }),
      '/assets/main-abc.js',
    ))!;
    expect(hotStaleIfRange.status).toBe(200);
    expect((await hotStaleIfRange.arrayBuffer()).byteLength).toBe(jsBody.byteLength);

    const hotWeakIfRange = (await cache.serveRequest(
      new Request('http://local/assets/main-abc.js', {
        headers: { 'If-Range': `W/${idEtag}`, Range: 'bytes=0-11' },
      }),
      '/assets/main-abc.js',
    ))!;
    expect(hotWeakIfRange.status).toBe(200);

    const hotMatchingIfRange = (await cache.serveRequest(
      new Request('http://local/assets/main-abc.js', {
        headers: { 'If-Range': idEtag, Range: 'bytes=0-11' },
      }),
      '/assets/main-abc.js',
    ))!;
    expect(hotMatchingIfRange.status).toBe(206);
    expect(await hotMatchingIfRange.text()).toBe('export const');

    const badRange = (await cache.serveRequest(
      new Request('http://local/assets/main-abc.js', { headers: { Range: 'bytes=999999-1000000' } }),
      '/assets/main-abc.js',
    ))!;
    expect(badRange.status).toBe(416);

    // 冷文件条件顺序验证（保持不入 legacyCache）
    const coldHeadEtag = makeStrongEtag(legacyColdHead);
    const coldHeadRange = (await cache.serveRequest(
      new Request('http://local/assets/old-head.js', {
        method: 'HEAD',
        headers: { Range: 'bytes=0-15' },
      }),
      '/assets/old-head.js',
    ))!;
    expect(coldHeadRange.status).toBe(200);
    expect(cache.getStats().legacyEntries).toBe(0);

    const coldInmRange = (await cache.serveRequest(
      new Request('http://local/assets/old-head.js', {
        headers: { 'If-None-Match': coldHeadEtag, Range: 'bytes=0-15' },
      }),
      '/assets/old-head.js',
    ))!;
    expect(coldInmRange.status).toBe(304);
    expect(cache.getStats().legacyEntries).toBe(0);

    const coldStaleIfRange = (await cache.serveRequest(
      new Request('http://local/assets/old-head.js', {
        headers: { 'If-Range': '"old-version"', Range: 'bytes=0-15' },
      }),
      '/assets/old-head.js',
    ))!;
    expect(coldStaleIfRange.status).toBe(200);
    expect((await coldStaleIfRange.arrayBuffer()).byteLength).toBe(legacyColdHead.byteLength);
    expect(cache.getStats().legacyEntries).toBe(0);

    // 超大文件流式直出：同样遵循 HEAD+Range->200、过期 If-Range->200、identity;q=0->406
    const hugeResp = (await cache.serveRequest(
      new Request('http://local/assets/huge-file.js', { headers: { 'Accept-Encoding': 'br' } }),
      '/assets/huge-file.js',
    ))!;
    expect(hugeResp.status).toBe(200);
    expect((await hugeResp.arrayBuffer()).byteLength).toBe(50_000);
    expect(cache.getStats().distEntries).toBe(2); // 未入缓存

    const hugeHeadRange = (await cache.serveRequest(
      new Request('http://local/assets/huge-file.js', {
        method: 'HEAD',
        headers: { Range: 'bytes=0-9' },
      }),
      '/assets/huge-file.js',
    ))!;
    expect(hugeHeadRange.status).toBe(200);

    const hugeStaleIfRange = (await cache.serveRequest(
      new Request('http://local/assets/huge-file.js', {
        headers: { 'If-Range': '"any-etag"', Range: 'bytes=0-9' },
      }),
      '/assets/huge-file.js',
    ))!;
    expect(hugeStaleIfRange.status).toBe(200);
    expect((await hugeStaleIfRange.arrayBuffer()).byteLength).toBe(50_000);

    const huge406 = (await cache.serveRequest(
      new Request('http://local/assets/huge-file.js', {
        headers: { 'Accept-Encoding': 'br, identity;q=0' },
      }),
      '/assets/huge-file.js',
    ))!;
    expect(huge406.status).toBe(406);

    // 6. legacy-web-assets 按需回退 + LRU 有界淘汰
    const legA = (await cache.serveRequest(
      new Request('http://local/assets/old-a.js', { headers: { 'Accept-Encoding': 'gzip' } }),
      '/assets/old-a.js',
    ))!;
    expect(legA.status).toBe(200);
    expect(cache.getStats().legacyEntries).toBe(1);

    const legB = (await cache.serveRequest(
      new Request('http://local/assets/old-b.js', { headers: { 'Accept-Encoding': 'gzip' } }),
      '/assets/old-b.js',
    ))!;
    expect(legB.status).toBe(200);
    expect(cache.getStats().legacyEntries).toBe(1); // 超出 4000B 预算自动淘汰 old-a.js
    expect(cache.getStats().legacyTotalBytes).toBeLessThanOrEqual(4000);

    // 7. 安全拦截：大小写 .map、../、符号链接越界全部返回 null (404)
    expect(await cache.serveRequest(new Request('http://local/assets/main-abc.js.map'), '/assets/main-abc.js.map')).toBeNull();
    expect(await cache.serveRequest(new Request('http://local/assets/UPPER.JS.MAP'), '/assets/UPPER.JS.MAP')).toBeNull();
    expect(await cache.serveRequest(new Request('http://local/assets/escape.js'), '/assets/escape.js')).toBeNull();
    expect(await cache.serveRequest(new Request('http://local/assets/../index.html'), '/assets/../index.html')).toBeNull();
  });

  it('API 动态压缩：>1KB JSON 启用 br/gzip，跳过小包、Content-Disposition、no-transform、未知流与 SSE', async () => {
    const app = new Hono();
    app.use('/api/*', createApiCompressionMiddleware({ thresholdBytes: 1024 }));

    const largePayload = { items: Array.from({ length: 80 }, (_, i) => ({ id: i, text: '落笔成章动态压缩校验数据' })) };
    app.get('/api/large', (c) => c.json(largePayload));
    app.get('/api/small', (c) => c.json({ ok: true }));
    app.get('/api/download', () => {
      const body = '导出纯文本章节内容'.repeat(200);
      return new Response(body, {
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': 'attachment; filename="manuscript.txt"',
          'Content-Length': String(Buffer.byteLength(body)),
        },
      });
    });
    app.get('/api/no-transform', (c) => {
      c.header('Cache-Control', 'no-store, no-transform');
      return c.json(largePayload);
    });

    let releaseUnknownStream!: () => void;
    app.get('/api/unknown-stream', () => {
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode('FIRST_CHUNK_NOW\n'));
          releaseUnknownStream = () => {
            ctrl.enqueue(new TextEncoder().encode('SECOND_CHUNK_LATER\n'));
            ctrl.close();
          };
        },
      });
      return new Response(stream, {
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    });

    let releaseSse!: () => void;
    app.get('/api/sse', () => {
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(`data: ${'S'.repeat(2000)}\n\n`));
          releaseSse = () => {
            ctrl.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
            ctrl.close();
          };
        },
      });
      return new Response(stream, {
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    });

    // 1. 大 JSON -> br & gzip
    const brRes = await app.request('/api/large', { headers: { 'Accept-Encoding': 'br, gzip' } });
    expect(brRes.status).toBe(200);
    expect(brRes.headers.get('content-encoding')).toBe('br');
    expect(brRes.headers.get('vary')).toContain('Accept-Encoding');
    const brRaw = Buffer.from(await brRes.arrayBuffer());
    expect(JSON.parse(zlib.brotliDecompressSync(brRaw).toString('utf8'))).toEqual(largePayload);

    const gzRes = await app.request('/api/large', { headers: { 'Accept-Encoding': 'gzip' } });
    expect(gzRes.headers.get('content-encoding')).toBe('gzip');
    const gzRaw = Buffer.from(await gzRes.arrayBuffer());
    expect(JSON.parse(zlib.gunzipSync(gzRaw).toString('utf8'))).toEqual(largePayload);

    // 2. 小包、Content-Disposition、no-transform 不压缩
    const smallRes = await app.request('/api/small', { headers: { 'Accept-Encoding': 'br, gzip' } });
    expect(smallRes.headers.get('content-encoding')).toBeNull();

    const dlRes = await app.request('/api/download', { headers: { 'Accept-Encoding': 'br, gzip' } });
    expect(dlRes.headers.get('content-encoding')).toBeNull();

    const ntRes = await app.request('/api/no-transform', { headers: { 'Accept-Encoding': 'br, gzip' } });
    expect(ntRes.headers.get('content-encoding')).toBeNull();

    // 3. 未知流与 SSE 绝对跳过压缩且首帧立即送达（绝不阻塞等流结束）
    const streamRes = await app.request('/api/unknown-stream', { headers: { 'Accept-Encoding': 'br, gzip' } });
    expect(streamRes.headers.get('content-encoding')).toBeNull();
    const sReader = streamRes.body!.getReader();
    const sFirst = await sReader.read();
    expect(new TextDecoder().decode(sFirst.value)).toContain('FIRST_CHUNK_NOW');
    releaseUnknownStream();
    await sReader.read();
    await sReader.read();

    const sseRes = await app.request('/api/sse', { headers: { 'Accept-Encoding': 'br, gzip' } });
    expect(sseRes.headers.get('content-encoding')).toBeNull();
    const sseReader = sseRes.body!.getReader();
    const sseFirst = await sseReader.read();
    expect(new TextDecoder().decode(sseFirst.value)).toContain('SSSS');
    releaseSse();
    await sseReader.read();
    await sseReader.read();
  });

  it('API 动态压缩真实 TCP HTTP 防回归：Content-Length 严格等于压缩后实际线缆字节、过时强 ETag 清除、Vary 合并且不挂起', async () => {
    const app = new Hono();
    app.use('/api/*', createApiCompressionMiddleware({ thresholdBytes: 1024 }));

    const largePayload = {
      works: Array.from({ length: 100 }, (_, i) => ({
        id: `work-${i}`,
        title: `落笔成章长篇小说标题-${i}`,
        synopsis: '这是用于验证真实 TCP 压缩后 Content-Length 与线缆字节完全一致的测试文本。',
      })),
    };
    app.get('/api/works-tcp', (c) => {
      c.header('ETag', '"strong-uncompressed-etag"');
      c.header('Vary', 'Origin');
      return c.json(largePayload);
    });
    app.get('/api/works-weak-etag', (c) => {
      c.header('ETag', 'W/"weak-etag"');
      return c.json(largePayload);
    });
    // 构造真随机高熵字节（压后体积严格 >= 原体积）且走明确 Content-Length 的 arrayBuffer() 分支
    const incompressibleBuf = crypto.randomBytes(2048);
    expect(zlib.gzipSync(incompressibleBuf, { level: 6 }).byteLength).toBeGreaterThanOrEqual(
      incompressibleBuf.byteLength,
    );
    app.get('/api/incompressible-text', () => {
      return new Response(new Uint8Array(incompressibleBuf), {
        status: 200,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': String(incompressibleBuf.byteLength),
        },
      });
    });

    const tcpServer = trackHttpServer(
      createAdaptorServer({ fetch: app.fetch, hostname: '127.0.0.1' }) as http.Server,
    );
    const port = await listenServer(tcpServer);

    // 1. Brotli 真实 TCP 响应必须立刻结束且 Content-Length === 实际收到的压缩字节数
    const brTcp = await Promise.race([
      rawHttpRequest({
        port,
        path: '/api/works-tcp',
        headers: { 'Accept-Encoding': 'br, gzip' },
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('TCP br 响应挂起超时，疑似 Content-Length 与压缩字节不匹配')), 2000),
      ),
    ]);
    expect(brTcp.status).toBe(200);
    expect(brTcp.headers['content-encoding']).toBe('br');
    expect(Number(brTcp.headers['content-length'])).toBe(brTcp.body.byteLength);
    expect(brTcp.body.byteLength).toBeLessThan(Buffer.byteLength(JSON.stringify(largePayload)));
    expect(brTcp.headers['etag']).toBeUndefined();
    expect(String(brTcp.headers['vary'] || '')).toContain('Origin');
    expect(String(brTcp.headers['vary'] || '')).toContain('Accept-Encoding');
    expect(JSON.parse(zlib.brotliDecompressSync(brTcp.body).toString('utf8'))).toEqual(largePayload);

    // 2. Gzip 真实 TCP 响应同样严格一致
    const gzTcp = await Promise.race([
      rawHttpRequest({
        port,
        path: '/api/works-tcp',
        headers: { 'Accept-Encoding': 'gzip' },
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('TCP gzip 响应挂起超时')), 2000),
      ),
    ]);
    expect(gzTcp.status).toBe(200);
    expect(gzTcp.headers['content-encoding']).toBe('gzip');
    expect(Number(gzTcp.headers['content-length'])).toBe(gzTcp.body.byteLength);
    expect(gzTcp.headers['etag']).toBeUndefined();
    expect(JSON.parse(zlib.gunzipSync(gzTcp.body).toString('utf8'))).toEqual(largePayload);

    // 3. 弱 ETag 保留，同时 Content-Length 仍严格等于压缩字节数
    const weakTcp = await rawHttpRequest({
      port,
      path: '/api/works-weak-etag',
      headers: { 'Accept-Encoding': 'br' },
    });
    expect(weakTcp.status).toBe(200);
    expect(weakTcp.headers['content-encoding']).toBe('br');
    expect(Number(weakTcp.headers['content-length'])).toBe(weakTcp.body.byteLength);
    expect(weakTcp.headers['etag']).toBe('W/"weak-etag"');

    // 4. 压缩无收益（经 arrayBuffer 读取的有界 text/plain）：必须重建完整原正文，绝不返回已消费流！
    const noGainTcp = await rawHttpRequest({
      port,
      path: '/api/incompressible-text',
      headers: { 'Accept-Encoding': 'gzip' },
    });
    expect(noGainTcp.status).toBe(200);
    expect(noGainTcp.headers['content-encoding']).toBeUndefined();
    expect(Number(noGainTcp.headers['content-length'])).toBe(incompressibleBuf.byteLength);
    expect(noGainTcp.body.equals(incompressibleBuf)).toBe(true);
    expect(String(noGainTcp.headers['vary'] || '')).toContain('Accept-Encoding');

    // 5. 携带请求 Range 的 JSON 请求直接跳过动态压缩
    const rangeJsonTcp = await rawHttpRequest({
      port,
      path: '/api/works-tcp',
      headers: { 'Accept-Encoding': 'gzip', Range: 'bytes=0-127' },
    });
    expect(rangeJsonTcp.status).toBe(200);
    expect(rangeJsonTcp.headers['content-encoding']).toBeUndefined();
  });

  it('version.ts 生产模式热路径零同步 statSync，versionOverride 即时生效', () => {
    const dataDir = makeTempDir('luobi-ver-cache-data-');
    const distDir = makeTempDir('luobi-ver-cache-dist-');
    fs.writeFileSync(
      path.join(distDir, 'version.json'),
      JSON.stringify({
        version: '2.1.0',
        buildId: '2.1.0-prod',
        builtAt: '2026-12-10T10:00:00.000Z',
        minCompatibleVersion: '2.0.0',
      }),
    );

    const cfg = loadConfig({
      dataDir,
      webDistDir: distDir,
      isProduction: true,
    });
    const provider = createVersionInfoProvider(cfg);
    try {
      const statSpy = vi.spyOn(fs, 'statSync');
      const existsSpy = vi.spyOn(fs, 'existsSync');
      for (let i = 0; i < 20; i++) {
        const info = provider.getVersionInfo();
        expect(info.version).toBe('2.1.0');
        expect(info.buildId).toBe('2.1.0-prod');
      }
      expect(statSpy).not.toHaveBeenCalled();
      expect(existsSpy).not.toHaveBeenCalled();
    } finally {
      provider.stop?.();
    }
  });

  it('精确分级限体矩阵：32M/40M 导入、22M 附件、16M 富文本/大纲、1M 原始正文 HMAC 回调、5M chunked 413', async () => {
    const tmpDir = makeTempDir('luobi-body-limit-');
    const cfg = loadConfig({ dataDir: tmpDir });

    // 1. 精确规则矩阵断言
    expect(resolveApiBodyLimit('POST', '/api/works/import/preview', cfg)?.maxBytes).toBe(32 * 1024 * 1024);
    expect(resolveApiBodyLimit('POST', '/api/works/import/confirm', cfg)?.maxBytes).toBe(40 * 1024 * 1024);
    expect(resolveApiBodyLimit('POST', '/api/chat/works/w1/attachments', cfg)?.maxBytes).toBe(22 * 1024 * 1024);
    expect(resolveApiBodyLimit('PATCH', '/api/works/w1', cfg)?.maxBytes).toBe(16 * 1024 * 1024);
    expect(resolveApiBodyLimit('POST', '/api/works/w1/volumes', cfg)?.maxBytes).toBe(16 * 1024 * 1024);
    expect(resolveApiBodyLimit('PATCH', '/api/works/w1/volumes/v1', cfg)?.maxBytes).toBe(16 * 1024 * 1024);
    expect(resolveApiBodyLimit('POST', '/api/works/w1/chapters', cfg)?.maxBytes).toBe(16 * 1024 * 1024);
    expect(resolveApiBodyLimit('PATCH', '/api/works/w1/chapters/c1', cfg)?.maxBytes).toBe(16 * 1024 * 1024);
    expect(resolveApiBodyLimit('POST', '/api/submissions/callback', cfg)?.maxBytes).toBe(1 * 1024 * 1024);
    expect(resolveApiBodyLimit('POST', '/api/works', cfg)?.maxBytes).toBe(5 * 1024 * 1024);
    expect(resolveApiBodyLimit('GET', '/api/works', cfg)).toBeNull();

    // 2. 端到端中间件拦截（含无 Content-Length chunked 413 与回调原正文流不重序列化验签）
    const limitApp = new Hono();
    limitApp.onError((err, c) => {
      if (err.name === 'BodyTooLargeError') {
        return c.json({ error: err.message }, 413);
      }
      return c.json({ error: 'internal' }, 500);
    });
    limitApp.use(
      '/api/*',
      createApiBodyLimitMiddleware(
        loadConfig({
          dataDir: tmpDir,
          jsonBodyLimitBytes: 2048,
          editorJsonBodyLimitBytes: 8192,
        }),
      ),
    );
    limitApp.post('/api/works', async (c) => c.json({ len: (await c.req.text()).length }));
    limitApp.patch('/api/works/:workId/chapters/:chapterId', async (c) =>
      c.json({ len: (await c.req.text()).length }),
    );
    limitApp.post('/api/submissions/callback', async (c) => {
      const raw = await c.req.text();
      const sig = c.req.header('x-luobi-signature') || '';
      const expected = signWebhookPayload(raw, 'hmac-secret-key');
      return c.json({ rawMatched: sig === expected, raw }, sig === expected ? 200 : 401);
    });

    // 普通写接口 chunked > 2048B 返回 413
    const chunkedOver5m = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new Uint8Array(1500).fill(97));
        ctrl.enqueue(new Uint8Array(1500).fill(98));
        ctrl.close();
      },
    });
    const overOrdinary = await limitApp.request('/api/works', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: chunkedOver5m,
      // @ts-expect-error Node fetch duplex option
      duplex: 'half',
    });
    expect(overOrdinary.status).toBe(413);

    // 富文本写接口 6000B <= 8192B 放行，> 8192B 返回 413
    const okEditor = await limitApp.request('/api/works/w1/chapters/c1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentText: '正'.repeat(1800) }),
    });
    expect(okEditor.status).toBe(200);

    const overEditor = await limitApp.request('/api/works/w1/chapters/c1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: 'x'.repeat(9000),
    });
    expect(overEditor.status).toBe(413);

    // 回调接口在中间件层前置拦截超限 Content-Length（1 MiB）
    const overCallback = await limitApp.request('/api/submissions/callback', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(1024 * 1024 + 10),
      },
      body: 'a'.repeat(1024 * 1024 + 10),
    });
    expect(overCallback.status).toBe(413);

    // 3. 真实鉴权保存路由透传限体验收（PATCH /api/works/:workId/chapters/:chapterId）
    const realApp = createApp(
      {
        dataDir: makeTempDir('luobi-real-limit-'),
        initAdminPassword: TEST_ADMIN_PWD,
      },
      { startMemoryWorker: false, startTrendsWorker: false },
    );
    activeApps.push(realApp);

    const loginRes = await realApp.app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
    });
    expect(loginRes.status).toBe(200);
    const adminCookie = (loginRes.headers.get('set-cookie') || '').match(/luobi_session=[^;]+/)?.[0] || '';

    const createWorkRes = await realApp.app.request('/api/works', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ title: '真实透传限体测试作品' }),
    });
    expect(createWorkRes.status).toBe(201);
    const { workId, defaultChapterId } = (await createWorkRes.json()) as {
      workId: string;
      defaultChapterId: string;
    };

    // 未登录向真实章节保存接口发流式请求：透传限体不在鉴权前预缓冲，直接命中 401
    let unauthReadCount = 0;
    const unauthStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        unauthReadCount += 1;
        ctrl.enqueue(new Uint8Array(64 * 1024).fill(65));
        if (unauthReadCount >= 10) ctrl.close();
      },
    });
    const unauthResp = await realApp.app.request(`/api/works/${workId}/chapters/${defaultChapterId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: unauthStream,
      // @ts-expect-error Node fetch duplex option
      duplex: 'half',
    });
    expect(unauthResp.status).toBe(401);
    expect(unauthReadCount).toBeLessThanOrEqual(2);

    // 登录后发送 6 MiB 真实大章正文（超过普通 5 MiB 默认，但在 16 MiB 富文本上限内）保存成功 200
    const bigChapterJson = JSON.stringify({
      contentText: '落笔成章长篇测试正文。'.repeat(200_000), // ~6.6 MB UTF-8
      expectedVersion: 1,
    });
    expect(Buffer.byteLength(bigChapterJson)).toBeGreaterThan(5 * 1024 * 1024);
    expect(Buffer.byteLength(bigChapterJson)).toBeLessThan(16 * 1024 * 1024);
    const saveBigRes = await realApp.app.request(`/api/works/${workId}/chapters/${defaultChapterId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: bigChapterJson,
    });
    expect(saveBigRes.status).toBe(200);

    // 登录后流式 chunked 发送 > 16 MiB 至真实章节保存接口：透传中止并返回 413（绝不被 .catch(()=>null) 吞为 400）
    const over16mStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        const chunk = new Uint8Array(1024 * 1024).fill(97);
        for (let i = 0; i < 17; i++) ctrl.enqueue(chunk);
        ctrl.close();
      },
    });
    const over16mRes = await realApp.app.request(`/api/works/${workId}/chapters/${defaultChapterId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: over16mStream,
      // @ts-expect-error Node fetch duplex option
      duplex: 'half',
    });
    expect(over16mRes.status).toBe(413);

    // 登录后流式 chunked 发送 > 5 MiB 至普通写接口 POST /api/works：精准返回 413
    const over5mWorkStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        const chunk = new Uint8Array(1024 * 1024).fill(98);
        for (let i = 0; i < 6; i++) ctrl.enqueue(chunk);
        ctrl.close();
      },
    });
    const over5mWorkRes = await realApp.app.request('/api/works', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: over5mWorkStream,
      // @ts-expect-error Node fetch duplex option
      duplex: 'half',
    });
    expect(over5mWorkRes.status).toBe(413);

    // 真实交稿回调路由：1 MiB chunked 超限 413 + 含 UTF-8 BOM 原始字节直接算 HMAC 验签
    await realApp.app.request('/api/admin/submission-webhook', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        webhookUrl: 'https://example.internal/hook',
        webhookSecret: 'real-cb-secret',
        enabled: false,
      }),
    });
    const subCreate = await realApp.app.request(`/api/submissions/works/${workId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ note: '回调验签测试' }),
    });
    expect(subCreate.status).toBe(201);
    const { submission } = (await subCreate.json()) as { submission: { id: string } };

    const bomRawBytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(
        JSON.stringify({ submissionId: submission.id, status: 'approved', message: 'BOM 原字节验签' }),
        'utf8',
      ),
    ]);
    const bomCbRes = await realApp.app.request('/api/submissions/callback', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-luobi-signature': signWebhookPayload(bomRawBytes, 'real-cb-secret'),
      },
      body: new Uint8Array(bomRawBytes),
    });
    expect(bomCbRes.status).toBe(200);

    const over1mCbStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(new Uint8Array(600 * 1024).fill(97));
        ctrl.enqueue(new Uint8Array(600 * 1024).fill(98));
        ctrl.close();
      },
    });
    const over1mCbRes = await realApp.app.request('/api/submissions/callback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: over1mCbStream,
      // @ts-expect-error Node fetch duplex option
      duplex: 'half',
    });
    expect(over1mCbRes.status).toBe(413);
  });

  it('两层代理信任与 TRUST_GATEWAY_HEADERS 门禁：网关伪造转发头清洗、新旧混跑防护与 Origin 403', async () => {
    const tmpDir = makeTempDir('luobi-trust-gw-');
    const upstreamFile = path.join(tmpDir, 'active-upstream.json');

    // 1. 网关转发头清洗测试（直连模式 vs 受信任代理模式）
    let lastSeenHeaders: http.IncomingHttpHeaders = {};
    const echoServer = trackHttpServer(
      http.createServer((req, res) => {
        lastSeenHeaders = req.headers;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }),
    );
    const echoPort = await listenServer(echoServer);
    fs.writeFileSync(upstreamFile, JSON.stringify({ host: '127.0.0.1', port: echoPort, slot: 'a' }));

    const gwDirect = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      upstreamFile,
      defaultUpstream: { host: '127.0.0.1', port: echoPort, slot: 'a' },
      trustUpstreamProxy: false,
    });
    activeGateways.push(gwDirect);

    const spoofRes = await rawHttpRequest({
      port: gwDirect.port,
      path: '/api/ping',
      headers: {
        Host: `127.0.0.1:${gwDirect.port}`,
        'X-Forwarded-For': '8.8.8.8',
        'X-Real-IP': '8.8.8.8',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'evil.attacker.com',
        Forwarded: 'for=8.8.8.8;proto=https;host=evil.attacker.com',
      },
    });
    expect(spoofRes.status).toBe(200);
    expect(lastSeenHeaders['x-real-ip']).toBe('127.0.0.1');
    expect(lastSeenHeaders['x-forwarded-for']).toBe('127.0.0.1');
    expect(lastSeenHeaders['x-forwarded-proto']).toBe('http');
    expect(lastSeenHeaders['x-forwarded-host']).toBe(`127.0.0.1:${gwDirect.port}`);
    expect(lastSeenHeaders['forwarded']).toBeUndefined();

    // 受信任前置代理白名单模式保留合法转发头并追加本跳 IP
    const gwTrusted = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      upstreamFile,
      defaultUpstream: { host: '127.0.0.1', port: echoPort, slot: 'a' },
      trustUpstreamProxy: true,
      trustedProxyIps: ['127.0.0.1'],
    });
    activeGateways.push(gwTrusted);
    await rawHttpRequest({
      port: gwTrusted.port,
      path: '/api/ping',
      headers: {
        Host: 'luobi.example.com',
        'X-Forwarded-For': '203.0.113.9',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'luobi.example.com',
      },
    });
    expect(lastSeenHeaders['x-forwarded-for']).toBe('203.0.113.9, 127.0.0.1');
    expect(lastSeenHeaders['x-real-ip']).toBe('203.0.113.9');
    expect(lastSeenHeaders['x-forwarded-proto']).toBe('https');
    expect(lastSeenHeaders['x-forwarded-host']).toBe('luobi.example.com');

    // 2. 应用层 TRUST_GATEWAY_HEADERS=false（新应用与旧网关混跑）vs true（新网关上线后）
    const appFalse = createApp(
      {
        dataDir: makeTempDir('luobi-origin-false-'),
        initAdminPassword: TEST_ADMIN_PWD,
        isProduction: true,
        publicOrigins: ['https://luobi.example.com'],
        trustGatewayHeaders: false,
      },
      { startMemoryWorker: false, startTrendsWorker: false },
    );
    activeApps.push(appFalse);

    // 即使客户端伪造 Host=evil.com 或旧网关透传 X-Forwarded-Host=evil.com，均必须 403 拒绝！
    const spoofHostResp = await appFalse.app.request('/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: 'evil.com',
        Origin: 'http://evil.com',
      },
      body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
    });
    expect(spoofHostResp.status).toBe(403);

    const spoofFwdResp = await appFalse.app.request('/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'evil.com',
        Origin: 'https://evil.com',
      },
      body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
    });
    expect(spoofFwdResp.status).toBe(403);

    // 命中批准的 PUBLIC_ORIGIN 放行
    const okPublicOrigin = await appFalse.app.request('/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://luobi.example.com',
      },
      body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
    });
    expect(okPublicOrigin.status).toBe(200);

    // /api/submissions/callback 始终豁免 Origin 校验（直接进入路由 HMAC 验签，而非被 Origin 拦截）
    const cbExempt = await appFalse.app.request('/api/submissions/callback', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://external-webhook.example.org',
      },
      body: JSON.stringify({ submissionId: 's1', status: 'approved' }),
    });
    const cbText = await cbExempt.text();
    expect(cbText).toContain('尚未配置交稿回调验签密钥');
    expect(cbText).not.toContain('请求来源未被允许');

    // 3. 统一可信对端判据单元测试
    expect(isLoopbackAddress('127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackAddress('::1')).toBe(true);
    expect(isLoopbackAddress('192.168.10.36')).toBe(false);
    expect(
      isTrustedGatewayRequest({ socket: { remoteAddress: '127.0.0.1' } }, { trustGatewayHeaders: true }),
    ).toBe(true);
    expect(
      isTrustedGatewayRequest({ socket: { remoteAddress: '192.168.10.36' } }, { trustGatewayHeaders: true }),
    ).toBe(false);
    expect(
      isTrustedGatewayRequest({ socket: { remoteAddress: '127.0.0.1' } }, { trustGatewayHeaders: false }),
    ).toBe(false);

    // 4. 默认双槽部署（TRUST_GATEWAY_HEADERS=false + LUOBI_GATEWAY_ORIGINS）：
    //    经真实网关 /api/health 返回 200，带网关 Origin 登录 POST 返回 200，跨站或伪造 Host 返回 403
    const gwPortHolder = { port: 0 };
    const gwDefaultUpstreamFile = path.join(tmpDir, 'active-upstream-default.json');
    fs.writeFileSync(gwDefaultUpstreamFile, JSON.stringify({ host: '127.0.0.1', port: 1, slot: 'a' }));
    const gwDefault = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      upstreamFile: gwDefaultUpstreamFile,
      defaultUpstream: { host: '127.0.0.1', port: 1, slot: 'a' },
      trustUpstreamProxy: false,
    });
    activeGateways.push(gwDefault);
    gwPortHolder.port = gwDefault.port;

    const appDefaultDualSlot = createApp(
      {
        dataDir: makeTempDir('luobi-origin-default-dual-'),
        initAdminPassword: TEST_ADMIN_PWD,
        isProduction: true,
        publicOrigins: [],
        gatewayOrigins: [`http://127.0.0.1:${gwPortHolder.port}`],
        trustGatewayHeaders: false,
      },
      { startMemoryWorker: false, startTrendsWorker: false },
    );
    activeApps.push(appDefaultDualSlot);
    const defaultSlotServer = trackHttpServer(
      createAdaptorServer({ fetch: appDefaultDualSlot.app.fetch, hostname: '127.0.0.1' }) as http.Server,
    );
    const defaultSlotPort = await listenServer(defaultSlotServer);
    fs.writeFileSync(
      gwDefaultUpstreamFile,
      JSON.stringify({ host: '127.0.0.1', port: defaultSlotPort, slot: 'a' }),
    );
    gwDefault.reloadUpstream();

    const healthViaGw = await rawHttpRequest({ port: gwDefault.port, path: '/api/health' });
    expect(healthViaGw.status).toBe(200);

    const loginViaDefaultGw = await rawHttpRequest({
      port: gwDefault.port,
      path: '/api/auth/login',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${gwDefault.port}`,
        'Content-Type': 'application/json',
        Origin: `http://127.0.0.1:${gwDefault.port}`,
      },
      body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
    });
    expect(loginViaDefaultGw.status).toBe(200);

    const spoofOriginViaDefaultGw = await rawHttpRequest({
      port: gwDefault.port,
      path: '/api/auth/login',
      method: 'POST',
      headers: {
        Host: 'evil.attacker.com',
        'Content-Type': 'application/json',
        Origin: 'http://evil.attacker.com',
      },
      body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
    });
    expect(spoofOriginViaDefaultGw.status).toBe(403);

    // 5. TRUST_GATEWAY_HEADERS=true 且白名单为空时：绝不再把未批准客户端 Host 当放行依据！
    const appTrueNoWhitelist = createApp(
      {
        dataDir: makeTempDir('luobi-origin-true-empty-'),
        initAdminPassword: TEST_ADMIN_PWD,
        isProduction: true,
        publicOrigins: [],
        gatewayOrigins: [],
        trustGatewayHeaders: true,
      },
      { startMemoryWorker: false, startTrendsWorker: false },
    );
    activeApps.push(appTrueNoWhitelist);
    const noWlServer = trackHttpServer(
      createAdaptorServer({ fetch: appTrueNoWhitelist.app.fetch, hostname: '127.0.0.1' }) as http.Server,
    );
    const noWlPort = await listenServer(noWlServer);
    const upstreamNoWl = path.join(tmpDir, 'active-upstream-nowl.json');
    fs.writeFileSync(upstreamNoWl, JSON.stringify({ host: '127.0.0.1', port: noWlPort, slot: 'a' }));
    const gwNoWl = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      upstreamFile: upstreamNoWl,
      defaultUpstream: { host: '127.0.0.1', port: noWlPort, slot: 'a' },
      trustUpstreamProxy: false,
    });
    activeGateways.push(gwNoWl);

    const spoofHostWhenTrustTrue = await rawHttpRequest({
      port: gwNoWl.port,
      path: '/api/auth/login',
      method: 'POST',
      headers: {
        Host: 'evil-spoofed.example.com',
        'Content-Type': 'application/json',
        Origin: 'http://evil-spoofed.example.com',
      },
      body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
    });
    expect(spoofHostWhenTrustTrue.status).toBe(403);

    // 6. TRUST_GATEWAY_HEADERS=true + 显式 gatewayOrigins：合法同源放行，伪造 Host 403
    const upstreamFileTrue = path.join(tmpDir, 'active-upstream-true.json');
    fs.writeFileSync(upstreamFileTrue, JSON.stringify({ host: '127.0.0.1', port: 1, slot: 'a' }));
    const gwForApp = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      upstreamFile: upstreamFileTrue,
      defaultUpstream: { host: '127.0.0.1', port: 1, slot: 'a' },
      trustUpstreamProxy: false,
    });
    activeGateways.push(gwForApp);

    const appTrue = createApp(
      {
        dataDir: makeTempDir('luobi-origin-true-'),
        initAdminPassword: TEST_ADMIN_PWD,
        isProduction: true,
        publicOrigins: [],
        gatewayOrigins: [`http://127.0.0.1:${gwForApp.port}`],
        trustGatewayHeaders: true,
      },
      { startMemoryWorker: false, startTrendsWorker: false },
    );
    activeApps.push(appTrue);
    const appHttpServer = trackHttpServer(
      createAdaptorServer({ fetch: appTrue.app.fetch, hostname: '127.0.0.1' }) as http.Server,
    );
    const appPort = await listenServer(appHttpServer);
    fs.writeFileSync(upstreamFileTrue, JSON.stringify({ host: '127.0.0.1', port: appPort, slot: 'a' }));
    gwForApp.reloadUpstream();

    const okViaGw = await rawHttpRequest({
      port: gwForApp.port,
      path: '/api/auth/login',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${gwForApp.port}`,
        'Content-Type': 'application/json',
        Origin: `http://127.0.0.1:${gwForApp.port}`,
      },
      body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
    });
    expect(okViaGw.status).toBe(200);

    const badSpoofedHostViaGw = await rawHttpRequest({
      port: gwForApp.port,
      path: '/api/auth/login',
      method: 'POST',
      headers: {
        Host: 'evil.example.com',
        'Content-Type': 'application/json',
        Origin: `http://127.0.0.1:${gwForApp.port}`,
      },
      body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
    });
    expect(badSpoofedHostViaGw.status).toBe(403);

    const badCrossSiteViaGw = await rawHttpRequest({
      port: gwForApp.port,
      path: '/api/auth/login',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${gwForApp.port}`,
        'Content-Type': 'application/json',
        Origin: 'https://evil-csrf.example.com',
      },
      body: JSON.stringify({ username: 'admin', password: TEST_ADMIN_PWD }),
    });
    expect(badCrossSiteViaGw.status).toBe(403);
  });

  it('网关：热路径零同步 fs、合法 A→B→A（保留旧 mtime）回切、旧槽 identity 切新版 br 不污染桶、排队超限 503 不截断旧流', async () => {
    const tmpDir = makeTempDir('luobi-gw-perf-');
    const upstreamFile = path.join(tmpDir, 'active-upstream.json');
    const rawAsset = Buffer.from(`console.log("${'网关分桶测试'.repeat(200)}");`);
    const brAsset = zlib.brotliCompressSync(rawAsset);
    const brEtag = makeStrongEtag(brAsset);

    let slotAHits = 0;
    let slotBHits = 0;
    let releaseOldSse!: () => void;

    // 模拟旧槽 A：不支持 br 压缩（返回 identity immutable）+ 1 条长 SSE 流
    const serverA = trackHttpServer(
      http.createServer((req, res) => {
        slotAHits += 1;
        if (req.url === '/api/slot') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ slot: 'a' }));
          return;
        }
        if (req.url === '/assets/app-shared.js') {
          res.writeHead(200, {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'public, max-age=31536000, immutable',
            ETag: makeStrongEtag(rawAsset),
          });
          res.end(rawAsset);
          return;
        }
        if (req.url === '/api/sse-hold') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
          });
          res.write('data: start\n\n');
          releaseOldSse = () => {
            if (!res.writableEnded) {
              res.write('data: finish\n\n');
              res.end();
            }
          };
          return;
        }
        res.writeHead(404);
        res.end();
      }),
    );

    // 模拟新槽 B：支持 br 压缩 + 强 ETag + Vary: Accept-Encoding
    const serverB = trackHttpServer(
      http.createServer((req, res) => {
        slotBHits += 1;
        if (req.url === '/api/slot') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ slot: 'b' }));
          return;
        }
        if (req.url === '/assets/app-shared.js') {
          const ae = String(req.headers['accept-encoding'] || '');
          if (ae.includes('br')) {
            res.writeHead(200, {
              'Content-Type': 'application/javascript; charset=utf-8',
              'Cache-Control': 'public, max-age=31536000, immutable',
              'Content-Encoding': 'br',
              Vary: 'Accept-Encoding',
              ETag: brEtag,
              'Content-Length': String(brAsset.byteLength),
            });
            res.end(brAsset);
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'public, max-age=31536000, immutable',
            Vary: 'Accept-Encoding',
            ETag: makeStrongEtag(rawAsset),
          });
          res.end(rawAsset);
          return;
        }
        res.writeHead(404);
        res.end();
      }),
    );

    const portA = await listenServer(serverA);
    const portB = await listenServer(serverB);

    const pointerA = JSON.stringify({ host: '127.0.0.1', port: portA, slot: 'a', version: '1.0.0' });
    const pointerB = JSON.stringify({ host: '127.0.0.1', port: portB, slot: 'b', version: '2.0.0' });
    const oldMtime = new Date('2026-01-01T00:00:00.000Z');
    fs.writeFileSync(upstreamFile, pointerA);
    fs.utimesSync(upstreamFile, oldMtime, oldMtime);

    const gw = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      upstreamFile,
      defaultUpstream: { host: '127.0.0.1', port: portA, slot: 'a' },
      pollIntervalMs: 100,
      maxSockets: 1,
      maxInflightPerUpstream: 2,
      queueTimeoutMs: 150,
    });
    activeGateways.push(gw);

    // 1. 请求热路径零同步 existsSync / statSync
    const statSpy = vi.spyOn(fs, 'statSync');
    const existsSpy = vi.spyOn(fs, 'existsSync');
    const rSlot1 = await rawHttpRequest({ port: gw.port, path: '/api/slot' });
    expect(JSON.parse(rSlot1.body.toString('utf8'))).toEqual({ slot: 'a' });
    expect(statSpy).not.toHaveBeenCalled();
    expect(existsSpy).not.toHaveBeenCalled();
    statSpy.mockRestore();
    existsSpy.mockRestore();

    // 2. 旧槽 identity 响应只入 identity 桶，不污染 br 桶
    const oldSlotAsset = await rawHttpRequest({
      port: gw.port,
      path: '/assets/app-shared.js',
      headers: { 'Accept-Encoding': 'br, gzip' },
    });
    expect(oldSlotAsset.status).toBe(200);
    expect(oldSlotAsset.headers['content-encoding']).toBeUndefined();
    expect(oldSlotAsset.body.equals(rawAsset)).toBe(true);

    // 切换到新槽 B（更新 mtime 为更新时刻）
    fs.writeFileSync(upstreamFile, pointerB);
    await new Promise((r) => setTimeout(r, 180));
    expect(gw.getCurrentUpstream().slot).toBe('b');

    // 切新版后再次带 br 请求：不能命中旧槽 identity 桶，必须回源新槽拿到 br 并入 br 桶！
    const bHitsBefore = slotBHits;
    const newSlotAsset1 = await rawHttpRequest({
      port: gw.port,
      path: '/assets/app-shared.js',
      headers: { 'Accept-Encoding': 'br, gzip' },
    });
    expect(newSlotAsset1.status).toBe(200);
    expect(newSlotAsset1.headers['content-encoding']).toBe('br');
    expect(zlib.brotliDecompressSync(newSlotAsset1.body).equals(rawAsset)).toBe(true);
    expect(slotBHits).toBe(bHitsBefore + 1);

    // 再次请求：零跳命中网关 br 桶，不打到上游 serverB
    const newSlotAsset2 = await rawHttpRequest({
      port: gw.port,
      path: '/assets/app-shared.js',
      headers: { 'Accept-Encoding': 'br, gzip' },
    });
    expect(newSlotAsset2.status).toBe(200);
    expect(newSlotAsset2.headers['content-encoding']).toBe('br');
    expect(slotBHits).toBe(bHitsBefore + 1);

    // 网关零跳 If-None-Match 304
    const gw304 = await rawHttpRequest({
      port: gw.port,
      path: '/assets/app-shared.js',
      headers: { 'Accept-Encoding': 'br', 'If-None-Match': `W/${brEtag}` },
    });
    expect(gw304.status).toBe(304);
    expect(slotBHits).toBe(bHitsBefore + 1);

    // 3. 合法 A → B → A（模拟 cp -p 保留 2026-01-01 旧 mtime）回切必须成功！
    fs.writeFileSync(upstreamFile, pointerA);
    fs.utimesSync(upstreamFile, oldMtime, oldMtime);
    await new Promise((r) => setTimeout(r, 180));
    expect(gw.getCurrentUpstream().slot).toBe('a');
    const rSlotBackA = await rawHttpRequest({ port: gw.port, path: '/api/slot' });
    expect(JSON.parse(rSlotBackA.body.toString('utf8'))).toEqual({ slot: 'a' });

    // 4. 并发排队上限（maxSockets=1, maxInflight=2）超限 503 + 排队超时 503，且绝不截断旧流
    const sseResp = await fetch(`http://127.0.0.1:${gw.port}/api/sse-hold`);
    expect(sseResp.status).toBe(200);
    const sseReader = sseResp.body!.getReader();
    const firstChunk = await sseReader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toContain('data: start');

    // 第 2 个请求进入排队（active=1, queue=1）；第 3 个请求超 maxInflight=2 立即返回 503
    const queuedReqPromise = rawHttpRequest({ port: gw.port, path: '/api/slot' });
    // 稍微让出事件循环确保 queuedReqPromise 已入队
    await new Promise((r) => setTimeout(r, 20));
    const rejected503 = await rawHttpRequest({ port: gw.port, path: '/api/slot' });
    expect(rejected503.status).toBe(503);

    // 等待第 2 个排队请求超时返回 503
    const timedOut503 = await queuedReqPromise;
    expect(timedOut503.status).toBe(503);

    // 释放老 SSE 流，验证全程零截断完整收完！
    releaseOldSse();
    const restChunks: string[] = [];
    while (true) {
      const { done, value } = await sseReader.read();
      if (done) break;
      restChunks.push(new TextDecoder().decode(value));
    }
    expect(restChunks.join('')).toContain('data: finish');
    expect(slotAHits).toBeGreaterThanOrEqual(2);
  });

  it('网关：持续 SSE 占满旧槽时排队中的保存写请求跨切槽自动迁移至新槽成功，不可压缩缓存遵守 identity;q=0', async () => {
    const tmpDir = makeTempDir('luobi-gw-migrate-');
    const upstreamFile = path.join(tmpDir, 'active-upstream.json');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
    let releaseOldSse!: () => void;
    let slotASaveCalls = 0;
    let slotBSaveCalls = 0;
    let pngBackendCalls = 0;

    const serverA = trackHttpServer(
      http.createServer((req, res) => {
        if (req.url === '/api/sse-occupy') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
          });
          res.write('data: old-sse-open\n\n');
          releaseOldSse = () => {
            if (!res.writableEnded) {
              res.write('data: old-sse-done\n\n');
              res.end();
            }
          };
          return;
        }
        if (req.url === '/api/save-chapter') {
          slotASaveCalls += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ handledBy: 'a' }));
          return;
        }
        if (req.url === '/assets/logo.png') {
          pngBackendCalls += 1;
          const ae = String(req.headers['accept-encoding'] || '');
          if (ae.includes('identity;q=0')) {
            res.writeHead(406);
            res.end('Not Acceptable');
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'image/png',
            'Cache-Control': 'public, max-age=31536000, immutable',
            'Content-Length': String(pngBytes.byteLength),
          });
          res.end(pngBytes);
          return;
        }
        res.writeHead(404);
        res.end();
      }),
    );

    const serverB = trackHttpServer(
      http.createServer(async (req, res) => {
        if (req.url === '/api/save-chapter') {
          slotBSaveCalls += 1;
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ handledBy: 'b', echoed: Buffer.concat(chunks).toString('utf8') }));
          return;
        }
        res.writeHead(404);
        res.end();
      }),
    );

    const portA = await listenServer(serverA);
    const portB = await listenServer(serverB);
    fs.writeFileSync(upstreamFile, JSON.stringify({ host: '127.0.0.1', port: portA, slot: 'a' }));

    const gw = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      upstreamFile,
      defaultUpstream: { host: '127.0.0.1', port: portA, slot: 'a' },
      maxSockets: 1,
      maxInflightPerUpstream: 4,
      queueTimeoutMs: 2000,
    });
    activeGateways.push(gw);

    // 1. 不可压缩资源预热入 identity 桶后，若客户端发 Accept-Encoding: br, identity;q=0 绝不误命中 identity 桶
    const pngOk = await rawHttpRequest({
      port: gw.port,
      path: '/assets/logo.png',
      headers: { 'Accept-Encoding': 'br, gzip' },
    });
    expect(pngOk.status).toBe(200);
    expect(pngBackendCalls).toBe(1);

    const pngHit = await rawHttpRequest({
      port: gw.port,
      path: '/assets/logo.png',
      headers: { 'Accept-Encoding': 'br, gzip' },
    });
    expect(pngHit.status).toBe(200);
    expect(pngBackendCalls).toBe(1);

    const pngRejectIdentity = await rawHttpRequest({
      port: gw.port,
      path: '/assets/logo.png',
      headers: { 'Accept-Encoding': 'br, identity;q=0' },
    });
    expect(pngRejectIdentity.status).toBe(406);
    expect(pngBackendCalls).toBe(2);

    // 2. 用 1 条长 SSE 流占满旧槽 A 的唯一活跃连接
    const sseResp = await fetch(`http://127.0.0.1:${gw.port}/api/sse-occupy`);
    expect(sseResp.status).toBe(200);
    const sseReader = sseResp.body!.getReader();
    const firstFrame = await sseReader.read();
    expect(new TextDecoder().decode(firstFrame.value)).toContain('old-sse-open');

    // 3. 发起一条写请求进入槽位 A 的等待队列（尚未发出到旧槽）
    const queuedSavePromise = rawHttpRequest({
      port: gw.port,
      path: '/api/save-chapter',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '跨切槽保存不丢稿' }),
    });
    await new Promise((r) => setTimeout(r, 30));

    // 4. 在写请求仍排队期间切槽至新槽 B：排队写请求必须自动迁移至 B 立即成功，绝不打给即将关闭的 A！
    fs.writeFileSync(upstreamFile, JSON.stringify({ host: '127.0.0.1', port: portB, slot: 'b' }));
    gw.reloadUpstream();

    const saveRes = await queuedSavePromise;
    expect(saveRes.status).toBe(200);
    const saveJson = JSON.parse(saveRes.body.toString('utf8')) as { handledBy: string; echoed: string };
    expect(saveJson.handledBy).toBe('b');
    expect(saveJson.echoed).toContain('跨切槽保存不丢稿');
    expect(slotASaveCalls).toBe(0);
    expect(slotBSaveCalls).toBe(1);

    // 5. 放行旧槽 A 的活动 SSE 流，验证旧流全程零中断正常收尾！
    releaseOldSse();
    let sseTail = '';
    while (true) {
      const { done, value } = await sseReader.read();
      if (done) break;
      sseTail += new TextDecoder().decode(value);
    }
    expect(sseTail).toContain('old-sse-done');
  });

  it('网关关闭：空闲 Keep-Alive <500ms 快关，活动 SSE 平滑排空不截断', async () => {
    const tmpDir = makeTempDir('luobi-gw-close-');
    const upstreamFile = path.join(tmpDir, 'active-upstream.json');
    let finishActiveSse!: () => void;

    const backend = trackHttpServer(
      http.createServer((req, res) => {
        if (req.url === '/api/ping') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
          return;
        }
        if (req.url === '/api/sse-drain') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
          });
          res.write('data: chunk-1\n\n');
          finishActiveSse = () => {
            res.write('data: chunk-2\n\n');
            res.end();
          };
          return;
        }
        res.writeHead(404);
        res.end();
      }),
    );
    const backendPort = await listenServer(backend);
    fs.writeFileSync(upstreamFile, JSON.stringify({ host: '127.0.0.1', port: backendPort, slot: 'a' }));

    // 场景 A：客户端持有空闲 Keep-Alive socket，gw.close() 必须在 500ms 内完成
    const gwIdle = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      upstreamFile,
      defaultUpstream: { host: '127.0.0.1', port: backendPort, slot: 'a' },
    });
    const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
    try {
      const ping = await rawHttpRequest({
        port: gwIdle.port,
        path: '/api/ping',
        headers: { Connection: 'keep-alive' },
        agent: keepAliveAgent,
      });
      expect(ping.status).toBe(200);

      const t0 = Date.now();
      await gwIdle.close();
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(500);
    } finally {
      keepAliveAgent.destroy();
    }

    // 场景 B：有活动 SSE 流在传输中调用 gw.close()，等待 SSE 完整收尾再关闭
    const gwDrain = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      upstreamFile,
      defaultUpstream: { host: '127.0.0.1', port: backendPort, slot: 'a' },
      closeDrainTimeoutMs: 5000,
    });

    const sseResp = await fetch(`http://127.0.0.1:${gwDrain.port}/api/sse-drain`);
    expect(sseResp.status).toBe(200);
    const reader = sseResp.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('chunk-1');

    let closed = false;
    const closePromise = gwDrain.close().then(() => {
      closed = true;
    });

    // 关闭信号发出后 80ms 内流仍在跑，网关绝不强断
    await new Promise((r) => setTimeout(r, 80));
    expect(closed).toBe(false);

    // 放行 SSE 尾帧，确认流完整收完且网关随即安全退出
    finishActiveSse();
    let tail = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      tail += new TextDecoder().decode(value);
    }
    expect(tail).toContain('chunk-2');
    await closePromise;
    expect(closed).toBe(true);
  });
});
