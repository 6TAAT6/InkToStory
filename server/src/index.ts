import { createAdaptorServer } from '@hono/node-server';
import { createApp } from './app.js';

const LISTEN_BACKLOG = 2048;

process.on('uncaughtExceptionMonitor', (err, origin) => {
  console.error(
    `[落笔成章] 未捕获致命异常 (${origin}):`,
    err instanceof Error ? `${err.name}: ${err.message}` : String(err),
  );
});

process.on('unhandledRejection', (reason) => {
  console.error(
    '[落笔成章] 未处理 Promise 拒绝:',
    reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason),
  );
  process.exit(1);
});

const instance = createApp();

const server = createAdaptorServer({
  fetch: instance.app.fetch,
  hostname: instance.config.host,
});

// 长篇大纲与长章节流式生成可能持续 5~15 分钟，必须关闭 Node 默认 5 分钟 requestTimeout 避免误杀 SSE 长连接
if ('requestTimeout' in server) {
  (server as { requestTimeout: number }).requestTimeout = 0;
}
if ('timeout' in server) {
  (server as { timeout: number }).timeout = 0;
}
if ('keepAliveTimeout' in server) {
  (server as { keepAliveTimeout: number }).keepAliveTimeout = 65_000;
}
if ('headersTimeout' in server) {
  (server as { headersTimeout: number }).headersTimeout = 70_000;
}

server.once('error', (err) => {
  console.error(
    '[落笔成章] 服务监听启动失败:',
    err instanceof Error ? `${err.name}: ${err.message}` : String(err),
  );
  try {
    instance.close();
  } catch {
    // 忽略启动失败清理异常
  }
  process.exit(1);
});

server.listen(
  {
    port: instance.config.port,
    host: instance.config.host,
    backlog: LISTEN_BACKLOG,
  },
  () => {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : instance.config.port;
    const ver = instance.versionProvider.getVersionInfo();
    console.log(
      `[落笔成章] 服务已启动：http://${instance.config.host}:${port}（版本：${ver.displayVersion}，构建：${ver.buildId}，数据目录：${instance.config.dataDir}）`,
    );
  },
);

let shuttingDown = false;

async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;

  const snap = instance.drainController.getSnapshot();
  console.log(
    `[落笔成章] 收到 ${signal}，开始平滑下线（在途请求：${snap.activeRequests}，进行中对话流：${snap.activeStreams}，记忆任务：${snap.activeJobs}）...`,
  );

  // 1. 标记 draining（/api/health 返回 503）并停止拉起新后台定时任务
  instance.beginDrain();

  // 2. 停止接受新 TCP 连接，但保留所有已建立的连接直至完成
  const serverClosed = new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

  // 3. 安静等待所有正在保存的请求与正在吐字的小豹对话流完成并落库
  const result = await instance.drainController.waitUntilDrained(instance.config.drainTimeoutMs);
  if (!result.drained) {
    console.warn(
      `[落笔成章] 排空达到上限（${instance.config.drainTimeoutMs}ms），仍有在途请求 ${result.remainingRequests}、对话流 ${result.remainingStreams}、记忆任务 ${result.remainingJobs}，将强制收尾退出`,
    );
  }

  // 主动关闭空闲 keep-alive 连接，避免 server.close 长时间挂起
  if ('closeIdleConnections' in server && typeof server.closeIdleConnections === 'function') {
    server.closeIdleConnections();
  }
  await Promise.race([
    serverClosed,
    new Promise<void>((resolve) => setTimeout(resolve, 3000)),
  ]);

  instance.close();
  console.log('[落笔成章] 服务已安全退出');
  process.exit(0);
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
