'use client';

import {
  BODY_FORMAT_LABELS,
  type BodyFormat,
  type HeaderKV,
  type RouteResponse
} from '@mockora/shared';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode
} from 'react';
import {
  beautifyBody,
  canBeautify,
  canPreview,
  contentTypeOffer,
  monacoLanguageFor,
  validateBody,
  withContentType,
  type BodyIssue,
  type ContentTypeOffer,
  type EditorLanguage
} from '../lib/body-format';
import { InfoTip } from './ui/InfoTip';
import { countHeaders } from './HeadersTable';

/** Picker order (BF-2): the structured formats, a divider, then Raw. */
const STRUCTURED: BodyFormat[] = ['json', 'xml', 'html', 'yaml', 'javascript'];
const MENU_ORDER: BodyFormat[] = [...STRUCTURED, 'raw'];

const FORMAT_GLYPH: Record<BodyFormat, string> = {
  json: '{ }',
  xml: '</>',
  html: '<>',
  yaml: '≡',
  javascript: 'JS',
  raw: '¶'
};

export type BodyEditorProps = {
  value: string;
  onChange: (value: string) => void;
  language: EditorLanguage;
  height?: number | string;
};

export type ResponseBodyPatch = Partial<Pick<RouteResponse, 'body' | 'bodyFormat' | 'headers'>>;

function issueText(issue: BodyIssue) {
  const where = issue.line ? `Line ${issue.line}${issue.column ? `, column ${issue.column}` : ''}: ` : '';
  return `${where}${issue.message}`;
}

function FormatGlyph({ format }: { format: BodyFormat }) {
  return (
    <span className={`body-format-glyph is-${format}`} aria-hidden="true">
      {FORMAT_GLYPH[format]}
    </span>
  );
}

/**
 * BF-2..BF-4: Body / Headers tabs for a static response. The Body tab has the
 * format picker, Beautify, Preview and inline (non-blocking) validation;
 * picking a format offers to set Content-Type, never overwriting it silently.
 */
