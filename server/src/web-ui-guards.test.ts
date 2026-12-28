import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../../web/src');

describe('前端 UI 布局与弹窗防回归守卫', () => {
  it('入场动画禁止使用 animation-fill-mode: both/forwards 残留 transform 破坏 fixed 弹窗定位', () => {
    const css = readFileSync(resolve(webSrcDir, 'index.css'), 'utf8');

    // 找出所有带有 transform 的 @keyframes 名称
    const transformKeyframes = new Set<string>();
    const kfRegex = /@keyframes\s+([\w-]+)\s*\{([\s\S]*?)\n\}/g;
    let kfMatch: RegExpExecArray | null;
    while ((kfMatch = kfRegex.exec(css)) !== null) {
      const name = kfMatch[1]!;
      const body = kfMatch[2]!;
      if (/\btransform\s*:/.test(body)) {
        transformKeyframes.add(name);
      }
    }

    expect(transformKeyframes.size).toBeGreaterThan(0);

    // 严禁对这些带 transform 的非循环入场动画使用 both / forwards，防止动画结束后永久建立 containing block
    const violations: string[] = [];
    const animRegex = /animation\s*:\s*([^;]+);/g;
    let animMatch: RegExpExecArray | null;
    while ((animMatch = animRegex.exec(css)) !== null) {
      const decl = animMatch[1]!.trim();
      const kfName = decl.split(/\s+/)[0]!;
      if (!transformKeyframes.has(kfName)) continue;
      if (/\binfinite\b/.test(decl)) continue;
      if (/\b(both|forwards)\b/.test(decl)) {
        violations.push(
          `动画 "${kfName}" 使用了 "${decl}"：请改为 backwards 并将结束帧设为 transform: none，避免永久残留 containing block 导致后代 fixed 弹窗偏移出视口。`,
        );
      }
    }

    expect(violations).toEqual([]);
  });

  it('页面与组件中的全屏模态遮罩（fixed inset-0）必须通过 ModalPortal 或 createPortal 挂载至顶层', () => {
    const dirs = ['pages', 'components'];
    // LoginPage 的 fixed inset-0 是底层装饰背景画布，并非弹窗遮罩
    const allowList = new Set(['pages/LoginPage.tsx']);
    const violations: string[] = [];

    for (const dir of dirs) {
      const fullDir = resolve(webSrcDir, dir);
      for (const file of readdirSync(fullDir)) {
        if (!file.endsWith('.tsx')) continue;
        const rel = `${dir}/${file}`;
        if (allowList.has(rel)) continue;
        const content = readFileSync(resolve(fullDir, file), 'utf8');
        if (!content.includes('fixed inset-0')) continue;
        const usesPortal = content.includes('ModalPortal') || content.includes('createPortal');
        if (!usesPortal) {
          violations.push(
            `${rel} 包含全屏弹窗遮罩（fixed inset-0），但未使用 ModalPortal 或 createPortal 挂载到 document.body，请使用 ModalPortal 包裹以防弹窗偏移到屏幕外。`,
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('全站引用的语义色类 bg-hover 与 bg-panel-muted 必须在 index.css @theme inline 注册', () => {
    const css = readFileSync(resolve(webSrcDir, 'index.css'), 'utf8');
    expect(css).toContain('--color-hover:');
    expect(css).toContain('--color-panel-muted:');
  });

  it('TrendsPage 禁止直接绑定未经协议校验的裸外部链接 href={book.url} 或 href={m.url}', () => {
    const trendsTsx = readFileSync(resolve(webSrcDir, 'pages/TrendsPage.tsx'), 'utf8');
    expect(trendsTsx).not.toMatch(/href=\{book\.url\}/);
    expect(trendsTsx).not.toMatch(/href=\{m\.url\}/);
  });

  it('WorkspacePage 作品详情防丢稿闸门、已删文档标题回包过滤与 App popstate 路由拦截守卫齐全', async () => {
    const workspaceTsx = readFileSync(resolve(webSrcDir, 'pages/WorkspacePage.tsx'), 'utf8');
    const appTsx = readFileSync(resolve(webSrcDir, 'App.tsx'), 'utf8');

    // 1. 静态结构守卫：flushWorkDetailUntilClean 必须先排空队列再判脏、覆盖 openChapter/handleAddChapter/switchNonChapterTarget/update/leave
    expect(workspaceTsx).toContain('const flushWorkDetailUntilClean = useCallback');
    expect(workspaceTsx).toContain('const isDocStillAlive = () =>');
    expect(workspaceTsx).toContain('registerBeforeRouteLeave(ensureSafeToLeaveCurrentDoc)');
    expect(appTsx).toContain('registerBeforeRouteLeave={registerBeforeRouteLeave}');
    expect(appTsx).toContain('beforeRouteLeaveGuardRef');

    // 2. 行为验证（阻断 1a 复现）：基线甲 -> 保存乙在途 -> 表单改回甲 -> 点击离开/更新，必须先等乙落库、识别甲!=乙并补存甲
    let serverSynopsis = '甲';
    let baselineSynopsis = '甲';
    let formSynopsis = '甲';
    const docQueue = new Map<string, Promise<unknown>>();
    const savedHistory: string[] = [];

    const enqueue = <T,>(key: string, fn: () => Promise<T>): Promise<T> => {
      const prev = docQueue.get(key) ?? Promise.resolve();
      const next = prev.catch(() => undefined).then(fn);
      docQueue.set(key, next);
      void next.finally(() => {
        if (docQueue.get(key) === next) docQueue.delete(key);
      });
      return next;
    };
    const waitQueue = async (key: string) => {
      while (true) {
        const p = docQueue.get(key);
        if (!p) break;
        await p.catch(() => undefined);
        if (docQueue.get(key) === p) break;
      }
    };
    const hasDirty = () => formSynopsis !== baselineSynopsis;

    let releaseFirstPatch!: () => void;
    const firstPatchGate = new Promise<void>((r) => {
      releaseFirstPatch = r;
    });
    const saveWorkDetail = () => {
      const snap = formSynopsis;
      if (snap === baselineSynopsis) return Promise.resolve<'clean'>('clean');
      return enqueue('w1-work_detail', async () => {
        if (snap === '乙') await firstPatchGate;
        serverSynopsis = snap;
        baselineSynopsis = snap;
        savedHistory.push(snap);
        return 'saved' as const;
      });
    };
    const flushWorkDetailUntilClean = async (): Promise<'saved' | 'clean' | 'error'> => {
      let worst: 'saved' | 'clean' | 'error' = 'clean';
      for (let pass = 0; pass < 3; pass += 1) {
        await waitQueue('w1-work_detail');
        if (!hasDirty()) {
          if (!docQueue.has('w1-work_detail')) break;
          continue;
        }
        const res = await saveWorkDetail();
        if (res === 'saved' && worst === 'clean') worst = 'saved';
      }
      await waitQueue('w1-work_detail');
      if (hasDirty() || docQueue.has('w1-work_detail')) return 'error';
      return worst;
    };

    // 手动修改为乙并开始保存（PATCH 乙在途），未返回前作者改回甲并触发离开闸门
    formSynopsis = '乙';
    const inFlightSave = saveWorkDetail();
    formSynopsis = '甲';
    expect(hasDirty()).toBe(false); // 旧基线仍是甲，直接判脏会误判为干净

    const leavePromise = flushWorkDetailUntilClean();
    releaseFirstPatch();
    await inFlightSave;
    const leaveOutcome = await leavePromise;

    expect(leaveOutcome).toBe('saved');
    expect(serverSynopsis).toBe('甲');
    expect(baselineSynopsis).toBe('甲');
    expect(hasDirty()).toBe(false);
    expect(savedHistory).toEqual(['乙', '甲']);
  });

  it('小豹/自由对话/防吃书审稿统一接入安全 Markdown 排版组件，且后端禁止将工作台操作记录拼入历史 assistant 消息', () => {
    const formattedSrc = readFileSync(resolve(webSrcDir, 'components/FormattedAiText.tsx'), 'utf8');
    expect(formattedSrc).not.toMatch(/dangerouslySetInnerHTML/);

    for (const rel of [
      'components/XiaobaoPanel.tsx',
      'components/FreeChatView.tsx',
      'components/EditorAiPanel.tsx',
    ]) {
      const src = readFileSync(resolve(webSrcDir, rel), 'utf8');
      expect(src, `${rel} 必须使用统一的 FormattedAiText 渲染非入稿 AI 回复`).toContain('FormattedAiText');
    }

    const chatRouteSrc = readFileSync(resolve(here, 'routes/chat.ts'), 'utf8');
    expect(
      chatRouteSrc,
      '禁止把 [工作台操作记录：...] 直接拼进历史 assistant 消息内容，请通过系统背景区传递并在落库前清洗',
    ).not.toMatch(/contentText\s*=\s*`\$\{contentText\}\\n\[工作台操作记录/);
  });

  it('视图缓存与 401 会话失效守卫：换号/同号重登/迟到响应绝不串号，受保护接口 401 立即清空缓存并通知登出', async () => {
    interface ViewCacheToken {
      readonly userId: string;
      readonly epoch: number;
    }
    const viewCacheUrl = pathToFileURL(resolve(webSrcDir, 'lib/view-cache.ts')).href;
    const apiUrl = pathToFileURL(resolve(webSrcDir, 'lib/api.ts')).href;
    const viewCacheMod = (await import(/* @vite-ignore */ viewCacheUrl)) as {
      beginAuthSession: (userId: string, opts?: { forceNew?: boolean }) => ViewCacheToken;
      invalidateAuthSession: () => void;
      isViewCacheTokenValid: (token: ViewCacheToken | null | undefined) => boolean;
      getViewCache: <T>(key: string, maxAgeMs?: number) => T | null;
      setViewCache: <T>(key: string, data: T, token: ViewCacheToken | null) => boolean;
    };
    const apiMod = (await import(/* @vite-ignore */ apiUrl)) as {
      apiFetch: <T>(path: string, options?: RequestInit) => Promise<T>;
      subscribeUnauthorized: (
        listener: (info: { path: string; token: ViewCacheToken }) => void,
      ) => () => void;
    };

    // 1. 甲账号发请求捕获令牌 -> 登出 -> 乙登录 -> 甲的迟到响应写入必须被拦截
    const tokenA1 = viewCacheMod.beginAuthSession('user-A', { forceNew: true });
    expect(viewCacheMod.setViewCache('submissions:all', [{ id: 'a1', workTitle: '甲私密作品' }], tokenA1)).toBe(true);
    expect(viewCacheMod.getViewCache('submissions:all')).toEqual([{ id: 'a1', workTitle: '甲私密作品' }]);

    viewCacheMod.invalidateAuthSession();
    expect(viewCacheMod.getViewCache('submissions:all')).toBeNull();
    expect(viewCacheMod.isViewCacheTokenValid(tokenA1)).toBe(false);

    const tokenB = viewCacheMod.beginAuthSession('user-B', { forceNew: true });
    expect(viewCacheMod.setViewCache('submissions:all', [{ id: 'a-late', workTitle: '甲迟到私密作品' }], tokenA1)).toBe(false);
    expect(viewCacheMod.getViewCache('submissions:all')).toBeNull();
    expect(viewCacheMod.setViewCache('submissions:all', [{ id: 'b1', workTitle: '乙正常作品' }], tokenB)).toBe(true);
    expect(viewCacheMod.getViewCache('submissions:all')).toEqual([{ id: 'b1', workTitle: '乙正常作品' }]);

    // 2. 同账号重新登录必须生成新会话代次，旧代次令牌立即作废
    const tokenB2 = viewCacheMod.beginAuthSession('user-B', { forceNew: true });
    expect(tokenB2.epoch).toBeGreaterThan(tokenB.epoch);
    expect(viewCacheMod.isViewCacheTokenValid(tokenB)).toBe(false);
    expect(viewCacheMod.setViewCache('skills:all', [{ id: 'old' }], tokenB)).toBe(false);
    expect(viewCacheMod.getViewCache('skills:all')).toBeNull();

    // 3. 业务接口返回 401 必须立即作废缓存并触发 subscribeUnauthorized，排除登录接口与旧会话迟到 401
    expect(viewCacheMod.setViewCache('works:default', { works: [{ id: 'w1' }] }, tokenB2)).toBe(true);
    const unauthEvents: Array<{ path: string; userId: string }> = [];
    const unsubscribe = apiMod.subscribeUnauthorized(({ path, token }) => {
      unauthEvents.push({ path, userId: token.userId });
    });

    const origFetch = globalThis.fetch;
    try {
      // 3a. /api/auth/login 返回 401（密码错误）不得作废当前会话
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: '密码错误' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch;
      await expect(apiMod.apiFetch('/api/auth/login', { method: 'POST', body: '{}' })).rejects.toThrow('密码错误');
      expect(unauthEvents).toHaveLength(0);
      expect(viewCacheMod.getViewCache('works:default')).toEqual({ works: [{ id: 'w1' }] });

      // 3b. 受保护接口 /api/works 返回 401：立即清空缓存并通知认证层
      await expect(apiMod.apiFetch('/api/works')).rejects.toThrow();
      expect(unauthEvents).toEqual([{ path: '/api/works', userId: 'user-B' }]);
      expect(viewCacheMod.getViewCache('works:default')).toBeNull();
      expect(viewCacheMod.isViewCacheTokenValid(tokenB2)).toBe(false);

      // 3b-2. 401 响应体延迟与读取中断时，收到 401 响应头瞬间即须作废缓存并触发一次通知，不得等待 resp.text()
      const tokenB3 = viewCacheMod.beginAuthSession('user-B', { forceNew: true });
      viewCacheMod.setViewCache('skills:all', [{ id: 's-priv', name: '私密技能' }], tokenB3);
      let rejectDelayedBody!: (err: Error) => void;
      globalThis.fetch = (async () =>
        ({
          ok: false,
          status: 401,
          headers: new Headers(),
          text: () =>
            new Promise<string>((_, reject) => {
              rejectDelayedBody = reject;
            }),
        }) as unknown as Response) as typeof fetch;
      const delayed401Req = apiMod.apiFetch('/api/skills');
      // 让 fetch 返回 401 响应头，但响应体尚未结束
      await new Promise((r) => setTimeout(r, 10));
      expect(viewCacheMod.getViewCache('skills:all')).toBeNull();
      expect(viewCacheMod.isViewCacheTokenValid(tokenB3)).toBe(false);
      expect(unauthEvents).toHaveLength(2);
      expect(unauthEvents[1]).toEqual({ path: '/api/skills', userId: 'user-B' });
      // 响应体中途中断抛出传输错误时，通知仍仅触发一次且缓存维持清空
      rejectDelayedBody(new TypeError('network stream aborted'));
      await expect(delayed401Req).rejects.toThrow('network stream aborted');
      expect(unauthEvents).toHaveLength(2);
      expect(viewCacheMod.getViewCache('skills:all')).toBeNull();

      // 3c. 早先会话的迟到 401 不得打断新登录会话
      const tokenC = viewCacheMod.beginAuthSession('user-C', { forceNew: true });
      let resolveOld401!: (resp: Response) => void;
      globalThis.fetch = (() =>
        new Promise<Response>((resolve) => {
          resolveOld401 = resolve;
        })) as typeof fetch;
      const oldReq = apiMod.apiFetch('/api/submissions');
      // 在旧请求返回前切换到新会话 D
      const tokenD = viewCacheMod.beginAuthSession('user-D', { forceNew: true });
      viewCacheMod.setViewCache('works:default', { works: [{ id: 'd1' }] }, tokenD);
      resolveOld401(
        new Response(JSON.stringify({ error: 'expired' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      await expect(oldReq).rejects.toThrow('expired');
      expect(unauthEvents).toHaveLength(2); // 没有因 C 的迟到 401 登出 D
      expect(viewCacheMod.isViewCacheTokenValid(tokenC)).toBe(false);
      expect(viewCacheMod.isViewCacheTokenValid(tokenD)).toBe(true);
      expect(viewCacheMod.getViewCache('works:default')).toEqual({ works: [{ id: 'd1' }] });
    } finally {
      globalThis.fetch = origFetch;
      unsubscribe();
      viewCacheMod.invalidateAuthSession();
    }
  });

  it('首章预载一次性消费、筛选切换、自由对话初始化合并与 Zod 4 partial 守卫', () => {
    const workspaceTsx = readFileSync(resolve(webSrcDir, 'pages/WorkspacePage.tsx'), 'utf8');
    expect(
      workspaceTsx,
      '禁止把首章预载快照存进组件级 ref，必须作为初始化流程的一次性局部参数传入 openChapter',
    ).not.toContain('preloadedInitialChapterRef');
    expect(workspaceTsx).toContain('!options?.forceReloadEditor &&');
    expect(workspaceTsx).toContain('options?.preloadedChapter');
    expect(workspaceTsx).not.toContain('同事务捎带');

    const worksTsx = readFileSync(resolve(webSrcDir, 'pages/WorksPage.tsx'), 'utf8');
    const skillsTsx = readFileSync(resolve(webSrcDir, 'pages/SkillsPage.tsx'), 'utf8');
    const submissionsTsx = readFileSync(resolve(webSrcDir, 'pages/SubmissionsPage.tsx'), 'utf8');
    for (const [name, src] of [
      ['WorksPage.tsx', worksTsx],
      ['SkillsPage.tsx', skillsTsx],
      ['SubmissionsPage.tsx', submissionsTsx],
    ] as const) {
      expect(src, `${name} 必须在发请求前捕获 reqToken 并核验后再写状态/缓存`).toContain(
        'getViewCacheToken()',
      );
      expect(src, `${name} 必须核验 isViewCacheTokenValid(reqToken)`).toContain(
        'isViewCacheTokenValid(reqToken)',
      );
    }
    expect(worksTsx).toContain('initialMountSilentHitRef');

    const freeChatTsx = readFileSync(resolve(webSrcDir, 'components/FreeChatView.tsx'), 'utf8');
    expect(freeChatTsx).toContain('if (sessionEpochRef.current === initEpoch)');

    const versionTsx = readFileSync(resolve(webSrcDir, 'stores/version.tsx'), 'utf8');
    expect(versionTsx).toContain('export function resetFailedLazyComponents()');
    expect(
      versionTsx,
      '禁止在 lazyWithRetry 的 catch 中立即重建 LazyInner（会导致 React 持续自动重挂循环），必须仅由 resetFailedLazyComponents 在用户显式重试时重建',
    ).not.toMatch(/catch\s*\(retryErr\)\s*\{[^}]*LazyInner\s*=\s*React\.lazy/);

    const ebTsx = readFileSync(resolve(webSrcDir, 'components/ErrorBoundary.tsx'), 'utf8');
    expect(ebTsx).toContain('resetFailedLazyComponents()');

    // 守卫：禁止在 server/src/routes 中直接对带 .default( 的 Create*Schema 调用 .partial()（Zod 4 会覆盖缺席字段）
    const routesDir = resolve(here, 'routes');
    for (const file of readdirSync(routesDir)) {
      if (!file.endsWith('.ts')) continue;
      const src = readFileSync(resolve(routesDir, file), 'utf8');
      expect(
        src,
        `server/src/routes/${file} 禁止对 Create*Schema 直接调用 .partial()，请先拆分无默认值的 *FieldsBaseSchema`,
      ).not.toMatch(/Create[A-Za-z0-9_]*Schema\.partial\(/);
    }
  });
});
