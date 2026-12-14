import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { TrendBookItemDTO } from '@luobi/shared';
import { createApp } from '../app.js';
import type { AppConfig } from '../config.js';
import { openDatabase } from '../db/index.js';
import { initializeDatabase } from '../db/init.js';
import {
  parseFanqieBookDetailHtml,
  parseFanqieRankPage,
  parseQidianRankHtml,
  parseQimaoRankRows,
  parseShuqiRankHtml,
  parseZonghengRankRows,
  type FetchedBoardPayload,
} from './trends-fetchers.js';
import { TrendsService, buildMacroCategories, getChinaDateString } from './trends-service.js';
import { parseTrendAiJson } from '../routes/trends.js';

const testConfig: AppConfig = {
  port: 0,
  host: '127.0.0.1',
  dataDir: '',
  dbPath: ':memory:',
  exportsDir: '',
  coversDir: '',
  attachmentsDir: '',
  appSecret: 'test-secret-must-be-at-least-32-chars-long',
  initAdminUsername: 'admin',
  initAdminPassword: 'Test-Admin-Pass-2026!',
  initAdminDisplayName: '测试管理员',
  publicOrigins: [],
  trustProxy: false,
  memoryJobConcurrency: 1,
  isProduction: false,
  webDistDir: '',
  legacyAssetsDir: '',
  drainTimeoutMs: 5000,
};

function makeBook(overrides: Partial<TrendBookItemDTO> & { bookId: string; rank: number; title: string }): TrendBookItemDTO {
  return {
    author: '测试作者',
    platform: 'fanqie',
    boardName: '古风世情·女频新书榜 #1',
    category: '古风言情',
    subCategory: '古风世情',
    tags: ['系统', '重生', '团宠'],
    metricLabel: '在读',
    metricText: '12.5万',
    metricValue: 125_000,
    wordCount: 220_000,
    wordDisplay: '22万字',
    statusText: '连载中',
    intro: '【系统+重生+团宠】少女重生后带着系统逆转家族命运。',
    cover: 'https://example.com/cover.jpg',
    url: `https://fanqienovel.com/page/${overrides.bookId}`,
    isNew: false,
    isHotQualified: true,
    rankChange: null,
    ...overrides,
  };
}

