import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { EnvironmentDefinition, RuntimeStatus } from '@mockora/shared';
import { sameEnvs, sameLogs, sameStatuses, sameStore } from './compare.js';

describe('compare helpers', () => {
  it('sameStatuses compares identity fields', () => {
    const a: RuntimeStatus[] = [
      {
        environmentId: 'e1',
        running: true,
        port: 4010,
        startedAt: 't1',
        baseUrl: 'http://127.0.0.1:4010'
      }
    ];
    assert.equal(sameStatuses(a, a), true);
    assert.equal(
      sameStatuses(a, [{ ...a[0]!, running: false }]),
      false
    );
  });

  it('sameEnvs compares id/updatedAt/name/port/route count', () => {
    const env = {
      id: 'e1',
      name: 'A',
      port: 4010,
      updatedAt: 't1',
      routes: [{}, {}]
    } as unknown as EnvironmentDefinition;
    assert.equal(sameEnvs([env], [env]), true);
    assert.equal(
      sameEnvs([env], [{ ...env, routes: [{}] } as EnvironmentDefinition]),
      false
    );
  });

  it('sameStore requires previous value', () => {
    const stats = {
      mode: 'file' as const,
      runtime: 'server' as const,
      cacheSize: 1,
      redis: false,
      postgres: false
    };
    assert.equal(sameStore(null, stats), false);
    assert.equal(sameStore(stats, stats), true);
  });

  it('sameLogs uses ends of the list', () => {
    const logs = [
      { id: '1', statusCode: 200 },
      { id: '2', statusCode: 201 }
    ] as unknown as Parameters<typeof sameLogs>[0];
    assert.equal(sameLogs(logs, logs), true);
    assert.equal(
      sameLogs(logs, [{ id: '1', statusCode: 200 }] as unknown as Parameters<typeof sameLogs>[0]),
      false
    );
  });
});
