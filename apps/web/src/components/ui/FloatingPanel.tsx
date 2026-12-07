'use client';

import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { placeMenu, type MenuPlacement } from './menu-position';

/**
 * Issue 4: a dropdown opened from a button, rendered in a portal on <body>
 * so no scrolling panel clips it. It opens under the button, flips above
 * or to the other side when it would overflow, and re-measures when
 * `measureKey` changes (e.g. a nested list expands).
 */
export function FloatingPanel(props: {
  anchorRef: RefObject<HTMLElement | null>;
  className: string;
  role?: string;
  label?: string;
  measureKey?: unknown;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [place, setPlace] = useState<MenuPlacement | null>(null);
  const { anchorRef, measureKey } = props;

  useLayoutEffect(() => {
    const measure = () => {
      const el = ref.current;
      const anchor = anchorRef.current;
      if (!el || !anchor) return;
      const a = anchor.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      const width = Math.max(r.width, el.scrollWidth);
      // align the panel's right edge with the button, like the old dropdown
      setPlace(
        placeMenu({
          x: a.right - width,
          y: a.bottom + 2,
          width,
          height: Math.max(r.height, el.scrollHeight),
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          flipAboveY: a.top - 2
        })
      );
    };
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [anchorRef, measureKey]);

  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      ref={ref}
      className={`${props.className} floating-panel`}
      role={props.role}
      aria-label={props.label}
      style={
        place
          ? { left: place.left, top: place.top, maxHeight: place.maxHeight, maxWidth: place.maxWidth }
          : { left: 0, top: 0, visibility: 'hidden' }
      }
    >
      {props.children}
    </div>,
    document.body
  );
}
