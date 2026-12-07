'use client';

import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';

/** Body class while any splitter is being dragged: keeps the cursor and blocks text selection. */
export const RESIZING_COL = 'is-resizing-col';
export const RESIZING_ROW = 'is-resizing-row';

export type SplitterOrientation = 'vertical' | 'horizontal';

/**
 * The one drag handle behind every resizable panel in the studio: the left
 * panel, the right panel and the Logs / output split.
 *
 * `orientation` is the separator's own: a vertical separator sits between
 * side-by-side panels and drags along x, a horizontal one sits between
 * stacked panels and drags along y. `value` is the size of the panel being
 * resized. `invert` says that moving the pointer toward the start (left or
 * up) makes that panel bigger, as for a panel on the right.
 *
 * Pointer drag, arrow keys (Shift for a bigger step), Home / End and a
 * double-click (reset) all go through `onChange` / `onReset`; the caller
 * clamps. It is a `role="separator"` with `aria-valuenow`.
 */
export function Splitter(props: {
  orientation: SplitterOrientation;
  value: number;
  min: number;
  max: number;
  label: string;
  onChange: (value: number) => void;
  onReset: () => void;
  invert?: boolean;
  step?: number;
  bigStep?: number;
  className?: string;
  /** Called before a drag or key press changes anything, e.g. to measure an automatic size. */
  onStart?: () => void;
  /** Enter key, for callers that want one (the left panel toggles). */
  onEnter?: () => void;
}) {
  const { orientation, onChange } = props;
  const vertical = orientation === 'vertical';
  const sign = props.invert ? -1 : 1;
  const drag = useRef<{ start: number; startValue: number } | null>(null);
  const bodyClass = vertical ? RESIZING_COL : RESIZING_ROW;

  const at = (e: { clientX: number; clientY: number }) => (vertical ? e.clientX : e.clientY);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    props.onStart?.();
    drag.current = { start: at(e), startValue: props.value };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    document.body.classList.add(bodyClass);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    onChange(drag.current.startValue + sign * (at(e) - drag.current.start));
  };
  const end = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    document.body.classList.remove(bodyClass);
  };
  useEffect(() => () => document.body.classList.remove(bodyClass), [bodyClass]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? (props.bigStep ?? 48) : (props.step ?? 16);
    const [less, more] = vertical ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
    // arrows move the boundary: "more" is right or down
    const keys: Record<string, () => void> = {
      [less]: () => onChange(props.value - sign * step),
      [more]: () => onChange(props.value + sign * step),
      Home: () => onChange(props.min),
      End: () => onChange(props.max),
      ...(props.onEnter ? { Enter: props.onEnter } : {})
    };
    const run = keys[e.key];
    if (!run) return;
    e.preventDefault();
    props.onStart?.();
    run();
  };

  return (
    <div
      className={props.className}
      role="separator"
      aria-orientation={orientation}
      aria-label={props.label}
      aria-valuenow={props.value}
      aria-valuemin={props.min}
      aria-valuemax={props.max}
      tabIndex={0}
      title="Drag to resize, double-click to reset"
      data-splitter={orientation}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={props.onReset}
      onKeyDown={onKeyDown}
    />
  );
}