describe('网文风向标：五大平台解析器测试', () => {
  it('正确解析番茄排行 JSON 与明文详情页', () => {
    const rankHtml = `<script>window.__INITIAL_STATE__={"rank":{"book_list":[{"bookId":"7691699160998743064","read_count":"283809","wordNumber":"162006","rankPosDiff":2,"thumbUri":"https://p3.fq.com/c.png","lastChapterTitle":"第88章","creationStatus":"1"}]}};(function(){})()</script>`;
    const entries = parseFanqieRankPage(rankHtml);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      bookId: '7691699160998743064',
      readCount: 283809,
      wordNumber: 162006,
      rankPosDiff: 2,
      lastChapterTitle: '第88章',
    });

    const detailHtml = `
      <h1>穿成暴君他妹</h1>
      <span class="author-name-text">秋拂衣</span>
      <span class="info-label-yellow">连载中</span>
      <span class="info-label-grey">古风世情</span>
      <span class="info-label-grey">团宠</span>
      <span class="detail">16.2</span><span class="text">万字</span>
      <div class="page-abstract-content"><p>【团宠+沙雕】穿书后反手拯救全家。</p></div>
    `;
    const meta = parseFanqieBookDetailHtml(detailHtml, '古风世情');
    expect(meta).toMatchObject({
      title: '穿成暴君他妹',
      author: '秋拂衣',
      category: '古风世情',
      tags: ['古风世情', '团宠'],
      wordCount: 162_000,
      statusText: '连载中',
    });
    expect(meta?.intro).toContain('反手拯救全家');
  });

  it('正确解析起点移动端 SSR 榜单 HTML', () => {
    const html = `
      <a href="//m.qidian.com/book/1040765595/" class="_bookItem_abc">
        <img src="placeholder.png" data-src="//bookcover.yuewen.com/qdbimg/349573/1040765595/180" />
        <div class="_ranking_abc">1</div>
        <h2 class="_title_abc">夜无疆</h2>
        <p class="_bookDesc_abc">那一天太阳落下再也没有升起。</p>
        <p class="_subTitle_abc">辰东 <em>·</em> 玄幻 <em>·</em> 435.99万字</p>
      </a>
    `;
    const books = parseQidianRankHtml(html, '畅销榜');
    expect(books).toHaveLength(1);
    expect(books[0]).toMatchObject({
      bookId: '1040765595',
      rank: 1,
      title: '夜无疆',
      author: '辰东',
      category: '玄幻',
      wordCount: 4_359_900,
      cover: 'https://bookcover.yuewen.com/qdbimg/349573/1040765595/180',
      url: 'https://m.qidian.com/book/1040765595/',
      isHotQualified: true,
    });
  });

  it('正确解析七猫、纵横 JSON 与书旗 SSR HTML', () => {
    const qimao = parseQimaoRankRows(
      [
        {
          book_id: '13278996',
          title: '禁庭春',
          author: '素律',
          category1_name: '古代言情',
          category2_name: '宫闱宅斗',
          words_num: '36.24万字',
          number: '16.3',
          unit: '万',
          is_new: '1',
          is_over: '0',
          intro: '宫闱逆袭故事',
          image_link: 'https://cdn.qimao.com/13278996.jpg',
          book_url: 'https://www.qimao.com/shuku/13278996/',
        },
      ],
      '女生新书日榜',
    );
    expect(qimao[0]).toMatchObject({
      bookId: '13278996',
      title: '禁庭春',
      category: '古代言情',
      subCategory: '宫闱宅斗',
      metricValue: 163_000,
      isNew: true,
      isHotQualified: true,
    });

    const zongheng = parseZonghengRankRows(
      [
        {
          bookId: 1656308,
          bookName: '高武：重生成蚊',
          pseudonym: '小燕山',
          cateFineName: '都市',
          number: 97436,
          orderNo: 1,
          updownNumber: 3,
          bookCover: 'https://static.zongheng.com/a.jpg',
          description: '灵气复苏异兽横行',
          serialStatus: 0,
        },
      ],
      '新书榜',
      '周收藏',
    );
    expect(zongheng[0]).toMatchObject({
      bookId: '1656308',
      title: '高武：重生成蚊',
      author: '小燕山',
      metricLabel: '周收藏',
      metricValue: 97436,
      rankChange: 3,
      url: 'https://www.zongheng.com/book/1656308.html',
    });

    const shuqiHtml = `
      <li class="clearfix">
        <a href="/book/8825548.html"><img src="https://img-tailor.11222.cn/a.jpg" /></a>
        <h3>鹰酱的战机都被打爆了</h3>
        <span class="bkuser-icon"><a href="/author/a">十标</a></span>
        <span class="bkcate-icon">都市生活</span>
        <p class="ranklist-des">军工模型逆袭黑科技。</p>
        <p class="ranklist-tag"><span><a>大国科技</a></span><span><a>天才</a></span></p>
      </li>
    `;
    const shuqi = parseShuqiRankHtml(shuqiHtml, '男频热搜榜');
    expect(shuqi[0]).toMatchObject({
      bookId: '8825548',
      title: '鹰酱的战机都被打爆了',
      author: '十标',
      category: '都市生活',
      tags: ['大国科技', '天才'],
      url: 'https://www.shuqi.com/book/8825548.html',
    });
  });
});

