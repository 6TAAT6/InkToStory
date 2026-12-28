import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  Edit3,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  SKILL_CATEGORIES,
  classifySkillSlot,
  type SkillDTO,
  type SkillScope,
} from '@luobi/shared';
import { apiFetch, isAbortError } from '../lib/api';
import {
  getViewCache,
  getViewCacheToken,
  isViewCacheTokenValid,
  setViewCache,
} from '../lib/view-cache';
import { useAuth } from '../stores/auth';
import { DialogModal, type DialogConfig } from '../components/DialogModal';
import { ModalPortal } from '../components/ModalPortal';

const PREFERRED_CATEGORY_ORDER = SKILL_CATEGORIES;

export function SkillsPage() {
  const { user } = useAuth();
  const cachedSkills = getViewCache<SkillDTO[]>('skills:all', 120_000);
  const [skills, setSkills] = useState<SkillDTO[]>(() => cachedSkills ?? []);
  const [loading, setLoading] = useState(() => !cachedSkills);
  const [activeCategory, setActiveCategory] = useState<string>('全部');
  const [searchQuery, setSearchQuery] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<SkillDTO | null>(null);
  const [scope, setScope] = useState<SkillScope>('personal');
  const [name, setName] = useState('');
  const [category, setCategory] = useState('正文写作');
  const [description, setDescription] = useState('');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [viewingSkillId, setViewingSkillId] = useState<string | null>(null);
  const detailScrollRef = useRef<HTMLDivElement | null>(null);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [dialog, setDialog] = useState<DialogConfig | null>(null);

  const loadAbortRef = useRef<AbortController | null>(null);
  const loadSeqRef = useRef(0);

  const loadSkills = useCallback(async (silent = false) => {
    const reqToken = getViewCacheToken();
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const mySeq = ++loadSeqRef.current;
    if (!silent) setLoading(true);
    try {
      const res = await apiFetch<{ skills: SkillDTO[] }>('/api/skills', {
        signal: controller.signal,
      });
      if (
        controller.signal.aborted ||
        loadSeqRef.current !== mySeq ||
        !isViewCacheTokenValid(reqToken)
      ) {
        return;
      }
      setSkills(res.skills);
      setViewCache('skills:all', res.skills, reqToken);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted || !isViewCacheTokenValid(reqToken)) {
        return;
      }
    } finally {
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
      }
      if (
        !silent &&
        !controller.signal.aborted &&
        loadSeqRef.current === mySeq &&
        isViewCacheTokenValid(reqToken)
      ) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadSkills(Boolean(getViewCache<SkillDTO[]>('skills:all', 120_000)));
    return () => {
      loadAbortRef.current?.abort();
    };
  }, [loadSkills]);

  const viewingSkill = useMemo(
    () => (viewingSkillId ? skills.find((s) => s.id === viewingSkillId) ?? null : null),
    [skills, viewingSkillId],
  );

  // 打开技能详情页或编辑弹窗时锁定底层列表滚动，并支持按 Esc 快捷关闭
  useEffect(() => {
    if (!viewingSkill && !modalOpen) return;
    if (viewingSkill) {
      setCopiedPrompt(false);
      if (detailScrollRef.current) {
        detailScrollRef.current.scrollTop = 0;
      }
    }
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || dialog) return;
      if (modalOpen) {
        if (!saving) setModalOpen(false);
        return;
      }
      if (viewingSkill) {
        setViewingSkillId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [viewingSkill, modalOpen, saving, dialog]);

  async function handleCopyPrompt(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 1800);
    } catch {
      // 忽略剪贴板受限异常
    }
  }

  function openCreate(defaultScope: SkillScope) {
    setEditing(null);
    setScope(defaultScope);
    setName('');
    setCategory('正文写作');
    setDescription('');
    setSystemPrompt('');
    setError('');
    setModalOpen(true);
  }

  function openEdit(sk: SkillDTO) {
    setEditing(sk);
    setScope(sk.scope);
    setName(sk.name);
    setCategory(sk.category);
    setDescription(sk.description);
    setSystemPrompt(sk.systemPrompt);
    setError('');
    setModalOpen(true);
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      if (editing) {
        await apiFetch(`/api/skills/${editing.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ name, category, description, systemPrompt }),
        });
      } else {
        await apiFetch('/api/skills', {
          method: 'POST',
          body: JSON.stringify({ scope, name, category, description, systemPrompt }),
        });
      }
      setModalOpen(false);
      void loadSkills();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }

  function requestDelete(sk: SkillDTO) {
    setDialog({
      mode: 'confirm',
      danger: true,
      title: `删除技能「${sk.name}」？`,
      description: '删除后该技能将不再出现在小豹写作技能列表中，此操作不可恢复。',
      confirmLabel: '确认删除',
      onConfirm: async () => {
        await apiFetch(`/api/skills/${sk.id}`, { method: 'DELETE' });
        if (viewingSkillId === sk.id) {
          setViewingSkillId(null);
        }
        void loadSkills();
      },
    });
  }

  const publicSkills = useMemo(() => skills.filter((s) => s.scope === 'public'), [skills]);
  const personalSkills = useMemo(() => skills.filter((s) => s.scope === 'personal'), [skills]);

  const publicCategories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const sk of publicSkills) {
      counts.set(sk.category, (counts.get(sk.category) ?? 0) + 1);
    }
    const ordered: Array<{ name: string; count: number }> = [];
    for (const cat of PREFERRED_CATEGORY_ORDER) {
      const c = counts.get(cat);
      if (c) {
        ordered.push({ name: cat, count: c });
        counts.delete(cat);
      }
    }
    for (const [name, count] of counts.entries()) {
      ordered.push({ name, count });
    }
    return ordered;
  }, [publicSkills]);

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const matchesQuery = useCallback(
    (sk: SkillDTO) => {
      if (!normalizedQuery) return true;
      return (
        sk.name.toLowerCase().includes(normalizedQuery) ||
        sk.category.toLowerCase().includes(normalizedQuery) ||
        sk.description.toLowerCase().includes(normalizedQuery) ||
        sk.systemPrompt.toLowerCase().includes(normalizedQuery)
      );
    },
    [normalizedQuery],
  );

  const filteredPublicSkills = useMemo(
    () =>
      publicSkills.filter(
        (sk) =>
          (activeCategory === '全部' || sk.category === activeCategory) && matchesQuery(sk),
      ),
    [publicSkills, activeCategory, matchesQuery],
  );

  const filteredPersonalSkills = useMemo(
    () => personalSkills.filter(matchesQuery),
    [personalSkills, matchesQuery],
  );

  const renderCard = (sk: SkillDTO, canManage: boolean, badgeClass: string) => {
    return (
      <div
        key={sk.id}
        role="button"
        tabIndex={0}
        onClick={() => setViewingSkillId(sk.id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setViewingSkillId(sk.id);
          }
        }}
        className="bg-paper rounded-xl border border-line hover:border-brand-border shadow-card p-4 flex flex-col justify-between gap-3 transition cursor-pointer group text-left"
      >
        <div>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <span className={`text-[10.5px] px-2 py-0.5 rounded font-medium ${badgeClass}`}>
                {sk.category}
              </span>
              <h3 className="text-sm font-semibold text-ink mt-1.5 group-hover:text-brand transition">
                {sk.name}
              </h3>
            </div>
            {canManage && (
              <div className="flex gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  onClick={() => openEdit(sk)}
                  className="p-1 text-ink-muted hover:text-brand cursor-pointer"
                  title="编辑技能"
                >
                  <Edit3 className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => requestDelete(sk)}
                  className="p-1 text-ink-muted hover:text-red-500 cursor-pointer"
                  title="删除技能"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
          <p className="text-xs text-ink-secondary mt-1.5 line-clamp-2 min-h-[2rem]">
            {sk.description || '暂无简介'}
          </p>
        </div>

        <div className="bg-surface border border-line/70 rounded-lg p-3 space-y-2">
          <p className="text-xs text-ink-secondary leading-relaxed whitespace-pre-wrap break-words line-clamp-3 min-h-[3.6rem]">
            {sk.systemPrompt}
          </p>
          <div className="flex items-center justify-between pt-0.5">
            <span className="text-[11px] text-brand group-hover:underline">查看完整详情</span>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="flex-1 p-6 sm:p-7 max-w-[1280px] w-full mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[20px] font-semibold tracking-tight text-ink flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-ai-accent" />
            <span>技能库</span>
          </h1>
        </div>

        <div className="flex gap-2">
          {user?.role === 'admin' && (
            <button
              type="button"
              onClick={() => openCreate('public')}
              className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-paper border border-line hover:border-brand-border hover:text-brand text-ink-secondary flex items-center gap-1.5 transition cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5 text-brand" />
              <span>新建公共技能</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => openCreate('personal')}
            className="px-4 py-1.5 text-xs font-medium rounded-lg bg-brand-solid hover:bg-brand-solid-hover text-on-brand flex items-center gap-1.5 shadow-xs transition cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>新建个人技能</span>
          </button>
        </div>
      </div>

      {loading ? (
        <div className="text-xs text-ink-muted py-8 text-center">加载技能中...</div>
      ) : (
        <>
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-ink-secondary tabular-nums">
                公共写作技能（{filteredPublicSkills.length}
                {filteredPublicSkills.length !== publicSkills.length
                  ? ` / ${publicSkills.length}`
                  : ''}
                ）
              </h2>
              <div className="relative w-full sm:w-64">
                <Search className="w-3.5 h-3.5 text-ink-muted absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索技能名称、分类或关键词..."
                  className="w-full pl-8 pr-7 py-1.5 text-xs bg-paper border border-line-strong rounded-lg text-ink placeholder:text-ink-muted focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    aria-label="清空搜索"
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-ink-muted hover:text-ink cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>

            {publicCategories.length > 1 && (
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => setActiveCategory('全部')}
                  className={`px-3 py-1 text-xs rounded-lg border transition cursor-pointer tabular-nums ${
                    activeCategory === '全部'
                      ? 'bg-brand-soft border-brand-border text-brand font-medium'
                      : 'bg-paper border-line text-ink-secondary hover:border-brand-border hover:text-ink'
                  }`}
                >
                  全部（{publicSkills.length}）
                </button>
                {publicCategories.map((cat) => (
                  <button
                    key={cat.name}
                    type="button"
                    onClick={() => setActiveCategory(cat.name)}
                    className={`px-3 py-1 text-xs rounded-lg border transition cursor-pointer tabular-nums ${
                      activeCategory === cat.name
                        ? 'bg-brand-soft border-brand-border text-brand font-medium'
                        : 'bg-paper border-line text-ink-secondary hover:border-brand-border hover:text-ink'
                    }`}
                  >
                    {cat.name}（{cat.count}）
                  </button>
                ))}
              </div>
            )}

            {filteredPublicSkills.length === 0 ? (
              <div className="bg-surface rounded-xl border border-dashed border-line-strong py-10 text-center text-xs text-ink-muted space-y-2">
                <div>没有找到匹配的公共写作技能。</div>
                {(activeCategory !== '全部' || searchQuery) && (
                  <button
                    type="button"
                    onClick={() => {
                      setActiveCategory('全部');
                      setSearchQuery('');
                    }}
                    className="text-brand hover:underline cursor-pointer"
                  >
                    重置筛选条件
                  </button>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {filteredPublicSkills.map((sk) =>
                  renderCard(sk, user?.role === 'admin', 'bg-brand-soft text-brand'),
                )}
              </div>
            )}
          </section>

          <section className="space-y-3">
            <h2 className="text-sm font-semibold text-ink-secondary tabular-nums">
              我的个人技能（{filteredPersonalSkills.length}
              {filteredPersonalSkills.length !== personalSkills.length
                ? ` / ${personalSkills.length}`
                : ''}
              ）
            </h2>
            {personalSkills.length === 0 ? (
              <div className="bg-surface rounded-xl border border-dashed border-line-strong py-10 text-center text-xs text-ink-muted">
                暂无个人技能
              </div>
            ) : filteredPersonalSkills.length === 0 ? (
              <div className="bg-surface rounded-xl border border-dashed border-line-strong py-8 text-center text-xs text-ink-muted">
                个人技能中暂无匹配“{searchQuery}”的结果。
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {filteredPersonalSkills.map((sk) =>
                  renderCard(sk, true, 'bg-amber-500/12 text-amber-700 dark:text-amber-300'),
                )}
              </div>
            )}
          </section>
        </>
      )}

      {viewingSkill && (
        <ModalPortal>
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`技能详情：${viewingSkill.name}`}
            className="luobi-backdrop-enter fixed inset-0 z-40 bg-app text-ink flex flex-col overflow-hidden"
          >
          <header className="sticky top-0 z-10 h-14 shrink-0 bg-surface/95 backdrop-blur border-b border-line px-4 sm:px-6 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <button
                type="button"
                onClick={() => setViewingSkillId(null)}
                className="px-2.5 py-1.5 rounded-lg text-xs text-ink-secondary hover:text-ink hover:bg-subtle/80 inline-flex items-center gap-1.5 transition cursor-pointer shrink-0"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>返回列表</span>
              </button>
              <span className="hidden sm:inline-block h-4 w-px bg-line shrink-0" />
              <span
                className={`hidden sm:inline-block text-[10.5px] px-2 py-0.5 rounded font-medium shrink-0 ${
                  viewingSkill.scope === 'public'
                    ? 'bg-brand-soft text-brand'
                    : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                }`}
              >
                {viewingSkill.category}
              </span>
              <h2 className="text-sm font-semibold text-ink truncate">{viewingSkill.name}</h2>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {(viewingSkill.scope === 'personal' || user?.role === 'admin') && (
                <>
                  <button
                    type="button"
                    onClick={() => openEdit(viewingSkill)}
                    className="px-3 py-1.5 rounded-lg text-xs border border-line bg-paper hover:border-brand-border text-ink-secondary hover:text-brand inline-flex items-center gap-1.5 transition cursor-pointer"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">编辑</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => requestDelete(viewingSkill)}
                    className="px-3 py-1.5 rounded-lg text-xs border border-line bg-paper hover:border-red-500/40 text-ink-secondary hover:text-red-500 inline-flex items-center gap-1.5 transition cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">删除</span>
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => setViewingSkillId(null)}
                className="px-3 py-1.5 rounded-lg text-xs font-medium bg-subtle hover:bg-line text-ink inline-flex items-center gap-1 transition cursor-pointer"
                title="关闭详情（Esc）"
              >
                <X className="w-3.5 h-3.5" />
                <span>关闭</span>
              </button>
            </div>
          </header>

          <div ref={detailScrollRef} className="flex-1 overflow-y-auto">
            <article className="max-w-3xl mx-auto px-5 sm:px-8 py-6 sm:py-8 space-y-5">
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`text-[11px] px-2.5 py-0.5 rounded-md font-medium ${
                      viewingSkill.scope === 'public'
                        ? 'bg-brand-soft text-brand'
                        : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                    }`}
                  >
                    {viewingSkill.category}
                  </span>
                  <span className="text-[11px] px-2 py-0.5 rounded-md bg-subtle text-ink-muted">
                    {viewingSkill.scope === 'public' ? '公共技能' : '个人技能'}
                  </span>
                </div>
                <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-ink">
                  {viewingSkill.name}
                </h1>
                {viewingSkill.description && (
                  <p className="text-sm text-ink-secondary leading-relaxed">
                    {viewingSkill.description}
                  </p>
                )}
              </div>

              <section className="bg-paper rounded-2xl border border-line shadow-card overflow-hidden">
                <div className="px-5 py-3 bg-surface/70 border-b border-line flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-ink-secondary">
                    给小豹的完整写作要求
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopyPrompt(viewingSkill.systemPrompt)}
                    className="px-2.5 py-1 rounded-lg text-xs text-ink-secondary hover:text-brand hover:bg-brand-soft/60 inline-flex items-center gap-1.5 transition cursor-pointer"
                  >
                    {copiedPrompt ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                        <span className="text-emerald-600 dark:text-emerald-400">已复制</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>复制全文</span>
                      </>
                    )}
                  </button>
                </div>
                <div className="p-5 sm:p-7">
                  <div className="text-[13.5px] text-ink leading-7 whitespace-pre-wrap break-words">
                    {viewingSkill.systemPrompt}
                  </div>
                </div>
              </section>
            </article>
          </div>
        </div>
        </ModalPortal>
      )}

      {modalOpen && (
        <ModalPortal>
          <div
            role="dialog"
            aria-modal="true"
            aria-label={editing ? '编辑技能' : scope === 'public' ? '新建公共技能' : '新建个人技能'}
            className="luobi-backdrop-enter fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
            onClick={() => !saving && setModalOpen(false)}
          >
            <div
              className="luobi-modal-enter bg-paper text-ink rounded-2xl border border-line shadow-2xl w-full max-w-xl max-h-[90vh] flex flex-col overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between px-6 py-4 border-b border-line shrink-0">
                <h3 className="text-base font-semibold">
                  {editing ? '编辑技能' : scope === 'public' ? '新建公共技能' : '新建个人技能'}
                </h3>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setModalOpen(false)}
                  className="text-ink-muted hover:text-ink cursor-pointer disabled:opacity-50"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
              <form onSubmit={handleSave} className="flex flex-col flex-1 min-h-0">
                <div className="p-6 overflow-y-auto space-y-3.5 flex-1">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-ink-secondary mb-1">技能名称</label>
                  <input
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="例如：灵墨生花 · 古风权谋"
                    className="w-full px-3 py-2 text-xs bg-surface border border-line-strong rounded-lg text-ink placeholder:text-ink-muted focus:bg-paper focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15"
                  />
                </div>
                <div>
                  <label className="block text-xs text-ink-secondary mb-1">分类</label>
                  <input
                    type="text"
                    required
                    list="skill-category-suggestions"
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    placeholder="正文写作 / 润色去AI味 / 审稿与拆文"
                    className="w-full px-3 py-2 text-xs bg-surface border border-line-strong rounded-lg text-ink placeholder:text-ink-muted focus:bg-paper focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15"
                  />
                  <datalist id="skill-category-suggestions">
                    {PREFERRED_CATEGORY_ORDER.map((cat) => (
                      <option key={cat} value={cat} />
                    ))}
                  </datalist>
                  <p className="text-[11px] text-ink-muted mt-1">
                    小豹底部将归入「
                    {classifySkillSlot(category) === 'writing' ? '正文写作要求' : '写作风格'}」
                  </p>
                </div>
              </div>
              <div>
                <label className="block text-xs text-ink-secondary mb-1">简短说明</label>
                <input
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="一句话说明这个技能适合什么时候用"
                  className="w-full px-3 py-2 text-xs bg-surface border border-line-strong rounded-lg text-ink placeholder:text-ink-muted focus:bg-paper focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15"
                />
              </div>
              <div>
                <label className="block text-xs text-ink-secondary mb-1">给小豹的写作要求</label>
                <textarea
                  required
                  rows={8}
                  value={systemPrompt}
                  onChange={(e) => setSystemPrompt(e.target.value)}
                  placeholder="例如：保持古风克制语调、多写动作与神态少写心理总结、不要输出开场白..."
                  className="w-full px-3 py-2 text-xs bg-surface border border-line-strong rounded-lg text-ink placeholder:text-ink-muted focus:bg-paper focus:outline-none focus:border-brand focus:ring-2 focus:ring-brand/15 leading-relaxed"
                />
              </div>
                  {error && (
                    <div className="text-xs text-red-600 dark:text-red-300 bg-red-500/10 border border-red-500/25 rounded-lg px-3 py-2">
                      {error}
                    </div>
                  )}
                </div>
                <div className="flex justify-end gap-2 px-6 py-4 border-t border-line bg-surface/60 shrink-0">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => setModalOpen(false)}
                    className="px-4 py-2 text-xs rounded-lg border border-line-strong text-ink-secondary hover:bg-subtle cursor-pointer disabled:opacity-50"
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    disabled={saving}
                    className="px-5 py-2 text-xs font-medium rounded-lg bg-brand-solid text-on-brand hover:bg-brand-solid-hover disabled:opacity-50 transition cursor-pointer"
                  >
                    {saving ? '保存中...' : '保存技能'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </ModalPortal>
      )}

      <DialogModal config={dialog} onClose={() => setDialog(null)} />
    </div>
  );
}
