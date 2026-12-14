import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  /** 仅用于触发按钮上的精简展示文案；未传时沿用 label */
  triggerLabel?: string;
  description?: string;
  badge?: string;
  group?: string;
}

interface CustomSelectProps<T extends string = string> {
  value: T;
  options: SelectOption<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  placeholder?: string;
  title?: string;
  ariaLabel?: string;
  active?: boolean;
  activeTone?: 'brand' | 'ai';
  prefix?: React.ReactNode;
  placement?: 'auto' | 'up' | 'down';
  align?: 'left' | 'right';
  variant?: 'default' | 'compact' | 'ghost' | 'link' | 'pill';
  className?: string;
  minMenuWidth?: number;
  maxMenuWidth?: number;
}

interface MenuCoords {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
  direction: 'up' | 'down';
}

let closeActiveSelect: (() => void) | null = null;

export function CustomSelect<T extends string = string>({
  value,
  options,
  onChange,
  disabled = false,
  placeholder = '请选择',
  title,
  ariaLabel,
  active = false,
  activeTone = 'brand',
  prefix,
  placement = 'auto',
  align = 'left',
  variant = 'default',
  className = '',
  minMenuWidth,
  maxMenuWidth = 340,
}: CustomSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const selectedIndex = options.findIndex((o) => o.value === value);
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : null;

  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;

    const desiredWidth = Math.max(rect.width, minMenuWidth ?? 0);
    const width = Math.min(Math.max(desiredWidth, 120), Math.min(maxMenuWidth, vw - margin * 2));

    let left = align === 'right' ? rect.right - width : rect.left;
    left = Math.max(margin, Math.min(left, vw - width - margin));

    const spaceAbove = rect.top - 12;
    const spaceBelow = vh - rect.bottom - 12;
    const estimatedHeight = Math.min(300, Math.max(48, options.length * 36 + 14));

    const openUp =
      placement === 'up' ||
      (placement === 'auto' && spaceBelow < estimatedHeight && spaceAbove > spaceBelow);

    if (openUp) {
      setCoords({
        left,
        bottom: vh - rect.top + 6,
        width,
        maxHeight: Math.min(300, Math.max(110, spaceAbove)),
        direction: 'up',
      });
    } else {
      setCoords({
        left,
        top: rect.bottom + 6,
        width,
        maxHeight: Math.min(300, Math.max(110, spaceBelow)),
        direction: 'down',
      });
    }
  }, [align, maxMenuWidth, minMenuWidth, options.length, placement]);

  const closeSelf = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    if (closeActiveSelect && closeActiveSelect !== closeSelf) {
      closeActiveSelect();
    }
    closeActiveSelect = closeSelf;
    return () => {
      if (closeActiveSelect === closeSelf) {
        closeActiveSelect = null;
      }
    };
  }, [open, closeSelf]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    setHighlightedIndex(selectedIndex >= 0 ? selectedIndex : 0);
  }, [open, updatePosition, selectedIndex]);

  useEffect(() => {
    if (!open) return;

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };

    const onScroll = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      setOpen(false);
    };

    const onResize = () => updatePosition();

    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  // 展开时将当前选中项滚入菜单视野
  useEffect(() => {
    if (!open || !menuRef.current || selectedIndex < 0) return;
    const activeItem = menuRef.current.querySelector<HTMLElement>('[data-selected="true"]');
    activeItem?.scrollIntoView({ block: 'nearest' });
  }, [open, coords, selectedIndex]);

  function handleKeyDown(e: React.KeyboardEvent<HTMLButtonElement>) {
    if (disabled) return;
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlightedIndex((prev) => (options.length > 0 ? (prev + 1) % options.length : -1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlightedIndex((prev) =>
        options.length > 0 ? (prev - 1 + options.length) % options.length : -1,
      );
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const picked = options[highlightedIndex];
      if (picked) {
        onChange(picked.value);
        setOpen(false);
      }
    }
  }

  const triggerVariantCls =
    variant === 'pill'
      ? active
        ? activeTone === 'ai'
          ? 'h-6 px-2 text-[11px] rounded-md bg-ai-soft text-ai-accent font-medium hover:brightness-[0.97] dark:hover:brightness-110'
          : 'h-6 px-2 text-[11px] rounded-md bg-brand-soft text-brand font-medium hover:brightness-[0.97] dark:hover:brightness-110'
        : 'h-6 px-2 text-[11px] rounded-md bg-subtle/65 text-ink-secondary hover:bg-subtle hover:text-ink'
      : variant === 'compact'
        ? active
          ? 'px-2.5 py-1 text-[11px] rounded-lg border border-brand-border bg-brand-soft text-brand font-medium hover:border-brand'
          : 'px-2.5 py-1 text-[11px] rounded-lg border border-line bg-surface text-ink-secondary hover:border-brand-border hover:text-ink'
        : variant === 'ghost'
          ? 'px-2 py-1 text-xs rounded-md bg-transparent text-ink-secondary hover:bg-subtle hover:text-ink'
          : variant === 'link'
            ? 'px-1.5 py-0.5 text-[11px] rounded-md bg-transparent text-brand hover:bg-brand-soft'
            : 'px-3 py-2 text-xs rounded-lg border border-line-strong bg-surface text-ink hover:border-brand-border focus:bg-paper';

  const openRingCls =
    open && variant === 'pill'
      ? activeTone === 'ai'
        ? 'ring-1 ring-ai-accent/40'
        : 'ring-1 ring-brand/40'
      : open && variant === 'ghost'
        ? 'bg-subtle text-ink'
        : open && variant !== 'link'
          ? 'border-brand ring-2 ring-brand/15 bg-paper text-ink'
          : '';

  const chevronCls =
    variant === 'pill' || variant === 'ghost'
      ? `w-3 h-3 shrink-0 transition-transform duration-150 ${
          open
            ? 'rotate-180 text-brand'
            : active
              ? activeTone === 'ai'
                ? 'text-ai-accent/70'
                : 'text-brand/70'
              : 'text-ink-muted/80'
        }`
      : `w-3.5 h-3.5 shrink-0 transition-transform duration-150 ${
          open ? 'rotate-180 text-brand' : active ? 'text-brand/75' : 'text-ink-muted'
        }`;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="listbox"
        disabled={disabled}
        title={title || selectedOption?.label || placeholder}
        onClick={() => !disabled && setOpen((v) => !v)}
        onKeyDown={handleKeyDown}
        className={`inline-flex items-center justify-between ${variant === 'pill' ? 'gap-1' : 'gap-1.5'} min-w-0 text-left transition cursor-pointer focus:outline-none disabled:opacity-45 disabled:cursor-not-allowed ${triggerVariantCls} ${openRingCls} ${className}`}
      >
        <span className="inline-flex items-center gap-1 min-w-0">
          {prefix && <span className="shrink-0 flex items-center">{prefix}</span>}
          <span className="truncate">
            {selectedOption ? (selectedOption.triggerLabel ?? selectedOption.label) : placeholder}
          </span>
        </span>
        <ChevronDown className={chevronCls} />
      </button>

      {open &&
        coords &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            style={{
              position: 'fixed',
              left: `${coords.left}px`,
              top: coords.top !== undefined ? `${coords.top}px` : undefined,
              bottom: coords.bottom !== undefined ? `${coords.bottom}px` : undefined,
              width: `${coords.width}px`,
              maxHeight: `${coords.maxHeight}px`,
            }}
            className="luobi-popover-enter z-[70] overflow-y-auto rounded-xl border border-line bg-paper text-ink shadow-popover p-1.5 space-y-0.5"
          >
            {options.length === 0 ? (
              <div className="px-3 py-2.5 text-xs text-center text-ink-muted">暂无可选项</div>
            ) : (
              options.map((opt, idx) => {
                const isSelected = opt.value === value;
                const isHighlighted = idx === highlightedIndex;
                const prevGroup = idx > 0 ? options[idx - 1]?.group : undefined;
                const showGroupHeader = Boolean(opt.group && opt.group !== prevGroup);
                return (
                  <React.Fragment key={`${opt.value}-${idx}`}>
                    {showGroupHeader && (
                      <div className="px-2.5 pt-2 pb-1 text-[10px] font-semibold tracking-wide text-ink-muted border-t border-line/70 first:border-t-0 first:pt-1">
                        {opt.group}
                      </div>
                    )}
                    <button
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      data-selected={isSelected ? 'true' : undefined}
                      onMouseEnter={() => setHighlightedIndex(idx)}
                      onClick={() => {
                        onChange(opt.value);
                        setOpen(false);
                        triggerRef.current?.focus();
                      }}
                      className={`w-full px-2.5 py-2 rounded-lg text-left flex items-center justify-between gap-2 text-xs transition cursor-pointer ${
                        isSelected
                          ? 'bg-brand-soft text-brand font-medium'
                          : isHighlighted
                            ? 'bg-subtle text-ink'
                            : 'text-ink-secondary hover:bg-subtle/80 hover:text-ink'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="truncate">{opt.label}</span>
                          {opt.badge && (
                            <span
                              className={`text-[10px] px-1.5 py-0.5 rounded shrink-0 ${
                                isSelected
                                  ? 'bg-paper/80 text-brand'
                                  : 'bg-subtle text-ink-muted'
                              }`}
                            >
                              {opt.badge}
                            </span>
                          )}
                        </div>
                        {opt.description && (
                          <div className="text-[10.5px] text-ink-muted truncate mt-0.5 font-normal">
                            {opt.description}
                          </div>
                        )}
                      </div>
                      {isSelected && <Check className="w-3.5 h-3.5 text-brand shrink-0" />}
                    </button>
                  </React.Fragment>
                );
              })
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
