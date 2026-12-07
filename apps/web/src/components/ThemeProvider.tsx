'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from 'react';
import {
  applyTheme,
  getPreference,
  resolveTheme,
  setPreference as persistPreference,
  type ResolvedTheme,
  type ThemePreference
} from '@/lib/theme';

type ThemeContextValue = {
  preference: ThemePreference;
  resolved: ResolvedTheme;
  setPreference: (pref: ThemePreference) => void;
};

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState<ThemePreference>('system');
  const [resolved, setResolved] = useState<ResolvedTheme>('dark');

  const sync = useCallback((pref: ThemePreference) => {
    const next = resolveTheme(pref);
    applyTheme(pref);
    setPreferenceState(pref);
    setResolved(next);
  }, []);

  useEffect(() => {
    sync(getPreference());
  }, [sync]);

  useEffect(() => {
    if (preference !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => sync('system');
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [preference, sync]);

  const setPreference = useCallback(
    (pref: ThemePreference) => {
      persistPreference(pref);
      sync(pref);
    },
    [sync]
  );

  const value = useMemo(
    () => ({ preference, resolved, setPreference }),
    [preference, resolved, setPreference]
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useTheme must be used within ThemeProvider');
  }
  return ctx;
}

export function ThemeAppearance({ className }: { className?: string }) {
  const { preference, setPreference } = useTheme();
  return (
    <div className={`theme-appearance ${className ?? ''}`}>
      <span className="theme-appearance-label">Appearance</span>
      <div className="theme-appearance-seg" role="group" aria-label="Appearance">
        {(
          [
            ['system', 'System'],
            ['dark', 'Dark'],
            ['light', 'Light']
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={`theme-appearance-btn${preference === id ? ' active' : ''}`}
            aria-pressed={preference === id}
            onClick={() => setPreference(id)}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}