export function ResponseBodyEditor(props: {
  body: string;
  bodyFormat: BodyFormat;
  headers: HeaderKV[];
  onChange: (patch: ResponseBodyPatch) => void;
  /** The headers editor shown under the Headers tab. */
  headersEditor: ReactNode;
  /** Code editor (Monaco in the Studio; a textarea in tests). */
  Editor: ComponentType<BodyEditorProps>;
  hint?: ReactNode;
}) {
  const { body, bodyFormat: format, headers, onChange, Editor } = props;
  const uid = useId();
  const [tab, setTab] = useState<'body' | 'headers'>('body');
  const [menuOpen, setMenuOpen] = useState(false);
  const [preview, setPreview] = useState(false);
  const [offer, setOffer] = useState<ContentTypeOffer | null>(null);
  const [beautifyIssue, setBeautifyIssue] = useState<BodyIssue | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const issue = useMemo(() => validateBody(format, body), [format, body]);
  const headerCount = countHeaders(headers);
  const previewable = canPreview(format);
  const showPreview = preview && previewable;

  // An accepted or hand-made header fix retires the offer.
  useEffect(() => {
    if (offer && !contentTypeOffer(headers, format)) setOffer(null);
  }, [headers, format, offer]);

  useEffect(() => setBeautifyIssue(null), [body, format]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointer = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    const current = Math.max(0, MENU_ORDER.indexOf(format));
    itemRefs.current[current]?.focus();
    return () => document.removeEventListener('mousedown', onPointer);
  }, [menuOpen, format]);

  function closeMenu(focusTrigger: boolean) {
    setMenuOpen(false);
    if (focusTrigger) triggerRef.current?.focus();
  }

  function pick(next: BodyFormat) {
    closeMenu(true);
    if (next !== format) onChange({ bodyFormat: next });
    setOffer(contentTypeOffer(headers, next));
  }

  function onMenuKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    const items = itemRefs.current.filter(Boolean) as HTMLButtonElement[];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = (at + 1) % items.length;
    else if (e.key === 'ArrowUp') next = (at - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
      return;
    } else if (e.key === 'Tab') {
      closeMenu(false);
      return;
    }
    if (next >= 0) {
      e.preventDefault();
      items[next]?.focus();
    }
  }

  function onTabKeyDown(e: ReactKeyboardEvent<HTMLButtonElement>) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const next =
      e.key === 'Home' ? 'body' : e.key === 'End' ? 'headers' : tab === 'body' ? 'headers' : 'body';
    setTab(next);
    tabRefs.current[next === 'body' ? 0 : 1]?.focus();
  }

  function beautify() {
    const r = beautifyBody(format, body);
    if (r.ok) {
      setBeautifyIssue(null);
      if (r.text !== body) onChange({ body: r.text });
    } else {
      setBeautifyIssue(r.issue);
    }
  }

  function acceptOffer() {
    if (!offer) return;
    onChange({ headers: withContentType(headers, offer.suggested) });
    setOffer(null);
  }

  const label = BODY_FORMAT_LABELS[format];
  const bodyTabId = `${uid}-tab-body`;
  const headersTabId = `${uid}-tab-headers`;
  const panelId = `${uid}-panel`;
  const menuId = `${uid}-format-menu`;

  return (
    <div className="body-editor">
      <div className="tabs" role="tablist" aria-label="Response content">
        {(['body', 'headers'] as const).map((id, i) => (
          <button
            key={id}
            ref={(el) => {
              tabRefs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={id === 'body' ? bodyTabId : headersTabId}
            aria-selected={tab === id}
            aria-controls={panelId}
            tabIndex={tab === id ? 0 : -1}
            className={`tab ${tab === id ? 'active' : ''}`}
            onClick={() => setTab(id)}
            onKeyDown={onTabKeyDown}
          >
            {id === 'body' ? 'Body' : (
              <>
                Headers{' '}
                <span className="tab-count" aria-label={`${headerCount} sent`}>
                  {headerCount}
                </span>
              </>
            )}
          </button>
        ))}
      </div>

      <div
        role="tabpanel"
        id={panelId}
        aria-labelledby={tab === 'body' ? bodyTabId : headersTabId}
        className="body-editor-panel"
      >
        {tab === 'headers' ? (
          props.headersEditor
        ) : (
          <>
            <div className="body-toolbar">
              <div className="body-format-menu" ref={menuRef}>
                <button
                  ref={triggerRef}
                  type="button"
                  className="btn ghost sm body-format-trigger"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  aria-controls={menuOpen ? menuId : undefined}
                  aria-label={`Body format: ${label}`}
                  onClick={() => setMenuOpen((v) => !v)}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                      e.preventDefault();
                      setMenuOpen(true);
                    }
                  }}
                >
                  <FormatGlyph format={format} />
                  <span>{label}</span>
                  <span className="body-format-chevron" aria-hidden="true">
                    ▾
                  </span>
                </button>
                {menuOpen ? (
                  <div
                    id={menuId}
                    className="route-add-panel body-format-panel"
                    role="menu"
                    aria-label="Body format"
                    onKeyDown={onMenuKeyDown}
                  >
                    {MENU_ORDER.map((f, i) => (
                      <div key={f} role="none">
                        {f === 'raw' ? <div className="body-format-divider" role="separator" /> : null}
                        <button
                          ref={(el) => {
                            itemRefs.current[i] = el;
                          }}
                          type="button"
                          role="menuitemradio"
                          aria-checked={f === format}
                          tabIndex={-1}
                          data-format={f}
                          className="chrome-menu-item body-format-item"
                          onClick={() => pick(f)}
                        >
                          <FormatGlyph format={f} />
                          <span className="body-format-item-label">{BODY_FORMAT_LABELS[f]}</span>
                          <span className="body-format-check" aria-hidden="true">
                            {f === format ? '✓' : ''}
                          </span>
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
              <button
                type="button"
                className="btn ghost sm"
                disabled={!canBeautify(format) || showPreview}
                title={canBeautify(format) ? 'Re-indent the body' : `Beautify is not available for ${label}`}
                onClick={beautify}
              >
                Beautify
              </button>
              <button
                type="button"
                className="btn ghost sm body-preview-toggle"
                aria-pressed={showPreview}
                disabled={!previewable}
                title={previewable ? 'Preview the body' : `Preview is not available for ${label}`}
                onClick={() => setPreview((v) => !v)}
              >
                <span aria-hidden="true">▶</span> Preview
              </button>
              {props.hint ? <InfoTip label="body templating">{props.hint}</InfoTip> : null}
            </div>

            {offer ? (
              <div className="body-ct-offer" role="status">
                <span>
                  {offer.kind === 'add' ? (
                    <>No Content-Type header. Add <code>Content-Type: {offer.suggested}</code>?</>
                  ) : (
                    <>
                      Content-Type is <code>{offer.current}</code>. Change it to{' '}
                      <code>{offer.suggested}</code>?
                    </>
                  )}
                </span>
                <button type="button" className="btn sm" onClick={acceptOffer}>
                  {offer.kind === 'add' ? 'Add header' : 'Change header'}
                </button>
                <button type="button" className="btn ghost sm" onClick={() => setOffer(null)}>
                  Keep current
                </button>
              </div>
            ) : null}

            {showPreview ? (
              <BodyPreview format={format} body={body} />
            ) : (
              <Editor
                value={body}
                language={monacoLanguageFor(format)}
                height={220}
                onChange={(value) => onChange({ body: value })}
              />
            )}

            {issue || beautifyIssue ? (
              <p className="body-issue" role="status" aria-live="polite" data-body-issue>
                {issueText((beautifyIssue ?? issue)!)}
                <span className="muted"> {beautifyIssue ? 'Fix it to beautify.' : 'You can still save.'}</span>
              </p>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * BF-3 preview: HTML renders in a fully sandboxed iframe (no scripts, no
 * same-origin, no forms or popups); JSON, XML and YAML show pretty, read-only.
 * Template tags are shown as typed, not rendered.
 */
export function BodyPreview({ format, body }: { format: BodyFormat; body: string }) {
  if (format === 'html') {
    return (
      <iframe
        className="body-preview-frame"
        title="HTML preview"
        sandbox=""
        referrerPolicy="no-referrer"
        srcDoc={body}
      />
    );
  }
  const r = beautifyBody(format, body);
  return (
    <pre
      className="body-preview-code"
      tabIndex={0}
      role="region"
      aria-label={`${BODY_FORMAT_LABELS[format]} preview (read-only)`}
      data-preview-format={format}
    >
      {r.ok ? r.text : body}
    </pre>
  );
}
