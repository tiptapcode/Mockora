#!/usr/bin/env node
/**
 * BF-1 / BF-5 through the API (file/desktop mode): bodyFormat round-trips on
 * versioned route writes (D-1 If-Match), legacy writes without it are
 * inferred from Content-Type, it survives a restart, and the runtime serves
 * the body bytes unchanged.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { json, startApi, testAdminKey } from './helpers.mjs';

const PORT = 4199;
const ENV_PORT = 4479;
const KEY = testAdminKey();
const apiEnv = { MOCKORA_MODE: 'desktop', MOCKORA_ADMIN_API_KEY: KEY };
const auth = { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

const YAML_BODY = 'items:\n    - id: 1\n      name: "{{queryParam \'n\'}}"\n# trailing comment\n';
const JSON_BODY = '{\n    "z": 1,\n    "big": 12345678901234567890,\n    "a": [ 1,2 ]\n}\n';

describe('Response bodyFormat through the API (BF-1, BF-5)', () => {
  let api;
  let envId;
  const url = (p) => `${api.base}${p}`;
  const etag = async () => (await json(url(`/api/environments/${envId}`), { headers: auth })).headers.get('etag');
  const route = async (path) =>
    (await json(url(`/api/environments/${envId}`), { headers: auth })).body.environment.routes.find((r) => r.path === path);

  before(async () => {
    api = await startApi({ port: PORT, env: apiEnv });
    const created = await json(url('/api/environments'), {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ name: 'Body format', port: ENV_PORT, hostname: '127.0.0.1' })
    });
    envId = created.body.id;
  });
  after(async () => {
    await api?.stop();
  });

  it('POST /routes stores the given bodyFormat and keeps the body as written', async () => {
    const r = await json(url(`/api/environments/${envId}/routes`), {
      method: 'POST',
      headers: { ...auth, 'If-Match': await etag() },
      body: JSON.stringify({
        method: 'GET',
        path: '/bf-yaml',
        responses: [
          { headers: [{ key: 'Content-Type', value: 'application/yaml' }], body: YAML_BODY, bodyFormat: 'yaml' }
        ]
      })
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const resp = r.body.routes.find((x) => x.path === '/bf-yaml').responses[0];
    assert.equal(resp.bodyFormat, 'yaml');
    assert.equal(resp.body, YAML_BODY);
  });

  it('legacy writes without bodyFormat are inferred from Content-Type; invalid values too', async () => {
    let r = await json(url(`/api/environments/${envId}/routes`), {
      method: 'POST',
      headers: { ...auth, 'If-Match': await etag() },
      body: JSON.stringify({
        method: 'GET',
        path: '/bf-legacy',
        responses: [
          { headers: [{ key: 'content-type', value: 'text/html; charset=utf-8' }], body: '<p>x</p>' },
          { headers: [{ key: 'Content-Type', value: 'text/xml' }], body: '<a/>', bodyFormat: 'toml' },
          { headers: [], body: 'plain' }
        ]
      })
    });
    assert.equal(r.status, 201);
    const formats = r.body.routes.find((x) => x.path === '/bf-legacy').responses.map((x) => x.bodyFormat);
    assert.deepEqual(formats, ['html', 'xml', 'raw']);
  });

  it('PUT /routes/:id changes the format under If-Match; a stale write is 412 and changes nothing', async () => {
    const before = await route('/bf-yaml');
    const v = await etag();
    const next = {
      ...before,
      responses: [{ ...before.responses[0], headers: [{ key: 'Content-Type', value: 'application/json' }], body: JSON_BODY, bodyFormat: 'json' }]
    };
    let r = await json(url(`/api/environments/${envId}/routes/${before.id}`), {
      method: 'PUT',
      headers: { ...auth, 'If-Match': v },
      body: JSON.stringify(next)
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await json(url(`/api/environments/${envId}/routes/${before.id}`), {
      method: 'PUT',
      headers: { ...auth, 'If-Match': v },
      body: JSON.stringify({ ...next, responses: [{ ...next.responses[0], bodyFormat: 'raw' }] })
    });
    assert.equal(r.status, 412);
    const after = await route('/bf-yaml');
    assert.equal(after.responses[0].bodyFormat, 'json');
    assert.equal(after.responses[0].body, JSON_BODY);
    r = await json(url(`/api/environments/${envId}/routes/${before.id}`), {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify(next)
    });
    assert.equal(r.status, 428);
  });

  it('bodyFormat survives a restart (file store)', async () => {
    const dataDir = api.dataDir;
    await api.stop({ keepData: true });
    api = await startApi({ port: PORT, env: apiEnv, dataDir });
    assert.equal((await route('/bf-yaml')).responses[0].bodyFormat, 'json');
    assert.deepEqual((await route('/bf-legacy')).responses.map((x) => x.bodyFormat), ['html', 'xml', 'raw']);
  });

  it('HT-1: header rows keep enabled/description through a versioned PUT; old free-text headers are migrated', async () => {
    const before = await route('/bf-legacy');
    const headers = [
      { key: 'Content-Type', value: 'text/html' },
      { key: 'X-Off', value: '1', enabled: false, description: 'kept, not sent' }
    ];
    let r = await json(url(`/api/environments/${envId}/routes/${before.id}`), {
      method: 'PUT',
      headers: { ...auth, 'If-Match': await etag() },
      body: JSON.stringify({
        ...before,
        responses: [
          { ...before.responses[0], headers },
          { ...before.responses[1], headers: 'Content-Type: application/yaml\nX-Old: 1' },
          before.responses[2]
        ]
      })
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const after = await route('/bf-legacy');
    assert.deepEqual(after.responses[0].headers, headers);
    assert.deepEqual(after.responses[1].headers, [
      { key: 'Content-Type', value: 'application/yaml' },
      { key: 'X-Old', value: '1' }
    ]);
  });

  it('OI-1: OpenAPI import over the API builds bodies and reports a summary header', async () => {
    const spec = {
      openapi: '3.0.3',
      paths: {
        '/messages': {
          post: {
            requestBody: {
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { recipient_id: { type: 'integer' }, text: { type: 'string' } } }
                }
              }
            },
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: { ok: { type: 'boolean' }, result: { type: 'object', properties: { message_id: { type: 'integer' } } } }
                    }
                  }
                }
              },
              default: { description: 'error' }
            }
          }
        }
      }
    };
    const res = await fetch(url(`/api/environments/${envId}/import/openapi`), {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ source: JSON.stringify(spec) })
    });
    assert.equal(res.status, 200);
    // M3: the summary is in the body, not a header
    assert.equal(res.headers.get('x-mockora-import-summary'), null);
    const { environment: env, summary } = await res.json();
    assert.equal(summary.routes, 1);
    assert.equal(summary.fromSchema, 1);
    assert.deepEqual(summary.placeholders, ['POST /messages default']);
    const imported = env.routes.find((x) => x.path === '/messages');
    assert.deepEqual(JSON.parse(imported.responses[0].body), { ok: true, result: { message_id: 1 } });
    assert.equal(imported.responses[0].bodyFormat, 'json');
    assert.equal(summary.requestSamples, 1);
    assert.equal(imported.requestSample.contentType, 'application/json');
    assert.deepEqual(JSON.parse(imported.requestSample.body), { recipient_id: 1, text: 'Example text' });

    // TI-1: the request sample survives a versioned PUT.
    const sample = { contentType: 'application/xml', body: '<msg><text>hi</text></msg>' };
    const put = await json(url(`/api/environments/${envId}/routes/${imported.id}`), {
      method: 'PUT',
      headers: { ...auth, 'If-Match': await etag() },
      body: JSON.stringify({ ...imported, requestSample: sample })
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.deepEqual((await route('/messages')).requestSample, sample);
  });

  it('the runtime serves the body bytes unchanged, whatever the format', async () => {
    const r = await json(url(`/api/environments/${envId}/start`), { method: 'POST', headers: auth });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const res = await fetch(`http://127.0.0.1:${ENV_PORT}/bf-yaml`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type')?.split(';')[0], 'application/json');
    assert.equal(await res.text(), JSON_BODY);
    await json(url(`/api/environments/${envId}/stop`), { method: 'POST', headers: auth });
  });
});
