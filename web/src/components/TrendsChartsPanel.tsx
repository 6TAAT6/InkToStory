import { useEffect, useMemo, useState } from 'react';
import { BarChart3, Flame, PieChart, Sparkles, TrendingDown, TrendingUp } from 'lucide-react';
import type {
  TrendBoardResponseDTO,
  TrendMacroCategoryDTO,
  TrendPeriod,
} from '@luobi/shared';

/** 图表统一调色板（兼顾浅色与深色底面对比度） */
const CHART_PALETTE = [
  { hex: '#4f46e5', soft: 'rgba(79, 70, 229, 0.14)', text: 'text-indigo-600 dark:text-indigo-300' },
  { hex: '#f97316', soft: 'rgba(249, 115, 22, 0.14)', text: 'text-orange-600 dark:text-orange-300' },
  { hex: '#10b981', soft: 'rgba(16, 185, 129, 0.14)', text: 'text-emerald-600 dark:text-emerald-300' },
  { hex: '#8b5cf6', soft: 'rgba(139, 92, 246, 0.14)', text: 'text-violet-600 dark:text-violet-300' },
  { hex: '#0ea5e9', soft: 'rgba(14, 165, 233, 0.14)', text: 'text-sky-600 dark:text-sky-300' },
  { hex: '#ec4899', soft: 'rgba(236, 72, 153, 0.14)', text: 'text-pink-600 dark:text-pink-300' },
];

type MacroMetricMode = 'heat' | 'count' | 'avg';
type TagChartMode = 'bar' | 'matrix';

const PERIOD_LABELS: Record<TrendPeriod, string> = {
  today: '今日实时',
  '7': '近 7 日',
  '14': '近 14 日',
  '30': '近 30 日',
};

function formatCompactHeat(val: number, isScoreMetric: boolean): string {
  if (isScoreMetric) {
    return `${Math.round(val)}分`;
  }
  if (val >= 100_000_000) return `${(val / 100_000_000).toFixed(2)}亿`;
  if (val >= 10_000) {
    const w = val / 10_000;
    return w >= 100 ? `${Math.round(w)}万` : `${w.toFixed(1)}万`;
  }
  return `${Math.round(val)}`;
}

/** 极坐标转 SVG 弧线坐标 */
function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function describeDonutArc(
  cx: number,
  cy: number,
  r: number,
  startAngle: number,
  endAngle: number,
): string {
  const safeEnd = Math.min(endAngle, startAngle + 359.6);
  const start = polarToCartesian(cx, cy, r, safeEnd);
  const end = polarToCartesian(cx, cy, r, startAngle);
  const largeArcFlag = safeEnd - startAngle <= 180 ? '0' : '1';
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArcFlag} 0 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

interface TrendsChartsPanelProps {
  boardData: TrendBoardResponseDTO;
  period: TrendPeriod;
  selectedMacro: string;
  selectedTag: string;
  onToggleMacro: (macroName: string) => void;
  onToggleTag: (tag: string) => void;
}

