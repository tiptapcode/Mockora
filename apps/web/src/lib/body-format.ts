/**
 * BF-2..BF-4: Studio helpers for the response body format: Monaco language,
 * Beautify, non-blocking validation, preview text and the Content-Type offer.
 * Handlebars tags ({{now}}, {{data "users"}}, ...) are left exactly as typed:
 * validation masks them, and Beautify never moves text inside them.
 */
import {
  BODY_FORMAT_CONTENT_TYPES,
  contentTypeMatchesFormat,
  findContentType,
  type BodyFormat,
  type HeaderKV
} from '@mockora/shared';
import { parseAllDocuments } from 'yaml';

export type EditorLanguage = 'json' | 'xml' | 'html' | 'yaml' | 'javascript' | 'plaintext';

export function monacoLanguageFor(format: BodyFormat): EditorLanguage {
  return format === 'raw' ? 'plaintext' : format;
}

export interface BodyIssue {
  message: string;
  line?: number;
  column?: number;
}

export type BeautifyResult = { ok: true; text: string } | { ok: false; issue: BodyIssue };

/** Formats with a Beautify action. */
export function canBeautify(format: BodyFormat) {
  return format === 'json' || format === 'xml' || format === 'html' || format === 'yaml';
}

/** Formats with a Preview (HTML rendered, the rest pretty-printed read-only). */
export function canPreview(format: BodyFormat) {
  return canBeautify(format);
}

/** {{x}} and {{{x}}} template tags. */
const TEMPLATE_RE = /\{\{\{?[\s\S]*?\}?\}\}/g;

/** Same line count as the tag, so error line numbers still point at the source. */
function maskTemplates(text: string, word: string) {
  return text.replace(TEMPLATE_RE, (m) => word + '\n'.repeat((m.match(/\n/g) ?? []).length));
}

function lineColAt(text: string, pos: number): { line: number; column: number } {
  const before = text.slice(0, Math.max(0, Math.min(pos, text.length)));
  const lines = before.split('\n');
  return { line: lines.length, column: lines[lines.length - 1]!.length + 1 };
}

export function validateJson(text: string): BodyIssue | null {
  if (!text.trim()) return null;
  const masked = maskTemplates(text, 'null');
  try {
    JSON.parse(masked);
    return null;
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).replace(/\s*\(line \d+ column \d+\)/, '');
    const lc = /line (\d+) column (\d+)/.exec(err instanceof Error ? err.message : '');
    if (lc) return { message, line: Number(lc[1]), column: Number(lc[2]) };
    const pos = /position (\d+)/.exec(message);
    if (pos) return { message, ...lineColAt(masked, Number(pos[1])) };
    return { message };
  }
}

type DomParserCtor = new () => { parseFromString(s: string, type: string): Document };

function domParser(): DomParserCtor | null {
  const g = globalThis as { DOMParser?: DomParserCtor; window?: { DOMParser?: DomParserCtor } };
  return g.DOMParser ?? g.window?.DOMParser ?? null;
}

export function validateXml(text: string): BodyIssue | null {
  if (!text.trim()) return null;
  const Parser = domParser();
  if (!Parser) return null;
  const doc = new Parser().parseFromString(maskTemplates(text, 'x'), 'application/xml');
  const err = doc.getElementsByTagName('parsererror')[0];
  if (!err) return null;
  // Chromium nests the detail in a <div>; Firefox and jsdom use the text.
  const raw = (err.querySelector('div')?.textContent ?? err.textContent ?? '').trim();
  const firstLine = raw.split('\n').map((l) => l.trim()).find(Boolean) ?? 'Invalid XML';
  const m =
    /line (?:number )?(\d+)(?:,)? at column (\d+)/i.exec(raw) ??
    /line number (\d+), column (\d+)/i.exec(raw) ??
    /^(\d+):(\d+)/.exec(firstLine);
  return m ? { message: firstLine, line: Number(m[1]), column: Number(m[2]) } : { message: firstLine };
}

function yamlMask(text: string) {
  const tags: string[] = [];
  const masked = text.replace(TEMPLATE_RE, (m) => {
    tags.push(m);
    return `mockora_tpl_${tags.length - 1}_`;
  });
  return {
    masked,
    unmask: (s: string) => s.replace(/mockora_tpl_(\d+)_/g, (m, i: string) => tags[Number(i)] ?? m)
  };
}