describe('网文风向标：缓存、跨日对比、并发去重与容错降级', () => {
  it('命中缓存零重复抓取、精准计算跨日升降与新上榜、强刷失败自动降级快照', async () => {
    const ctx = openDatabase(':memory:');
    try {
      initializeDatabase(ctx.sqlite, ctx.db, testConfig);

      // 预置昨日快照（模拟昨天 1 号与 2 号书）
      const yesterday = getChinaDateString(new Date(Date.now() - 24 * 60 * 60 * 1000));
      const yesterdayBooks: TrendBookItemDTO[] = [
        makeBook({ bookId: 'b1', rank: 1, title: '旧榜第一' }),
        makeBook({ bookId: 'b2', rank: 4, title: '飙升黑马' }),
      ];
      ctx.sqlite
        .prepare(
          `INSERT INTO trend_snapshots(id, platform, board_slug, category_key, snapshot_date, source_label, books_json, book_count, fetched_at)
           VALUES ('snap-yday', 'fanqie', 'female-new', 'all', ?, '番茄小说官网实时', ?, 2, ?)`,
        )
        .run(yesterday, JSON.stringify(yesterdayBooks), new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());

      // 今日榜单：b2 升到 #1（+3），b3 新上榜 #2，b1 跌到 #3（-2）
      const todayPayload: FetchedBoardPayload = {
        platform: 'fanqie',
        boardSlug: 'female-new',
        categoryKey: 'all',
        sourceLabel: '番茄小说官网实时',
        books: [
          makeBook({ bookId: 'b2', rank: 1, title: '飙升黑马', metricValue: 260_000, metricText: '26万' }),
          makeBook({ bookId: 'b3', rank: 2, title: '全新黑马', metricValue: 180_000, metricText: '18万' }),
          makeBook({ bookId: 'b1', rank: 3, title: '旧榜第一', metricValue: 90_000, metricText: '9万' }),
        ],
      };

      const fetcher = vi.fn(async () => todayPayload);
      const service = new TrendsService(ctx.sqlite, { fetcher, cacheTtlMs: 60_000 });

      // 并发发起 3 次强刷请求，应自动合并为 1 次上游抓取
      const [r1, r2, r3] = await Promise.all([
        service.getBoardView({ platform: 'fanqie', boardSlug: 'female-new', force: true }),
        service.getBoardView({ platform: 'fanqie', boardSlug: 'female-new', force: true }),
        service.getBoardView({ platform: 'fanqie', boardSlug: 'female-new', force: true }),
      ]);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(r1.compareDate).toBe(yesterday);
      expect(r1.books[0]).toMatchObject({ bookId: 'b2', rankChange: 3, isNew: false, streakDays: 2 });
      expect(r1.books[1]).toMatchObject({ bookId: 'b3', isNew: true, streakDays: 1 });
      expect(r1.books[2]).toMatchObject({ bookId: 'b1', rankChange: -2, isNew: false });
      expect(r1.topRisers[0]?.bookId).toBe('b2');
      expect(r1.newEntries[0]?.bookId).toBe('b3');
      expect(r1.topFallers[0]?.bookId).toBe('b1');
      expect(r1.hotTags.some((t) => t.tag === '系统')).toBe(true);
      expect(r2.totalBooks).toBe(3);
      expect(r3.totalBooks).toBe(3);

      // 再次非强刷请求应直接命中热缓存（fetcher 不增加调用）
      const cachedRes = await service.getBoardView({ platform: 'fanqie', boardSlug: 'female-new' });
      expect(cachedRes.fromCache).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(1);

      // 强刷时若上游故障，自动降级返回上次真实快照并标明 staleFallback
      fetcher.mockRejectedValueOnce(new Error('upstream timeout'));
      const degraded = await service.getBoardView({
        platform: 'fanqie',
        boardSlug: 'female-new',
        force: true,
      });
      expect(degraded.staleFallback).toBe(true);
      expect(degraded.books).toHaveLength(3);
      expect(degraded.notice).toContain('快照');
    } finally {
      ctx.close();
    }
  });
});

