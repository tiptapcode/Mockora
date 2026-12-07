import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createDefaultEnvironment,
  createDefaultResponse,
  findContentType,
  findHeaderProblem,
  headerProblem,
  headersToMulti,
  headersToRecord,
  isHeaderEnabled,
  normalizeRequestSample,
  normalizeEnvironment,
  normalizeHeaders
} from './index.js';

describe('HT-1: header rows (enabled, description) stay backward compatible', () => {
  it('keeps HeaderKV arrays, adding enabled only when false and description only when set', () => {
    assert.deepEqual(
      normalizeHeaders([
        { key: ' X-A ', value: '1' },
        { key: 'X-B', value: '2', enabled: false, description: 'off for now' },
        { key: 'X-C', value: '3', enabled: true, description: '  ' },
        { key: '', value: '' },
        null
      ]),
      [
        { key: 'X-A', value: '1' },
        { key: 'X-B', value: '2', enabled: false, description: 'off for now' },
        { key: 'X-C', value: '3' }
      ]
    );
  });

  it('migrates the old free-text "Key: Value" lines and { name: value } records', () => {
    assert.deepEqual(normalizeHeaders('Content-Type: application/json\n\nX-Trace: a:b\r\nX-Flag'), [
      { key: 'Content-Type', value: 'application/json' },
      { key: 'X-Trace', value: 'a:b' },
      { key: '', value: '', enabled: false, description: 'X-Flag' }
    ]);
    assert.deepEqual(normalizeHeaders({ 'Content-Type': 'text/html', 'X-N': 3, Vary: ['A', 'B'] }), [
      { key: 'Content-Type', value: 'text/html' },
      { key: 'X-N', value: '3' },
      { key: 'Vary', value: 'A' },
      { key: 'Vary', value: 'B' }
    ]);
    assert.deepEqual(normalizeHeaders(undefined), []);
  });

  it('disabled headers are saved but never sent, and never count as the Content-Type', () => {
    const headers = [
      { key: 'Content-Type', value: 'application/xml', enabled: false },
      { key: 'content-type', value: 'application/json' },
      { key: 'X-Off', value: '1', enabled: false },
      { key: 'X-On', value: '2' }
    ];
    assert.deepEqual(headersToRecord(headers), { 'content-type': 'application/json', 'X-On': '2' });
    assert.equal(findContentType(headers), 'application/json');
    assert.equal(isHeaderEnabled({}), true);
    assert.equal(isHeaderEnabled({ enabled: false }), false);
  });

  it('responses and environments normalize their headers on load; old data is unchanged', () => {
    const env = normalizeEnvironment({
      id: 'e',
      name: 'x',
      headers: { 'X-Env': '1' },
      routes: [
        {
          id: 'r',
          method: 'GET',
          path: '/x',
          responses: [
            { id: 'a', headers: [{ key: 'Content-Type', value: 'text/html' }] },
            { id: 'b', headers: 'Content-Type: application/yaml\nX-Old: 1' },
            { id: 'c', headers: [{ key: 'X-Off', value: '1', enabled: false, description: 'n' }] }
          ]
        }
      ]
    });
    const [a, b, c] = env.routes[0]!.responses;
    assert.deepEqual(a!.headers, [{ key: 'Content-Type', value: 'text/html' }]);
    assert.deepEqual(b!.headers, [
      { key: 'Content-Type', value: 'application/yaml' },
      { key: 'X-Old', value: '1' }
    ]);
    assert.equal(b!.bodyFormat, 'yaml');
    assert.deepEqual(c!.headers, [{ key: 'X-Off', value: '1', enabled: false, description: 'n' }]);
    assert.deepEqual(env.headers, [{ key: 'X-Env', value: '1' }]);
    assert.deepEqual(createDefaultResponse().headers, [{ key: 'Content-Type', value: 'application/json' }]);
    assert.deepEqual(createDefaultEnvironment().headers, []);
  });
});

