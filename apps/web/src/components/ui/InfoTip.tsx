'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

/**
 * TT-1: a small "i" button with an accessible tooltip. Opens on hover and on
 * keyboard focus, closes on Escape, blur or mouse leave. The text stays in the
 * DOM (aria-describedby) so screen readers read it without opening it.
 * U9: a click pins it open so it can be read; another click unpins it, and Escape
 * or a click outside closes it. Enter and Space only ever open (pin) it: once pinned,
 * pressing them again leaves it open, so a stray Enter cannot snap it shut.
 */
export function InfoTip(props: {
  /** What the tip is about, e.g. "Traffic modes" (button label: "About …"). */
  label: string;
  children: ReactNode;
  testId?: string;
  align?: 'start' | 'end';
}) {
  const id = useId();
  const [peek, setPeek] = useState(false);
  const [pinned, setPinned] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const open = peek || pinned;

  useEffect(() => {
    if (!pinned) return;
    const onDown = (e: Event) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setPinned(false);
        setPeek(false);
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('mousedown', onDown);
    };
  }, [pinned]);

  return (
    <span
      ref={wrapRef}
      className={`info-tip${open ? ' is-open' : ''}${pinned ? ' is-pinned' : ''}${props.align === 'end' ? ' align-end' : ''}`}
      onMouseEnter={() => setPeek(true)}
      onMouseLeave={() => setPeek(false)}
    >
      <button
        type="button"
        className="info-tip-trigger"
        aria-label={`About ${props.label}`}
        aria-describedby={id}
        aria-expanded={open}
        aria-pressed={pinned}
        onFocus={() => setPeek(true)}
        onBlur={() => setPeek(false)}
        // The mouse toggles. Closing also clears the hover/focus peek, or a tip pinned by
        // the mouse would stay open. Enter and Space never reach here as a click: they are
        // handled below (open-only), so they cannot toggle a pinned tip shut.
        onClick={() => {
          if (pinned) {
            setPinned(false);
            setPeek(false);
          } else setPinned(true);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && open) {
            e.stopPropagation();
            setPinned(false);
            setPeek(false);
          } else if (e.key === 'Enter' || e.key === ' ') {
            // preventDefault stops the click the browser would make from Enter (on keydown)
            // and from Space (on keyup, see below); the tip opens, and stays open if it was.
            e.preventDefault();
            setPinned(true);
          }
        }}
        onKeyUp={(e) => {
          if (e.key === ' ') e.preventDefault();
        }}
      >
        <span aria-hidden="true">i</span>
      </button>
      <span role="tooltip" id={id} className="info-tip-bubble" data-testid={props.testId}>
        {props.children}
      </span>
    </span>
  );
}

/** A field label with its info tip beside it (kept outside the <label>). */
export function FieldLabel(props: { children: ReactNode; tip?: ReactNode; tipLabel?: string; testId?: string }) {
  return (
    <div className="field-label-row">
      <label>{props.children}</label>
      {props.tip ? (
        <InfoTip label={props.tipLabel ?? String(props.children)} testId={props.testId}>
          {props.tip}
        </InfoTip>
      ) : null}
    </div>
  );
}
