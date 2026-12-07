import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BODY_FORMAT_CONTENT_TYPES,
  BODY_FORMATS,
  contentTypeMatchesFormat,
  createDefaultResponse,
  findContentType,
  inferBodyFormat,
  isBodyFormat,
  normalizeBodyFormat,
  normalizeEnvironment
} from './index.js';

describe('BF-1 / BF-3: response body format', () => {
  it('lists the formats in picker order with one Content-Type each', () => {
    assert.deepEqual([...BODY_FORMATS], ['json', 'xml', 'html', 'yaml', 'javascript', 'raw']);
    assert.deepEqual(BODY_FORMAT_CONTENT_TYPES, {
      json: 'application/json',
      xml: 'application/xml',
      html: 'text/html',
      yaml: 'application/yaml',
      javascript: 'application/javascript',
      raw: 'text/plain'
    });
    for (const f of BODY_FORMATS) assert.equal(isBodyFormat(f), true);
    for (const bad of ['JSON', 'toml', '', null, undefined, 3]) assert.equal(isBodyFormat(bad), false);
  });

  it('infers the format from Content-Type, parameters and structured suffixes included', () => {
    const cases: Array<[string | undefined, string]> = [
      ['application/json', 'json'],
      ['Application/JSON; charset=utf-8', 'json'],
      ['application/problem+json', 'json'],
      ['application/xml', 'xml'],
      ['text/xml', 'xml'],
      ['application/soap+xml; charset=utf-8', 'xml'],
      ['text/html; charset=utf-8', 'html'],
      ['application/xhtml+xml', 'html'],
      ['application/yaml', 'yaml'],
      ['application/x-yaml', 'yaml'],
      ['text/yaml', 'yaml'],
      ['application/javascript', 'javascript'],
      ['text/javascript', 'javascript'],
      ['text/plain', 'raw'],
      ['application/octet-stream', 'raw'],
      ['', 'raw'],
      [undefined, 'raw']
    ];
    for (const [ct, want] of cases) assert.equal(inferBodyFormat(ct), want, String(ct));
  });

  it('finds the Content-Type header case-insensitively and ignores blank values', () => {
    assert.equal(findContentType([{ key: 'content-TYPE', value: ' text/html ' }]), 'text/html');
    assert.equal(findContentType([{ key: 'Content-Type', value: '  ' }]), undefined);
    assert.equal(findContentType([]), undefined);
    assert.equal(findContentType(undefined), undefined);
  });

  it('a stored valid format wins; missing or invalid values are inferred', () => {
    const xml = [{ key: 'Content-Type', value: 'application/xml' }];
    assert.equal(normalizeBodyFormat('yaml', xml), 'yaml');
    assert.equal(normalizeBodyFormat(undefined, xml), 'xml');
    assert.equal(normalizeBodyFormat('toml', xml), 'xml');
    assert.equal(normalizeBodyFormat(undefined, []), 'raw');
  });

  it('matches a Content-Type to a format; unset never matches', () => {
    assert.equal(contentTypeMatchesFormat('application/json; charset=utf-8', 'json'), true);
    assert.equal(contentTypeMatchesFormat('application/json', 'xml'), false);
    assert.equal(contentTypeMatchesFormat('text/plain', 'raw'), true);
    assert.equal(contentTypeMatchesFormat(undefined, 'raw'), false);
    assert.equal(contentTypeMatchesFormat('', 'json'), false);
  });

  it('new responses get a format from their headers (the default JSON response is json)', () => {
    assert.equal(createDefaultResponse().bodyFormat, 'json');
    assert.equal(createDefaultResponse({ headers: [] }).bodyFormat, 'raw');
    assert.equal(
      createDefaultResponse({ headers: [{ key: 'Content-Type', value: 'text/html' }] }).bodyFormat,
      'html'
    );
    assert.equal(createDefaultResponse({ headers: [], bodyFormat: 'yaml' }).bodyFormat, 'yaml');
  });

  it('legacy environments (no bodyFormat) are inferred on load; stored values round-trip; body untouched', () => {
    const body = '<a>\n  <b>1</b>\n</a>';
    const env = normalizeEnvironment({
      id: 'e1',
      name: 'x',
      routes: [
        {
          id: 'r1',
          method: 'GET',
          path: '/x',
          responses: [
            { id: 'a', headers: [{ key: 'Content-Type', value: 'text/xml' }], body },
            { id: 'b', headers: [{ key: 'X-Other', value: '1' }], body: 'plain' },
            { id: 'c', headers: [{ key: 'Content-Type', value: 'application/json' }], body: '{}', bodyFormat: 'javascript' },
            { id: 'd', headers: [{ key: 'Content-Type', value: 'application/json' }], body: '{}', bodyFormat: 'bogus' }
          ]
        },
        // pre-responses legacy shape
        { id: 'r2', method: 'GET', path: '/old', staticResponse: { headers: { 'Content-Type': 'text/yaml' }, body: 'a: 1' } }
      ]
    });
    const [a, b, c, d] = env.routes[0]!.responses;
    assert.equal(a!.bodyFormat, 'xml');
    assert.equal(a!.body, body);
    assert.equal(b!.bodyFormat, 'raw');
    assert.equal(c!.bodyFormat, 'javascript');
    assert.equal(d!.bodyFormat, 'json');
    assert.equal(env.routes[1]!.responses[0]!.bodyFormat, 'yaml');
    // normalizing twice is stable
    const again = normalizeEnvironment(JSON.parse(JSON.stringify(env)));
    assert.deepEqual(again.routes.map((r) => r.responses.map((x) => x.bodyFormat)), [['xml', 'raw', 'javascript', 'json'], ['yaml']]);
  });
});
