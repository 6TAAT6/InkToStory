#!/usr/bin/env node
/**
 * 「落笔成章」全栈同口径性能与稳定性压测套件
 *
 * 用法：
 *   node scripts/perf-bench.mjs [选项]
 *
 * 选项：
 *   --rounds <N>        每项 HTTP 基准重复轮数（取中位数，默认 3）
 *   --format <fmt>      标准输出格式：markdown | json | both（默认 markdown）
 *   --json              快捷等同于 --format json
 *   --out-json <file>   同时将结构化 JSON 报告写入指定文件
 *   --out-md <file>     同时将 Markdown 报告写入指定文件
 *   --baseline <file>   加载改造前 JSON 报告，自动计算 Before vs After 倍率对比
 *   --assert            启用验收门禁断言（校验 0 错误率、业务正确性与核心指标）
 *   -h, --help          显示帮助信息
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function requireFlagValue(argv, idx, flagName) {
  const next = argv[idx + 1];
  if (!next || next.startsWith('-')) {
    console.error(`[落笔成章压测] 错误：选项 ${flagName} 缺少有效参数值。`);
    process.exit(1);
  }
  return next;
}

function parseArgs(argv) {
  const opts = {
    rounds: 3,
    format: 'markdown',
    outJson: '',
    outMd: '',
    baseline: '',
    assertMode: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      console.log(
        [
          '用法：node scripts/perf-bench.mjs [选项]',
          '  --rounds <N>       重复轮数取中位数（默认 3）',
          '  --format <fmt>     输出格式：markdown | json | both（默认 markdown）',
          '  --json             等同于 --format json',
          '  --out-json <file>  输出 JSON 报告到文件',
          '  --out-md <file>    输出 Markdown 报告到文件',
          '  --baseline <file>  对比基线 JSON 文件输出提升倍率',
          '  --assert           启用严格正确性与零错误率门禁',
        ].join('\n'),
      );
      process.exit(0);
    } else if (arg === '--json') {
      opts.format = 'json';
    } else if (arg === '--assert') {
      opts.assertMode = true;
    } else if (arg === '--rounds') {
      const raw = requireFlagValue(argv, i++, '--rounds');
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 15) {
        console.error(`[落笔成章压测] 错误：--rounds 必须为 1~15 的整数，当前值：${raw}`);
        process.exit(1);
      }
      opts.rounds = n;
    } else if (arg.startsWith('--rounds=')) {
      const raw = arg.slice('--rounds='.length);
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 15) {
        console.error(`[落笔成章压测] 错误：--rounds 必须为 1~15 的整数，当前值：${raw}`);
        process.exit(1);
      }
      opts.rounds = n;
    } else if (arg === '--format') {
      opts.format = requireFlagValue(argv, i++, '--format');
    } else if (arg.startsWith('--format=')) {
      const val = arg.slice('--format='.length).trim();
      if (!val) {
        console.error('[落笔成章压测] 错误：--format 缺少有效参数值。');
        process.exit(1);
      }
      opts.format = val;
    } else if (arg === '--out-json') {
      opts.outJson = requireFlagValue(argv, i++, '--out-json');
    } else if (arg.startsWith('--out-json=')) {
      const val = arg.slice('--out-json='.length).trim();
      if (!val) {
        console.error('[落笔成章压测] 错误：--out-json 缺少文件路径。');
        process.exit(1);
      }
      opts.outJson = val;
    } else if (arg === '--out-md') {
      opts.outMd = requireFlagValue(argv, i++, '--out-md');
    } else if (arg.startsWith('--out-md=')) {
      const val = arg.slice('--out-md='.length).trim();
      if (!val) {
        console.error('[落笔成章压测] 错误：--out-md 缺少文件路径。');
        process.exit(1);
      }
      opts.outMd = val;
    } else if (arg === '--baseline') {
      opts.baseline = requireFlagValue(argv, i++, '--baseline');
    } else if (arg.startsWith('--baseline=')) {
      const val = arg.slice('--baseline='.length).trim();
      if (!val) {
        console.error('[落笔成章压测] 错误：--baseline 缺少文件路径。');
        process.exit(1);
      }
      opts.baseline = val;
    } else if (arg.startsWith('-')) {
      console.error(`[落笔成章压测] 错误：未知参数 ${arg}`);
      process.exit(1);
    }
  }
  return opts;
}

const CLI = parseArgs(process.argv.slice(2));

// 仅明确记录为改造新增的能力场景允许基线标 skipped；其余核心场景严禁跳过
const ALLOWED_OPTIONAL_SKIP_IDS = new Set([
  'work_cover_status',
  'static_js_direct_hot_304',
  'static_js_gateway_hot_304',
  'static_js_direct_cold_identity',
]);

// 显式传入 --baseline 时立即强校验文件存在性、结构与每项关键对比字段合法性，绝不静默跳过
function loadAndValidateBaseline(filePath) {
  if (!filePath) return null;
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    console.error(`[落笔成章压测] 错误：指定的 --baseline 文件不存在：${resolved}`);
    process.exit(1);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    console.error(
      `[落笔成章压测] 错误：--baseline 文件 JSON 解析失败（${resolved}）：${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !parsed.meta ||
    typeof parsed.meta !== 'object' ||
    !Array.isArray(parsed.httpBenchmarks) ||
    parsed.httpBenchmarks.length === 0
  ) {
    console.error(
      `[落笔成章压测] 错误：--baseline 文件格式无效（缺少 meta 或非空 httpBenchmarks 数组）：${resolved}`,
    );
    process.exit(1);
  }
  const seenIds = new Set();
  for (const item of parsed.httpBenchmarks) {
    if (!item || typeof item.id !== 'string' || !item.id.trim()) {
      console.error(`[落笔成章压测] 错误：--baseline 中存在缺少 id 的基准项：${resolved}`);
      process.exit(1);
    }
    if (seenIds.has(item.id)) {
      console.error(`[落笔成章压测] 错误：--baseline 中存在重复 id（${item.id}）：${resolved}`);
      process.exit(1);
    }
    seenIds.add(item.id);
    if (item.topology !== 'direct' && item.topology !== 'gateway') {
      console.error(
        `[落笔成章压测] 错误：--baseline 项 ${item.id} 缺少有效 topology（需为 direct/gateway）：${resolved}`,
      );
      process.exit(1);
    }
    if (typeof item.cacheState !== 'string' || !item.cacheState.trim()) {
      console.error(`[落笔成章压测] 错误：--baseline 项 ${item.id} 缺少有效 cacheState：${resolved}`);
      process.exit(1);
    }
    if (!Number.isInteger(item.concurrency) || item.concurrency < 1) {
      console.error(
        `[落笔成章压测] 错误：--baseline 项 ${item.id} 缺少有效 concurrency（需为正整数）：${resolved}`,
      );
      process.exit(1);
    }
    if (typeof item.skipped !== 'boolean' && item.skipped !== undefined) {
      console.error(`[落笔成章压测] 错误：--baseline 项 ${item.id} 的 skipped 字段必须为布尔值：${resolved}`);
      process.exit(1);
    }
    if (!item.skipped) {
      if (typeof item.encoding !== 'string' || !item.encoding.trim()) {
        console.error(`[落笔成章压测] 错误：--baseline 项 ${item.id} 缺少有效 encoding：${resolved}`);
        process.exit(1);
      }
      if (typeof item.qps !== 'number' || !Number.isFinite(item.qps) || item.qps < 0) {
        console.error(`[落笔成章压测] 错误：--baseline 项 ${item.id} 缺少有效数值 qps：${resolved}`);
        process.exit(1);
      }
      if (
        typeof item.p50Ms !== 'number' ||
        !Number.isFinite(item.p50Ms) ||
        typeof item.p95Ms !== 'number' ||
        !Number.isFinite(item.p95Ms) ||
        typeof item.p99Ms !== 'number' ||
        !Number.isFinite(item.p99Ms)
      ) {
        console.error(
          `[落笔成章压测] 错误：--baseline 项 ${item.id} 缺少有效延迟字段（p50Ms/p95Ms/p99Ms）：${resolved}`,
        );
        process.exit(1);
      }
    }
  }
  return { path: resolved, data: parsed };
}

const BASELINE_BUNDLE = loadAndValidateBaseline(CLI.baseline);

function assertBuildExists() {
  const required = [
    'server/dist/app.js',
    'server/dist/gateway.js',
    'shared/dist/word-count.js',
    'web/dist/index.html',
  ];
  const missing = required.filter((rel) => !fs.existsSync(path.join(REPO_ROOT, rel)));
  if (missing.length > 0) {
    console.error(
      `[落笔成章压测] 缺少编译产物：${missing.join(', ')}。请先执行 pnpm build 后再运行压测。`,
    );
    process.exit(1);
  }
}

assertBuildExists();

const distImport = (rel) => import(pathToFileURL(path.join(REPO_ROOT, rel)).href);

const { serve } = await distImport('server/node_modules/@hono/node-server/dist/index.mjs');
const { createApp } = await distImport('server/dist/app.js');
const { startGatewayServer } = await distImport('server/dist/gateway.js');
const { syncChapterFts } = await distImport('server/dist/db/init.js');
const cryptoMod = await distImport('server/dist/lib/crypto.js');
const { encryptSecret, decryptSecret, generateId, verifyPassword } = cryptoMod;
const { assembleNovelContext } = await distImport('server/dist/lib/memory.js');
const { buildWorkDocxBuffer, buildWorkTxt } = await distImport('server/dist/lib/exporter.js');
const { countNovelWords, estimateTokens, plainTextToTiptapDoc } = await distImport(
  'shared/dist/word-count.js',
);
const { IMAGE_GEN_SETTINGS_KEYS } = await distImport('server/dist/lib/cover-gen.js');

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function roundNum(n, digits = 2) {
  return Number(Number(n).toFixed(digits));
}

function fmtBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function decodeBodyIfCompressed(buf, contentEncoding) {
  const enc = String(contentEncoding || '').toLowerCase().trim();
  if (enc === 'br') return zlib.brotliDecompressSync(buf);
  if (enc === 'gzip') return zlib.gunzipSync(buf);
  if (enc === 'deflate') return zlib.inflateSync(buf);
  return buf;
}

// 确定性同口径文本构造（与基线脚本完全一致）
function makeParagraph(seedIdx) {
  const base =
    '长夜将尽，青石阶上的残雪映着檐角铜铃微晃，沈砚收起袖中半枚残玉，抬眼望向城楼深处那盏未熄的孤灯。风从北巷穿过，带着铁锈与陈墨交织的寒意，巡夜更夫的梆子声在三重宫墙外沉沉落下。';
  return `${base}第${seedIdx}段记事：谢清晏与陆明川在书阁旧案前对峙，指尖按在泛黄的账册边角，彼此皆未率先开口。`;
}

function makeChapterText(chapterIdx, targetWords = 2000) {
  const paras = [];
  let acc = 0;
  let p = 0;
  while (acc < targetWords) {
    const line = makeParagraph(chapterIdx * 100 + p);
    paras.push(line);
    acc += line.length;
    p++;
  }
  if (chapterIdx === 17) {
    paras.push('沈砚终于查明当年青铜匣中藏着的真正密信，信末落款正是失踪十年的北境兵符掌印。');
  }
  return paras.join('\n\n');
}

function makeTrendBooks(platform, dayOffset, count = 60) {
  const books = [];
  for (let i = 0; i < count; i++) {
    const id = `${platform}_book_${(i + dayOffset) % 85}`;
    books.push({
      bookId: id,
      rank: i + 1,
      title: `重生之系统空间甜宠第${i + 1}书`,
      author: `作者${i % 20}`,
      platform,
      boardName: `测试热榜 #${i + 1}`,
      category: i % 3 === 0 ? '古风言情' : i % 3 === 1 ? '玄幻仙侠' : '都市幻想',
      subCategory: i % 3 === 0 ? '宫斗宅斗' : i % 3 === 1 ? '传统玄幻' : '都市脑洞',
      tags: ['重生', '系统', '甜宠', '权谋'],
      metricLabel: '在读',
      metricText: `${100 - i}万`,
      metricValue: (100 - i) * 10000,
      wordCount: 850000,
      wordDisplay: '85万字',
      statusText: '连载中',
      intro:
        '这是一段用于性能压测的模拟网文作品简介，包含重生、系统、悬疑、权谋等热门网文风向标元素词，用于真实测试高频标签提取与榜单 JSON 反序列化开销。',
      cover: 'https://example.com/cover.jpg',
      url: `https://example.com/book/${id}`,
      isNew: i % 10 === 0,
      isHotQualified: i < 20,
      rankChange: (i % 7) - 3,
    });
  }
  return books;
}

function getChinaDateStr(offsetDays = 0) {
  const d = new Date(Date.now() - offsetDays * 86_400_000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

const keepAliveAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 128,
  maxFreeSockets: 64,
});

function httpReq({
  port,
  method = 'GET',
  reqPath,
  headers = {},
  body = null,
  agent = keepAliveAgent,
  collectFullBody = false,
}) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers,
        agent,
      },
      (res) => {
        let wireBytes = 0;
        const chunks = [];
        res.on('data', (chunk) => {
          wireBytes += chunk.length;
          if (collectFullBody || wireBytes < 65536) {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          const rawBuf = Buffer.concat(chunks);
          resolve({
            status: res.statusCode || 0,
            ms: performance.now() - start,
            wireBytes,
            headers: res.headers,
            rawBuf,
            bodyHead: rawBuf.toString('utf8', 0, 512),
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

async function benchHttpSingleRound({
  name,
  port,
  method = 'GET',
  reqPath,
  headers = {},
  bodyFactory = null,
  concurrency = 16,
  totalRequests = 200,
  expectedStatus = 200,
}) {
  const latencies = [];
  let totalWireBytes = 0;
  let errors = 0;
  let cursor = 0;
  let lastEncoding = 'identity';
  const startWall = performance.now();

  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= totalRequests) break;
      const body = bodyFactory ? bodyFactory(idx) : null;
      try {
        const res = await httpReq({ port, method, reqPath, headers, body });
        if (res.status !== expectedStatus) {
          errors++;
        } else {
          latencies.push(res.ms);
          totalWireBytes += res.wireBytes;
          lastEncoding = String(res.headers['content-encoding'] || 'identity');
        }
      } catch {
        errors++;
      }
    }
  });

  await Promise.all(workers);
  const wallSec = Math.max(0.0001, (performance.now() - startWall) / 1000);
  latencies.sort((a, b) => a - b);

  return {
    name,
    errors,
    okCount: latencies.length,
    qps: latencies.length / wallSec,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    avgWireBytes: latencies.length ? totalWireBytes / latencies.length : 0,
    mbPerSec: totalWireBytes / (1024 * 1024) / wallSec,
    encoding: lastEncoding,
  };
}

async function benchHttp({
  id,
  name,
  topology = 'direct',
  cacheState = 'hot-200',
  requestedEncoding = 'identity',
  port,
  method = 'GET',
  reqPath,
  headers = {},
  bodyFactory = null,
  concurrency = 16,
  totalRequests = 200,
  warmup = 10,
  rounds = CLI.rounds,
  expectedStatus = 200,
  validateBody = null,
}) {
  // 预热与正确性校验
  for (let i = 0; i < warmup; i++) {
    const body = bodyFactory ? bodyFactory(i) : null;
    const res = await httpReq({
      port,
      method,
      reqPath,
      headers,
      body,
      collectFullBody: i === 0 && Boolean(validateBody),
    });
    if (res.status !== expectedStatus) {
      throw new Error(`[${name}] warmup failed: status=${res.status} body=${res.bodyHead}`);
    }
    if (i === 0 && validateBody) {
      const decoded = decodeBodyIfCompressed(res.rawBuf, res.headers['content-encoding']);
      validateBody(decoded, res);
    }
  }

  const roundSamples = [];
  for (let r = 0; r < rounds; r++) {
    roundSamples.push(
      await benchHttpSingleRound({
        name,
        port,
        method,
        reqPath,
        headers,
        bodyFactory,
        concurrency,
        totalRequests,
        expectedStatus,
      }),
    );
  }

  const totalErrors = roundSamples.reduce((s, r) => s + r.errors, 0);
  return {
    id,
    name,
    topology,
    cacheState,
    requestedEncoding,
    encoding: roundSamples[roundSamples.length - 1]?.encoding || 'identity',
    concurrency,
    requestsPerRound: totalRequests,
    rounds,
    errors: totalErrors,
    qps: roundNum(median(roundSamples.map((r) => r.qps)), 1),
    p50Ms: roundNum(median(roundSamples.map((r) => r.p50Ms)), 2),
    p95Ms: roundNum(median(roundSamples.map((r) => r.p95Ms)), 2),
    p99Ms: roundNum(median(roundSamples.map((r) => r.p99Ms)), 2),
    avgWireBytes: Math.round(median(roundSamples.map((r) => r.avgWireBytes))),
    mbPerSec: roundNum(median(roundSamples.map((r) => r.mbPerSec)), 2),
    skipped: false,
  };
}

function pickLargestJsBundle(assetsDir) {
  const files = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js'));
  const tiptap = files.find((f) => f.startsWith('vendor-tiptap-'));
  if (tiptap) return tiptap;
  let best = files[0] || '';
  let bestSize = -1;
  for (const f of files) {
    const sz = fs.statSync(path.join(assetsDir, f)).size;
    if (sz > bestSize) {
      bestSize = sz;
      best = f;
    }
  }
  return best;
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-perf-bench-'));
const elMonitor = monitorEventLoopDelay({ resolution: 20 });
elMonitor.enable();
const cpuStart = process.cpuUsage();
const wallTotalStart = performance.now();
let peakRssBytes = process.memoryUsage().rss;
let peakHeapBytes = process.memoryUsage().heapUsed;
const memSampler = setInterval(() => {
  const m = process.memoryUsage();
  if (m.rss > peakRssBytes) peakRssBytes = m.rss;
  if (m.heapUsed > peakHeapBytes) peakHeapBytes = m.heapUsed;
}, 100);
memSampler.unref();

let appInstance = null;
let httpServer = null;
let gatewayHandle = null;

try {
  const webDistDir = path.join(REPO_ROOT, 'web/dist');
  const assetsDir = path.join(webDistDir, 'assets');
  const assetFiles = fs.readdirSync(assetsDir);
  const targetBundle = pickLargestJsBundle(assetsDir);
  const indexBundle = assetFiles.find((f) => f.startsWith('index-') && f.endsWith('.js')) || '';
  const targetBundleDiskBytes = fs.statSync(path.join(assetsDir, targetBundle)).size;
  const totalWebDistBytes = assetFiles.reduce(
    (sum, f) => sum + fs.statSync(path.join(assetsDir, f)).size,
    0,
  );

  // 初始化隔离环境（关闭后台定时任务与外部请求）
  appInstance = createApp(
    {
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: 0,
      initAdminUsername: 'admin',
      initAdminPassword: 'BenchPassword!2026',
      webDistDir,
      isProduction: true,
      trustProxy: false,
    },
    { startMemoryWorker: false, startTrendsWorker: false },
  );

  const { sqlite } = appInstance.dbCtx;
  const { config } = appInstance;

  // 采集 SQLite 生效 PRAGMA
  const pragmas = {
    journal_mode: sqlite.pragma('journal_mode', { simple: true }),
    synchronous: sqlite.pragma('synchronous', { simple: true }),
    cache_size: sqlite.pragma('cache_size', { simple: true }),
    mmap_size: sqlite.pragma('mmap_size', { simple: true }),
    temp_store: sqlite.pragma('temp_store', { simple: true }),
    wal_autocheckpoint: sqlite.pragma('wal_autocheckpoint', { simple: true }),
    journal_size_limit: sqlite.pragma('journal_size_limit', { simple: true }),
    busy_timeout: sqlite.pragma('busy_timeout', { simple: true }),
    page_size: sqlite.pragma('page_size', { simple: true }),
  };

  // 启动后端槽位服务
  let backendPort = 0;
  await new Promise((resolve) => {
    httpServer = serve(
      { fetch: appInstance.app.fetch, hostname: '127.0.0.1', port: 0 },
      (info) => {
        backendPort = info.port;
        resolve();
      },
    );
  });

  // 启动本地切换网关
  const upstreamFile = path.join(tmpDir, 'active-upstream.json');
  fs.writeFileSync(
    upstreamFile,
    JSON.stringify({ host: '127.0.0.1', port: backendPort, slot: 'a', version: '1.0.0' }),
  );
  gatewayHandle = await startGatewayServer({
    host: '127.0.0.1',
    port: 0,
    upstreamFile,
    defaultUpstream: { host: '127.0.0.1', port: backendPort, slot: 'a' },
    pollIntervalMs: 500,
  });
  const gatewayPort = gatewayHandle.port;

  // 登录获取管理员会话 Cookie
  const loginRes = await httpReq({
    port: backendPort,
    method: 'POST',
    reqPath: '/api/auth/login',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'BenchPassword!2026' }),
  });
  if (loginRes.status !== 200) {
    throw new Error(`压测登录失败: status=${loginRes.status} body=${loginRes.bodyHead}`);
  }
  const setCookie = loginRes.headers['set-cookie'];
  const cookieHeader = Array.isArray(setCookie)
    ? setCookie[0].split(';')[0]
    : String(setCookie || '').split(';')[0];
  const adminRow = sqlite
    .prepare(`SELECT id, password_hash FROM users WHERE username = 'admin'`)
    .get();
  const adminId = adminRow.id;

  // 构造同口径 10 作品（含 1 部 10 卷 × 50 章 = 500 章百万字长篇）+ 5 平台 14 日风向标快照
  const seedStart = performance.now();
  const nowIso = new Date().toISOString();
  const bigWorkId = generateId();
  const sampleChapterIds = [];
  const sampleVolumeIds = [];
  const outlineLongText = Array.from({ length: 40 }, (_, i) => makeParagraph(9000 + i)).join(
    '\n\n',
  );
  const outlineLongJson = JSON.stringify(plainTextToTiptapDoc(outlineLongText));

  const insertWork = sqlite.prepare(`
    INSERT INTO works(id, owner_id, title, work_type, pov, audience, tags_json, synopsis, outline_json, outline_text, status, total_words, memory_paused, created_at, updated_at)
    VALUES (?, ?, ?, 'long', 'third_person', 'female', '["古言","权谋"]', '百万字长篇压测作品简介', ?, ?, 'writing', ?, 0, ?, ?)
  `);
  const insertVol = sqlite.prepare(`
    INSERT INTO volumes(id, work_id, sort_order, title, outline_json, outline_text, word_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertCh = sqlite.prepare(`
    INSERT INTO chapters(id, work_id, volume_id, sort_order, title, outline_json, outline_text, content_json, content_text, word_count, status, version, content_version, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'done', 1, 1, ?, ?)
  `);
  const insertFts = sqlite.prepare(
    `INSERT INTO chapters_fts(chapter_id, work_id, title, content_text) VALUES (?, ?, ?, ?)`,
  );
  const insertMem = sqlite.prepare(`
    INSERT INTO chapter_memories(id, work_id, chapter_id, source_version, summary_text, key_facts_json, character_changes_json, new_hooks_json, resolved_hooks_json, is_locked, updated_at)
    VALUES (?, ?, ?, 1, '本章剧情摘要文本，沈砚与谢清晏在书阁达成密约。', '["关键事实1","关键事实2"]', '[{"name":"沈砚","change":"获得密信"}]', '["青铜匣秘密"]', '[]', 0, ?)
  `);
  const insertVolMem = sqlite.prepare(`
    INSERT INTO volume_memories(id, work_id, volume_id, summary_text, is_locked, updated_at)
    VALUES (?, ?, ?, '本卷核心剧情总结，北境兵变前夕各方势力浮出水面。', 0, ?)
  `);
  const insertChar = sqlite.prepare(`
    INSERT INTO characters(id, work_id, name, aliases_json, role_type, profile_json, profile_text, current_state_text, sort_order, created_at, updated_at)
    VALUES (?, ?, ?, ?, '主要角色', '{"type":"doc","content":[{"type":"paragraph"}]}', '角色详细设定文本内容', '当前状态：潜伏京城', ?, ?, ?)
  `);
  const insertWorld = sqlite.prepare(`
    INSERT INTO world_settings(id, work_id, category, title, content_json, content_text, sort_order, created_at, updated_at)
    VALUES (?, ?, '朝堂制度', ?, '{"type":"doc","content":[{"type":"paragraph"}]}', '世界观规则设定详情', ?, ?, ?)
  `);
  const insertHook = sqlite.prepare(`
    INSERT INTO foreshadowings(id, work_id, title, detail, planted_chapter_id, status, source_type, created_at, updated_at)
    VALUES (?, ?, ?, '伏笔详情说明', ?, 'open', 'auto', ?, ?)
  `);
  const insertRev = sqlite.prepare(`
    INSERT INTO chapter_revisions(id, chapter_id, version, reason, content_json, content_text, word_count, created_at)
    VALUES (?, ?, ?, '自动快照', ?, ?, ?, ?)
  `);
  const insertSub = sqlite.prepare(`
    INSERT INTO submissions(id, work_id, owner_id, version_label, word_count, chapter_count, status, note, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'local_archived', '测试交稿', ?, ?)
  `);
  const insertTrend = sqlite.prepare(`
    INSERT INTO trend_snapshots(id, platform, board_slug, category_key, snapshot_date, source_label, books_json, book_count, fetched_at)
    VALUES (?, ?, ?, ?, ?, '基准测试', ?, ?, ?)
  `);

  let totalBookWords = 0;
  let hotChapterText = '';
  let hotChapterJson = '';

  sqlite
    .transaction(() => {
      insertWork.run(
        bigWorkId,
        adminId,
        '百万字压测长篇《山河烬》',
        outlineLongJson,
        outlineLongText,
        0,
        nowIso,
        nowIso,
      );
      for (let v = 0; v < 10; v++) {
        const volId = generateId();
        sampleVolumeIds.push(volId);
        let volWords = 0;
        insertVol.run(
          volId,
          bigWorkId,
          v + 1,
          `第${v + 1}卷`,
          outlineLongJson.slice(0, 1000),
          '卷纲',
          0,
          nowIso,
          nowIso,
        );
        for (let c = 0; c < 50; c++) {
          const globalIdx = v * 50 + c + 1;
          const chId = generateId();
          if (sampleChapterIds.length < 10 || globalIdx === 498) sampleChapterIds.push(chId);
          const text = makeChapterText(globalIdx, 2000);
          const docJson = JSON.stringify(plainTextToTiptapDoc(text));
          const wc = countNovelWords(text);
          if (globalIdx === 498) {
            hotChapterText = text;
            hotChapterJson = docJson;
          }
          volWords += wc;
          totalBookWords += wc;
          insertCh.run(
            chId,
            bigWorkId,
            volId,
            c + 1,
            `第${globalIdx}章 风雪归人`,
            '{"type":"doc","content":[{"type":"paragraph"}]}',
            '章纲要点',
            docJson,
            text,
            wc,
            nowIso,
            nowIso,
          );
          insertFts.run(chId, bigWorkId, `第${globalIdx}章 风雪归人`, text);
          if (globalIdx <= 100) {
            insertMem.run(generateId(), bigWorkId, chId, nowIso);
          }
        }
        sqlite.prepare(`UPDATE volumes SET word_count = ? WHERE id = ?`).run(volWords, volId);
        insertVolMem.run(generateId(), bigWorkId, volId, nowIso);
      }
      sqlite.prepare(`UPDATE works SET total_words = ? WHERE id = ?`).run(totalBookWords, bigWorkId);

      // 热门章 20 条修订历史
      const hotChId = sampleChapterIds[sampleChapterIds.length - 1];
      for (let r = 1; r <= 20; r++) {
        insertRev.run(generateId(), hotChId, r, hotChapterJson, hotChapterText, 2000, nowIso);
      }

      // 30 角色、20 世界观、20 伏笔、5 交稿
      for (let i = 0; i < 30; i++) {
        insertChar.run(
          generateId(),
          bigWorkId,
          i === 0 ? '沈砚' : `角色${i}`,
          '["阿砚"]',
          i,
          nowIso,
          nowIso,
        );
      }
      for (let i = 0; i < 20; i++) {
        insertWorld.run(generateId(), bigWorkId, `设定条目${i}`, i, nowIso, nowIso);
      }
      for (let i = 0; i < 20; i++) {
        insertHook.run(generateId(), bigWorkId, `伏笔${i}`, sampleChapterIds[0], nowIso, nowIso);
      }
      for (let i = 1; i <= 5; i++) {
        insertSub.run(
          generateId(),
          bigWorkId,
          adminId,
          `v${i}.0`,
          totalBookWords,
          500,
          nowIso,
          nowIso,
        );
      }

      // 另建 9 部作品覆盖列表 N+1 测试（共 10 部作品）
      for (let w = 1; w <= 9; w++) {
        const wid = generateId();
        const vid = generateId();
        const cid = generateId();
        insertWork.run(
          wid,
          adminId,
          `测试作品${w}`,
          outlineLongJson,
          outlineLongText,
          50000,
          nowIso,
          nowIso,
        );
        insertVol.run(
          vid,
          wid,
          1,
          '第一卷',
          '{"type":"doc","content":[{"type":"paragraph"}]}',
          '',
          50000,
          nowIso,
          nowIso,
        );
        insertCh.run(
          cid,
          wid,
          vid,
          1,
          '第一章',
          '{"type":"doc","content":[{"type":"paragraph"}]}',
          '',
          hotChapterJson,
          hotChapterText,
          2000,
          nowIso,
          nowIso,
        );
        insertFts.run(cid, wid, '第一章', hotChapterText);
        insertSub.run(generateId(), wid, adminId, 'v1.0', 50000, 1, nowIso, nowIso);
      }

      // 5 平台 × 14 日风向标快照（中国时区日期）
      const defaults = [
        ['fanqie', 'female-new', 'all'],
        ['qidian', 'hotsales', '-1'],
        ['qimao', 'girl-new-day', 'all'],
        ['zongheng', 'new-book', 'all'],
        ['shuqi', 'boy-all', 'all'],
      ];
      for (const [platform, boardSlug, categoryKey] of defaults) {
        for (let d = 0; d < 14; d++) {
          const dt = getChinaDateStr(d);
          const books = makeTrendBooks(platform, d, 60);
          insertTrend.run(
            generateId(),
            platform,
            boardSlug,
            categoryKey,
            dt,
            JSON.stringify(books),
            books.length,
            nowIso,
          );
        }
      }
    })
    .immediate();

  const dbSizeBeforeBytes = fs.statSync(config.dbPath).size;
  const walSizeBeforeBytes = fs.existsSync(`${config.dbPath}-wal`)
    ? fs.statSync(`${config.dbPath}-wal`).size
    : 0;
  const seedMs = performance.now() - seedStart;

  const hotChapterId = sampleChapterIds[sampleChapterIds.length - 1];
  const batchIds = sampleChapterIds.slice(0, 3).join(',');
  const authHeaders = { Cookie: cookieHeader };
  const compressedAuthHeaders = { Cookie: cookieHeader, 'Accept-Encoding': 'br, gzip' };

  // 1. EXPLAIN QUERY PLAN 索引审计
  const queryPlans = {
    volumeMemoriesByWork: sqlite
      .prepare(`EXPLAIN QUERY PLAN SELECT * FROM volume_memories WHERE work_id = ?`)
      .all(bigWorkId)
      .map((r) => r.detail),
    memoryJobsFailedByWork: sqlite
      .prepare(
        `EXPLAIN QUERY PLAN SELECT last_error FROM memory_jobs WHERE work_id = ? AND status = 'failed' ORDER BY updated_at DESC LIMIT 1`,
      )
      .all(bigWorkId)
      .map((r) => r.detail),
    memoryJobsWorkChVer: sqlite
      .prepare(
        `EXPLAIN QUERY PLAN SELECT id FROM memory_jobs WHERE work_id = ? AND chapter_id = ? AND status = 'pending' AND target_version = 1`,
      )
      .all(bigWorkId, hotChapterId)
      .map((r) => r.detail),
    chaptersByWorkSorted: sqlite
      .prepare(
        `EXPLAIN QUERY PLAN SELECT id, title, word_count FROM chapters WHERE work_id = ? ORDER BY sort_order ASC, created_at ASC`,
      )
      .all(bigWorkId)
      .map((r) => r.detail),
    worksByOwnerSorted: sqlite
      .prepare(`EXPLAIN QUERY PLAN SELECT id, title FROM works WHERE owner_id = ? ORDER BY updated_at DESC`)
      .all(adminId)
      .map((r) => r.detail),
    sessionsByTokenHash: sqlite
      .prepare(`EXPLAIN QUERY PLAN SELECT * FROM sessions WHERE token_hash = ?`)
      .all('bench-token-hash')
      .map((r) => r.detail),
    chatAttachmentsByWorkOwner: sqlite
      .prepare(`EXPLAIN QUERY PLAN SELECT id FROM chat_attachments WHERE work_id = ? AND owner_id = ?`)
      .all(bigWorkId, adminId)
      .map((r) => r.detail),
  };

  // 2. HTTP 基准测试
  const results = [];
  const staticPath = `/assets/${targetBundle}`;

  // 2.1 静态大 JS：真正未预载的冷 200（启动完成后动态写入 legacyAssetsDir，100% 避开启动预载，真实测量首次冷磁盘读）
  const coldBundleName = `cold-unpreloaded-${process.pid}-${Date.now()}.js`;
  const coldBundlePath = path.join(config.legacyAssetsDir, coldBundleName);
  fs.copyFileSync(path.join(assetsDir, targetBundle), coldBundlePath);
  const coldStaticRes = await httpReq({
    port: backendPort,
    reqPath: `/assets/${coldBundleName}`,
    headers: { 'Accept-Encoding': 'identity' },
  });
  const coldStaticOk =
    coldStaticRes.status === 200 && coldStaticRes.wireBytes === targetBundleDiskBytes;
  results.push({
    id: 'static_js_direct_cold_identity',
    name: `静态大 JS（直连，未预载冷 200，identity）`,
    topology: 'direct',
    cacheState: 'cold-200-unpreloaded',
    requestedEncoding: 'identity',
    encoding: String(coldStaticRes.headers['content-encoding'] || 'identity'),
    concurrency: 1,
    requestsPerRound: 1,
    rounds: 1,
    errors: coldStaticOk ? 0 : 1,
    qps: roundNum(1000 / Math.max(0.01, coldStaticRes.ms), 1),
    p50Ms: roundNum(coldStaticRes.ms, 2),
    p95Ms: roundNum(coldStaticRes.ms, 2),
    p99Ms: roundNum(coldStaticRes.ms, 2),
    avgWireBytes: coldStaticRes.wireBytes,
    mbPerSec: roundNum(
      coldStaticRes.wireBytes / (1024 * 1024) / Math.max(0.0001, coldStaticRes.ms / 1000),
      2,
    ),
    unpreloaded: true,
    skipped: false,
  });

  // 2.2 静态大 JS：热 200（直连 & 经网关，identity）
  results.push(
    await benchHttp({
      id: 'static_js_direct_hot_identity',
      name: `静态大 JS（直连，热 200，identity）`,
      topology: 'direct',
      cacheState: 'hot-200',
      requestedEncoding: 'identity',
      port: backendPort,
      reqPath: staticPath,
      headers: { 'Accept-Encoding': 'identity' },
      concurrency: 16,
      totalRequests: 200,
    }),
  );
  results.push(
    await benchHttp({
      id: 'static_js_gateway_hot_identity',
      name: `静态大 JS（经网关，热 200，identity）`,
      topology: 'gateway',
      cacheState: 'hot-200',
      requestedEncoding: 'identity',
      port: gatewayPort,
      reqPath: staticPath,
      headers: { 'Accept-Encoding': 'identity' },
      concurrency: 16,
      totalRequests: 200,
    }),
  );

  // 2.3 静态大 JS：热 200（直连 & 经网关，Accept-Encoding: br, gzip）
  const probeCompRes = await httpReq({
    port: backendPort,
    reqPath: staticPath,
    headers: { 'Accept-Encoding': 'br, gzip' },
  });
  const staticCompEtag = probeCompRes.headers.etag || '';

  results.push(
    await benchHttp({
      id: 'static_js_direct_hot_compressed',
      name: `静态大 JS（直连，热 200，br/gzip）`,
      topology: 'direct',
      cacheState: 'hot-200',
      requestedEncoding: 'br, gzip',
      port: backendPort,
      reqPath: staticPath,
      headers: { 'Accept-Encoding': 'br, gzip' },
      concurrency: 16,
      totalRequests: 200,
    }),
  );
  results.push(
    await benchHttp({
      id: 'static_js_gateway_hot_compressed',
      name: `静态大 JS（经网关，热 200，br/gzip）`,
      topology: 'gateway',
      cacheState: 'hot-200',
      requestedEncoding: 'br, gzip',
      port: gatewayPort,
      reqPath: staticPath,
      headers: { 'Accept-Encoding': 'br, gzip' },
      concurrency: 16,
      totalRequests: 200,
    }),
  );

  // 2.4 静态大 JS：热 304（If-None-Match）
  if (staticCompEtag) {
    results.push(
      await benchHttp({
        id: 'static_js_direct_hot_304',
        name: `静态大 JS（直连，热 304，If-None-Match）`,
        topology: 'direct',
        cacheState: 'hot-304',
        requestedEncoding: 'br, gzip',
        port: backendPort,
        reqPath: staticPath,
        headers: { 'Accept-Encoding': 'br, gzip', 'If-None-Match': staticCompEtag },
        concurrency: 16,
        totalRequests: 400,
        expectedStatus: 304,
      }),
    );
    results.push(
      await benchHttp({
        id: 'static_js_gateway_hot_304',
        name: `静态大 JS（经网关，热 304，If-None-Match）`,
        topology: 'gateway',
        cacheState: 'hot-304',
        requestedEncoding: 'br, gzip',
        port: gatewayPort,
        reqPath: staticPath,
        headers: { 'Accept-Encoding': 'br, gzip', 'If-None-Match': staticCompEtag },
        concurrency: 16,
        totalRequests: 400,
        expectedStatus: 304,
      }),
    );
  } else {
    results.push({
      id: 'static_js_direct_hot_304',
      name: `静态大 JS（直连，热 304，If-None-Match）`,
      topology: 'direct',
      cacheState: 'hot-304',
      requestedEncoding: 'br, gzip',
      encoding: 'none',
      concurrency: 16,
      requestsPerRound: 400,
      rounds: 0,
      errors: 0,
      qps: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      avgWireBytes: 0,
      mbPerSec: 0,
      skipped: true,
      skipReason: '当前服务端静态响应未下发 ETag',
    });
    results.push({
      id: 'static_js_gateway_hot_304',
      name: `静态大 JS（经网关，热 304，If-None-Match）`,
      topology: 'gateway',
      cacheState: 'hot-304',
      requestedEncoding: 'br, gzip',
      encoding: 'none',
      concurrency: 16,
      requestsPerRound: 400,
      rounds: 0,
      errors: 0,
      qps: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      avgWireBytes: 0,
      mbPerSec: 0,
      skipped: true,
      skipReason: '当前服务端静态响应未下发 ETag',
    });
  }

  // 2.5 index.html（直连 & 经网关）
  results.push(
    await benchHttp({
      id: 'static_index_direct',
      name: '静态 index.html（直连）',
      topology: 'direct',
      cacheState: 'hot-200',
      requestedEncoding: 'br, gzip',
      port: backendPort,
      reqPath: '/',
      headers: { 'Accept-Encoding': 'br, gzip' },
      concurrency: 16,
      totalRequests: 300,
    }),
  );
  results.push(
    await benchHttp({
      id: 'static_index_gateway',
      name: '静态 index.html（经网关）',
      topology: 'gateway',
      cacheState: 'hot-200',
      requestedEncoding: 'br, gzip',
      port: gatewayPort,
      reqPath: '/',
      headers: { 'Accept-Encoding': 'br, gzip' },
      concurrency: 16,
      totalRequests: 300,
    }),
  );

  // 2.6 /api/health 与 /api/auth/me（直连 vs 经网关）
  results.push(
    await benchHttp({
      id: 'health_direct_c32',
      name: 'GET /api/health（直连，c=32）',
      topology: 'direct',
      cacheState: 'dynamic',
      port: backendPort,
      reqPath: '/api/health',
      concurrency: 32,
      totalRequests: 800,
    }),
  );
  results.push(
    await benchHttp({
      id: 'health_gateway_c32',
      name: 'GET /api/health（经网关，c=32）',
      topology: 'gateway',
      cacheState: 'dynamic',
      port: gatewayPort,
      reqPath: '/api/health',
      concurrency: 32,
      totalRequests: 800,
    }),
  );
  results.push(
    await benchHttp({
      id: 'auth_me_direct_c32',
      name: 'GET /api/auth/me（直连，c=32）',
      topology: 'direct',
      cacheState: 'dynamic',
      port: backendPort,
      reqPath: '/api/auth/me',
      headers: authHeaders,
      concurrency: 32,
      totalRequests: 800,
      validateBody: (buf) => {
        const d = JSON.parse(buf.toString('utf8'));
        if (!d?.user?.username) throw new Error('/api/auth/me 返回缺少 user');
      },
    }),
  );
  results.push(
    await benchHttp({
      id: 'auth_me_gateway_c32',
      name: 'GET /api/auth/me（经网关，c=32）',
      topology: 'gateway',
      cacheState: 'dynamic',
      port: gatewayPort,
      reqPath: '/api/auth/me',
      headers: authHeaders,
      concurrency: 32,
      totalRequests: 800,
    }),
  );

  // 2.7 作品列表（10 作品，封面生图关）
  results.push(
    await benchHttp({
      id: 'works_list_cover_off',
      name: 'GET /api/works（10 作品，封面生图关，c=16）',
      topology: 'direct',
      cacheState: 'dynamic',
      requestedEncoding: 'br, gzip',
      port: backendPort,
      reqPath: '/api/works',
      headers: compressedAuthHeaders,
      concurrency: 16,
      totalRequests: 200,
      validateBody: (buf) => {
        const d = JSON.parse(buf.toString('utf8'));
        if (!Array.isArray(d.works) || d.works.length !== 10) {
          throw new Error(`期望 10 部作品，实际 ${d?.works?.length}`);
        }
      },
    }),
  );

  // 2.8 百万字作品详情（identity 与压缩分别计量）
  results.push(
    await benchHttp({
      id: 'work_detail_1m_identity',
      name: 'GET /api/works/:id（百万字/500 章，identity，c=8）',
      topology: 'direct',
      cacheState: 'dynamic',
      requestedEncoding: 'identity',
      port: backendPort,
      reqPath: `/api/works/${bigWorkId}`,
      headers: { ...authHeaders, 'Accept-Encoding': 'identity' },
      concurrency: 8,
      totalRequests: 60,
      warmup: 3,
      validateBody: (buf) => {
        const d = JSON.parse(buf.toString('utf8'));
        const w = d?.work ?? d;
        if (!w || w.volumes?.length !== 10 || w.chapters?.length !== 500) {
          throw new Error(
            `作品详情校验失败：volumes=${w?.volumes?.length}, chapters=${w?.chapters?.length}`,
          );
        }
      },
    }),
  );
  results.push(
    await benchHttp({
      id: 'work_detail_1m_compressed',
      name: 'GET /api/works/:id（百万字/500 章，br/gzip，c=8）',
      topology: 'direct',
      cacheState: 'dynamic',
      requestedEncoding: 'br, gzip',
      port: backendPort,
      reqPath: `/api/works/${bigWorkId}`,
      headers: compressedAuthHeaders,
      concurrency: 8,
      totalRequests: 60,
      warmup: 3,
    }),
  );

  // 2.9 批量拉 3 章（500 章作品）
  results.push(
    await benchHttp({
      id: 'chapters_batch_3ch',
      name: 'GET /api/works/:id/chapters-batch（取 3 章/500 章，c=8）',
      topology: 'direct',
      cacheState: 'dynamic',
      requestedEncoding: 'br, gzip',
      port: backendPort,
      reqPath: `/api/works/${bigWorkId}/chapters-batch?ids=${batchIds}`,
      headers: compressedAuthHeaders,
      concurrency: 8,
      totalRequests: 80,
      warmup: 3,
      validateBody: (buf) => {
        const d = JSON.parse(buf.toString('utf8'));
        if (!Array.isArray(d.chapters) || d.chapters.length !== 3) {
          throw new Error(`chapters-batch 期望 3 章，实际 ${d?.chapters?.length}`);
        }
      },
    }),
  );

  // 2.10 单章读取与单章 PATCH 自动保存
  results.push(
    await benchHttp({
      id: 'chapter_get_single',
      name: 'GET /api/works/:id/chapters/:chId（单章 2 千字，c=16）',
      topology: 'direct',
      cacheState: 'dynamic',
      requestedEncoding: 'br, gzip',
      port: backendPort,
      reqPath: `/api/works/${bigWorkId}/chapters/${hotChapterId}`,
      headers: compressedAuthHeaders,
      concurrency: 16,
      totalRequests: 240,
    }),
  );

  let currentVer = 1;
  let lastPatchWorkTotalWords = totalBookWords;
  results.push(
    await benchHttp({
      id: 'chapter_patch_autosave',
      name: 'PATCH /api/works/:id/chapters/:chId（自动保存，c=1）',
      topology: 'direct',
      cacheState: 'write',
      port: backendPort,
      method: 'PATCH',
      reqPath: `/api/works/${bigWorkId}/chapters/${hotChapterId}`,
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      bodyFactory: (i) =>
        JSON.stringify({
          contentText: `${hotChapterText}\n\n新增自动保存校验段第${i}次。`,
          expectedVersion: currentVer++,
        }),
      concurrency: 1,
      totalRequests: 30,
      warmup: 2,
      validateBody: (buf) => {
        const d = JSON.parse(buf.toString('utf8'));
        if (typeof d?.workTotalWords === 'number') {
          lastPatchWorkTotalWords = d.workTotalWords;
        }
        if (!d?.chapter?.id) throw new Error('PATCH chapter 响应缺少 chapter');
      },
    }),
  );

  // 校验自动保存后数据库字数一致性（防止增量统计漂移）
  const wordCountCheck = (() => {
    const dbWorkWords = sqlite
      .prepare(`SELECT total_words AS w FROM works WHERE id = ?`)
      .get(bigWorkId).w;
    const sumVolWords = sqlite
      .prepare(`SELECT coalesce(SUM(word_count), 0) AS w FROM volumes WHERE work_id = ?`)
      .get(bigWorkId).w;
    const sumChWords = sqlite
      .prepare(`SELECT coalesce(SUM(word_count), 0) AS w FROM chapters WHERE work_id = ?`)
      .get(bigWorkId).w;
    return {
      dbWorkWords,
      sumVolWords,
      sumChWords,
      consistent: dbWorkWords === sumVolWords && sumVolWords === sumChWords,
      lastPatchWorkTotalWords,
    };
  })();

  // 2.11 轻量封面状态接口（包 1 冻结路由：/api/works/:workId/cover/status；若 Before 尚无此接口则优雅跳过）
  const coverStatusPath = `/api/works/${bigWorkId}/cover/status`;
  const coverProbe = await httpReq({
    port: backendPort,
    reqPath: coverStatusPath,
    headers: authHeaders,
  });
  if (coverProbe.status === 200) {
    results.push(
      await benchHttp({
        id: 'work_cover_status',
        name: 'GET /api/works/:id/cover/status（轻量封面状态，c=16）',
        topology: 'direct',
        cacheState: 'dynamic',
        port: backendPort,
        reqPath: coverStatusPath,
        headers: authHeaders,
        concurrency: 16,
        totalRequests: 400,
        validateBody: (buf) => {
          const d = JSON.parse(buf.toString('utf8'));
          if (typeof d.coverGenerating !== 'boolean') {
            throw new Error('cover/status 缺少 boolean 字段 coverGenerating');
          }
        },
      }),
    );
  } else {
    results.push({
      id: 'work_cover_status',
      name: 'GET /api/works/:id/cover/status（轻量封面状态，c=16）',
      topology: 'direct',
      cacheState: 'dynamic',
      requestedEncoding: 'identity',
      encoding: 'none',
      concurrency: 16,
      requestsPerRound: 400,
      rounds: 0,
      errors: 0,
      qps: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      avgWireBytes: 0,
      mbPerSec: 0,
      skipped: true,
      skipReason: `接口返回 ${coverProbe.status}（改造前基线未实现该轻量接口）`,
    });
  }

  // 2.12 记忆全景接口（500 章）
  results.push(
    await benchHttp({
      id: 'memory_overview_500ch',
      name: 'GET /api/memory/:workId（500 章，c=8）',
      topology: 'direct',
      cacheState: 'dynamic',
      requestedEncoding: 'br, gzip',
      port: backendPort,
      reqPath: `/api/memory/${bigWorkId}`,
      headers: compressedAuthHeaders,
      concurrency: 8,
      totalRequests: 80,
      warmup: 3,
    }),
  );

  // 2.13 风向标接口（summary / board today / board 14）
  results.push(
    await benchHttp({
      id: 'trends_summary',
      name: 'GET /api/trends/summary（5 平台×2 日，c=16）',
      topology: 'direct',
      cacheState: 'hot-200',
      requestedEncoding: 'br, gzip',
      port: backendPort,
      reqPath: '/api/trends/summary',
      headers: compressedAuthHeaders,
      concurrency: 16,
      totalRequests: 200,
    }),
  );
  results.push(
    await benchHttp({
      id: 'trends_board_today',
      name: 'GET /api/trends/board?period=today（c=16）',
      topology: 'direct',
      cacheState: 'hot-200',
      requestedEncoding: 'br, gzip',
      port: backendPort,
      reqPath: '/api/trends/board?platform=fanqie&period=today',
      headers: compressedAuthHeaders,
      concurrency: 16,
      totalRequests: 200,
    }),
  );
  results.push(
    await benchHttp({
      id: 'trends_board_14d',
      name: 'GET /api/trends/board?period=14（14 日快照，c=16）',
      topology: 'direct',
      cacheState: 'hot-200',
      requestedEncoding: 'br, gzip',
      port: backendPort,
      reqPath: '/api/trends/board?platform=fanqie&period=14',
      headers: compressedAuthHeaders,
      concurrency: 16,
      totalRequests: 120,
      warmup: 5,
    }),
  );

  // 2.14 开启封面生图配置后复测 GET /api/works（检测 scryptSync 密钥派生缓存收益）
  const encKey = encryptSecret('sk-test-fake-key-1234567890', config.appSecret);
  sqlite
    .prepare(`INSERT OR REPLACE INTO system_settings(key, value, updated_at) VALUES (?, ?, ?)`)
    .run(
      IMAGE_GEN_SETTINGS_KEYS.configJson,
      JSON.stringify({
        enabled: true,
        autoGenerateOnOutline: false,
        primary: {
          providerId: null,
          protocol: 'openai_images',
          baseUrl: 'https://api.example.com/v1',
          modelId: 'img-1',
          size: '1024x1536',
        },
        fallbackEnabled: true,
        fallback: {
          providerId: null,
          protocol: 'dashscope_multimodal',
          baseUrl: 'https://api.example.com/v1',
          modelId: 'img-2',
          size: '1140x1472',
        },
      }),
      nowIso,
    );
  sqlite
    .prepare(`INSERT OR REPLACE INTO system_settings(key, value, updated_at) VALUES (?, ?, ?)`)
    .run(IMAGE_GEN_SETTINGS_KEYS.primaryApiKey, encKey, nowIso);
  sqlite
    .prepare(`INSERT OR REPLACE INTO system_settings(key, value, updated_at) VALUES (?, ?, ?)`)
    .run(IMAGE_GEN_SETTINGS_KEYS.fallbackApiKey, encKey, nowIso);

  results.push(
    await benchHttp({
      id: 'works_list_cover_on',
      name: 'GET /api/works（10 作品，封面生图开，c=8）',
      topology: 'direct',
      cacheState: 'dynamic',
      requestedEncoding: 'br, gzip',
      port: backendPort,
      reqPath: '/api/works',
      headers: compressedAuthHeaders,
      concurrency: 8,
      totalRequests: 60,
      warmup: 2,
    }),
  );

  // 2.15 读写混合压测（1 写者自动保存 + 12 并发混合读者，测量锁竞争与写尾延迟）
  const mixedBench = await (async () => {
    const readPaths = [
      `/api/works/${bigWorkId}`,
      `/api/works/${bigWorkId}/chapters/${hotChapterId}`,
      `/api/memory/${bigWorkId}`,
      '/api/trends/summary',
    ];
    const readLat = [];
    const writeLat = [];
    let readErrors = 0;
    let writeErrors = 0;
    let busyOr500Errors = 0;
    let stopReaders = false;

    const startWall = performance.now();
    const readers = Array.from({ length: 12 }, async (_, workerIdx) => {
      let step = workerIdx;
      while (!stopReaders) {
        const reqPath = readPaths[step++ % readPaths.length];
        try {
          const res = await httpReq({
            port: gatewayPort,
            reqPath,
            headers: compressedAuthHeaders,
          });
          if (res.status === 200) {
            readLat.push(res.ms);
          } else {
            readErrors++;
            if (res.status >= 500) busyOr500Errors++;
          }
        } catch {
          readErrors++;
        }
      }
    });

    const writer = (async () => {
      for (let i = 0; i < 25; i++) {
        try {
          const res = await httpReq({
            port: gatewayPort,
            method: 'PATCH',
            reqPath: `/api/works/${bigWorkId}/chapters/${hotChapterId}`,
            headers: { ...authHeaders, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contentText: `${hotChapterText}\n\n混合读写校验段第${i}次。`,
              expectedVersion: currentVer++,
            }),
          });
          if (res.status === 200) {
            writeLat.push(res.ms);
          } else {
            writeErrors++;
            if (res.status >= 500) busyOr500Errors++;
          }
        } catch {
          writeErrors++;
        }
      }
      stopReaders = true;
    })();

    await Promise.all([writer, ...readers]);
    const wallSec = Math.max(0.001, (performance.now() - startWall) / 1000);
    readLat.sort((a, b) => a - b);
    writeLat.sort((a, b) => a - b);

    return {
      durationSec: roundNum(wallSec, 2),
      readRequests: readLat.length,
      readErrors,
      readQps: roundNum(readLat.length / wallSec, 1),
      readP50Ms: roundNum(percentile(readLat, 50), 2),
      readP95Ms: roundNum(percentile(readLat, 95), 2),
      readP99Ms: roundNum(percentile(readLat, 99), 2),
      writeRequests: writeLat.length,
      writeErrors,
      writeQps: roundNum(writeLat.length / wallSec, 1),
      writeP50Ms: roundNum(percentile(writeLat, 50), 2),
      writeP95Ms: roundNum(percentile(writeLat, 95), 2),
      writeP99Ms: roundNum(percentile(writeLat, 99), 2),
      writeMaxMs: roundNum(writeLat.length ? writeLat[writeLat.length - 1] : 0, 2),
      writeOver50msCount: writeLat.filter((ms) => ms > 50).length,
      busyOr500Errors,
      lockWaitMetricNote:
        '锁等待口径：并发读写期间写请求尾延迟分布（P95/P99/Max/>50ms 次数）与 SQLITE_BUSY/5xx 错误计数（无侵入式 SQLite busy_handler 钩子）',
    };
  })();

  // 3. CPU / 模块微基准
  const micro = {};

  // 3.1 decryptSecret（冷首次 + 热 100 次均耗时）
  {
    const freshSecret = `bench-fresh-secret-${Date.now()}`;
    const freshCipher = encryptSecret('sk-fresh-key-9876543210', freshSecret);
    const tCold = performance.now();
    const pt = decryptSecret(freshCipher, freshSecret);
    micro.decryptSecretColdMs = roundNum(performance.now() - tCold, 3);
    if (pt !== 'sk-fresh-key-9876543210') throw new Error('decryptSecret 校验失败');

    const hotLoops = 100;
    const tHot = performance.now();
    for (let i = 0; i < hotLoops; i++) {
      decryptSecret(freshCipher, freshSecret);
    }
    micro.decryptSecretHotMsPerCall = roundNum((performance.now() - tHot) / hotLoops, 4);
  }

  // 3.2 verifyPassword（同步 & 异步并发）
  {
    const t0 = performance.now();
    for (let i = 0; i < 6; i++) {
      const ok = verifyPassword('BenchPassword!2026', adminRow.password_hash);
      if (!ok) throw new Error('verifyPassword 校验失败');
    }
    micro.verifyPasswordSyncMsPerCall = roundNum((performance.now() - t0) / 6, 2);

    if (typeof cryptoMod.verifyPasswordAsync === 'function') {
      const elAsync = monitorEventLoopDelay({ resolution: 10 });
      elAsync.enable();
      const tAsync = performance.now();
      const checks = await Promise.all(
        Array.from({ length: 8 }, () =>
          cryptoMod.verifyPasswordAsync('BenchPassword!2026', adminRow.password_hash),
        ),
      );
      const elapsedAsync = performance.now() - tAsync;
      elAsync.disable();
      if (!checks.every(Boolean)) throw new Error('verifyPasswordAsync 校验失败');
      micro.verifyPasswordAsync8ParallelTotalMs = roundNum(elapsedAsync, 2);
      micro.verifyPasswordAsyncEventLoopMaxMs = roundNum(elAsync.max / 1e6, 2);
    }
  }

  // 3.3 syncChapterFts（509 章库）
  {
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) {
      syncChapterFts(sqlite, hotChapterId, bigWorkId, '第498章 风雪归人', hotChapterText);
    }
    micro.syncChapterFtsMsPerCall = roundNum((performance.now() - t0) / 20, 2);
  }

  // 3.4 assembleNovelContext（触发中文 FTS 回退查询）
  {
    const t0 = performance.now();
    let recalledOk = false;
    for (let i = 0; i < 10; i++) {
      const ctx = assembleNovelContext({
        db: appInstance.dbCtx.db,
        sqlite,
        workId: bigWorkId,
        ownerId: adminId,
        mode: 'novel_assistant',
        userPrompt: '请问前文第一次提到青铜匣和北境兵符是在哪章？',
        currentChapterId: hotChapterId,
        mentions: [],
        attachmentIds: [],
        history: [],
        contextTurns: 10,
        maxInputTokens: 24000,
      });
      if (ctx.system.includes('兵符') || ctx.messages.some((m) => m.content.includes('兵符'))) {
        recalledOk = true;
      }
    }
    micro.assembleNovelContextFtsFallbackMs = roundNum((performance.now() - t0) / 10, 2);
    micro.assembleNovelContextRecalled = recalledOk;
  }

  // 3.5 万字字数与 Token 估算
  {
    const tenKText = Array.from({ length: 5 }, () => hotChapterText).join('\n\n');
    const t0 = performance.now();
    let wc = 0;
    for (let i = 0; i < 50; i++) wc = countNovelWords(tenKText);
    micro.countNovelWords10kMs = roundNum((performance.now() - t0) / 50, 3);
    micro.countNovelWords10kValue = wc;

    const t1 = performance.now();
    let tk = 0;
    for (let i = 0; i < 50; i++) tk = estimateTokens(tenKText);
    micro.estimateTokens10kMs = roundNum((performance.now() - t1) / 50, 3);
    micro.estimateTokens10kValue = tk;
  }

  // 3.6 批量入队 500 章（通过真实 POST /api/memory/:workId/extract-all 端到端测量单事务 vs 500 事务收益）
  {
    sqlite.prepare(`DELETE FROM chapter_memories WHERE work_id = ?`).run(bigWorkId);
    sqlite.prepare(`DELETE FROM memory_jobs WHERE work_id = ?`).run(bigWorkId);
    const t0 = performance.now();
    const enqueueRes = await httpReq({
      port: backendPort,
      method: 'POST',
      reqPath: `/api/memory/${bigWorkId}/extract-all`,
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      collectFullBody: true,
    });
    const enqueueMs = performance.now() - t0;
    if (enqueueRes.status !== 200) {
      throw new Error(`批量入队 500 章失败：status=${enqueueRes.status} body=${enqueueRes.bodyHead}`);
    }
    const bodyJson = JSON.parse(
      decodeBodyIfCompressed(enqueueRes.rawBuf, enqueueRes.headers['content-encoding']).toString(
        'utf8',
      ),
    );
    micro.batchEnqueue500ChaptersMs = roundNum(enqueueMs, 2);
    micro.batchEnqueueCount = Number(bodyJson.enqueuedCount || 0);
  }

  // 3.7 20 万字（100 章）TXT & DOCX 导出（同步观测导出期间主线程 Event Loop 阻塞峰值）
  {
    const exportInput = {
      title: '压测导出测试',
      authorName: '测试作者',
      synopsis: '简介',
      volumes: [
        {
          title: '第一卷',
          chapters: Array.from({ length: 100 }, (_, i) => ({
            title: `第${i + 1}章`,
            contentText: hotChapterText,
          })),
        },
      ],
    };
    const tTxt = performance.now();
    const txt = buildWorkTxt(exportInput);
    micro.exportTxt200kWordsMs = roundNum(performance.now() - tTxt, 2);
    micro.exportTxt200kBytes = Buffer.byteLength(txt, 'utf8');

    // 测量 DOCX 导出期间主线程最大事件循环阻塞时长（通过 5ms 定时器漂移实时探测）
    let maxDocxLagMs = 0;
    let lastTick = performance.now();
    const lagTimer = setInterval(() => {
      const now = performance.now();
      const lag = Math.max(0, now - lastTick - 5);
      if (lag > maxDocxLagMs) maxDocxLagMs = lag;
      lastTick = now;
    }, 5);
    const tDocx = performance.now();
    const docxBuf = await buildWorkDocxBuffer(exportInput);
    const docxMs = performance.now() - tDocx;
    const finalLag = Math.max(0, performance.now() - lastTick - 5);
    if (finalLag > maxDocxLagMs) maxDocxLagMs = finalLag;
    clearInterval(lagTimer);
    micro.exportDocx200kWordsMs = roundNum(docxMs, 2);
    micro.exportDocx200kBytes = docxBuf.length;
    micro.exportDocxEventLoopMaxMs = roundNum(maxDocxLagMs, 2);
  }

  // 收集结束态观测指标
  elMonitor.disable();
  clearInterval(memSampler);
  const cpuDiff = process.cpuUsage(cpuStart);
  const wallTotalSec = (performance.now() - wallTotalStart) / 1000;
  const dbSizeAfterBytes = fs.statSync(config.dbPath).size;
  const walSizeAfterBytes = fs.existsSync(`${config.dbPath}-wal`)
    ? fs.statSync(`${config.dbPath}-wal`).size
    : 0;

  const report = {
    meta: {
      timestamp: new Date().toISOString(),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      rounds: CLI.rounds,
      seedMs: Math.round(seedMs),
      totalBookWords,
      targetStaticBundle: targetBundle,
      targetStaticDiskBytes: targetBundleDiskBytes,
      indexBundle,
      totalWebAssetsBytes: totalWebDistBytes,
    },
    resources: {
      totalWallSec: roundNum(wallTotalSec, 2),
      cpuUserMs: roundNum(cpuDiff.user / 1000, 1),
      cpuSystemMs: roundNum(cpuDiff.system / 1000, 1),
      peakRssMB: roundNum(peakRssBytes / (1024 * 1024), 2),
      peakHeapMB: roundNum(peakHeapBytes / (1024 * 1024), 2),
      eventLoopDelayMs: {
        p50: roundNum(elMonitor.percentile(50) / 1e6, 2),
        p95: roundNum(elMonitor.percentile(95) / 1e6, 2),
        p99: roundNum(elMonitor.percentile(99) / 1e6, 2),
        max: roundNum(elMonitor.max / 1e6, 2),
      },
      dbSizeBeforeMB: roundNum(dbSizeBeforeBytes / (1024 * 1024), 2),
      walSizeBeforeMB: roundNum(walSizeBeforeBytes / (1024 * 1024), 2),
      dbSizeAfterMB: roundNum(dbSizeAfterBytes / (1024 * 1024), 2),
      walSizeAfterMB: roundNum(walSizeAfterBytes / (1024 * 1024), 2),
    },
    pragmas,
    queryPlans,
    correctness: {
      wordCountCheck,
      totalHttpErrors: results.reduce((s, r) => s + r.errors, 0),
      mixedErrors: mixedBench.readErrors + mixedBench.writeErrors,
      mixedBusyOr500Errors: mixedBench.busyOr500Errors,
      batchEnqueueCount: micro.batchEnqueueCount,
    },
    httpBenchmarks: results,
    mixedReadWrite: mixedBench,
    microBenchmarks: micro,
  };

  // 若传入 --baseline，已前置校验存在性与结构合法性；此处执行严格逐项口径一致性校验与倍率计算
  let baselineMap = null;
  let baselineMicro = null;
  const baselineComparability = new Map();
  const baselineMismatches = [];

  if (BASELINE_BUNDLE) {
    const baseData = BASELINE_BUNDLE.data;
    baselineMap = new Map(baseData.httpBenchmarks.map((item) => [item.id, item]));
    baselineMicro = baseData.microBenchmarks || null;

    for (const cur of results) {
      const base = baselineMap.get(cur.id);
      if (!base) {
        const msg = `${cur.id}：基线报告中缺失该场景`;
        baselineComparability.set(cur.id, { comparable: false, reason: '基线缺项' });
        baselineMismatches.push(msg);
        continue;
      }
      if (cur.skipped || base.skipped) {
        if (ALLOWED_OPTIONAL_SKIP_IDS.has(cur.id)) {
          baselineComparability.set(cur.id, {
            comparable: true,
            skippedComparison: true,
            reason: cur.skipped ? '当前跳过（可选新增场景）' : '基线未实现（新增能力）',
          });
        } else {
          const reason = cur.skipped ? '不可比(核心场景当前被跳过)' : '不可比(核心场景基线被跳过)';
          baselineComparability.set(cur.id, { comparable: false, reason });
          baselineMismatches.push(`${cur.id}：${reason}`);
        }
        continue;
      }

      const diffs = [];
      if (base.topology !== cur.topology) {
        diffs.push(`topology(${base.topology} vs ${cur.topology})`);
      }
      if (base.cacheState !== cur.cacheState) {
        diffs.push(`cacheState(${base.cacheState} vs ${cur.cacheState})`);
      }
      if (base.concurrency !== cur.concurrency) {
        diffs.push(`concurrency(${base.concurrency} vs ${cur.concurrency})`);
      }
      if (
        typeof base.requestsPerRound === 'number' &&
        base.requestsPerRound !== cur.requestsPerRound
      ) {
        diffs.push(`requestsPerRound(${base.requestsPerRound} vs ${cur.requestsPerRound})`);
      }
      // 编码口径校验：
      // - 显式要求 identity 的场景：双方实际响应编码必须均为 identity；
      // - 允许协商压缩的场景（requestedEncoding === 'br, gzip'）：要求双方请求编码口径一致（若基线有记录），允许服务端响应从 identity 升级为 br/gzip。
      if (base.requestedEncoding && base.requestedEncoding !== cur.requestedEncoding) {
        diffs.push(`requestedEncoding(${base.requestedEncoding} vs ${cur.requestedEncoding})`);
      }
      if (cur.requestedEncoding === 'identity' && base.encoding !== cur.encoding) {
        diffs.push(`encoding(${base.encoding} vs ${cur.encoding})`);
      }

      if (diffs.length > 0) {
        const reason = `不可比(${diffs.join(', ')})`;
        baselineComparability.set(cur.id, { comparable: false, reason });
        baselineMismatches.push(`${cur.id}：口径不一致 -> ${diffs.join(', ')}`);
      } else {
        const ratio = base.qps > 0 ? cur.qps / base.qps : null;
        const encNote =
          base.encoding !== cur.encoding ? ` (${base.encoding}→${cur.encoding})` : '';
        baselineComparability.set(cur.id, {
          comparable: true,
          ratio,
          label: ratio !== null ? `${ratio.toFixed(2)}x${encNote}` : '-',
        });
      }
    }
  }

  if (BASELINE_BUNDLE) {
    report.baselineComparison = {
      baselinePath: BASELINE_BUNDLE.path,
      comparableCount: Array.from(baselineComparability.values()).filter(
        (v) => v.comparable && !v.skippedComparison,
      ).length,
      mismatchCount: baselineMismatches.length,
      mismatches: baselineMismatches,
    };
  }

  const renderMarkdown = () => {
    const lines = [];
    lines.push('# 「落笔成章」全栈同口径性能与稳定性压测报告');
    lines.push('');
    lines.push(
      `- **运行时间**：${report.meta.timestamp} | **Node**：${report.meta.nodeVersion} | **平台**：${report.meta.platform}/${report.meta.arch}（${report.meta.cpus} 核）| **每项轮数**：${report.meta.rounds}（中位数）`,
    );
    lines.push(
      `- **数据口径**：10 部作品（含 1 部 ${report.meta.totalBookWords.toLocaleString('zh-CN')} 字 / 10 卷 / 500 章长篇）+ 5 平台 14 日风向标快照；静态测试包 \`${report.meta.targetStaticBundle}\`（磁盘 ${fmtBytes(report.meta.targetStaticDiskBytes)}，全部 assets ${fmtBytes(report.meta.totalWebAssetsBytes)}）`,
    );
    lines.push(
      `- **资源与事件循环**：总耗时 ${report.resources.totalWallSec}s | Peak RSS ${report.resources.peakRssMB} MiB | Event Loop 延迟 P50=${report.resources.eventLoopDelayMs.p50}ms / P95=${report.resources.eventLoopDelayMs.p95}ms / P99=${report.resources.eventLoopDelayMs.p99}ms / Max=${report.resources.eventLoopDelayMs.max}ms`,
    );
    lines.push(
      `- **SQLite 与 WAL**：DB ${report.resources.dbSizeBeforeMB}→${report.resources.dbSizeAfterMB} MiB | WAL ${report.resources.walSizeBeforeMB}→${report.resources.walSizeAfterMB} MiB | PRAGMA \`cache_size=${pragmas.cache_size}\`, \`mmap_size=${pragmas.mmap_size}\`, \`temp_store=${pragmas.temp_store}\`, \`wal_autocheckpoint=${pragmas.wal_autocheckpoint}\`, \`journal_size_limit=${pragmas.journal_size_limit}\`, \`busy_timeout=${pragmas.busy_timeout}\``,
    );
    lines.push(
      `- **正确性与零错误门禁**：HTTP 错误数=${report.correctness.totalHttpErrors} | 混合读写错误数=${report.correctness.mixedErrors}（5xx/锁超时=${report.correctness.mixedBusyOr500Errors}）| 作品/卷/章字数对账=${wordCountCheck.consistent ? '通过' : '不一致'}（${wordCountCheck.dbWorkWords}）| 批量入队=${micro.batchEnqueueCount} 章`,
    );
    if (BASELINE_BUNDLE) {
      lines.push(
        `- **基线比对**：\`${BASELINE_BUNDLE.path}\` | 同口径可比项=${report.baselineComparison.comparableCount} | 口径不匹配=${report.baselineComparison.mismatchCount}`,
      );
    }
    lines.push('');
    lines.push('## 一、HTTP 基准测试（严格区分未预载冷 200 / 热 200 / 热 304、直连 / 网关与真实传输字节）');
    lines.push('');
    if (baselineMap) {
      lines.push(
        '| 压测项 | 拓扑 | 口径 | 编码 | 并发 | QPS | 对比基线 | P50 (ms) | P95 (ms) | P99 (ms) | 真实传输字节 | 错误 |',
      );
      lines.push('|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|');
    } else {
      lines.push(
        '| 压测项 | 拓扑 | 口径 | 编码 | 并发 | QPS | P50 (ms) | P95 (ms) | P99 (ms) | 真实传输字节 | 错误 |',
      );
      lines.push('|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|');
    }

    for (const r of results) {
      if (r.skipped) {
        const skipCols = baselineMap
          ? `| ${r.name} | ${r.topology} | ${r.cacheState} | - | ${r.concurrency} | 跳过 | - | - | - | - | ${r.skipReason} | 0 |`
          : `| ${r.name} | ${r.topology} | ${r.cacheState} | - | ${r.concurrency} | 跳过 | - | - | - | ${r.skipReason} | 0 |`;
        lines.push(skipCols);
        continue;
      }
      if (baselineMap) {
        const cmp = baselineComparability.get(r.id);
        const cmpText = !cmp
          ? '不可比(缺项)'
          : !cmp.comparable
            ? cmp.reason
            : cmp.skippedComparison
              ? cmp.reason
              : cmp.label;
        lines.push(
          `| ${r.name} | ${r.topology} | ${r.cacheState} | ${r.encoding} | ${r.concurrency} | ${r.qps} | ${cmpText} | ${r.p50Ms} | ${r.p95Ms} | ${r.p99Ms} | ${fmtBytes(r.avgWireBytes)} | ${r.errors} |`,
        );
      } else {
        lines.push(
          `| ${r.name} | ${r.topology} | ${r.cacheState} | ${r.encoding} | ${r.concurrency} | ${r.qps} | ${r.p50Ms} | ${r.p95Ms} | ${r.p99Ms} | ${fmtBytes(r.avgWireBytes)} | ${r.errors} |`,
        );
      }
    }

    lines.push('');
    lines.push('## 二、读写混合压测（经网关：1 写者自动保存 + 12 并发混合读者）');
    lines.push('');
    lines.push(
      `- 持续 ${mixedBench.durationSec}s：读完成 ${mixedBench.readRequests} 次（QPS=${mixedBench.readQps}，P50=${mixedBench.readP50Ms}ms，P95=${mixedBench.readP95Ms}ms，P99=${mixedBench.readP99Ms}ms，错误=${mixedBench.readErrors}）；写完成 ${mixedBench.writeRequests} 次（QPS=${mixedBench.writeQps}，P50=${mixedBench.writeP50Ms}ms，P95=${mixedBench.writeP95Ms}ms，P99=${mixedBench.writeP99Ms}ms，Max=${mixedBench.writeMaxMs}ms，>50ms=${mixedBench.writeOver50msCount} 次，错误=${mixedBench.writeErrors}，5xx/锁超时=${mixedBench.busyOr500Errors}）。`,
    );
    lines.push(`- ${mixedBench.lockWaitMetricNote}`);

    lines.push('');
    lines.push('## 三、核心模块微基准');
    lines.push('');
    lines.push('| 微基准项 | 实测指标 | 基线对比 |');
    lines.push('|---|---|---|');
    const microRows = [
      ['`decryptSecret`（冷首次 / 热均值）', `${micro.decryptSecretColdMs} ms / ${micro.decryptSecretHotMsPerCall} ms`, baselineMicro?.decryptSecretHotMsPerCall ? `${(baselineMicro.decryptSecretHotMsPerCall / Math.max(0.0001, micro.decryptSecretHotMsPerCall)).toFixed(1)}x` : '-'],
      ['`verifyPassword`（同步均值）', `${micro.verifyPasswordSyncMsPerCall} ms/次`, '-'],
      ...(micro.verifyPasswordAsync8ParallelTotalMs !== undefined
        ? [['`verifyPasswordAsync`（8 并发总耗时 / EL Max）', `${micro.verifyPasswordAsync8ParallelTotalMs} ms / ${micro.verifyPasswordAsyncEventLoopMaxMs} ms`, '-']]
        : []),
      ['`syncChapterFts`（509 章库）', `${micro.syncChapterFtsMsPerCall} ms/次`, baselineMicro?.syncChapterFtsMsPerCall ? `${(baselineMicro.syncChapterFtsMsPerCall / Math.max(0.01, micro.syncChapterFtsMsPerCall)).toFixed(2)}x` : '-'],
      ['`assembleNovelContext`（中文 FTS 回退）', `${micro.assembleNovelContextFtsFallbackMs} ms/次（命中=${micro.assembleNovelContextRecalled}）`, baselineMicro?.assembleNovelContextFtsFallbackMs ? `${(baselineMicro.assembleNovelContextFtsFallbackMs / Math.max(0.01, micro.assembleNovelContextFtsFallbackMs)).toFixed(2)}x` : '-'],
      ['`countNovelWords` / `estimateTokens`（1 万字）', `${micro.countNovelWords10kMs} ms / ${micro.estimateTokens10kMs} ms`, '-'],
      ['批量入队 500 章（`POST /api/memory/:id/extract-all`）', `${micro.batchEnqueue500ChaptersMs} ms（${micro.batchEnqueueCount} 章）`, baselineMicro?.batchEnqueue500ChaptersMs ? `${(baselineMicro.batchEnqueue500ChaptersMs / Math.max(0.01, micro.batchEnqueue500ChaptersMs)).toFixed(2)}x` : '-'],
      ['20 万字导出 TXT / DOCX（EL Max）', `${micro.exportTxt200kWordsMs} ms（${fmtBytes(micro.exportTxt200kBytes)}）/ ${micro.exportDocx200kWordsMs} ms（${fmtBytes(micro.exportDocx200kBytes)}，EL Max=${micro.exportDocxEventLoopMaxMs}ms）`, '-'],
    ];
    for (const [k, v, cmp] of microRows) {
      lines.push(`| ${k} | ${v} | ${cmp} |`);
    }

    lines.push('');
    lines.push('## 四、SQLite 关键查询计划（EXPLAIN QUERY PLAN）');
    lines.push('');
    for (const [k, planLines] of Object.entries(queryPlans)) {
      lines.push(`- \`${k}\`: ${planLines.join(' ; ')}`);
    }

    return lines.join('\n') + '\n';
  };

  const jsonStr = JSON.stringify(report, null, 2) + '\n';
  const mdStr = renderMarkdown();

  if (CLI.outJson) {
    fs.mkdirSync(path.dirname(path.resolve(CLI.outJson)), { recursive: true });
    fs.writeFileSync(CLI.outJson, jsonStr, 'utf8');
  }
  if (CLI.outMd) {
    fs.mkdirSync(path.dirname(path.resolve(CLI.outMd)), { recursive: true });
    fs.writeFileSync(CLI.outMd, mdStr, 'utf8');
  }

  if (CLI.format === 'json') {
    process.stdout.write(jsonStr);
  } else if (CLI.format === 'both') {
    process.stdout.write(mdStr + '\n```json\n' + jsonStr + '```\n');
  } else {
    process.stdout.write(mdStr);
  }

  // --assert 严格验收门禁
  if (CLI.assertMode) {
    const failures = [];
    if (report.correctness.totalHttpErrors > 0) {
      failures.push(`HTTP 压测存在 ${report.correctness.totalHttpErrors} 个错误`);
    }
    if (report.correctness.mixedErrors > 0) {
      failures.push(`读写混合压测存在 ${report.correctness.mixedErrors} 个错误`);
    }
    if (!wordCountCheck.consistent) {
      failures.push(
        `自动保存后字数对账不一致：work=${wordCountCheck.dbWorkWords}, vol=${wordCountCheck.sumVolWords}, ch=${wordCountCheck.sumChWords}`,
      );
    }
    if (micro.batchEnqueueCount !== 500) {
      failures.push(`批量入队 500 章数量异常：实际 ${micro.batchEnqueueCount}`);
    }
    if (!micro.assembleNovelContextRecalled) {
      failures.push('assembleNovelContext 中文 FTS 回退未命中关键词「兵符」');
    }
    if (baselineMap) {
      const validComparableCount = report.baselineComparison?.comparableCount ?? 0;
      if (validComparableCount === 0) {
        failures.push('带 --baseline 断言的有效可比场景数为 0，禁止零可比通过');
      }
      if (baselineMismatches.length > 0) {
        for (const m of baselineMismatches) {
          failures.push(`基线口径不可比：${m}`);
        }
      }
      // 若提供基线，检查所有同口径可比项未发生严重回退（低于基线 80% 报警）
      for (const r of results) {
        if (r.skipped || r.cacheState === 'cold-200-unpreloaded') continue;
        const cmp = baselineComparability.get(r.id);
        const base = baselineMap.get(r.id);
        if (
          cmp?.comparable &&
          !cmp.skippedComparison &&
          base &&
          !base.skipped &&
          base.qps > 0 &&
          r.qps < base.qps * 0.8
        ) {
          failures.push(`${r.name} 吞吐回退超过 20%（基线 ${base.qps} -> 当前 ${r.qps}）`);
        }
      }
    }
    if (failures.length > 0) {
      console.error('[落笔成章压测] --assert 门禁未通过：\n- ' + failures.join('\n- '));
      process.exitCode = 1;
    }
  }
} finally {
  clearInterval(memSampler);
  try {
    elMonitor.disable();
  } catch {}
  keepAliveAgent.destroy();
  if (gatewayHandle) {
    await gatewayHandle.close().catch(() => {});
  }
  if (httpServer) {
    if (typeof httpServer.closeIdleConnections === 'function') {
      httpServer.closeIdleConnections();
    }
    await new Promise((r) => httpServer.close(() => r()));
  }
  if (appInstance) {
    appInstance.close();
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
