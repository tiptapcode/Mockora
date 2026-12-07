'use client';

import dynamic from 'next/dynamic';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { useTheme } from './ThemeProvider';

const Monaco = dynamic(() => import('@monaco-editor/react'), {
  ssr: false,
  loading: () => <div className="code-fallback muted">Loading editor…</div>
});

const DARK_THEME = 'mockora-dark';
const LIGHT_THEME = 'mockora-light';

/** Ambient types for sandboxed Mockora handlers (Monaco JS checkJs). */
const HANDLER_EXTRA_LIB = `
interface HandlerEvent {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  query: Record<string, unknown>;
  body: unknown;
  params: Record<string, string>;
}

interface UpstreamResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
}

interface FaultHelpers {
  delay(ms: number): Promise<void>;
  timeout(opts?: { afterMs?: number }): Promise<never>;
}

interface HandlerContext {
  environmentId: string;
  routeId: string;
  upstreamResponse?: UpstreamResponse;
  faults: FaultHelpers;
}

interface HandlerResult {
  statusCode?: number;
  headers?: Record<string, string>;
  body?: unknown;
}

type HandlerFn = (
  event: HandlerEvent,
  context: HandlerContext
) => HandlerResult | Promise<HandlerResult>;
`;

type MonacoApi = {
  editor: {
    defineTheme: (
      name: string,
      theme: {
        base: 'vs' | 'vs-dark';
        inherit: boolean;
        rules: Array<{ token: string; foreground?: string; fontStyle?: string }>;
        colors: Record<string, string>;
      }
    ) => void;
    setTheme: (name: string) => void;
  };
  languages: {
    typescript: {
      ScriptTarget: { ES2020: number };
      ModuleKind: { ESNext: number };
      javascriptDefaults: {
        setDiagnosticsOptions: (opts: {
          noSemanticValidation?: boolean;
          noSyntaxValidation?: boolean;
          noSuggestionDiagnostics?: boolean;
        }) => void;
        setCompilerOptions: (opts: Record<string, unknown>) => void;
        addExtraLib: (content: string, filePath?: string) => { dispose: () => void };
      };
    };
  };
};

let handlerExtraLibConfigured = false;

function defineMockoraThemes(monaco: MonacoApi) {
  monaco.editor.defineTheme(DARK_THEME, {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '6b6b76', fontStyle: 'italic' },
      { token: 'string', foreground: '6ee7b7' },
      { token: 'number', foreground: 'f0b429' },
      { token: 'keyword', foreground: 'a78bfa' },
      { token: 'type', foreground: '7dd3fc' }
    ],
    colors: {
      'editor.background': '#101012',
      'editor.foreground': '#f4f4f5',
      'editorLineNumber.foreground': '#5c5c66',
      'editorLineNumber.activeForeground': '#a1a1aa',
      'editor.selectionBackground': '#34d39933',
      'editor.inactiveSelectionBackground': '#34d3991a',
      'editorCursor.foreground': '#34d399',
      'editor.lineHighlightBackground': '#16161a',
      'editorIndentGuide.background': '#ffffff12',
      'editorIndentGuide.activeBackground': '#ffffff22',
      'editorWidget.background': '#141418',
      'editorWidget.border': '#ffffff14',
      'scrollbarSlider.background': '#ffffff14',
      'scrollbarSlider.hoverBackground': '#ffffff22'
    }
  });

  monaco.editor.defineTheme(LIGHT_THEME, {
    base: 'vs',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '6b7280', fontStyle: 'italic' },
      { token: 'string', foreground: '047857' },
      { token: 'number', foreground: 'b45309' },
      { token: 'keyword', foreground: '6d28d9' },
      { token: 'type', foreground: '0369a1' }
    ],
    colors: {
      'editor.background': '#f6f6f7',
      'editor.foreground': '#111114',
      'editorLineNumber.foreground': '#98a2b3',
      'editorLineNumber.activeForeground': '#475467',
      'editor.selectionBackground': '#34d39944',
      'editor.inactiveSelectionBackground': '#34d39922',
      'editorCursor.foreground': '#059669',
      'editor.lineHighlightBackground': '#eef0f3',
      'editorIndentGuide.background': '#0f172a14',
      'editorIndentGuide.activeBackground': '#0f172a28',
      'editorWidget.background': '#ffffff',
      'editorWidget.border': '#0f172a1f',
      'scrollbarSlider.background': '#0f172a14',
      'scrollbarSlider.hoverBackground': '#0f172a22'
    }
  });
}

