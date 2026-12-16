import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { splitSql } from './pool.js';
import { persistedDefinition } from './repository.js';
import { createDefaultEnvironment } from '@mockora/shared';

describe('migration statement splitter', () => {
  it('keeps dollar quotes and string semicolons together', () => {
    const sql = `
      -- mockora:nontransactional
      CREATE EXTENSION IF NOT EXISTS pg_trgm;
      DO $$
      BEGIN
        PERFORM 1;
      END $$;
      SELECT 'a;b';
    `;
    const parts = splitSql(sql);
    assert.equal(parts.length, 3);
    assert.match(parts[0]!, /^CREATE EXTENSION/);
    assert.match(parts[1]!, /^DO \$\$/);
    assert.match(parts[1]!, /END \$\$/);
    assert.equal(parts[2], "SELECT 'a;b'");
  });

  it('drops line comments so a commented CONCURRENTLY is not a statement', () => {
    const sql = `
      -- CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_x ON t(id);
      CREATE INDEX IF NOT EXISTS idx_y ON t(id);
      SELECT 'it''s fine; really';
    `;
    const parts = splitSql(sql);
    assert.equal(parts.length, 2);
    assert.match(parts[0]!, /^CREATE INDEX IF NOT EXISTS idx_y/);
    assert.equal(parts[1], "SELECT 'it''s fine; really'");
    assert.equal(parts.some((p) => /\bCONCURRENTLY\b/.test(p)), false);
  });
});

describe('persisted environment document', () => {
  it('leaves routes in JSON and omits the column copies', () => {
    const env = createDefaultEnvironment({ name: 'Pay', port: 4010, workspaceId: 'ws-1' });
    const stored = persistedDefinition(env);
    assert.equal(stored.name, undefined);
    assert.equal(stored.port, undefined);
    assert.equal(stored.sortOrder, undefined);
    assert.equal(stored.version, undefined);
    assert.equal(stored.createdAt, undefined);
    assert.deepEqual(stored.routes, []);
    assert.equal(stored.hostname, '0.0.0.0');
  });
});
