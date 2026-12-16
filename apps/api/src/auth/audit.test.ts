import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AuditLog } from './audit.js';

delete process.env.DATABASE_URL;

describe('AuditLog JSONL rotation (L5)', () => {
  it('rotates at the size cap and keeps only the configured number of files', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mockora-audit-'));
    const audit = new AuditLog(400, 2);
    await audit.init(dir);
    const row = {
      tokenId: 't1',
      tokenName: 'mcp',
      actor: 'key:a',
      tool: 'stop_mock',
      method: 'POST',
      path: '/api/environments/e/stop',
      environmentId: 'e',
      status: 200,
      result: 'ok' as const
    };
    for (let i = 0; i < 40; i++) await audit.record(row);
    const files = readdirSync(dir).filter((f) => f.startsWith('mcp-audit.jsonl')).sort();
    assert.deepEqual(files, ['mcp-audit.jsonl', 'mcp-audit.jsonl.1', 'mcp-audit.jsonl.2']);
    for (const f of files) assert.ok(statSync(path.join(dir, f)).size <= 400 + 400, f);
    const last = readFileSync(path.join(dir, 'mcp-audit.jsonl'), 'utf8').trim().split('\n');
    assert.ok(last.every((l) => JSON.parse(l).tool === 'stop_mock'));
    assert.equal((await audit.list({ limit: 500 })).length, 40);
  });
});