function configureHandlerDiagnostics(monaco: MonacoApi) {
  const js = monaco.languages.typescript.javascriptDefaults;
  js.setDiagnosticsOptions({
    noSemanticValidation: false,
    noSyntaxValidation: false,
    noSuggestionDiagnostics: true
  });
  js.setCompilerOptions({
    allowNonTsExtensions: true,
    allowJs: true,
    checkJs: true,
    target: monaco.languages.typescript.ScriptTarget.ES2020,
    module: monaco.languages.typescript.ModuleKind.ESNext,
    moduleResolution: 2, // NodeJs
    lib: ['es2020']
  });
  if (!handlerExtraLibConfigured) {
    js.addExtraLib(HANDLER_EXTRA_LIB, 'file:///mockora-handler.d.ts');
    handlerExtraLibConfigured = true;
  }
}

type MonacoEditorInstance = {
  layout: (dimension?: { width: number; height: number }) => void;
};

/**
 * Keeps Monaco edits local so typing does not re-render the whole Studio tree
 * on every keystroke. Flushes to parent on debounce + blur.
 */
function CodeEditorImpl(props: {
  value: string;
  onChange: (value: string) => void;
  language?: 'javascript' | 'json' | 'html' | 'xml' | 'yaml' | 'plaintext';
  height?: number | string;
  /** Enable Monaco JS syntax/semantic squiggles (Lambda handlers). */
  diagnostics?: boolean;
}) {
  const { resolved } = useTheme();
  const monacoTheme = resolved === 'light' ? LIGHT_THEME : DARK_THEME;
  const monacoRef = useRef<MonacoApi | null>(null);
  const editorRef = useRef<MonacoEditorInstance | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const [local, setLocal] = useState(props.value);
  const lastProp = useRef(props.value);
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  const diagnostics = Boolean(props.diagnostics);
  const height = props.height ?? 260;
  const minHeight =
    typeof height === 'number' ? height : Number.parseInt(String(height), 10) || 260;

  // Sync inward only when parent value changes from outside (route switch / reload)
  useEffect(() => {
    if (props.value !== lastProp.current) {
      lastProp.current = props.value;
      setLocal(props.value);
    }
  }, [props.value]);

  useEffect(() => {
    if (local === lastProp.current) return;
    const t = window.setTimeout(() => {
      lastProp.current = local;
      onChangeRef.current(local);
    }, 200);
    return () => window.clearTimeout(t);
  }, [local]);

  useEffect(() => {
    monacoRef.current?.editor.setTheme(monacoTheme);
  }, [monacoTheme]);

  // Mode switches remount the editor; without a layout pass Monaco can stay
  // collapsed (0×0) when automaticLayout is off.
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const relayout = () => {
      const ed = editorRef.current;
      if (!ed) return;
      const rect = shell.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        ed.layout({ width: Math.floor(rect.width), height: Math.floor(rect.height) });
      } else {
        ed.layout();
      }
    };
    relayout();
    const ro = new ResizeObserver(() => relayout());
    ro.observe(shell);
    const raf = requestAnimationFrame(relayout);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [height, props.language]);

  const options = useMemo(
    () => ({
      minimap: { enabled: false },
      // Match .field textarea mono (~0.75rem at 14.5px body)
      fontSize: 11,
      lineNumbers: 'on' as const,
      scrollBeyondLastLine: false,
      wordWrap: 'on' as const,
      tabSize: 2,
      // Prefer ResizeObserver above over Monaco's automaticLayout polling
      automaticLayout: false,
      padding: { top: 8, bottom: 8 },
      lineHeight: 16,
      renderValidationDecorations: (diagnostics ? 'on' : 'off') as 'on' | 'off',
      quickSuggestions: false,
      suggestOnTriggerCharacters: false,
      wordBasedSuggestions: 'off' as const,
      folding: false,
      links: false,
      fontFamily: 'var(--font-mono), ui-monospace, Menlo, Monaco, Consolas, monospace'
    }),
    [diagnostics]
  );

  return (
    <div
      ref={shellRef}
      className="code-editor-shell"
      style={{ minHeight }}
      onBlur={() => {
        if (local !== lastProp.current) {
          lastProp.current = local;
          onChangeRef.current(local);
        }
      }}
    >
      <Monaco
        height={height}
        language={props.language ?? 'javascript'}
        theme={monacoTheme}
        value={local}
        options={options}
        beforeMount={(monaco) => {
          const api = monaco as unknown as MonacoApi;
          monacoRef.current = api;
          defineMockoraThemes(api);
          if (diagnostics && (props.language ?? 'javascript') === 'javascript') {
            configureHandlerDiagnostics(api);
          }
        }}
        onMount={(editor) => {
          editorRef.current = editor as MonacoEditorInstance;
          const shell = shellRef.current;
          if (shell) {
            const rect = shell.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
              editor.layout({
                width: Math.floor(rect.width),
                height: Math.floor(rect.height)
              });
            } else {
              editor.layout();
            }
          } else {
            editor.layout();
          }
        }}
        onChange={(v) => setLocal(v ?? '')}
      />
    </div>
  );
}

export const CodeEditor = memo(CodeEditorImpl);
