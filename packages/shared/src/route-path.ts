/**
 * RP-1: route path syntax, parsed once and compiled for the HTTP router.
 *
 * A route path is literal text plus parameters:
 * - `:name` starts a parameter at the start of a segment or after a
 *   non-word character (`/`, `.`, `-`, `~`, `,`, `;`, `=`, `@`, `+`). A `:` that
 *   follows a word character or a parameter is literal, so Google-style
 *   custom verbs such as `/keys/:keyId:disable` keep `:disable` as text.
 * - `:name?` at the end of a segment makes that segment optional.
 * - `{name}` is the OpenAPI form of `:name`; `{+name}` and `{name=pattern}`
 *   (with a `*` or `/` in the pattern) match one or more segments.
 * - `*name` (or a bare `*`) at the start of a segment matches the rest.
 * - `\x` makes any character literal.
 * Every other character is literal and is escaped for the router, so
 * `( ) [ ] ! + * ? { }` in text never reach it as syntax.
 */

export type RoutePathToken =
  | { type: 'text'; value: string }
  | { type: 'param'; name: string; optional?: boolean }
  | { type: 'wildcard'; name: string };

export class RoutePathError extends Error {
  readonly reason = 'invalid_route_path';
  constructor(message: string, readonly path: string) {
    super(message);
    this.name = 'RoutePathError';
  }
}

export const ROUTE_PATH_MAX_LENGTH = 2048;
const NAME_START = /[A-Za-z_]/;
const NAME_CHAR = /[A-Za-z0-9_]/;
const WORD = /[A-Za-z0-9_]/;
/** Characters the router (path-to-regexp v8) treats as syntax. */
const ROUTER_SPECIAL = /[{}()[\]+?!:*\\]/g;

function safeName(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, '_').replace(/^(\d)/, '_$1');
  return cleaned || fallback;
}

/** Parse a stored route path. Throws RoutePathError with a message for the editor. */
export function parseRoutePath(input: string): RoutePathToken[] {
  if (typeof input !== 'string') throw new RoutePathError('Path must be a string', String(input));
  const path = input.startsWith('/') ? input : `/${input}`;
  if (path.length > ROUTE_PATH_MAX_LENGTH) {
    throw new RoutePathError(`Path is longer than ${ROUTE_PATH_MAX_LENGTH} characters`, input);
  }
  // eslint-disable-next-line no-control-regex
  const bad = /[\s\u0000-\u001f\u007f#]/.exec(path);
  if (bad) {
    const shown = bad[0] === '#' ? '#' : bad[0] === ' ' ? 'a space' : 'a control or whitespace character';
    throw new RoutePathError(`Path cannot contain ${shown}`, input);
  }
  const tokens: RoutePathToken[] = [];
  let text = '';
  let unnamed = 0;
  const flush = () => {
    if (text) tokens.push({ type: 'text', value: text });
    text = '';
  };
  const pushParam = (t: RoutePathToken) => {
    const prev = text ? null : tokens[tokens.length - 1];
    if (prev && prev.type !== 'text') {
      throw new RoutePathError(
        `Parameters "${prev.name}" and "${t.type === 'text' ? '' : t.name}" need literal text between them`,
        input
      );
    }
    flush();
    tokens.push(t);
  };
  for (let i = 0; i < path.length; ) {
    const ch = path[i]!;
    const prevCh = i > 0 ? path[i - 1]! : '/';
    const segStart = prevCh === '/';
    if (ch === '\\') {
      if (i + 1 >= path.length) throw new RoutePathError('Path ends with a lone backslash', input);
      text += path[i + 1];
      i += 2;
      continue;
    }
    // a ":" right after a parameter is a custom verb, never a second param
    const afterParam = !text && tokens.length > 0 && tokens[tokens.length - 1]!.type !== 'text' && prevCh !== '/';
    if (ch === ':' && !WORD.test(prevCh) && !afterParam && i + 1 < path.length && NAME_START.test(path[i + 1]!)) {
      let j = i + 1;
      while (j < path.length && NAME_CHAR.test(path[j]!)) j++;
      const name = path.slice(i + 1, j);
      let optional = false;
      if (path[j] === '?') {
        if (!segStart || (j + 1 < path.length && path[j + 1] !== '/')) {
          throw new RoutePathError(`Only a whole segment can be optional (":${name}?")`, input);
        }
        optional = true;
        j++;
      }
      pushParam(optional ? { type: 'param', name, optional } : { type: 'param', name });
      i = j;
      continue;
    }
    if (ch === '*' && segStart) {
      let j = i + 1;
      while (j < path.length && NAME_CHAR.test(path[j]!)) j++;
      const name = path.slice(i + 1, j) || `wildcard${unnamed++ || ''}`;
      pushParam({ type: 'wildcard', name });
      i = j;
      continue;
    }
    if (ch === '{') {
      const close = path.indexOf('}', i + 1);
      if (close < 0) throw new RoutePathError('Unclosed "{" in path', input);
      let inner = path.slice(i + 1, close);
      // nested braces are not a template
      if (inner.includes('{')) throw new RoutePathError('Nested "{" in path', input);
      let multi = false;
      if (inner.startsWith('+')) {
        multi = true;
        inner = inner.slice(1);
      }
      const eq = inner.indexOf('=');
      if (eq >= 0) {
        const pattern = inner.slice(eq + 1);
        inner = inner.slice(0, eq);
        if (/[*/]/.test(pattern)) multi = multi || pattern.includes('/') || pattern.includes('**');
      }
      if (!inner.trim()) throw new RoutePathError('Empty parameter name "{}" in path', input);
      const name = safeName(inner.trim(), `param${unnamed++}`);
      pushParam(multi ? { type: 'wildcard', name } : { type: 'param', name });
      i = close + 1;
      continue;
    }
    if (ch === '}') throw new RoutePathError('Unmatched "}" in path', input);
    if (ch === '?') throw new RoutePathError('Path cannot contain "?" (match query strings with rules)', input);
    text += ch;
    i++;
  }
  flush();
  return tokens;
}

function escapeText(value: string): string {
  return value.replace(ROUTER_SPECIAL, '\\$&');
}

/** Router (path-to-regexp v8) source for literal text such as a base path. */
export function escapeRouterText(value: string): string {
  return escapeText(value);
}

/** Router (path-to-regexp v8) source for a stored route path. Throws RoutePathError. */
export function toRouterPath(path: string): string {
  const tokens = parseRoutePath(path);
  let out = '';
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type === 'text') {
      // an optional segment owns the slash in front of it
      const next = tokens[i + 1];
      if (next?.type === 'param' && next.optional && t.value.endsWith('/')) {
        out += escapeText(t.value.slice(0, -1));
      } else out += escapeText(t.value);
    } else if (t.type === 'param') {
      out += t.optional ? `{/:"${t.name}"}` : `:"${t.name}"`;
    } else out += `*"${t.name}"`;
  }
  return out || '/';
}