export function validateYaml(text: string): BodyIssue | null {
  if (!text.trim()) return null;
  const { masked } = yamlMask(text);
  for (const doc of parseAllDocuments(masked)) {
    if ('errors' in doc && doc.errors.length) {
      const e = doc.errors[0]!;
      const pos = e.linePos?.[0];
      const message = e.message.split('\n')[0]!.replace(/ at line \d+, column \d+:?$/, '');
      return pos ? { message, line: pos.line, column: pos.col } : { message };
    }
  }
  return null;
}

export function validateBody(format: BodyFormat, text: string): BodyIssue | null {
  if (format === 'json') return validateJson(text);
  if (format === 'xml') return validateXml(text);
  if (format === 'yaml') return validateYaml(text);
  return null;
}

function templateEnd(text: string, i: number) {
  const triple = text.startsWith('{{{', i);
  const close = triple ? '}}}' : '}}';
  const end = text.indexOf(close, i + (triple ? 3 : 2));
  return end < 0 ? text.length : end + close.length;
}

/**
 * Re-indents JSON without parsing values, so big numbers, key order and
 * template tags in value position ({{data "users"}}) survive unchanged.
 */
export function reindentJson(text: string, indent = '  '): string {
  let out = '';
  let depth = 0;
  let i = 0;
  const n = text.length;
  const nl = () => '\n' + indent.repeat(depth);
  while (i < n) {
    const ch = text[i]!;
    if (ch === '{' && text[i + 1] === '{') {
      const end = templateEnd(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === '{' || ch === '[') {
      const close = ch === '{' ? '}' : ']';
      let j = i + 1;
      while (j < n && /\s/.test(text[j]!)) j++;
      if (text[j] === close) {
        out += ch + close;
        i = j + 1;
        continue;
      }
      depth++;
      out += ch + nl();
      i++;
      continue;
    }
    if (ch === '}' || ch === ']') {
      depth = Math.max(0, depth - 1);
      out += nl() + ch;
      i++;
      continue;
    }
    if (ch === ',') {
      out += ',' + nl();
      i++;
      continue;
    }
    if (ch === ':') {
      out += ': ';
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const HTML_VOID = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'
]);
const HTML_RAW_TEXT = new Set(['script', 'style', 'pre', 'textarea']);

type MarkupToken =
  | { kind: 'open'; name: string; text: string; selfClosing: boolean }
  | { kind: 'close'; name: string; text: string }
  | { kind: 'other'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'raw'; text: string };

/** Scan to the end of a tag, skipping quoted values and template tags. */
function tagEnd(text: string, i: number) {
  let j = i + 1;
  while (j < text.length) {
    const c = text[j]!;
    if (c === '{' && text[j + 1] === '{') {
      j = templateEnd(text, j);
      continue;
    }
    if (c === '"' || c === "'") {
      const k = text.indexOf(c, j + 1);
      j = k < 0 ? text.length : k + 1;
      continue;
    }
    if (c === '>') return j + 1;
    j++;
  }
  return text.length;
}

function tokenizeMarkup(text: string, html: boolean): MarkupToken[] {
  const tokens: MarkupToken[] = [];
  let i = 0;
  const until = (marker: string, from: number) => {
    const k = text.indexOf(marker, from);
    return k < 0 ? text.length : k + marker.length;
  };
  while (i < text.length) {
    if (text[i] !== '<') {
      const k = text.indexOf('<', i);
      const end = k < 0 ? text.length : k;
      tokens.push({ kind: 'text', text: text.slice(i, end) });
      i = end;
      continue;
    }
    let end: number;
    if (text.startsWith('<!--', i)) end = until('-->', i + 4);
    else if (text.startsWith('<![CDATA[', i)) end = until(']]>', i + 9);
    else if (text.startsWith('<?', i)) end = until('?>', i + 2);
    else if (text.startsWith('<!', i)) end = tagEnd(text, i);
    else end = -1;
    if (end >= 0) {
      tokens.push({ kind: 'other', text: text.slice(i, end) });
      i = end;
      continue;
    }
    const close = /^<\/\s*([^\s>]+)/.exec(text.slice(i, i + 200));
    end = tagEnd(text, i);
    const tag = text.slice(i, end);
    if (close) {
      tokens.push({ kind: 'close', name: close[1]!.toLowerCase(), text: tag });
      i = end;
      continue;
    }
    const open = /^<([A-Za-z_][^\s/>]*)/.exec(tag);
    if (!open) {
      tokens.push({ kind: 'text', text: tag });
      i = end;
      continue;
    }
    const name = open[1]!.toLowerCase();
    const selfClosing = /\/\s*>$/.test(tag) || (html && HTML_VOID.has(name));
    tokens.push({ kind: 'open', name, text: tag, selfClosing });
    i = end;
    if (html && !selfClosing && HTML_RAW_TEXT.has(name)) {
      const re = new RegExp(`</\\s*${name}\\s*>`, 'i');
      const m = re.exec(text.slice(i));
      const rawEnd = m ? i + m.index : text.length;
      if (rawEnd > i) tokens.push({ kind: 'raw', text: text.slice(i, rawEnd) });
      i = rawEnd;
    }
  }
  return tokens;
}

/** Indents XML/HTML: one element per line, short text kept inline. */
export function indentMarkup(text: string, opts: { html: boolean; indent?: string }): string {
  const indent = opts.indent ?? '  ';
  const tokens = tokenizeMarkup(text, opts.html);
  const lines: string[] = [];
  let depth = 0;
  const push = (s: string) => lines.push(indent.repeat(depth) + s);
  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t]!;
    if (tok.kind === 'text') {
      for (const l of tok.text.split('\n')) if (l.trim()) push(l.trim());
      continue;
    }
    if (tok.kind === 'raw') {
      // pre/script/style/textarea content is whitespace-sensitive: keep it
      lines[lines.length - 1] += tok.text;
      continue;
    }
    if (tok.kind === 'other') {
      push(tok.text);
      continue;
    }
    if (tok.kind === 'close') {
      depth = Math.max(0, depth - 1);
      if (tokens[t - 1]?.kind === 'raw') lines[lines.length - 1] += tok.text;
      else push(tok.text);
      continue;
    }
    if (tok.selfClosing) {
      push(tok.text);
      continue;
    }
    const next = tokens[t + 1];
    const after = tokens[t + 2];
    // <a></a> and <a>short text</a> stay on one line
    if (next?.kind === 'close' && next.name === tok.name) {
      push(tok.text + next.text);
      t += 1;
      continue;
    }
    if (
      next?.kind === 'text' &&
      !next.text.trim().includes('\n') &&
      after?.kind === 'close' &&
      after.name === tok.name
    ) {
      push(tok.text + next.text.trim() + after.text);
      t += 2;
      continue;
    }
    push(tok.text);
    depth++;
  }
  return lines.join('\n');
}

