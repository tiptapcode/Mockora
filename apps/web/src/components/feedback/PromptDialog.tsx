'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode
} from 'react';

export type PromptField = {
  name: string;
  label: string;
  placeholder?: string;
  defaultValue?: string;
  required?: boolean;
  /** password | text */
  type?: 'text' | 'password';
  /** Hint under the field */
  hint?: string;
  /** DE-1: client-side length cap (the server checks too). */
  maxLength?: number;
};

/** DE-1: field name -> message; `_form` for a problem with no field. */
export type PromptFieldErrors = Record<string, string>;

export type PromptOptions = {
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  fields: PromptField[];
  /**
   * DE-1: run the action while the dialog stays open. Return field errors to
   * show them inline (the dialog stays open), or nothing to close it.
   */
  submit?: (values: Record<string, string>) => Promise<PromptFieldErrors | void | null | undefined>;
};

type PromptResult = Record<string, string> | null;

type PromptContextValue = {
  prompt: (options: PromptOptions) => Promise<PromptResult>;
};

const PromptContext = createContext<PromptContextValue | null>(null);

type Pending = PromptOptions & {
  resolve: (value: PromptResult) => void;
};

export function PromptProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<Pending | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<PromptFieldErrors>({});
  const [submitting, setSubmitting] = useState(false);
  const firstInputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const descId = useId();

  const prompt = useCallback((options: PromptOptions) => {
    return new Promise<PromptResult>((resolve) => {
      const initial: Record<string, string> = {};
      for (const field of options.fields) {
        initial[field.name] = field.defaultValue ?? '';
      }
      setValues(initial);
      setErrors({});
      setSubmitting(false);
      setPending({ ...options, resolve });
    });
  }, []);

  const close = useCallback((value: PromptResult) => {
    setPending((current) => {
      current?.resolve(value);
      return null;
    });
  }, []);

  useEffect(() => {
    if (!pending) return;
    // Focus after paint so the themed dialog is visible
    const id = window.requestAnimationFrame(() => {
      firstInputRef.current?.focus();
      firstInputRef.current?.select();
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close(null);
      }
    };
    document.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.cancelAnimationFrame(id);
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, [pending, close]);

  const value = useMemo(() => ({ prompt }), [prompt]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!pending || submitting) return;
    const local: PromptFieldErrors = {};
    for (const field of pending.fields) {
      const v = values[field.name]?.trim() ?? '';
      if (field.required && !v) local[field.name] = `${field.label} is required`;
      else if (field.maxLength && v.length > field.maxLength) local[field.name] = `${field.label} must be at most ${field.maxLength} characters`;
    }
    if (Object.keys(local).length) {
      setErrors(local);
      firstInputRef.current?.focus();
      return;
    }
    const cleaned: Record<string, string> = {};
    for (const field of pending.fields) {
      cleaned[field.name] = (values[field.name] ?? '').trim();
    }
    if (pending.submit) {
      setSubmitting(true);
      try {
        const problems = await pending.submit(cleaned);
        if (problems && Object.keys(problems).length) {
          setErrors(problems);
          return;
        }
      } catch (err) {
        setErrors({ _form: err instanceof Error ? err.message : 'Something went wrong' });
        return;
      } finally {
        setSubmitting(false);
      }
    }
    close(cleaned);
  }

  return (
    <PromptContext.Provider value={value}>
      {children}
      {pending ? (
        <div className="confirm-root" role="presentation">
          <button
            type="button"
            className="confirm-backdrop"
            aria-label="Dismiss dialog"
            onClick={() => close(null)}
          />
          <form
            className="confirm-dialog prompt-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={pending.description ? descId : undefined}
            onSubmit={onSubmit}
          >
            <h2 id={titleId} className="confirm-title">
              {pending.title}
            </h2>
            {pending.description ? (
              <p id={descId} className="confirm-desc">
                {pending.description}
              </p>
            ) : null}
            <div className="prompt-fields">
              {pending.fields.map((field, index) => (
                <label key={field.name} className="field">
                  <span>{field.label}</span>
                  <input
                    ref={index === 0 ? firstInputRef : undefined}
                    type={field.type ?? 'text'}
                    name={field.name}
                    value={values[field.name] ?? ''}
                    placeholder={field.placeholder}
                    required={field.required}
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={field.maxLength}
                    aria-invalid={errors[field.name] ? true : undefined}
                    aria-describedby={errors[field.name] ? `${titleId}-${field.name}-error` : undefined}
                    onChange={(e) => {
                      setValues((prev) => ({
                        ...prev,
                        [field.name]: e.target.value
                      }));
                      if (errors[field.name] || errors._form) {
                        setErrors((prev) => {
                          const next = { ...prev };
                          delete next[field.name];
                          delete next._form;
                          return next;
                        });
                      }
                    }}
                  />
                  {errors[field.name] ? (
                    <span id={`${titleId}-${field.name}-error`} role="alert" className="field-error small">
                      {errors[field.name]}
                    </span>
                  ) : field.hint ? (
                    <span className="field-hint">{field.hint}</span>
                  ) : null}
                </label>
              ))}
            </div>
            {errors._form ? (
              <p role="alert" className="field-error small">
                {errors._form}
              </p>
            ) : null}
            <div className="confirm-actions">
              <button
                type="button"
                className="btn"
                onClick={() => close(null)}
              >
                {pending.cancelLabel ?? 'Cancel'}
              </button>
              <button type="submit" className="btn primary" disabled={submitting} aria-busy={submitting || undefined}>
                {pending.confirmLabel ?? 'Create'}
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </PromptContext.Provider>
  );
}

export function usePrompt() {
  const ctx = useContext(PromptContext);
  if (!ctx) {
    throw new Error('usePrompt must be used within PromptProvider');
  }
  return ctx.prompt;
}
