'use client';

import {
  Children,
  isValidElement,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type SelectHTMLAttributes
} from 'react';
import { createPortal } from 'react-dom';

type OptionChild = ReactElement<{
  value?: string | number;
  children?: ReactNode;
  disabled?: boolean;
}>;

export type SelectProps = Omit<
  SelectHTMLAttributes<HTMLSelectElement>,
  'onChange' | 'size'
> & {
  onChange?: (event: { target: { value: string } }) => void;
  className?: string;
};

function readOptions(children: ReactNode) {
  const options: { value: string; label: string; disabled?: boolean }[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    if (child.type !== 'option') return;
    const el = child as OptionChild;
    const value = String(el.props.value ?? '');
    const label = String(el.props.children ?? value);
    options.push({ value, label, disabled: el.props.disabled });
  });
  return options;
}

/** Themed dropdown — open menu uses Mockora surfaces via portal (not OS chrome). */
export function Select({
  value,
  defaultValue,
  onChange,
  children,
  className,
  disabled,
  id,
  name,
  title,
  'aria-label': ariaLabel
}: SelectProps) {
  const options = useMemo(() => readOptions(children), [children]);
  const isControlled = value !== undefined;
  const [internal, setInternal] = useState(String(defaultValue ?? ''));
  const current = isControlled ? String(value) : internal;
  const [open, setOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const listId = useId();

  const selected = options.find((o) => o.value === current) ?? options[0];

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const maxH = Math.min(280, window.innerHeight - rect.bottom - 12);
    const openUp = maxH < 120 && rect.top > window.innerHeight - rect.bottom;
    setMenuStyle({
      position: 'fixed',
      left: rect.left,
      width: Math.max(rect.width, 140),
      top: openUp ? undefined : rect.bottom + 4,
      bottom: openUp ? window.innerHeight - rect.top + 4 : undefined,
      maxHeight: openUp
        ? Math.min(280, rect.top - 12)
        : Math.max(maxH, 140)
    });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (rootRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onScroll = () => setOpen(false);
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onScroll);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onScroll);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open]);

  function choose(next: string) {
    if (!isControlled) setInternal(next);
    onChange?.({ target: { value: next } });
    setOpen(false);
  }

  const menu =
    open && !disabled && typeof document !== 'undefined'
      ? createPortal(
          <ul
            ref={menuRef}
            id={listId}
            className="theme-select-menu"
            role="listbox"
            style={menuStyle}
          >
            {options.map((opt) => (
              <li key={`${opt.value}::${opt.label}`} role="presentation">
                <button
                  type="button"
                  role="option"
                  aria-selected={opt.value === current}
                  disabled={opt.disabled}
                  className={`theme-select-option ${opt.value === current ? 'selected' : ''}`}
                  onClick={() => choose(opt.value)}
                >
                  {opt.label}
                </button>
              </li>
            ))}
          </ul>,
          document.body
        )
      : null;

  return (
    <div
      ref={rootRef}
      className={`theme-select ${open ? 'open' : ''} ${disabled ? 'disabled' : ''} ${className ?? ''}`}
    >
      <select
        id={id}
        name={name}
        value={current}
        disabled={disabled}
        tabIndex={-1}
        aria-hidden
        className="theme-select-native"
        onChange={(e) => choose(e.target.value)}
      >
        {children}
      </select>
      <button
        ref={triggerRef}
        type="button"
        className="theme-select-trigger"
        disabled={disabled}
        title={title}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="theme-select-value">{selected?.label ?? '—'}</span>
        <span className="theme-select-chevron" aria-hidden />
      </button>
      {menu}
    </div>
  );
}
