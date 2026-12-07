import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { capUtf8, MAX_ROWS, PREVIEW_BYTES, redactJournalEntry, type JournalEntry, type VerifyResult } from '@mockora/shared';
import { z } from 'zod';
import type { MockoraClient } from '../client.js';
import { untrusted } from '../untrusted.js';
import { confirm, defineTool, environmentId, envPath } from './common.js';

/**
 * §4.6 (rev 4, CV-6): thin wrappers over the §14 endpoints. Each makes exactly
 * one API call and passes its arguments through unchanged (S-1: no matching,
 * counting, caching or retry here). The API returns full data; D6: this layer
 * applies S-4 caps (2 KB per field, `truncated: true`; at most 200 rows) and
 * S-3 wrapping (journal entries, which hold request bodies, go inside
 * untrustedContent). Counts, ok, epoch and source stay outside, unchanged.
 */

type Capped<T> = T & { truncated?: true; truncatedFields?: string[] };

/** S-4 / D6: every string field (and header value) at most 2 KB. */
function capEntry(raw: JournalEntry): Capped<JournalEntry> {
  const e = redactJournalEntry(raw) as Capped<JournalEntry>;
  const cut: string[] = [];
  const out: Record<string, unknown> = { ...e };
  for (const [k, v] of Object.entries(e)) {
    if (typeof v === 'string') {
      const c = capUtf8(v, PREVIEW_BYTES);
      if (c.truncated) {
        out[k] = c.text;
        cut.push(k);
      }
    } else if ((k === 'headers' || k === 'query') && v && typeof v === 'object') {
      const inner: Record<string, unknown> = {};
      for (const [hk, hv] of Object.entries(v as Record<string, unknown>)) {
        if (typeof hv === 'string' && capUtf8(hv, PREVIEW_BYTES).truncated) {
          inner[hk] = capUtf8(hv, PREVIEW_BYTES).text;
          cut.push(`${k}.${hk}`);
        } else inner[hk] = hv;
      }
      out[k] = inner;
    }
  }
  if (cut.length) {
    out.truncated = true;
    out.truncatedFields = cut;
  }
  return out as unknown as Capped<JournalEntry>;
}

function capRows<T>(rows: T[]): { rows: T[]; truncatedRows: boolean } {
  return rows.length > MAX_ROWS ? { rows: rows.slice(-MAX_ROWS), truncatedRows: true } : { rows, truncatedRows: false };
}
const matchedBy = z.enum(['route', 'cassette', 'miss', 'proxy']);

const verifyFields = {
  method: z.string().optional(),
  path: z.string().optional().describe('Exact path, no query'),
  pathRegex: z.string().optional().describe('RE2 pattern over the path'),
  query: z.record(z.string(), z.string()).optional(),
  headers: z
    .record(z.string(), z.union([z.string(), z.boolean()]))
    .optional()
    .describe('Header value, or true / false for "was / was not sent". Matching a secret header value (Authorization, Cookie, ...) needs the write scope; [REDACTED] is rejected'),
  body: z
    .object({
      equals: z.unknown().optional(),
      contains: z.string().optional(),
      jsonPath: z.string().optional(),
      jsonPathEquals: z.unknown().optional()
    })
    .optional()
    .describe('Exactly one of equals / contains / jsonPath'),
  since: z.union([z.string(), z.number()]).optional().describe('ISO time or epoch ms'),
  until: z.union([z.string(), z.number()]).optional(),
  matchedBy: matchedBy.optional(),
  idempotentReplay: z.boolean().optional(),
  count: z
    .union([
      z.number().int().min(0),
      z.object({ exactly: z.number().int().min(0).optional(), atLeast: z.number().int().min(0).optional(), atMost: z.number().int().min(0).optional() })
    ])
    .optional()
    .describe('Expected count: a number (exactly) or { exactly | atLeast | atMost }'),
  epoch: z.string().optional().describe('Owner epoch from a previous call; 409 journal_epoch_changed after a failover'),
  allowRestored: z.boolean().optional().describe('Only with atLeast'),
  limit: z.number().int().min(1).optional()
};