/** The editor form of a path (`:name` params), from tokens. */
export function formatRoutePath(tokens: RoutePathToken[]): string {
  let out = '';
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type === 'text') {
      // a ":" or "*" that would read as syntax is escaped
      let s = '';
      for (let k = 0; k < t.value.length; k++) {
        const c = t.value[k]!;
        const before = k > 0 ? t.value[k - 1]! : out.length ? out[out.length - 1]! : '/';
        const after = t.value[k + 1] ?? '';
        if (c === '\\' || c === '{' || c === '}' || c === '?' || c === '#') s += `\\${c}`;
        else if (c === ':' && !WORD.test(before) && NAME_START.test(after)) s += '\\:';
        else if (c === '*' && before === '/') s += '\\*';
        else s += c;
      }
      out += s;
    } else if (t.type === 'param') out += `:${t.name}${t.optional ? '?' : ''}`;
    else out += `*${t.name}`;
  }
  return out;
}

/** OpenAPI / Google path template -> Mockora route path. Throws RoutePathError. */
export function fromOpenApiPath(path: string): string {
  return formatRoutePath(parseRoutePath(path));
}

/** Mockora route path -> OpenAPI path template (`{name}`). */
export function toOpenApiPath(path: string): string {
  try {
    return parseRoutePath(path)
      .map((t) => (t.type === 'text' ? t.value : `{${t.name}}`))
      .join('');
  } catch {
    return path;
  }
}

/** Null when the path is valid, else the editor message. */
export function routePathProblem(path: unknown): string | null {
  if (typeof path !== 'string' || !path.trim()) return 'Path is required';
  try {
    parseRoutePath(path);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * U1: the identity a re-import matches on: method plus the path shape
 * (case-insensitive, trailing slash ignored, any parameter name).
 */
export function routePathShape(path: string): string {
  let tokens: RoutePathToken[];
  try {
    tokens = parseRoutePath(path.trim() || '/');
  } catch {
    return (path.trim() || '/').replace(/\/+$/, '').toLowerCase() || '/';
  }
  const s = tokens
    .map((t) => (t.type === 'text' ? t.value.toLowerCase() : t.type === 'wildcard' ? '*' : ':'))
    .join('')
    .replace(/\/+$/, '');
  return s || '/';
}
