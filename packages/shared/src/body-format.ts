import type { HeaderKV } from './index.js';

/**
 * BF-1: how the Studio edits, highlights and previews a static response body.
 * Editor metadata only: the runtime serves the body bytes unchanged whatever
 * the format, and the Content-Type header stays whatever the user set.
 */
export type BodyFormat = 'json' | 'xml' | 'html' | 'yaml' | 'javascript' | 'raw';

/** Picker order (BF-2). */
export const BODY_FORMATS: readonly BodyFormat[] = [
  'json',
  'xml',
  'html',
  'yaml',
  'javascript',
  'raw'
];

export const BODY_FORMAT_LABELS: Readonly<Record<BodyFormat, string>> = {
  json: 'JSON',
  xml: 'XML',
  html: 'HTML',
  yaml: 'YAML',
  javascript: 'JavaScript',
  raw: 'Raw'
};

/** BF-4: the Content-Type the Studio offers when a format is picked. */
export const BODY_FORMAT_CONTENT_TYPES: Readonly<Record<BodyFormat, string>> = {
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  yaml: 'application/yaml',
  javascript: 'application/javascript',
  raw: 'text/plain'
};

export function isBodyFormat(value: unknown): value is BodyFormat {
  return typeof value === 'string' && (BODY_FORMATS as readonly string[]).includes(value);
}

/** The first Content-Type header value, if any (case-insensitive key). */
export function findContentType(headers: readonly HeaderKV[] | undefined | null): string | undefined {
  if (!Array.isArray(headers)) return undefined;
  const h = headers.find(
    (x) =>
      x &&
      typeof x.key === 'string' &&
      x.enabled !== false &&
      x.key.trim().toLowerCase() === 'content-type'
  );
  const value = typeof h?.value === 'string' ? h.value.trim() : '';
  return value || undefined;
}

/** BF-3: map a Content-Type to a format; unknown or missing types are raw. */
export function inferBodyFormat(contentType: string | undefined | null): BodyFormat {
  const media = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  if (!media) return 'raw';
  if (media === 'application/json' || media === 'text/json' || media.endsWith('+json')) return 'json';
  if (media === 'text/html' || media === 'application/xhtml+xml') return 'html';
  if (media === 'application/xml' || media === 'text/xml' || media.endsWith('+xml')) return 'xml';
  if (
    media === 'application/yaml' ||
    media === 'application/x-yaml' ||
    media === 'text/yaml' ||
    media === 'text/x-yaml' ||
    media.endsWith('+yaml')
  ) {
    return 'yaml';
  }
  if (
    media === 'application/javascript' ||
    media === 'text/javascript' ||
    media === 'application/x-javascript' ||
    media === 'application/ecmascript' ||
    media === 'text/ecmascript'
  ) {
    return 'javascript';
  }
  return 'raw';
}

/**
 * BF-3: a stored format wins when valid; legacy data (no field) and invalid
 * values are inferred from the response's Content-Type header.
 */
export function normalizeBodyFormat(
  value: unknown,
  headers: readonly HeaderKV[] | undefined | null
): BodyFormat {
  return isBodyFormat(value) ? value : inferBodyFormat(findContentType(headers));
}

/** BF-4: does this Content-Type already suit the format? */
export function contentTypeMatchesFormat(
  contentType: string | undefined | null,
  format: BodyFormat
): boolean {
  if (!contentType || !contentType.trim()) return false;
  return inferBodyFormat(contentType) === format;
}