export function TrendsChartsPanel({
  boardData,
  period,
  selectedMacro,
  selectedTag,
  onToggleMacro,
  onToggleTag,
}: TrendsChartsPanelProps) {
  const [macroMode, setMacroMode] = useState<MacroMetricMode>('heat');
  const [hoveredMacro, setHoveredMacro] = useState<string>('');
  const [tagMode, setTagMode] = useState<TagChartMode>('bar');
  const [showAllTags, setShowAllTags] = useState(false);

  // 切换平台/榜单/赛道时重置悬浮高亮与展开状态
  useEffect(() => {
    setHoveredMacro('');
    setShowAllTags(false);
  }, [boardData.platform, boardData.boardSlug, boardData.categoryKey]);

  // 判断当前榜单热度值属于「真实读数/票数」还是「榜单热度分」
  const isScoreMetric = useMemo(() => {
    const first = boardData.macroCategories[0];
    return Boolean(first && first.heatDisplay.includes('热度分'));
  }, [boardData.macroCategories]);

  // 1. 顶部 KPI 可视化数据（全部从真实在榜数据实时聚合）
  const kpiStats = useMemo(() => {
    const total = Math.max(boardData.totalBooks, 1);
    const hotRate = Math.round((boardData.hotQualifiedCount / total) * 100);
    const fallersCount = boardData.books.filter(
      (b) => b.rankChange !== null && b.rankChange < 0,
    ).length;
    const steadyCount = Math.max(
      0,
      boardData.totalBooks - boardData.risingCount - boardData.newBookCount - fallersCount,
    );

    // 篇幅分布（仅统计具备真实字数的作品；若几乎全为 <30万 新书榜则自动细分为起跑/爬坡/冲刺三档）
    const withWords = boardData.books.filter((b) => b.wordCount > 0);
    const hasWordDist = withWords.length >= Math.max(3, Math.floor(boardData.totalBooks * 0.3));
    const under30wCount = withWords.filter((b) => b.wordCount < 300_000).length;
    const isNewBookBoardWords =
      hasWordDist && withWords.length > 0 && under30wCount / withWords.length >= 0.9;

    const lengthBuckets = hasWordDist
      ? isNewBookBoardWords
        ? [
            {
              key: 'w10',
              label: '<10万起跑',
              count: withWords.filter((b) => b.wordCount < 100_000).length,
              color: '#0ea5e9',
            },
            {
              key: 'w20',
              label: '10-20万',
              count: withWords.filter((b) => b.wordCount >= 100_000 && b.wordCount < 200_000)
                .length,
              color: '#6366f1',
            },
            {
              key: 'w30',
              label: '20万+冲刺',
              count: withWords.filter((b) => b.wordCount >= 200_000).length,
              color: '#f97316',
            },
          ]
        : [
            {
              key: 'new',
              label: '<30万新书',
              count: under30wCount,
              color: '#0ea5e9',
            },
            {
              key: 'mid',
              label: '30-100万',
              count: withWords.filter((b) => b.wordCount >= 300_000 && b.wordCount < 1_000_000)
                .length,
              color: '#6366f1',
            },
            {
              key: 'long',
              label: '百万大作',
              count: withWords.filter((b) => b.wordCount >= 1_000_000).length,
              color: '#f97316',
            },
          ]
      : [
          // 无字数字段的榜单，用 Top10 / 11-30 / 31+ 热度集中度替代
          {
            key: 'top10',
            label: 'Top 10 头部',
            count: boardData.books.filter((b) => b.rank <= 10).length,
            color: '#f97316',
          },
          {
            key: 'mid20',
            label: '11-30 中坚',
            count: boardData.books.filter((b) => b.rank > 10 && b.rank <= 30).length,
            color: '#6366f1',
          },
          {
            key: 'tail',
            label: '31+ 潜力',
            count: boardData.books.filter((b) => b.rank > 30).length,
            color: '#10b981',
          },
        ];

    const bucketSum = Math.max(
      lengthBuckets.reduce((acc, item) => acc + item.count, 0),
      1,
    );

    // 领跑赛道占比
    const totalMacroHeat = Math.max(
      boardData.macroCategories.reduce((acc, c) => acc + c.heatValue, 0),
      1,
    );
    const leadMacro = boardData.macroCategories[0] ?? null;
    const leadMacroShare = leadMacro
      ? Math.round((leadMacro.heatValue / totalMacroHeat) * 100)
      : 0;

    return {
      hotRate,
      fallersCount,
      steadyCount,
      hasWordDist,
      isNewBookBoardWords,
      lengthBuckets,
      bucketSum,
      leadMacro,
      leadMacroShare,
    };
  }, [boardData]);

  // 2. 热门大类对比数据（支持按总热度 / 上榜本数 / 单书均热实时切换排序与比例）
  const macroChartData = useMemo(() => {
    const raw = boardData.macroCategories.slice(0, 6);
    const enriched = raw.map((cat: TrendMacroCategoryDTO, idx: number) => {
      const avgHeat = cat.bookCount > 0 ? cat.heatValue / cat.bookCount : 0;
      const value =
        macroMode === 'heat' ? cat.heatValue : macroMode === 'count' ? cat.bookCount : avgHeat;
      return {
        ...cat,
        avgHeat,
        value,
        color: CHART_PALETTE[idx % CHART_PALETTE.length]!,
      };
    });

    const sorted = [...enriched].sort((a, b) => b.value - a.value);
    const totalValue = Math.max(
      sorted.reduce((acc, item) => acc + item.value, 0),
      1,
    );
    const maxValue = Math.max(...sorted.map((item) => item.value), 1);

    let cursorAngle = 0;
    const items = sorted.map((item) => {
      const share = item.value / totalValue;
      const sharePct = Math.round(share * 100);
      const barPct = Math.max(6, Math.round((item.value / maxValue) * 100));
      const sweep = share * 360;
      const startAngle = cursorAngle;
      const endAngle = cursorAngle + sweep;
      cursorAngle = endAngle;
      const displayValue =
        macroMode === 'heat'
          ? item.heatDisplay.replace(/^热度分\s*/, '') + (isScoreMetric ? '分' : '')
          : macroMode === 'count'
            ? `${item.bookCount}本`
            : `${formatCompactHeat(item.avgHeat, isScoreMetric)}/本`;

      return {
        ...item,
        sharePct,
        barPct,
        startAngle,
        endAngle,
        displayValue,
      };
    });

    const centerTotalText =
      macroMode === 'heat'
        ? formatCompactHeat(
            sorted.reduce((acc, i) => acc + i.heatValue, 0),
            isScoreMetric,
          )
        : macroMode === 'count'
          ? `${boardData.totalBooks}本`
          : formatCompactHeat(
              sorted.reduce((acc, i) => acc + i.heatValue, 0) / Math.max(boardData.totalBooks, 1),
              isScoreMetric,
            );

    return { items, centerTotalText };
  }, [boardData.macroCategories, boardData.totalBooks, isScoreMetric, macroMode]);

  const focusedMacroItem = useMemo(() => {
    const key = hoveredMacro || selectedMacro;
    if (!key) return null;
    return macroChartData.items.find((item) => item.name === key) ?? null;
  }, [hoveredMacro, selectedMacro, macroChartData.items]);

  // 3. 高频爆款元素词图表数据
  const tagChartData = useMemo(() => {
    const tags = boardData.hotTags;
    const maxCount = Math.max(...tags.map((t) => t.count), 1);
    const totalBooks = Math.max(boardData.totalBooks, 1);
    return tags.map((t, idx) => ({
      ...t,
      rank: idx + 1,
      barPct: Math.max(10, Math.round((t.count / maxCount) * 100)),
      coverPct: Math.min(100, Math.round((t.count / totalBooks) * 100)),
      barColor:
        idx === 0
          ? '#f97316'
          : idx === 1
            ? '#4f46e5'
            : idx === 2
              ? '#8b5cf6'
              : '#6366f1',
    }));
  }, [boardData.hotTags, boardData.totalBooks]);

  const visibleTags = showAllTags ? tagChartData : tagChartData.slice(0, 8);

  // 顶部环形进度参数
  const gaugeRadius = 18;
  const gaugeCirc = 2 * Math.PI * gaugeRadius;
  const gaugeOffset = gaugeCirc * (1 - kpiStats.hotRate / 100);

  return (
    <div className="space-y-4">
      {/* 一、顶部可视化仪表带（用图形替代纯文字速评） */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {/* KPI 1：高热达标环形图 */}
        <div className="bg-paper rounded-2xl border border-line shadow-card px-4 py-3 flex items-center gap-3">
          <div className="relative w-12 h-12 shrink-0 flex items-center justify-center">
            <svg viewBox="0 0 44 44" className="w-12 h-12 -rotate-90">
              <circle
                cx="22"
                cy="22"
                r={gaugeRadius}
                fill="none"
                stroke="currentColor"
                strokeWidth="4.5"
                className="text-subtle"
              />
              <circle
                cx="22"
                cy="22"
                r={gaugeRadius}
                fill="none"
                stroke="#f97316"
                strokeWidth="4.5"
                strokeLinecap="round"
                strokeDasharray={gaugeCirc}
                strokeDashoffset={gaugeOffset}
                className="transition-all duration-500"
              />
            </svg>
            <span className="absolute text-[11px] font-bold text-ink tabular-nums">
              {kpiStats.hotRate}%
            </span>
          </div>
          <div className="min-w-0">
            <div className="text-[11px] text-ink-muted flex items-center gap-1">
              <Flame className="w-3 h-3 text-orange-500 shrink-0" />
              <span className="truncate">高热达标率</span>
            </div>
            <div className="text-base font-bold text-ink tabular-nums mt-0.5">
              {boardData.hotQualifiedCount}
              <span className="text-[11px] font-normal text-ink-muted ml-1">
                / {boardData.totalBooks} 本
              </span>
            </div>
            <div className="text-[10.5px] text-ink-muted truncate">
              {PERIOD_LABELS[period]} · {boardData.snapshotDate}
            </div>
          </div>
        </div>

        {/* KPI 2：领跑赛道占比条 */}
        <button
          type="button"
          onClick={() => kpiStats.leadMacro && onToggleMacro(kpiStats.leadMacro.name)}
          className={`text-left bg-paper rounded-2xl border shadow-card px-4 py-3 flex flex-col justify-between transition cursor-pointer ${
            kpiStats.leadMacro && selectedMacro === kpiStats.leadMacro.name
              ? 'border-brand ring-1 ring-brand/25'
              : 'border-line hover:border-brand-border'
          }`}
        >
          <div className="flex items-center justify-between gap-1">
            <span className="text-[11px] text-ink-muted flex items-center gap-1 truncate">
              <Sparkles className="w-3 h-3 text-brand shrink-0" />
              <span>第一热门赛道</span>
            </span>
            <span className="text-[11px] font-bold text-brand tabular-nums shrink-0">
              占 {kpiStats.leadMacroShare}%
            </span>
          </div>
          <div className="flex items-baseline justify-between gap-2 mt-1">
            <span className="text-sm font-bold text-ink truncate">
              {kpiStats.leadMacro?.name || '暂无赛道'}
            </span>
            <span className="text-xs font-semibold text-brand tabular-nums shrink-0">
              {kpiStats.leadMacro?.heatDisplay || '—'}
            </span>
          </div>
          <div className="w-full h-1.5 rounded-full bg-subtle overflow-hidden mt-2">
            <div
              className="h-full rounded-full bg-indigo-500 transition-all duration-500"
              style={{ width: `${Math.max(8, kpiStats.leadMacroShare)}%` }}
            />
          </div>
        </button>

        {/* KPI 3：榜单异动构成条 */}
        <div className="bg-paper rounded-2xl border border-line shadow-card px-4 py-3 flex flex-col justify-between">
          <div className="flex items-center justify-between gap-1">
            <span className="text-[11px] text-ink-muted">榜单异动脉搏</span>
            <span className="text-[10.5px] text-ink-muted tabular-nums">
              {boardData.compareDate
                ? `对比 ${boardData.compareDate.slice(5)}`
                : period !== 'today' && boardData.newBookCount > 0
                  ? `近${period}日新晋`
                  : '首日建档'}
            </span>
          </div>
          <div className="flex items-center gap-3 mt-1 tabular-nums">
            <span className="inline-flex items-center gap-0.5 text-xs font-bold text-emerald-600 dark:text-emerald-400">
              <TrendingUp className="w-3.5 h-3.5" />
              {boardData.risingCount}
            </span>
            <span className="text-xs font-bold text-sky-600 dark:text-sky-400">
              新 {boardData.newBookCount}
            </span>
            <span className="inline-flex items-center gap-0.5 text-xs font-bold text-rose-500 dark:text-rose-400">
              <TrendingDown className="w-3.5 h-3.5" />
              {kpiStats.fallersCount}
            </span>
          </div>
          {/* 分段异动占比条 */}
          <div className="w-full h-1.5 rounded-full bg-subtle overflow-hidden flex mt-2">
            {boardData.risingCount > 0 && (
              <div
                className="h-full bg-emerald-500 transition-all duration-500"
                style={{
                  width: `${(boardData.risingCount / Math.max(boardData.totalBooks, 1)) * 100}%`,
                }}
                title={`飙升 ${boardData.risingCount} 本`}
              />
            )}
            {boardData.newBookCount > 0 && (
              <div
                className="h-full bg-sky-500 transition-all duration-500"
                style={{
                  width: `${(boardData.newBookCount / Math.max(boardData.totalBooks, 1)) * 100}%`,
                }}
                title={`新上榜 ${boardData.newBookCount} 本`}
              />
            )}
            {kpiStats.fallersCount > 0 && (
              <div
                className="h-full bg-rose-400 transition-all duration-500"
                style={{
                  width: `${(kpiStats.fallersCount / Math.max(boardData.totalBooks, 1)) * 100}%`,
                }}
                title={`下滑 ${kpiStats.fallersCount} 本`}
              />
            )}
            {kpiStats.steadyCount > 0 && (
              <div
                className="h-full bg-ink-muted/20"
                style={{
                  width: `${(kpiStats.steadyCount / Math.max(boardData.totalBooks, 1)) * 100}%`,
                }}
                title={`稳定 ${kpiStats.steadyCount} 本`}
              />
            )}
          </div>
        </div>

        {/* KPI 4：篇幅 / 梯队堆叠对比条 */}
        <div className="bg-paper rounded-2xl border border-line shadow-card px-4 py-3 flex flex-col justify-between">
          <div className="flex items-center justify-between gap-1">
            <span className="text-[11px] text-ink-muted">
              {kpiStats.isNewBookBoardWords
                ? '新书字数梯队'
                : kpiStats.hasWordDist
                  ? '在榜篇幅结构'
                  : '榜单梯队结构'}
            </span>
            <span className="text-[10.5px] text-ink-muted tabular-nums">
              {kpiStats.bucketSum}本样本
            </span>
          </div>
          <div className="w-full h-2.5 rounded-full bg-subtle overflow-hidden flex gap-0.5 mt-1.5">
            {kpiStats.lengthBuckets.map((b) =>
              b.count > 0 ? (
                <div
                  key={b.key}
                  className="h-full first:rounded-l-full last:rounded-r-full transition-all duration-500"
                  style={{
                    width: `${(b.count / kpiStats.bucketSum) * 100}%`,
                    backgroundColor: b.color,
                  }}
                  title={`${b.label}：${b.count} 本（${Math.round((b.count / kpiStats.bucketSum) * 100)}%）`}
                />
              ) : null,
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 mt-1.5">
            {kpiStats.lengthBuckets.map((b) => (
              <span
                key={b.key}
                className="inline-flex items-center gap-1 text-[10.5px] text-ink-secondary tabular-nums"
              >
                <span
                  className="w-1.5 h-1.5 rounded-full shrink-0"
                  style={{ backgroundColor: b.color }}
                />
                <span>{b.label}</span>
                <span className="font-semibold text-ink">
                  {Math.round((b.count / kpiStats.bucketSum) * 100)}%
                </span>
              </span>
            ))}
          </div>
        </div>
      </div>

      {/* 二、双核心对比图表：左「大类热度环形图 + 横向对比柱图」 / 右「爆款元素词排行柱图」 */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* 左侧：热门大类热度对比图 */}
        <div className="lg:col-span-7 bg-paper rounded-2xl border border-line shadow-card p-4 flex flex-col gap-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <PieChart className="w-4 h-4 text-brand" />
              <h2 className="text-xs font-semibold text-ink">热门大类热度对比</h2>
              <span className="text-[11px] text-ink-muted hidden sm:inline">点击柱条或扇区筛选</span>
            </div>
            {/* 维度切换：总热度 / 上榜本数 / 单书均热 */}
            <div className="inline-flex items-center p-0.5 rounded-lg bg-subtle border border-line">
              {(
                [
                  { id: 'heat', label: isScoreMetric ? '总热度分' : '总热度' },
                  { id: 'count', label: '上榜本数' },
                  { id: 'avg', label: isScoreMetric ? '单书均分' : '单书均热' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setMacroMode(tab.id)}
                  className={`px-2 py-0.5 text-[11px] rounded-md transition cursor-pointer ${
                    macroMode === tab.id
                      ? 'bg-paper text-brand font-semibold shadow-xs'
                      : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {macroChartData.items.length === 0 ? (
            <div className="text-xs text-ink-muted py-10 text-center">当前榜单暂无大类分布数据</div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-4 items-center flex-1">
              {/* 环形占比图 */}
              <div className="sm:col-span-5 flex flex-col items-center justify-center">
                <div className="relative w-40 h-40">
                  <svg viewBox="0 0 160 160" className="w-full h-full">
                    <circle
                      cx="80"
                      cy="80"
                      r="56"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="22"
                      className="text-subtle"
                    />
                    {macroChartData.items.map((item) => {
                      const isActive =
                        selectedMacro === item.name || hoveredMacro === item.name;
                      const dimmed =
                        Boolean(selectedMacro || hoveredMacro) && !isActive;
                      const sweep = item.endAngle - item.startAngle;
                      const isFullCircle = sweep >= 359.5;
                      const gap = macroChartData.items.length > 1 && sweep > 6 ? 1.2 : 0;
                      return isFullCircle ? (
                        <circle
                          key={item.name}
                          cx="80"
                          cy="80"
                          r="56"
                          fill="none"
                          stroke={item.color.hex}
                          strokeWidth={isActive ? 25 : 22}
                          strokeOpacity={dimmed ? 0.28 : 1}
                          className="transition-all duration-300 cursor-pointer"
                          onMouseEnter={() => setHoveredMacro(item.name)}
                          onMouseLeave={() => setHoveredMacro('')}
                          onClick={() => onToggleMacro(item.name)}
                        >
                          <title>
                            {item.name}：{item.displayValue}（占 {item.sharePct}% · {item.bookCount}
                            本）
                          </title>
                        </circle>
                      ) : (
                        <path
                          key={item.name}
                          d={describeDonutArc(
                            80,
                            80,
                            56,
                            item.startAngle + gap,
                            item.endAngle - gap,
                          )}
                          fill="none"
                          stroke={item.color.hex}
                          strokeWidth={isActive ? 25 : 22}
                          strokeOpacity={dimmed ? 0.28 : 1}
                          className="transition-all duration-300 cursor-pointer"
                          onMouseEnter={() => setHoveredMacro(item.name)}
                          onMouseLeave={() => setHoveredMacro('')}
                          onClick={() => onToggleMacro(item.name)}
                        >
                          <title>
                            {item.name}：{item.displayValue}（占 {item.sharePct}% · {item.bookCount}
                            本）
                          </title>
                        </path>
                      );
                    })}
                  </svg>
                  {/* 中心读数 */}
                  <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none px-4 text-center">
                    <span className="text-[10.5px] text-ink-muted truncate max-w-[84px]">
                      {focusedMacroItem
                        ? focusedMacroItem.name
                        : macroMode === 'heat'
                          ? '榜单总热度'
                          : macroMode === 'count'
                            ? '在榜总数'
                            : '大盘均热'}
                    </span>
                    <span className="text-base font-bold text-ink tabular-nums leading-tight mt-0.5">
                      {focusedMacroItem
                        ? `${focusedMacroItem.sharePct}%`
                        : macroChartData.centerTotalText}
                    </span>
                    <span className="text-[10px] text-brand font-medium tabular-nums mt-0.5 truncate max-w-[88px]">
                      {focusedMacroItem
                        ? focusedMacroItem.displayValue
                        : `${macroChartData.items.length} 大核心赛道`}
                    </span>
                  </div>
                </div>
              </div>

              {/* 横向对比柱状图 */}
              <div className="sm:col-span-7 space-y-2.5">
                {macroChartData.items.map((item, idx) => {
                  const isActive = selectedMacro === item.name;
                  const dimmed = Boolean(selectedMacro) && !isActive;
                  return (
                    <button
                      key={item.name}
                      type="button"
                      onMouseEnter={() => setHoveredMacro(item.name)}
                      onMouseLeave={() => setHoveredMacro('')}
                      onClick={() => onToggleMacro(item.name)}
                      className={`w-full text-left rounded-xl px-3 py-2 border transition cursor-pointer ${
                        isActive
                          ? 'bg-brand-soft/80 border-brand'
                          : 'bg-surface/70 border-transparent hover:border-line-strong hover:bg-surface'
                      } ${dimmed ? 'opacity-55 hover:opacity-100' : ''}`}
                    >
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className="w-2.5 h-2.5 rounded-sm shrink-0"
                            style={{ backgroundColor: item.color.hex }}
                          />
                          <span className="font-semibold text-ink truncate">
                            {idx + 1}. {item.name}
                          </span>
                          <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-paper border border-line text-ink-muted truncate hidden sm:inline">
                            领跑：{item.leadSubCategory}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0 tabular-nums">
                          <span className="text-[11px] text-ink-muted">{item.bookCount}本</span>
                          <span className="font-bold text-ink">{item.displayValue}</span>
                          <span className="text-[11px] font-semibold w-8 text-right text-ink-secondary">
                            {item.sharePct}%
                          </span>
                        </div>
                      </div>
                      {/* 比例柱条 */}
                      <div className="w-full h-2 rounded-full bg-subtle overflow-hidden mt-1.5">
                        <div
                          className="h-full rounded-full transition-all duration-500"
                          style={{
                            width: `${item.barPct}%`,
                            backgroundColor: item.color.hex,
                          }}
                        />
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* 右侧：高频爆款元素词对比图 */}
        <div className="lg:col-span-5 bg-paper rounded-2xl border border-line shadow-card p-4 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <BarChart3 className="w-4 h-4 text-orange-500" />
              <h2 className="text-xs font-semibold text-ink">高频爆款元素词排行</h2>
            </div>
            <div className="inline-flex items-center p-0.5 rounded-lg bg-subtle border border-line">
              <button
                type="button"
                onClick={() => setTagMode('bar')}
                className={`px-2 py-0.5 text-[11px] rounded-md transition cursor-pointer ${
                  tagMode === 'bar'
                    ? 'bg-paper text-brand font-semibold shadow-xs'
                    : 'text-ink-secondary hover:text-ink'
                }`}
              >
                柱图排行
              </button>
              <button
                type="button"
                onClick={() => setTagMode('matrix')}
                className={`px-2 py-0.5 text-[11px] rounded-md transition cursor-pointer ${
                  tagMode === 'matrix'
                    ? 'bg-paper text-brand font-semibold shadow-xs'
                    : 'text-ink-secondary hover:text-ink'
                }`}
              >
                热度词墙
              </button>
            </div>
          </div>

          {tagChartData.length === 0 ? (
            <div className="text-xs text-ink-muted py-10 text-center">当前榜单暂无足够元素词样本</div>
          ) : tagMode === 'bar' ? (
            <div className="flex-1 flex flex-col justify-between gap-1.5">
              <div className="space-y-1.5">
                {visibleTags.map((t) => {
                  const active = selectedTag === t.tag;
                  const dimmed = Boolean(selectedTag) && !active;
                  return (
                    <button
                      key={t.tag}
                      type="button"
                      onClick={() => onToggleTag(t.tag)}
                      className={`w-full group flex items-center gap-2.5 px-2 py-1 rounded-lg border transition cursor-pointer ${
                        active
                          ? 'bg-brand-soft border-brand'
                          : 'border-transparent hover:bg-surface'
                      } ${dimmed ? 'opacity-50 hover:opacity-100' : ''}`}
                    >
                      {/* 排名标 */}
                      <span
                        className={`w-4 h-4 rounded text-[10px] font-bold flex items-center justify-center shrink-0 tabular-nums ${
                          t.rank === 1
                            ? 'bg-orange-500 text-white'
                            : t.rank === 2
                              ? 'bg-indigo-600 text-white'
                              : t.rank === 3
                                ? 'bg-violet-500 text-white'
                                : 'bg-subtle text-ink-muted'
                        }`}
                      >
                        {t.rank}
                      </span>

                      {/* 元素词 */}
                      <span className="text-xs font-medium text-ink w-16 text-left truncate shrink-0">
                        {t.tag}
                      </span>

                      {/* 横向比例柱 */}
                      <div className="flex-1 h-2.5 rounded-full bg-subtle overflow-hidden">
                        <div
                          className="h-full rounded-full transition-all duration-500"
                          style={{
                            width: `${t.barPct}%`,
                            backgroundColor: active ? '#4f46e5' : t.barColor,
                            opacity: t.rank <= 3 || active ? 1 : 0.72,
                          }}
                        />
                      </div>

                      {/* 数量与占比 */}
                      <span className="text-[11px] tabular-nums text-right shrink-0 w-16">
                        <strong className="text-ink">{t.count}本</strong>
                        <span className="text-ink-muted ml-1">{t.coverPct}%</span>
                      </span>
                    </button>
                  );
                })}
              </div>

              {tagChartData.length > 8 && (
                <button
                  type="button"
                  onClick={() => setShowAllTags((v) => !v)}
                  className="text-[11px] text-brand hover:underline self-center pt-1 cursor-pointer"
                >
                  {showAllTags
                    ? '收起至 Top 8'
                    : `展开全部 ${tagChartData.length} 个元素词`}
                </button>
              )}
            </div>
          ) : (
            /* 热度分层词墙（按频次分级大小与色彩深浅） */
            <div className="flex flex-wrap items-center gap-2 py-1 content-start flex-1">
              {tagChartData.map((t) => {
                const active = selectedTag === t.tag;
                const tier =
                  t.barPct >= 80 ? 'hot' : t.barPct >= 50 ? 'warm' : 'normal';
                return (
                  <button
                    key={t.tag}
                    type="button"
                    onClick={() => onToggleTag(t.tag)}
                    className={`rounded-xl border transition cursor-pointer tabular-nums flex items-center gap-1.5 ${
                      active
                        ? 'bg-brand-solid text-on-brand border-brand-solid shadow-xs'
                        : tier === 'hot'
                          ? 'bg-orange-500/12 border-orange-500/35 text-orange-700 dark:text-orange-300 font-semibold hover:border-orange-500'
                          : tier === 'warm'
                            ? 'bg-indigo-500/10 border-indigo-500/30 text-indigo-700 dark:text-indigo-300 font-medium hover:border-indigo-500'
                            : 'bg-surface border-line text-ink-secondary hover:border-brand-border hover:text-ink'
                    } ${
                      tier === 'hot'
                        ? 'px-3 py-1.5 text-sm'
                        : tier === 'warm'
                          ? 'px-2.5 py-1 text-xs'
                          : 'px-2 py-1 text-[11px]'
                    }`}
                  >
                    <span>{t.tag}</span>
                    <span className={`text-[10.5px] ${active ? 'opacity-90' : 'opacity-75'}`}>
                      {t.count}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
