'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { placeMenu, type MenuPlacement } from './menu-position';

export type ContextMenuItem = {
  id: string;
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  /** Shown as a tooltip (e.g. why an item is disabled). */
  hint?: string;
};

/**
 * SH-4: a small menu at a screen position, opened by right-click or by a
 * row's ⋯ button. Escape or a click outside closes it; arrow keys move
 * between items; the first item takes focus when it opens.
 *
 * Issue 4: it renders in a portal on <body> (no sidebar overflow or
 * transform can clip it), sizes to its longest label, and is measured
 * before it shows so it flips and shifts to stay inside the viewport.
 */
export function ContextMenu(props: {
  label: string;
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const { onClose } = props;

  useEffect(() => {
    const onPointer = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);

  const move = (delta: 1 | -1) => {
    const buttons = [...(ref.current?.querySelectorAll<HTMLButtonElement>('button:not([disabled])') ?? [])];
    if (!buttons.length) return;
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[(i + delta + buttons.length) % buttons.length]?.focus();
  };

  const [place, setPlace] = useState<MenuPlacement | null>(null);
  const { x, y } = props;
  const count = props.items.length;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setPlace(
      placeMenu({
        x,
        y,
        width: Math.max(rect.width, el.scrollWidth),
        height: Math.max(rect.height, el.scrollHeight),
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight
      })
    );
  }, [x, y, count]);

  // focus once placed (a hidden menu cannot take focus)
  const placed = place !== null;
  useEffect(() => {
    if (!placed) return;
    ref.current?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus();
  }, [placed]);

  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      ref={ref}
      className="context-menu"
      role="menu"
      aria-label={props.label}
      style={
        place
          ? { left: place.left, top: place.top, maxHeight: place.maxHeight, maxWidth: place.maxWidth }
          : { left: x, top: y, visibility: 'hidden' }
      }
      // a click inside the portal must not reach the row it was opened from
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          move(1);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          move(-1);
        }
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {props.items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="menuitem"
          className={`chrome-menu-item${item.danger ? ' danger' : ''}`}
          disabled={item.disabled}
          title={item.hint}
          data-menu-item={item.id}
          onClick={() => {
            props.onClose();
            item.onSelect();
          }}
        >
          {item.label}
        </button>
      ))}
    </div>,
    document.body
  );
}
