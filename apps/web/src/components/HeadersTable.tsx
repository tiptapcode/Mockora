'use client';

import { headerProblem, type HeaderKV } from '@mockora/shared';
import { Fragment } from 'react';
import { useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { suggestHeaderNames } from '../lib/header-names';

/** HT-2: rows that count as headers (the tab shows this number). */
export function countHeaders(headers: readonly HeaderKV[]) {
  return headers.filter((h) => h.key.trim() && h.enabled !== false).length;
}

type Field = 'key' | 'value' | 'description';

/**
 * HT-2: headers as a table: enabled checkbox, Key (with standard-name
 * autocomplete), Value, Description and a delete button per row. There is
 * always one empty row at the bottom; typing in it adds a header. Unchecked
 * rows are saved but not sent.
 */
export function HeadersTable(props: {
  headers: HeaderKV[];
  onChange: (headers: HeaderKV[]) => void;
  label?: string;
  /** Header names for the key autocomplete (defaults to the standard list). */
  names?: readonly string[];
  /** M4: a row the server refused (400 invalid_header), shown under that row. */
  serverError?: { index: number; message: string } | null;
}) {
  const { headers, onChange } = props;
  const label = props.label ?? 'Headers';
  const uid = useId();
  const [suggestRow, setSuggestRow] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const keyRefs = useRef<Array<HTMLInputElement | null>>([]);
  const rows = [...headers, { key: '', value: '' } as HeaderKV];
  const draftIndex = headers.length;

  function update(index: number, patch: Partial<HeaderKV>) {
    if (index === draftIndex) {
      onChange([...headers, { key: '', value: '', ...patch }]);
      return;
    }
    onChange(headers.map((h, i) => (i === index ? { ...h, ...patch } : h)));
  }

  function remove(index: number) {
    onChange(headers.filter((_, i) => i !== index));
    setSuggestRow(null);
    // keep keyboard users in the table
    window.requestAnimationFrame(() => keyRefs.current[Math.min(index, headers.length - 1)]?.focus());
  }

  function setEnabled(index: number, enabled: boolean) {
    if (index === draftIndex) return;
    onChange(
      headers.map((h, i) => {
        if (i !== index) return h;
        const next = { ...h };
        if (enabled) delete next.enabled;
        else next.enabled = false;
        return next;
      })
    );
  }

  /** M4: why a row cannot be sent (checked as you type, and the server's answer). */
  function problemOf(index: number): string | null {
    if (index === draftIndex) return null;
    if (props.serverError && props.serverError.index === index) return props.serverError.message;
    const h = headers[index];
    return h ? headerProblem(h) : null;
  }

  const suggestions = suggestRow === null ? [] : suggestHeaderNames(rows[suggestRow]?.key ?? '', 8, props.names);

  function pickSuggestion(index: number, name: string) {
    update(index, { key: name });
    setSuggestRow(null);
  }

  function onKeyKeyDown(e: ReactKeyboardEvent<HTMLInputElement>, index: number) {
    const open = suggestRow === index && suggestions.length > 0;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) {
        setSuggestRow(index);
        setActive(0);
      } else setActive((a) => (a + 1) % suggestions.length);
    } else if (e.key === 'ArrowUp' && open) {
      e.preventDefault();
      setActive((a) => (a - 1 + suggestions.length) % suggestions.length);
    } else if (e.key === 'Enter' && open) {
      e.preventDefault();
      pickSuggestion(index, suggestions[active] ?? suggestions[0]!);
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      e.stopPropagation();
      setSuggestRow(null);
    } else if (e.key === 'Tab') {
      setSuggestRow(null);
    }
  }

  function cell(index: number, field: Field, placeholder: string) {
    const row = rows[index]!;
    const disabled = row.enabled === false;
    const listId = `${uid}-names-${index}`;
    const isKey = field === 'key';
    const open = isKey && suggestRow === index && suggestions.length > 0;
    const invalid = field !== 'description' && Boolean(problemOf(index));
    return (
      <td className={`headers-cell is-${field}`}>
        <input
          ref={
            isKey
              ? (el) => {
                  keyRefs.current[index] = el;
                }
              : undefined
          }
          className="headers-input"
          value={field === 'description' ? row.description ?? '' : row[field]}
          placeholder={placeholder}
          aria-label={`${label} row ${index + 1} ${field}`}
          data-row={index}
          data-field={field}
          spellCheck={false}
          autoComplete="off"
          aria-disabled={disabled || undefined}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? `${uid}-problem-${index}` : undefined}
          {...(isKey
            ? {
                role: 'combobox',
                'aria-autocomplete': 'list' as const,
                'aria-expanded': open,
                'aria-controls': open ? listId : undefined,
                'aria-activedescendant': open ? `${listId}-${active}` : undefined,
                onFocus: () => {
                  setSuggestRow(index);
                  setActive(0);
                },
                onBlur: () => window.setTimeout(() => setSuggestRow((r) => (r === index ? null : r)), 120),
                onKeyDown: (e: ReactKeyboardEvent<HTMLInputElement>) => onKeyKeyDown(e, index)
              }
            : {})}
          onChange={(e) => {
            if (isKey) {
              setSuggestRow(index);
              setActive(0);
            }
            update(index, field === 'description' ? { description: e.target.value } : { [field]: e.target.value });
          }}
        />
        {open ? (
          <ul className="headers-suggest" role="listbox" id={listId} aria-label="Header names">
            {suggestions.map((name, i) => (
              <li
                key={name}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={i === active ? 'is-active' : undefined}
                onMouseDown={(e) => {
                  e.preventDefault(); // keep focus in the input
                  pickSuggestion(index, name);
                }}
              >
                {name}
              </li>
            ))}
          </ul>
        ) : null}
      </td>
    );
  }

  return (
    <table className="headers-table" aria-label={label}>
      <thead>
        <tr>
          <th scope="col" className="headers-check">
            <span className="sr-only">Send</span>
          </th>
          <th scope="col">Key</th>
          <th scope="col">Value</th>
          <th scope="col">Description</th>
          <th scope="col" className="headers-actions">
            <span className="sr-only">Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) => {
          const draft = i === draftIndex;
          const problem = problemOf(i);
          return (
            <Fragment key={i}>
            <tr className={`${draft ? 'is-draft' : ''}${row.enabled === false ? ' is-disabled' : ''}${problem ? ' is-invalid' : ''}`}>
              <td className="headers-check">
                {draft ? null : (
                  <input
                    type="checkbox"
                    checked={row.enabled !== false}
                    aria-label={`Send ${row.key || `row ${i + 1}`}`}
                    onChange={(e) => setEnabled(i, e.target.checked)}
                  />
                )}
              </td>
              {cell(i, 'key', 'Key')}
              {cell(i, 'value', 'Value')}
              {cell(i, 'description', 'Description')}
              <td className="headers-actions">
                {draft ? null : (
                  <button
                    type="button"
                    className="btn ghost sm headers-delete"
                    aria-label={`Delete ${row.key || `row ${i + 1}`}`}
                    onClick={() => remove(i)}
                  >
                    ×
                  </button>
                )}
              </td>
            </tr>
            {problem ? (
              <tr className="headers-problem">
                <td />
                <td colSpan={4} id={`${uid}-problem-${i}`} role="alert" className="field-error">
                  {problem}
                </td>
              </tr>
            ) : null}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}