function beautifyYaml(text: string): BeautifyResult {
  const issue = validateYaml(text);
  if (issue) return { ok: false, issue };
  const { masked, unmask } = yamlMask(text);
  const docs = parseAllDocuments(masked);
  const out = (Array.isArray(docs) ? docs : [docs])
    .map((d) => d.toString({ indent: 2, lineWidth: 0 }))
    .join('');
  return { ok: true, text: unmask(out).replace(/\n+$/, '\n') };
}

/** Beautify for the editor; invalid bodies are left alone and the issue returned. */
export function beautifyBody(format: BodyFormat, text: string): BeautifyResult {
  if (!text.trim()) return { ok: true, text };
  if (format === 'json') {
    const issue = validateJson(text);
    return issue ? { ok: false, issue } : { ok: true, text: reindentJson(text) };
  }
  if (format === 'xml') {
    const issue = validateXml(text);
    return issue ? { ok: false, issue } : { ok: true, text: indentMarkup(text, { html: false }) };
  }
  if (format === 'html') return { ok: true, text: indentMarkup(text, { html: true }) };
  if (format === 'yaml') return beautifyYaml(text);
  return { ok: true, text };
}

/** BF-4: what to offer when a format is picked (null = header already fits). */
export type ContentTypeOffer =
  | { kind: 'add'; suggested: string }
  | { kind: 'replace'; current: string; suggested: string };

export function contentTypeOffer(headers: readonly HeaderKV[], format: BodyFormat): ContentTypeOffer | null {
  const current = findContentType(headers);
  if (contentTypeMatchesFormat(current, format)) return null;
  const suggested = BODY_FORMAT_CONTENT_TYPES[format];
  return current ? { kind: 'replace', current, suggested } : { kind: 'add', suggested };
}

/**
 * Applies an accepted offer: the first enabled Content-Type keeps its position
 * and key casing, duplicate enabled Content-Type rows are dropped; disabled
 * rows and other headers are untouched.
 */
export function withContentType(headers: readonly HeaderKV[], value: string): HeaderKV[] {
  let done = false;
  const out: HeaderKV[] = [];
  for (const h of headers) {
    // disabled rows are not sent: leave them as the user left them
    if (h.key.trim().toLowerCase() !== 'content-type' || h.enabled === false) {
      out.push(h);
      continue;
    }
    if (done) continue;
    out.push({ key: h.key, value });
    done = true;
  }
  if (!done) out.push({ key: 'Content-Type', value });
  return out;
}