/** N4: default page of list_unmatched_requests. */
const UNMATCHED_PAGE = 50;

export function registerJournalTools(server: McpServer, client: MockoraClient) {
  defineTool(
    server,
    client,
    'verify_calls',
    {
      title: 'Verify calls',
      summary: 'Count journaled requests matching a pattern (method, path, query, headers, body matcher, time window); returns ok, actualCount, matches and near-misses.',
      scope: 'traffic',
      readOnly: true,
      input: { environmentId, ...verifyFields }
    },
    async ({ environmentId, ...request }, { api }) => {
      const { body } = await api.post<VerifyResult>(envPath(environmentId, '/verify'), { body: request });
      const { matches = [], nearMisses = [], ...summary } = body ?? ({} as VerifyResult);
      const m = capRows(matches);
      const n = capRows(nearMisses);
      return {
        ...summary,
        ...(m.truncatedRows || n.truncatedRows ? { truncatedRows: true } : {}),
        ...untrusted({
          matches: m.rows.map(capEntry),
          nearMisses: n.rows.map((x) => ({ ...x, entry: capEntry(x.entry) }))
        })
      };
    }
  );

  defineTool(
    server,
    client,
    'list_unmatched_requests',
    {
      title: 'Unmatched requests',
      summary: 'Requests no route or cassette entry handled (including cassette misses), newest page first; pass nextCursor back as cursor for older ones. Entries are redacted, capped at 2 KB per field and inside untrustedContent.',
      scope: 'traffic',
      readOnly: true,
      input: {
        environmentId,
        limit: z.number().int().min(1).optional().describe(`Page size (default ${UNMATCHED_PAGE}; above ${MAX_ROWS} is clamped to ${MAX_ROWS})`),
        matchedBy: matchedBy.optional(),
        cursor: z.string().min(1).optional().describe('nextCursor from the previous page (opaque)')
      }
    },
    async ({ environmentId, limit: asked, matchedBy, cursor }, { api }) => {
      // N4 / R3-6: clamp to MAX_ROWS (never rejected); the API pages exactly
      // what we return, so nextCursor reaches every row
      const limit = Math.min(asked ?? UNMATCHED_PAGE, MAX_ROWS);
      const { body } = await api.get<{
        epoch: string;
        total: number;
        requests?: JournalEntry[];
        nextCursor?: string | null;
      }>(envPath(environmentId, '/requests'), { query: { unmatched: true, limit, matchedBy, cursor } });
      const all = body?.requests ?? [];
      const rows = all.slice(-limit);
      return {
        epoch: body?.epoch ?? null,
        total: body?.total ?? rows.length,
        returned: rows.length,
        nextCursor: body?.nextCursor ?? null,
        ...(all.length > rows.length && !body?.nextCursor ? { truncatedRows: true } : {}),
        ...untrusted(rows.map(capEntry))
      };
    }
  );

  defineTool(
    server,
    client,
    'get_scenario_state',
    {
      title: 'Scenario state',
      summary: 'Current sequence positions and scenario states; running: false when the mock is stopped.',
      scope: 'traffic',
      readOnly: true,
      input: { environmentId }
    },
    async ({ environmentId }, { api }) => (await api.get(envPath(environmentId, '/scenarios'))).body
  );

  defineTool(
    server,
    client,
    'reset_scenarios',
    {
      title: 'Reset scenarios',
      summary: 'Reset sequence positions and scenario states, all or one by name. The request journal is kept.',
      scope: 'destructive',
      input: { environmentId, name: z.string().min(1).optional().describe('One scenario; omit for all'), confirm }
    },
    async ({ environmentId, name }, { api }) =>
      (await api.post(envPath(environmentId, '/scenarios/reset'), { body: name ? { name } : {} })).body
  );

  defineTool(
    server,
    client,
    'reset_request_journal',
    {
      title: 'Reset request journal',
      summary: 'Clear the request journal and its backup. Scenarios are not touched.',
      scope: 'destructive',
      input: { environmentId, confirm }
    },
    async ({ environmentId }, { api }) => (await api.del(envPath(environmentId, '/requests'))).body
  );
}
