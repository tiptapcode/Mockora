import type { VerifyRequest, VerifyResult } from '@mockora/shared';

/** CV-5: `mockora verify` flags -> a POST /verify body. Exit codes: 0 ok, 1 failed, 2 usage/HTTP. */
export type VerifyArgs = { api: string; key?: string; env: string; request: VerifyRequest };

export class UsageError extends Error {}

function takeValue(args: string[], i: number, flag: string) {
  const v = args[i + 1];
  if (v === undefined || v.startsWith('--')) throw new UsageError(`${flag} needs a value`);
  return v;
}

function int(v: string, flag: string) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`${flag} must be a non-negative integer`);
  return n;
}

export function parseVerifyArgs(args: string[], env: NodeJS.ProcessEnv = process.env): VerifyArgs {
  const request: VerifyRequest = {};
  const count: { exactly?: number; atLeast?: number; atMost?: number } = {};
  let api = env.MOCKORA_API_URL || 'http://127.0.0.1:4000';
  let key = env.MOCKORA_API_KEY;
  let envId = '';
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i]!;
    const v = () => takeValue(args, i++, flag);
    switch (flag) {
      case '--env': envId = v(); break;
      case '--api': api = v(); break;
      case '--key': key = v(); break;
      case '--method': request.method = v().toUpperCase(); break;
      case '--path': request.path = v(); break;
      case '--path-regex': request.pathRegex = v(); break;
      case '--count': case '--exactly': count.exactly = int(v(), flag); break;
      case '--at-least': count.atLeast = int(v(), flag); break;
      case '--at-most': count.atMost = int(v(), flag); break;
      case '--header': {
        const raw = v();
        const at = raw.indexOf(':');
        if (at <= 0) throw new UsageError('--header takes name:value');
        (request.headers ??= {})[raw.slice(0, at).trim().toLowerCase()] = raw.slice(at + 1).trim();
        break;
      }
      case '--query': {
        const raw = v();
        const at = raw.indexOf('=');
        if (at <= 0) throw new UsageError('--query takes name=value');
        (request.query ??= {})[raw.slice(0, at)] = raw.slice(at + 1);
        break;
      }
      case '--body-equals': request.body = { equals: v() }; break;
      case '--body-contains': request.body = { contains: v() }; break;
      case '--body-json-path': request.body = { jsonPath: v() }; break;
      case '--since': request.since = v(); break;
      case '--until': request.until = v(); break;
      case '--epoch': request.epoch = v(); break;
      case '--matched-by': request.matchedBy = v() as VerifyRequest['matchedBy']; break;
      case '--allow-restored': request.allowRestored = true; break;
      default:
        throw new UsageError(`unknown flag ${flag}`);
    }
  }
  if (!envId) throw new UsageError('--env is required');
  if (Object.keys(count).length) request.count = count;
  return { api: api.replace(/\/$/, ''), key, env: envId, request };
}

function describeCount(c: VerifyResult['expected']) {
  if (c.exactly !== undefined) return `exactly ${c.exactly}`;
  const parts = [];
  if (c.atLeast !== undefined) parts.push(`at least ${c.atLeast}`);
  if (c.atMost !== undefined) parts.push(`at most ${c.atMost}`);
  return parts.join(' and ');
}

/** A readable diff for CI logs (V7). */
export function formatVerifyResult(r: VerifyResult): string {
  const lines: string[] = [];
  const head = `${r.ok ? '✔' : '✘'} expected ${describeCount(r.expected)}, got ${r.actualCount}`;
  lines.push(r.indeterminateCount ? `${head} (+${r.indeterminateCount} indeterminate: body truncated)` : head);
  if (r.source === 'restored') lines.push('  source: restored (entries from before an owner restart)');
  for (const m of r.matches.slice(0, 10)) {
    lines.push(`  match     ${m.timestamp} ${m.method} ${m.url} -> ${m.status} [${m.matchedBy}]`);
  }
  if (!r.ok && r.nearMisses.length) {
    lines.push('  closest near-misses:');
    for (const n of r.nearMisses) {
      lines.push(
        `  near-miss ${n.entry.timestamp} ${n.entry.method} ${n.entry.url} -> ${n.entry.status}; differs in: ${n.failedFields.join(', ')}`
      );
    }
  }
  return lines.join('\n');
}

export async function runVerify(args: string[]): Promise<number> {
  let parsed: VerifyArgs;
  try {
    parsed = parseVerifyArgs(args);
  } catch (err) {
    console.error(`mockora verify: ${(err as Error).message}`);
    return 2;
  }
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (parsed.key) headers.authorization = `Bearer ${parsed.key}`;
  let res: Response;
  try {
    res = await fetch(`${parsed.api}/api/environments/${encodeURIComponent(parsed.env)}/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify(parsed.request)
    });
  } catch (err) {
    console.error(`mockora verify: cannot reach ${parsed.api}: ${(err as Error).message}`);
    return 2;
  }
  const body = (await res.json().catch(() => ({}))) as VerifyResult & { error?: string; reason?: string };
  if (res.status === 409 && body.reason === 'journal_epoch_changed') {
    console.log(`✘ journal_epoch_changed: ${body.error}`);
    return 1;
  }
  if (!res.ok) {
    console.error(`mockora verify: HTTP ${res.status}: ${body.error ?? 'request failed'}`);
    return 2;
  }
  console.log(formatVerifyResult(body));
  return body.ok ? 0 : 1;
}
