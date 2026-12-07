import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDefaultEnvironment, createDefaultResponse, createDefaultRoute } from '@mockora/shared';
import { fromServerSummary, importSummaryText, isPlaceholderResponse, placeholderCount, summarizeImport } from './openapi-import';

describe('OI-1: import summary in the Studio', () => {
  it('counts only the added routes and lists placeholder responses', () => {
    const existing = createDefaultRoute({ path: '/old' });
    const before = createDefaultEnvironment({ routes: [existing] });
    const after = createDefaultEnvironment({
      routes: [
        existing,
        createDefaultRoute({
          method: 'POST',
          path: '/messages',
          responses: [
            createDefaultResponse({ statusCode: 200, label: '200 Message sent' }),
            createDefaultResponse({ statusCode: 500, label: '500 placeholder (no schema in spec)' })
          ]
        })
      ]
    });
    const s = summarizeImport(before, after);
    assert.deepEqual(s, { routes: 1, responses: 2, placeholders: ['POST /messages 500'] });
    assert.equal(importSummaryText(s), '1 route, 2 responses imported; 1 without an example or schema got a placeholder body.');
    assert.equal(
      importSummaryText({ routes: 3, responses: 4, placeholders: [] }),
      '3 routes, 4 responses imported, all with bodies from the spec.'
    );
  });
});

describe('U1: server summary with skipped and replaced routes', () => {
  it('says what was new, skipped and replaced', () => {
    const s = fromServerSummary({ routes: 1, responses: 3, placeholders: [], skipped: ['GET /a', 'GET /b'], replaced: [] });
    assert.equal(importSummaryText(s), '1 new route imported. 2 routes already there, skipped.');
    const r = fromServerSummary({ routes: 0, responses: 2, placeholders: [], replaced: ['GET /a'] });
    assert.equal(importSummaryText(r), '0 new routes imported. 1 matching route replaced.');
  });
});

describe('route list flag for placeholder responses', () => {
  const route = createDefaultRoute({ method: 'POST', path: '/widgets/:widget_id/values' });
  const label = '200 placeholder (no schema in spec)';
  const marked = JSON.stringify({ _mockora: 'placeholder', reason: 'spec has no example or schema for 200' });
  const older = JSON.stringify({ message: 'POST /widgets/:widget_id/values' });

  it('flags only genuine placeholder bodies, and counts them on a route', () => {
    const cases: [string, { label: string; body: string }, boolean][] = [
      ['labelled _mockora body', { label, body: marked }, true],
      ['older message body with the placeholder label', { label, body: older }, true],
      ['filled-in body under the old label', { label, body: JSON.stringify({ ok: true }) }, false],
      ['unrelated message', { label, body: '{"message":"hello"}' }, false],
      ['older message body without the label', { label: '200 OK', body: older }, false],
      ['empty body', { label, body: '' }, false],
      ['non-JSON body', { label, body: 'not json' }, false],
      ['array body', { label, body: '[1]' }, false]
    ];
    for (const [name, res, want] of cases) {
      assert.equal(isPlaceholderResponse(route, res), want, name);
    }
    const r = createDefaultRoute({
      method: 'GET',
      path: '/a',
      responses: [
        createDefaultResponse({ statusCode: 200, label, body: marked }),
        createDefaultResponse({ statusCode: 404, label: '404 Not found', body: '{"error":"x"}' }),
        createDefaultResponse({ statusCode: 500, label, body: marked })
      ]
    });
    assert.equal(placeholderCount(r), 2);
    assert.equal(placeholderCount(createDefaultRoute({ method: 'GET', path: '/b' })), 0);
  });
});
