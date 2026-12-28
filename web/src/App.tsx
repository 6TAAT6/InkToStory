import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { AuthProvider, useAuth } from './stores/auth';
import { ThemeProvider } from './stores/theme';
import { VersionProvider, lazyWithRetry } from './stores/version';
import { ErrorBoundary } from './components/ErrorBoundary';
import { AppShell, type NavSection } from './components/AppShell';
import { UpdateNoticeBar } from './components/UpdateNoticeBar';
import { LoginPage } from './pages/LoginPage';
import { WorksPage } from './pages/WorksPage';

// 非首屏重型路由按需懒加载（显式映射命名导出 + 1 次重试 + 登录后空闲与悬停预加载，保证点击切页零分包等待）
const loadWorkspaceModule = () =>
  import('./pages/WorkspacePage').then((m) => ({ default: m.WorkspacePage }));
const loadFreeChatModule = () =>
  import('./pages/FreeChatPage').then((m) => ({ default: m.FreeChatPage }));
const loadSkillsModule = () =>
  import('./pages/SkillsPage').then((m) => ({ default: m.SkillsPage }));
const loadTrendsModule = () =>
  import('./pages/TrendsPage').then((m) => ({ default: m.TrendsPage }));
const loadSubmissionsModule = () =>
  import('./pages/SubmissionsPage').then((m) => ({ default: m.SubmissionsPage }));
const loadAdminModule = () =>
  import('./pages/AdminPage').then((m) => ({ default: m.AdminPage }));

const WorkspacePage = lazyWithRetry(loadWorkspaceModule);
const FreeChatPage = lazyWithRetry(loadFreeChatModule);
const SkillsPage = lazyWithRetry(loadSkillsModule);
const TrendsPage = lazyWithRetry(loadTrendsModule);
const SubmissionsPage = lazyWithRetry(loadSubmissionsModule);
const AdminPage = lazyWithRetry(loadAdminModule);

const preloadedSections = new Set<string>();
export function preloadWorkspaceChunk(): void {
  if (preloadedSections.has('workspace')) return;
  preloadedSections.add('workspace');
  void WorkspacePage.preload().catch(() => {
    preloadedSections.delete('workspace');
  });
}

function preloadSectionChunk(section: NavSection): void {
  if (section === 'works' || preloadedSections.has(section)) return;
  preloadedSections.add(section);
  const target =
    section === 'chat'
      ? FreeChatPage
      : section === 'skills'
        ? SkillsPage
        : section === 'trends'
          ? TrendsPage
          : section === 'submissions'
            ? SubmissionsPage
            : AdminPage;
  void target.preload().catch(() => {
    preloadedSections.delete(section);
  });
}

function RouteLoadingFallback({ label = '正在加载页面...' }: { label?: string }) {
  return (
    <div className="flex-1 min-h-[260px] flex items-center justify-center bg-app text-sm text-ink-muted">
      {label}
    </div>
  );
}

type AppRoute =
  | { view: 'section'; section: NavSection }
  | { view: 'workspace'; workId: string; initialTab: 'info' | 'content'; openXiaobao?: boolean };

function parseLocation(): AppRoute {
  const pathname = window.location.pathname;
  const search = new URLSearchParams(window.location.search);
  const workMatch = /^\/works\/([^/]+)$/.exec(pathname);
  if (workMatch && workMatch[1]) {
    const tab = search.get('tab') === 'info' ? 'info' : 'content';
    const openXiaobao = search.get('xiaobao') === '1';
    return {
      view: 'workspace',
      workId: decodeURIComponent(workMatch[1]),
      initialTab: tab,
      ...(openXiaobao ? { openXiaobao: true } : {}),
    };
  }
  if (pathname === '/chat') return { view: 'section', section: 'chat' };
  if (pathname === '/skills') return { view: 'section', section: 'skills' };
  if (pathname === '/trends') return { view: 'section', section: 'trends' };
  if (pathname === '/submissions') return { view: 'section', section: 'submissions' };
  if (pathname === '/admin') return { view: 'section', section: 'admin' };
  return { view: 'section', section: 'works' };
}

function routeToUrl(route: AppRoute): string {
  if (route.view === 'workspace') {
    const params = new URLSearchParams();
    if (route.initialTab === 'info') params.set('tab', 'info');
    if (route.openXiaobao) params.set('xiaobao', '1');
    const qs = params.toString();
    return `/works/${encodeURIComponent(route.workId)}${qs ? `?${qs}` : ''}`;
  }
  if (route.section === 'works') return '/works';
  return `/${route.section}`;
}

const SECTION_TITLES: Record<NavSection, string> = {
  works: '我的作品 - 落笔成章',
  chat: '自由对话 - 落笔成章',
  skills: '技能库 - 落笔成章',
  trends: '网文风向标 - 落笔成章',
  submissions: '交稿中心 - 落笔成章',
  admin: '后台配置 - 落笔成章',
};

type RouteLeaveGuard = (
  actionLabel: string,
  onConfirmedLeave: () => void | Promise<void>,
) => Promise<boolean>;