describe('TI-1: route request samples survive normalization', () => {
  it('keeps a valid sample, drops empty or malformed ones, and old routes have none', () => {
    const env = normalizeEnvironment({
      routes: [
        { id: 'a', method: 'POST', path: '/a', responses: [{}], requestSample: { contentType: 'application/xml', body: '<a/>' } },
        { id: 'b', method: 'POST', path: '/b', responses: [{}], requestSample: { body: '{"x":1}' } },
        { id: 'c', method: 'POST', path: '/c', responses: [{}], requestSample: { contentType: 'text/plain', body: '  ' } },
        { id: 'd', method: 'POST', path: '/d', responses: [{}], requestSample: 'nope' },
        { id: 'e', method: 'POST', path: '/e', responses: [{}] }
      ]
    });
    const by = (id: string) => env.routes.find((r) => r.id === id)!;
    assert.deepEqual(by('a').requestSample, { contentType: 'application/xml', body: '<a/>' });
    assert.deepEqual(by('b').requestSample, { contentType: 'application/json', body: '{"x":1}' });
    for (const id of ['c', 'd', 'e']) assert.equal('requestSample' in by(id), false, id);
    assert.deepEqual(normalizeRequestSample({ contentType: ' text/csv ', body: 'a,b' }), { contentType: 'text/csv', body: 'a,b' });
  });
});

describe('M4 / L14 / L15: header validation and multi-value headers', () => {
  it('migration keeps note lines as disabled key-less rows, never as header names', () => {
    assert.deepEqual(normalizeHeaders('Content-Type: text/plain\nremember to update this header list\nTODO later: fix'), [
      { key: 'Content-Type', value: 'text/plain' },
      { key: '', value: '', enabled: false, description: 'remember to update this header list' },
      { key: '', value: '', enabled: false, description: 'TODO later: fix' }
    ]);
  });

  it('names must be tokens; values no CTL and Latin-1 only; disabled rows and notes pass', () => {
    assert.match(headerProblem({ key: 'Bad Key', value: 'x' })!, /not a valid header name/);
    assert.match(headerProblem({ key: 'X-A', value: 'a\r\nSet-Cookie: x' })!, /line break/);
    assert.match(headerProblem({ key: 'X-A', value: 'ok \u2713 done' })!, /Latin-1/);
    assert.equal(headerProblem({ key: 'X-A', value: 'caf\u00e9\tok' }), null);
    assert.equal(headerProblem({ key: 'Bad Key', value: 'x', enabled: false }), null);
    assert.equal(headerProblem({ key: '', value: '' }), null);
    assert.match(headerProblem({ key: '', value: 'orphan' })!, /needs a name/);
    assert.deepEqual(findHeaderProblem([{ key: 'X-A', value: '1' }, { key: 'Bad Key', value: '2' }])?.index, 1);
  });

  it('duplicate rows and Set-Cookie become multiple values', () => {
    assert.deepEqual(
      headersToMulti([
        { key: 'Set-Cookie', value: 'a=1' },
        { key: 'set-cookie', value: 'b=2' },
        { key: 'X-Dup', value: '1' },
        { key: 'X-Dup', value: '2' },
        { key: 'X-Off', value: '1', enabled: false },
        { key: 'X-One', value: 'v' }
      ]),
      { 'Set-Cookie': ['a=1', 'b=2'], 'X-Dup': ['1', '2'], 'X-One': 'v' }
    );
  });
});

describe('decision 8: base path normalization', () => {
  it('adds the leading slash and drops trailing ones', async () => {
    const { normalizeBasePath } = await import('./index.js');
    assert.equal(normalizeBasePath('api/v1'), '/api/v1');
    assert.equal(normalizeBasePath('/api/v1/'), '/api/v1');
    assert.equal(normalizeBasePath('//api//v1//'), '/api/v1');
    assert.equal(normalizeBasePath(' /a///b/// '), '/a/b');
    assert.equal(normalizeBasePath('///'), '');
    assert.equal(normalizeBasePath(' api/v1// '), '/api/v1');
    assert.equal(normalizeBasePath('/'), '');
    assert.equal(normalizeBasePath(undefined), '');
    assert.equal(createDefaultEnvironment({ endpointPrefix: 'api/v1/' }).endpointPrefix, '/api/v1');
    assert.equal(normalizeEnvironment({ id: 'e', name: 'x', endpointPrefix: 'v2', routes: [] }).endpointPrefix, '/v2');
  });
});
