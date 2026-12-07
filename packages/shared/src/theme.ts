/**
 * TH-1: Mockora theme tokens shared by Studio (apps/web globals.css) and the
 * HTML emails the API sends. A test in apps/web checks globals.css still
 * matches these values, so the app and the emails can't drift apart.
 */
export const THEME = {
  /** Brand accent (mint) and its pair; same in light and dark. */
  accent: '#34d399',
  accent2: '#6ee7b7',
  /** Text on an accent background. */
  onAccent: '#052e1c',
  radius: '14px',
  radiusSm: '8px',
  /** Studio loads DM Sans; email clients fall back to the system stack. */
  fontStack: "'DM Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
  monoStack: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  light: {
    bg: '#f6f6f7',
    surface: '#ffffff',
    surface2: '#eef0f3',
    ink: '#111114',
    muted: '#667085',
    line: 'rgba(15, 23, 42, 0.1)'
  },
  dark: {
    bg: '#0a0a0b',
    surface: '#101012',
    surface2: '#16161a',
    ink: '#f4f4f5',
    muted: '#8b8b96',
    line: 'rgba(255, 255, 255, 0.08)'
  }
} as const;

/** globals.css custom property → THEME path (checked by the drift test). */
export const THEME_CSS_VARS = {
  root: { '--accent': 'accent', '--accent-2': 'accent2', '--on-accent': 'onAccent', '--radius': 'radius', '--radius-sm': 'radiusSm' },
  scheme: { '--bg-0': 'bg', '--bg-1': 'surface', '--bg-2': 'surface2', '--ink': 'ink', '--muted': 'muted', '--line': 'line' }
} as const;
