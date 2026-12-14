import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, Eye, EyeOff, Feather, Lock, Moon, Sun, User } from 'lucide-react';
import { useAuth } from '../stores/auth';
import { useTheme } from '../stores/theme';
import { CLIENT_DISPLAY_VERSION } from '../stores/version';

interface ConstellationNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  phase: number;
  hue: 'brand' | 'violet' | 'sky';
}

/**
 * 全屏高帧率墨韵丝带与星轨画布：
 * - 单层 Retina Canvas 绘制，零 DOM 重排、零 backdrop-blur 合成开销、零 React 帧级重渲染；
 * - 页面切后台或系统开启减弱动效时自动暂停循环，兼顾流畅与节能。
 */
function InkConstellationCanvas({ darkMode }: { darkMode: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const darkRef = useRef(darkMode);
  darkRef.current = darkMode;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    let width = 0;
    let height = 0;
    let dpr = 1;
    let rafId = 0;
    let running = true;

    const pointer = { x: -9999, y: -9999, sx: -9999, sy: -9999, alpha: 0, active: false };
    const nodes: ConstellationNode[] = [];

    const initNodes = (w: number, h: number) => {
      nodes.length = 0;
      const count = w < 768 ? 16 : 30;
      const hues: ConstellationNode['hue'][] = ['brand', 'violet', 'sky'];
      for (let i = 0; i < count; i += 1) {
        nodes.push({
          x: Math.random() * w,
          y: Math.random() * h,
          vx: (Math.random() - 0.5) * 0.34,
          vy: (Math.random() - 0.5) * 0.28,
          r: 1.8 + Math.random() * 2.1,
          phase: Math.random() * Math.PI * 2,
          hue: hues[i % hues.length] ?? 'brand',
        });
      }
    };

    const resize = () => {
      width = window.innerWidth;
      height = window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (nodes.length === 0) {
        initNodes(width, height);
      } else {
        for (const n of nodes) {
          n.x = Math.min(width, Math.max(0, n.x));
          n.y = Math.min(height, Math.max(0, n.y));
        }
      }
    };

    resize();

    const onResize = () => resize();
    const onPointerMove = (e: PointerEvent) => {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      if (!pointer.active) {
        pointer.sx = e.clientX;
        pointer.sy = e.clientY;
      }
      pointer.active = true;
    };
    const onPointerLeave = () => {
      pointer.active = false;
    };

    const drawRibbon = (
      t: number,
      baseYRatio: number,
      amp: number,
      freq: number,
      speed: number,
      strokeStyle: CanvasGradient,
      lineWidth: number,
      phaseShift: number,
    ) => {
      const steps = 48;
      const baseY = height * baseYRatio;
      ctx.beginPath();
      for (let i = 0; i <= steps; i += 1) {
        const ratio = i / steps;
        const x = -40 + ratio * (width + 80);
        const wave1 = Math.sin(ratio * Math.PI * freq + t * speed + phaseShift) * amp;
        const wave2 = Math.cos(ratio * Math.PI * (freq * 0.55) - t * speed * 0.72 + phaseShift) * (amp * 0.42);
        const y = baseY + wave1 + wave2;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    };

    let lastTs = performance.now();
    let elapsed = 0;

    const renderFrame = (now: number) => {
      const dt = Math.min((now - lastTs) / 1000, 0.05);
      lastTs = now;
      elapsed += dt;

      const isDark = darkRef.current;
      ctx.clearRect(0, 0, width, height);

      // 平滑阻尼追踪光标与柔和淡入淡出，避免硬切与跳动
      const ease = Math.min(1, dt * 8.5);
      pointer.sx += (pointer.x - pointer.sx) * ease;
      pointer.sy += (pointer.y - pointer.sy) * ease;
      const targetAlpha = pointer.active ? 1 : 0;
      pointer.alpha += (targetAlpha - pointer.alpha) * Math.min(1, dt * 6);

      // 光标柔光晕（无 CSS blur 成本，纯径向渐变合成）
      if (pointer.alpha > 0.01) {
        const halo = ctx.createRadialGradient(
          pointer.sx,
          pointer.sy,
          0,
          pointer.sx,
          pointer.sy,
          170,
        );
        if (isDark) {
          halo.addColorStop(0, `rgba(133, 142, 255, ${(0.12 * pointer.alpha).toFixed(3)})`);
          halo.addColorStop(1, 'rgba(133, 142, 255, 0)');
        } else {
          halo.addColorStop(0, `rgba(64, 73, 200, ${(0.08 * pointer.alpha).toFixed(3)})`);
          halo.addColorStop(1, 'rgba(64, 73, 200, 0)');
        }
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(pointer.sx, pointer.sy, 170, 0, Math.PI * 2);
        ctx.fill();
      }

      const pointerWaveShift = pointer.alpha > 0.01 ? ((pointer.sy / Math.max(height, 1)) - 0.5) * 26 * pointer.alpha : 0;

      // 1. 多层流畅蓝紫墨韵丝带（左重右轻，自然托起视觉重心）
      const gradA = ctx.createLinearGradient(0, 0, width, height * 0.7);
      if (isDark) {
        gradA.addColorStop(0, 'rgba(116, 128, 255, 0.04)');
        gradA.addColorStop(0.32, 'rgba(124, 134, 255, 0.34)');
        gradA.addColorStop(0.68, 'rgba(154, 128, 255, 0.20)');
        gradA.addColorStop(1, 'rgba(98, 144, 245, 0.03)');
      } else {
        gradA.addColorStop(0, 'rgba(64, 73, 200, 0.03)');
        gradA.addColorStop(0.32, 'rgba(64, 73, 200, 0.24)');
        gradA.addColorStop(0.68, 'rgba(117, 100, 232, 0.16)');
        gradA.addColorStop(1, 'rgba(98, 144, 245, 0.03)');
      }

      const gradB = ctx.createLinearGradient(0, height * 0.8, width, height * 0.2);
      if (isDark) {
        gradB.addColorStop(0, 'rgba(98, 144, 245, 0.03)');
        gradB.addColorStop(0.38, 'rgba(148, 130, 255, 0.26)');
        gradB.addColorStop(0.75, 'rgba(112, 124, 255, 0.14)');
        gradB.addColorStop(1, 'rgba(112, 124, 255, 0.02)');
      } else {
        gradB.addColorStop(0, 'rgba(98, 144, 245, 0.03)');
        gradB.addColorStop(0.38, 'rgba(104, 94, 224, 0.19)');
        gradB.addColorStop(0.75, 'rgba(64, 73, 200, 0.11)');
        gradB.addColorStop(1, 'rgba(64, 73, 200, 0.02)');
      }

      ctx.lineCap = 'round';
      drawRibbon(elapsed, 0.56, 46 + pointerWaveShift * 0.45, 2.2, 0.52, gradA, 2.2, 0);
      drawRibbon(elapsed, 0.60, 34 - pointerWaveShift * 0.35, 2.6, 0.44, gradB, 1.5, 1.25);
      drawRibbon(elapsed, 0.49, 54 + pointerWaveShift * 0.3, 1.8, 0.36, gradA, 1.2, 2.4);
      drawRibbon(elapsed, 0.66, 28 + pointerWaveShift * 0.25, 3.0, 0.58, gradB, 1.0, 3.8);

      // 2. 柔顺星轨节点与近邻连线
      const linkDist = width < 768 ? 115 : 155;
      const linkDistSq = linkDist * linkDist;
      const pointerDist = 170;
      const pointerDistSq = pointerDist * pointerDist;

      for (const n of nodes) {
        if (!reducedMotion) {
          n.x += n.vx * (dt * 60);
          n.y += n.vy * (dt * 60);
          if (n.x < -12) n.x = width + 12;
          if (n.x > width + 12) n.x = -12;
          if (n.y < -12) n.y = height + 12;
          if (n.y > height + 12) n.y = -12;
        }
      }

      // 节点间连线
      for (let i = 0; i < nodes.length; i += 1) {
        const a = nodes[i];
        if (!a) continue;
        for (let j = i + 1; j < nodes.length; j += 1) {
          const b = nodes[j];
          if (!b) continue;
          const dx = a.x - b.x;
          const dy = a.y - b.y;
          const d2 = dx * dx + dy * dy;
          if (d2 < linkDistSq) {
            const alpha = (1 - Math.sqrt(d2) / linkDist) * (isDark ? 0.22 : 0.16);
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
            ctx.strokeStyle = isDark
              ? `rgba(140, 150, 255, ${alpha.toFixed(3)})`
              : `rgba(64, 73, 200, ${alpha.toFixed(3)})`;
            ctx.lineWidth = 1;
            ctx.stroke();
          }
        }

        // 光标轻引力连线（跟随平滑阻尼坐标并柔顺淡入淡出）
        if (pointer.alpha > 0.02) {
          const dx = a.x - pointer.sx;
          const dy = a.y - pointer.sy;
          const d2 = dx * dx + dy * dy;
          if (d2 < pointerDistSq) {
            const alpha = (1 - Math.sqrt(d2) / pointerDist) * (isDark ? 0.34 : 0.24) * pointer.alpha;
            ctx.beginPath();
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(pointer.sx, pointer.sy);
            ctx.strokeStyle = isDark
              ? `rgba(165, 155, 255, ${alpha.toFixed(3)})`
              : `rgba(92, 82, 199, ${alpha.toFixed(3)})`;
            ctx.lineWidth = 1.1;
            ctx.stroke();
          }
        }
      }

      // 绘制微光圆点
      for (const n of nodes) {
        const pulse = 0.72 + 0.28 * Math.sin(elapsed * 1.8 + n.phase);
        const alpha = (isDark ? 0.62 : 0.48) * pulse;
        const color =
          n.hue === 'brand'
            ? isDark
              ? `rgba(133, 142, 255, ${alpha.toFixed(3)})`
              : `rgba(64, 73, 200, ${alpha.toFixed(3)})`
            : n.hue === 'violet'
              ? isDark
                ? `rgba(165, 155, 255, ${alpha.toFixed(3)})`
                : `rgba(110, 96, 226, ${alpha.toFixed(3)})`
              : isDark
                ? `rgba(118, 166, 255, ${alpha.toFixed(3)})`
                : `rgba(88, 134, 240, ${alpha.toFixed(3)})`;

        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
      }

      if (!reducedMotion && running && !document.hidden) {
        rafId = requestAnimationFrame(renderFrame);
      }
    };

    const onVisibility = () => {
      if (document.hidden) {
        if (rafId) cancelAnimationFrame(rafId);
        rafId = 0;
      } else if (!reducedMotion && running && !rafId) {
        lastTs = performance.now();
        rafId = requestAnimationFrame(renderFrame);
      }
    };

    window.addEventListener('resize', onResize, { passive: true });
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerleave', onPointerLeave, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);

    rafId = requestAnimationFrame(renderFrame);

    return () => {
      running = false;
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerleave', onPointerLeave);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0"
    />
  );
}

export function LoginPage() {
  const { login } = useAuth();
  const { darkMode, toggleDarkMode } = useTheme();
  const displayVersion = CLIENT_DISPLAY_VERSION;
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      await login(username.trim(), password);
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败，请检查账号和密码');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen login-ambient-bg text-ink relative overflow-hidden flex items-center justify-center px-5 py-10 sm:px-8">
      {/* 静态轻点阵底纹 */}
      <div aria-hidden="true" className="pointer-events-none fixed inset-0 login-grid-bg" />

      {/* 丝滑高帧率流光丝带与星轨画布 */}
      <InkConstellationCanvas darkMode={darkMode} />

      {/* 右上角纯图标日夜切换 */}
      <button
        type="button"
        onClick={toggleDarkMode}
        aria-label={darkMode ? '切换浅色模式' : '切换深色模式'}
        title={darkMode ? '浅色模式' : '深色模式'}
        className="group fixed top-5 right-5 z-20 w-10 h-10 rounded-full bg-paper/92 border border-line shadow-card flex items-center justify-center text-ink-secondary hover:text-brand hover:border-brand-border luobi-press cursor-pointer"
      >
        <span className="transition-transform duration-300 ease-out group-hover:rotate-12">
          {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
        </span>
      </button>

      {/* 主舞台：左侧极简品牌视觉 + 右侧登录卡 */}
      <div className="relative z-10 w-full max-w-[960px] grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-center">
        {/* 左侧品牌视觉标识（桌面端留白展示流光星轨，零冗余文字） */}
        <div className="hidden lg:flex lg:col-span-6 flex-col items-start justify-center select-none pl-2">
          <div className="w-14 h-14 rounded-[18px] bg-gradient-to-br from-[#4049c8] to-[#636ef0] text-white flex items-center justify-center shadow-[0_12px_30px_rgba(64,73,200,0.34)] mb-6">
            <Feather className="w-7 h-7" />
          </div>
          <h1 className="text-[44px] font-bold tracking-[0.1em] leading-tight text-ink">
            落笔成章
          </h1>
          <div className="mt-4 h-[3px] w-20 rounded-full bg-gradient-to-r from-[#4049c8] via-[#6b74f0] to-transparent" />
        </div>

        {/* 右侧利落登录卡片（实底微透纸面，无高开销模糊合成） */}
        <div className="lg:col-span-6 flex justify-center lg:justify-end">
          <div className="login-card-enter relative w-full max-w-[396px] rounded-[24px] bg-paper/96 dark:bg-paper/94 border border-line-strong/65 shadow-paper p-8 overflow-hidden">
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-8 top-0 h-[1.5px] bg-gradient-to-r from-transparent via-brand/60 to-transparent"
            />

            <div className="flex flex-col items-center mb-7">
              <div className="w-12 h-12 rounded-[14px] bg-gradient-to-br from-[#4049c8] to-[#5e68e6] text-white flex items-center justify-center shadow-[0_8px_22px_rgba(64,73,200,0.30)] mb-3.5 lg:hidden">
                <Feather className="w-6 h-6" />
              </div>
              <h2 className="text-[22px] font-semibold tracking-tight text-ink lg:hidden">
                落笔成章
              </h2>
              <h2 className="hidden lg:block text-[20px] font-semibold tracking-tight text-ink">
                账号登录
              </h2>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-ink-secondary mb-1.5">账号</label>
                <div className="relative group">
                  <User className="w-4 h-4 text-ink-muted group-focus-within:text-brand absolute left-3.5 top-1/2 -translate-y-1/2 transition-colors" />
                  <input
                    type="text"
                    autoComplete="username"
                    required
                    placeholder="账号"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    className="w-full pl-10 pr-3.5 py-2.5 text-sm bg-surface border border-line-strong rounded-xl text-ink placeholder:text-ink-muted focus:bg-paper focus:outline-none focus:border-brand focus:ring-3 focus:ring-brand/15 transition"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-ink-secondary mb-1.5">密码</label>
                <div className="relative group">
                  <Lock className="w-4 h-4 text-ink-muted group-focus-within:text-brand absolute left-3.5 top-1/2 -translate-y-1/2 transition-colors" />
                  <input
                    type={showPwd ? 'text' : 'password'}
                    autoComplete="current-password"
                    required
                    placeholder="密码"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="w-full pl-10 pr-10 py-2.5 text-sm bg-surface border border-line-strong rounded-xl text-ink placeholder:text-ink-muted focus:bg-paper focus:outline-none focus:border-brand focus:ring-3 focus:ring-brand/15 transition"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPwd((v) => !v)}
                    aria-label={showPwd ? '隐藏密码' : '显示密码'}
                    title={showPwd ? '隐藏密码' : '显示密码'}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-ink-muted hover:text-ink transition-colors cursor-pointer"
                  >
                    {showPwd ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {error && (
                <div className="text-xs text-red-600 dark:text-red-300 bg-red-500/10 border border-red-500/25 rounded-xl px-3.5 py-2.5">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="login-btn-sheen mt-2 w-full py-2.5 rounded-xl bg-gradient-to-r from-[#4049c8] via-[#4b54d6] to-[#5d67e8] hover:from-[#363eb8] hover:to-[#4e58d8] text-on-brand text-sm font-medium shadow-[0_8px_20px_-6px_rgba(64,73,200,0.52)] active:scale-[0.99] disabled:opacity-60 transition flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <span>{loading ? '正在登录...' : '登录'}</span>
                {!loading && <ArrowRight className="w-4 h-4" />}
              </button>
            </form>
          </div>
        </div>
      </div>

      {/* 右下角极简版本号 */}
      <span className="fixed bottom-4 right-5 z-10 text-[11px] text-ink-muted/60 tabular-nums select-none">
        {displayVersion}
      </span>
    </div>
  );
}