function RootRouter() {
  const { user, loading } = useAuth();
  const [route, setRoute] = useState<AppRoute>(() => parseLocation());
  const routeRef = useRef<AppRoute>(route);
  routeRef.current = route;
  const currentUrlRef = useRef<string>(
    typeof window !== 'undefined' ? window.location.pathname + window.location.search : '/',
  );
  const beforeRouteLeaveGuardRef = useRef<RouteLeaveGuard | null>(null);
  const popGuardBusyRef = useRef(false);

  const registerBeforeRouteLeave = useCallback((guard: RouteLeaveGuard) => {
    beforeRouteLeaveGuardRef.current = guard;
    return () => {
      if (beforeRouteLeaveGuardRef.current === guard) {
        beforeRouteLeaveGuardRef.current = null;
      }
    };
  }, []);

  const navigate = useCallback((next: AppRoute, replace = false) => {
    const url = routeToUrl(next);
    if (window.location.pathname + window.location.search !== url) {
      if (replace) window.history.replaceState(null, '', url);
      else window.history.pushState(null, '', url);
    }
    currentUrlRef.current = url;
    setRoute(next);
  }, []);

  useEffect(() => {
    const onPop = () => {
      const nextRoute = parseLocation();
      const prevRoute = routeRef.current;
      const guard = beforeRouteLeaveGuardRef.current;
      const leavesWorkspace =
        prevRoute.view === 'workspace' &&
        (nextRoute.view !== 'workspace' || nextRoute.workId !== prevRoute.workId);
      if (!guard || !leavesWorkspace) {
        currentUrlRef.current = window.location.pathname + window.location.search;
        setRoute(nextRoute);
        return;
      }
      // 先将地址栏恢复为当前写作台，再通过统一防丢稿闸门保存/确认后再放行跳转
      const prevUrl = currentUrlRef.current || routeToUrl(prevRoute);
      if (window.location.pathname + window.location.search !== prevUrl) {
        window.history.pushState(null, '', prevUrl);
      }
      if (popGuardBusyRef.current) return;
      popGuardBusyRef.current = true;
      void guard('离开当前写作台', () => {
        navigate(nextRoute, true);
      })
        .then((canLeave) => {
          if (canLeave) {
            navigate(nextRoute, true);
          }
        })
        .finally(() => {
          popGuardBusyRef.current = false;
        });
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [navigate]);

  useEffect(() => {
    if (!user) {
      document.title = '登录 - 落笔成章';
      return;
    }
    if (route.view === 'section') {
      if (route.section === 'admin' && user.role !== 'admin') {
        navigate({ view: 'section', section: 'works' }, true);
        return;
      }
      document.title = SECTION_TITLES[route.section];
    }
  }, [user, route, navigate]);

  // 登录后分两波轻量错峰预加载路由分包：先预载轻页面（< 20KB gzip），待首屏稳定后再静默预载重型写作台，绝不抢占首屏封面带宽
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    const tLight = window.setTimeout(() => {
      if (cancelled) return;
      const lightTargets: NavSection[] =
        user.role === 'admin'
          ? ['submissions', 'skills', 'chat', 'trends', 'admin']
          : ['submissions', 'skills', 'chat', 'trends'];
      for (const s of lightTargets) preloadSectionChunk(s);
    }, 60);
    const tHeavy = window.setTimeout(() => {
      if (cancelled) return;
      preloadWorkspaceChunk();
    }, 450);
    return () => {
      cancelled = true;
      window.clearTimeout(tLight);
      window.clearTimeout(tHeavy);
    };
  }, [user]);

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-app text-sm text-ink-muted">
        正在进入落笔成章...
      </div>
    );
  }

  if (!user) {
    return <LoginPage />;
  }

  if (route.view === 'workspace') {
    return (
      <ErrorBoundary
        level="section"
        title="写作工作台加载或渲染异常"
        resetKey={`${route.workId}:${route.initialTab}`}
        onDismiss={() => navigate({ view: 'section', section: 'works' })}
        dismissLabel="返回书架"
      >
        <Suspense
          fallback={
            <div className="h-screen flex items-center justify-center text-sm bg-app text-ink-muted">
              正在打开「落笔成章」写作台...
            </div>
          }
        >
          <div key={`${route.workId}:${route.initialTab}`} className="luobi-page-enter h-screen">
            <WorkspacePage
              workId={route.workId}
              initialTab={route.initialTab}
              initialOpenXiaobao={route.openXiaobao}
              onBack={() => navigate({ view: 'section', section: 'works' })}
              onGoSubmissions={() => navigate({ view: 'section', section: 'submissions' })}
              registerBeforeRouteLeave={registerBeforeRouteLeave}
            />
          </div>
        </Suspense>
      </ErrorBoundary>
    );
  }

  return (
    <div className="min-h-screen flex flex-col">
      <UpdateNoticeBar scene="app" />
      <AppShell
        active={route.section}
        onNavigate={(section) => navigate({ view: 'section', section })}
        onPreloadSection={preloadSectionChunk}
      >
        <ErrorBoundary
          level="section"
          title="页面加载异常"
          resetKey={route.section}
        >
          <Suspense fallback={<RouteLoadingFallback />}>
            <div key={route.section} className="luobi-page-enter flex-1 flex flex-col min-w-0">
              {route.section === 'works' && (
                <WorksPage
                  onOpenWork={(id, initialTab = 'content', options) =>
                    navigate({
                      view: 'workspace',
                      workId: id,
                      initialTab,
                      openXiaobao: options?.openXiaobao,
                    })
                  }
                  onGoSubmissions={() => navigate({ view: 'section', section: 'submissions' })}
                />
              )}
              {route.section === 'chat' && <FreeChatPage />}
              {route.section === 'skills' && <SkillsPage />}
              {route.section === 'trends' && (
                <TrendsPage
                  onOpenWork={(id, initialTab = 'info') =>
                    navigate({ view: 'workspace', workId: id, initialTab })
                  }
                />
              )}
              {route.section === 'submissions' && <SubmissionsPage />}
              {route.section === 'admin' && user.role === 'admin' && <AdminPage />}
            </div>
          </Suspense>
        </ErrorBoundary>
      </AppShell>
    </div>
  );
}

export function App() {
  return (
    <ErrorBoundary level="root">
      <ThemeProvider>
        <VersionProvider>
          <AuthProvider>
            <RootRouter />
          </AuthProvider>
        </VersionProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}

export default App;
