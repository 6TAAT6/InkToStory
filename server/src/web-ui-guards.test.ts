import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
});