describe('网文风向标：鉴权接口与 AI 扫榜选题端到端测试', () => {
  it('未登录返回 401，登录后支持总览、榜单查询、手动刷新与 AI 扫榜生成合规建书选题', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-trends-'));
    const mockAiServer = http.createServer(async (req, res) => {
      for await (const _chunk of req) {
        // drain
      }
      const aiPayload = {
        marketSummary: '女频古风世情与系统轻喜持续领跑，强反差人设转化突出。',
        titleAndHookPatterns: ['书名带强烈身份反差与直给爽点', '前两句直接抛危机或金手指'],
        characterAndPleasureModel: ['表面咸鱼内心敏锐的反差女主', '全员听心声制造高频信息差笑点'],
        ideas: [
          {
            title: '侯府小厨娘靠弹幕剧透保命',
            workType: 'long',
            audience: 'female',
            tags: ['古言脑洞', '宫闱宅斗'],
            readerPromise: '每章借剧透反杀算计，爽感密度拉满',
            protagonist: '穿成侯府烧火丫鬟的现代美食博主，贪财护短脑子活',
            differentiation: '避开传统嫡庶互撕，用后厨烟火气切入权谋暗线',
            synopsis: '一觉醒来穿进权谋文当烧火丫鬟，头上飘着实时弹幕提示谁要下毒。她一边靠手艺俘获全府胃口，一边顺手把反派剧本搅得天翻地覆。',
          },
        ],
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'cmpl-1',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: '```json\n' + JSON.stringify(aiPayload) + '\n```' },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => mockAiServer.listen(0, '127.0.0.1', () => resolve()));
    const aiAddr = mockAiServer.address();
    const aiBaseUrl = `http://127.0.0.1:${typeof aiAddr === 'object' && aiAddr ? aiAddr.port : 0}/v1`;

    const mockFetcher = vi.fn(async (platform, boardSlug, categoryKey) => ({
      platform,
      boardSlug,
      categoryKey,
      sourceLabel: `${platform}官网实时`,
      books: [
        makeBook({ bookId: `${platform}-1`, platform, rank: 1, title: `${platform}热榜一号` }),
        makeBook({ bookId: `${platform}-2`, platform, rank: 2, title: `${platform}热榜二号`, metricValue: 82_000, metricText: '8.2万' }),
      ],
    }));

    const instance = createApp(
      {
        dataDir: tmpDir,
        dbPath: path.join(tmpDir, 'trends.sqlite'),
        appSecret: 'test-secret-must-be-at-least-32-chars-long',
        initAdminUsername: 'admin',
        initAdminPassword: 'Test-Admin-Pass-2026!',
      },
      { startMemoryWorker: false, startTrendsWorker: false, trendsOptions: { fetcher: mockFetcher } },
    );

    try {
      // 未登录拦截 401
      const unauth = await instance.app.request('/api/trends/summary');
      expect(unauth.status).toBe(401);

      // 登录
      const loginResp = await instance.app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'Test-Admin-Pass-2026!' }),
      });
      const cookie = (loginResp.headers.get('set-cookie') || '').match(/luobi_session=[^;]+/)![0];

      // 拉取榜单 + 总览
      const boardResp = await instance.app.request('/api/trends/board?platform=fanqie&board=female-new', {
        headers: { Cookie: cookie },
      });
      expect(boardResp.status).toBe(200);
      const boardJson = (await boardResp.json()) as { data: { books: TrendBookItemDTO[]; platformName: string } };
      expect(boardJson.data.platformName).toBe('番茄小说');
      expect(boardJson.data.books).toHaveLength(2);

      const summaryResp = await instance.app.request('/api/trends/summary', {
        headers: { Cookie: cookie },
      });
      expect(summaryResp.status).toBe(200);
      const summaryJson = (await summaryResp.json()) as { platforms: Array<{ platform: string; cachedBookCount: number }> };
      expect(summaryJson.platforms).toHaveLength(5);
      expect(summaryJson.platforms.find((p) => p.platform === 'fanqie')?.cachedBookCount).toBe(2);

      // 未配模型时 AI 扫榜返回清晰 400 提示
      const noModelResp = await instance.app.request('/api/trends/ai-analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ platform: 'fanqie', board: 'female-new', focus: 'comprehensive' }),
      });
      expect(noModelResp.status).toBe(400);

      // 配置模拟写作模型后运行 AI 扫榜选题并验证一键建书可用
      const pResp = await instance.app.request('/api/admin/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: '模拟选题网关',
          protocol: 'openai_compatible',
          baseUrl: aiBaseUrl,
          apiKey: 'sk-mock',
          enabled: true,
        }),
      });
      const { provider } = (await pResp.json()) as { provider: { id: string } };
      await instance.app.request('/api/admin/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          providerId: provider.id,
          modelId: 'mock-trends-ai',
          displayName: '选题专家模型',
          isDefaultChat: true,
          enabled: true,
        }),
      });

      const aiResp = await instance.app.request('/api/trends/ai-analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ platform: 'fanqie', board: 'female-new', focus: 'blue_ocean' }),
      });
      expect(aiResp.status).toBe(200);
      const aiJson = (await aiResp.json()) as {
        analysis: { ideas: Array<{ title: string; workType: string; audience: string; tags: string[]; synopsis: string }> };
      };
      expect(aiJson.analysis.ideas).toHaveLength(1);
      const idea = aiJson.analysis.ideas[0]!;

      // 用 AI 选题直接创建作品验证全链路契约打通
      const createResp = await instance.app.request('/api/works', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          title: idea.title,
          workType: idea.workType,
          pov: 'third_person',
          audience: idea.audience,
          tags: idea.tags,
          synopsis: idea.synopsis,
        }),
      });
      expect(createResp.status).toBe(201);
    } finally {
      instance.close();
      await new Promise<void>((resolve) => mockAiServer.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('parseTrendAiJson 正确剥离围栏并将标签收敛至最多 2 个', () => {
    const parsed = parseTrendAiJson(
      '```json\n{"marketSummary":"总结","titleAndHookPatterns":["规律"],"characterAndPleasureModel":["模型"],"ideas":[{"title":"测试书","workType":"short","audience":"male","tags":["都市脑洞","末世求生","多余标签"],"readerPromise":"爽","protagonist":"主角","differentiation":"差异","synopsis":"简介"}]}\n```',
    );
    expect(parsed.ideas[0]?.tags).toEqual(['都市脑洞', '末世求生']);
  });

  it('多日快照聚合：近 7 日合并历史书目、累加周期热度、计算连榜天数并输出诚实周期说明', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-trends-period-'));
    const dbPath = path.join(tmpDir, 'test.sqlite');
    const { sqlite, db } = openDatabase(dbPath);
    try {
      initializeDatabase(sqlite, db, { ...testConfig, dataDir: tmpDir, dbPath });

      const today = getChinaDateString(new Date());
      const yesterday = getChinaDateString(new Date(Date.now() - 86_400_000));
      const twoDaysAgo = getChinaDateString(new Date(Date.now() - 2 * 86_400_000));

      const makeSnapBook = (id: string, rank: number, metricValue: number, category = '现代言情'): TrendBookItemDTO => ({
        bookId: id,
        rank,
        title: `书_${id}`,
        author: '作者',
        platform: 'fanqie',
        boardName: `现代言情·女频新书榜 #${rank}`,
        category,
        subCategory: '豪门总裁',
        tags: ['甜宠', '系统'],
        metricLabel: '在读',
        metricText: `${Math.round(metricValue / 10_000)}万`,
        metricValue,
        wordCount: 200_000,
        wordDisplay: '20万字',
        statusText: '连载中',
        intro: '简介',
        cover: '',
        url: `https://fanqienovel.com/page/${id}`,
        isNew: false,
        isHotQualified: true,
        rankChange: null,
      });

      const insertSnap = (dateStr: string, books: TrendBookItemDTO[]) => {
        sqlite
          .prepare(
            `INSERT INTO trend_snapshots(
              id, platform, board_slug, category_key, snapshot_date, source_label, books_json, book_count, fetched_at
            ) VALUES (?, 'fanqie', 'female-new', 'all', ?, '番茄小说官网实时', ?, ?, ?)`,
          )
          .run(`snap-${dateStr}`, dateStr, JSON.stringify(books), books.length, new Date().toISOString());
      };

      // 前天：old-1(#1), stay-1(#2)
      insertSnap(twoDaysAgo, [makeSnapBook('old-1', 1, 100_000), makeSnapBook('stay-1', 2, 120_000)]);
      // 昨天：stay-1(#1), mid-1(#2)
      insertSnap(yesterday, [makeSnapBook('stay-1', 1, 150_000), makeSnapBook('mid-1', 2, 90_000)]);
      // 今天：stay-1(#1), new-1(#2)
      insertSnap(today, [makeSnapBook('stay-1', 1, 200_000), makeSnapBook('new-1', 2, 110_000)]);

      const svc = new TrendsService(sqlite, {
        fetcher: vi.fn(async () => {
          throw new Error('命中新鲜快照不应触发远端抓取');
        }),
      });

      const todayView = await svc.getBoardView({ platform: 'fanqie', boardSlug: 'female-new', period: 'today' });
      expect(todayView.totalBooks).toBe(2);
      expect(todayView.periodNote).toBeUndefined();
      expect(todayView.macroCategories[0]?.heatValue).toBe(310_000);

      const weekView = await svc.getBoardView({ platform: 'fanqie', boardSlug: 'female-new', period: '7' });
      // 应合并近 3 天全部 4 本去重书目，且大类热度为 3 天真实累计和
      expect(weekView.totalBooks).toBe(4);
      expect(weekView.historyDays).toBe(3);
      expect(weekView.earliestSnapshotDate).toBe(twoDaysAgo);
      expect(weekView.macroCategories[0]?.heatValue).toBe(770_000);
      expect(weekView.books.find((b) => b.bookId === 'stay-1')?.streakDays).toBe(3);
      expect(weekView.books.find((b) => b.bookId === 'old-1')?.boardName).toContain('近7日曾上榜');
      expect(weekView.periodNote).toContain('已聚合近 3 天真实快照');
    } finally {
      sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('首日归档周期区分：按真实 firstSeenAt 识别 7/14/30 日新晋，七猫近 30 日自动切换官方月榜，无多日数据给出诚实提示', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'luobi-trends-day1-'));
    const dbPath = path.join(tmpDir, 'test.sqlite');
    const { sqlite, db } = openDatabase(dbPath);
    try {
      initializeDatabase(sqlite, db, { ...testConfig, dataDir: tmpDir, dbPath });
      const now = Date.now();
      const daysAgoIso = (d: number) => new Date(now - d * 86_400_000).toISOString();

      const fetcher = vi.fn(async (platform, boardSlug, categoryKey): Promise<FetchedBoardPayload> => {
        if (platform === 'fanqie') {
          const mk = (id: string, rank: number, ageDays: number): TrendBookItemDTO => ({
            bookId: id,
            rank,
            title: `番茄书_${id}`,
            author: '作者',
            platform: 'fanqie',
            boardName: '豪门总裁·女频新书榜',
            category: '现代言情',
            subCategory: '豪门总裁',
            tags: ['甜宠'],
            metricLabel: '在读',
            metricText: '10万',
            metricValue: 100_000,
            wordCount: 200_000,
            wordDisplay: '20万字',
            statusText: '连载中',
            intro: '',
            cover: '',
            url: `https://fanqienovel.com/page/${id}`,
            isNew: false,
            isHotQualified: true,
            rankChange: null,
            firstSeenAt: daysAgoIso(ageDays),
          });
          return {
            platform,
            boardSlug,
            categoryKey,
            sourceLabel: '番茄小说官网实时',
            books: [
              mk('d3', 1, 3),
              mk('d10', 2, 10),
              mk('d25', 3, 25),
              mk('d60', 4, 60),
              mk('d90', 5, 90),
            ],
          };
        }
        if (platform === 'qimao') {
          const isMonth = boardSlug.endsWith('-month');
          return {
            platform,
            boardSlug,
            categoryKey,
            sourceLabel: isMonth ? '七猫中文网官网月榜实时' : '七猫中文网官网实时',
            books: [
              {
                bookId: isMonth ? 'qm-m-1' : 'qm-d-1',
                rank: 1,
                title: isMonth ? '七猫月榜第一' : '七猫日榜第一',
                author: '作者',
                platform: 'qimao',
                boardName: isMonth ? '女生新书月榜 #1' : '女生新书日榜 #1',
                category: '古代言情',
                subCategory: '古代言情',
                tags: ['重生'],
                metricLabel: '热度',
                metricText: '10万',
                metricValue: 100_000,
                wordCount: 300_000,
                wordDisplay: '30万字',
                statusText: '连载中',
                intro: '',
                cover: '',
                url: 'https://www.qimao.com/shuku/1/',
                isNew: false,
                isHotQualified: true,
                rankChange: null,
              },
            ],
          };
        }
        return {
          platform,
          boardSlug,
          categoryKey,
          sourceLabel: '起点中文网官网实时',
          books: [
            {
              bookId: 'qd-1',
              rank: 1,
              title: '起点第一',
              author: '作者',
              platform: 'qidian',
              boardName: '畅销榜 #1',
              category: '玄幻',
              subCategory: '玄幻',
              tags: ['玄幻'],
              metricLabel: '排名',
              metricText: 'TOP 1',
              metricValue: 100,
              wordCount: 500_000,
              wordDisplay: '50万字',
              statusText: '连载中',
              intro: '',
              cover: '',
              url: 'https://m.qidian.com/book/1/',
              isNew: false,
              isHotQualified: true,
              rankChange: null,
            },
          ],
        };
      });

      const svc = new TrendsService(sqlite, { fetcher });

      // 番茄首日按真实 firstSeenAt 区分 7/14/30 日新晋数量
      const f7 = await svc.getBoardView({ platform: 'fanqie', boardSlug: 'female-new', period: '7' });
      const f14 = await svc.getBoardView({ platform: 'fanqie', boardSlug: 'female-new', period: '14' });
      const f30 = await svc.getBoardView({ platform: 'fanqie', boardSlug: 'female-new', period: '30' });
      expect(f7.newBookCount).toBe(1);
      expect(f14.newBookCount).toBe(2);
      expect(f30.newBookCount).toBe(3);
      expect(f7.periodNote).toContain('近 7 日');

      // 七猫日榜切近 30 日自动联动官方月榜
      const qDay = await svc.getBoardView({ platform: 'qimao', boardSlug: 'girl-new-day', period: 'today' });
      const q30 = await svc.getBoardView({ platform: 'qimao', boardSlug: 'girl-new-day', period: '30' });
      expect(qDay.books[0]?.title).toBe('七猫日榜第一');
      expect(q30.books[0]?.title).toBe('七猫月榜第一');
      expect(q30.periodNote).toContain('月榜');

      // 起点首日切近 30 日给出明确归档提示，且大类热度统一带「热度分」口径
      const qd30 = await svc.getBoardView({ platform: 'qidian', boardSlug: 'hotsales', period: '30' });
      expect(qd30.periodNote).toContain('至少 2 天');
      expect(qd30.macroCategories[0]?.heatDisplay).toMatch(/^热度分 /);
      expect(buildMacroCategories(qd30.books, 'shuqi')[0]?.heatDisplay).toMatch(/^热度分 /);
    } finally {
      sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
