import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppInstance } from './app.js';
import { REPO_ROOT, loadConfig } from './config.js';
import { startGatewayServer } from './gateway.js';
import { GracefulDrainController } from './lib/drain.js';

const tempDirs: string[] = [];
const activeApps: AppInstance[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (activeApps.length > 0) {
    activeApps.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('员工自愿更新：版本接口、旧静态资源回退、优雅排空与零断流切换网关', () => {
  it('返回 V1.0.0 版本信息、无缓存头，并支持旧版静态资源回退与安全防护', async () => {
    const dataDir = makeTempDir('luobi-ver-data-');
    const webDistDir = makeTempDir('luobi-ver-dist-');
    const legacyAssetsDir = makeTempDir('luobi-ver-legacy-');

    fs.mkdirSync(path.join(webDistDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(webDistDir, 'index.html'), '<!doctype html><html><body>v1.0.0</body></html>');
    fs.writeFileSync(path.join(webDistDir, 'assets', 'app-new.js'), 'console.log("new");');
    fs.writeFileSync(path.join(webDistDir, 'assets', 'app-new.js.map'), '{"secret":true}');
    fs.writeFileSync(path.join(webDistDir, 'assets', 'UPPER.JS.MAP'), '{"secret":true}');
    // 在静态根目录外放置一个敏感文件并通过符号链接挂入 assets，验证 realpath 边界拦截
    const outsideSecret = path.join(dataDir, 'outside-secret.txt');
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE');
    fs.symlinkSync(outsideSecret, path.join(webDistDir, 'assets', 'escape-link.js'));
    fs.writeFileSync(
      path.join(webDistDir, 'version.json'),
      JSON.stringify({
        version: '1.0.0',
        buildId: '1.0.0-20261210-aaaa',
        builtAt: '2026-12-10T09:00:00.000Z',
        minCompatibleVersion: '1.0.0',
        releaseNotes: '支持不打断写作的自愿更新',
      }),
    );
    // 模拟上一版本遗留静态块
    fs.writeFileSync(path.join(legacyAssetsDir, 'app-old.js'), 'console.log("legacy-ok");');
    fs.writeFileSync(path.join(legacyAssetsDir, 'app-old.js.map'), '{"secret":true}');

    const inst = createApp(
      {
        dataDir,
        webDistDir,
        legacyAssetsDir,
        initAdminPassword: 'TestAdmin#Password2026',
      },
      { startMemoryWorker: false, startTrendsWorker: false },
    );
    activeApps.push(inst);

    // 1. /api/version 返回唯一真源且严格禁止缓存
    const verResp = await inst.app.request('/api/version');
    expect(verResp.status).toBe(200);
    expect(verResp.headers.get('cache-control')).toContain('no-store');
    expect(verResp.headers.get('x-app-version')).toBe('1.0.0');
    expect(verResp.headers.get('x-app-build-id')).toBe('1.0.0-20261210-aaaa');
    const verJson = (await verResp.json()) as Record<string, unknown>;
    expect(verJson).toMatchObject({
      version: '1.0.0',
      displayVersion: 'V1.0.0',
      buildId: '1.0.0-20261210-aaaa',
      minCompatibleVersion: '1.0.0',
      releaseNotes: '支持不打断写作的自愿更新',
    });

    // 2. /api/health 返回正常健康状态与版本号
    const healthResp = await inst.app.request('/api/health');
    expect(healthResp.status).toBe(200);
    const healthJson = (await healthResp.json()) as Record<string, unknown>;
    expect(healthJson).toMatchObject({
      ok: true,
      draining: false,
      version: '1.0.0',
      displayVersion: 'V1.0.0',
      buildId: '1.0.0-20261210-aaaa',
    });

    // 3. 首页 index.html 严禁缓存，确保员工点更新立刻拿到新版
    const htmlResp = await inst.app.request('/');
    expect(htmlResp.status).toBe(200);
    expect(htmlResp.headers.get('cache-control')).toContain('no-store');

    // 4. 新版与归档旧版静态资源均可正常命中，且 .map 与不存在资源严格 404
    const newAssetResp = await inst.app.request('/assets/app-new.js');
    expect(newAssetResp.status).toBe(200);
    expect(await newAssetResp.text()).toContain('new');
    expect(newAssetResp.headers.get('cache-control')).toContain('immutable');

    const oldAssetResp = await inst.app.request('/assets/app-old.js');
    expect(oldAssetResp.status).toBe(200);
    expect(await oldAssetResp.text()).toContain('legacy-ok');

    expect((await inst.app.request('/assets/app-new.js.map')).status).toBe(404);
    expect((await inst.app.request('/assets/UPPER.JS.MAP')).status).toBe(404);
    expect((await inst.app.request('/assets/escape-link.js')).status).toBe(404);
    expect((await inst.app.request('/assets/app-old.js.map')).status).toBe(404);
    expect((await inst.app.request('/assets/not-exist.js')).status).toBe(404);
    expect((await inst.app.request('/assets/.secret')).status).toBe(404);
    expect((await inst.app.request('/assets/%252e%252e/package.json')).status).toBe(404);
    const traversalBody = await (await inst.app.request('/assets/../../package.json')).text();
    expect(traversalBody).not.toContain('luobi-chengzhang');

    // 4.5 归档目录不存在时，缺失的 /assets/* 依然必须返回 404，严禁回退 index.html 200
    fs.rmSync(legacyAssetsDir, { recursive: true, force: true });
    expect((await inst.app.request('/assets/missing-without-archive.js')).status).toBe(404);

    // 4.6 首页 SPA 回退同样受 realpath 边界保护：index.html 指向静态根目录外符号链接时返回 404
    fs.rmSync(path.join(webDistDir, 'index.html'));
    fs.symlinkSync(outsideSecret, path.join(webDistDir, 'index.html'));
    expect((await inst.app.request('/')).status).toBe(404);
    expect((await inst.app.request('/works/any-id')).status).toBe(404);

    // 5. 进入平滑下线 draining 状态后，/api/health 返回 503 且业务响应携带 Connection: close
    inst.beginDrain();
    const drainingHealth = await inst.app.request('/api/health');
    expect(drainingHealth.status).toBe(503);
    expect((await drainingHealth.json()) as Record<string, unknown>).toMatchObject({
      ok: false,
      draining: true,
    });
    const drainingVer = await inst.app.request('/api/version');
    expect(drainingVer.status).toBe(200);
    expect(drainingVer.headers.get('connection')).toBe('close');
  });

  it('GracefulDrainController 会等待正在进行的对话流结束再排空，超时不死锁', async () => {
    const controller = new GracefulDrainController();
    controller.trackStreamStart();

    let resolved = false;
    const waitPromise = controller.waitUntilDrained(3000).then((res) => {
      resolved = true;
      return res;
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(resolved).toBe(false);
    expect(controller.isDraining()).toBe(true);

    controller.trackStreamEnd();
    const result = await waitPromise;
    expect(result).toEqual({
      drained: true,
      remainingRequests: 0,
      remainingStreams: 0,
      remainingJobs: 0,
    });

    // 超时兜底测试
    const stuckController = new GracefulDrainController();
    stuckController.trackStreamStart();
    const timeoutRes = await stuckController.waitUntilDrained(60);
    expect(timeoutRes).toEqual({
      drained: false,
      remainingRequests: 0,
      remainingStreams: 1,
      remainingJobs: 0,
    });
  });

  it('双槽位本地切换网关：切到新槽位时新请求秒切新版，老槽位正在进行的流式对话零中断跑完', async () => {
    const tmpDir = makeTempDir('luobi-gw-test-');
    const upstreamFile = path.join(tmpDir, 'active-upstream.json');

    let continueOldStream!: () => void;
    const oldStreamGate = new Promise<void>((resolve) => {
      continueOldStream = resolve;
    });

    // 模拟老槽位 A（V1.0.0），提供一条可控分段吐字的 SSE 流
    const serverA = http.createServer((req, res) => {
      if (req.url === '/api/version') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ version: '1.0.0', displayVersion: 'V1.0.0', slot: 'a' }));
        return;
      }
      if (req.url === '/api/chat/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.write('data: {"chunk":1}\n\n');
        void oldStreamGate.then(() => {
          res.write('data: {"chunk":2}\n\n');
          res.write('data: {"done":true}\n\n');
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // 模拟新槽位 B（V1.0.1）
    const serverB = http.createServer((req, res) => {
      if (req.url === '/api/version') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ version: '1.0.1', displayVersion: 'V1.0.1', slot: 'b' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => serverA.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => serverB.listen(0, '127.0.0.1', r));
    const portA = (serverA.address() as { port: number }).port;
    const portB = (serverB.address() as { port: number }).port;

    fs.writeFileSync(
      upstreamFile,
      JSON.stringify({ host: '127.0.0.1', port: portA, slot: 'a', version: '1.0.0' }),
    );

    const gw = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      upstreamFile,
      defaultUpstream: { host: '127.0.0.1', port: portA, slot: 'a' },
      pollIntervalMs: 100,
    });

    try {
      // 1. 切换前：网关请求命中老槽位 A
      const before = await fetch(`http://127.0.0.1:${gw.port}/api/version`);
      expect(await before.json()).toMatchObject({ version: '1.0.0', slot: 'a' });

      // 2. 在老槽位 A 上发起一条流式长连接并先读到第一段数据
      const streamResp = await fetch(`http://127.0.0.1:${gw.port}/api/chat/stream`);
      expect(streamResp.status).toBe(200);
      const reader = streamResp.body!.getReader();
      const decoder = new TextDecoder();
      const firstRead = await reader.read();
      let streamText = decoder.decode(firstRead.value, { stream: true });
      expect(streamText).toContain('"chunk":1');

      // 3. 在老流仍在运行期间，原子切换上游至新槽位 B
      fs.writeFileSync(
        upstreamFile,
        JSON.stringify({ host: '127.0.0.1', port: portB, slot: 'b', version: '1.0.1' }),
      );
      gw.reloadUpstream();

      // 4. 新请求立刻切到新槽位 B（V1.0.1）
      const after = await fetch(`http://127.0.0.1:${gw.port}/api/version`);
      expect(await after.json()).toMatchObject({ version: '1.0.1', slot: 'b' });

      // 5. 放行老槽位 A 的后续流式数据，验证进行中的老对话完整收完、零中断！
      continueOldStream();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        streamText += decoder.decode(value, { stream: true });
      }
      expect(streamText).toContain('"chunk":2');
      expect(streamText).toContain('"done":true');
    } finally {
      await gw.close();
      await new Promise<void>((r) => serverA.close(() => r()));
      await new Promise<void>((r) => serverB.close(() => r()));
    }
  });

  it('archive-web-assets 归档脚本能留存旧版静态资源并按过期时间自动清理', async () => {
    const scriptUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts/archive-web-assets.mjs')).href;
    const { archiveWebAssets } = (await import(scriptUrl)) as {
      archiveWebAssets: (opts: {
        sourceAssetsDir: string;
        archiveDir: string;
        maxAgeMs?: number;
        maxBytes?: number;
        nowMs?: number;
      }) => { copied: number; removed: number; totalBytes: number };
    };

    const srcDir = makeTempDir('luobi-src-assets-');
    const archiveDir = makeTempDir('luobi-arch-assets-');

    // 预置一个 40 天前的过期旧资源与一个 3 天前的近期旧资源
    const expiredFile = path.join(archiveDir, 'ancient-1111.js');
    const recentFile = path.join(archiveDir, 'recent-2222.js');
    fs.writeFileSync(expiredFile, 'old-expired');
    fs.writeFileSync(recentFile, 'old-recent');
    const nowMs = Date.now();
    const expiredDate = new Date(nowMs - 40 * 24 * 60 * 60 * 1000);
    const recentDate = new Date(nowMs - 3 * 24 * 60 * 60 * 1000);
    fs.utimesSync(expiredFile, expiredDate, expiredDate);
    fs.utimesSync(recentFile, recentDate, recentDate);

    // 本次构建产物（含应排除的 .map）
    fs.writeFileSync(path.join(srcDir, 'current-3333.js'), 'current-js');
    fs.writeFileSync(path.join(srcDir, 'current-3333.js.map'), 'should-skip-map');

    const res = archiveWebAssets({
      sourceAssetsDir: srcDir,
      archiveDir,
      maxAgeMs: 30 * 24 * 60 * 60 * 1000,
      nowMs,
    });

    expect(res.copied).toBe(1);
    expect(res.removed).toBe(1);
    expect(fs.existsSync(path.join(archiveDir, 'current-3333.js'))).toBe(true);
    expect(fs.existsSync(path.join(archiveDir, 'current-3333.js.map'))).toBe(false);
    expect(fs.existsSync(recentFile)).toBe(true);
    expect(fs.existsSync(expiredFile)).toBe(false);

    // 真实子进程 CLI 回归：在含中文与空格路径下执行归档脚本，确保不因 URL.pathname 编码跳过
    const cnBase = makeTempDir('luobi-中文 路径-');
    const cnSrc = path.join(cnBase, '源 资源');
    const cnDst = path.join(cnBase, '归档 目录');
    fs.mkdirSync(cnSrc, { recursive: true });
    fs.writeFileSync(path.join(cnSrc, 'chunk-zh.js'), 'ok-zh');
    fs.writeFileSync(path.join(cnSrc, 'CHUNK-ZH.JS.MAP'), 'skip-upper-map');
    const cli = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts/archive-web-assets.mjs'), cnSrc, cnDst],
      { encoding: 'utf8' },
    );
    expect(cli.status).toBe(0);
    expect(fs.existsSync(path.join(cnDst, 'chunk-zh.js'))).toBe(true);
    expect(fs.existsSync(path.join(cnDst, 'CHUNK-ZH.JS.MAP'))).toBe(false);
  });

  it('双槽位重叠期共享 SQLite：新槽位不误删旧槽位在途交稿与记忆任务，跨槽同会话并发锁 409 生效', async () => {
    const sharedDataDir = makeTempDir('luobi-dual-db-');
    const appA = createApp(
      { dataDir: sharedDataDir, initAdminPassword: 'TestAdmin#Password2026' },
      { startMemoryWorker: false, startTrendsWorker: false },
    );
    activeApps.push(appA);

    const admin = appA.dbCtx.sqlite
      .prepare<[], { id: string }>(`SELECT id FROM users LIMIT 1`)
      .get()!;
    const now = new Date().toISOString();
    appA.dbCtx.sqlite
      .prepare(
        `INSERT INTO works(id, owner_id, title, created_at, updated_at) VALUES('w1', ?, '双槽测试作品', ?, ?)`,
      )
      .run(admin.id, now, now);
    appA.dbCtx.sqlite
      .prepare(
        `INSERT INTO volumes(id, work_id, sort_order, title, created_at, updated_at) VALUES('v1', 'w1', 1, '第一卷', ?, ?)`,
      )
      .run(now, now);
    appA.dbCtx.sqlite
      .prepare(
        `INSERT INTO chapters(id, work_id, volume_id, sort_order, title, created_at, updated_at) VALUES('c1', 'w1', 'v1', 1, '第一章', ?, ?)`,
      )
      .run(now, now);

    // 1. 实例 A 持有在途交稿与正在执行的记忆任务；同时预置一条已崩溃孤儿记录
    appA.dbCtx.sqlite
      .prepare(
        `INSERT INTO submissions(id, work_id, owner_id, version_label, status, owner_instance_id, created_at, updated_at)
         VALUES('sub-live', 'w1', ?, 'v1', 'preparing', ?, ?, ?),
               ('sub-orphan', 'w1', ?, 'v2', 'preparing', 'dead-instance-id', ?, ?)`,
      )
      .run(admin.id, appA.leaseManager.instanceId, now, now, admin.id, now, now);
    appA.dbCtx.sqlite
      .prepare(
        `INSERT INTO memory_jobs(id, work_id, chapter_id, target_version, status, owner_instance_id, created_at, updated_at)
         VALUES('job-live', 'w1', 'c1', 1, 'running', ?, ?, ?),
               ('job-orphan', 'w1', 'c1', 2, 'running', 'dead-instance-id', ?, ?)`,
      )
      .run(appA.leaseManager.instanceId, now, now, now, now);

    // 2. 实例 A 抢占会话 s1 的流式锁
    expect(appA.leaseManager.tryAcquireChatStream('s1')).toBe(true);

    // 3. 实例 B 在实例 A 仍在运行期间连接同一数据库启动
    const appB = createApp(
      { dataDir: sharedDataDir, initAdminPassword: 'TestAdmin#Password2026' },
      { startMemoryWorker: false, startTrendsWorker: false },
    );
    activeApps.push(appB);

    // 验证：实例 A 的在途交稿与运行中记忆任务完好保留；孤儿交稿已清理、孤儿记忆任务已重置为 pending
    const liveSub = appB.dbCtx.sqlite
      .prepare<[], { status: string }>(`SELECT status FROM submissions WHERE id = 'sub-live'`)
      .get();
    const orphanSub = appB.dbCtx.sqlite
      .prepare<[], { status: string }>(`SELECT status FROM submissions WHERE id = 'sub-orphan'`)
      .get();
    expect(liveSub?.status).toBe('preparing');
    expect(orphanSub).toBeUndefined();

    const liveJob = appB.dbCtx.sqlite
      .prepare<[], { status: string }>(`SELECT status FROM memory_jobs WHERE id = 'job-live'`)
      .get();
    const orphanJob = appB.dbCtx.sqlite
      .prepare<[], { status: string }>(`SELECT status FROM memory_jobs WHERE id = 'job-orphan'`)
      .get();
    expect(liveJob?.status).toBe('running');
    expect(orphanJob?.status).toBe('pending');

    // 验证：实例 B 无法绕过实例 A 的同会话流式锁，且不能越权释放实例 A 的锁
    expect(appB.leaseManager.tryAcquireChatStream('s1')).toBe(false);
    appB.leaseManager.releaseChatStream('s1');
    expect(appB.leaseManager.tryAcquireChatStream('s1')).toBe(false);

    // 实例 A 释放后，实例 B 立刻可获取
    appA.leaseManager.releaseChatStream('s1');
    expect(appB.leaseManager.tryAcquireChatStream('s1')).toBe(true);

    // 验证：失权后 renewChatStream 返回 lost、isChatStreamOwned 返回 false
    expect(appA.leaseManager.renewChatStream('s1')).toBe('lost');
    expect(appA.leaseManager.isChatStreamOwned('s1')).toBe(false);
    expect(appB.leaseManager.renewChatStream('s1')).toBe('ok');
    expect(appB.leaseManager.isChatStreamOwned('s1')).toBe(true);

    // 验证：若老槽位 A 在 B 启动后崩溃（心跳过期），B 的在线回收能把 A 的 running 记忆任务置回 pending
    const expiredIso = new Date(Date.now() - 120_000).toISOString();
    appB.dbCtx.sqlite
      .prepare(`UPDATE runtime_instances SET heartbeat_at = ? WHERE id = ?`)
      .run(expiredIso, appA.leaseManager.instanceId);
    expect(appB.leaseManager.reclaimExpiredMemoryJobs()).toBe(1);
    const reclaimed = appB.dbCtx.sqlite
      .prepare<[], { status: string }>(`SELECT status FROM memory_jobs WHERE id = 'job-live'`)
      .get();
    expect(reclaimed?.status).toBe('pending');
  });

  it('网关上游 SSE 提前异常截断时立即传播断流错误，绝不挂起下游', async () => {
    const tmpDir = makeTempDir('luobi-gw-abort-');
    const upstreamFile = path.join(tmpDir, 'active-upstream.json');

    const flakyServer = http.createServer((req, res) => {
      if (req.url === '/api/chat/flaky') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.write('data: {"chunk":1}\n\n');
        // 50ms 后模拟上游进程崩溃强制断开连接（未发送正常结束）
        setTimeout(() => {
          res.destroy();
        }, 50);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => flakyServer.listen(0, '127.0.0.1', r));
    const port = (flakyServer.address() as { port: number }).port;
    fs.writeFileSync(upstreamFile, JSON.stringify({ host: '127.0.0.1', port, slot: 'a' }));

    const gw = await startGatewayServer({
      host: '127.0.0.1',
      port: 0,
      upstreamFile,
      defaultUpstream: { host: '127.0.0.1', port, slot: 'a' },
    });

    try {
      const resp = await fetch(`http://127.0.0.1:${gw.port}/api/chat/flaky`);
      expect(resp.status).toBe(200);
      const reader = resp.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain('"chunk":1');

      // 必须在 400ms 内立刻抛出断流错误，绝不挂起
      const outcome = await Promise.race([
        reader
          .read()
          .then((r) => (r.done ? 'eof' : 'more'))
          .catch(() => 'error'),
        new Promise<string>((r) => setTimeout(() => r('timeout'), 400)),
      ]);
      expect(outcome).toBe('error');
    } finally {
      await gw.close();
      await new Promise<void>((r) => flakyServer.close(() => r()));
    }
  });

  it('配置守卫：非法 DRAIN_TIMEOUT_MS 安全回退、minCompatibleVersion 自动钳制不高于当前版、快照拒绝非法与重复 buildId', async () => {
    const tmpDir = makeTempDir('luobi-cfg-guard-');
    const prevDrain = process.env.DRAIN_TIMEOUT_MS;
    try {
      process.env.DRAIN_TIMEOUT_MS = 'not-a-number';
      const cfg = loadConfig({ dataDir: tmpDir });
      expect(cfg.drainTimeoutMs).toBe(900_000);
    } finally {
      if (prevDrain === undefined) delete process.env.DRAIN_TIMEOUT_MS;
      else process.env.DRAIN_TIMEOUT_MS = prevDrain;
    }

    // minCompatibleVersion 高于当前发布版本时自动钳制，防止无限提示更新
    const inst = createApp(
      {
        dataDir: makeTempDir('luobi-clamp-'),
        initAdminPassword: 'TestAdmin#Password2026',
        versionOverride: {
          version: '1.0.0',
          buildId: '1.0.0-test',
          minCompatibleVersion: '9.9.9',
        },
      },
      { startMemoryWorker: false, startTrendsWorker: false },
    );
    activeApps.push(inst);
    const verJson = (await (await inst.app.request('/api/version')).json()) as {
      version: string;
      minCompatibleVersion: string;
    };
    expect(verJson.version).toBe('1.0.0');
    expect(verJson.minCompatibleVersion).toBe('1.0.0');

    // 快照生成器校验非法 buildId 与拒绝覆盖已存在快照
    const snapUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts/create-release-snapshot.mjs')).href;
    const { validateBuildId, createReleaseSnapshot } = (await import(snapUrl)) as {
      validateBuildId: (id: string) => void;
      createReleaseSnapshot: (opts: {
        rootDir: string;
        releasesRoot: string;
        buildId: string;
      }) => string;
    };
    expect(() => validateBuildId('../escape')).toThrow();
    expect(() => validateBuildId('bad/id')).toThrow();
    const relRoot = makeTempDir('luobi-rel-guard-');
    fs.mkdirSync(path.join(relRoot, 'dup-build-1'), { recursive: true });
    expect(() =>
      createReleaseSnapshot({ rootDir: REPO_ROOT, releasesRoot: relRoot, buildId: 'dup-build-1' }),
    ).toThrow(/已存在/);

    // 独立隔离验证：工作区原位改写依赖文件内容，已生成的快照读到的仍是旧内容（不共享 inode）
    const fakeRepo = makeTempDir('luobi-fake-repo-');
    fs.mkdirSync(path.join(fakeRepo, 'shared/dist'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'server/dist'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'web/dist'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'node_modules/.pnpm/demo@1.0.0/node_modules/demo'), {
      recursive: true,
    });
    fs.writeFileSync(path.join(fakeRepo, 'package.json'), '{"name":"fake"}');
    fs.writeFileSync(path.join(fakeRepo, 'shared/package.json'), '{"name":"@luobi/shared"}');
    fs.writeFileSync(path.join(fakeRepo, 'server/package.json'), '{"name":"@luobi/server"}');
    const depFile = path.join(fakeRepo, 'node_modules/.pnpm/demo@1.0.0/node_modules/demo/index.js');
    fs.writeFileSync(depFile, 'export const v = "v1";');

    const snapDir = createReleaseSnapshot({
      rootDir: fakeRepo,
      releasesRoot: relRoot,
      buildId: 'iso-build-1',
    });
    // 模拟工作区原地改写依赖文件
    fs.writeFileSync(depFile, 'export const v = "mutated-in-place";');
    const snapDep = path.join(snapDir, 'node_modules/.pnpm/demo@1.0.0/node_modules/demo/index.js');
    expect(fs.readFileSync(snapDep, 'utf8')).toBe('export const v = "v1";');

    // 防回归守卫：手工篡改 web/dist/version.json 导致与前端入口脚本内嵌 buildId 不一致时必须拒绝发版
    fs.mkdirSync(path.join(fakeRepo, 'web/dist/assets'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeRepo, 'web/dist/index.html'),
      '<script type="module" src="/assets/index-abc12345.js"></script>',
    );
    fs.writeFileSync(
      path.join(fakeRepo, 'web/dist/assets/index-abc12345.js'),
      'const BUILD="1.0.5-old-bundle";',
    );
    fs.writeFileSync(
      path.join(fakeRepo, 'web/dist/version.json'),
      JSON.stringify({ version: '1.0.5', buildId: '1.0.5-hand-edited' }),
    );
    expect(() =>
      createReleaseSnapshot({
        rootDir: fakeRepo,
        releasesRoot: relRoot,
        buildId: '1.0.5-hand-edited',
      }),
    ).toThrow(/内嵌构建号不一致/);

    // 对齐后允许正常打快照
    fs.writeFileSync(
      path.join(fakeRepo, 'web/dist/version.json'),
      JSON.stringify({ version: '1.0.5', buildId: '1.0.5-old-bundle' }),
    );
    const alignedSnap = createReleaseSnapshot({
      rootDir: fakeRepo,
      releasesRoot: relRoot,
      buildId: '1.0.5-old-bundle',
    });
    expect(fs.existsSync(path.join(alignedSnap, 'web/dist/version.json'))).toBe(true);
  });
});
